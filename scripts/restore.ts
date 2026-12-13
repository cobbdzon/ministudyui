// Scripted restore: verify a backup manifest, remove live databases the
// snapshot does not know (including stray WAL files), copy the snapshot
// into place, then replay the lifecycle journal (which lives outside the
// backup) past the snapshot point. Offline only: refuse to run while a
// server answers on the configured port.
import { createHash } from 'node:crypto';
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, unlinkSync,
} from 'node:fs';
import { connect } from 'node:net';
import { dirname, join } from 'node:path';
import { dataDir } from '../src/boxes/paths.js';
import type { BackupManifest } from './backup.js';

const SUPPORTED_AUTH_SCHEMA = 4;
const SUPPORTED_SHARED_SCHEMA = 1;

export interface RestoreResult {
  deleted: string[];
  copied: string[];
  replayed: number;
  manifest: BackupManifest;
}
export interface RunRestoreOptions {
  from: string;
  root?: string;
  force?: boolean;
  assumeStopped?: boolean;
}

function sha256Of(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function serverAnswers(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port });
    const done = (v: boolean) => { socket.destroy(); resolve(v); };
    socket.setTimeout(300);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

export async function runRestore(opts: RunRestoreOptions): Promise<RestoreResult> {
  const root = opts.root ?? dataDir();
  const from = opts.from;
  if (!opts.assumeStopped) {
    const port = Math.max(1, Number(process.env.PORT || 3000));
    if (await serverAnswers(port)) {
      throw new Error('refusing to restore while a server answers on this port; stop it first');
    }
  }

  const manifestPath = join(from, 'manifest.json');
  if (!existsSync(manifestPath)) throw new Error(`no backup manifest at ${manifestPath}`);
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as BackupManifest;
  if (!Array.isArray(manifest.files)) throw new Error('backup manifest is malformed');
  if (manifest.mixed && !opts.force) {
    throw new Error('backup manifest is marked mixed (journal moved during snapshot); re-run with --force to use it anyway');
  }
  if (manifest.schema && typeof manifest.schema.auth === 'number' && manifest.schema.auth > SUPPORTED_AUTH_SCHEMA) {
    throw new Error(`backup auth schema v${manifest.schema.auth} is newer than this build supports (v${SUPPORTED_AUTH_SCHEMA})`);
  }
  if (manifest.schema && typeof manifest.schema.shared === 'number' && manifest.schema.shared > SUPPORTED_SHARED_SCHEMA) {
    throw new Error(`backup shared schema v${manifest.schema.shared} is newer than this build supports (v${SUPPORTED_SHARED_SCHEMA})`);
  }
  for (const file of manifest.files) {
    const p = join(from, file.path);
    if (!existsSync(p)) throw new Error(`backup is missing ${file.path}`);
    if (sha256Of(p) !== file.sha256) throw new Error(`backup integrity check failed for ${file.path}`);
  }

  // Remove every live database (and WAL sidecar) the snapshot does not know.
  const wanted = new Set(manifest.files.map((f) => f.path));
  const deleted: string[] = [];
  const candidates: string[] = [];
  for (const rel of ['auth.db', 'shared.db']) {
    candidates.push(rel, `${rel}-wal`, `${rel}-shm`);
  }
  const usersDir = join(root, 'users');
  if (existsSync(usersDir)) {
    for (const name of readdirSync(usersDir)) {
      if (/^\d+\.db(-wal|-shm)?$/.test(name)) candidates.push(`users/${name}`);
    }
  }
  for (const rel of candidates) {
    if (wanted.has(rel)) continue;
    const p = join(root, rel);
    if (existsSync(p)) {
      unlinkSync(p);
      deleted.push(rel);
    }
  }
  // Stale sidecars of snapshot databases go too.
  for (const rel of [...wanted]) {
    for (const suffix of ['-wal', '-shm']) {
      const p = join(root, rel + suffix);
      if (existsSync(p)) {
        unlinkSync(p);
        deleted.push(rel + suffix);
      }
    }
  }

  const copied: string[] = [];
  for (const file of manifest.files) {
    const dest = join(root, file.path);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(join(from, file.path), dest);
    chmodSync(dest, 0o600);
    copied.push(file.path);
  }

  // Replay the lifecycle journal (kept outside the backup) on top.
  process.env.DATA_DIR = root;
  const auth = await import('../src/boxes/auth/index.js');
  const shared = await import('../src/boxes/shared/index.js');
  // In-process callers may still hold leaked bun:sqlite connections (from
  // prepared statements) that keep the copied file locked until GC; retry
  // the open/migrate pair a few times, forcing GC between attempts.
  async function openWithRetry(open: () => void, close: () => void): Promise<void> {
    let lastErr: unknown;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      try { open(); return; } catch (e) {
        lastErr = e;
        try { close(); } catch { /* not open */ }
        if (!/locked|busy/i.test(e instanceof Error ? e.message : String(e))) throw e;
        try { Bun.gc(true); } catch { /* not a Bun runtime */ }
        await new Promise((r) => setTimeout(r, 50));
      }
    }
    throw lastErr;
  }
  let replayed = 0;
  try {
    if (existsSync(join(root, 'auth.db'))) {
      await openWithRetry(() => { auth.open(join(root, 'auth.db')); auth.migrate(); }, () => auth.close());
    }
    if (existsSync(join(root, 'shared.db'))) {
      await openWithRetry(() => { shared.open(join(root, 'shared.db')); shared.migrate(); }, () => shared.close());
    }
    replayed = auth.replayLifecycle({ sharedPath: join(root, 'shared.db') });
  } finally {
    try { shared.close(); } catch { /* not open */ }
    try { auth.close(); } catch { /* not open */ }
  }

  return { deleted, copied, replayed, manifest };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const fromIndex = args.indexOf('--from');
  const from = fromIndex >= 0 ? args[fromIndex + 1] : undefined;
  if (!from) {
    console.error('usage: bun run restore --from <backupDir> [--force]');
    process.exit(1);
  }
  try {
    const result = await runRestore({ from, force: args.includes('--force') });
    for (const rel of result.deleted) console.log(`removed: ${rel}`);
    for (const rel of result.copied) console.log(`restored: ${rel}`);
    console.log(`lifecycle journal: replayed ${result.replayed} event(s)`);
    console.log('next step: bun run user list');
  } catch (e) {
    console.error(`restore failed: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}
