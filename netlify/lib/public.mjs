// small helpers for the public endpoints (health, widget, hit, telemetry, ticket,
// version, update-check).
import { createHmac } from 'node:crypto';
import { clientIp } from './core.mjs';

/* rate limit keys must not hold raw ip addresses, since they sit in the blob
   store. a keyed hash still tells two callers apart but cannot be reversed by
   trying every ipv4 address. */
export function ipTag(event) {
  const ip = clientIp(event);
  if (ip === 'unknown') return 'unknown';
  const salt = process.env.IP_HASH_SALT || process.env.ADMIN_TOKEN || 'slate-ip';
  return createHmac('sha256', salt).update(ip).digest('hex').slice(0, 16);
}

/* an in-memory limiter for endpoints that must not write a blob on every hit
   (uptime monitors call /health every minute). per instance only, which is
   fine for a cheap read-only endpoint. */
const buckets = new Map();
export function memLimited(key, max, windowMs, now = Date.now()) {
  const b = buckets.get(key);
  if (!b || now - b.t > windowMs) {
    if (buckets.size > 5000) buckets.clear();
    buckets.set(key, { n: 1, t: now });
    return false;
  }
  b.n += 1;
  return b.n > max;
}

/* the order count on the header badge. counting means listing every order,
   so only the scheduled uptime job does it (at most once an hour) and the
   public /widget only reads the saved figure. */
export const ORDER_COUNT_KEY = 'widget:orders';
export const ORDER_COUNT_TTL = 3_600_000;

export async function refreshOrderCount(s, now = Date.now(), force = false) {
  if (!force) {
    const saved = await s.get(ORDER_COUNT_KEY, { type: 'json' }).catch(() => null);
    if (saved && typeof saved.at === 'number' && now - saved.at < ORDER_COUNT_TTL) return saved.n;
  }
  let n = 0;
  for await (const page of s.list({ prefix: 'order:', paginate: true })) n += (page.blobs || []).length;
  await s.setJSON(ORDER_COUNT_KEY, { n, at: now });
  return n;
}
