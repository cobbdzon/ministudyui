// OAuth constants, pure helpers and OAuth 2.1 storage. Storage borrows the
// auth.db handle from conn.ts; the pure helpers stay DB-free.
import { createHash } from 'node:crypto';
import type { Database } from 'bun:sqlite';
import * as store from '../store/index.js';
import * as vault from '../vault/index.js';
import { AppError } from '../errors.js';
import { db } from './conn.js';
import { appendLifecycle } from './journal.js';
import type { UserRow } from './index.js'; // type-only: erased, no runtime cycle

export const OAUTH_SCOPES = ['ministudy.read', 'ministudy.write', 'offline_access'] as const;
export type OAuthScope = (typeof OAUTH_SCOPES)[number];
export const OAUTH_ACCESS_TTL_SECONDS = 3600;
export const OAUTH_CODE_TTL_SECONDS = 600;
export const OAUTH_REFRESH_TTL_SECONDS = 90 * 86400;
export const OAUTH_CODE_PRUNE_SECONDS = 3600;
export const OAUTH_TOKEN_PRUNE_SECONDS = 30 * 86400;
export const OAUTH_DCR_CLIENT_TTL_SECONDS = 7 * 86400;
export const OAUTH_MAX_CLIENTS = 500;
export const OAUTH_MAX_DCR_CLIENTS = 400;
// Gemini (web) sends a 1112-char opaque state; no spec limit exists. Keep
// shared/schemas.ts OAuthConsentSchema in sync.
export const OAUTH_STATE_MAX_LENGTH = 2048;
export const OAUTH_DCR_RATE_MAX = 20;
export const OAUTH_DCR_RATE_WINDOW_MS = 10 * 60_000;
export const OAUTH_TOKEN_FAIL_MAX = 3;
export const OAUTH_TOKEN_FAIL_WINDOW_MS = 60_000;
export const OAUTH_RESOURCE_PATH = ''; // interop fallback: '/mcp'

export const OAUTH_CLIENT_ID_RE = /^msc_[0-9a-f]{32}$/;
export const OAUTH_ACCESS_RE = /^mso_([0-9a-f]{16})\.([A-Za-z0-9_-]{43})$/;
export const OAUTH_REFRESH_RE = /^msr_([0-9a-f]{16})\.([A-Za-z0-9_-]{43})$/;
export const OAUTH_CODE_RE = /^[A-Za-z0-9_-]{43}$/;
export const OAUTH_PKCE_RE = /^[A-Za-z0-9_-]{43}$/;
export const OAUTH_VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;

export interface OAuthKeys { enc: Uint8Array; idx: Uint8Array }

export class OAuthTokenError extends Error {
  constructor(
    public readonly code: 'invalid_grant' | 'invalid_scope' | 'invalid_target',
    message: string,
  ) { super(message); this.name = 'OAuthTokenError'; }
}

export function sha256Hex(input: string | Uint8Array): string {
  return createHash('sha256').update(input).digest('hex');
}

export function parseScope(input: string | null | undefined): string[] {
  if (!input) return [];
  const out: string[] = [];
  for (const part of input.split(/\s+/)) {
    const s = part.trim();
    if (!s || s === 'openid') continue;
    if (!out.includes(s)) out.push(s);
  }
  return out;
}

export function normalizeScope(scopes: string[]): string {
  const set = new Set(scopes);
  return OAUTH_SCOPES.filter((s) => set.has(s)).join(' ');
}

export function isSupportedScope(scope: string): boolean {
  return (OAUTH_SCOPES as readonly string[]).includes(scope);
}

export function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1';
}

export function isLoopbackHttp(url: URL): boolean {
  return url.protocol === 'http:' && isLoopbackHost(url.hostname);
}

export function redirectMatches(registered: string, presented: string): boolean {
  if (registered === presented) return true;
  let a: URL;
  let b: URL;
  try { a = new URL(registered); b = new URL(presented); } catch { return false; }
  if (!isLoopbackHttp(a) || !isLoopbackHttp(b)) return false;
  if (a.hash || b.hash) return false;
  const hostA = a.hostname.toLowerCase();
  const hostB = b.hostname.toLowerCase();
  const sameHost = hostA === hostB || (isLoopbackHost(hostA) && isLoopbackHost(hostB));
  if (!sameHost) return false;
  return a.pathname === b.pathname && a.search === b.search;
}

export function normalizeResource(input: string): string | null {
  let u: URL;
  try { u = new URL(input); } catch { return null; }
  if (u.username || u.password || u.hash || u.search) return null;
  if (u.protocol !== 'https:' && !isLoopbackHttp(u)) return null;
  let p = u.pathname;
  if (p.endsWith('/')) p = p.slice(0, -1);
  return u.origin + (p === '' ? '' : p);
}

