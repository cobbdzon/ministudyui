// OAuth 2.1 connector matrix: box mechanics, HTTP endpoints, /mcp dispatch.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { app, config } from '../src/http/app.js';
import { loadConfig } from '../src/http/config.js';
import { resetMcpThrottles } from '../src/http/mcp.js';
import { resetOAuthThrottles } from '../src/http/oauth.js';
import * as session from '../src/http/session.js';
import * as auth from '../src/boxes/auth/index.js';
import * as ob from '../src/boxes/auth/oauth.js';
import * as scope from '../src/boxes/scope/index.js';
import * as userdb from '../src/boxes/userdb/index.js';
import { consentCard } from '../web/views/authorize.js';

const HOST = '127.0.0.1:3000';
const ORIGIN = `http://${HOST}`;
const MCP_URL = `${ORIGIN}/mcp`;
const TMP_BASE = '/tmp/opencode';
const COST = { kdfCost: { N: 16, r: 8, p: 1 } };
const PASS = 'a long oauth test passphrase';
const CHALLENGE = 'A'.repeat(43);
const VERIFIER = 'v'.repeat(43);
const INIT = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };

let tmp = '';
let authDb: Database;
let mainAuthPath = '';
let savedEnv: Record<string, string | undefined> = {};
let savedConfig: Record<string, unknown> = {};
let seq = 0;

interface TestUser { id: number; username: string; keys: { enc: Uint8Array; idx: Uint8Array } }

