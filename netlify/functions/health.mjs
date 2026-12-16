// GET /health
// public health-check endpoint. verifies the blob store is reachable.
import { json, store, limited } from '../lib/core.mjs';

const handle = async event => {
  if (event.httpMethod !== 'GET') return json(405, { error: 'method_not_allowed' });
  const ip = (event.headers || {})['x-nf-client-connection-ip'] || 'unknown';
  if (await limited(`health:${ip}`, 60, 60_000)) return json(429, { error: 'rate_limited' });

  const now = new Date().toISOString();
  let blobOk = false;
  try {
    await store().get('health:ping', { type: 'text' });
    blobOk = true;
  } catch (e) {
    blobOk = false;
  }

  const status = blobOk ? 'ok' : 'degraded';

  const ua = (event.headers || {})['user-agent'] || '';
  if (blobOk && ua.startsWith('slate-bot')) {
    store().set('health:bot', JSON.stringify({ pinged: now, ua, ip })).catch(() => {});
  }

  const cors = {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET',
  };

  return json(status === 'ok' ? 200 : 503, {
    status,
    timestamp: now,
    products: ['onyx', 'flint'],
    blob: blobOk,
  }, cors);
};

import { serve } from '../lib/core.mjs';
export default serve(handle);