export function resourceMatches(canonical: string, presented: string | undefined): boolean {
  if (presented === undefined || presented === '') return true;
  const normalized = normalizeResource(presented);
  if (!normalized) return false;
  if (normalized === canonical) return true;
  if (normalized === `${canonical}/mcp`) return true;
  const suffix = '/mcp';
  if (canonical.endsWith(suffix) && normalized === canonical.slice(0, -suffix.length)) return true;
  return false;
}

export function verifyPkceS256(verifier: string, challenge: string): boolean {
  if (typeof verifier !== 'string' || !OAUTH_VERIFIER_RE.test(verifier)) return false;
  if (!OAUTH_PKCE_RE.test(challenge)) return false;
  const computed = createHash('sha256').update(verifier, 'utf8').digest('base64url');
  return vault.constantTimeEqual(Buffer.from(computed, 'utf8'), Buffer.from(challenge, 'utf8'));
}

export function newTokenId(): string {
  return Buffer.from(vault.randomBytes(8)).toString('hex');
}

export function newSecret(): { text: string; bytes: Uint8Array } {
  const bytes = vault.randomBytes(32);
  return { text: Buffer.from(bytes).toString('base64url'), bytes };
}

export function newCode(): { text: string; bytes: Uint8Array } {
  return newSecret();
}

export function newAccessToken(): { token: string; tokenId: string; secret: Uint8Array } {
  const tokenId = newTokenId();
  const { text, bytes } = newSecret();
  return { token: `mso_${tokenId}.${text}`, tokenId, secret: bytes };
}

export function newRefreshToken(): { token: string; tokenId: string; secret: Uint8Array } {
  const tokenId = newTokenId();
  const { text, bytes } = newSecret();
  return { token: `msr_${tokenId}.${text}`, tokenId, secret: bytes };
}

// ---- OAuth 2.1 (MCP connectors) ---------------------------------------------
// Opaque tokens only. DB rows carry HKDF-wrapped subkey blobs keyed by the
// presented secret (same discipline as agent tokens); secrets are shown once.

export type OAuthTokenAuthMethod = 'none' | 'client_secret_post' | 'client_secret_basic';

export interface OAuthClient {
  id: number;
  clientId: string;
  clientSecretHash: string | null;
  source: 'dcr' | 'manual';
  clientName: string;
  redirectUris: string[];
  scope: string;
  tokenEndpointAuthMethod: OAuthTokenAuthMethod;
  createdAt: string;
  lastUsedAt: string | null;
}
export interface CreatedOAuthClient extends OAuthClient { clientSecret: string | null }

interface OAuthClientRow {
  id: number; client_id: string; client_secret_hash: string | null;
  source: 'dcr' | 'manual'; client_name: string; redirect_uris_json: string;
  scope: string; token_endpoint_auth_method: OAuthTokenAuthMethod;
  created_at: string; last_used_at: string | null;
}
interface OAuthGrantRow {
  id: number; user_id: number; client_id: string; mode: 'read' | 'write';
  scope: string; resource: string; refresh_wrap: string | null; refresh_salt: string | null;
  activated_at: string | null; created_at: string; last_used_at: string | null; revoked_at: string | null;
}
interface OAuthAccessRow {
  id: number; grant_id: number; token_id: string; wrap: string; salt: string;
  expires_at: string; revoked_at: string | null; created_at: string; last_used_at: string | null;
}
interface OAuthRefreshRow {
  id: number; grant_id: number; token_hash: string; expires_at: string;
  consumed_at: string | null; replaced_by: string | null; created_at: string;
}
interface OAuthCodeRow {
  id: number; code_id: string; code_hash: string; client_id: string; user_id: number;
  grant_id: number; redirect_uri: string; code_challenge: string; scope: string;
  mode: 'read' | 'write'; resource: string; pending_wrap: string | null; pending_salt: string | null;
  expires_at: string; consumed_at: string | null; created_at: string;
}

function clientFromRow(r: OAuthClientRow): OAuthClient {
  let redirectUris: string[] = [];
  try { const p = JSON.parse(r.redirect_uris_json) as unknown; if (Array.isArray(p)) redirectUris = p.filter((x): x is string => typeof x === 'string'); } catch { redirectUris = []; }
  return {
    id: r.id, clientId: r.client_id, clientSecretHash: r.client_secret_hash,
    source: r.source, clientName: r.client_name, redirectUris,
    scope: r.scope, tokenEndpointAuthMethod: r.token_endpoint_auth_method,
    createdAt: r.created_at, lastUsedAt: r.last_used_at,
  };
}