function pkce(verifier: string): string {
  return createHash('sha256').update(verifier, 'utf8').digest('base64url');
}
function copyKeys(k: { enc: Uint8Array; idx: Uint8Array }) {
  return { enc: new Uint8Array(k.enc), idx: new Uint8Array(k.idx) };
}
async function makeUser(prefix = 'oauthuser'): Promise<TestUser> {
  seq++;
  const username = `${prefix}${seq}`.slice(0, 32);
  const created = await auth.createUser({ username, passphrase: PASS, admin: false, ...COST });
  const unlocked = await auth.login(username, PASS, undefined, COST);
  return { id: created.user.id, username, keys: unlocked.keys };
}
function makeClient(over: Partial<Parameters<typeof auth.createOAuthClient>[0]> = {}) {
  return auth.createOAuthClient({
    clientName: over.clientName ?? 'Test App',
    redirectUris: over.redirectUris ?? ['https://app.example.com/callback'],
    scope: over.scope ?? 'ministudy.read ministudy.write offline_access',
    tokenEndpointAuthMethod: over.tokenEndpointAuthMethod ?? 'none',
    source: over.source ?? 'manual',
  });
}
function makeSession(u: TestUser): string {
  return session.create({ userId: u.id, username: u.username, isAdmin: false, epoch: auth.passphraseEpoch(u.id)!, keys: copyKeys(u.keys), db: userdb.open(u.id) });
}
function authzQuery(clientId: string, over: Record<string, string | undefined> = {}): URLSearchParams {
  const q = new URLSearchParams();
  const base: Record<string, string | undefined> = {
    client_id: clientId,
    redirect_uri: 'https://app.example.com/callback',
    response_type: 'code',
    code_challenge: pkce(VERIFIER),
    code_challenge_method: 'S256',
    scope: 'ministudy.read ministudy.write offline_access',
    resource: ORIGIN,
    state: 'state-123',
  };
  for (const [k, v] of Object.entries({ ...base, ...over })) if (v !== undefined) q.set(k, v);
  return q;
}
async function authorizeReq(q: URLSearchParams): Promise<Response> {
  return app.request(`/oauth/authorize?${q.toString()}`, { headers: { host: HOST } });
}
function fragmentParams(location: string): URLSearchParams {
  const hash = location.slice(location.indexOf('#'));
  const q = hash.indexOf('?');
  return new URLSearchParams(q < 0 ? '' : hash.slice(q + 1));
}
async function httpConsent(u: TestUser, clientId: string, over: Record<string, string | undefined> = {},
  consentOver: Record<string, unknown> = {}): Promise<{ code: string; redirect: string; info: Record<string, unknown> }> {
  const sid = makeSession(u);
  try {
    const q = authzQuery(clientId, over);
    const res = await authorizeReq(q);
    expect(res.status).toBe(302);
    const loc = res.headers.get('location') ?? '';
    expect(loc.startsWith('/#authorize?')).toBe(true);
    const frag = fragmentParams(loc);
    const infoRes = await app.request(`/api/oauth/authorize-info?${frag.toString()}`, {
      headers: { host: HOST, cookie: `ms_session=${sid}` },
    });
    expect(infoRes.status).toBe(200);
    const info = await infoRes.json() as Record<string, unknown>;
    const consentRes = await app.request('/api/oauth/consent', {
      method: 'POST',
      headers: { host: HOST, cookie: `ms_session=${sid}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        client_id: info.client_id,
        redirect_uri: info.redirect_uri,
        response_type: info.response_type,
        code_challenge: info.code_challenge,
        code_challenge_method: info.code_challenge_method,
        scope: info.effective_scope,
        resource: info.resource,
        state: info.state,
        decision: 'allow',
        mode: info.mode,
        ...consentOver,
      }),
    });
    expect(consentRes.status).toBe(200);
    const body = await consentRes.json() as { redirect: string };
    const redir = new URL(body.redirect);
    const code = redir.searchParams.get('code') ?? '';
    expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/);
    return { code, redirect: body.redirect, info };
  } finally {
    session.destroy(sid);
  }
}
async function tokenPost(form: Record<string, string>, extra: Record<string, string> = {}): Promise<Response> {
  return app.request('/oauth/token', {
    method: 'POST',
    headers: { host: HOST, 'content-type': 'application/x-www-form-urlencoded', ...extra },
    body: new URLSearchParams(form).toString(),
  });
}
async function exchangeHttp(code: string, clientId: string,
  over: Record<string, string> = {}, extraHeaders: Record<string, string> = {}): Promise<Response> {
  return tokenPost({
    grant_type: 'authorization_code',
    code,
    client_id: clientId,
    redirect_uri: 'https://app.example.com/callback',
    code_verifier: VERIFIER,
    resource: ORIGIN,
    ...over,
  }, extraHeaders);
}
async function refreshHttp(refreshToken: string, clientId: string,
  over: Record<string, string> = {}): Promise<Response> {
  return tokenPost({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: clientId,
    resource: ORIGIN,
    ...over,
  });
}
async function connect(token: string): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(MCP_URL), {
    requestInit: { headers: { Authorization: `Bearer ${token}`, Host: HOST } },
    fetch: async (url, init) => app.request(url, init),
  });
  const client = new Client({ name: 'oauth-test', version: '1.0.0' });
  await client.connect(transport);
  return client;
}
async function rawMcp(token?: string, headers: Record<string, string> = {}): Promise<Response> {
  return app.request('/mcp', {
    method: 'POST',
    headers: {
      host: HOST,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-06-18',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: JSON.stringify(INIT),
  });
}
function toolText(result: unknown): string {
  const r = result as { content?: Array<{ type?: string; text?: string }> };
  const c = r.content?.[0];
  if (!c || typeof c.text !== 'string') throw new Error('expected text content');
  return c.text;
}
function boxAuthorization(u: TestUser, clientId: string,
  over: Partial<Parameters<typeof auth.createOAuthAuthorization>[0]> = {}) {
  return auth.createOAuthAuthorization({
    userId: u.id,
    keys: u.keys,
    clientId,
    redirectUri: 'https://app.example.com/callback',
    scope: 'ministudy.read ministudy.write offline_access',
    mode: 'write',
    resource: ORIGIN,
    codeChallenge: pkce(VERIFIER),
    ...over,
  });
}

beforeAll(() => {
  savedEnv = {
    PUBLIC_ORIGIN: process.env.PUBLIC_ORIGIN,
    OAUTH_ENABLED: process.env.OAUTH_ENABLED,
    OAUTH_DCR_ENABLED: process.env.OAUTH_DCR_ENABLED,
    PORT: process.env.PORT,
    DATA_DIR: process.env.DATA_DIR,
  };
  savedConfig = { ...config };
  delete process.env.PUBLIC_ORIGIN;
  delete process.env.OAUTH_ENABLED;
  delete process.env.OAUTH_DCR_ENABLED;
  process.env.PORT = '3000';
  Object.assign(config, loadConfig());
  tmp = mkdtempSync(join(TMP_BASE, 'ms-oauth-'));
  process.env.DATA_DIR = tmp;
  mainAuthPath = join(tmp, 'auth.db');
  authDb = auth.open(mainAuthPath);
  auth.migrate();
});

afterAll(() => {
  session.clear();
  userdb.closeAll();
  auth.close();
  resetOAuthThrottles();
  resetMcpThrottles();
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  Object.assign(config, savedConfig);
  rmSync(tmp, { recursive: true, force: true });
});

beforeEach(() => {
  resetOAuthThrottles();
  resetMcpThrottles();
  scope.clearTestFallback();
});

describe('pure helpers', () => {
  test('scope parse/normalize strips openid and orders canonically', () => {
    expect(ob.parseScope('offline_access openid ministudy.write ministudy.write')).toEqual(['offline_access', 'ministudy.write']);
    expect(ob.normalizeScope(['offline_access', 'ministudy.write'])).toBe('ministudy.write offline_access');
    expect(ob.isSupportedScope('ministudy.read')).toBe(true);
    expect(ob.isSupportedScope('bogus')).toBe(false);
  });
  test('pkce verify + redirect/resource matching', () => {
    expect(ob.verifyPkceS256(VERIFIER, pkce(VERIFIER))).toBe(true);
    expect(ob.verifyPkceS256('w'.repeat(43), pkce(VERIFIER))).toBe(false);
    expect(ob.redirectMatches('http://localhost/callback', 'http://localhost:9999/callback')).toBe(true);
    expect(ob.redirectMatches('https://app.example.com/cb', 'https://app.example.com:8443/cb')).toBe(false);
    expect(ob.resourceMatches(ORIGIN, 'HTTP://127.0.0.1:3000/mcp')).toBe(true);
    expect(ob.resourceMatches(ORIGIN, 'https://evil.example.com')).toBe(false);
    expect(ob.normalizeResource('https://EXAMPLE.com/mcp/')).toBe('https://example.com/mcp');
  });
});

describe('migration', () => {
  test('v1 auth.db upgrades to v4 and agent tokens survive', async () => {
    const dir = mkdtempSync(join(TMP_BASE, 'ms-oauth-v1-'));
    const path = join(dir, 'auth.db');
    const v1 = new Database(path);
    v1.exec(`
      CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE COLLATE NOCASE CHECK (length(username) BETWEEN 3 AND 32), is_admin INTEGER NOT NULL DEFAULT 0 CHECK (is_admin IN (0,1)), recovery_id TEXT NOT NULL UNIQUE, disabled_at TEXT, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')));
      CREATE TABLE key_wraps (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, kind TEXT NOT NULL CHECK (kind IN ('passphrase','recovery')), wrap TEXT NOT NULL, salt TEXT NOT NULL, N INTEGER NOT NULL, r INTEGER NOT NULL, p INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), UNIQUE (user_id, kind));
      CREATE TABLE invites (id INTEGER PRIMARY KEY AUTOINCREMENT, code_hash TEXT NOT NULL UNIQUE, created_by INTEGER REFERENCES users(id) ON DELETE SET NULL, expires_at TEXT NOT NULL, used_by INTEGER REFERENCES users(id) ON DELETE SET NULL, used_at TEXT, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')));
      CREATE TABLE agent_tokens (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, token_id TEXT NOT NULL UNIQUE, wrap TEXT NOT NULL, salt TEXT NOT NULL, mode TEXT NOT NULL CHECK (mode IN ('read','write')), label TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 120), created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), last_used_at TEXT, revoked_at TEXT);
      CREATE INDEX idx_agent_tokens_user ON agent_tokens(user_id);
      PRAGMA user_version = 1;
    `);
    v1.close();
    session.clear();
    userdb.closeAll();
    auth.close();
    try {
      auth.open(path);
      const created = await auth.createUser({ username: 'v1user', passphrase: PASS, admin: true, ...COST });
      const unlocked = await auth.login('v1user', PASS, undefined, COST);
      const tok = auth.createAgentToken(created.user.id, 'v1-token', 'write', unlocked.keys);
      auth.migrate();
      const d = auth.open(path); // same singleton handle returned by open path swap below
      void d;
      auth.close();
      const reopened = new Database(path);
      const ver = (reopened.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
      expect(ver).toBe(4);
      const tables = reopened.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>;
      for (const t of ['oauth_clients', 'oauth_grants', 'oauth_access_tokens', 'oauth_refresh_tokens', 'oauth_codes', 'agent_activity']) {
        expect(tables.map((x) => x.name)).toContain(t);
      }
      reopened.close();
      // Token still unlocks after reopening through the auth box.
      auth.open(path);
      const again = auth.unlockWithAgentToken(tok.token);
      expect(again.username).toBe('v1user');
      auth.close();
    } finally {
      auth.open(mainAuthPath);
      auth.migrate();
      authDb = auth.open(mainAuthPath);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('fresh empty DB migrates straight to v4', () => {
    const dir = mkdtempSync(join(TMP_BASE, 'ms-oauth-fresh-'));
    const path = join(dir, 'auth.db');
    const d0 = new Database(path);
    d0.close();
    session.clear();
    userdb.closeAll();
    auth.close();
    try {
      const d = auth.open(path);
      auth.migrate();
      const ver = (d.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
      expect(ver).toBe(4);
      expect(auth.countOAuthClients()).toBe(0);
      auth.close();
    } finally {
      auth.open(mainAuthPath);
      auth.migrate();
      authDb = auth.open(mainAuthPath);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('clients (box)', () => {
  test('create/list/delete, confidential secret shown once, prune spares manual/granted', async () => {
    const pub = makeClient({ clientName: 'Pub' });
    expect(pub.clientId).toMatch(/^msc_[0-9a-f]{32}$/);
    expect(pub.clientSecret).toBeNull();
    const conf = makeClient({ clientName: 'Conf', tokenEndpointAuthMethod: 'client_secret_post' });
    expect(conf.clientSecret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const list = auth.listOAuthClients();
    const row = list.find((c) => c.clientId === conf.clientId)!;
    expect(row).toBeDefined();
    expect(row).not.toHaveProperty('clientSecretHash');
    expect(JSON.stringify(list)).not.toContain(conf.clientSecret!);
    // prune: old grant-less dcr client goes; old manual + old granted stay
    const u0 = seq;
    void u0;
    const oldDcr = makeClient({ clientName: 'OldDcr', source: 'dcr' });
    const oldManual = makeClient({ clientName: 'OldManual', source: 'manual' });
    const oldGranted = makeClient({ clientName: 'OldGranted', source: 'dcr' });
    authDb.prepare("UPDATE oauth_clients SET created_at=strftime('%Y-%m-%dT%H:%M:%fZ','now','-31 days') WHERE client_id IN (?,?,?)")
      .run(oldDcr.clientId, oldManual.clientId, oldGranted.clientId);
    authDb.prepare("INSERT INTO oauth_grants(user_id, client_id, mode, scope, resource, activated_at) VALUES (?, ?, 'read', 'ministudy.read', ?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))")
      .run((await makeUser()).id, oldGranted.clientId, ORIGIN);
    auth.pruneOAuthClients();
    expect(auth.getOAuthClient(oldDcr.clientId)).toBeNull();
    expect(auth.getOAuthClient(oldManual.clientId)).not.toBeNull();
    expect(auth.getOAuthClient(oldGranted.clientId)).not.toBeNull();
    authDb.prepare('DELETE FROM oauth_grants WHERE client_id=?').run(oldGranted.clientId);
    auth.deleteOAuthClient(oldManual.clientId);
    expect(auth.getOAuthClient(oldManual.clientId)).toBeNull();
    expect(() => auth.deleteOAuthClient(oldManual.clientId)).toThrow();
  });
});


test('dcr budget blocks DCR at its share but manual clients still register', async () => {
  const dcrBefore = auth.countOAuthClientsBySource('dcr');
  try {
    for (let i = dcrBefore; i < 405; i++) makeClient({ clientName: 'dcr-filler', source: 'dcr' });
    expect(auth.countOAuthClientsBySource('dcr')).toBeGreaterThanOrEqual(400);
    const res = await app.request('/oauth/register', {
      method: 'POST',
      headers: { host: HOST, 'content-type': 'application/json' },
      body: JSON.stringify({ redirect_uris: ['https://app.example.com/cb'] }),
    });
    expect(res.status).toBe(503);
    const manual = makeClient({ clientName: 'manual-after-dcr-cap' });
    expect(manual.clientId).toMatch(/^msc_/);
  } finally {
    authDb.prepare("DELETE FROM oauth_clients WHERE client_name='dcr-filler'").run();
    resetOAuthThrottles();
  }
});

describe('discovery + 401', () => {
  test('PRM and AS metadata exact at all four paths', async () => {
    for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
      const res = await app.request(path, { headers: { host: HOST } });
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toContain('max-age=300');
      const body = await res.json() as Record<string, unknown>;
      expect(Object.keys(body).sort()).toEqual(['authorization_servers', 'bearer_methods_supported', 'resource', 'scopes_supported'].sort());
      expect(body.resource).toBe(ORIGIN);
      expect(body.authorization_servers).toEqual([ORIGIN]);
      expect(body.scopes_supported).toEqual(['ministudy.read', 'ministudy.write', 'offline_access']);
    }
    for (const path of ['/.well-known/oauth-authorization-server', '/.well-known/openid-configuration']) {
      const res = await app.request(path, { headers: { host: HOST } });
      expect(res.status).toBe(200);
      const body = await res.json() as Record<string, unknown>;
      expect(body.issuer).toBe(ORIGIN);
      expect(body.authorization_endpoint).toBe(`${ORIGIN}/oauth/authorize`);
      expect(body.token_endpoint).toBe(`${ORIGIN}/oauth/token`);
      expect(body.registration_endpoint).toBe(`${ORIGIN}/oauth/register`);
      expect(body.response_types_supported).toEqual(['code']);
      expect(body.code_challenge_methods_supported).toEqual(['S256']);
      expect(body.authorization_response_iss_parameter_supported).toBe(true);
      expect(body).not.toHaveProperty('client_id_metadata_document_supported');
    }
  });

  test('unauthenticated /mcp 401 carries OAuth challenge when enabled', async () => {
    const res = await rawMcp();
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe(
      `Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource", scope="ministudy.read ministudy.write offline_access"`);
    const body = await res.json() as { error: { code: number } };
    expect(body.error.code).toBe(-32001);
  });

  test('OAuth off and invalid PUBLIC_ORIGIN fall back to plain Bearer', async () => {
    const saved = { ...config };
    try {
      config.oauthEnabled = false;
      config.oauthDcrEnabled = false;
      const disc = await app.request('/.well-known/oauth-protected-resource', { headers: { host: HOST } });
      expect(disc.status).toBe(404);
      expect(((await disc.json()) as Record<string, unknown>).error).toBe('not_found');
      resetMcpThrottles();
      const res = await rawMcp();
      expect(res.headers.get('www-authenticate')).toBe('Bearer');
      // invalid PUBLIC_ORIGIN via loadConfig
      const savedOrigin = process.env.PUBLIC_ORIGIN;
      process.env.PUBLIC_ORIGIN = 'http://insecure.example.com';
      Object.assign(config, loadConfig());
      expect(config.oauthEnabled).toBe(false);
      const disc2 = await app.request('/.well-known/oauth-authorization-server', { headers: { host: HOST } });
      expect(disc2.status).toBe(404);
      if (savedOrigin === undefined) delete process.env.PUBLIC_ORIGIN; else process.env.PUBLIC_ORIGIN = savedOrigin;
    } finally {
      Object.assign(config, saved);
    }
  });

  test('DCR off omits registration_endpoint and 404s register', async () => {
    const saved = { ...config };
    try {
      config.oauthDcrEnabled = false;
      const res = await app.request('/.well-known/oauth-authorization-server', { headers: { host: HOST } });
      const body = await res.json() as Record<string, unknown>;
      expect(body).not.toHaveProperty('registration_endpoint');
      const reg = await app.request('/oauth/register', {
        method: 'POST',
        headers: { host: HOST, 'content-type': 'application/json' },
        body: JSON.stringify({ redirect_uris: ['https://app.example.com/cb'] }),
      });
      expect(reg.status).toBe(404);
    } finally {
      Object.assign(config, saved);
    }
  });
});

