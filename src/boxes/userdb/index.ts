// Registry of per-user SQLite handles. Handles are shared across requests and
// sessions, opened lazily, migrated on open, and evicted LRU with a lease count
// so a handle is never closed while a transaction or request is using it.
import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, renameSync } from 'node:fs';
import { dirname } from 'node:path';
import { userDbPath } from '../paths.js';
import * as store from '../store/index.js';
import { AppError } from '../errors.js';

interface Entry {
  db: Database;
  leases: number;
  lastUsed: number;
  retired?: boolean;
}

const entries = new Map<number, Entry>();
// Retired handles kept only so in-flight leases can finish on them. They are
// never served by open() again: a retired id gets a fresh Database at its
// path (the old file was unlinked underneath the handle).
const retiredEntries = new Map<number, Entry>();
const cap = (): number => Math.max(1, Number(process.env.MAX_OPEN_USER_DBS || 32));

function closeEntry(userId: number, entry: Entry): void {
  if (entry.leases > 0) return;
  entry.db.close();
  entries.delete(userId);
}

function retireEntry(userId: number, entry: Entry): void {
  entries.delete(userId);
  entry.retired = true;
  if (entry.leases <= 0) {
    entry.db.close();
  } else {
    retiredEntries.set(userId, entry);
  }
}

function evictOne(): void {
  let oldestId: number | null = null;
  let oldest = Infinity;
  for (const [id, e] of entries) {
    if (e.leases === 0 && e.lastUsed < oldest) { oldest = e.lastUsed; oldestId = id; }
  }
  if (oldestId !== null) closeEntry(oldestId, entries.get(oldestId)!);
}

export function open(userId: number): Database {
  const existing = entries.get(userId);
  if (existing) {
    existing.leases++;
    existing.lastUsed = Date.now();
    return existing.db;
  }
  while (entries.size >= cap()) {
    const before = entries.size;
    evictOne();
    if (entries.size === before) break; // every handle is leased; allow temporary overshoot
  }
  const file = userDbPath(userId);
  mkdirSync(dirname(file), { recursive: true });
  const db = new Database(file);
  db.exec('PRAGMA journal_mode=WAL');
  db.exec('PRAGMA foreign_keys=ON');
  db.exec('PRAGMA busy_timeout=5000');
  db.exec('PRAGMA synchronous=NORMAL');
  const version = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  if (version > 0 && version < 6) {
    db.close();
    throw new AppError('CONFLICT', 'Legacy user database found; run migrate:legacy instead');
  }
  store.migrateDb(db);
  entries.set(userId, { db, leases: 1, lastUsed: Date.now() });
  return db;
}

export function release(userId: number): void {
  // Drain a retired handle first: its leases are the oldest outstanding.
  const retired = retiredEntries.get(userId);
  if (retired) {
    retired.leases = Math.max(0, retired.leases - 1);
    if (retired.leases === 0) {
      retiredEntries.delete(userId);
      retired.db.close();
    }
    return;
  }
  const e = entries.get(userId);
  if (e) { e.leases = Math.max(0, e.leases - 1); e.lastUsed = Date.now(); }
}

export function close(userId: number): void {
  const e = entries.get(userId);
  if (e) retireEntry(userId, e);
}

export function closeAll(): void {
  for (const [id, e] of [...entries]) retireEntry(id, e);
  for (const [id, e] of [...retiredEntries]) {
    retiredEntries.delete(id);
    e.db.close();
  }
}

/**
 * Account ids are MAX(id)+1, so a deleted account's id can be reused. If a
 * stray database (a restored or leftover file) sits at the new account's
 * path, move it aside instead of opening another user's data as the new
 * account's.
 */
export function quarantine(userId: number): string | null {
  const file = userDbPath(userId);
  if (!existsSync(file) && !existsSync(`${file}-wal`) && !existsSync(`${file}-shm`)) return null;
  const stamp = `${Date.now()}-${Math.floor(Math.random() * 1e9)}`;
  for (const suffix of ['', '-wal', '-shm']) {
    const from = file + suffix;
    if (existsSync(from)) renameSync(from, `${file}.orphan-${stamp}${suffix}`);
  }
  const aside = `${file}.orphan-${stamp}`;
  console.warn(`quarantined stray user database at ${aside}`);
  return aside;
}

export function openCount(): number {
  return entries.size;
}

export function leases(userId: number): number {
  return entries.get(userId)?.leases ?? 0;
}
