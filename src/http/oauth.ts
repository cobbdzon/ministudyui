// OAuth 2.1 endpoints for MCP connectors. Protocol errors use RFC shapes
// ({error,error_description}); /api/oauth/* uses the app envelope via AppError.
import type { Context } from 'hono';
import { getCookie } from 'hono/cookie';
import * as auth from '../boxes/auth/index.js';
import * as ob from '../boxes/auth/oauth.js';
import * as vault from '../boxes/vault/index.js';
import { AppError } from '../boxes/errors.js';
import { config, oauthIssuerFor, oauthResourceFor } from './config.js';
import * as session from './session.js';

const COOKIE = 'ms_session';

class OAuthHttpError extends Error {
  constructor(
    public readonly status: 400 | 401 | 403 | 404 | 413 | 415 | 429 | 500 | 503,
    public readonly code: string,
    message: string,
    public readonly headers: Record<string, string> = {},
  ) { super(message); this.name = 'OAuthHttpError'; }
}

function oauthError(c: Context, status: OAuthHttpError['status'], code: string, description: string,
  headers: Record<string, string> = {}): Response {
  return c.json({ error: code, error_description: description }, status,
    { 'Cache-Control': 'no-store', ...headers });
}

function httpError(c: Context, e: OAuthHttpError): Response {
  return oauthError(c, e.status, e.code, e.message, e.headers);
}

async function readCapped(c: Context, max: number): Promise<string | null> {
  const len = Number(c.req.header('content-length') ?? 0);
  if (Number.isFinite(len) && len > max) return null;
  const body = c.req.raw.body;
  if (!body) return '';
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (; ;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      total += value.length;
      if (total > max) { await reader.cancel().catch(() => undefined); return null; }
      chunks.push(value);
    }
  }
  return new TextDecoder().decode(Buffer.concat(chunks.map((ch) => Buffer.from(ch))));
}

function requireForm(c: Context): void {
  const ct = (c.req.header('content-type') ?? '').toLowerCase();
  if (!ct.startsWith('application/x-www-form-urlencoded')) {
    throw new OAuthHttpError(415, 'invalid_request', 'application/x-www-form-urlencoded required');
  }
}
function requireJson(c: Context): void {
  const ct = (c.req.header('content-type') ?? '').toLowerCase();
  if (!ct.startsWith('application/json')) {
    throw new OAuthHttpError(415, 'invalid_client_metadata', 'application/json required');
  }
}

function single(p: URLSearchParams, key: string): string | undefined {
  const all = p.getAll(key);
  if (all.length > 1) throw new OAuthHttpError(400, 'invalid_request', `duplicate ${key}`);
  return all[0];
}