export function createOAuthClient(input: {
  clientName: string;
  redirectUris: string[];
  scope: string;
  tokenEndpointAuthMethod: OAuthTokenAuthMethod;
  source: 'dcr' | 'manual';
}): CreatedOAuthClient {
  if (!input.clientName || input.clientName.length > 100) throw new AppError('VALIDATION', 'Invalid client_name', 'client_name');
  if (!Array.isArray(input.redirectUris) || input.redirectUris.length < 1 || input.redirectUris.length > 10) {
    throw new AppError('VALIDATION', 'Invalid redirect_uris', 'redirect_uris');
  }
  const d = db();
  const clientId = `msc_${Buffer.from(vault.randomBytes(16)).toString('hex')}`;
  const confidential = input.tokenEndpointAuthMethod !== 'none';
  const sec = confidential ? newSecret() : null;
  try {
    const hash = sec ? sha256Hex(sec.text) : null;
    const res = store.runOn(d,
      'INSERT INTO oauth_clients(client_id, client_secret_hash, source, client_name, redirect_uris_json, scope, token_endpoint_auth_method) VALUES (?,?,?,?,?,?,?)',
      [clientId, hash, input.source, input.clientName, JSON.stringify(input.redirectUris), input.scope, input.tokenEndpointAuthMethod]);
    const row = store.getOn<OAuthClientRow>(d, 'SELECT * FROM oauth_clients WHERE id=?', [Number(res.lastInsertRowid)])!;
    return { ...clientFromRow(row), clientSecret: sec ? sec.text : null };
  } finally {
    if (sec) vault.zero(sec.bytes);
  }
}

export function getOAuthClient(clientId: string): OAuthClient | null {
  if (typeof clientId !== 'string') return null;
  const row = store.getOn<OAuthClientRow>(db(), 'SELECT * FROM oauth_clients WHERE client_id=?', [clientId]);
  return row ? clientFromRow(row) : null;
}

export function listOAuthClients(): Array<Omit<OAuthClient, 'clientSecretHash'>> {
  const rows = store.allOn<OAuthClientRow>(db(),
    'SELECT id, client_id, source, client_name, redirect_uris_json, scope, token_endpoint_auth_method, created_at, last_used_at FROM oauth_clients ORDER BY id DESC');
  return rows.map((r) => { const { clientSecretHash: _h, ...rest } = clientFromRow({ ...r, client_secret_hash: null }); return rest; });
}

export function deleteOAuthClient(clientId: string): void {
  const d = db();
  if (store.getOn(d, 'SELECT 1 AS one FROM oauth_clients WHERE client_id=?', [clientId])) {
    appendLifecycle({ type: 'revoke-client', clientId });
  }
  const r = store.runOn(d, 'DELETE FROM oauth_clients WHERE client_id=?', [clientId]);
  if (!r.changes) throw new AppError('NOT_FOUND', 'Client not found');
}

export function countOAuthClients(): number {
  return store.countOn(db(), 'SELECT COUNT(*) AS n FROM oauth_clients');
}

export function countOAuthClientsBySource(source: 'dcr' | 'manual'): number {
  return store.countOn(db(), 'SELECT COUNT(*) AS n FROM oauth_clients WHERE source=?', [source]);
}

export function pruneOAuthClients(): void {
  const d = db();
  // Revoked grants stop pinning their client once they age out (and no
  // unexpired refresh token remains to detect reuse against).
  store.runOn(d, `DELETE FROM oauth_grants
     WHERE revoked_at IS NOT NULL
       AND revoked_at < strftime('%Y-%m-%dT%H:%M:%fZ','now','-30 days')
       AND NOT EXISTS (SELECT 1 FROM oauth_refresh_tokens r
                        WHERE r.grant_id = oauth_grants.id
                          AND r.expires_at >= strftime('%Y-%m-%dT%H:%M:%fZ','now'))`);
  store.runOn(d, `DELETE FROM oauth_clients
     WHERE source = 'dcr'
       AND created_at < strftime('%Y-%m-%dT%H:%M:%fZ','now',?)
       AND NOT EXISTS (SELECT 1 FROM oauth_grants g WHERE g.client_id = oauth_clients.client_id AND g.revoked_at IS NULL)`,
    [`-${OAUTH_DCR_CLIENT_TTL_SECONDS} seconds`]);
}

export function touchOAuthClient(clientId: string): void {
  const d = db();
  const row = store.getOn<{ last_used_at: string | null }>(d, 'SELECT last_used_at FROM oauth_clients WHERE client_id=?', [clientId]);
  if (!row) return;
  const now = Date.now();
  if (!row.last_used_at || now - new Date(row.last_used_at).getTime() >= 60_000) {
    store.runOn(d, "UPDATE oauth_clients SET last_used_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE client_id=?", [clientId]);
  }
}

