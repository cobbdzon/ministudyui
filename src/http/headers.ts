// The one definition of the security headers, shared by the Hono middleware
// (API/SSE responses) and the static file server, so the two cannot drift.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { REPO_ROOT } from '../boxes/paths.js';
import { config } from './config.js';

// The import map is the only inline script. Hash it at startup so CSP can stay
// free of 'unsafe-inline' even when the import map changes.
const importMapHash = (() => {
  try {
    const html = readFileSync(join(REPO_ROOT, 'web', 'index.html'), 'utf8');
    const m = /<script type="importmap">([\s\S]*?)<\/script>/.exec(html);
    return m ? createHash('sha256').update(m[1]!).digest('base64') : '';
  } catch { return ''; }
})();

export const CSP = [
  "default-src 'self'",
  `script-src 'self'${importMapHash ? ` 'sha256-${importMapHash}'` : ''}`,
  "style-src 'self'", "img-src 'self' data:", "font-src 'self'", "connect-src 'self'",
  "object-src 'none'", "base-uri 'none'", "frame-ancestors 'none'",
].join('; ');

export function securityHeaderValues(): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Security-Policy': CSP,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
  };
  if (config.secureCookie) headers['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains';
  return headers;
}

export const SECURITY_HEADERS: Record<string, string> = {
  'Content-Security-Policy': CSP,
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
};

/** Apply the security headers to a raw Response (static files, errors). */
export function withSecurityHeaders(res: Response): Response {
  const headers = new Headers(res.headers);
  for (const [name, value] of Object.entries(securityHeaderValues())) headers.set(name, value);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}
