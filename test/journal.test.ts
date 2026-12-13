import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import * as auth from '../src/boxes/auth/index.js';
import { lifecycleJournalPath } from '../src/boxes/paths.js';

const COST = { kdfCost: { N: 16, r: 8, p: 1 } };
const PASS = 'correct horse battery staple';
let tmp = '';
let oldDir: string | undefined;

beforeEach(() => {
  tmp = mkdtempSync('/tmp/opencode/ms-journal-');
  oldDir = process.env.DATA_DIR;
  process.env.DATA_DIR = tmp;
  auth.open(join(tmp, 'auth.db'));
  auth.migrate();
});

afterEach(() => {
  auth.close();
  auth.resetAllThrottles();
  if (oldDir === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = oldDir;
  rmSync(tmp, { recursive: true, force: true });
});

async function makeUser(name: string) {
  const created = await auth.createUser({ username: name, passphrase: PASS, admin: false, ...COST });
  const unlocked = await auth.login(name, PASS, undefined, COST);
  return { user: created.user, unlocked };
}

describe('lifecycle journal', () => {
  test('appends one monotonic line per lifecycle action, with no secrets', async () => {
    const { user, unlocked } = await makeUser('journuser');
    const token = auth.createAgentToken(user.id, 'laptop', 'write', unlocked.keys);
    auth.disableUser(user.id);
    auth.enableUser(user.id);
    const token2 = auth.createAgentToken(user.id, 'phone', 'write', unlocked.keys);
    auth.revokeAgentToken(user.id, token2.tokenId);

    const path = lifecycleJournalPath();
    expect(existsSync(path)).toBe(true);
    const text = readFileSync(path, 'utf8');
    expect(text).not.toContain(PASS);
    expect(text).not.toContain(token.token);
    const lines = text.trim().split('\n').map((l) => JSON.parse(l) as { seq: number; type: string });
    const types = lines.map((l) => l.type);
    expect(types).toContain('disable');
    expect(types).toContain('enable');
    expect(types).toContain('revoke-token');
    const seqs = lines.map((l) => l.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(new Set(seqs).size).toBe(seqs.length);
  });

  test('replay re-applies disable and revocation to a restored older auth.db, once', async () => {
    const { user, unlocked } = await makeUser('replayuser');
    const token = auth.createAgentToken(user.id, 'laptop', 'write', unlocked.keys);
    auth.disableUser(user.id);

    // Simulate an older snapshot: the disable and revocation never happened.
    const raw = new Database(join(tmp, 'auth.db'));
    try {
      raw.prepare('UPDATE users SET disabled_at=NULL, session_epoch=0 WHERE id=?').run(user.id);
      raw.prepare('UPDATE agent_tokens SET revoked_at=NULL WHERE user_id=?').run(user.id);
      raw.prepare("DELETE FROM meta WHERE key='journal_seq'").run();
    } finally { raw.close(); }

    const applied = auth.replayLifecycle();
    expect(applied).toBeGreaterThan(0);
    expect(auth.getUserById(user.id)?.disabled_at).not.toBeNull();
    expect(() => auth.unlockWithAgentToken(token.token)).toThrow(/Invalid token/);
    // Second replay is a no-op.
    expect(auth.replayLifecycle()).toBe(0);
    void unlocked;
  });

  test('replay of a delete removes a user row present in an older snapshot', async () => {
    const { user } = await makeUser('deleteuser');
    auth.disableUser(user.id);
    const beforeDelete = auth.journalSeq();
    auth.deleteUser(user.id);
    expect(auth.getUserById(user.id)).toBeNull();

    // The older snapshot still has the row (without any wraps).
    const raw = new Database(join(tmp, 'auth.db'));
    try {
      raw.prepare("INSERT INTO users(id, username, is_admin, recovery_id) VALUES (?, 'ghostuser', 0, 'ghost-recovery')")
        .run(user.id);
      raw.prepare("INSERT INTO meta(key, value) VALUES ('journal_seq', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(String(beforeDelete));
    } finally { raw.close(); }

    expect(auth.replayLifecycle()).toBeGreaterThan(0);
    expect(auth.getUserById(user.id)).toBeNull();
  });
});