function pruneOAuth(d: Database): void {
  store.runOn(d, "DELETE FROM oauth_codes WHERE expires_at < strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 hour')");
  store.runOn(d, `DELETE FROM oauth_grants
     WHERE activated_at IS NULL
       AND created_at < strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 hour')
       AND NOT EXISTS (SELECT 1 FROM oauth_access_tokens a WHERE a.grant_id = oauth_grants.id)
       AND NOT EXISTS (SELECT 1 FROM oauth_refresh_tokens r WHERE r.grant_id = oauth_grants.id)`);
  store.runOn(d, `DELETE FROM oauth_access_tokens
     WHERE (revoked_at IS NOT NULL OR expires_at < strftime('%Y-%m-%dT%H:%M:%fZ','now'))
       AND created_at < strftime('%Y-%m-%dT%H:%M:%fZ','now','-30 days')`);
  // Retention is by the token's own expiry (+30d buffer), never by age: a
  // consumed token must survive long enough for reuse to be detected.
  store.runOn(d, `DELETE FROM oauth_refresh_tokens
     WHERE expires_at < strftime('%Y-%m-%dT%H:%M:%fZ','now','-30 days')`);
}

export function revokeGrantFamily(d: Database, grantId: number, now: string): void {
  const grant = store.getOn<OAuthGrantRow>(d, 'SELECT * FROM oauth_grants WHERE id=?', [grantId]);
  if (grant && !grant.revoked_at) appendLifecycle({ type: 'revoke-grant', grantId, userId: grant.user_id });
  store.runOn(d, 'UPDATE oauth_grants SET revoked_at=? WHERE id=? AND revoked_at IS NULL', [now, grantId]);
  store.runOn(d, 'UPDATE oauth_access_tokens SET revoked_at=? WHERE grant_id=? AND revoked_at IS NULL', [now, grantId]);
}

export interface OAuthAuthorizationCreated {
  code: string;
  redirectUri: string;
  grantId: number;
  expiresAt: string;
}

export function createOAuthAuthorization(input: {
  userId: number;
  keys: OAuthKeys;
  clientId: string;
  redirectUri: string;
  scope: string;
  mode: 'read' | 'write';
  resource: string;
  codeChallenge: string;
}): OAuthAuthorizationCreated {
  const d = db();
  const now = new Date().toISOString();
  const expiresAt = new Date(Date.now() + OAUTH_CODE_TTL_SECONDS * 1000).toISOString();
  const codeObj = newCode();
  const codeId = newTokenId();
  try {
    return store.txOn(d, () => {
      pruneOAuth(d);
      const client = store.getOn<OAuthClientRow>(d, 'SELECT * FROM oauth_clients WHERE client_id=?', [input.clientId]);
      if (!client) throw new AppError('VALIDATION', 'Invalid authorization request');
      const clientObj = clientFromRow(client);
      if (!clientObj.redirectUris.some((u) => redirectMatches(u, input.redirectUri))) {
        throw new AppError('VALIDATION', 'Invalid authorization request');
      }
      const scopes = parseScope(input.scope);
      const cap = parseScope(client.scope);
      if (!scopes.every((s) => cap.includes(s))) throw new AppError('VALIDATION', 'Invalid authorization request');
      if (input.mode === 'write' && !scopes.includes('ministudy.write')) throw new AppError('VALIDATION', 'Invalid authorization request');
      if (input.mode === 'read' && !scopes.includes('ministudy.read')) throw new AppError('VALIDATION', 'Invalid authorization request');
      if (!OAUTH_PKCE_RE.test(input.codeChallenge)) throw new AppError('VALIDATION', 'Invalid authorization request');
      // Re-consent replaces any prior grant for (user, client, resource).
      const prior = store.allOn<{ id: number }>(d,
        'SELECT id FROM oauth_grants WHERE user_id=? AND client_id=? AND resource=? AND revoked_at IS NULL',
        [input.userId, input.clientId, input.resource]);
      for (const p of prior) revokeGrantFamily(d, p.id, now);
      const g = store.runOn(d,
        'INSERT INTO oauth_grants(user_id, client_id, mode, scope, resource) VALUES (?,?,?,?,?)',
        [input.userId, input.clientId, input.mode, normalizeScope(scopes), input.resource]);
      const grantId = Number(g.lastInsertRowid);
      const pending = vault.sealSubkeys(codeObj.bytes, 'wrap.oauth-code.v1', `wrap.oauth-code.${codeId}`, input.keys);
      store.runOn(d,
        'INSERT INTO oauth_codes(code_id, code_hash, client_id, user_id, grant_id, redirect_uri, code_challenge, scope, mode, resource, pending_wrap, pending_salt, expires_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
        [codeId, sha256Hex(codeObj.text), input.clientId, input.userId, grantId,
          input.redirectUri, input.codeChallenge, normalizeScope(scopes), input.mode, input.resource,
          pending.wrap, pending.salt, expiresAt]);
      return { code: codeObj.text, redirectUri: input.redirectUri, grantId, expiresAt };
    });
  } finally {
    vault.zero(codeObj.bytes);
  }
}

