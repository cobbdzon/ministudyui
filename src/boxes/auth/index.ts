// Auth domain box. Owns auth.db, identities, wraps, invites and agent tokens.
// Pure domain logic: no HTTP, no sessions, no study data, no unwrapped keys on disk.
import { Database } from 'bun:sqlite';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { unlinkSync } from 'node:fs';
import * as store from '../store/index.js';
import * as vault from '../vault/index.js';
import * as userdb from '../userdb/index.js';
import { userDbPath, authDbPath } from '../paths.js';
import { AppError } from '../errors.js';
import * as oauth from './oauth.js';

const __dir = dirname(fileURLToPath(import.meta.url));
let authDb: Database | null = null;

export interface UserRow {
  id: number; username: string; is_admin: number; recovery_id: string;
  disabled_at: string | null; created_at: string;
}
export interface WrapRow { wrap: string; salt: string; N: number; r: number; p: number }
export interface InviteRow {
  id: number; code_hash: string; created_by: number; expires_at: string;
  used_by: number | null; used_at: string | null; created_at: string;
}
export interface AgentTokenRow {
  id: number; user_id: number; token_id: string; wrap: string; salt: string;
  mode: 'read' | 'write'; label: string; created_at: string;
  last_used_at: string | null; revoked_at: string | null;
}

export interface AuthOptions { kdfCost?: vault.KdfCost }
export interface Unlocked {
  userId: number; username: string; isAdmin: boolean; keys: vaultSubkeys; epoch: string;
}
type vaultSubkeys = { enc: Uint8Array; idx: Uint8Array };

export function open(path: string = authDbPath()): Database {
  const db = new Database(path);
  db.exec('PRAGMA journal_mode=WAL');
  db.exec('PRAGMA foreign_keys=ON');
  db.exec('PRAGMA busy_timeout=5000');
  db.exec('PRAGMA synchronous=NORMAL');
  authDb = db;
  return db;
}

function db(): Database {
  if (!authDb) throw new AppError('INTERNAL', 'Auth store is not open');
  return authDb;
}

