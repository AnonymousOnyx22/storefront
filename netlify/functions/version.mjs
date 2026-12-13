// GET /version?product=flint|onyx
// the app pings this on launch to check for updates. returns the latest
// version string and an optional download url. unauthenticated, cached
// for 5 minutes at the edge.
import { json, store, limited } from '../lib/core.mjs';

const PRODUCTS = {
  onyx:  { version: '1.0.0', notes: '' },
  flint: { version: '1.0.0', notes: '' },
};

const handle = async event => {
  if (event.httpMethod !== 'GET') return json(405, { error: 'method_not_allowed' });

  const ip = (event.headers || {})['x-nf-client-connection-ip'] || 'unknown';
  if (await limited(`version:ip:${ip}`, 60, 60_000)) return json(429, { error: 'rate_limited' });

  const q = event.queryStringParameters || {};
  const product = String(q.product || '').toLowerCase();

  if (!PRODUCTS[product]) {
    return json(400, { error: 'unknown_product' });
  }

  // check blob store for a pushed version override (admin can bump without redeploy)
  let info = PRODUCTS[product];
  try {
    const override = await store().get(`version:${product}`, { type: 'json' });
    if (override && override.version) {
      info = { ...info, ...override };
    }
  } catch {
    // fall back to hardcoded
  }

  return json(200, {
    version: info.version,
    download: info.download || '',
    notes: info.notes || '',
    product,
  }, { 'cache-control': 'public, max-age=300' });
};

import { serve } from '../lib/core.mjs';
export default serve(handle);