function clientIp(c: Context): string {
  if (config.trustProxy) {
    return c.req.header('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown';
  }
  const env = c.env as { requestIP?: (r: Request) => { hostname: string } } | undefined;
  return env?.requestIP?.(c.req.raw)?.hostname ?? 'unknown';
}

// ---- throttles ---------------------------------------------------------------
const dcrRate = new Map<string, { start: number; count: number }>();
const tokenFails = new Map<string, { start: number; count: number }>();

export function resetOAuthThrottles(): void {
  dcrRate.clear();
  tokenFails.clear();
}

function checkTokenThrottle(key: string): void {
  const e = tokenFails.get(key);
  if (e && Date.now() - e.start < ob.OAUTH_TOKEN_FAIL_WINDOW_MS && e.count >= ob.OAUTH_TOKEN_FAIL_MAX) {
    throw new OAuthHttpError(429, 'temporarily_unavailable', 'Too many failed attempts', { 'Retry-After': '60' });
  }
}
function recordTokenFailure(key: string): void {
  const now = Date.now();
  const e = tokenFails.get(key);
  if (!e || now - e.start >= ob.OAUTH_TOKEN_FAIL_WINDOW_MS) tokenFails.set(key, { start: now, count: 1 });
  else e.count++;
  if (tokenFails.size > 1000) tokenFails.clear();
}

// ---- client auth -------------------------------------------------------------
interface PresentedClient { clientId: string; secret?: string; usedBasic: boolean }

function basicHeaders(usedBasic: boolean): Record<string, string> {
  return usedBasic ? { 'WWW-Authenticate': 'Basic realm="ministudyui"' } : {};
}

function extractClient(c: Context, p: URLSearchParams): PresentedClient {
  const authz = c.req.header('authorization') ?? '';
  let basicId: string | undefined;
  let basicSecret: string | undefined;
  const bm = /^Basic\s+(.+)$/i.exec(authz.trim());
  if (bm) {
    let decoded = '';
    try { decoded = Buffer.from(bm[1]!, 'base64').toString('utf8'); } catch { decoded = ''; }
    const idx = decoded.indexOf(':');
    if (idx < 0) throw new OAuthHttpError(401, 'invalid_client', 'Invalid client authentication', basicHeaders(true));
    const dec = (s: string) => { try { return decodeURIComponent(s); } catch { return s; } };
    basicId = dec(decoded.slice(0, idx));
    basicSecret = dec(decoded.slice(idx + 1));
  }
  const formId = single(p, 'client_id');
  const formSecret = p.get('client_secret') ?? undefined;
  if (basicId !== undefined && formId !== undefined && basicId !== formId) {
    throw new OAuthHttpError(400, 'invalid_request', 'Conflicting client identifiers');
  }
  if (basicSecret !== undefined && formSecret !== undefined) {
    throw new OAuthHttpError(400, 'invalid_request', 'Conflicting client credentials');
  }
  const clientId = basicId ?? formId ?? '';
  if (!clientId) throw new OAuthHttpError(401, 'invalid_client', 'Client authentication required', basicHeaders(!!bm));
  return { clientId, secret: basicSecret ?? formSecret, usedBasic: !!bm };
}

function checkClientAuth(client: auth.OAuthClient, presented: PresentedClient): void {
  const headers = basicHeaders(presented.usedBasic);
  if (client.clientSecretHash === null) {
    if (presented.secret) throw new OAuthHttpError(401, 'invalid_client', 'Invalid client authentication', headers);
    return;
  }
  if (!presented.secret) throw new OAuthHttpError(401, 'invalid_client', 'Invalid client authentication', headers);
  const presentedHash = ob.sha256Hex(presented.secret);
  const ok = vault.constantTimeEqual(Buffer.from(presentedHash, 'hex'), Buffer.from(client.clientSecretHash, 'hex'));
  if (!ok) throw new OAuthHttpError(401, 'invalid_client', 'Invalid client authentication', headers);
}

function buildRedirect(base: string, params: Record<string, string | undefined>): string {
  const u = new URL(base);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) u.searchParams.set(k, v);
  return u.toString();
}

// ---- authorize validation ----------------------------------------------------
class AuthorizeFailure extends Error {
  constructor(
    public readonly stage: 'untrusted' | 'trusted',
    public readonly code: string,
    message: string,
  ) { super(message); this.name = 'AuthorizeFailure'; }
}

interface ValidatedAuthorize {
  client: auth.OAuthClient;
  redirectUri: string;
  scopes: string[];
  scope: string;
  requestedScope: string;
  mode: 'read' | 'write';
  resource: string;
  state?: string;
  codeChallenge: string;
}

function getSingleA(params: URLSearchParams, key: string): string | undefined {
  const all = params.getAll(key);
  if (all.length > 1) throw new AuthorizeFailure('untrusted', 'invalid_request', 'Invalid authorization request');
  return all[0];
}

function safeState(params: URLSearchParams): string | undefined {
  const s = params.get('state');
  if (s === undefined || s === null) return undefined;
  if (s.length > ob.OAUTH_STATE_MAX_LENGTH || /[\u0000-\u001f\u007f]/.test(s)) return undefined;
  return s;
}

