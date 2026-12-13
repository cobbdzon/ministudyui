// Streamable HTTP MCP endpoint. Stateless Web-Standard transport, bearer
// agent-token auth, per-request server with the caller's scope.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import type { Context } from 'hono';
import * as auth from '../boxes/auth/index.js';
import * as scope from '../boxes/scope/index.js';
import * as vault from '../boxes/vault/index.js';
import * as userdb from '../boxes/userdb/index.js';
import { registerTools } from '../mcp/tools.js';
import { OAUTH_SCOPES } from '../boxes/auth/oauth.js';
import { config, oauthIssuerFor, oauthResourceFor } from './config.js';
import { requestIp, pruneBuckets } from './request.js';
import { readBytesCapped, MAX_REQUEST_BODY_BYTES } from './body.js';

const TOKEN_RE = /^Bearer (msk|mso)_([0-9a-f]{16})\.([A-Za-z0-9_-]{43})$/;
const failed = new Map<string, { count: number; until: number }>();
const BASE_MS = 1000;
const AFTER = 3;

function throttleBlocked(ip: string): boolean {
  const f = failed.get(ip);
  return !!f && f.count >= AFTER && f.until > Date.now();
}
function throttleFail(ip: string): void {
  const count = (failed.get(ip)?.count ?? 0) + 1;
  failed.set(ip, { count, until: Date.now() + Math.min(60_000, BASE_MS * 2 ** (count - 1)) });
  pruneBuckets(failed, (f) => f.until <= Date.now());
}
function throttleReset(ip: string): void { failed.delete(ip); }

export function resetMcpThrottles(): void { failed.clear(); }

export function parseToolCalls(text: string): Array<{ id: string | number | null; name: string }> {
  try {
    const parsed = JSON.parse(text) as unknown;
    const entries = Array.isArray(parsed) ? parsed : [parsed];
    if (Array.isArray(parsed) && parsed.length > 100) return [];
    const out: Array<{ id: string | number | null; name: string }> = [];
    for (const entry of entries) {
      const body = entry as { id?: unknown; method?: unknown; params?: { name?: unknown } } | null;
      if (!body || body.method !== 'tools/call') continue;
      const name = body.params?.name;
      if (typeof name !== 'string' || !name) continue;
      const id = typeof body.id === 'string' || typeof body.id === 'number' ? body.id : null;
      out.push({ id, name });
      if (out.length >= 100) break;
    }
    return out;
  } catch {
    return [];
  }
}

type RpcOutcome = boolean | Map<string, boolean>;

async function responseOutcomes(response: Response): Promise<RpcOutcome> {
  if (!response.ok) return false;
  try {
    const body = await response.clone().json() as unknown;
    const one = (entry: unknown): boolean => {
      const b = entry as { error?: unknown; result?: { isError?: unknown } } | null;
      if (!b || b.error) return false;
      return b.result?.isError !== true;
    };
    if (Array.isArray(body)) {
      const map = new Map<string, boolean>();
      for (const entry of body) {
        const b = entry as { id?: unknown } | null;
        const key = b && (typeof b.id === 'string' || typeof b.id === 'number') ? String(b.id) : '';
        map.set(key, one(entry));
      }
      return map;
    }
    return one(body);
  } catch {
    return true;
  }
}


