// Lifecycle journal: append-only JSONL written ahead of the auth.db commit
// for every security-relevant account event (disable, delete, rotation,
// revocation, invite use, shared unpublish). Replayed at boot against
// `meta.journal_seq`, which is what makes a manually restored older
// auth.db safe: events recorded after that backup are re-applied.
// Every event is idempotent, so a crash between the append and the commit
// (journal ahead of the DB) is the safe direction.
import { Database } from 'bun:sqlite';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Database as SqliteDatabase } from 'bun:sqlite';
import * as store from '../store/index.js';
import { lifecycleJournalPath, sharedDbPath } from '../paths.js';
import { db } from './conn.js';

export interface LifecycleEvent {
  seq: number;
  at: string;
  type: string;
  userId?: number;
  tokenId?: string;
  grantId?: number;
  clientId?: string;
  inviteId?: number;
  epoch?: string;
  sharedId?: number;
  sourceQuizId?: number;
}

export type LifecycleInput = Omit<LifecycleEvent, 'seq' | 'at'>;

export function readLifecycleEvents(): LifecycleEvent[] {
  const path = lifecycleJournalPath();
  if (!existsSync(path)) return [];
  const events: LifecycleEvent[] = [];
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as LifecycleEvent;
      if (typeof parsed.seq === 'number' && typeof parsed.type === 'string') events.push(parsed);
    } catch { /* tolerate a torn final line */ }
  }
  return events.sort((a, b) => a.seq - b.seq);
}

export function journalSeq(): number {
  let max = 0;
  for (const e of readLifecycleEvents()) if (e.seq > max) max = e.seq;
  return max;
}

export function appendLifecycle(input: LifecycleInput): LifecycleEvent {
  const event: LifecycleEvent = { seq: journalSeq() + 1, at: new Date().toISOString(), ...input };
  const path = lifecycleJournalPath();
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${JSON.stringify(event)}\n`, { flag: 'a' });
  return event;
}

function revokeDelegatedSql(d: SqliteDatabase, userId: number, now: string): void {
  store.runOn(d, 'UPDATE agent_tokens SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL', [now, userId]);
  store.runOn(d, `UPDATE oauth_access_tokens SET revoked_at=?
                  WHERE grant_id IN (SELECT id FROM oauth_grants WHERE user_id=? AND revoked_at IS NULL)
                    AND revoked_at IS NULL`, [now, userId]);
  store.runOn(d, 'UPDATE oauth_grants SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL', [now, userId]);
  store.runOn(d, 'DELETE FROM oauth_codes WHERE user_id=? AND consumed_at IS NULL', [userId]);
}

function applyEvent(d: SqliteDatabase, e: LifecycleEvent): void {
  const now = e.at;
  switch (e.type) {
    case 'disable':
      if (e.userId !== undefined) {
        store.runOn(d, 'UPDATE users SET disabled_at=?, session_epoch=session_epoch+1 WHERE id=? AND disabled_at IS NULL', [now, e.userId]);
        revokeDelegatedSql(d, e.userId, now);
      }
      break;
    case 'enable':
      if (e.userId !== undefined) store.runOn(d, 'UPDATE users SET disabled_at=NULL WHERE id=?', [e.userId]);
      break;
    case 'delete':
      if (e.userId !== undefined) store.runOn(d, 'DELETE FROM users WHERE id=?', [e.userId]);
      break;
    case 'rotate':
      if (e.userId !== undefined) revokeDelegatedSql(d, e.userId, now);
      break;
    case 'revoke-token':
      if (e.tokenId) {
        store.runOn(d, 'UPDATE agent_tokens SET revoked_at=? WHERE token_id=? AND revoked_at IS NULL', [now, e.tokenId]);
        store.runOn(d, 'UPDATE oauth_access_tokens SET revoked_at=? WHERE token_id=? AND revoked_at IS NULL', [now, e.tokenId]);
      }
      break;
    case 'revoke-grant':
      if (e.grantId !== undefined) {
        store.runOn(d, 'UPDATE oauth_grants SET revoked_at=? WHERE id=? AND revoked_at IS NULL', [now, e.grantId]);
        store.runOn(d, 'UPDATE oauth_access_tokens SET revoked_at=? WHERE grant_id=? AND revoked_at IS NULL', [now, e.grantId]);
      }
      break;
    case 'revoke-client':
      if (e.clientId) store.runOn(d, 'DELETE FROM oauth_clients WHERE client_id=?', [e.clientId]);
      break;
    case 'use-invite':
      if (e.inviteId !== undefined) {
        store.runOn(d, 'UPDATE invites SET used_by=?, used_at=COALESCE(used_at, ?) WHERE id=? AND used_at IS NULL',
          [e.userId ?? null, now, e.inviteId]);
      }
      break;
    default:
      break; // shared-library events are applied to shared.db below
  }
}

function appliedSeq(d: SqliteDatabase): number {
  try {
    const row = store.getOn<{ value: string | null }>(d, 'SELECT value FROM meta WHERE key=?', ['journal_seq']);
    return Math.max(0, Math.trunc(Number(row?.value ?? 0)) || 0);
  } catch { return 0; }
}

function applySharedEvents(events: LifecycleEvent[], sharedPath: string): void {
  const relevant = events.filter((e) =>
    e.type === 'unpublish' || e.type === 'delete-for-source' || e.type === 'delete' || e.type === 'unpublish-user');
  if (!relevant.length || !existsSync(sharedPath)) return;
  const d = new Database(sharedPath);
  try {
    d.exec('PRAGMA foreign_keys=ON');
    for (const e of relevant) {
      if (e.type === 'unpublish' && e.sharedId !== undefined) {
        d.prepare('DELETE FROM shared_quizzes WHERE id=?').run(e.sharedId);
      } else if (e.type === 'delete-for-source' && e.userId !== undefined && e.sourceQuizId !== undefined) {
        d.prepare('DELETE FROM shared_quizzes WHERE owner_user_id=? AND source_quiz_id=?').run(e.userId, e.sourceQuizId);
      } else if ((e.type === 'delete' || e.type === 'unpublish-user') && e.userId !== undefined) {
        d.prepare('DELETE FROM shared_quizzes WHERE owner_user_id=?').run(e.userId);
      }
    }
  } catch { /* best effort: shared.db may not be migrated yet in this process */ } finally {
    d.close();
  }
}

/**
 * Apply every journal event newer than `meta.journal_seq`, then advance the
 * marker. Returns how many events were applied. Safe to run repeatedly.
 */
export function replayLifecycle(opts: { sharedPath?: string } = {}): number {
  const d = db();
  const after = appliedSeq(d);
  const events = readLifecycleEvents().filter((e) => e.seq > after);
  if (!events.length) return 0;
  const maxSeq = events[events.length - 1]!.seq;
  store.txOn(d, () => {
    for (const e of events) applyEvent(d, e);
    store.runOn(d,
      'INSERT INTO meta(key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
      ['journal_seq', String(maxSeq)]);
  });
  applySharedEvents(events, opts.sharedPath ?? sharedDbPath());
  return events.length;
}