export interface OAuthTokenPair {
  accessToken: string;
  refreshToken: string | null;
  expiresIn: number;
  scope: string;
  mode: 'read' | 'write';
}

export function exchangeOAuthCode(input: {
  code: string;
  clientId: string;
  redirectUri: string;
  codeVerifier: string;
  resource: string;
}): OAuthTokenPair {
  if (typeof input.code !== 'string' || !OAUTH_CODE_RE.test(input.code)) {
    throw new OAuthTokenError('invalid_grant', 'Invalid authorization code');
  }
  const d = db();
  const now = new Date().toISOString();
  let outcome: { pair?: OAuthTokenPair; error?: OAuthTokenError } = {};
  store.txOn(d, () => {
    pruneOAuth(d);
    const fail = (code: 'invalid_grant' | 'invalid_scope' | 'invalid_target', msg: string) => {
      outcome = { error: new OAuthTokenError(code, msg) };
    };
    const row = store.getOn<OAuthCodeRow>(d, 'SELECT * FROM oauth_codes WHERE code_hash=?', [sha256Hex(input.code)]);
    if (!row) { fail('invalid_grant', 'Invalid authorization code'); return; }
    if (row.client_id !== input.clientId) { fail('invalid_grant', 'Invalid authorization code'); return; }
    if (!redirectMatches(row.redirect_uri, input.redirectUri)) { fail('invalid_grant', 'Invalid authorization code'); return; }
    if (row.resource !== input.resource) { fail('invalid_target', 'Resource does not match this server'); return; }
    const consume = () => store.runOn(d,
      "UPDATE oauth_codes SET consumed_at=?, pending_wrap=NULL, pending_salt=NULL WHERE id=?", [now, row.id]);
    if (row.consumed_at) {
      revokeGrantFamily(d, row.grant_id, now);
      fail('invalid_grant', 'Invalid authorization code');
      return;
    }
    if (new Date(row.expires_at).getTime() <= Date.now()) { consume(); fail('invalid_grant', 'Invalid authorization code'); return; }
    const user = store.getOn<UserRow>(d, 'SELECT * FROM users WHERE id=?', [row.user_id]);
    const grant = store.getOn<OAuthGrantRow>(d, 'SELECT * FROM oauth_grants WHERE id=?', [row.grant_id]);
    if (!user || user.disabled_at || !grant || grant.revoked_at) { consume(); fail('invalid_grant', 'Invalid authorization code'); return; }
    if (!verifyPkceS256(input.codeVerifier, row.code_challenge)) { consume(); fail('invalid_grant', 'Invalid authorization code'); return; }
    if (!row.pending_wrap || !row.pending_salt) { consume(); fail('invalid_grant', 'Invalid authorization code'); return; }
    const codeBytes = Buffer.from(input.code, 'base64url');
    let keys: OAuthKeys | null = null;
    let accessSecret: Uint8Array | null = null;
    let refreshSecret: Uint8Array | null = null;
    try {
      keys = vault.openSubkeys(codeBytes, row.pending_salt, 'wrap.oauth-code.v1', `wrap.oauth-code.${row.code_id}`, row.pending_wrap);
      if (!keys) { consume(); fail('invalid_grant', 'Invalid authorization code'); return; }
      const access = newAccessToken();
      accessSecret = access.secret;
      const sealedAccess = vault.sealSubkeys(access.secret, 'wrap.oauth-access.v1', `wrap.oauth-access.${grant.id}.${access.tokenId}`, keys);
      const accessExpires = new Date(Date.now() + OAUTH_ACCESS_TTL_SECONDS * 1000).toISOString();
      store.runOn(d,
        'INSERT INTO oauth_access_tokens(grant_id, token_id, wrap, salt, expires_at) VALUES (?,?,?,?,?)',
        [grant.id, access.tokenId, sealedAccess.wrap, sealedAccess.salt, accessExpires]);
      let refreshToken: string | null = null;
      if (parseScope(grant.scope).includes('offline_access')) {
        const refresh = newRefreshToken();
        refreshSecret = refresh.secret;
        const sealedRefresh = vault.sealSubkeys(refresh.secret, 'wrap.oauth-refresh.v1', `wrap.oauth-refresh.${grant.id}`, keys);
        const refreshExpires = new Date(Date.now() + OAUTH_REFRESH_TTL_SECONDS * 1000).toISOString();
        store.runOn(d,
          'INSERT INTO oauth_refresh_tokens(grant_id, token_hash, expires_at) VALUES (?,?,?)',
          [grant.id, sha256Hex(refresh.token), refreshExpires]);
        store.runOn(d, 'UPDATE oauth_grants SET refresh_wrap=?, refresh_salt=? WHERE id=?',
          [sealedRefresh.wrap, sealedRefresh.salt, grant.id]);
        refreshToken = refresh.token;
      }
      store.runOn(d, 'UPDATE oauth_grants SET activated_at=? WHERE id=?', [now, grant.id]);
      consume();
      outcome = { pair: { accessToken: access.token, refreshToken, expiresIn: OAUTH_ACCESS_TTL_SECONDS, scope: grant.scope, mode: grant.mode } };
    } finally {
      vault.zero(codeBytes); vault.zero(keys?.enc); vault.zero(keys?.idx); vault.zero(accessSecret); vault.zero(refreshSecret);
    }
  });
  if (outcome.error) throw outcome.error;
  return outcome.pair!;
}