export function migrate(): void {
  const d = db();
  let version = (d.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  if (version < 1) {
    d.exec(readFileSync(join(__dir, 'schema.sql'), 'utf8'));
    version = 2;
    d.exec('PRAGMA user_version = 2');
  }
  if (version < 2) {
    d.exec(readFileSync(join(__dir, 'migrate-v2.sql'), 'utf8'));
    d.exec('PRAGMA user_version = 2');
  }
  if (version < 3) {
    d.exec(readFileSync(join(__dir, 'migrate-v3.sql'), 'utf8'));
    d.exec('PRAGMA user_version = 3');
  }
}

export function close(): void {
  if (authDb) { authDb.close(); authDb = null; }
}

export function hasUsers(): boolean {
  return store.countOn(db(), 'SELECT COUNT(*) AS n FROM users') > 0;
}

function checkUsername(username: string): void {
  if (typeof username !== 'string' || !/^[A-Za-z0-9._-]{3,32}$/.test(username)) {
    throw new AppError('VALIDATION', 'Username must be 3-32 letters, digits, dots, underscores or dashes', 'username');
  }
}

function checkPassphrase(passphrase: string): void {
  if (typeof passphrase !== 'string' || passphrase.length < 10 || passphrase.length > 1024) {
    throw new AppError('VALIDATION', 'Passphrase must be at least 10 characters', 'passphrase');
  }
}

function spec(kind: vault.WrapKind, salt: Uint8Array, userId: number, opts?: AuthOptions): vault.WrapSpec {
  const base = vault.defaultWrapSpec(kind, salt, userId);
  return { ...base, N: opts?.kdfCost?.N ?? base.N, r: opts?.kdfCost?.r ?? base.r, p: opts?.kdfCost?.p ?? base.p };
}

function specFromRow(kind: vault.WrapKind, row: WrapRow, userId: number, opts?: AuthOptions): vault.WrapSpec {
  return {
    kind, salt: Buffer.from(row.salt, 'base64'),
    N: opts?.kdfCost?.N ?? row.N, r: opts?.kdfCost?.r ?? row.r, p: opts?.kdfCost?.p ?? row.p,
    aad: `wrap.${kind}.${userId}`,
  };
}

function recoveryIdOf(recoveryKey: Uint8Array): string {
  return oauth.sha256Hex(recoveryKey);
}

interface CreateInput {
  username: string; passphrase: string; admin?: boolean; kdfCost?: vault.KdfCost;
}

interface PreparedWrap { wrap: string; salt: string; N: number; r: number; p: number }
interface PreparedAccount {
  userId: number; recoveryId: string; recoveryKeyText: string; pass: PreparedWrap; rec: PreparedWrap;
}

function nextUserId(d: Database): number {
  return Number(store.getOn<{ n: number }>(d, 'SELECT COALESCE(MAX(id),0)+1 AS n FROM users')!.n);
}

// All KDF work happens BEFORE the transaction. Holding BEGIN IMMEDIATE across
// an await on a shared connection lets other callers commit into our rollback.
async function prepareAccount(input: CreateInput, userId: number): Promise<PreparedAccount> {
  const dek = vault.randomDek();
  const recoveryKey = vault.randomBytes(32);
  let passKek: Uint8Array | null = null;
  let recKek: Uint8Array | null = null;
  try {
    const passSalt = vault.randomBytes(16);
    const recSalt = vault.randomBytes(16);
    const passSpec = spec('passphrase', passSalt, userId, { kdfCost: input.kdfCost });
    const recSpec = spec('recovery', recSalt, userId, { kdfCost: input.kdfCost });
    passKek = await vault.deriveKek(input.passphrase, passSpec, input.kdfCost);
    recKek = await vault.deriveKek(recoveryKey, recSpec, input.kdfCost);
    const asRow = (w: string, s: vault.WrapSpec): PreparedWrap => ({
      wrap: w, salt: Buffer.from(s.salt).toString('base64'), N: s.N, r: s.r, p: s.p,
    });
    return {
      userId, recoveryId: recoveryIdOf(recoveryKey), recoveryKeyText: vault.formatRecoveryKey(recoveryKey),
      pass: asRow(vault.wrapDek(dek, passKek, passSpec), passSpec),
      rec: asRow(vault.wrapDek(dek, recKek, recSpec), recSpec),
    };
  } finally {
    vault.zero(dek); vault.zero(recoveryKey); vault.zero(passKek); vault.zero(recKek);
  }
}

function insertAccountInTx(d: Database, input: CreateInput, p: PreparedAccount): UserRow {
  store.runOn(d, 'INSERT INTO users(id, username, is_admin, recovery_id) VALUES (?,?,?,?)',
    [p.userId, input.username, input.admin ? 1 : 0, p.recoveryId]);
  for (const [kind, w] of [['passphrase', p.pass], ['recovery', p.rec]] as const) {
    store.runOn(d, 'INSERT INTO key_wraps(user_id, kind, wrap, salt, N, r, p) VALUES (?,?,?,?,?,?,?)',
      [p.userId, kind, w.wrap, w.salt, w.N, w.r, w.p]);
  }
  return store.getOn<UserRow>(d, 'SELECT * FROM users WHERE id=?', [p.userId])!;
}

export async function createUser(input: CreateInput): Promise<{ user: UserRow; recoveryKey: string }> {
  checkUsername(input.username);
  checkPassphrase(input.passphrase);
  const d = db();
  const prepared = await prepareAccount(input, nextUserId(d));
  return store.txOn(d, () => ({ user: insertAccountInTx(d, input, prepared), recoveryKey: prepared.recoveryKeyText }));
}

export async function login(
  username: string, passphrase: string, _ip?: string, opts?: AuthOptions,
): Promise<Unlocked> {
  checkUsername(username);
  if (typeof passphrase !== 'string') throw new AppError('UNAUTHENTICATED', 'Invalid credentials');
  const d = db();
  const row = store.getOn<UserRow>(d, 'SELECT * FROM users WHERE username = ? COLLATE NOCASE', [username]);
  const fail = () => new AppError('UNAUTHENTICATED', 'Invalid credentials');
  if (passphrase.length > 1024) throw fail();
  checkThrottle(username, _ip);
  const dummySalt = vault.randomBytes(16);
  let kek: Uint8Array | null = null;
  let dek: Uint8Array | null = null;
  try {
    if (!row || row.disabled_at) {
      // Comparable work for unknown / disabled users.
      kek = await vault.deriveKek('dummy-passphrase-not-a-real-secret', spec('passphrase', dummySalt, 1, opts), opts?.kdfCost);
      recordFailure(username, _ip);
      throw fail();
    }
    const wrap = store.getOn<WrapRow>(d,
      "SELECT wrap, salt, N, r, p FROM key_wraps WHERE user_id=? AND kind='passphrase'", [row.id]);
    if (!wrap) { recordFailure(username, _ip); throw fail(); }
    const s = specFromRow('passphrase', wrap, row.id, opts);
    kek = await vault.deriveKek(passphrase, s, opts?.kdfCost);
    dek = vault.unwrapDek(wrap.wrap, kek, s);
    if (!dek) { recordFailure(username, _ip); throw fail(); }
    resetThrottle(username, _ip);
    const keys = vault.deriveSubkeys(dek);
    return { userId: row.id, username: row.username, isAdmin: !!row.is_admin, keys, epoch: wrap.salt };
  } finally {
    vault.zero(kek); vault.zero(dek); vault.zero(dummySalt);
  }
}

/** Salt of the current passphrase wrap; a new value on every rotation. */
export function passphraseEpoch(userId: number): string | null {
  const row = store.getOn<{ salt: string }>(db(),
    "SELECT salt FROM key_wraps WHERE user_id=? AND kind='passphrase'", [userId]);
  return row?.salt ?? null;
}

export async function changePassphrase(
  userId: number, currentPassphrase: string, newPassphrase: string, opts?: AuthOptions,
): Promise<void> {
  checkPassphrase(newPassphrase);
  const d = db();
  const wrap = store.getOn<WrapRow>(d,
    "SELECT wrap, salt, N, r, p FROM key_wraps WHERE user_id=? AND kind='passphrase'", [userId]);
  if (!wrap) throw new AppError('UNAUTHENTICATED', 'Invalid credentials');
  let oldKek: Uint8Array | null = null;
  let newKek: Uint8Array | null = null;
  let dek: Uint8Array | null = null;
  try {
    const oldSpec = specFromRow('passphrase', wrap, userId, opts);
    oldKek = await vault.deriveKek(currentPassphrase, oldSpec, opts?.kdfCost);
    dek = vault.unwrapDek(wrap.wrap, oldKek, oldSpec);
    if (!dek) throw new AppError('UNAUTHENTICATED', 'Invalid credentials');
    const newSalt = vault.randomBytes(16);
    const newSpec = spec('passphrase', newSalt, userId, opts);
    newKek = await vault.deriveKek(newPassphrase, newSpec, opts?.kdfCost);
    const wrapped = vault.wrapDek(dek, newKek, newSpec);
    store.txOn(d, () => {
      store.runOn(d,
        "UPDATE key_wraps SET wrap=?, salt=?, N=?, r=?, p=?, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE user_id=? AND kind='passphrase'",
        [wrapped, Buffer.from(newSalt).toString('base64'), newSpec.N, newSpec.r, newSpec.p, userId]);
      revokeDelegatedInTx(d, userId);
    });
  } finally {
    vault.zero(oldKek); vault.zero(newKek); vault.zero(dek);
  }
}

export async function recoverWithKey(
  recoveryText: string, newPassphrase: string, opts?: AuthOptions,
): Promise<{ userId: number; username: string }> {
  checkPassphrase(newPassphrase);
  let recoveryKey: Uint8Array;
  try { recoveryKey = vault.parseRecoveryKey(recoveryText); }
  catch { throw new AppError('UNAUTHENTICATED', 'Invalid credentials'); }
  const d = db();
  const rid = recoveryIdOf(recoveryKey);
  const user = store.getOn<UserRow>(d, 'SELECT * FROM users WHERE recovery_id=?', [rid]);
  const matched = vault.constantTimeEqual(
    Buffer.from(rid, 'hex'), Buffer.from(user ? user.recovery_id : Buffer.alloc(32).toString('hex'), 'hex'));
  if (!user || !matched || user.disabled_at) {
    vault.zero(recoveryKey);
    throw new AppError('UNAUTHENTICATED', 'Invalid credentials');
  }
  let kek: Uint8Array | null = null;
  let newKek: Uint8Array | null = null;
  let dek: Uint8Array | null = null;
  try {
    const wrap = store.getOn<WrapRow>(d,
      "SELECT wrap, salt, N, r, p FROM key_wraps WHERE user_id=? AND kind='recovery'", [user.id]);
    if (!wrap) throw new AppError('UNAUTHENTICATED', 'Invalid credentials');
    const recSpec = specFromRow('recovery', wrap, user.id, opts);
    kek = await vault.deriveKek(recoveryKey, recSpec, opts?.kdfCost);
    dek = vault.unwrapDek(wrap.wrap, kek, recSpec);
    if (!dek) throw new AppError('UNAUTHENTICATED', 'Invalid credentials');
    const salt = vault.randomBytes(16);
    const passSpec = spec('passphrase', salt, user.id, opts);
    newKek = await vault.deriveKek(newPassphrase, passSpec, opts?.kdfCost);
    const wrapped = vault.wrapDek(dek, newKek, passSpec);
    store.txOn(d, () => {
      store.runOn(d,
        "UPDATE key_wraps SET wrap=?, salt=?, N=?, r=?, p=?, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE user_id=? AND kind='passphrase'",
        [wrapped, Buffer.from(salt).toString('base64'), passSpec.N, passSpec.r, passSpec.p, user.id]);
      revokeDelegatedInTx(d, user.id);
    });
    return { userId: user.id, username: user.username };
  } finally {
    vault.zero(recoveryKey); vault.zero(kek); vault.zero(newKek); vault.zero(dek);
  }
}

const INVITE_PREFIX = 'msi-';

export async function createInvite(
  createdBy: number, ttlSeconds = 7 * 86400,
): Promise<{ code: string; expiresAt: string }> {
  const d = db();
  const raw = vault.randomBytes(32);
  const code = INVITE_PREFIX + vault.formatRecoveryKey(raw).toLowerCase().replace(/-/g, '');
  const codeHash = inviteHash(code);
  const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();
  store.runOn(d,
    'INSERT INTO invites(code_hash, created_by, expires_at) VALUES (?, ?, ?)',
    [codeHash, createdBy, expiresAt]);
  vault.zero(raw);
  return { code, expiresAt };
}

function inviteHash(code: string): string {
  return oauth.sha256Hex(Buffer.from(code.trim().toLowerCase(), 'utf8'));
}

function validInvite(d: Database, code: string): InviteRow {
  const hash = inviteHash(code);
  const invite = store.getOn<InviteRow>(d, 'SELECT * FROM invites WHERE code_hash=?', [hash]);
  // Compare the hash in constant time; do comparable work on a miss so the
  // existence of a hash is not observable through timing.
  const stored = invite ? Buffer.from(invite.code_hash, 'hex') : Buffer.alloc(32);
  const matched = vault.constantTimeEqual(Buffer.from(hash, 'hex'), stored);
  if (!invite || !matched || invite.used_at || invite.used_by ||
    new Date(invite.expires_at).getTime() <= Date.now()) {
    throw new AppError('VALIDATION', 'Invite is invalid, used or expired', 'invite');
  }
  return invite;
}

export function listInvites(): Array<Omit<InviteRow, 'code_hash'>> {
  const rows = store.allOn<InviteRow>(db(),
    'SELECT id, code_hash, created_by, expires_at, used_by, used_at, created_at FROM invites ORDER BY id DESC');
  return rows.map(({ code_hash: _ignored, ...rest }) => rest);
}

export async function registerWithInvite(
  code: string, username: string, passphrase: string, opts?: AuthOptions,
): Promise<{ user: UserRow; recoveryKey: string }> {
  checkUsername(username);
  checkPassphrase(passphrase);
  const d = db();
  // Validate the invite BEFORE the two expensive scrypt calls: an unauthenticated
  // caller must not be able to burn KDF work with random invite codes.
  validInvite(d, code);
  const input: CreateInput = { username, passphrase, admin: false, kdfCost: opts?.kdfCost };
  const prepared = await prepareAccount(input, nextUserId(d));
  return store.txOn(d, () => {
    const invite = validInvite(d, code); // recheck inside the transaction (single-use)
    const user = insertAccountInTx(d, input, prepared);
    store.runOn(d, 'UPDATE invites SET used_by=?, used_at=strftime(\'%Y-%m-%dT%H:%M:%fZ\',\'now\') WHERE id=?',
      [user.id, invite.id]);
    return { user, recoveryKey: prepared.recoveryKeyText };
  });
}

export function listUsers(): Array<Omit<UserRow, 'recovery_id'>> {
  const rows = store.allOn<UserRow>(db(), 'SELECT * FROM users ORDER BY id');
  return rows.map(({ recovery_id: _ignored, ...rest }) => rest);
}

export function getUserById(userId: number): Omit<UserRow, 'recovery_id'> | null {
  const row = store.getOn<UserRow>(db(), 'SELECT * FROM users WHERE id=?', [userId]);
  if (!row) return null;
  const { recovery_id: _ignored, ...rest } = row;
  return rest;
}

// Rotating the passphrase must end every delegated credential, not just the old
// passphrase: agent tokens, OAuth grants (a refresh token only survives while
// its grant does) and unexchanged authorization codes.
function revokeDelegatedInTx(d: Database, userId: number): void {
  const now = new Date().toISOString();
  store.runOn(d, 'UPDATE agent_tokens SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL', [now, userId]);
  const grants = store.allOn<{ id: number }>(d,
    'SELECT id FROM oauth_grants WHERE user_id=? AND revoked_at IS NULL', [userId]);
  for (const g of grants) revokeGrantFamily(d, g.id, now);
  store.runOn(d, 'DELETE FROM oauth_codes WHERE user_id=? AND consumed_at IS NULL', [userId]);
}

export function setDisabled(userId: number, disabled: boolean): void {
  const d = db();
  const now = new Date().toISOString();
  store.txOn(d, () => {
    store.runOn(d, 'UPDATE users SET disabled_at=? WHERE id=?', [disabled ? now : null, userId]);
    if (disabled) revokeDelegatedInTx(d, userId);
  });
}

export function disableUser(userId: number): void { setDisabled(userId, true); }
export function enableUser(userId: number): void { setDisabled(userId, false); }

export function deleteUser(userId: number): void {
  const d = db();
  const user = store.getOn<UserRow>(d, 'SELECT * FROM users WHERE id=?', [userId]);
  if (!user) throw new AppError('NOT_FOUND', 'User not found');
  userdb.close(userId);
  store.txOn(d, () => {
    store.runOn(d, 'DELETE FROM agent_tokens WHERE user_id=?', [userId]);
    store.runOn(d, 'DELETE FROM key_wraps WHERE user_id=?', [userId]);
    store.runOn(d, 'UPDATE invites SET used_by=NULL WHERE used_by=?', [userId]);
    store.runOn(d, 'DELETE FROM users WHERE id=?', [userId]);
  });
  for (const suffix of ['', '-wal', '-shm']) {
    try { unlinkSync(userDbPath(userId) + suffix); } catch { /* already absent */ }
  }
}

// ---- Agent tokens -----------------------------------------------------------

const TOKEN_RE = /^msk_([0-9a-f]{16})\.([A-Za-z0-9_-]{43})$/;

export interface CreatedAgentToken {
  token: string; tokenId: string; label: string; mode: 'read' | 'write'; createdAt: string;
}

// The wrap protects the derived subkeys (equivalent to wrapping the DEK: no
// data re-encryption is needed when a token is created or revoked).
export function createAgentToken(
  userId: number, label: string, mode: 'read' | 'write', keys: vaultSubkeys,
): CreatedAgentToken {
  if (!/^.{1,120}$/.test(label)) throw new AppError('VALIDATION', 'Invalid label', 'label');
  if (mode !== 'read' && mode !== 'write') throw new AppError('VALIDATION', 'Invalid mode', 'mode');
  const d = db();
  const tokenId = Buffer.from(vault.randomBytes(8)).toString('hex');
  const secret = vault.randomBytes(32);
  const secretText = Buffer.from(secret).toString('base64url');
  const salt = vault.randomBytes(16);
  const s: vault.WrapSpec = {
    kind: 'agent', salt, N: 1, r: 1, p: 1, aad: `wrap.agent.${userId}.${tokenId}`,
  };
  let kek: Uint8Array | null = null;
  let blob: Uint8Array | null = null;
  try {
    kek = vault.hkdfSha256(secret, salt, Buffer.from('wrap.agent.v1', 'utf8'), 32);
    blob = new Uint8Array(64);
    blob.set(keys.enc, 0);
    blob.set(keys.idx, 32);
    const wrap = vault.sealRaw(kek, s.aad, blob);
    const res = store.runOn(d,
      'INSERT INTO agent_tokens(user_id, token_id, wrap, salt, mode, label) VALUES (?, ?, ?, ?, ?, ?)',
      [userId, tokenId, wrap, Buffer.from(salt).toString('base64'), mode, label]);
    return {
      token: `msk_${tokenId}.${secretText}`, tokenId,
      label, mode, createdAt: store.getOn<{ created_at: string }>(d, 'SELECT created_at FROM agent_tokens WHERE id=?', [Number(res.lastInsertRowid)])!.created_at,
    };
  } finally {
    vault.zero(secret); vault.zero(kek); vault.zero(blob);
  }
}

export function listAgentTokens(userId: number): Array<Pick<AgentTokenRow, 'token_id' | 'mode' | 'label' | 'created_at' | 'last_used_at' | 'revoked_at'>> {
  return store.allOn<AgentTokenRow>(db(),
    'SELECT token_id, mode, label, created_at, last_used_at, revoked_at FROM agent_tokens WHERE user_id=? ORDER BY id DESC',
    [userId]);
}

export function revokeAgentToken(userId: number, tokenId: string): void {
  const r = store.runOn(db(),
    'UPDATE agent_tokens SET revoked_at=strftime(\'%Y-%m-%dT%H:%M:%fZ\',\'now\') WHERE user_id=? AND token_id=? AND revoked_at IS NULL',
    [userId, tokenId]);
  if (!r.changes) throw new AppError('NOT_FOUND', 'Token not found');
}

export interface CredentialUnlock {
  userId: number; username: string; mode: 'read' | 'write'; tokenId: string; label: string; keys: oauth.OAuthKeys;
}
export type AgentUnlock = CredentialUnlock;

export function unlockWithAgentToken(token: string): AgentUnlock {
  const fail = () => new AppError('UNAUTHENTICATED', 'Invalid token');
  const m = typeof token === 'string' ? TOKEN_RE.exec(token) : null;
  if (!m) throw fail();
  const [, tokenId, secretText] = m;
  const d = db();
  const row = store.getOn<AgentTokenRow>(d, 'SELECT * FROM agent_tokens WHERE token_id=?', [tokenId]);
  // Unknown id and bad secret both fail identically after comparable HKDF work.
  const salt = row ? Buffer.from(row.salt, 'base64') : vault.randomBytes(16);
  const secret = Buffer.from(secretText, 'base64url');
  if (Buffer.from(secret).toString('base64url') !== secretText) { vault.zero(secret); throw fail(); }
  let kek: Uint8Array | null = null;
  let blob: Uint8Array | null = null;
  try {
    kek = vault.hkdfSha256(secret, salt, Buffer.from('wrap.agent.v1', 'utf8'), 32);
    if (row) {
      const user = store.getOn<UserRow>(d, 'SELECT * FROM users WHERE id=?', [row.user_id]);
      const aad = `wrap.agent.${row.user_id}.${row.token_id}`;
      blob = vault.openRaw(kek, aad, row.wrap);
      if (!blob || blob.length !== 64 || !user || user.disabled_at || row.revoked_at) throw fail();
      const now = Date.now();
      if (!row.last_used_at || now - new Date(row.last_used_at).getTime() >= 60_000) {
        store.runOn(d, 'UPDATE agent_tokens SET last_used_at=strftime(\'%Y-%m-%dT%H:%M:%fZ\',\'now\') WHERE id=?', [row.id]);
      }
      return {
        userId: row.user_id, username: user.username, mode: row.mode, tokenId: row.token_id, label: row.label,
        keys: { enc: blob.slice(0, 32), idx: blob.slice(32, 64) },
      };
    }
    // Unknown id must do comparable HKDF + GCM work before failing.
    const dummy = vault.sealRaw(kek, 'wrap.agent.dummy', new Uint8Array(64));
    vault.openRaw(kek, 'wrap.agent.dummy', dummy);
    throw fail();
  } finally {
    vault.zero(secret); vault.zero(kek); vault.zero(blob);
  }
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
  const sec = confidential ? oauth.newSecret() : null;
  try {
    const hash = sec ? oauth.sha256Hex(sec.text) : null;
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
  const r = store.runOn(db(), 'DELETE FROM oauth_clients WHERE client_id=?', [clientId]);
  if (!r.changes) throw new AppError('NOT_FOUND', 'Client not found');
}

export function countOAuthClients(): number {
  return store.countOn(db(), 'SELECT COUNT(*) AS n FROM oauth_clients');
}

export function pruneOAuthClients(): void {
  store.runOn(db(), `DELETE FROM oauth_clients
     WHERE source = 'dcr'
       AND created_at < strftime('%Y-%m-%dT%H:%M:%fZ','now','-30 days')
       AND NOT EXISTS (SELECT 1 FROM oauth_grants g WHERE g.client_id = oauth_clients.client_id)`);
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
  store.runOn(d, `DELETE FROM oauth_refresh_tokens
     WHERE (consumed_at IS NOT NULL OR expires_at < strftime('%Y-%m-%dT%H:%M:%fZ','now'))
       AND created_at < strftime('%Y-%m-%dT%H:%M:%fZ','now','-30 days')`);
}

function subkeyBlob(keys: oauth.OAuthKeys): Uint8Array {
  const blob = new Uint8Array(64);
  blob.set(keys.enc, 0);
  blob.set(keys.idx, 32);
  return blob;
}

function sealBlob(secret: Uint8Array, info: string, aad: string, blob: Uint8Array): { wrap: string; salt: string } {
  const salt = vault.randomBytes(16);
  let kek: Uint8Array | null = null;
  try {
    kek = vault.hkdfSha256(secret, salt, Buffer.from(info, 'utf8'), 32);
    return { wrap: vault.sealRaw(kek, aad, blob), salt: Buffer.from(salt).toString('base64') };
  } finally {
    vault.zero(kek); vault.zero(salt);
  }
}

function openBlob(secret: Uint8Array, saltB64: string, info: string, aad: string, wrap: string): Uint8Array | null {
  let kek: Uint8Array | null = null;
  try {
    kek = vault.hkdfSha256(secret, Buffer.from(saltB64, 'base64'), Buffer.from(info, 'utf8'), 32);
    return vault.openRaw(kek, aad, wrap);
  } finally {
    vault.zero(kek);
  }
}

function revokeGrantFamily(d: Database, grantId: number, now: string): void {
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
  keys: oauth.OAuthKeys;
  clientId: string;
  redirectUri: string;
  scope: string;
  mode: 'read' | 'write';
  resource: string;
  codeChallenge: string;
}): OAuthAuthorizationCreated {
  const d = db();
  const now = new Date().toISOString();
  const expiresAt = new Date(Date.now() + oauth.OAUTH_CODE_TTL_SECONDS * 1000).toISOString();
  const codeObj = oauth.newCode();
  const codeId = oauth.newTokenId();
  const pendingSalt = vault.randomBytes(16);
  let kek: Uint8Array | null = null;
  let blob: Uint8Array | null = null;
  try {
    return store.txOn(d, () => {
      pruneOAuth(d);
      const client = store.getOn<OAuthClientRow>(d, 'SELECT * FROM oauth_clients WHERE client_id=?', [input.clientId]);
      if (!client) throw new AppError('VALIDATION', 'Invalid authorization request');
      const clientObj = clientFromRow(client);
      if (!clientObj.redirectUris.some((u) => oauth.redirectMatches(u, input.redirectUri))) {
        throw new AppError('VALIDATION', 'Invalid authorization request');
      }
      const scopes = oauth.parseScope(input.scope);
      const cap = oauth.parseScope(client.scope);
      if (!scopes.every((s) => cap.includes(s))) throw new AppError('VALIDATION', 'Invalid authorization request');
      if (input.mode === 'write' && !scopes.includes('ministudy.write')) throw new AppError('VALIDATION', 'Invalid authorization request');
      if (input.mode === 'read' && !scopes.includes('ministudy.read')) throw new AppError('VALIDATION', 'Invalid authorization request');
      if (!oauth.OAUTH_PKCE_RE.test(input.codeChallenge)) throw new AppError('VALIDATION', 'Invalid authorization request');
      // Re-consent replaces any prior grant for (user, client, resource).
      const prior = store.allOn<{ id: number }>(d,
        'SELECT id FROM oauth_grants WHERE user_id=? AND client_id=? AND resource=? AND revoked_at IS NULL',
        [input.userId, input.clientId, input.resource]);
      for (const p of prior) revokeGrantFamily(d, p.id, now);
      const g = store.runOn(d,
        'INSERT INTO oauth_grants(user_id, client_id, mode, scope, resource) VALUES (?,?,?,?,?)',
        [input.userId, input.clientId, input.mode, oauth.normalizeScope(scopes), input.resource]);
      const grantId = Number(g.lastInsertRowid);
      blob = subkeyBlob(input.keys);
      kek = vault.hkdfSha256(codeObj.bytes, pendingSalt, Buffer.from('wrap.oauth-code.v1', 'utf8'), 32);
      const pendingWrap = vault.sealRaw(kek, `wrap.oauth-code.${codeId}`, blob);
      store.runOn(d,
        'INSERT INTO oauth_codes(code_id, code_hash, client_id, user_id, grant_id, redirect_uri, code_challenge, scope, mode, resource, pending_wrap, pending_salt, expires_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
        [codeId, oauth.sha256Hex(codeObj.text), input.clientId, input.userId, grantId,
          input.redirectUri, input.codeChallenge, oauth.normalizeScope(scopes), input.mode, input.resource,
          pendingWrap, Buffer.from(pendingSalt).toString('base64'), expiresAt]);
      return { code: codeObj.text, redirectUri: input.redirectUri, grantId, expiresAt };
    });
  } finally {
    vault.zero(codeObj.bytes); vault.zero(pendingSalt); vault.zero(kek); vault.zero(blob);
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
  if (typeof input.code !== 'string' || !oauth.OAUTH_CODE_RE.test(input.code)) {
    throw new oauth.OAuthTokenError('invalid_grant', 'Invalid authorization code');
  }
  const d = db();
  const now = new Date().toISOString();
  let outcome: { pair?: OAuthTokenPair; error?: oauth.OAuthTokenError } = {};
  store.txOn(d, () => {
    pruneOAuth(d);
    const fail = (code: 'invalid_grant' | 'invalid_scope' | 'invalid_target', msg: string) => {
      outcome = { error: new oauth.OAuthTokenError(code, msg) };
    };
    const row = store.getOn<OAuthCodeRow>(d, 'SELECT * FROM oauth_codes WHERE code_hash=?', [oauth.sha256Hex(input.code)]);
    if (!row) { fail('invalid_grant', 'Invalid authorization code'); return; }
    if (row.client_id !== input.clientId) { fail('invalid_grant', 'Invalid authorization code'); return; }
    if (!oauth.redirectMatches(row.redirect_uri, input.redirectUri)) { fail('invalid_grant', 'Invalid authorization code'); return; }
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
    if (!oauth.verifyPkceS256(input.codeVerifier, row.code_challenge)) { consume(); fail('invalid_grant', 'Invalid authorization code'); return; }
    if (!row.pending_wrap || !row.pending_salt) { consume(); fail('invalid_grant', 'Invalid authorization code'); return; }
    const codeBytes = Buffer.from(input.code, 'base64url');
    let blob: Uint8Array | null = null;
    let accessSecret: Uint8Array | null = null;
    let refreshSecret: Uint8Array | null = null;
    try {
      blob = openBlob(codeBytes, row.pending_salt, 'wrap.oauth-code.v1', `wrap.oauth-code.${row.code_id}`, row.pending_wrap);
      if (!blob || blob.length !== 64) { consume(); fail('invalid_grant', 'Invalid authorization code'); return; }
      const access = oauth.newAccessToken();
      accessSecret = access.secret;
      const sealedAccess = sealBlob(access.secret, 'wrap.oauth-access.v1', `wrap.oauth-access.${grant.id}.${access.tokenId}`, blob);
      const accessExpires = new Date(Date.now() + oauth.OAUTH_ACCESS_TTL_SECONDS * 1000).toISOString();
      store.runOn(d,
        'INSERT INTO oauth_access_tokens(grant_id, token_id, wrap, salt, expires_at) VALUES (?,?,?,?,?)',
        [grant.id, access.tokenId, sealedAccess.wrap, sealedAccess.salt, accessExpires]);
      let refreshToken: string | null = null;
      if (oauth.parseScope(grant.scope).includes('offline_access')) {
        const refresh = oauth.newRefreshToken();
        refreshSecret = refresh.secret;
        const sealedRefresh = sealBlob(refresh.secret, 'wrap.oauth-refresh.v1', `wrap.oauth-refresh.${grant.id}`, blob);
        const refreshExpires = new Date(Date.now() + oauth.OAUTH_REFRESH_TTL_SECONDS * 1000).toISOString();
        store.runOn(d,
          'INSERT INTO oauth_refresh_tokens(grant_id, token_hash, expires_at) VALUES (?,?,?)',
          [grant.id, oauth.sha256Hex(refresh.token), refreshExpires]);
        store.runOn(d, 'UPDATE oauth_grants SET refresh_wrap=?, refresh_salt=? WHERE id=?',
          [sealedRefresh.wrap, sealedRefresh.salt, grant.id]);
        refreshToken = refresh.token;
      }
      store.runOn(d, 'UPDATE oauth_grants SET activated_at=? WHERE id=?', [now, grant.id]);
      consume();
      outcome = { pair: { accessToken: access.token, refreshToken, expiresIn: oauth.OAUTH_ACCESS_TTL_SECONDS, scope: grant.scope, mode: grant.mode } };
    } finally {
      vault.zero(codeBytes); vault.zero(blob); vault.zero(accessSecret); vault.zero(refreshSecret);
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
  const m = typeof input.refreshToken === 'string' ? oauth.OAUTH_REFRESH_RE.exec(input.refreshToken) : null;
  if (!m) throw new oauth.OAuthTokenError('invalid_grant', 'Invalid refresh token');
  const d = db();
  const now = new Date().toISOString();
  let outcome: { pair?: OAuthTokenPair; error?: oauth.OAuthTokenError } = {};
  store.txOn(d, () => {
    pruneOAuth(d);
    const fail = (code: 'invalid_grant' | 'invalid_scope' | 'invalid_target', msg: string) => {
      outcome = { error: new oauth.OAuthTokenError(code, msg) };
    };
    const row = store.getOn<OAuthRefreshRow>(d, 'SELECT * FROM oauth_refresh_tokens WHERE token_hash=?', [oauth.sha256Hex(input.refreshToken)]);
    if (!row) { fail('invalid_grant', 'Invalid refresh token'); return; }
    const grant = store.getOn<OAuthGrantRow>(d, 'SELECT * FROM oauth_grants WHERE id=?', [row.grant_id]);
    if (!grant) { fail('invalid_grant', 'Invalid refresh token'); return; }
    if (grant.client_id !== input.clientId) { fail('invalid_grant', 'Invalid refresh token'); return; }
    if (grant.resource !== input.resource) { fail('invalid_target', 'Resource does not match this server'); return; }
    if (input.scope !== undefined && oauth.normalizeScope(oauth.parseScope(input.scope)) !== grant.scope) {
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
    let blob: Uint8Array | null = null;
    let accessSecret: Uint8Array | null = null;
    let refreshSecret: Uint8Array | null = null;
    try {
      blob = openBlob(secretBytes, grant.refresh_salt, 'wrap.oauth-refresh.v1', `wrap.oauth-refresh.${grant.id}`, grant.refresh_wrap);
      if (!blob || blob.length !== 64) { fail('invalid_grant', 'Invalid refresh token'); return; }
      const access = oauth.newAccessToken();
      accessSecret = access.secret;
      const refresh = oauth.newRefreshToken();
      refreshSecret = refresh.secret;
      const newHash = oauth.sha256Hex(refresh.token);
      revokeGrantFamilyAccessOnly(d, grant.id, now);
      store.runOn(d, 'UPDATE oauth_refresh_tokens SET consumed_at=?, replaced_by=? WHERE id=?', [now, newHash, row.id]);
      const sealedRefresh = sealBlob(refresh.secret, 'wrap.oauth-refresh.v1', `wrap.oauth-refresh.${grant.id}`, blob);
      const refreshExpires = new Date(Date.now() + oauth.OAUTH_REFRESH_TTL_SECONDS * 1000).toISOString();
      store.runOn(d, 'INSERT INTO oauth_refresh_tokens(grant_id, token_hash, expires_at) VALUES (?,?,?)',
        [grant.id, newHash, refreshExpires]);
      store.runOn(d, 'UPDATE oauth_grants SET refresh_wrap=?, refresh_salt=?, last_used_at=? WHERE id=?',
        [sealedRefresh.wrap, sealedRefresh.salt, now, grant.id]);
      const sealedAccess = sealBlob(access.secret, 'wrap.oauth-access.v1', `wrap.oauth-access.${grant.id}.${access.tokenId}`, blob);
      const accessExpires = new Date(Date.now() + oauth.OAUTH_ACCESS_TTL_SECONDS * 1000).toISOString();
      store.runOn(d, 'INSERT INTO oauth_access_tokens(grant_id, token_id, wrap, salt, expires_at) VALUES (?,?,?,?,?)',
        [grant.id, access.tokenId, sealedAccess.wrap, sealedAccess.salt, accessExpires]);
      outcome = { pair: { accessToken: access.token, refreshToken: refresh.token, expiresIn: oauth.OAUTH_ACCESS_TTL_SECONDS, scope: grant.scope, mode: grant.mode } };
    } finally {
      vault.zero(secretBytes); vault.zero(blob); vault.zero(accessSecret); vault.zero(refreshSecret);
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
  tokenId: string; grantId: number; clientName: string; label: string; keys: oauth.OAuthKeys;
}

export function unlockWithOAuthAccessToken(token: string, expectedResource: string): OAuthUnlock {
  const fail = () => new AppError('UNAUTHENTICATED', 'Invalid token');
  const m = typeof token === 'string' ? oauth.OAUTH_ACCESS_RE.exec(token) : null;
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
      const dummy = vault.sealRaw(kek, 'wrap.oauth.dummy', new Uint8Array(64));
      vault.openRaw(kek, 'wrap.oauth.dummy', dummy);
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

export function revokeOAuthToken(input: { token: string; clientId?: string }): void {
  const d = db();
  const now = new Date().toISOString();
  const token = input.token ?? '';
  if (oauth.OAUTH_ACCESS_RE.test(token)) {
    const m = oauth.OAUTH_ACCESS_RE.exec(token)!;
    const row = store.getOn<OAuthAccessRow>(d, 'SELECT * FROM oauth_access_tokens WHERE token_id=?', [m[1]]);
    if (!row) return;
    const grant = store.getOn<OAuthGrantRow>(d, 'SELECT * FROM oauth_grants WHERE id=?', [row.grant_id]);
    if (input.clientId && (!grant || grant.client_id !== input.clientId)) return;
    store.runOn(d, 'UPDATE oauth_access_tokens SET revoked_at=? WHERE id=? AND revoked_at IS NULL', [now, row.id]);
    return;
  }
  if (oauth.OAUTH_REFRESH_RE.test(token)) {
    const row = store.getOn<OAuthRefreshRow>(d, 'SELECT * FROM oauth_refresh_tokens WHERE token_hash=?', [oauth.sha256Hex(token)]);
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

// ---- Agent activity log ------------------------------------------------------
// One row per MCP tools/call: tool name, actor, outcome and duration only.
// Never arguments, prompts, or study content. Capped at 500 rows per user.

export interface AgentActivityInput {
  userId: number;
  credentialKind: 'token' | 'oauth';
  credentialId: string;
  label: string;
  tool: string;
  ok: boolean;
  durationMs: number;
}

export interface AgentActivityRow {
  id: number;
  ts: string;
  credentialKind: 'token' | 'oauth';
  credentialId: string;
  label: string;
  tool: string;
  ok: boolean;
  durationMs: number;
}

interface AgentActivityDbRow {
  id: number; ts: string; credential_kind: 'token' | 'oauth'; credential_id: string;
  label: string; tool: string; ok: number; duration_ms: number;
}

const ACTIVITY_KEEP = 500;

export function logAgentActivity(input: AgentActivityInput): void {
  try {
    const d = db();
    const tool = /^[a-z0-9_]{1,64}$/.test(input.tool) ? input.tool : 'unknown';
    const label = String(input.label ?? '').slice(0, 120) || 'Unknown';
    const kind = input.credentialKind === 'oauth' ? 'oauth' : 'token';
    const credentialId = String(input.credentialId ?? '').slice(0, 120);
    const durationMs = Math.min(120_000, Math.max(0, Math.trunc(Number(input.durationMs) || 0)));
    store.txOn(d, () => {
      store.runOn(d,
        'INSERT INTO agent_activity(user_id, credential_kind, credential_id, label, tool, ok, duration_ms) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [input.userId, kind, credentialId, label, tool, input.ok ? 1 : 0, durationMs]);
      store.runOn(d,
        `DELETE FROM agent_activity WHERE user_id=? AND id NOT IN (
           SELECT id FROM agent_activity WHERE user_id=? ORDER BY id DESC LIMIT ?
         )`,
        [input.userId, input.userId, ACTIVITY_KEEP]);
    });
  } catch {
    // Activity logging is best effort; it must never fail a tool call.
  }
}

export function listAgentActivity(userId: number, limit = 50): AgentActivityRow[] {
  const n = Math.min(200, Math.max(1, Math.trunc(Number(limit) || 50)));
  const rows = store.allOn<AgentActivityDbRow>(db(),
    'SELECT id, ts, credential_kind, credential_id, label, tool, ok, duration_ms FROM agent_activity WHERE user_id=? ORDER BY id DESC LIMIT ?',
    [userId, n]);
  return rows.map((r) => ({
    id: r.id, ts: r.ts, credentialKind: r.credential_kind, credentialId: r.credential_id,
    label: r.label, tool: r.tool, ok: r.ok === 1, durationMs: r.duration_ms,
  }));
}

export function clearAgentActivity(userId: number): void {
  store.runOn(db(), 'DELETE FROM agent_activity WHERE user_id=?', [userId]);
}

// ---- Login throttling (per username and per IP, in memory) ------------------

interface Throttle { count: number; until: number }
const userFails = new Map<string, Throttle>();
const ipFails = new Map<string, Throttle>();
const BASE_MS = (): number => Math.max(1, Number(process.env.AUTH_THROTTLE_BASE_MS || 1000));

function bump(map: Map<string, Throttle>, key: string | undefined): void {
  if (!key) return;
  key = key.toLowerCase();
  const cur = map.get(key);
  const count = (cur?.count ?? 0) + 1;
  const delay = Math.min(60_000, BASE_MS() * 2 ** (count - 1));
  map.set(key, { count, until: Date.now() + delay });
}

const THROTTLE_AFTER = 3;

function checkThrottle(username: string, ip?: string): void {
  const blocked = (t?: Throttle) => !!t && t.count >= THROTTLE_AFTER && t.until > Date.now();
  if (blocked(userFails.get(username.toLowerCase())) || blocked(ip ? ipFails.get(ip.toLowerCase()) : undefined)) {
    throw new AppError('UNAUTHENTICATED', 'Too many attempts; try again later');
  }
}

function recordFailure(username: string, ip?: string): void { bump(userFails, username); bump(ipFails, ip); }
function resetThrottle(username: string, ip?: string): void {
  userFails.delete(username.toLowerCase()); if (ip) ipFails.delete(ip.toLowerCase());
}
export function resetAllThrottles(): void { userFails.clear(); ipFails.clear(); }
export function throttleDelayMs(username: string, ip?: string): number {
  return Math.max(0, (userFails.get(username.toLowerCase())?.until ?? 0) - Date.now(), (ip ? ipFails.get(ip.toLowerCase())?.until ?? 0 : 0) - Date.now());
}
