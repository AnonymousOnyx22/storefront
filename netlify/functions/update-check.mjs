// GET /update-check?product=onyx&version=1.2.0
// OTA auto-update endpoint: clients poll this to see if a new version is available.
// the version manifest is stored as a blob so it can be updated from the admin panel.
import { json, store, limited } from '../lib/core.mjs';

const DEFAULTS = {
  onyx: { version: '1.2.0', url: null, hash: null, notes: '' },
  flint: { version: '0.1.0', url: null, hash: null, notes: '' },
};

const handle = async event => {
  if (event.httpMethod !== 'GET') return json(405, { error: 'method_not_allowed' });

  const ip = (event.headers || {})['x-nf-client-connection-ip'] || 'unknown';
  if (await limited(`update:${ip}`, 30, 60_000)) return json(429, { error: 'rate_limited' });

  const params = event.queryStringParameters || {};
  const product = String(params.product || 'onyx').toLowerCase();
  const clientVersion = String(params.version || '0.0.0');

  if (!DEFAULTS[product]) return json(400, { error: 'unknown_product' });

  let manifest;
  try {
    manifest = await store().get(`manifest:${product}`, { type: 'json' });
  } catch { manifest = null; }

  if (!manifest) manifest = DEFAULTS[product];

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
      mandatory: manifest.mandatory || false,
    } : {}),
  }, { 'cache-control': 'public, max-age=300' });
};

function compareVersions(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

import { serve } from '../lib/core.mjs';
export default serve(handle);
