// Auth domain box. Owns auth.db, identities, wraps, invites and agent tokens.
// Pure domain logic: no HTTP, no sessions, no study data, no unwrapped keys on disk.
import type { Database } from 'bun:sqlite';
import { unlinkSync } from 'node:fs';
import * as store from '../store/index.js';
import * as vault from '../vault/index.js';
import * as userdb from '../userdb/index.js';
import { userDbPath } from '../paths.js';
import { AppError } from '../errors.js';
import * as oauth from './oauth.js';
import { db } from './conn.js';
import { revokeGrantFamily } from './oauth.js';
import { appendLifecycle } from './journal.js';

export { open, migrate, close } from './conn.js';
export * from './oauth.js';
export * from './agents.js';
export { appendLifecycle, readLifecycleEvents, journalSeq, replayLifecycle, type LifecycleEvent } from './journal.js';

export interface UserRow {
  id: number; username: string; is_admin: number; recovery_id: string;
  disabled_at: string | null; session_epoch: number; created_at: string;
}
export interface WrapRow { wrap: string; salt: string; N: number; r: number; p: number }
export interface InviteRow {
  id: number; code_hash: string; created_by: number | null; expires_at: string;
  used_by: number | null; used_at: string | null; created_at: string;
}
export interface AuthOptions { kdfCost?: vault.KdfCost; ip?: string; username?: string }
export interface Unlocked {
  userId: number; username: string; isAdmin: boolean; keys: vaultSubkeys; epoch: string;
}
type vaultSubkeys = oauth.OAuthKeys;

export function hasUsers(): boolean {
  return store.countOn(db(), 'SELECT COUNT(*) AS n FROM users') > 0;
}

export function getMeta(key: string): string | null {
  try {
    const row = store.getOn<{ value: string | null }>(db(), 'SELECT value FROM meta WHERE key=?', [key]);
    return row?.value ?? null;
  } catch { return null; }
}

export function setMeta(d: Database, key: string, value: string): void {
  try {
    store.runOn(d, 'INSERT INTO meta(key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', [key, value]);
  } catch { /* meta exists only from v4 on */ }
}

/** True once the first account has ever been created; deletion never clears it. */
export function isInitialized(): boolean {
  return getMeta('initialized') !== null || hasUsers();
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
  setMeta(d, 'initialized', new Date().toISOString());
  for (const [kind, w] of [['passphrase', p.pass], ['recovery', p.rec]] as const) {
    store.runOn(d, 'INSERT INTO key_wraps(user_id, kind, wrap, salt, N, r, p) VALUES (?,?,?,?,?,?,?)',
      [p.userId, kind, w.wrap, w.salt, w.N, w.r, w.p]);
  }
  return store.getOn<UserRow>(d, 'SELECT * FROM users WHERE id=?', [p.userId])!;
}

export function usernameTaken(username: string): boolean {
  return !!store.getOn(db(), 'SELECT 1 AS one FROM users WHERE username=? COLLATE NOCASE', [username]);
}

