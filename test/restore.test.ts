import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import {
  appendFileSync, cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import * as auth from '../src/boxes/auth/index.js';
import * as shared from '../src/boxes/shared/index.js';
import * as userdb from '../src/boxes/userdb/index.js';
import { runBackup } from '../scripts/backup.js';
import { runRestore } from '../scripts/restore.js';

const COST = { kdfCost: { N: 16, r: 8, p: 1 } };
const PASS = 'correct horse battery staple';
let tmp = '';
let oldDir: string | undefined;

function closeAll(): void {
  userdb.closeAll();
  shared.close();
  auth.close();
}

// bun:sqlite connections linger until GC when prepared statements are
// outstanding; a child-process restore needs those OS file locks released.
async function settleHandles(): Promise<void> {
  closeAll();
  try { Bun.gc(true); } catch { /* not Bun */ }
  await new Promise((r) => setTimeout(r, 50));
  try { Bun.gc(true); } catch { /* not Bun */ }
}
function reopen(): void {
  auth.open(join(tmp, 'auth.db'));
  auth.migrate();
}

beforeEach(async () => {
  tmp = mkdtempSync('/tmp/opencode/ms-restore-');
  oldDir = process.env.DATA_DIR;
  process.env.DATA_DIR = tmp;
  auth.open(join(tmp, 'auth.db'));
  auth.migrate();
  shared.open(join(tmp, 'shared.db'));
  shared.migrate();
});

afterEach(() => {
  closeAll();
  auth.resetAllThrottles();
  if (oldDir === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = oldDir;
  rmSync(tmp, { recursive: true, force: true });
});

describe('scripted restore', () => {
  test('restoring a snapshot replays later lifecycle events and drops later files', async () => {
    const { user } = await auth.createUser({ username: 'restoreadmin', passphrase: PASS, admin: true, ...COST });
    const unlocked = await auth.login('restoreadmin', PASS, undefined, COST);
    const token = auth.createAgentToken(user.id, 'rw', 'write', unlocked.keys);
    const db = userdb.open(user.id); // creates users/<id>.db in the snapshot
    userdb.release(user.id);
    void db;

    const { target } = runBackup({ root: tmp, stamp: 'snap1' });

    // Everything below happens after the snapshot.
    auth.disableUser(user.id); // journals disable + revokes the token
    const later = await auth.createUser({ username: 'lateruser', passphrase: PASS, admin: false, ...COST });
    const laterDb = userdb.open(later.user.id);
    userdb.release(later.user.id);
    void laterDb;
    writeFileSync(join(tmp, 'users', '999.db'), 'stray');
    appendFileSync(join(tmp, 'users', `${later.user.id}.db-wal`), 'stale-wal');

    await settleHandles();
    // Restore is an offline, fresh-process operation (the server is stopped):
    // exercise the real CLI exactly as an operator would.
    const out = execFileSync('bun', ['scripts/restore.ts', '--from', target], {
      cwd: process.cwd(),
      env: { ...process.env, DATA_DIR: tmp, PORT: '31999' },
      encoding: 'utf8',
    });
    expect(out).toContain('restored: auth.db');
    expect(out).toContain('removed: users/999.db');
    expect(out).toMatch(/replayed [1-9]\d* event/);

    reopen();
    // The post-snapshot disable and token revocation are back in force…
    expect(auth.getUserById(user.id)?.disabled_at).not.toBeNull();
    expect(() => auth.unlockWithAgentToken(token.token)).toThrow(/Invalid token/);
    // …the post-snapshot account and stray files are gone.
    expect(auth.listUsers().some((u) => u.username === 'lateruser')).toBe(false);
    expect(existsSync(join(tmp, 'users', '999.db'))).toBe(false);
    expect(existsSync(join(tmp, 'users', `${later.user.id}.db`))).toBe(false);
    expect(existsSync(join(tmp, 'users', `${later.user.id}.db-wal`))).toBe(false);
  });

  test('a tampered backup file aborts the restore', async () => {
    const { user } = await auth.createUser({ username: 'tamperadmin', passphrase: PASS, admin: true, ...COST });
    void user;
    const { target } = runBackup({ root: tmp, stamp: 'snap-tamper' });
    const copy = join(tmp, 'tampered-copy');
    cpSync(target, copy, { recursive: true });
    appendFileSync(join(copy, 'auth.db'), 'x');

    closeAll();
    await expect(runRestore({ from: copy, root: tmp, assumeStopped: true })).rejects.toThrow(/integrity/);
    reopen();
    expect(auth.getUserById(1)?.username).toBe('tamperadmin');
  });

  test('a mixed manifest aborts without --force and restores with it', async () => {
    const { user } = await auth.createUser({ username: 'mixedadmin', passphrase: PASS, admin: true, ...COST });
    void user;
    const { target } = runBackup({ root: tmp, stamp: 'snap-mixedsrc' });
    const copy = join(tmp, 'mixed-copy');
    cpSync(target, copy, { recursive: true });
    const manifestPath = join(copy, 'manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { mixed: boolean };
    manifest.mixed = true;
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

    await settleHandles();
    await expect(runRestore({ from: copy, root: tmp, assumeStopped: true })).rejects.toThrow(/mixed/);
    await settleHandles();
    const out = execFileSync('bun', ['scripts/restore.ts', '--from', copy, '--force'], {
      cwd: process.cwd(),
      env: { ...process.env, DATA_DIR: tmp, PORT: '31999' },
      encoding: 'utf8',
    });
    expect(out).toContain('restored: auth.db');
  });
});
