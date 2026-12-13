// All filesystem locations derive from DATA_DIR. No env file is loaded; these
// are real environment variables. The default resolves from the source file so
// it is independent of cwd.
import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

export function dataDir(): string {
  return process.env.DATA_DIR ? resolve(process.env.DATA_DIR) : join(REPO_ROOT, 'data');
}

export function authDbPath(): string {
  return join(dataDir(), 'auth.db');
}

export function userDbPath(userId: number | string): string {
  return join(dataDir(), 'users', `${userId}.db`);
}

/** Deliberately plaintext: holds quizzes their owners chose to share. */
export function sharedDbPath(): string {
  return join(dataDir(), 'shared.db');
}

/**
 * Append-only lifecycle journal. Lives OUTSIDE the backup set on purpose:
 * a restore replaces the databases but never this file, so account
 * deletions, disables and revocations made after a backup stay in force.
 * Records ids and event types only — no content, no secrets.
 */
export function lifecycleJournalPath(): string {
  return join(dataDir(), 'state', 'lifecycle.jsonl');
}

export function backupRoot(): string {
  return join(dataDir(), 'backups');
}

export function ensureDataDir(): void {
  mkdirSync(join(dataDir(), 'users'), { recursive: true });
}