export function refreshOAuthToken(input: {
  refreshToken: string;
  clientId: string;
  scope?: string;
  resource: string;
}): OAuthTokenPair {
  const m = typeof input.refreshToken === 'string' ? OAUTH_REFRESH_RE.exec(input.refreshToken) : null;
  if (!m) throw new OAuthTokenError('invalid_grant', 'Invalid refresh token');
  const d = db();
  const now = new Date().toISOString();
  let outcome: { pair?: OAuthTokenPair; error?: OAuthTokenError } = {};
  store.txOn(d, () => {
    pruneOAuth(d);
    const fail = (code: 'invalid_grant' | 'invalid_scope' | 'invalid_target', msg: string) => {
      outcome = { error: new OAuthTokenError(code, msg) };
    };
    const row = store.getOn<OAuthRefreshRow>(d, 'SELECT * FROM oauth_refresh_tokens WHERE token_hash=?', [sha256Hex(input.refreshToken)]);
    if (!row) { fail('invalid_grant', 'Invalid refresh token'); return; }
    const grant = store.getOn<OAuthGrantRow>(d, 'SELECT * FROM oauth_grants WHERE id=?', [row.grant_id]);
    if (!grant) { fail('invalid_grant', 'Invalid refresh token'); return; }
    if (grant.client_id !== input.clientId) { fail('invalid_grant', 'Invalid refresh token'); return; }
    if (grant.resource !== input.resource) { fail('invalid_target', 'Resource does not match this server'); return; }
    if (input.scope !== undefined && normalizeScope(parseScope(input.scope)) !== grant.scope) {
      fail('invalid_scope', 'Scope does not match the grant'); return;
    }
    if (row.consumed_at) {
      revokeGrantFamily(d, grant.id, now);
      fail('invalid_grant', 'Invalid refresh token');
      return;
    }
    const user = store.getOn<UserRow>(d, 'SELECT * FROM users WHERE id=?', [grant.user_id]);
    if (new Date(row.expires_at).getTime() <= Date.now() || grant.revoked_at || !user || user.disabled_at ||
      !grant.refresh_wrap || !grant.refresh_salt) {
      fail('invalid_grant', 'Invalid refresh token'); return;
    }
    const secretBytes = Buffer.from(m[2]!, 'base64url');
    let keys: OAuthKeys | null = null;
    let accessSecret: Uint8Array | null = null;
    let refreshSecret: Uint8Array | null = null;
    try {
      keys = vault.openSubkeys(secretBytes, grant.refresh_salt, 'wrap.oauth-refresh.v1', `wrap.oauth-refresh.${grant.id}`, grant.refresh_wrap);
      if (!keys) { fail('invalid_grant', 'Invalid refresh token'); return; }
      const access = newAccessToken();
      accessSecret = access.secret;
      const refresh = newRefreshToken();
      refreshSecret = refresh.secret;
      const newHash = sha256Hex(refresh.token);
      revokeGrantFamilyAccessOnly(d, grant.id, now);
      store.runOn(d, 'UPDATE oauth_refresh_tokens SET consumed_at=?, replaced_by=? WHERE id=?', [now, newHash, row.id]);
      const sealedRefresh = vault.sealSubkeys(refresh.secret, 'wrap.oauth-refresh.v1', `wrap.oauth-refresh.${grant.id}`, keys);
      const refreshExpires = new Date(Date.now() + OAUTH_REFRESH_TTL_SECONDS * 1000).toISOString();
      store.runOn(d, 'INSERT INTO oauth_refresh_tokens(grant_id, token_hash, expires_at) VALUES (?,?,?)',
        [grant.id, newHash, refreshExpires]);
      store.runOn(d, 'UPDATE oauth_grants SET refresh_wrap=?, refresh_salt=?, last_used_at=? WHERE id=?',
        [sealedRefresh.wrap, sealedRefresh.salt, now, grant.id]);
      const sealedAccess = vault.sealSubkeys(access.secret, 'wrap.oauth-access.v1', `wrap.oauth-access.${grant.id}.${access.tokenId}`, keys);
      const accessExpires = new Date(Date.now() + OAUTH_ACCESS_TTL_SECONDS * 1000).toISOString();
      store.runOn(d, 'INSERT INTO oauth_access_tokens(grant_id, token_id, wrap, salt, expires_at) VALUES (?,?,?,?,?)',
        [grant.id, access.tokenId, sealedAccess.wrap, sealedAccess.salt, accessExpires]);
      outcome = { pair: { accessToken: access.token, refreshToken: refresh.token, expiresIn: OAUTH_ACCESS_TTL_SECONDS, scope: grant.scope, mode: grant.mode } };
    } finally {
      vault.zero(secretBytes); vault.zero(keys?.enc); vault.zero(keys?.idx); vault.zero(accessSecret); vault.zero(refreshSecret);
    }
  });
  if (outcome.error) throw outcome.error;
  return outcome.pair!;
}