function unauthorized(c: Context): Response {
  const issuer = oauthIssuerFor(c.req.header('host') ?? '');
  const challenge = config.oauthEnabled && issuer
    ? `Bearer resource_metadata="${issuer}/.well-known/oauth-protected-resource", scope="${OAUTH_SCOPES.join(' ')}"`
    : 'Bearer';
  return c.json(
    { jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unauthorized' } },
    401,
    { 'WWW-Authenticate': challenge },
  );
}

export async function handleMcp(c: Context): Promise<Response> {
  if (c.req.method === 'GET' || c.req.method === 'DELETE') {
    return c.json({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Method not allowed' } }, 405);
  }
  const origin = c.req.header('origin');
  if (origin && !config.isAllowedOrigin(origin)) {
    return c.json({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Forbidden origin' } }, 403);
  }
  const ip = requestIp(c);
  if (throttleBlocked(ip)) return unauthorized(c);

  const raw = c.req.header('authorization') ?? '';
  const match = TOKEN_RE.exec(raw);
  if (!match) { throttleFail(ip); return unauthorized(c); }
  const issuer = oauthIssuerFor(c.req.header('host') ?? '');
  const isOAuth = match[1] === 'mso';
  if (isOAuth && (!config.oauthEnabled || !issuer)) { throttleFail(ip); return unauthorized(c); }

  // 1) Read the whole body first (capped on streamed bytes). Unlocking only
  //    after the last attacker-controlled await means a revocation or disable
  //    during the body window is observed by the unlock itself.
  const started = Date.now();
  const bytes = await readBytesCapped(c.req.raw, MAX_REQUEST_BODY_BYTES);
  if (bytes === null) {
    return c.json(
      { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Request body too large' } },
      413,
    );
  }
  const toolCalls = parseToolCalls(new TextDecoder().decode(bytes));

  // 2) Unlock credentials now that the body is fully in memory.
  let unlocked: auth.CredentialUnlock;
  let oauthUnlock: auth.OAuthUnlock | null = null;
  try {
    const bearer = raw.slice('Bearer '.length);
    if (isOAuth) {
      oauthUnlock = auth.unlockWithOAuthAccessToken(bearer, oauthResourceFor(issuer!));
      unlocked = oauthUnlock;
    } else {
      unlocked = auth.unlockWithAgentToken(bearer);
    }
  } catch {
    throttleFail(ip);
    return unauthorized(c);
  }
  throttleReset(ip);

  const actor = oauthUnlock
    ? { kind: 'oauth' as const, id: String(oauthUnlock.grantId), label: oauthUnlock.clientName }
    : { kind: 'token' as const, id: unlocked.tokenId, label: unlocked.label };

  // 3) Belt to the braces: recheck cheap credential state immediately before
  //    executing, closing the narrow await between unlock and execute
  //    (server.connect below).
  const stillValid = oauthUnlock
    ? auth.revalidateOAuthAccess(oauthUnlock.tokenId, oauthUnlock.grantId, oauthUnlock.userId)
    : auth.revalidateAgentToken(unlocked.tokenId, unlocked.userId);
  if (!stillValid) {
    vault.zero(unlocked.keys.enc);
    vault.zero(unlocked.keys.idx);
    return unauthorized(c);
  }

  const execRequest = new Request(c.req.raw.url, {
    method: c.req.method,
    headers: c.req.raw.headers,
    body: bytes.length ? bytes : undefined,
  });

  const server = new McpServer(
    { name: 'ministudyui', version: '0.1.0' },
    // Advisory from GHSA-46jr-4wx8-v453: the patched SDK still needs this set.
    { maxToolInputElements: 10_000 },
  );
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined, // stateless
    enableJsonResponse: true,
    maxRequestBodySize: 2 * 1024 * 1024,
  });
  let response: Response;
  try {
    registerTools(server, { readOnly: unlocked.mode === 'read', username: unlocked.username });
    await server.connect(transport);
    const db = userdb.open(unlocked.userId);
    try {
      response = await scope.run(
        { userId: unlocked.userId, db, keys: unlocked.keys },
        () => transport.handleRequest(execRequest),
      );
    } finally {
      userdb.release(unlocked.userId);
    }
  } finally {
    await transport.close().catch(() => undefined);
    await server.close().catch(() => undefined);
    // Unwrapped agent keys exist only for this request.
    vault.zero(unlocked.keys.enc);
    vault.zero(unlocked.keys.idx);
  }

  if (toolCalls.length) {
    try {
      const outcomes = await responseOutcomes(response!);
      const durationMs = Date.now() - started;
      for (const call of toolCalls) {
        const ok = outcomes instanceof Map
          ? (call.id === null ? false : (outcomes.get(String(call.id)) ?? false))
          : outcomes;
        auth.logAgentActivity({
          userId: unlocked.userId,
          credentialKind: actor.kind,
          credentialId: actor.id,
          label: actor.label,
          tool: call.name,
          ok,
          durationMs,
        });
      }
    } catch {
      // Activity logging is best effort; never fail the tool call for it.
    }
  }
  return response!;
}
