import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as auth from '../src/boxes/auth/index.js';
import * as shared from '../src/boxes/shared/index.js';
import * as userdb from '../src/boxes/userdb/index.js';
import { runBackup } from '../scripts/backup.js';

const COST = { kdfCost: { N: 16, r: 8, p: 1 } };
let tmp = '';
let oldDir: string | undefined;

beforeEach(async () => {
  tmp = mkdtempSync('/tmp/opencode/ms-backup-');
  oldDir = process.env.DATA_DIR;
  process.env.DATA_DIR = tmp;
  auth.open(join(tmp, 'auth.db'));
  auth.migrate();
  shared.open(join(tmp, 'shared.db'));
  shared.migrate();
  const { user } = await auth.createUser({ username: 'backuser', passphrase: 'correct horse battery staple', admin: true, ...COST });
  const db = userdb.open(user.id);
  userdb.release(user.id);
  void db;
  mkdirSync(join(tmp, 'state'), { recursive: true });
  writeFileSync(join(tmp, 'state', 'lifecycle.jsonl'),
    `${JSON.stringify({ seq: 5, at: new Date().toISOString(), type: 'disable', userId: user.id })}\n`);
});

afterEach(() => {
  userdb.closeAll();
  shared.close();
  auth.close();
  if (oldDir === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = oldDir;
  rmSync(tmp, { recursive: true, force: true });
});

describe('backup manifest', () => {
  test('manifest hashes match the copies and modes are locked down', () => {
    const { target, manifest } = runBackup({ root: tmp, stamp: 'snap1' });
    expect(manifest.mixed).toBe(false);
    expect(manifest.journalSeqStart).toBe(5);
    expect(manifest.journalSeqEnd).toBe(5);
    expect(manifest.schema.auth).toBe(4);
    expect(manifest.schema.shared).toBe(1);
    expect(manifest.files.map((f) => f.path)).toEqual(['auth.db', 'shared.db', 'users/1.db']);
    for (const file of manifest.files) {
      const bytes = readFileSync(join(target, file.path));
      expect(bytes.length).toBe(file.bytes);
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(file.sha256);
      expect(statSync(join(target, file.path)).mode & 0o777).toBe(0o600);
    }
    expect(statSync(join(tmp, 'backups')).mode & 0o777).toBe(0o700);
    expect(statSync(target).mode & 0o777).toBe(0o700);
    expect(existsSync(join(target, 'state'))).toBe(false);
  });

  test('a journal that keeps moving during the copy produces a mixed manifest', () => {
    let seq = 5;
    const { manifest } = runBackup({
      root: tmp,
      stamp: 'snap-mixed',
      onCopy: () => {
        seq += 1;
        appendFileSync(join(tmp, 'state', 'lifecycle.jsonl'),
          `${JSON.stringify({ seq, at: new Date().toISOString(), type: 'disable', userId: 1 })}\n`);
      },
    });
    expect(manifest.mixed).toBe(true);
    expect(manifest.journalSeqEnd).toBeGreaterThan(manifest.journalSeqStart);
  });
});
