// GET /update-check?product=onyx&version=1.2.0
// OTA auto-update endpoint: clients poll this to see if a new version is available.
// the version manifest is stored as a blob so it can be updated from the admin panel.
// defaults are shared with /version so the two never disagree.
import { json, store, limited, serve } from '../lib/core.mjs';
import { knownProduct, latestFor, compareVersions } from '../lib/versions.mjs';
import { ipTag } from '../lib/public.mjs';

const handle = async event => {
  if (event.httpMethod !== 'GET') return json(405, { error: 'method_not_allowed' });

  if (await limited(`update:${ipTag(event)}`, 30, 60_000)) return json(429, { error: 'rate_limited' });

  const params = event.queryStringParameters || {};
  const product = String(params.product || 'onyx').toLowerCase();
  const clientVersion = String(params.version || '0.0.0').slice(0, 32);

  if (!knownProduct(product)) return json(400, { error: 'unknown_product' });

  const manifest = await latestFor(store(), product);
  const needsUpdate = compareVersions(manifest.version, clientVersion) > 0;

  return json(200, {
    ok: true,
    product,
    latest: manifest.version,
    current: clientVersion,
    update: needsUpdate,
    ...(needsUpdate ? {
      url: manifest.url || null,
      hash: manifest.hash || null,
      notes: manifest.notes || '',
      mandatory: Boolean(manifest.mandatory),
    } : {}),
  }, { 'cache-control': 'public, max-age=300' });
};

export default serve(handle);
