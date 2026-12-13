// Cron-friendly backup: consistent VACUUM INTO copies of auth.db,
// shared.db and every per-user DB, with a manifest (hashes, schema
// versions, journal range) and locked-down file modes. The lifecycle
// journal under state/ is deliberately NOT copied: it survives a restore
// and is replayed on top of the snapshot. Prints only paths, never content.
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { dataDir, REPO_ROOT } from '../src/boxes/paths.js';

export interface BackupFileEntry { path: string; bytes: number; sha256: string }
export interface BackupManifest {
  stamp: string;
  schema: { auth: number | null; shared: number | null };
  git: string | null;
  files: BackupFileEntry[];
  journalSeqStart: number;
  journalSeqEnd: number;
  mixed: boolean;
}
export interface BackupResult { target: string; manifest: BackupManifest }
export interface RunBackupOptions {
  root?: string;
  stamp?: string;
  onCopy?: (info: { source: string; dest: string; path: string }) => void;
}

export function readJournalSeqAt(root: string): number {
  const path = join(root, 'state', 'lifecycle.jsonl');
  if (!existsSync(path)) return 0;
  let max = 0;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as { seq?: unknown };
      if (typeof parsed.seq === 'number' && parsed.seq > max) max = parsed.seq;
    } catch { /* tolerate a torn final line */ }
  }
  return max;
}

function copyInto(source: string, dest: string): void {
  const escaped = dest.replace(/'/g, "''");
  const db = new Database(source, { readonly: true });
  try { db.exec(`VACUUM INTO '${escaped}'`); }
  finally { db.close(); }
}

function userVersionOf(path: string): number | null {
  if (!existsSync(path)) return null;
  const db = new Database(path, { readonly: true });
  try {
    return (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  } finally { db.close(); }
}

function gitHead(): string | null {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim() || null;
  } catch { return null; }
}

export function runBackup(opts: RunBackupOptions = {}): BackupResult {
  const root = opts.root ?? dataDir();
  const backups = join(root, 'backups');
  const stamp = opts.stamp ?? new Date().toISOString().replace(/[:.]/g, '-');
  const target = join(backups, stamp);

  mkdirSync(backups, { recursive: true, mode: 0o700 });
  chmodSync(backups, 0o700);

  const sources: Array<{ source: string; rel: string }> = [];
  const authFile = join(root, 'auth.db');
  if (existsSync(authFile)) sources.push({ source: authFile, rel: 'auth.db' });
  const sharedFile = join(root, 'shared.db');
  if (existsSync(sharedFile)) sources.push({ source: sharedFile, rel: 'shared.db' });
  const usersDir = join(root, 'users');
  if (existsSync(usersDir)) {
    for (const name of readdirSync(usersDir).sort()) {
      if (/^\d+\.db$/.test(name)) sources.push({ source: join(usersDir, name), rel: `users/${name}` });
    }
  }

  const snapshot = (): BackupFileEntry[] => {
    rmSync(target, { recursive: true, force: true });
    mkdirSync(join(target, 'users'), { recursive: true, mode: 0o700 });
    chmodSync(target, 0o700);
    chmodSync(join(target, 'users'), 0o700);
    const files: BackupFileEntry[] = [];
    for (const { source, rel } of sources) {
      const dest = join(target, rel);
      mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
      copyInto(source, dest);
      chmodSync(dest, 0o600);
      const bytes = readFileSync(dest);
      files.push({ path: rel, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
      opts.onCopy?.({ source, dest, path: rel });
    }
    return files;
  };

  let journalSeqStart = readJournalSeqAt(root);
  let files = snapshot();
  let journalSeqEnd = readJournalSeqAt(root);
  let mixed = false;
  if (journalSeqEnd !== journalSeqStart) {
    // Lifecycle moved under us: retry the whole snapshot once.
    journalSeqStart = journalSeqEnd;
    files = snapshot();
    journalSeqEnd = readJournalSeqAt(root);
    mixed = journalSeqEnd !== journalSeqStart;
  }

  const manifest: BackupManifest = {
    stamp,
    schema: {
      auth: userVersionOf(join(target, 'auth.db')),
      shared: userVersionOf(join(target, 'shared.db')),
    },
    git: gitHead(),
    files,
    journalSeqStart,
    journalSeqEnd,
    mixed,
  };
  const manifestPath = join(target, 'manifest.json');
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  chmodSync(manifestPath, 0o600);

  const keep = Math.max(1, Number(process.env.BACKUP_KEEP || 14));
  const dirs = readdirSync(backups)
    .filter((n) => statSync(join(backups, n)).isDirectory())
    .sort()
    .reverse();
  for (const old of dirs.slice(keep)) rmSync(join(backups, old), { recursive: true, force: true });

  return { target, manifest };
}

if (import.meta.main) {
  const { target, manifest } = runBackup();
  console.log(`backup: ${manifest.files.length} database(s) -> ${target}${manifest.mixed ? ' (MIXED - journal moved during snapshot)' : ''}`);
}