function resolveScope(
  requested: string[] | null,
  clientScope: string[],
): { scopes: string[]; mode: 'read' | 'write' } {
  const source = requested ?? clientScope;
  for (const s of source) {
    if (s === 'openid') continue;
    if (!ob.isSupportedScope(s) || !clientScope.includes(s)) {
      throw new AuthorizeFailure('trusted', 'invalid_scope', 'Requested scope is not allowed');
    }
  }
  const scopes = source.filter((s) =>
    s !== 'openid' && ob.isSupportedScope(s) && clientScope.includes(s));
  const deduped = [...new Set(scopes)];
  if (!deduped.includes('ministudy.read') && !deduped.includes('ministudy.write')) {
    throw new AuthorizeFailure('trusted', 'invalid_scope', 'Read or write scope is required');
  }
  return { scopes: deduped, mode: deduped.includes('ministudy.write') ? 'write' : 'read' };
}

function validateAuthorizeParams(c: Context, params: URLSearchParams): ValidatedAuthorize {
  const issuer = oauthIssuerFor(c.req.header('host') ?? '');
  if (!issuer) throw new AuthorizeFailure('untrusted', 'invalid_request', 'Invalid authorization request');
  // Stage A (untrusted)
  const clientId = getSingleA(params, 'client_id');
  if (!clientId) throw new AuthorizeFailure('untrusted', 'invalid_request', 'Invalid authorization request');
  const client = auth.getOAuthClient(clientId);
  if (!client) throw new AuthorizeFailure('untrusted', 'invalid_request', 'Invalid authorization request');
  const redirectUri = getSingleA(params, 'redirect_uri');
  if (!redirectUri) throw new AuthorizeFailure('untrusted', 'invalid_request', 'Invalid authorization request');
  if (!client.redirectUris.some((u) => ob.redirectMatches(u, redirectUri))) {
    throw new AuthorizeFailure('untrusted', 'invalid_request', 'Invalid authorization request');
  }
  // Stage B (trusted)
  const responseType = getSingleA(params, 'response_type');
  if (responseType !== 'code') throw new AuthorizeFailure('trusted', 'unsupported_response_type', 'Unsupported response type');
  const codeChallenge = getSingleA(params, 'code_challenge');
  const codeChallengeMethod = getSingleA(params, 'code_challenge_method');
  if (!codeChallenge || !ob.OAUTH_PKCE_RE.test(codeChallenge) || codeChallengeMethod !== 'S256') {
    throw new AuthorizeFailure('trusted', 'invalid_request', 'PKCE S256 is required');
  }
  const scopeRaw = getSingleA(params, 'scope');
  let requested: string[] | null = null;
  if (scopeRaw !== undefined && scopeRaw.trim() !== '') {
    const parsed = ob.parseScope(scopeRaw);
    requested = parsed.length ? parsed : null;
  }
  const clientScope = ob.parseScope(client.scope);
  const resolved = resolveScope(requested, clientScope);
  const resourceRaw = getSingleA(params, 'resource');
  const canonical = oauthResourceFor(issuer);
  if (resourceRaw !== undefined && resourceRaw !== '') {
    const normalized = ob.normalizeResource(resourceRaw);
    const okRes = !!normalized && (normalized === canonical || normalized === `${canonical}/mcp` ||
      (canonical.endsWith('/mcp') && normalized === canonical.slice(0, -4)));
    if (!okRes) throw new AuthorizeFailure('trusted', 'invalid_target', 'Resource does not match this server');
  }
  const state = getSingleA(params, 'state');
  if (state !== undefined && (state.length > ob.OAUTH_STATE_MAX_LENGTH || /[\u0000-\u001f\u007f]/.test(state))) {
    throw new AuthorizeFailure('trusted', 'invalid_request', 'Invalid state');
  }
  return {
    client,
    redirectUri,
    scopes: resolved.scopes,
    scope: ob.normalizeScope(resolved.scopes),
    requestedScope: ob.normalizeScope(requested ?? clientScope),
    mode: resolved.mode,
    resource: canonical,
    state,
    codeChallenge,
  };
}

