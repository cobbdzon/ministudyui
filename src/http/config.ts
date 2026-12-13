// Network/session configuration. Defaults keep the app localhost-only.
import { OAUTH_RESOURCE_PATH } from '../boxes/auth/oauth.js';

export interface HttpConfig {
  port: number;
  bindHost: string;
  publicOrigin?: string;
  allowedHosts: Set<string>;
  allowedOrigins: Set<string>;
  trustProxy: boolean;
  secureCookie: boolean;
  sessionTtlMinutes: number;
  maxUserDbMb: number;
  backupKeep: number;
  oauthEnabled: boolean;
  oauthDcrEnabled: boolean;
  oauthIssuer: string | null;
  mockUi: boolean;
  isAllowedHost(value: string): boolean;
  isAllowedOrigin(value: string): boolean;
}

function csv(value: string | undefined): string[] {
  return (value ?? '').split(',').map((s) => s.trim()).filter(Boolean);
}

export function loadConfig(): HttpConfig {
  const port = Number(process.env.PORT || 3000);
  const bindHost = process.env.BIND_HOST || '127.0.0.1';
  // Parse PUBLIC_ORIGIN once and derive everything (issuer, Secure cookies,
  // allowed origins) from the parsed URL, never from string prefixes.
  const rawPublicOrigin = process.env.PUBLIC_ORIGIN?.trim() || undefined;
  let publicUrl: URL | null = null;
  if (rawPublicOrigin) {
    try { publicUrl = new URL(rawPublicOrigin); } catch { publicUrl = null; }
  }
  const publicOrigin = rawPublicOrigin?.replace(/\/$/, '') || undefined;
  const originHost = publicUrl?.host ?? '';
  const defaults = [`127.0.0.1:${port}`, `localhost:${port}`];
  if (originHost) defaults.push(originHost);
  const extraHosts = csv(process.env.ALLOWED_HOSTS);
  const allowedHosts = new Set([...defaults, ...extraHosts]);
  const secureCookie = publicUrl?.protocol === 'https:';

  const allowedOrigins = new Set<string>([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);
  if (publicUrl) allowedOrigins.add(publicUrl.origin);
  for (const entry of extraHosts) {
    for (const scheme of ['http', 'https'] as const) {
      try { allowedOrigins.add(new URL(`${scheme}://${entry}`).origin); } catch { /* ignore */ }
    }
  }

  let oauthIssuer: string | null = null;
  let oauthConfigError = false;
  if (rawPublicOrigin) {
    if (!publicUrl) {
      oauthConfigError = true;
    } else if (publicUrl.protocol !== 'https:' || publicUrl.pathname !== '/' || publicUrl.search || publicUrl.hash ||
      publicUrl.username || publicUrl.password) {
      oauthConfigError = true;
    } else {
      oauthIssuer = publicUrl.origin;
    }
  }
  const oauthEnabled = process.env.OAUTH_ENABLED !== '0' && !oauthConfigError;
  const oauthDcrEnabled = oauthEnabled && process.env.OAUTH_DCR_ENABLED !== '0';

  return {
    port, bindHost, publicOrigin, allowedHosts, allowedOrigins,
    trustProxy: process.env.TRUST_PROXY === '1',
    secureCookie,
    oauthEnabled,
    oauthDcrEnabled,
    oauthIssuer,
    mockUi: process.env.MOCK_UI === '1',
    sessionTtlMinutes: Math.max(1, Number(process.env.SESSION_TTL_MINUTES || 720)),
    maxUserDbMb: Math.max(1, Number(process.env.MAX_USER_DB_MB || 512)),
    backupKeep: Math.max(1, Number(process.env.BACKUP_KEEP || 14)),
    isAllowedHost(value: string): boolean { return allowedHosts.has(value.toLowerCase()); },
    isAllowedOrigin(value: string): boolean {
      let u: URL;
      try { u = new URL(value); } catch { return false; }
      // An http:// Origin is not the https deployment's origin, even on an
      // allowlisted host (loopback dev origins stay allowed).
      if (secureCookie && u.protocol === 'http:') {
        const host = u.hostname.toLowerCase();
        if (host !== 'localhost' && host !== '127.0.0.1' && host !== '::1' && host !== '[::1]') return false;
      }
      return allowedOrigins.has(u.origin);
    },
  };
}

export const config = loadConfig();

export function oauthIssuerFor(host: string): string | null {
  if (!config.oauthEnabled) return null;
  if (config.oauthIssuer) return config.oauthIssuer;
  let u: URL;
  try { u = new URL(`http://${host}`); } catch { return null; }
  const hostname = u.hostname.toLowerCase();
  if (hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1') {
    return u.origin;
  }
  return null;
}

export function oauthResourceFor(issuer: string): string {
  return issuer + OAUTH_RESOURCE_PATH;
}

export function clientIp(headers: { header(name: string): string | undefined }, fallback: string, trustProxy: boolean): string {
  if (!trustProxy) return fallback;
  const forwarded = headers.header('x-forwarded-for');
  if (!forwarded) return fallback;
  // The trusted proxy appends the address it observed; entries to its left
  // are client-supplied and rotate freely, so never key throttles on them.
  return forwarded.split(',').at(-1)!.trim() || fallback;
}