function revokeGrantFamilyAccessOnly(d: Database, grantId: number, now: string): void {
  store.runOn(d, 'UPDATE oauth_access_tokens SET revoked_at=? WHERE grant_id=? AND revoked_at IS NULL', [now, grantId]);
}

export interface OAuthUnlock {
  userId: number; username: string; mode: 'read' | 'write';
  tokenId: string; grantId: number; clientName: string; label: string; keys: OAuthKeys;
}

export function unlockWithOAuthAccessToken(token: string, expectedResource: string): OAuthUnlock {
  const fail = () => new AppError('UNAUTHENTICATED', 'Invalid token');
  const m = typeof token === 'string' ? OAUTH_ACCESS_RE.exec(token) : null;
  if (!m) throw fail();
  const [, tokenId, secretText] = m as unknown as [string, string, string];
  const d = db();
  const row = store.getOn<OAuthAccessRow>(d, 'SELECT * FROM oauth_access_tokens WHERE token_id=?', [tokenId]);
  const salt = row ? Buffer.from(row.salt, 'base64') : vault.randomBytes(16);
  const secret = Buffer.from(secretText, 'base64url');
  if (Buffer.from(secret).toString('base64url') !== secretText) { vault.zero(secret); vault.zero(salt); throw fail(); }
  let kek: Uint8Array | null = null;
  let blob: Uint8Array | null = null;
  try {
    kek = vault.hkdfSha256(secret, salt, Buffer.from('wrap.oauth-access.v1', 'utf8'), 32);
    if (!row) {
      const dummy = vault.sealRaw(kek, 'wrap.dummy', new Uint8Array(64));
      vault.openRaw(kek, 'wrap.dummy', dummy);
      throw fail();
    }
    blob = vault.openRaw(kek, `wrap.oauth-access.${row.grant_id}.${row.token_id}`, row.wrap);
    if (!blob || blob.length !== 64 || row.revoked_at) throw fail();
    if (new Date(row.expires_at).getTime() <= Date.now()) throw fail();
    const grant = store.getOn<OAuthGrantRow>(d, 'SELECT * FROM oauth_grants WHERE id=?', [row.grant_id]);
    if (!grant || grant.revoked_at || grant.resource !== expectedResource) throw fail();
    const user = store.getOn<UserRow>(d, 'SELECT * FROM users WHERE id=?', [grant.user_id]);
    if (!user || user.disabled_at) throw fail();
    const nowMs = Date.now();
    const touched = (ts: string | null) => !ts || nowMs - new Date(ts).getTime() >= 60_000;
    if (touched(row.last_used_at)) {
      store.runOn(d, "UPDATE oauth_access_tokens SET last_used_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?", [row.id]);
    }
    if (touched(grant.last_used_at)) {
      store.runOn(d, "UPDATE oauth_grants SET last_used_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?", [grant.id]);
    }
    const client = store.getOn<{ client_name: string }>(d,
      'SELECT client_name FROM oauth_clients WHERE client_id=?', [grant.client_id]);
    const clientName = client?.client_name ?? 'Connected app';
    const keys = { enc: blob.slice(0, 32), idx: blob.slice(32, 64) };
    return {
      userId: grant.user_id, username: user.username, mode: grant.mode, tokenId: row.token_id,
      grantId: grant.id, clientName, label: clientName, keys,
    };
  } finally {
    vault.zero(secret); vault.zero(salt); vault.zero(kek); vault.zero(blob);
  }
}

/** KDF-free recheck used immediately before a tool runs. */
export function revalidateOAuthAccess(tokenId: string, grantId: number, userId: number): boolean {
  try {
    const d = db();
    const row = store.getOn<OAuthAccessRow>(d, 'SELECT * FROM oauth_access_tokens WHERE token_id=?', [tokenId]);
    if (!row || row.grant_id !== grantId || row.revoked_at) return false;
    if (new Date(row.expires_at).getTime() <= Date.now()) return false;
    const grant = store.getOn<OAuthGrantRow>(d, 'SELECT * FROM oauth_grants WHERE id=?', [grantId]);
    if (!grant || grant.user_id !== userId || grant.revoked_at) return false;
    const user = store.getOn<UserRow>(d, 'SELECT * FROM users WHERE id=?', [userId]);
    return !!user && !user.disabled_at;
  } catch { return false; }
}