function requireResource(presented: string | undefined, issuer: string): string {
  const canonical = oauthResourceFor(issuer);
  if (presented === undefined || presented === '') return canonical;
  const normalized = ob.normalizeResource(presented);
  if (!normalized || !ob.resourceMatches(canonical, normalized)) {
    throw new ob.OAuthTokenError('invalid_target', 'Resource does not match this server');
  }
  return canonical;
}

function issuerFor(c: Context): string | null {
  if (!config.oauthEnabled) return null;
  return oauthIssuerFor(c.req.header('host') ?? '');
}

function currentOauthSession(c: Context): session.Session | null {
  return session.get(getCookie(c, COOKIE), config.sessionTtlMinutes);
}

function parseIdLocal(raw: string | undefined): number {
  if (!raw || !/^\d+$/.test(raw)) throw new AppError('NOT_FOUND', 'route not found');
  return Number(raw);
}

// ---- discovery ---------------------------------------------------------------
export function protectedResource(c: Context): Response {
  const issuer = issuerFor(c);
  if (!issuer) return oauthError(c, 404, 'not_found', 'OAuth is not enabled');
  return c.json({
    resource: oauthResourceFor(issuer),
    authorization_servers: [issuer],
    scopes_supported: [...ob.OAUTH_SCOPES],
    bearer_methods_supported: ['header'],
  }, 200, { 'Cache-Control': 'public, max-age=300' });
}

export function authorizationServer(c: Context): Response {
  const issuer = issuerFor(c);
  if (!issuer) return oauthError(c, 404, 'not_found', 'OAuth is not enabled');
  const body: Record<string, unknown> = {
    issuer,
    authorization_endpoint: `${issuer}/oauth/authorize`,
    token_endpoint: `${issuer}/oauth/token`,
    revocation_endpoint: `${issuer}/oauth/revoke`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    scopes_supported: [...ob.OAUTH_SCOPES],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
    revocation_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
    authorization_response_iss_parameter_supported: true,
  };
  if (config.oauthDcrEnabled) body.registration_endpoint = `${issuer}/oauth/register`;
  return c.json(body, 200, { 'Cache-Control': 'public, max-age=300' });
}

