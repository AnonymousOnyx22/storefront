// POST /hit { page }
// privacy-respecting analytics: counts page views without storing IPs or fingerprints.
// stores daily totals per page. no cookies, no tracking, no PII.
import { json, readBody, store, limited } from '../lib/core.mjs';

const ALLOWED_PAGES = [
  '/', '/index', '/flint', '/checkout', '/login', '/help', '/guide',
  '/status', '/products', '/terms', '/privacy', '/refund', '/changelog',
  '/404', '/reseller', '/welcome', '/what-is-hwid', '/rust-hwid-ban',
];

const handle = async event => {
  if (event.httpMethod !== 'POST') return json(405, { error: 'method_not_allowed' });

  const ip = (event.headers || {})['x-nf-client-connection-ip'] || 'unknown';
  if (await limited(`hit:${ip}`, 60, 60_000)) return json(429, { error: 'rate_limited' });

  const body = readBody(event);
  const page = String(body.page || '/').replace(/\.html$/, '').replace(/\/$/, '') || '/';

  if (!ALLOWED_PAGES.includes(page)) return json(200, { ok: true });

  const s = store();
  const day = new Date().toISOString().slice(0, 10);
  const key = `hits:${day}`;

  let counts;
  try { counts = await s.get(key, { type: 'json' }); } catch { counts = null; }
  if (!counts) counts = {};

  counts[page] = (counts[page] || 0) + 1;
  counts._total = (counts._total || 0) + 1;

  await s.setJSON(key, counts);

  return json(200, { ok: true });
};

import { serve } from '../lib/core.mjs';
export default serve(handle);
