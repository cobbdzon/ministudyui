// Agent tokens and the agent activity log. Borrows the auth.db handle from conn.ts.
import * as store from '../store/index.js';
import * as vault from '../vault/index.js';
import { AppError } from '../errors.js';
import { db } from './conn.js';
import { appendLifecycle } from './journal.js';
import type { OAuthKeys } from './oauth.js';
import type { UserRow } from './index.js'; // type-only: erased, no runtime cycle

export interface AgentTokenRow {
  id: number; user_id: number; token_id: string; wrap: string; salt: string;
  mode: 'read' | 'write'; label: string; created_at: string;
  last_used_at: string | null; revoked_at: string | null;
}

// ---- Agent tokens -----------------------------------------------------------

const TOKEN_RE = /^msk_([0-9a-f]{16})\.([A-Za-z0-9_-]{43})$/;

export interface CreatedAgentToken {
  token: string; tokenId: string; label: string; mode: 'read' | 'write'; createdAt: string;
}

export const MAX_AGENT_TOKENS_PER_USER = 20;

// The wrap protects the derived subkeys (equivalent to wrapping the DEK: no
// data re-encryption is needed when a token is created or revoked).
export function createAgentToken(
  userId: number, label: string, mode: 'read' | 'write', keys: OAuthKeys,
): CreatedAgentToken {
  if (!/^.{1,120}$/.test(label)) throw new AppError('VALIDATION', 'Invalid label', 'label');
  if (mode !== 'read' && mode !== 'write') throw new AppError('VALIDATION', 'Invalid mode', 'mode');
  const d = db();
  const tokenId = Buffer.from(vault.randomBytes(8)).toString('hex');
  const secret = vault.randomBytes(32);
  const secretText = Buffer.from(secret).toString('base64url');
  try {
    const { wrap, salt } = vault.sealSubkeys(secret, 'wrap.agent.v1', `wrap.agent.${userId}.${tokenId}`, keys);
    const createdAt = store.txOn(d, () => {
      // Age out long-revoked rows first so the cap counts what is kept.
      store.runOn(d,
        "DELETE FROM agent_tokens WHERE user_id=? AND revoked_at IS NOT NULL AND revoked_at < strftime('%Y-%m-%dT%H:%M:%fZ','now','-90 days')",
        [userId]);
      const count = store.countOn(d, 'SELECT COUNT(*) AS n FROM agent_tokens WHERE user_id=?', [userId]);
      if (count >= MAX_AGENT_TOKENS_PER_USER) {
        throw new AppError('CONFLICT', 'agent token limit reached');
      }
      const res = store.runOn(d,
        'INSERT INTO agent_tokens(user_id, token_id, wrap, salt, mode, label) VALUES (?, ?, ?, ?, ?, ?)',
        [userId, tokenId, wrap, salt, mode, label]);
      return store.getOn<{ created_at: string }>(d, 'SELECT created_at FROM agent_tokens WHERE id=?', [Number(res.lastInsertRowid)])!.created_at;
    });
    return { token: `msk_${tokenId}.${secretText}`, tokenId, label, mode, createdAt };
  } finally {
    vault.zero(secret);
  }
}

export function listAgentTokens(userId: number): Array<Pick<AgentTokenRow, 'token_id' | 'mode' | 'label' | 'created_at' | 'last_used_at' | 'revoked_at'>> {
  return store.allOn<AgentTokenRow>(db(),
    'SELECT token_id, mode, label, created_at, last_used_at, revoked_at FROM agent_tokens WHERE user_id=? ORDER BY id DESC',
    [userId]);
}

export function revokeAgentToken(userId: number, tokenId: string): void {
  const d = db();
  const existing = store.getOn<AgentTokenRow>(d,
    'SELECT * FROM agent_tokens WHERE user_id=? AND token_id=?', [userId, tokenId]);
  if (existing && !existing.revoked_at) appendLifecycle({ type: 'revoke-token', userId, tokenId });
  const r = store.runOn(d,
    'UPDATE agent_tokens SET revoked_at=strftime(\'%Y-%m-%dT%H:%M:%fZ\',\'now\') WHERE user_id=? AND token_id=? AND revoked_at IS NULL',
    [userId, tokenId]);
  if (!r.changes) throw new AppError('NOT_FOUND', 'Token not found');
}

/** KDF-free recheck used immediately before a tool runs. */
export function revalidateAgentToken(tokenId: string, userId: number): boolean {
  try {
    const d = db();
    const row = store.getOn<AgentTokenRow>(d, 'SELECT * FROM agent_tokens WHERE token_id=?', [tokenId]);
    if (!row || row.user_id !== userId || row.revoked_at) return false;
    const user = store.getOn<UserRow>(d, 'SELECT * FROM users WHERE id=?', [userId]);
    return !!user && !user.disabled_at;
  } catch { return false; }
}

export interface CredentialUnlock {
  userId: number; username: string; mode: 'read' | 'write'; tokenId: string; label: string; keys: OAuthKeys;
}
export type AgentUnlock = CredentialUnlock;