// ---- DCR ---------------------------------------------------------------------
export async function registerClient(c: Context): Promise<Response> {
  const issuer = issuerFor(c);
  if (!issuer || !config.oauthDcrEnabled) return oauthError(c, 404, 'not_found', 'OAuth is not enabled');
  try {
    requireJson(c);
    const raw = await readCapped(c, 16 * 1024);
    if (raw === null) throw new OAuthHttpError(413, 'invalid_client_metadata', 'Request body too large');
    let body: unknown;
    try { body = JSON.parse(raw); } catch { throw new OAuthHttpError(400, 'invalid_client_metadata', 'Invalid JSON'); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new OAuthHttpError(400, 'invalid_client_metadata', 'Invalid client metadata');
    }
    const b = body as Record<string, unknown>;
    const redirectUrisRaw = b.redirect_uris;
    if (!Array.isArray(redirectUrisRaw) || redirectUrisRaw.length < 1 || redirectUrisRaw.length > 10) {
      throw new OAuthHttpError(400, 'invalid_redirect_uri', 'redirect_uris is required');
    }
    const redirectUris: string[] = [];
    for (const entry of redirectUrisRaw) {
      if (typeof entry !== 'string' || entry.length < 1 || entry.length > 2048) {
        throw new OAuthHttpError(400, 'invalid_redirect_uri', 'Invalid redirect_uri');
      }
      let u: URL;
      try { u = new URL(entry); } catch { throw new OAuthHttpError(400, 'invalid_redirect_uri', 'Invalid redirect_uri'); }
      if (u.hash || !(u.protocol === 'https:' || ob.isLoopbackHttp(u))) {
        throw new OAuthHttpError(400, 'invalid_redirect_uri', 'Invalid redirect_uri');
      }
      redirectUris.push(entry);
    }
    let grantTypes = ['authorization_code', 'refresh_token'];
    if (b.grant_types !== undefined) {
      if (!Array.isArray(b.grant_types) || !b.grant_types.every((x) => typeof x === 'string')) {
        throw new OAuthHttpError(400, 'invalid_client_metadata', 'Invalid grant_types');
      }
      grantTypes = b.grant_types as string[];
      if (!grantTypes.every((g) => g === 'authorization_code' || g === 'refresh_token') || !grantTypes.includes('authorization_code')) {
        throw new OAuthHttpError(400, 'invalid_client_metadata', 'Invalid grant_types');
      }
    }
    let responseTypes = ['code'];
    if (b.response_types !== undefined) {
      if (!Array.isArray(b.response_types) || !b.response_types.every((x) => typeof x === 'string')) {
        throw new OAuthHttpError(400, 'invalid_client_metadata', 'Invalid response_types');
      }
      responseTypes = b.response_types as string[];
      if (!responseTypes.every((r) => r === 'code') || !responseTypes.includes('code')) {
        throw new OAuthHttpError(400, 'invalid_client_metadata', 'Invalid response_types');
      }
    }
    let authMethod: ob_OAuthMethod = 'none';
    if (b.token_endpoint_auth_method !== undefined) {
      const m = b.token_endpoint_auth_method;
      if (m !== 'none' && m !== 'client_secret_post' && m !== 'client_secret_basic') {
        throw new OAuthHttpError(400, 'invalid_client_metadata', 'Invalid token_endpoint_auth_method');
      }
      authMethod = m;
    }
    let scopes: string[];
    if (b.scope !== undefined) {
      if (typeof b.scope !== 'string' || b.scope.length > 256) {
        throw new OAuthHttpError(400, 'invalid_client_metadata', 'Invalid scope');
      }
      scopes = ob.parseScope(b.scope).filter((s) => ob.isSupportedScope(s));
    } else {
      scopes = [...ob.OAUTH_SCOPES];
    }
    if (!scopes.includes('ministudy.read') && !scopes.includes('ministudy.write')) {
      throw new OAuthHttpError(400, 'invalid_client_metadata', 'Read or write scope is required');
    }
    let clientName = 'DCR client';
    if (typeof b.client_name === 'string') {
      const cleaned = b.client_name.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 100).trim();
      if (cleaned) clientName = cleaned;
    }
    const ip = clientIp(c);
    const now = Date.now();
    let rate = dcrRate.get(ip);
    if (rate && now - rate.start >= ob.OAUTH_DCR_RATE_WINDOW_MS) { dcrRate.delete(ip); rate = undefined; }
    if (rate && rate.count >= ob.OAUTH_DCR_RATE_MAX) {
      throw new OAuthHttpError(429, 'temporarily_unavailable', 'Too many registrations', { 'Retry-After': '60' });
    }
    if (rate) rate.count++; else dcrRate.set(ip, { start: now, count: 1 });
    if (dcrRate.size > 1000) dcrRate.clear();
    auth.pruneOAuthClients();
    if (auth.countOAuthClients() >= ob.OAUTH_MAX_CLIENTS) {
      throw new OAuthHttpError(503, 'temporarily_unavailable', 'Client registration is temporarily unavailable');
    }
    const created = auth.createOAuthClient({
      clientName,
      redirectUris,
      scope: ob.normalizeScope(scopes),
      tokenEndpointAuthMethod: authMethod,
      source: 'dcr',
    });
    const resp: Record<string, unknown> = {
      client_id: created.clientId,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      redirect_uris: redirectUris,
      client_name: clientName,
      grant_types: grantTypes,
      response_types: responseTypes,
      token_endpoint_auth_method: authMethod,
      scope: ob.normalizeScope(scopes),
    };
    if (created.clientSecret !== null) {
      resp.client_secret = created.clientSecret;
      resp.client_secret_expires_at = 0;
    }
    return c.json(resp, 201, { 'Cache-Control': 'no-store' });
  } catch (e) {
    if (e instanceof OAuthHttpError) return httpError(c, e);
    throw e;
  }
}

