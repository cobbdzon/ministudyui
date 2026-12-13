// One owner for the auth.db handle. Peer modules borrow it via db(); only
// index.ts re-exports the lifecycle.
import { Database } from 'bun:sqlite';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppError } from '../errors.js';
import { authDbPath } from '../paths.js';

const __dir = dirname(fileURLToPath(import.meta.url));
let authDb: Database | null = null;

export function open(path: string = authDbPath()): Database {
  const db = new Database(path);
  db.exec('PRAGMA journal_mode=WAL');
  db.exec('PRAGMA foreign_keys=ON');
  db.exec('PRAGMA busy_timeout=5000');
  db.exec('PRAGMA synchronous=NORMAL');
  authDb = db;
  return db;
}

export function db(): Database {
  if (!authDb) throw new AppError('INTERNAL', 'Auth store is not open');
  return authDb;
}

export function migrate(): void {
  const d = db();
  let version = (d.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  if (version < 1) {
    // schema.sql is the current (v4) base.
    d.exec(readFileSync(join(__dir, 'schema.sql'), 'utf8'));
    d.exec('PRAGMA user_version = 4');
    version = 4;
  }
  if (version < 2) {
    d.exec(readFileSync(join(__dir, 'migrate-v2.sql'), 'utf8'));
    d.exec('PRAGMA user_version = 2');
    version = 2;
  }
  if (version < 3) {
    d.exec(readFileSync(join(__dir, 'migrate-v3.sql'), 'utf8'));
    d.exec('PRAGMA user_version = 3');
    version = 3;
  }
  if (version < 4) {
    d.exec(readFileSync(join(__dir, 'migrate-v4.sql'), 'utf8'));
    // An upgraded install that already has users was initialized by its first
    // account; deleting every user later must not reopen setup.
    const n = (d.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n;
    if (n > 0) {
      d.prepare("INSERT OR IGNORE INTO meta(key, value) VALUES ('initialized', strftime('%Y-%m-%dT%H:%M:%fZ','now'))").run();
    }
    d.exec('PRAGMA user_version = 4');
    version = 4;
  }
}

export function close(): void {
  if (authDb) { authDb.close(); authDb = null; }
}