export function revokeOAuthToken(input: { token: string; clientId?: string }): void {
  const d = db();
  const now = new Date().toISOString();
  const token = input.token ?? '';
  if (OAUTH_ACCESS_RE.test(token)) {
    const m = OAUTH_ACCESS_RE.exec(token)!;
    const row = store.getOn<OAuthAccessRow>(d, 'SELECT * FROM oauth_access_tokens WHERE token_id=?', [m[1]]);
    if (!row) return;
    const grant = store.getOn<OAuthGrantRow>(d, 'SELECT * FROM oauth_grants WHERE id=?', [row.grant_id]);
    if (input.clientId && (!grant || grant.client_id !== input.clientId)) return;
    // Possession of the id alone must not revoke: the presented secret has
    // to open the row's wrap (same derivation as unlock) before we act.
    const secret = Buffer.from(m[2]!, 'base64url');
    let kek: Uint8Array | null = null;
    let blob: Uint8Array | null = null;
    try {
      kek = vault.hkdfSha256(secret, Buffer.from(row.salt, 'base64'), Buffer.from('wrap.oauth-access.v1', 'utf8'), 32);
      blob = vault.openRaw(kek, `wrap.oauth-access.${row.grant_id}.${row.token_id}`, row.wrap);
      if (!blob || blob.length !== 64) return;
      appendLifecycle({ type: 'revoke-token', tokenId: row.token_id, grantId: row.grant_id, userId: grant?.user_id });
      store.runOn(d, 'UPDATE oauth_access_tokens SET revoked_at=? WHERE id=? AND revoked_at IS NULL', [now, row.id]);
    } finally {
      vault.zero(secret); vault.zero(kek); vault.zero(blob);
    }
    return;
  }
  if (OAUTH_REFRESH_RE.test(token)) {
    const row = store.getOn<OAuthRefreshRow>(d, 'SELECT * FROM oauth_refresh_tokens WHERE token_hash=?', [sha256Hex(token)]);
    if (!row || row.consumed_at) return;
    const grant = store.getOn<OAuthGrantRow>(d, 'SELECT * FROM oauth_grants WHERE id=?', [row.grant_id]);
    if (input.clientId && (!grant || grant.client_id !== input.clientId)) return;
    store.txOn(d, () => revokeGrantFamily(d, row.grant_id, now));
  }
}

export interface OAuthGrantSummary {
  id: number; clientId: string; clientName: string;
  mode: 'read' | 'write'; scope: string;
  createdAt: string; lastUsedAt: string | null;
}

export function listOAuthGrants(userId: number): OAuthGrantSummary[] {
  const rows = store.allOn<OAuthGrantSummary & { client_id: string }>(db(),
    `SELECT g.id AS id, g.client_id AS client_id, c.client_name AS client_name,
            g.mode AS mode, g.scope AS scope, g.created_at AS created_at, g.last_used_at AS last_used_at
       FROM oauth_grants g JOIN oauth_clients c ON c.client_id = g.client_id
      WHERE g.user_id=? AND g.activated_at IS NOT NULL AND g.revoked_at IS NULL
      ORDER BY g.id DESC`, [userId]) as unknown as Array<{
      id: number; client_id: string; client_name: string; mode: 'read' | 'write';
      scope: string; created_at: string; last_used_at: string | null;
    }>;
  return rows.map((r) => ({
    id: r.id, clientId: r.client_id, clientName: r.client_name,
    mode: r.mode, scope: r.scope, createdAt: r.created_at, lastUsedAt: r.last_used_at,
  }));
}

export function revokeOAuthGrant(userId: number, grantId: number): void {
  const d = db();
  const now = new Date().toISOString();
  store.txOn(d, () => {
    const row = store.getOn<OAuthGrantRow>(d,
      'SELECT * FROM oauth_grants WHERE id=? AND user_id=? AND revoked_at IS NULL', [grantId, userId]);
    if (!row) throw new AppError('NOT_FOUND', 'Grant not found');
    revokeGrantFamily(d, grantId, now);
  });
}

export function revokeOAuthGrantsForUser(userId: number): void {
  const d = db();
  const now = new Date().toISOString();
  store.txOn(d, () => {
    const rows = store.allOn<{ id: number }>(d,
      'SELECT id FROM oauth_grants WHERE user_id=? AND revoked_at IS NULL', [userId]);
    for (const r of rows) revokeGrantFamily(d, r.id, now);
  });
}