type ob_OAuthMethod = 'none' | 'client_secret_post' | 'client_secret_basic';

// ---- authorize ---------------------------------------------------------------
const ERROR_PAGE = '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Invalid authorization request</title></head><body><h1>Invalid authorization request</h1><p>The authorization request could not be processed.</p></body></html>';

export function authorize(c: Context): Response {
  const issuer = issuerFor(c);
  if (!issuer) return oauthError(c, 404, 'not_found', 'OAuth is not enabled');
  const params = new URL(c.req.url).searchParams;
  try {
    const v = validateAuthorizeParams(c, params);
    const qs = new URLSearchParams();
    qs.set('client_id', v.client.clientId);
    qs.set('redirect_uri', v.redirectUri);
    qs.set('response_type', 'code');
    qs.set('code_challenge', v.codeChallenge);
    qs.set('code_challenge_method', 'S256');
    qs.set('scope', v.scope);
    qs.set('resource', v.resource);
    qs.set('iss', issuer);
    if (v.state !== undefined) qs.set('state', v.state);
    c.header('Cache-Control', 'no-store');
    return c.redirect(`/#authorize?${qs.toString()}`, 302);
  } catch (e) {
    if (e instanceof AuthorizeFailure) {
      if (e.stage === 'untrusted') {
        c.header('Cache-Control', 'no-store');
        return c.html(ERROR_PAGE, 400);
      }
      const redirectUri = params.get('redirect_uri') ?? '';
      const loc = buildRedirect(redirectUri, {
        error: e.code,
        error_description: e.message,
        state: safeState(params),
        iss: issuer,
      });
      c.header('Cache-Control', 'no-store');
      return c.redirect(loc, 302);
    }
    throw e;
  }
}

export function authorizeInfo(c: Context): Response {
  const issuer = issuerFor(c);
  if (!issuer) throw new AppError('NOT_FOUND', 'route not found');
  const s = currentOauthSession(c);
  if (!s) throw new AppError('UNAUTHENTICATED', 'Authentication required');
  const params = new URL(c.req.url).searchParams;
  let v: ValidatedAuthorize;
  try { v = validateAuthorizeParams(c, params); }
  catch (e) {
    if (e instanceof AuthorizeFailure) throw new AppError('VALIDATION', 'Invalid authorization request');
    throw e;
  }
  let redirectHost = '';
  try { redirectHost = new URL(v.redirectUri).host; } catch { redirectHost = ''; }
  const loopbackOnly = v.client.redirectUris.every((u) => {
    try { return ob.isLoopbackHttp(new URL(u)); } catch { return false; }
  });
  return c.json({
    username: s.username,
    client_id: v.client.clientId,
    client_name: v.client.clientName,
    redirect_uri: v.redirectUri,
    redirect_host: redirectHost,
    loopback_only: loopbackOnly,
    response_type: 'code',
    code_challenge: v.codeChallenge,
    code_challenge_method: 'S256',
    requested_scope: v.requestedScope,
    effective_scope: v.scope,
    mode: v.mode,
    can_read: v.scopes.includes('ministudy.read'),
    can_write: v.scopes.includes('ministudy.write'),
    resource: v.resource,
    state: v.state,
    iss: issuer,
  }, 200, { 'Cache-Control': 'no-store' });
}

