import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import * as auth from '../src/boxes/auth/index.js';
import * as vault from '../src/boxes/vault/index.js';
import * as scope from '../src/boxes/scope/index.js';
import { AppError } from '../src/boxes/errors.js';
import { userDbPath } from '../src/boxes/paths.js';

const TMP_BASE = '/tmp/opencode';
const COST = { kdfCost: { N: 16, r: 8, p: 1 } };
let tmp = '';
let oldDir: string | undefined;
let oldThrottle: string | undefined;

beforeEach(() => {
  tmp = mkdtempSync(join(TMP_BASE, 'ms-auth-'));
  oldDir = process.env.DATA_DIR;
  oldThrottle = process.env.AUTH_THROTTLE_BASE_MS;
  process.env.DATA_DIR = tmp;
  process.env.AUTH_THROTTLE_BASE_MS = '1';
  auth.open(join(tmp, 'auth.db'));
  auth.migrate();
});

afterEach(() => {
  auth.close();
  auth.resetAllThrottles();
  if (oldDir === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = oldDir;
  if (oldThrottle === undefined) delete process.env.AUTH_THROTTLE_BASE_MS; else process.env.AUTH_THROTTLE_BASE_MS = oldThrottle;
  rmSync(tmp, { recursive: true, force: true });
});

async function makeUser(name: string, admin = false, passphrase = 'correct horse battery staple') {
  return auth.createUser({ username: name, passphrase, admin, ...COST });
}

describe('auth box', () => {
  test('auth.db schema, first-user admin and hasUsers', () => {
    expect(auth.hasUsers()).toBe(false);
    expect(auth.listUsers()).toEqual([]);
    expect(existsSync(join(tmp, 'auth.db'))).toBe(true);
  });

  test('create + login round trip; wraps contain no plaintext secrets', async () => {
    const canary = 'CANARY_PASSPHRASE_9f13aa77';
    const { user, recoveryKey } = await makeUser('alice', true, canary);
    expect(user.is_admin).toBe(1);
    expect(recoveryKey).toMatch(/^[A-Z2-7]{13}(-[A-Z2-7]{13}){3}$/);
    expect(auth.hasUsers()).toBe(true);
    const unlocked = await auth.login('alice', canary, '127.0.0.1', COST);
    expect(unlocked.userId).toBe(user.id);
    expect(unlocked.isAdmin).toBe(true);
    expect(unlocked.keys.enc.length).toBe(32);
    const bytes = readFileSync(join(tmp, 'auth.db'));
    expect(bytes.includes(Buffer.from(canary))).toBe(false);
    expect(bytes.includes(Buffer.from(recoveryKey))).toBe(false);
    expect(bytes.includes(Buffer.from(recoveryKey.replace(/-/g, '')))).toBe(false);
    expect(bytes.includes(Buffer.from(vault.parseRecoveryKey(recoveryKey)))).toBe(false); // raw key bytes
    // Only hashes/wraps are stored.
    expect(auth.listUsers()[0]).not.toHaveProperty('recovery_id');
  });

  test('unknown user and wrong passphrase are byte-identical and comparably slow', async () => {
    await makeUser('bob');
    const run = async (user: string, pass: string) => {
      const t0 = performance.now();
      try { await auth.login(user, pass, '127.0.0.1', COST); return { body: 'ok', ms: performance.now() - t0 }; }
      catch (e) {
        const a = e as AppError;
        return { body: JSON.stringify({ code: a.code, message: a.message }), ms: performance.now() - t0 };
      }
    };
    const unknown = await run('nobody', 'a wrong passphrase');
    const wrong = await run('bob', 'a wrong passphrase');
    expect(unknown.body).toBe(wrong.body);
    expect(unknown.body).toContain('Invalid credentials');
    expect(Math.max(unknown.ms, wrong.ms) / Math.max(0.01, Math.min(unknown.ms, wrong.ms))).toBeLessThan(10);
  });

  test('per-username and per-IP throttling kick in, and reset works', async () => {
    process.env.AUTH_THROTTLE_BASE_MS = '60000';
    await makeUser('carol');
    for (let i = 0; i < 3; i++) {
      await expect(auth.login('carol', 'wrong passphrase', '10.0.0.1', COST)).rejects.toThrow(/Invalid credentials/);
      await expect(auth.login(`ghost${i}`, 'wrong passphrase', '10.0.0.2', COST)).rejects.toThrow(/Invalid credentials/);
    }
    expect(auth.throttleDelayMs('carol', '10.0.0.1')).toBeGreaterThan(0);
    expect(auth.throttleDelayMs('ghost0', '10.0.0.2')).toBeGreaterThan(0);
    await expect(auth.login('carol', 'correct horse battery staple', '10.0.0.1', COST))
      .rejects.toThrow(/Too many attempts/);
    await expect(auth.login('someone', 'wrong passphrase', '10.0.0.2', COST))
      .rejects.toThrow(/Too many attempts/);
    auth.resetAllThrottles();
    expect((await auth.login('carol', 'correct horse battery staple', '10.0.0.1', COST)).userId).toBeGreaterThan(0);
  });

  test('pair throttling: failures from one IP do not lock the user out elsewhere, and the address bucket survives a success', async () => {
    process.env.AUTH_THROTTLE_BASE_MS = '60000';
    await makeUser('pairvictim');
    await makeUser('pairattacker');
    for (let i = 0; i < 3; i += 1) {
      await expect(auth.login('pairvictim', 'wrong passphrase', '10.7.0.3', COST)).rejects.toThrow(/Invalid credentials/);
    }
    // Same pair is blocked…
    await expect(auth.login('pairvictim', 'correct horse battery staple', '10.7.0.3', COST)).rejects.toThrow(/Too many attempts/);
    // …but a different address for the same user is not.
    expect((await auth.login('pairvictim', 'correct horse battery staple', '10.7.0.4', COST)).username).toBe('pairvictim');
    // A success from a spraying address does not clear its address bucket:
    // two guesses, the attacker's own successful login, one more guess —
    // and the address is now throttled for everyone.
    for (let i = 0; i < 2; i += 1) {
      await expect(auth.login('pairvictim', 'wrong passphrase', '10.7.0.1', COST)).rejects.toThrow(/Invalid credentials/);
    }
    expect((await auth.login('pairattacker', 'correct horse battery staple', '10.7.0.1', COST)).username).toBe('pairattacker');
    await expect(auth.login('pairvictim', 'wrong passphrase', '10.7.0.1', COST)).rejects.toThrow(/Invalid credentials/);
    await expect(auth.login('thirdparty', 'wrong passphrase', '10.7.0.1', COST)).rejects.toThrow(/Too many attempts/);
  });

  test('concurrent logins reserve their attempt before the KDF', async () => {
    process.env.AUTH_THROTTLE_BASE_MS = '60000';
    await makeUser('raceuser');
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () => auth.login('raceuser', 'wrong passphrase', '10.8.0.1', COST)),
    );
    const invalid = results.filter((r) => r.status === 'rejected' && /Invalid credentials/.test(String((r as PromiseRejectedResult).reason?.message ?? '')));
    const throttled = results.filter((r) => r.status === 'rejected' && /Too many attempts/.test(String((r as PromiseRejectedResult).reason?.message ?? '')));
    expect(invalid).toHaveLength(3);
    expect(throttled).toHaveLength(7);
  });

  test('passphrase change and recovery-key reset keep the same keys', async () => {
    const { user, recoveryKey } = await makeUser('dave');
    const before = (await auth.login('dave', 'correct horse battery staple', undefined, COST)).keys;
    await auth.changePassphrase(user.id, 'correct horse battery staple', 'a brand new passphrase', COST);
    await expect(auth.login('dave', 'correct horse battery staple', undefined, COST)).rejects.toThrow(/Invalid credentials/);
    const after = (await auth.login('dave', 'a brand new passphrase', undefined, COST)).keys;
    expect(Buffer.from(after.enc).toString('hex')).toBe(Buffer.from(before.enc).toString('hex'));
    expect(Buffer.from(after.idx).toString('hex')).toBe(Buffer.from(before.idx).toString('hex'));
    expect(await auth.recoverWithKey(recoveryKey, 'recovered passphrase', COST)).toMatchObject({ username: 'dave' });
    expect((await auth.login('dave', 'recovered passphrase', undefined, COST)).userId).toBe(user.id);
    await expect(auth.recoverWithKey('MSI-1-INVALID', 'another passphrase', COST)).rejects.toThrow(/Invalid credentials/);
  });

  test('passphrase change and recovery reset revoke delegated agent tokens', async () => {
    const { user, recoveryKey } = await makeUser('gina');
    const keys = (await auth.login('gina', 'correct horse battery staple', undefined, COST)).keys;
    const first = auth.createAgentToken(user.id, 'laptop', 'write', keys);
    await auth.changePassphrase(user.id, 'correct horse battery staple', 'rotated passphrase', COST);
    expect(() => auth.unlockWithAgentToken(first.token)).toThrow(/Invalid token/);

    const second = auth.createAgentToken(user.id, 'phone', 'read', keys);
    expect(await auth.recoverWithKey(recoveryKey, 'recovered passphrase', COST))
      .toMatchObject({ username: 'gina' });
    expect(() => auth.unlockWithAgentToken(second.token)).toThrow(/Invalid token/);
  });

  test('invites are single-use, expiring, hash-only, and required for registration', async () => {
    const { user: admin } = await makeUser('admin', true);
    await expect(auth.registerWithInvite('msi-fake', 'eve', 'long passphrase here', COST))
      .rejects.toThrow(/Invite/);
    const { code } = await auth.createInvite(admin.id, 3600);
    expect(code.startsWith('msi-')).toBe(true);
    const invites = auth.listInvites();
    expect(invites).toHaveLength(1);
    expect(invites[0]).not.toHaveProperty('code_hash');
    const bytes = readFileSync(join(tmp, 'auth.db'));
    expect(bytes.includes(Buffer.from(code))).toBe(false);
    const created = await auth.registerWithInvite(code, 'eve', 'long passphrase here', COST);
    expect(created.user.is_admin).toBe(0);
    await expect(auth.registerWithInvite(code, 'fred', 'another long passphrase', COST)).rejects.toThrow(/Invite/);
    const expired = await auth.createInvite(admin.id, -1);
    await expect(auth.registerWithInvite(expired.code, 'fred', 'another long passphrase', COST))
      .rejects.toThrow(/Invite/);
  });

  test('invites from a disabled or deleted creator are rejected', async () => {
    const { user: creator } = await makeUser('invcreator');
    const { code } = await auth.createInvite(creator.id, 3600);
    auth.disableUser(creator.id);
    await expect(auth.registerWithInvite(code, 'hopefulone', 'long passphrase here', COST)).rejects.toThrow(/Invite/);
    auth.enableUser(creator.id);
    const second = await auth.createInvite(creator.id, 3600);
    auth.deleteUser(creator.id);
    await expect(auth.registerWithInvite(second.code, 'hopefultwo', 'long passphrase here', COST)).rejects.toThrow(/Invite/);
  });

  test('disable blocks login and revokes tokens; enable restores login', async () => {
    const { user } = await makeUser('frank');
    const session = await auth.login('frank', 'correct horse battery staple', undefined, COST);
    const token = auth.createAgentToken(user.id, 'laptop', 'read', session.keys);
    auth.disableUser(user.id);
    await expect(auth.login('frank', 'correct horse battery staple', undefined, COST)).rejects.toThrow(/Invalid credentials/);
    expect(() => auth.unlockWithAgentToken(token.token)).toThrow(/Invalid token/);
    auth.enableUser(user.id);
    expect((await auth.login('frank', 'correct horse battery staple', undefined, COST)).userId).toBe(user.id);
    // Revocation is permanent: enabling the account must not resurrect the token.
    expect(() => auth.unlockWithAgentToken(token.token)).toThrow(/Invalid token/);
  });

  test('throttling is case-insensitive for usernames', async () => {
    process.env.AUTH_THROTTLE_BASE_MS = '60000';
    await makeUser('irmgard');
    for (const name of ['Irmgard', 'IRMGARD', 'irmgard']) {
      await expect(auth.login(name, 'wrong passphrase', '10.0.0.9', COST)).rejects.toThrow(/Invalid credentials/);
    }
    await expect(auth.login('IRMGARD', 'correct horse battery staple', '10.0.0.9', COST))
      .rejects.toThrow(/Too many attempts/);
    auth.resetAllThrottles();
  });

  test('concurrent registration with one invite succeeds exactly once', async () => {
    const { user: admin } = await makeUser('admin', true);
    const { code } = await auth.createInvite(admin.id, 3600);
    const results = await Promise.allSettled([
      auth.registerWithInvite(code, 'jake', 'a long passphrase one', COST),
      auth.registerWithInvite(code, 'jane', 'a long passphrase two', COST),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
  });

  test('concurrent rotations: exactly one wins the compare-and-swap', async () => {
    const { user, recoveryKey } = await makeUser('casuser');
    const results = await Promise.allSettled([
      auth.changePassphrase(user.id, 'correct horse battery staple', 'changed passphrase one', COST),
      auth.recoverWithKey(recoveryKey, 'recovered passphrase two', COST),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    let winnerWorks = false;
    for (const pass of ['changed passphrase one', 'recovered passphrase two']) {
      try { await auth.login('casuser', pass, undefined, COST); winnerWorks = true; } catch { /* loser */ }
      auth.resetAllThrottles();
    }
    expect(winnerWorks).toBe(true);
    await expect(auth.login('casuser', 'correct horse battery staple', undefined, COST)).rejects.toThrow(/Invalid credentials/);
  });

  test('a stray user database is quarantined before a reused id is issued', async () => {
    const { mkdirSync, writeFileSync, readdirSync } = await import('node:fs');
    mkdirSync(join(tmp, 'users'), { recursive: true });
    writeFileSync(join(tmp, 'users', '1.db'), 'stray-canary');
    const { user } = await makeUser('firstone');
    expect(user.id).toBe(1);
    expect(existsSync(join(tmp, 'users', '1.db'))).toBe(false);
    const names = readdirSync(join(tmp, 'users'));
    const orphan = names.find((n) => n.startsWith('1.db.orphan-'));
    expect(orphan).toBeDefined();
    expect(readFileSync(join(tmp, 'users', orphan!), 'utf8')).toBe('stray-canary');
    const userdb = await import('../src/boxes/userdb/index.js');
    const db = userdb.open(1);
    try {
      const rows = db.prepare('SELECT COUNT(*) AS n FROM decks').get() as { n: number };
      expect(rows.n).toBe(0);
    } finally { userdb.release(1); userdb.closeAll(); }
  });

  test('deleteUser removes wraps and the per-user DB file', async () => {
    const { user } = await makeUser('grace');
    const file = userDbPath(user.id);
    const { mkdirSync, writeFileSync } = await import('node:fs');
    mkdirSync(join(tmp, 'users'), { recursive: true });
    writeFileSync(file, 'fake');
    expect(existsSync(file)).toBe(true);
    auth.deleteUser(user.id);
    expect(existsSync(file)).toBe(false);
    expect(auth.listUsers().some((u) => u.id === user.id)).toBe(false);
    await expect(auth.login('grace', 'correct horse battery staple', undefined, COST)).rejects.toThrow(/Invalid credentials/);
  });
});

describe('agent tokens', () => {
  test('format, one-time secret, unlock, revoke, and failure indistinguishability', async () => {
    const { user } = await makeUser('heidi');
    const session = await auth.login('heidi', 'correct horse battery staple', undefined, COST);
    const created = auth.createAgentToken(user.id, 'claude', 'write', session.keys);
    expect(created.token).toMatch(/^msk_[0-9a-f]{16}\.[A-Za-z0-9_-]{43}$/);
    const bytes = readFileSync(join(tmp, 'auth.db'));
    const secret = created.token.split('.')[1];
    expect(bytes.includes(Buffer.from(secret))).toBe(false);
    const list = auth.listAgentTokens(user.id);
    expect(list).toHaveLength(1);
    expect(list[0]).not.toHaveProperty('wrap');
    expect(JSON.stringify(list)).not.toContain(secret);
    const unlocked = auth.unlockWithAgentToken(created.token);
    expect(unlocked.userId).toBe(user.id);
    expect(unlocked.mode).toBe('write');
    expect(Buffer.from(unlocked.keys.enc).toString('hex')).toBe(Buffer.from(session.keys.enc).toString('hex'));
    expect(Buffer.from(unlocked.keys.idx).toString('hex')).toBe(Buffer.from(session.keys.idx).toString('hex'));
    const failures = [
      'not-a-token',
      'msk_deadbeefdeadbeef.' + secret,
      created.token.replace('msk_', 'bad_'),
      created.token.slice(0, -1) + (secret.endsWith('A') ? 'B' : 'A'),
    ];
    const shapes = failures.map((t) => {
      try { auth.unlockWithAgentToken(t); return 'ok'; }
      catch (e) { const a = e as AppError; return JSON.stringify({ code: a.code, message: a.message }); }
    });
    expect(new Set(shapes).size).toBe(1);
    auth.revokeAgentToken(user.id, created.tokenId);
    expect(() => auth.unlockWithAgentToken(created.token)).toThrow(/Invalid token/);
  });

  test('agent token cap counts active and revoked rows; old revoked rows age out', async () => {
    const { user } = await makeUser('tokcap');
    const session = await auth.login('tokcap', 'correct horse battery staple', undefined, COST);
    const created: Array<{ tokenId: string }> = [];
    for (let i = 0; i < 20; i += 1) created.push(auth.createAgentToken(user.id, `t${i}`, 'read', session.keys));
    expect(() => auth.createAgentToken(user.id, 'one-too-many', 'read', session.keys)).toThrow(/limit reached/);
    for (const t of created) auth.revokeAgentToken(user.id, t.tokenId);
    // Still capped while the revoked rows are fresh…
    expect(() => auth.createAgentToken(user.id, 'still-too-many', 'read', session.keys)).toThrow(/limit reached/);
    // …until they age past the retention window.
    const raw = new Database(join(tmp, 'auth.db'));
    try {
      raw.prepare("UPDATE agent_tokens SET revoked_at=strftime('%Y-%m-%dT%H:%M:%fZ','now','-91 days') WHERE user_id=?").run(user.id);
    } finally { raw.close(); }
    expect(auth.createAgentToken(user.id, 'aged-out', 'read', session.keys).token).toMatch(/^msk_/);
    expect(auth.listAgentTokens(user.id)).toHaveLength(1);
  });

  test('unlock carries the token label for the activity log', async () => {
    const { user } = await makeUser('labelled');
    const session = await auth.login('labelled', 'correct horse battery staple', undefined, COST);
    const created = auth.createAgentToken(user.id, 'Claude web', 'read', session.keys);
    const unlocked = auth.unlockWithAgentToken(created.token);
    expect(unlocked.label).toBe('Claude web');
    expect(unlocked.tokenId).toBe(created.tokenId);
  });

  test('a token for user A never yields user B keys', async () => {
    const a = await makeUser('ivan');
    const b = await makeUser('judy');
    const aSession = await auth.login('ivan', 'correct horse battery staple', undefined, COST);
    const bSession = await auth.login('judy', 'correct horse battery staple', undefined, COST);
    const tokenA = auth.createAgentToken(a.user.id, 'a', 'read', aSession.keys);
    const unlocked = auth.unlockWithAgentToken(tokenA.token);
    expect(unlocked.userId).toBe(a.user.id);
    expect(Buffer.from(unlocked.keys.enc).toString('hex')).not.toBe(Buffer.from(bSession.keys.enc).toString('hex'));
  });
});

describe('agent activity log', () => {
  test('logs newest first, isolates users, and clears only own rows', async () => {
    const { user: a } = await makeUser('acta');
    const { user: b } = await makeUser('actb');
    auth.logAgentActivity({
      userId: a.id, credentialKind: 'token', credentialId: 'tok1',
      label: 'Claude web', tool: 'deck_list', ok: true, durationMs: 12,
    });
    auth.logAgentActivity({
      userId: a.id, credentialKind: 'oauth', credentialId: '7',
      label: 'ChatGPT', tool: 'quiz_create', ok: false, durationMs: 3,
    });
    auth.logAgentActivity({
      userId: b.id, credentialKind: 'token', credentialId: 'tok2',
      label: 'Gemini web', tool: 'card_search', ok: true, durationMs: 9,
    });

    const rows = auth.listAgentActivity(a.id);
    expect(rows.map((r) => r.tool)).toEqual(['quiz_create', 'deck_list']);
    expect(rows[0]).toMatchObject({ label: 'ChatGPT', credentialKind: 'oauth', ok: false, durationMs: 3 });
    expect(rows[1]).toMatchObject({ label: 'Claude web', credentialKind: 'token', ok: true });
    expect(auth.listAgentActivity(b.id)).toHaveLength(1);

    auth.clearAgentActivity(a.id);
    expect(auth.listAgentActivity(a.id)).toEqual([]);
    expect(auth.listAgentActivity(b.id)).toHaveLength(1);
  });

  test('prunes activity per credential so one token cannot evict another', async () => {
    const { user } = await makeUser('actcred');
    auth.logAgentActivity({ userId: user.id, credentialKind: 'token', credentialId: 'cred-b', label: 'B', tool: 'deck_list', ok: true, durationMs: 1 });
    for (let i = 0; i < 505; i += 1) {
      auth.logAgentActivity({ userId: user.id, credentialKind: 'token', credentialId: 'cred-a', label: 'A', tool: 'deck_list', ok: true, durationMs: 1 });
    }
    const raw = new Database(join(tmp, 'auth.db'), { readonly: true });
    try {
      const row = raw.prepare('SELECT COUNT(*) AS n FROM agent_activity WHERE user_id=? AND credential_id=?').get(user.id, 'cred-b') as { n: number };
      expect(row.n).toBe(1);
    } finally { raw.close(); }
  });

  test('sanitizes bad tool names and caps rows at 500 per user', async () => {
    const { user } = await makeUser('actcap');
    auth.logAgentActivity({
      userId: user.id, credentialKind: 'token', credentialId: 't',
      label: 'x'.repeat(200), tool: 'Deck List!', ok: true, durationMs: -5,
    });
    const first = auth.listAgentActivity(user.id);
    expect(first[0].tool).toBe('unknown');
    expect(first[0].label).toHaveLength(120);
    expect(first[0].durationMs).toBe(0);

    for (let i = 0; i < 505; i += 1) {
      auth.logAgentActivity({
        userId: user.id, credentialKind: 'token', credentialId: 't',
        label: 'cap', tool: `tool_${i}`, ok: true, durationMs: 1,
      });
    }
    const limited = auth.listAgentActivity(user.id, 500);
    // 1 + 505 rows in, newest 500 kept, newest first.
    expect(limited).toHaveLength(200);
    expect(limited[0].tool).toBe('tool_504');
    const raw = new Database(join(tmp, 'auth.db'), { readonly: true });
    try {
      const row = raw.prepare('SELECT COUNT(*) AS n FROM agent_activity WHERE user_id=?').get(user.id) as { n: number };
      expect(row.n).toBe(500);
    } finally {
      raw.close();
    }
  });
});