export function unlockWithAgentToken(token: string): AgentUnlock {
  const fail = () => new AppError('UNAUTHENTICATED', 'Invalid token');
  const m = typeof token === 'string' ? TOKEN_RE.exec(token) : null;
  if (!m) throw fail();
  const [, tokenId, secretText] = m;
  const d = db();
  const row = store.getOn<AgentTokenRow>(d, 'SELECT * FROM agent_tokens WHERE token_id=?', [tokenId]);
  // Unknown id and bad secret both fail identically after comparable HKDF work.
  const salt = row ? Buffer.from(row.salt, 'base64') : vault.randomBytes(16);
  const secret = Buffer.from(secretText, 'base64url');
  if (Buffer.from(secret).toString('base64url') !== secretText) { vault.zero(secret); throw fail(); }
  let kek: Uint8Array | null = null;
  let blob: Uint8Array | null = null;
  try {
    kek = vault.hkdfSha256(secret, salt, Buffer.from('wrap.agent.v1', 'utf8'), 32);
    if (row) {
      const user = store.getOn<UserRow>(d, 'SELECT * FROM users WHERE id=?', [row.user_id]);
      const aad = `wrap.agent.${row.user_id}.${row.token_id}`;
      blob = vault.openRaw(kek, aad, row.wrap);
      if (!blob || blob.length !== 64 || !user || user.disabled_at || row.revoked_at) throw fail();
      const now = Date.now();
      if (!row.last_used_at || now - new Date(row.last_used_at).getTime() >= 60_000) {
        store.runOn(d, 'UPDATE agent_tokens SET last_used_at=strftime(\'%Y-%m-%dT%H:%M:%fZ\',\'now\') WHERE id=?', [row.id]);
      }
      return {
        userId: row.user_id, username: user.username, mode: row.mode, tokenId: row.token_id, label: row.label,
        keys: { enc: blob.slice(0, 32), idx: blob.slice(32, 64) },
      };
    }
    // Unknown id must do comparable HKDF + GCM work before failing.
    const dummy = vault.sealRaw(kek, 'wrap.agent.dummy', new Uint8Array(64));
    vault.openRaw(kek, 'wrap.agent.dummy', dummy);
    throw fail();
  } finally {
    vault.zero(secret); vault.zero(kek); vault.zero(blob);
  }
}

// ---- Agent activity log ------------------------------------------------------
// One row per MCP tools/call: tool name, actor, outcome and duration only.
// Never arguments, prompts, or study content. Capped at 500 rows per user.

export interface AgentActivityInput {
  userId: number;
  credentialKind: 'token' | 'oauth';
  credentialId: string;
  label: string;
  tool: string;
  ok: boolean;
  durationMs: number;
}

export interface AgentActivityRow {
  id: number;
  ts: string;
  credentialKind: 'token' | 'oauth';
  credentialId: string;
  label: string;
  tool: string;
  ok: boolean;
  durationMs: number;
}

interface AgentActivityDbRow {
  id: number; ts: string; credential_kind: 'token' | 'oauth'; credential_id: string;
  label: string; tool: string; ok: number; duration_ms: number;
}

const ACTIVITY_KEEP = 500;
const ACTIVITY_USER_MAX = 5000;

export function logAgentActivity(input: AgentActivityInput): void {
  try {
    const d = db();
    const tool = /^[a-z0-9_]{1,64}$/.test(input.tool) ? input.tool : 'unknown';
    const label = String(input.label ?? '').slice(0, 120) || 'Unknown';
    const kind = input.credentialKind === 'oauth' ? 'oauth' : 'token';
    const credentialId = String(input.credentialId ?? '').slice(0, 120);
    const durationMs = Math.min(120_000, Math.max(0, Math.trunc(Number(input.durationMs) || 0)));
    store.txOn(d, () => {
      store.runOn(d,
        'INSERT INTO agent_activity(user_id, credential_kind, credential_id, label, tool, ok, duration_ms) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [input.userId, kind, credentialId, label, tool, input.ok ? 1 : 0, durationMs]);
      // Prune per credential so one busy token cannot evict another's
      // history, with a per-user total as a second bound.
      store.runOn(d,
        `DELETE FROM agent_activity WHERE user_id=? AND credential_kind=? AND credential_id=? AND id NOT IN (
           SELECT id FROM agent_activity WHERE user_id=? AND credential_kind=? AND credential_id=? ORDER BY id DESC LIMIT ?
         )`,
        [input.userId, kind, credentialId, input.userId, kind, credentialId, ACTIVITY_KEEP]);
      store.runOn(d,
        `DELETE FROM agent_activity WHERE user_id=? AND id NOT IN (
           SELECT id FROM agent_activity WHERE user_id=? ORDER BY id DESC LIMIT ?
         )`,
        [input.userId, input.userId, ACTIVITY_USER_MAX]);
    });
  } catch {
    // Activity logging is best effort; it must never fail a tool call.
  }
}

export function listAgentActivity(userId: number, limit = 50): AgentActivityRow[] {
  const n = Math.min(200, Math.max(1, Math.trunc(Number(limit) || 50)));
  const rows = store.allOn<AgentActivityDbRow>(db(),
    'SELECT id, ts, credential_kind, credential_id, label, tool, ok, duration_ms FROM agent_activity WHERE user_id=? ORDER BY id DESC LIMIT ?',
    [userId, n]);
  return rows.map((r) => ({
    id: r.id, ts: r.ts, credentialKind: r.credential_kind, credentialId: r.credential_id,
    label: r.label, tool: r.tool, ok: r.ok === 1, durationMs: r.duration_ms,
  }));
}

export function clearAgentActivity(userId: number): void {
  store.runOn(db(), 'DELETE FROM agent_activity WHERE user_id=?', [userId]);
}