export function consent(c: Context): Response {
  const issuer = issuerFor(c);
  if (!issuer) throw new AppError('NOT_FOUND', 'route not found');
  const s = currentOauthSession(c);
  if (!s) throw new AppError('UNAUTHENTICATED', 'Authentication required');
  const body = c.req.valid('json' as never) as unknown as {
    client_id: string; redirect_uri: string; response_type: string;
    code_challenge: string; code_challenge_method: string;
    scope: string; resource?: string; state?: string;
    decision: 'allow' | 'deny'; mode?: 'read' | 'write';
  };
  const params = new URLSearchParams();
  params.set('client_id', body.client_id);
  params.set('redirect_uri', body.redirect_uri);
  params.set('response_type', body.response_type);
  params.set('code_challenge', body.code_challenge);
  params.set('code_challenge_method', body.code_challenge_method);
  params.set('scope', body.scope);
  if (body.resource !== undefined) params.set('resource', body.resource);
  if (body.state !== undefined) params.set('state', body.state);
  let v: ValidatedAuthorize;
  try { v = validateAuthorizeParams(c, params); }
  catch (e) {
    if (e instanceof AuthorizeFailure) throw new AppError('VALIDATION', 'Invalid authorization request');
    throw e;
  }
  if (body.decision === 'deny') {
    const redirect = buildRedirect(v.redirectUri, {
      error: 'access_denied',
      error_description: 'The user denied the request',
      state: v.state,
      iss: issuer,
    });
    return c.json({ ok: true as const, redirect }, 200, { 'Cache-Control': 'no-store' });
  }
  const mode = body.mode ?? v.mode;
  if (mode === 'write' && !v.scopes.includes('ministudy.write')) throw new AppError('VALIDATION', 'Invalid authorization request');
  if (mode === 'read' && !v.scopes.includes('ministudy.read')) throw new AppError('VALIDATION', 'Invalid authorization request');
  const grantedScopes = mode === 'write'
    ? v.scopes
    : ['ministudy.read', ...(v.scopes.includes('offline_access') ? ['offline_access'] : [])];
  const created = auth.createOAuthAuthorization({
    userId: s.userId,
    keys: s.keys,
    clientId: v.client.clientId,
    redirectUri: v.redirectUri,
    scope: ob.normalizeScope(grantedScopes),
    mode,
    resource: v.resource,
    codeChallenge: v.codeChallenge,
  });
  const redirect = buildRedirect(v.redirectUri, { code: created.code, state: v.state, iss: issuer });
  return c.json({ ok: true as const, redirect }, 200, { 'Cache-Control': 'no-store' });
}

export function listGrants(c: Context): Response {
  const s = currentOauthSession(c);
  if (!s) throw new AppError('UNAUTHENTICATED', 'Authentication required');
  const grants = auth.listOAuthGrants(s.userId).map((g) => ({
    id: g.id,
    client_id: g.clientId,
    client_name: g.clientName,
    mode: g.mode,
    scope: g.scope,
    created_at: g.createdAt,
    last_used_at: g.lastUsedAt,
  }));
  return c.json({ grants }, 200, { 'Cache-Control': 'no-store' });
}

export function revokeGrant(c: Context): Response {
  const s = currentOauthSession(c);
  if (!s) throw new AppError('UNAUTHENTICATED', 'Authentication required');
  auth.revokeOAuthGrant(s.userId, parseIdLocal(c.req.param('id')));
  return c.json({ ok: true as const }, 200, { 'Cache-Control': 'no-store' });
}