describe('DCR (HTTP)', () => {
  async function register(body: unknown, headers: Record<string, string> = {}): Promise<Response> {
    return app.request('/oauth/register', {
      method: 'POST',
      headers: { host: HOST, 'content-type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  }
  test('public default none, confidential echoes, issued fields', async () => {
    const pub = await register({ redirect_uris: ['https://app.example.com/cb'], client_name: 'Claude-ish' });
    expect(pub.status).toBe(201);
    const pb = await pub.json() as Record<string, unknown>;
    expect(String(pb.client_id)).toMatch(/^msc_[0-9a-f]{32}$/);
    expect(pb).not.toHaveProperty('client_secret');
    expect(pb.token_endpoint_auth_method).toBe('none');
    expect(pb.scope).toBe('ministudy.read ministudy.write offline_access');
    expect(typeof pb.client_id_issued_at).toBe('number');
    const conf = await register({
      redirect_uris: ['https://app.example.com/cb2'],
      token_endpoint_auth_method: 'client_secret_post',
    });
    expect(conf.status).toBe(201);
    const cb = await conf.json() as Record<string, unknown>;
    expect(String(cb.client_secret)).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(cb.client_secret_expires_at).toBe(0);
  });
  test('validation: redirects, grants, control chars, loopback allowed', async () => {
    const frag = await register({ redirect_uris: ['https://app.example.com/cb#frag'] });
    expect(frag.status).toBe(400);
    expect(((await frag.json()) as Record<string, unknown>).error).toBe('invalid_redirect_uri');
    const httpBad = await register({ redirect_uris: ['http://app.example.com/cb'] });
    expect(httpBad.status).toBe(400);
    const js = await register({ redirect_uris: ['javascript:alert(1)'] });
    expect(js.status).toBe(400);
    const grants = await register({ redirect_uris: ['https://app.example.com/cb'], grant_types: ['implicit'] });
    expect(grants.status).toBe(400);
    expect(((await grants.json()) as Record<string, unknown>).error).toBe('invalid_client_metadata');
    const loop = await register({ redirect_uris: ['http://localhost:4321/callback'], client_name: 'Bad NameX' });
    expect(loop.status).toBe(201);
    const lb = await loop.json() as Record<string, unknown>;
    expect(String(lb.client_name)).not.toContain(' ');
  });
  test('rate limit 429 after max, cap 503 at max clients', async () => {
    for (let i = 0; i < 20; i++) {
      const r = await register({ redirect_uris: [`https://app.example.com/rl${i}`] });
      expect(r.status).toBe(201);
    }
    const over = await register({ redirect_uris: ['https://app.example.com/rl-over'] });
    expect(over.status).toBe(429);
    resetOAuthThrottles();
    const need = Math.max(0, 500 - auth.countOAuthClients());
    for (let i = 0; i < need; i++) makeClient({ clientName: 'cap-filler' });
    expect(auth.countOAuthClients()).toBeGreaterThanOrEqual(500);
    const capped = await register({ redirect_uris: ['https://app.example.com/capped'] });
    expect(capped.status).toBe(503);
    authDb.prepare("DELETE FROM oauth_clients WHERE client_name='cap-filler'").run();
  });
});

describe('authorize endpoint', () => {
  test('Stage A failures: 400 page, no Location', async () => {
    const client = makeClient();
    const unknown = await authorizeReq(authzQuery('msc_00000000000000000000000000000000'));
    expect(unknown.status).toBe(400);
    expect(unknown.headers.get('location')).toBeNull();
    expect(await unknown.text()).toContain('Invalid authorization request');
    const badRedir = await authorizeReq(authzQuery(client.clientId, { redirect_uri: 'https://app.example.com/callback.evil.com' }));
    expect(badRedir.status).toBe(400);
    expect(badRedir.headers.get('location')).toBeNull();
    const dup = await app.request(`/oauth/authorize?client_id=${client.clientId}&client_id=${client.clientId}&redirect_uri=${encodeURIComponent('https://app.example.com/callback')}`, { headers: { host: HOST } });
    expect(dup.status).toBe(400);
    expect(dup.headers.get('location')).toBeNull();
  });
  test('Stage B failures redirect with error, state and iss', async () => {
    const client = makeClient();
    const badType = await authorizeReq(authzQuery(client.clientId, { response_type: 'token' }));
    expect(badType.status).toBe(302);
    const loc1 = badType.headers.get('location') ?? '';
    expect(loc1).toContain('error=unsupported_response_type');
    expect(loc1).toContain('state=state-123');
    expect(loc1).toContain(`iss=${encodeURIComponent(ORIGIN)}`);
    const plain = await authorizeReq(authzQuery(client.clientId, { code_challenge_method: 'plain' }));
    expect(plain.headers.get('location')).toContain('error=invalid_request');
    const missing = await authorizeReq(authzQuery(client.clientId, { code_challenge: undefined, code_challenge_method: undefined }));
    expect(missing.headers.get('location')).toContain('error=invalid_request');
    const badScope = await authorizeReq(authzQuery(client.clientId, { scope: 'ministudy.admin' }));
    expect(badScope.headers.get('location')).toContain('error=invalid_scope');
    const badRes = await authorizeReq(authzQuery(client.clientId, { resource: 'https://evil.example.com' }));
    expect(badRes.headers.get('location')).toContain('error=invalid_target');
  });
  test('success fragment is re-serialized; omitted scope defaults; openid stripped; loopback port ignored', async () => {
    const client = makeClient();
    const ok = await authorizeReq(authzQuery(client.clientId));
    expect(ok.status).toBe(302);
    const frag = fragmentParams(ok.headers.get('location') ?? '');
    expect(frag.get('scope')).toBe('ministudy.read ministudy.write offline_access');
    expect(frag.get('iss')).toBe(ORIGIN);
    expect(frag.get('state')).toBe('state-123');
    const omitted = await authorizeReq(authzQuery(client.clientId, { scope: undefined }));
    expect(fragmentParams(omitted.headers.get('location') ?? '').get('scope')).toBe('ministudy.read ministudy.write offline_access');
    const oidc = await authorizeReq(authzQuery(client.clientId, { scope: 'openid ministudy.read' }));
    const oscope = fragmentParams(oidc.headers.get('location') ?? '').get('scope') ?? '';
    expect(oscope).toBe('ministudy.read');
    expect(oscope).not.toContain('openid');
    const loopClient = makeClient({ redirectUris: ['http://localhost/callback'] });
    const loop = await authorizeReq(authzQuery(loopClient.clientId, { redirect_uri: 'http://localhost:54321/callback' }));
    expect(loop.status).toBe(302);
    expect(loop.headers.get('location') ?? '').toContain('/#authorize?');
    const httpsPort = await authorizeReq(authzQuery(client.clientId, { redirect_uri: 'https://app.example.com:8443/callback' }));
    expect(httpsPort.status).toBe(400);
  });
  test('Gemini-length state (1112 chars) round-trips; over-max rejected without echo', async () => {
    const client = makeClient();
    const longState = 'A'.repeat(1112); // Gemini (web) sends a 1112-char state
    const ok = await authorizeReq(authzQuery(client.clientId, { state: longState }));
    expect(ok.status).toBe(302);
    const loc = ok.headers.get('location') ?? '';
    expect(loc).toContain('/#authorize?');
    expect(fragmentParams(loc).get('state')).toBe(longState);
    const tooLong = await authorizeReq(authzQuery(client.clientId, { state: 'A'.repeat(ob.OAUTH_STATE_MAX_LENGTH + 1) }));
    expect(tooLong.status).toBe(302);
    const errLoc = tooLong.headers.get('location') ?? '';
    expect(errLoc).toContain('error=invalid_request');
    expect(errLoc).toContain('error_description=Invalid+state');
    expect(new URL(errLoc).searchParams.get('state')).toBeNull();
  });
});

describe('consent flow + code exchange (HTTP)', () => {
  test('authorize-info authoritative fields; tampered consent rejected; deny writes nothing', async () => {
    const u = await makeUser();
    const client = makeClient({ clientName: 'Info App' });
    const { info } = await httpConsent(u, client.clientId);
    expect(info.client_name).toBe('Info App');
    expect(info.redirect_host).toBe('app.example.com');
    expect(info.loopback_only).toBe(false);
    expect(info.effective_scope).toBe('ministudy.read ministudy.write offline_access');
    expect(info.mode).toBe('write');
    expect(info.can_write).toBe(true);
    // tampered consent
    const sid = makeSession(u);
    try {
      const bad = await app.request('/api/oauth/consent', {
        method: 'POST',
        headers: { host: HOST, cookie: `ms_session=${sid}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          client_id: client.clientId,
          redirect_uri: 'https://evil.example.com/cb',
          response_type: 'code',
          code_challenge: pkce(VERIFIER),
          code_challenge_method: 'S256',
          scope: info.effective_scope,
          resource: info.resource,
          decision: 'allow',
        }),
      });
      expect(bad.status).toBe(400);
      const bb = await bad.json() as Record<string, unknown>;
      expect(bb.code).toBe('VALIDATION');
      expect(bb).not.toHaveProperty('redirect');
    } finally { session.destroy(sid); }
    // deny
    const grantsBefore = (authDb.prepare('SELECT COUNT(*) AS n FROM oauth_grants WHERE user_id=?').get(u.id) as { n: number }).n;
    const sid2 = makeSession(u);
    try {
      const deny = await app.request('/api/oauth/consent', {
        method: 'POST',
        headers: { host: HOST, cookie: `ms_session=${sid2}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          client_id: client.clientId,
          redirect_uri: 'https://app.example.com/callback',
          response_type: 'code',
          code_challenge: pkce(VERIFIER),
          code_challenge_method: 'S256',
          scope: info.effective_scope,
          resource: info.resource,
          state: 'state-123',
          decision: 'deny',
        }),
      });
      expect(deny.status).toBe(200);
      const db0 = await deny.json() as { redirect: string };
      expect(db0.redirect).toContain('error=access_denied');
      expect(db0.redirect).toContain('state=state-123');
      expect(db0.redirect).toContain(`iss=${encodeURIComponent(ORIGIN)}`);
    } finally { session.destroy(sid2); }
    const grantsAfter = (authDb.prepare('SELECT COUNT(*) AS n FROM oauth_grants WHERE user_id=?').get(u.id) as { n: number }).n;
    expect(grantsAfter).toBe(grantsBefore);
  });

  test('long Gemini-length state survives authorize-info, consent and redirect', async () => {
    const u = await makeUser();
    const client = makeClient();
    const longState = 'B'.repeat(1112);
    const { code, redirect, info } = await httpConsent(u, client.clientId, { state: longState });
    expect(info.state).toBe(longState);
    expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(new URL(redirect).searchParams.get('state')).toBe(longState);
  });

  test('happy write flow: tokens, /mcp 30 tools, pending cleared, reuse revokes', async () => {
    const u = await makeUser();
    const client = makeClient();
    const { code } = await httpConsent(u, client.clientId);
    const res = await exchangeHttp(code, client.clientId);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toContain('no-store');
    const pair = await res.json() as Record<string, unknown>;
    expect(String(pair.access_token)).toMatch(/^mso_[0-9a-f]{16}\./);
    expect(String(pair.refresh_token)).toMatch(/^msr_[0-9a-f]{16}\./);
    expect(pair.expires_in).toBe(3600);
    expect(pair.scope).toBe('ministudy.read ministudy.write offline_access');
    const codeRow = authDb.prepare('SELECT pending_wrap FROM oauth_codes WHERE grant_id IN (SELECT id FROM oauth_grants WHERE user_id=?) ORDER BY id DESC').get(u.id) as { pending_wrap: string | null };
    expect(codeRow.pending_wrap).toBeNull();
    const mcp = await connect(String(pair.access_token));
    try {
      const { tools } = await mcp.listTools();
      expect(tools.length).toBe(30);
    } finally { await mcp.close(); }
    // reuse code -> invalid_grant + first access dead
    const reuse = await exchangeHttp(code, client.clientId);
    expect(reuse.status).toBe(400);
    expect(((await reuse.json()) as Record<string, unknown>).error).toBe('invalid_grant');
    resetMcpThrottles();
    const dead = await rawMcp(String(pair.access_token));
    expect(dead.status).toBe(401);
  });

  test('read downgrade: 13 tools, mutating call errors', async () => {
    const u = await makeUser();
    const client = makeClient();
    const { code } = await httpConsent(u, client.clientId, {}, { mode: 'read' });
    const res = await exchangeHttp(code, client.clientId);
    const pair = await res.json() as Record<string, unknown>;
    const mcp = await connect(String(pair.access_token));
    try {
      const { tools } = await mcp.listTools();
      expect(tools.length).toBe(13);
      const names = tools.map((t) => t.name);
      expect(names).toContain('deck_list');
      expect(names).not.toContain('deck_create');
      const forbidden = await mcp.callTool({ name: 'deck_create', arguments: { name: 'Forbidden' } });
      expect(forbidden.isError).toBe(true);
    } finally { await mcp.close(); }
  });

  test('exchange negatives: wrong verifier consumes, wrong client/redirect do not, expired fails', async () => {
    const u = await makeUser();
    const client = makeClient();
    const other = makeClient({ clientName: 'Other' });
    // wrong verifier consumes
    const a1 = boxAuthorization(u, client.clientId);
    const badV = await exchangeHttp(a1.code, client.clientId, { code_verifier: 'w'.repeat(43) });
    expect(((await badV.json()) as Record<string, unknown>).error).toBe('invalid_grant');
    const afterBad = await exchangeHttp(a1.code, client.clientId);
    expect(((await afterBad.json()) as Record<string, unknown>).error).toBe('invalid_grant');
    resetOAuthThrottles();
    // wrong client does not consume
    const a2 = boxAuthorization(u, client.clientId);
    const wrongClient = await exchangeHttp(a2.code, other.clientId);
    expect(((await wrongClient.json()) as Record<string, unknown>).error).toBe('invalid_grant');
    resetOAuthThrottles();
    const good2 = await exchangeHttp(a2.code, client.clientId);
    expect(good2.status).toBe(200);
    // wrong redirect does not consume
    const a3 = boxAuthorization(u, client.clientId);
    const wrongRedir = await exchangeHttp(a3.code, client.clientId, { redirect_uri: 'https://app.example.com/other' });
    expect(((await wrongRedir.json()) as Record<string, unknown>).error).toBe('invalid_grant');
    resetOAuthThrottles();
    const good3 = await exchangeHttp(a3.code, client.clientId);
    expect(good3.status).toBe(200);
    // expired
    const a4 = boxAuthorization(u, client.clientId);
    authDb.prepare("UPDATE oauth_codes SET expires_at=strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 minute') WHERE code_hash=?")
      .run(ob.sha256Hex(a4.code));
    const expired = await exchangeHttp(a4.code, client.clientId);
    expect(((await expired.json()) as Record<string, unknown>).error).toBe('invalid_grant');
  });

  test('confidential client via Basic and via post; wrong secret 401', async () => {
    const u = await makeUser();
    const client = makeClient({ tokenEndpointAuthMethod: 'client_secret_basic' });
    const a1 = boxAuthorization(u, client.clientId);
    const basic = Buffer.from(`${client.clientId}:${client.clientSecret}`).toString('base64');
    const noSecretRes = await tokenPost({
      grant_type: 'authorization_code', code: a1.code, client_id: client.clientId,
      redirect_uri: 'https://app.example.com/callback', code_verifier: VERIFIER, resource: ORIGIN,
    });
    expect(noSecretRes.status).toBe(401);
    expect(((await noSecretRes.json()) as Record<string, unknown>).error).toBe('invalid_client');
    resetOAuthThrottles();
    const good = await tokenPost({
      grant_type: 'authorization_code', code: a1.code,
      redirect_uri: 'https://app.example.com/callback', code_verifier: VERIFIER, resource: ORIGIN,
    }, { authorization: `Basic ${basic}` });
    expect(good.status).toBe(200);
    const a2 = boxAuthorization(u, client.clientId);
    const post = await tokenPost({
      grant_type: 'authorization_code', code: a2.code, client_id: client.clientId,
      client_secret: client.clientSecret!,
      redirect_uri: 'https://app.example.com/callback', code_verifier: VERIFIER, resource: ORIGIN,
    });
    expect(post.status).toBe(200);
  });
});

describe('refresh rotation', () => {
  async function freshPair(): Promise<{ u: TestUser; client: ReturnType<typeof makeClient>; pair: Record<string, unknown> }> {
    const u = await makeUser();
    const client = makeClient();
    const a = boxAuthorization(u, client.clientId);
    const pair = auth.exchangeOAuthCode({ code: a.code, clientId: client.clientId, redirectUri: a.redirectUri, codeVerifier: VERIFIER, resource: ORIGIN });
    return { u, client, pair: { access_token: pair.accessToken, refresh_token: pair.refreshToken } as unknown as Record<string, unknown> };
  }
  test('rotation: new pair works, old access revoked, reuse kills family', async () => {
    const { client, pair } = await freshPair();
    const res = await refreshHttp(String(pair.refresh_token), client.clientId);
    expect(res.status).toBe(200);
    const pair2 = await res.json() as Record<string, unknown>;
    expect(pair2.access_token).not.toBe(pair.access_token);
    expect(pair2.refresh_token).not.toBe(pair.refresh_token);
    resetMcpThrottles();
    expect((await rawMcp(String(pair.access_token))).status).toBe(401);
    expect((await rawMcp(String(pair2.access_token))).status).toBe(200);
    // reuse old refresh -> family revoked
    const reuse = await refreshHttp(String(pair.refresh_token), client.clientId);
    expect(reuse.status).toBe(400);
    expect(((await reuse.json()) as Record<string, unknown>).error).toBe('invalid_grant');
    resetMcpThrottles();
    expect((await rawMcp(String(pair2.access_token))).status).toBe(401);
    const deadRefresh = await refreshHttp(String(pair2.refresh_token), client.clientId);
    expect(((await deadRefresh.json()) as Record<string, unknown>).error).toBe('invalid_grant');
  });
  test('different client refresh does not revoke; scope mismatch invalid_scope', async () => {
    const { client, pair } = await freshPair();
    const other = makeClient({ clientName: 'Other2' });
    const wrongClient = await refreshHttp(String(pair.refresh_token), other.clientId);
    expect(((await wrongClient.json()) as Record<string, unknown>).error).toBe('invalid_grant');
    resetOAuthThrottles();
    const scopeBad = await refreshHttp(String(pair.refresh_token), client.clientId, { scope: 'ministudy.read' });
    expect(((await scopeBad.json()) as Record<string, unknown>).error).toBe('invalid_scope');
    resetOAuthThrottles();
    const good = await refreshHttp(String(pair.refresh_token), client.clientId);
    expect(good.status).toBe(200);
  });
  test('no offline_access -> no refresh token', async () => {
    const u = await makeUser();
    const client = makeClient();
    const a = boxAuthorization(u, client.clientId, { scope: 'ministudy.write', mode: 'write' });
    const pair = auth.exchangeOAuthCode({ code: a.code, clientId: client.clientId, redirectUri: a.redirectUri, codeVerifier: VERIFIER, resource: ORIGIN });
    expect(pair.refreshToken).toBeNull();
  });
});

describe('prefix cross-use + audience', () => {
  test('cross-use rejected; tampered resource fails unlock; foreign resource invalid_target', async () => {
    const u = await makeUser();
    const client = makeClient();
    const a = boxAuthorization(u, client.clientId);
    const pair = auth.exchangeOAuthCode({ code: a.code, clientId: client.clientId, redirectUri: a.redirectUri, codeVerifier: VERIFIER, resource: ORIGIN });
    resetMcpThrottles();
    expect((await rawMcp(pair.refreshToken!)).status).toBe(401);
    resetMcpThrottles();
    expect((await rawMcp(a.code)).status).toBe(401);
    resetMcpThrottles();
    expect((await rawMcp(client.clientId)).status).toBe(401);
    const asRefresh = await tokenPost({
      grant_type: 'refresh_token', refresh_token: pair.accessToken, client_id: client.clientId, resource: ORIGIN,
    });
    expect(((await asRefresh.json()) as Record<string, unknown>).error).toBe('invalid_grant');
    resetOAuthThrottles();
    // foreign resource at exchange (fresh code, not consumed by resource check)
    const a2 = boxAuthorization(u, client.clientId);
    const foreign = await exchangeHttp(a2.code, client.clientId, { resource: 'https://evil.example.com' });
    expect(((await foreign.json()) as Record<string, unknown>).error).toBe('invalid_target');
    resetOAuthThrottles();
    const good = await exchangeHttp(a2.code, client.clientId);
    expect(good.status).toBe(200);
    const goodPair = await good.json() as Record<string, unknown>;
    // tamper grant resource -> unlock fails
    authDb.prepare("UPDATE oauth_grants SET resource='https://evil.example.com' WHERE id IN (SELECT grant_id FROM oauth_access_tokens WHERE token_id=?)")
      .run(String(goodPair.access_token).split('.')[0]!.replace('mso_', ''));
    resetMcpThrottles();
    expect((await rawMcp(String(goodPair.access_token))).status).toBe(401);
  });
});

describe('lifecycle', () => {
  test('revoke with a forged access-token secret does not revoke', async () => {
    const u = await makeUser();
    const client = makeClient();
    const a = boxAuthorization(u, client.clientId);
    const pair = auth.exchangeOAuthCode({ code: a.code, clientId: client.clientId, redirectUri: a.redirectUri, codeVerifier: VERIFIER, resource: ORIGIN });
    const tokenId = pair.accessToken.slice('mso_'.length).split('.')[0]!;
    auth.revokeOAuthToken({ token: `mso_${tokenId}.${'A'.repeat(43)}` });
    resetMcpThrottles();
    expect((await rawMcp(pair.accessToken)).status).toBe(200);
    auth.revokeOAuthToken({ token: pair.accessToken });
    resetMcpThrottles();
    expect((await rawMcp(pair.accessToken)).status).toBe(401);
  });

  test('a 40-day-old consumed refresh token still revokes its family on reuse', async () => {
    const u = await makeUser();
    const client = makeClient();
    const a = boxAuthorization(u, client.clientId);
    const pair1 = auth.exchangeOAuthCode({ code: a.code, clientId: client.clientId, redirectUri: a.redirectUri, codeVerifier: VERIFIER, resource: ORIGIN });
    const rotated = await refreshHttp(pair1.refreshToken!, client.clientId);
    expect(rotated.status).toBe(200);
    const pair2 = await rotated.json() as { access_token: string };
    authDb.prepare("UPDATE oauth_refresh_tokens SET created_at=strftime('%Y-%m-%dT%H:%M:%fZ','now','-40 days') WHERE token_hash=?")
      .run(auth.sha256Hex(pair1.refreshToken!));
    const reuse = await refreshHttp(pair1.refreshToken!, client.clientId);
    expect(reuse.status).toBe(400);
    resetMcpThrottles();
    expect((await rawMcp(pair2.access_token)).status).toBe(401);
  });

  test('revoke endpoint (access + refresh), UI grant revoke, grants list safety', async () => {
    const u = await makeUser();
    const client = makeClient();
    const a = boxAuthorization(u, client.clientId);
    const pair = auth.exchangeOAuthCode({ code: a.code, clientId: client.clientId, redirectUri: a.redirectUri, codeVerifier: VERIFIER, resource: ORIGIN });
    const sid = makeSession(u);
    try {
      const listRes = await app.request('/api/oauth/grants', { headers: { host: HOST, cookie: `ms_session=${sid}` } });
      expect(listRes.status).toBe(200);
      const listText = await listRes.text();
      const list = JSON.parse(listText) as { grants: Array<Record<string, unknown>> };
      expect(list.grants.length).toBe(1);
      expect(list.grants[0]!.client_name).toBe('Test App');
      expect(listText).not.toContain(pair.accessToken);
      expect(listText).not.toContain(pair.refreshToken!);
      for (const bad of ['wrap', 'salt', 'token_hash', 'code_hash', 'client_secret_hash', 'pending']) {
        expect(listText.toLowerCase()).not.toContain(bad);
      }
      const grantId = list.grants[0]!.id as number;
      const del = await app.request(`/api/oauth/grants/${grantId}`, {
        method: 'DELETE', headers: { host: HOST, cookie: `ms_session=${sid}` },
      });
      expect(del.status).toBe(200);
      const list2 = await app.request('/api/oauth/grants', { headers: { host: HOST, cookie: `ms_session=${sid}` } });
      expect(((await list2.json()) as { grants: unknown[] }).grants.length).toBe(0);
    } finally { session.destroy(sid); }
    resetMcpThrottles();
    expect((await rawMcp(pair.accessToken)).status).toBe(401);

    // revoke endpoint: access token
    const a2 = boxAuthorization(u, client.clientId);
    const pair2 = auth.exchangeOAuthCode({ code: a2.code, clientId: client.clientId, redirectUri: a2.redirectUri, codeVerifier: VERIFIER, resource: ORIGIN });
    const rv = await app.request('/oauth/revoke', {
      method: 'POST',
      headers: { host: HOST, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: pair2.accessToken, client_id: client.clientId }).toString(),
    });
    expect(rv.status).toBe(200);
    resetMcpThrottles();
    expect((await rawMcp(pair2.accessToken)).status).toBe(401);
    // revoke endpoint: refresh token kills family
    const a3 = boxAuthorization(u, client.clientId);
    const pair3 = auth.exchangeOAuthCode({ code: a3.code, clientId: client.clientId, redirectUri: a3.redirectUri, codeVerifier: VERIFIER, resource: ORIGIN });
    const rv3 = await app.request('/oauth/revoke', {
      method: 'POST',
      headers: { host: HOST, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: pair3.refreshToken!, client_id: client.clientId }).toString(),
    });
    expect(rv3.status).toBe(200);
    resetMcpThrottles();
    expect((await rawMcp(pair3.accessToken)).status).toBe(401);
  });

  test('unactivated grant not listed; disable kills + deletes pending codes; delete cascades', async () => {
    const u = await makeUser();
    const client = makeClient();
    const a = boxAuthorization(u, client.clientId);
    const sid = makeSession(u);
    try {
      const listRes = await app.request('/api/oauth/grants', { headers: { host: HOST, cookie: `ms_session=${sid}` } });
      expect(((await listRes.json()) as { grants: unknown[] }).grants.length).toBe(0);
    } finally { session.destroy(sid); }
    const pair = auth.exchangeOAuthCode({ code: a.code, clientId: client.clientId, redirectUri: a.redirectUri, codeVerifier: VERIFIER, resource: ORIGIN });
    // pending code for same user, then disable
    boxAuthorization(u, client.clientId);
    auth.disableUser(u.id);
    const codes = (authDb.prepare('SELECT COUNT(*) AS n FROM oauth_codes WHERE user_id=? AND consumed_at IS NULL').get(u.id) as { n: number }).n;
    expect(codes).toBe(0);
    resetMcpThrottles();
    expect((await rawMcp(pair.accessToken)).status).toBe(401);
    auth.enableUser(u.id);
    resetMcpThrottles();
    expect((await rawMcp(pair.accessToken)).status).toBe(401);
    // delete cascades
    const u2 = await makeUser();
    const a2 = boxAuthorization(u2, client.clientId);
    auth.exchangeOAuthCode({ code: a2.code, clientId: client.clientId, redirectUri: a2.redirectUri, codeVerifier: VERIFIER, resource: ORIGIN });
    auth.deleteUser(u2.id);
    const grants = (authDb.prepare('SELECT COUNT(*) AS n FROM oauth_grants WHERE user_id=?').get(u2.id) as { n: number }).n;
    const codes2 = (authDb.prepare('SELECT COUNT(*) AS n FROM oauth_codes WHERE user_id=?').get(u2.id) as { n: number }).n;
    expect(grants).toBe(0);
    expect(codes2).toBe(0);
  });
});

describe('HTTP shape, origin, throttle, isolation, XSS, secrets', () => {
  test('token rejects JSON 415 and oversized 413; register oversized 413; error envelope shape', async () => {
    const jsonRes = await app.request('/oauth/token', {
      method: 'POST',
      headers: { host: HOST, 'content-type': 'application/json' },
      body: JSON.stringify({ grant_type: 'authorization_code' }),
    });
    expect(jsonRes.status).toBe(415);
    const jb = await jsonRes.json() as Record<string, unknown>;
    expect(typeof jb.error).toBe('string');
    expect(typeof jb.error_description).toBe('string');
    const big = await app.request('/oauth/token', {
      method: 'POST',
      headers: { host: HOST, 'content-type': 'application/x-www-form-urlencoded' },
      body: `x=${'y'.repeat(9000)}`,
    });
    expect(big.status).toBe(413);
    const bigReg = await app.request('/oauth/register', {
      method: 'POST',
      headers: { host: HOST, 'content-type': 'application/json' },
      body: JSON.stringify({ redirect_uris: ['https://app.example.com/cb'], pad: 'z'.repeat(17000) }),
    });
    expect(bigReg.status).toBe(413);
  });

  test('foreign Origin: token POST exempt, /mcp still 403', async () => {
    const u = await makeUser();
    const client = makeClient();
    const a = boxAuthorization(u, client.clientId);
    const res = await exchangeHttp(a.code, client.clientId, {}, { origin: 'https://evil.example.com' });
    expect(res.status).toBe(200);
    const pair = await res.json() as Record<string, unknown>;
    const mcpRes = await rawMcp(String(pair.access_token), { origin: 'https://evil.example.com' });
    expect(mcpRes.status).toBe(403);
  });

  test('token failure throttle blocks valid until reset', async () => {
    const u = await makeUser();
    const client = makeClient();
    const a = boxAuthorization(u, client.clientId);
    for (let i = 0; i < 3; i++) {
      const bad = await exchangeHttp('A'.repeat(43), client.clientId);
      expect(bad.status).toBe(400);
      await bad.text();
    }
    const blocked = await exchangeHttp(a.code, client.clientId);
    expect(blocked.status).toBe(429);
    await blocked.text();
    resetOAuthThrottles();
    const good = await exchangeHttp(a.code, client.clientId);
    expect(good.status).toBe(200);
  });

  test('two users isolated over MCP', async () => {
    const ua = await makeUser('oauthisoa');
    const ub = await makeUser('oauthisob');
    const client = makeClient();
    const pa = auth.exchangeOAuthCode({ code: boxAuthorization(ua, client.clientId).code, clientId: client.clientId, redirectUri: 'https://app.example.com/callback', codeVerifier: VERIFIER, resource: ORIGIN });
    const pb = auth.exchangeOAuthCode({ code: boxAuthorization(ub, client.clientId).code, clientId: client.clientId, redirectUri: 'https://app.example.com/callback', codeVerifier: VERIFIER, resource: ORIGIN });
    const ca = await connect(pa.accessToken);
    const cb = await connect(pb.accessToken);
    try {
      const created = await ca.callTool({ name: 'deck_create', arguments: { name: 'IsoDeckA' } });
      expect(created.isError).not.toBe(true);
      const listB = await cb.callTool({ name: 'deck_list', arguments: {} });
      expect(toolText(listB)).not.toContain('IsoDeckA');
      const listA = await ca.callTool({ name: 'deck_list', arguments: {} });
      expect(toolText(listA)).toContain('IsoDeckA');
    } finally {
      await ca.close();
      await cb.close();
    }
  });

  test('consentCard escapes DCR client_name; agent view renders grants escaped', () => {
    const html = consentCard({
      username: 'demo',
      client_id: 'msc_00000000000000000000000000000000',
      client_name: '<script>alert(1)</script><img src=x onerror=alert(1)>',
      redirect_uri: 'https://example.com/cb',
      redirect_host: 'example.com',
      loopback_only: false,
      response_type: 'code',
      code_challenge: CHALLENGE,
      code_challenge_method: 'S256',
      requested_scope: 'ministudy.read',
      effective_scope: 'ministudy.read',
      mode: 'read',
      can_read: true,
      can_write: false,
      resource: ORIGIN,
      iss: ORIGIN,
    });
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;');
    const agentSrc = readFileSync('web/views/agent.ts', 'utf8');
    expect(agentSrc).toContain('esc(grant.client_name)');
  });

  test('no code/access/refresh secrets in auth.db files', async () => {
    const u = await makeUser();
    const client = makeClient();
    const a = boxAuthorization(u, client.clientId);
    const pair = auth.exchangeOAuthCode({ code: a.code, clientId: client.clientId, redirectUri: a.redirectUri, codeVerifier: VERIFIER, resource: ORIGIN });
    authDb.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const secrets = [a.code, pair.accessToken, pair.refreshToken!, pair.accessToken.split('.')[1]!, pair.refreshToken!.split('.')[1]!];
    for (const p of [mainAuthPath, `${mainAuthPath}-wal`, `${mainAuthPath}-shm`]) {
      if (!existsSync(p)) continue;
      const bytes = readFileSync(p);
      for (const s of secrets) expect(bytes.includes(Buffer.from(s))).toBe(false);
    }
  });

  test('msk_ agent token still works with OAuth on', async () => {
    const u = await makeUser();
    const tok = auth.createAgentToken(u.id, 'legacy', 'write', u.keys);
    const res = await rawMcp(tok.token);
    expect(res.status).toBe(200);
    const bad = await rawMcp(`msk_0000000000000000.${'A'.repeat(43)}`);
    expect(bad.status).toBe(401);
    expect(bad.headers.get('www-authenticate')).toContain('resource_metadata=');
  });
});
