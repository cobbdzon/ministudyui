// Shared request helpers: one answer for "who is calling?" and "which id?".
import type { Context } from 'hono';
import { AppError } from '../boxes/errors.js';
import { config, clientIp } from './config.js';

export function requestIp(c: Context): string {
  const env = c.env as { requestIP?: (r: Request) => { hostname: string } } | undefined;
  return clientIp(c.req, env?.requestIP?.(c.req.raw)?.hostname ?? 'unknown', config.trustProxy);
}

export function parseId(raw: string | undefined): number {
  if (!raw || !/^\d+$/.test(raw)) throw new AppError('NOT_FOUND', 'route not found');
  return Number(raw);
}
