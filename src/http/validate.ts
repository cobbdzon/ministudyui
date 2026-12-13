import { zValidator } from '@hono/zod-validator';
import type { ZodType } from 'zod';
import type { Context, ValidationTargets } from 'hono';
import { AppError } from '../boxes/errors.js';
import * as session from './session.js';

const PUBLIC_AUTH = new Set([
  '/api/auth/status', '/api/auth/setup', '/api/auth/login',
  '/api/auth/logout', '/api/auth/recover', '/api/auth/register',
]);

// Keeps zValidator's input inference intact while producing the same
// {code, message, field} error shape the app has always returned.
export function v<S extends ZodType, K extends keyof ValidationTargets>(target: K, schema: S) {
  return zValidator(target, schema, (result, c: Context) => {
    if (target === 'json') {
      const ct = c.req.header('content-type') ?? '';
      if (!/^application\/json(?:\s*;|$)/i.test(ct)) {
        throw new AppError('VALIDATION', 'content-type must be application/json', 'content-type');
      }
    }
    if (!result.success) {
      const issue = result.error.issues[0];
      const raw = issue && issue.path.length ? issue.path.map(String).join('.') : undefined;
      // Format array indices as [n] to match the box validators' field paths.
      const field = raw?.replace(/\.(\d+)(?=\.|$)/g, '[$1]');
      throw new AppError('VALIDATION', issue?.message ?? 'validation failed', field);
    }
    if (target === 'json') {
      // The session gate ran before this body was awaited; re-answer the
      // signed-in question now that the parse has completed. This hook is
      // the only place that knows a body was awaited, so the recheck lives
      // here. Query-validation routes need no recheck (no await precedes
      // the handler).
      const path = c.req.path;
      if (path.startsWith('/api/') && !PUBLIC_AUTH.has(path)) {
        session.requireLive(c, { admin: path.startsWith('/api/admin/') });
      }
    }
  });
}
