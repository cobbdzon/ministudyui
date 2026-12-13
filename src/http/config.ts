// Network/session configuration. Defaults keep the app localhost-only.
import { OAUTH_RESOURCE_PATH } from '../boxes/auth/oauth.js';

export interface HttpConfig {
  port: number;
  bindHost: string;
  publicOrigin?: string;
  allowedHosts: Set<string>;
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
  const publicOrigin = process.env.PUBLIC_ORIGIN?.replace(/\/$/, '') || undefined;
  let originHost = '';
  if (publicOrigin) {
    try { originHost = new URL(publicOrigin).host; } catch { /* invalid origin is ignored */ }
  }
  const defaults = [`127.0.0.1:${port}`, `localhost:${port}`];
  if (originHost) defaults.push(originHost);
  const allowedHosts = new Set([...defaults, ...csv(process.env.ALLOWED_HOSTS)]);
  const secureCookie = !!publicOrigin && publicOrigin.toLowerCase().startsWith('https://');

  let oauthIssuer: string | null = null;
  let oauthConfigError = false;
  if (publicOrigin) {
    try {
      const u = new URL(publicOrigin);
      if (u.protocol !== 'https:' || u.pathname !== '/' || u.search || u.hash ||
        u.username || u.password) oauthConfigError = true;
      else oauthIssuer = u.origin;
    } catch { oauthConfigError = true; }
  }
  const oauthEnabled = process.env.OAUTH_ENABLED !== '0' && !oauthConfigError;
  const oauthDcrEnabled = oauthEnabled && process.env.OAUTH_DCR_ENABLED !== '0';

  return {
    port, bindHost, publicOrigin, allowedHosts,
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
      try { return allowedHosts.has(new URL(value).host.toLowerCase()); } catch { return false; }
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