// ---- token -------------------------------------------------------------------
export async function token(c: Context): Promise<Response> {
  const issuer = issuerFor(c);
  if (!issuer) return oauthError(c, 404, 'not_found', 'OAuth is not enabled');
  let throttleKey = '';
  try {
    requireForm(c);
    const raw = await readCapped(c, 8 * 1024);
    if (raw === null) throw new OAuthHttpError(413, 'invalid_request', 'Request body too large');
    const p = new URLSearchParams(raw);
    // Duplicate single-value params are ambiguous; reject early.
    for (const k of ['grant_type', 'code', 'refresh_token', 'client_id']) single(p, k);
    const presented = extractClient(c, p);
    throttleKey = `${clientIp(c)}:${presented.clientId}`;
    checkTokenThrottle(throttleKey);
    try {
      const client = auth.getOAuthClient(presented.clientId);
      if (!client) throw new OAuthHttpError(401, 'invalid_client', 'Invalid client authentication', basicHeaders(presented.usedBasic));
      checkClientAuth(client, presented);
      const grantType = p.get('grant_type');
      if (!grantType) throw new OAuthHttpError(400, 'invalid_request', 'grant_type is required');
      let pair: auth.OAuthTokenPair;
      if (grantType === 'authorization_code') {
        const code = p.get('code');
        const redirectUri = p.get('redirect_uri');
        const verifier = p.get('code_verifier');
        if (!code || !redirectUri || !verifier) throw new OAuthHttpError(400, 'invalid_request', 'Missing required parameters');
        const resource = requireResource(p.get('resource') ?? undefined, issuer);
        pair = auth.exchangeOAuthCode({ code, clientId: presented.clientId, redirectUri, codeVerifier: verifier, resource });
      } else if (grantType === 'refresh_token') {
        const rt = p.get('refresh_token');
        if (!rt) throw new OAuthHttpError(400, 'invalid_request', 'refresh_token is required');
        const resource = requireResource(p.get('resource') ?? undefined, issuer);
        pair = auth.refreshOAuthToken({
          refreshToken: rt, clientId: presented.clientId,
          scope: p.get('scope') ?? undefined, resource,
        });
      } else {
        throw new OAuthHttpError(400, 'unsupported_grant_type', 'Unsupported grant type');
      }
      tokenFails.delete(throttleKey);
      auth.touchOAuthClient(presented.clientId);
      const resp: Record<string, unknown> = {
        access_token: pair.accessToken,
        token_type: 'Bearer',
        expires_in: pair.expiresIn,
        scope: pair.scope,
      };
      if (pair.refreshToken !== null) resp.refresh_token = pair.refreshToken;
      return c.json(resp, 200, { 'Cache-Control': 'no-store', Pragma: 'no-cache' });
    } catch (e) {
      if (throttleKey) recordTokenFailure(throttleKey);
      if (e instanceof ob.OAuthTokenError) throw new OAuthHttpError(400, e.code, e.message);
      throw e;
    }
  } catch (e) {
    if (e instanceof OAuthHttpError) return httpError(c, e);
    throw e;
  }
}

// ---- revoke ------------------------------------------------------------------
export async function revoke(c: Context): Promise<Response> {
  const issuer = issuerFor(c);
  if (!issuer) return oauthError(c, 404, 'not_found', 'OAuth is not enabled');
  try {
    requireForm(c);
    const raw = await readCapped(c, 8 * 1024);
    if (raw === null) throw new OAuthHttpError(413, 'invalid_request', 'Request body too large');
    const p = new URLSearchParams(raw);
    const tok = p.get('token');
    if (!tok) throw new OAuthHttpError(400, 'invalid_request', 'token is required');
    let clientId: string | undefined;
    const hasBasic = /^Basic\s+/i.test((c.req.header('authorization') ?? '').trim());
    const formId = p.get('client_id');
    if (hasBasic || formId) {
      const presented = extractClient(c, p);
      const client = auth.getOAuthClient(presented.clientId);
      if (!client) throw new OAuthHttpError(401, 'invalid_client', 'Invalid client authentication', basicHeaders(presented.usedBasic));
      checkClientAuth(client, presented);
      clientId = presented.clientId;
    }
    auth.revokeOAuthToken({ token: tok, clientId });
    return c.body(null, 200, { 'Cache-Control': 'no-store' });
  } catch (e) {
    if (e instanceof OAuthHttpError) return httpError(c, e);
    throw e;
  }
}
