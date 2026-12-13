import { existsSync, statSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Context } from 'hono';
import { config } from './config.js';
import { withSecurityHeaders } from './headers.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const WEB = path.join(ROOT, 'web');
const SHARED = path.join(ROOT, 'shared');
// Hono's client is a runtime import in the browser. There is no bundler, so an
// import map points "hono/client" at /vendor/hono/client/index.js and we serve
// the whole dist tree from here (its internal imports are relative).
const VENDOR = path.join(ROOT, 'node_modules', 'hono', 'dist');
const MARKDOWN = path.join(ROOT, 'node_modules', 'marked', 'lib');

const MIME: Record<string, string> = {
  '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.woff2': 'font/woff2', '.json': 'application/json',
};

export function serveStatic(c: Context): Response {
  const url = new URL(c.req.url);
  let pathname: string;
  try { pathname = decodeURIComponent(url.pathname); } catch { pathname = url.pathname; }
  if (pathname.startsWith('/shared/')) {
    return send(path.join(SHARED, pathname.slice('/shared/'.length)), false, SHARED);
  }
  if (pathname.startsWith('/vendor/hono/')) {
    return send(path.join(VENDOR, pathname.slice('/vendor/hono/'.length)), false, VENDOR);
  }
  if (pathname.startsWith('/vendor/marked/')) {
    return send(path.join(MARKDOWN, pathname.slice('/vendor/marked/'.length)), false, MARKDOWN);
  }
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  return send(path.join(WEB, rel), true, WEB);
}

function send(candidate: string, spa: boolean, base: string): Response {
  const resolved = path.resolve(candidate);
  if (resolved !== base && !resolved.startsWith(base + path.sep)) {
    return withSecurityHeaders(new Response('Forbidden', { status: 403 })); // path traversal guard
  }

  let file = resolved;
  if (!existsSync(file) || statSync(file).isDirectory()) {
    if (spa && file.endsWith('.js')) {
      const ts = file.replace(/\.js$/, '.ts');
      if (existsSync(ts)) file = ts;
      else file = path.join(WEB, 'index.html');
    } else if (spa) {
      file = path.join(WEB, 'index.html');
    } else {
      return withSecurityHeaders(new Response('Not found', { status: 404 }));
    }
  }
  // Re-check the final path after the .js -> .ts / SPA fallback.
  if (file !== base && !file.startsWith(base + path.sep)) {
    return withSecurityHeaders(new Response('Forbidden', { status: 403 }));
  }

  const ext = path.extname(file);
  // The mock adapter is a development/demo surface; never serve it on a
  // production origin unless the operator opted in with MOCK_UI=1.
  if (ext === '.ts' && path.basename(file) === 'api.mock.ts' && !config.mockUi) {
    return withSecurityHeaders(new Response('Not found', { status: 404 }));
  }
  if (ext === '.ts') {
    const code = new Bun.Transpiler({ loader: 'ts' }).transformSync(readFileSync(file, 'utf8'));
    return withSecurityHeaders(new Response(code, { headers: { 'Content-Type': 'text/javascript' } }));
  }
  return withSecurityHeaders(new Response(Bun.file(file), {
    headers: { 'Content-Type': MIME[ext] ?? 'application/octet-stream' },
  }));
}
