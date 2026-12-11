// Pure OAuth constants and helpers. No DB access; safe to import anywhere.
import { createHash } from 'node:crypto';
import * as vault from '../vault/index.js';

export const OAUTH_SCOPES = ['ministudy.read', 'ministudy.write', 'offline_access'] as const;
export type OAuthScope = (typeof OAUTH_SCOPES)[number];
export const OAUTH_ACCESS_TTL_SECONDS = 3600;
export const OAUTH_CODE_TTL_SECONDS = 600;
export const OAUTH_REFRESH_TTL_SECONDS = 90 * 86400;
export const OAUTH_CODE_PRUNE_SECONDS = 3600;
export const OAUTH_TOKEN_PRUNE_SECONDS = 30 * 86400;
export const OAUTH_DCR_CLIENT_TTL_SECONDS = 30 * 86400;
export const OAUTH_MAX_CLIENTS = 500;
// Gemini (web) sends a 1112-char opaque state; no spec limit exists. Keep
// shared/schemas.ts OAuthConsentSchema in sync.
export const OAUTH_STATE_MAX_LENGTH = 2048;
export const OAUTH_DCR_RATE_MAX = 20;
export const OAUTH_DCR_RATE_WINDOW_MS = 10 * 60_000;
export const OAUTH_TOKEN_FAIL_MAX = 3;
export const OAUTH_TOKEN_FAIL_WINDOW_MS = 60_000;
export const OAUTH_RESOURCE_PATH = ''; // interop fallback: '/mcp'

export const OAUTH_CLIENT_ID_RE = /^msc_[0-9a-f]{32}$/;
export const OAUTH_ACCESS_RE = /^mso_([0-9a-f]{16})\.([A-Za-z0-9_-]{43})$/;
export const OAUTH_REFRESH_RE = /^msr_([0-9a-f]{16})\.([A-Za-z0-9_-]{43})$/;
export const OAUTH_CODE_RE = /^[A-Za-z0-9_-]{43}$/;
export const OAUTH_PKCE_RE = /^[A-Za-z0-9_-]{43}$/;
export const OAUTH_VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;

export interface OAuthKeys { enc: Uint8Array; idx: Uint8Array }

export class OAuthTokenError extends Error {
  constructor(
    public readonly code: 'invalid_grant' | 'invalid_scope' | 'invalid_target',
    message: string,
  ) { super(message); this.name = 'OAuthTokenError'; }
}

export function sha256Hex(input: string | Uint8Array): string {
  return createHash('sha256').update(input).digest('hex');
}

export function parseScope(input: string | null | undefined): string[] {
  if (!input) return [];
  const out: string[] = [];
  for (const part of input.split(/\s+/)) {
    const s = part.trim();
    if (!s || s === 'openid') continue;
    if (!out.includes(s)) out.push(s);
  }
  return out;
}

export function normalizeScope(scopes: string[]): string {
  const set = new Set(scopes);
  return OAUTH_SCOPES.filter((s) => set.has(s)).join(' ');
}

export function isSupportedScope(scope: string): boolean {
  return (OAUTH_SCOPES as readonly string[]).includes(scope);
}

export function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1';
}

export function isLoopbackHttp(url: URL): boolean {
  return url.protocol === 'http:' && isLoopbackHost(url.hostname);
}

export function redirectMatches(registered: string, presented: string): boolean {
  if (registered === presented) return true;
  let a: URL;
  let b: URL;
  try { a = new URL(registered); b = new URL(presented); } catch { return false; }
  if (!isLoopbackHttp(a) || !isLoopbackHttp(b)) return false;
  if (a.hash || b.hash) return false;
  const hostA = a.hostname.toLowerCase();
  const hostB = b.hostname.toLowerCase();
  const sameHost = hostA === hostB || (isLoopbackHost(hostA) && isLoopbackHost(hostB));
  if (!sameHost) return false;
  return a.pathname === b.pathname && a.search === b.search;
}

export function normalizeResource(input: string): string | null {
  let u: URL;
  try { u = new URL(input); } catch { return null; }
  if (u.username || u.password || u.hash || u.search) return null;
  if (u.protocol !== 'https:' && !isLoopbackHttp(u)) return null;
  let p = u.pathname;
  if (p.endsWith('/')) p = p.slice(0, -1);
  return u.origin + (p === '' ? '' : p);
}

export function resourceMatches(canonical: string, presented: string | undefined): boolean {
  if (presented === undefined || presented === '') return true;
  const normalized = normalizeResource(presented);
  if (!normalized) return false;
  if (normalized === canonical) return true;
  if (normalized === `${canonical}/mcp`) return true;
  const suffix = '/mcp';
  if (canonical.endsWith(suffix) && normalized === canonical.slice(0, -suffix.length)) return true;
  return false;
}

export function verifyPkceS256(verifier: string, challenge: string): boolean {
  if (typeof verifier !== 'string' || !OAUTH_VERIFIER_RE.test(verifier)) return false;
  if (!OAUTH_PKCE_RE.test(challenge)) return false;
  const computed = createHash('sha256').update(verifier, 'utf8').digest('base64url');
  return vault.constantTimeEqual(Buffer.from(computed, 'utf8'), Buffer.from(challenge, 'utf8'));
}

export function newTokenId(): string {
  return Buffer.from(vault.randomBytes(8)).toString('hex');
}

export function newSecret(): { text: string; bytes: Uint8Array } {
  const bytes = vault.randomBytes(32);
  return { text: Buffer.from(bytes).toString('base64url'), bytes };
}

export function newCode(): { text: string; bytes: Uint8Array } {
  return newSecret();
}

export function newAccessToken(): { token: string; tokenId: string; secret: Uint8Array } {
  const tokenId = newTokenId();
  const { text, bytes } = newSecret();
  return { token: `mso_${tokenId}.${text}`, tokenId, secret: bytes };
}

export function newRefreshToken(): { token: string; tokenId: string; secret: Uint8Array } {
  const tokenId = newTokenId();
  const { text, bytes } = newSecret();
  return { token: `msr_${tokenId}.${text}`, tokenId, secret: bytes };
}
