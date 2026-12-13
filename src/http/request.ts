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

// Bounded without disarming: drop expired buckets first, then the oldest
// insertions if still over the cap. Map preserves insertion order.
export function pruneBuckets<V>(map: Map<string, V>, expired: (v: V) => boolean, cap = 1000): void {
  for (const [key, value] of map) if (expired(value)) map.delete(key);
  for (const key of map.keys()) {
    if (map.size <= cap) break;
    map.delete(key);
  }
}
