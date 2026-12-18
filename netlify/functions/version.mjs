// GET /version?product=flint|onyx
// the app pings this on launch to check for updates. returns the latest
// version string and an optional download url. unauthenticated, cached
// for 5 minutes at the edge. defaults are shared with /update-check.
import { json, store, limited, serve } from '../lib/core.mjs';
import { knownProduct, latestFor } from '../lib/versions.mjs';
import { ipTag } from '../lib/public.mjs';

const handle = async event => {
  if (event.httpMethod !== 'GET') return json(405, { error: 'method_not_allowed' });

  if (await limited(`version:ip:${ipTag(event)}`, 60, 60_000)) return json(429, { error: 'rate_limited' });

  const q = event.queryStringParameters || {};
  const product = String(q.product || '').toLowerCase();

  if (!knownProduct(product)) {
    return json(400, { error: 'unknown_product' });
  }

  // a pushed manifest (admin set-manifest writes manifest:{product}) wins over the default
  const info = await latestFor(store(), product);

  return json(200, {
    version: info.version,
    download: info.url || '',
    notes: info.notes || '',
    product,
  }, { 'cache-control': 'public, max-age=300' });
};

export default serve(handle);