export async function createUser(input: CreateInput): Promise<{ user: UserRow; recoveryKey: string }> {
  checkUsername(input.username);
  checkPassphrase(input.passphrase);
  const d = db();
  if (usernameTaken(input.username)) {
    throw new AppError('VALIDATION', 'username is taken', 'username');
  }
  const prepared = await prepareAccount(input, nextUserId(d));
  try {
    return store.txOn(d, () => {
      userdb.quarantine(prepared.userId);
      return { user: insertAccountInTx(d, input, prepared), recoveryKey: prepared.recoveryKeyText };
    });
  } catch (e) {
    if (e instanceof Error && /UNIQUE constraint/i.test(e.message)) {
      throw new AppError('VALIDATION', 'username is taken', 'username');
    }
    throw e;
  }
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
  beginLogin(username, _ip);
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
    // The account may have been disabled, deleted or rotated while the KDF
    // and unwrap ran; re-answer from a fresh row before handing out keys.
    const fresh = store.getOn<UserRow>(d, 'SELECT * FROM users WHERE id=?', [row.id]);
    if (!fresh || fresh.disabled_at || wrap.salt !== passphraseEpoch(row.id)) {
      recordFailure(username, _ip);
      throw fail();
    }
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
  // A stolen session must not get unlimited guesses at the current
  // passphrase: throttle it exactly like a login.
  if (opts?.username) beginLogin(opts.username, opts.ip);
  let oldKek: Uint8Array | null = null;
  let newKek: Uint8Array | null = null;
  let dek: Uint8Array | null = null;
  try {
    const oldSpec = specFromRow('passphrase', wrap, userId, opts);
    oldKek = await vault.deriveKek(currentPassphrase, oldSpec, opts?.kdfCost);
    dek = vault.unwrapDek(wrap.wrap, oldKek, oldSpec);
    if (!dek) {
      if (opts?.username) recordFailure(opts.username, opts.ip);
      throw new AppError('UNAUTHENTICATED', 'Invalid credentials');
    }
    const newSalt = vault.randomBytes(16);
    const newSpec = spec('passphrase', newSalt, userId, opts);
    newKek = await vault.deriveKek(newPassphrase, newSpec, opts?.kdfCost);
    const wrapped = vault.wrapDek(dek, newKek, newSpec);
    appendLifecycle({ type: 'rotate', userId, epoch: Buffer.from(newSalt).toString('base64') });
    store.txOn(d, () => {
      const fresh = store.getOn<UserRow>(d, 'SELECT * FROM users WHERE id=?', [userId]);
      if (!fresh || fresh.disabled_at) throw new AppError('UNAUTHENTICATED', 'Invalid credentials');
      // Compare-and-swap on the wrap that was verified: a concurrent
      // rotation wins and this one rolls back instead of clobbering it.
      const res = store.runOn(d,
        "UPDATE key_wraps SET wrap=?, salt=?, N=?, r=?, p=?, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE user_id=? AND kind='passphrase' AND salt=?",
        [wrapped, Buffer.from(newSalt).toString('base64'), newSpec.N, newSpec.r, newSpec.p, userId, wrap.salt]);
      if (!res.changes) throw new AppError('CONFLICT', 'Passphrase changed; try again');
      revokeDelegatedInTx(d, userId);
    });
    if (opts?.username) resetThrottle(opts.username, opts.ip);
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
    const passWrap = store.getOn<WrapRow>(d,
      "SELECT wrap, salt, N, r, p FROM key_wraps WHERE user_id=? AND kind='passphrase'", [user.id]);
    if (!passWrap) throw new AppError('UNAUTHENTICATED', 'Invalid credentials');
    const recSpec = specFromRow('recovery', wrap, user.id, opts);
    kek = await vault.deriveKek(recoveryKey, recSpec, opts?.kdfCost);
    dek = vault.unwrapDek(wrap.wrap, kek, recSpec);
    if (!dek) throw new AppError('UNAUTHENTICATED', 'Invalid credentials');
    const salt = vault.randomBytes(16);
    const passSpec = spec('passphrase', salt, user.id, opts);
    newKek = await vault.deriveKek(newPassphrase, passSpec, opts?.kdfCost);
    const wrapped = vault.wrapDek(dek, newKek, passSpec);
    appendLifecycle({ type: 'rotate', userId: user.id, epoch: Buffer.from(salt).toString('base64') });
    store.txOn(d, () => {
      const fresh = store.getOn<UserRow>(d, 'SELECT * FROM users WHERE id=?', [user.id]);
      if (!fresh || fresh.disabled_at) throw new AppError('UNAUTHENTICATED', 'Invalid credentials');
      const res = store.runOn(d,
        "UPDATE key_wraps SET wrap=?, salt=?, N=?, r=?, p=?, updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE user_id=? AND kind='passphrase' AND salt=?",
        [wrapped, Buffer.from(salt).toString('base64'), passSpec.N, passSpec.r, passSpec.p, user.id, passWrap.salt]);
      if (!res.changes) throw new AppError('CONFLICT', 'Passphrase changed; try again');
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
  // An invite dies with its creator: deleted (FK sets NULL) or disabled
  // creators leave invites unusable. Looked up before the compare so the
  // failure stays uniform.
  let creatorInvalid = false;
  if (invite) {
    if (invite.created_by === null) {
      creatorInvalid = true;
    } else {
      const creator = store.getOn<UserRow>(d, 'SELECT * FROM users WHERE id=?', [invite.created_by]);
      creatorInvalid = !creator || !!creator.disabled_at;
    }
  }
  // Compare the hash in constant time; do comparable work on a miss so the
  // existence of a hash is not observable through timing.
  const stored = invite ? Buffer.from(invite.code_hash, 'hex') : Buffer.alloc(32);
  const matched = vault.constantTimeEqual(Buffer.from(hash, 'hex'), stored);
  if (!invite || !matched || creatorInvalid || invite.used_at || invite.used_by ||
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
  checkRegisterThrottle(opts?.ip, code);
  try {
    // Validate the invite BEFORE the two expensive scrypt calls: an unauthenticated
    // caller must not be able to burn KDF work with random invite codes.
    validInvite(d, code);
    if (usernameTaken(username)) {
      throw new AppError('VALIDATION', 'username is taken', 'username');
    }
    const input: CreateInput = { username, passphrase, admin: false, kdfCost: opts?.kdfCost };
    const prepared = await prepareAccount(input, nextUserId(d));
    const result = store.txOn(d, () => {
      const invite = validInvite(d, code); // recheck inside the transaction (single-use)
      if (usernameTaken(username)) throw new AppError('VALIDATION', 'username is taken', 'username');
      userdb.quarantine(prepared.userId);
      const user = insertAccountInTx(d, input, prepared);
      store.runOn(d, 'UPDATE invites SET used_by=?, used_at=strftime(\'%Y-%m-%dT%H:%M:%fZ\',\'now\') WHERE id=?',
        [user.id, invite.id]);
      appendLifecycle({ type: 'use-invite', inviteId: invite.id, userId: user.id });
      return { user, recoveryKey: prepared.recoveryKeyText };
    });
    resetRegisterThrottle(opts?.ip, code);
    return result;
  } catch (e) {
    recordRegisterFailure(opts?.ip, code);
    throw e;
  }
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
  if (store.getOn<UserRow>(d, 'SELECT * FROM users WHERE id=?', [userId])) {
    appendLifecycle(disabled ? { type: 'disable', userId } : { type: 'enable', userId });
  }
  const now = new Date().toISOString();
  store.txOn(d, () => {
    // Bumping session_epoch in the same transaction ends every pre-disable
    // session for good: re-enabling the account does not revive old cookies.
    if (disabled) {
      store.runOn(d, 'UPDATE users SET disabled_at=?, session_epoch=session_epoch+1 WHERE id=?', [now, userId]);
      revokeDelegatedInTx(d, userId);
    } else {
      store.runOn(d, 'UPDATE users SET disabled_at=NULL WHERE id=?', [userId]);
    }
  });
}

export function disableUser(userId: number): void { setDisabled(userId, true); }
export function enableUser(userId: number): void { setDisabled(userId, false); }

export function deleteUser(userId: number): void {
  const d = db();
  const user = store.getOn<UserRow>(d, 'SELECT * FROM users WHERE id=?', [userId]);
  if (!user) throw new AppError('NOT_FOUND', 'User not found');
  appendLifecycle({ type: 'delete', userId });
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

// ---- Login throttling (per IP+username pair, plus an address-wide bucket) --
// The pair bucket is keyed by address AND username: one source cannot lock a
// victim out everywhere, and rotating usernames from one address still trips
// the address bucket. In-memory only.

interface Throttle { count: number; until: number }
const pairFails = new Map<string, Throttle>();
const ipFails = new Map<string, Throttle>();
const regFails = new Map<string, Throttle>();
const BASE_MS = (): number => Math.max(1, Number(process.env.AUTH_THROTTLE_BASE_MS || 1000));
const THROTTLE_MAP_MAX = 10_000;
const THROTTLE_AFTER = 3;

function pairKey(username: string, ip?: string): string {
  const user = username.toLowerCase();
  return ip ? `${ip.toLowerCase()}|${user}` : user;
}

function pruneThrottleMap(map: Map<string, Throttle>): void {
  const now = Date.now();
  for (const [key, t] of map) if (t.until <= now) map.delete(key);
  while (map.size > THROTTLE_MAP_MAX) {
    let oldestKey: string | undefined;
    let oldestUntil = Infinity;
    for (const [key, t] of map) if (t.until < oldestUntil) { oldestUntil = t.until; oldestKey = key; }
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

function bump(map: Map<string, Throttle>, key: string | undefined): void {
  if (!key) return;
  key = key.toLowerCase();
  pruneThrottleMap(map);
  const cur = map.get(key);
  const count = (cur?.count ?? 0) + 1;
  const delay = Math.min(60_000, BASE_MS() * 2 ** (count - 1));
  map.set(key, { count, until: Date.now() + delay });
  pruneThrottleMap(map);
}

function isBlocked(t?: Throttle): boolean {
  return !!t && t.count >= THROTTLE_AFTER && t.until > Date.now();
}

/**
 * Reserve one login attempt before any KDF work. Check-and-increment is
 * synchronous, so concurrent attempts cannot all pass the gate before the
 * first failure lands. The pair entry is bumped here; failures after this
 * point only bump the address-wide bucket.
 */
export function beginLogin(username: string, ip?: string): void {
  if (isBlocked(pairFails.get(pairKey(username, ip))) || (ip ? isBlocked(ipFails.get(ip.toLowerCase())) : false)) {
    throw new AppError('UNAUTHENTICATED', 'Too many attempts; try again later');
  }
  bump(pairFails, pairKey(username, ip));
}

function checkThrottle(username: string, ip?: string): void {
  if (isBlocked(pairFails.get(pairKey(username, ip))) || (ip ? isBlocked(ipFails.get(ip.toLowerCase())) : false)) {
    throw new AppError('UNAUTHENTICATED', 'Too many attempts; try again later');
  }
}

function recordFailure(_username: string, ip?: string): void { bump(ipFails, ip); }
function resetThrottle(username: string, ip?: string): void {
  // Only the pair entry resets on success; the address-wide bucket decays on
  // its own so spraying other accounts from one address stays throttled.
  pairFails.delete(pairKey(username, ip));
}
export function resetAllThrottles(): void { pairFails.clear(); ipFails.clear(); regFails.clear(); }
export function throttleDelayMs(username: string, ip?: string): number {
  return Math.max(
    0,
    (pairFails.get(pairKey(username, ip))?.until ?? 0) - Date.now(),
    (ip ? ipFails.get(ip.toLowerCase())?.until ?? 0 : 0) - Date.now(),
  );
}

function regKey(ip: string, code: string): string {
  return `reg|${ip.toLowerCase()}|${inviteHash(code).slice(0, 12)}`;
}
function checkRegisterThrottle(ip: string | undefined, code: string): void {
  if (ip && isBlocked(regFails.get(regKey(ip, code)))) {
    throw new AppError('UNAUTHENTICATED', 'Too many attempts; try again later');
  }
}
function recordRegisterFailure(ip: string | undefined, code: string): void {
  if (ip) bump(regFails, regKey(ip, code));
}
function resetRegisterThrottle(ip: string | undefined, code: string): void {
  if (ip) regFails.delete(regKey(ip, code));
}
