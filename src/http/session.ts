// In-memory web sessions. Unwrapped keys exist only here and never on disk;
// a server restart logs everyone out. Sliding idle TTL.
import type { Database } from 'bun:sqlite';
import type { Context } from 'hono';
import { getCookie } from 'hono/cookie';
import type { UserKeys } from '../boxes/scope/index.js';
import * as vault from '../boxes/vault/index.js';
import * as userdb from '../boxes/userdb/index.js';
import * as auth from '../boxes/auth/index.js';
import { config } from './config.js';

export interface Session {
  id: string;
  userId: number;
  username: string;
  isAdmin: boolean;
  epoch: string;
  keys: UserKeys;
  db: Database;
  lastUsed: number;
}

export const COOKIE = 'ms_session';

const sessions = new Map<string, Session>();

export function create(info: {
  userId: number; username: string; isAdmin: boolean; epoch: string; keys: UserKeys; db: Database;
}): string {
  const id = Buffer.from(vault.randomBytes(32)).toString('hex');
  sessions.set(id, { id, ...info, lastUsed: Date.now() });
  return id;
}

export function get(id: string | undefined, ttlMinutes: number): Session | null {
  if (!id) return null;
  const s = sessions.get(id);
  if (!s) return null;
  const ttl = ttlMinutes * 60_000;
  if (Date.now() - s.lastUsed > ttl) { destroy(id); return null; }
  s.lastUsed = Date.now();
  return s;
}

export function destroy(id: string): void {
  const s = sessions.get(id);
  if (!s) return;
  sessions.delete(id);
  vault.zero(s.keys.enc); vault.zero(s.keys.idx);
  userdb.release(s.userId);
}

/** One answer to "is this request still signed in?". */
export function fromRequest(c: Context): Session | null {
  return fromId(getCookie(c, COOKIE));
}

/** Same check when only the session id is held (long-lived stream). */
export function fromId(id: string | undefined): Session | null {
  const s = get(id, config.sessionTtlMinutes);
  if (!s) return null;
  // A session holds keys derived from the DEK, which survives passphrase
  // rotation, so the wrap it was opened under is what must be rechecked.
  if (s.epoch !== auth.passphraseEpoch(s.userId)) { destroy(s.id); return null; }
  return s;
}

export function destroyAllForUser(userId: number): void {
  for (const [id, s] of [...sessions]) if (s.userId === userId) destroy(id);
}

export function clear(): void { for (const id of [...sessions.keys()]) destroy(id); }

export function count(): number { return sessions.size; }
