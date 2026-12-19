// POST /hit { page }
// privacy-respecting analytics: counts page views without storing IPs or fingerprints.
// stores daily totals per page. no cookies, no tracking, no PII.
import { json, readBody, store, limited, serve } from '../lib/core.mjs';
import { ipTag } from '../lib/public.mjs';

const ALLOWED_PAGES = [
  '/', '/index', '/flint', '/checkout', '/login', '/help', '/guide',
  '/status', '/products', '/terms', '/privacy', '/refund', '/changelog',
  '/404', '/reseller', '/welcome', '/what-is-hwid', '/rust-hwid-ban',
];

const handle = async event => {
  if (event.httpMethod !== 'POST') return json(405, { error: 'method_not_allowed' });

  if (await limited(`hit:${ipTag(event)}`, 60, 60_000)) return json(429, { error: 'rate_limited' });

  const body = readBody(event);
  const page = String(body.page || '/').slice(0, 64).replace(/\.html$/, '').replace(/\/$/, '') || '/';

  if (!ALLOWED_PAGES.includes(page)) return json(200, { ok: true });

  const s = store();
  const day = new Date().toISOString().slice(0, 10);
  const key = `hits:${day}:${page}`;

  let count = 0;
  try { const v = await s.get(key, { type: 'text' }); count = Number(v) || 0; } catch {}
  try { await s.set(key, String(count + 1)); } catch (e) { /* a lost page view is not worth a 500 */ }

  return json(200, { ok: true });
};

export default serve(handle, { browser: true });
