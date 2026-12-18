// GET or HEAD /health
// public health check for uptime monitors. answers 200 only when the blob
// store is reachable, email is configured and at least one payment provider
// is live, so a monitor on this url alerts when checkout cannot take money.
// HEAD gets the same status code with no body (uptime monitors default to it).
// the status bot records a heartbeat by sending x-health-secret, which must
// match HEALTH_SECRET; a user-agent alone no longer counts.
import { json, store, limited, clientIp, safeEq } from '../lib/core.mjs';
import { available } from '../lib/payments.mjs';

const handle = async event => {
  const method = event.httpMethod;
  if (method !== 'GET' && method !== 'HEAD') return json(405, { error: 'method_not_allowed' });
  const ip = clientIp(event);
  if (await limited(`health:${ip}`, 60, 60_000)) return json(429, { error: 'rate_limited' });

  // ?history=1: the last 30 days of check counts for the status page.
  if (method === 'GET' && (event.queryStringParameters || {}).history) {
    const days = [];
    const s = store();
    for (let i = 29; i >= 0; i--) {
      const day = new Date(Date.now() - i * 864e5).toISOString().slice(0, 10);
      let rec = null;
      try { rec = await s.get(`uptime:${day}`, { type: 'json' }); } catch {}
      days.push({ day, ...(rec || { n: 0 }) });
    }
    return json(200, { ok: true, days }, { 'cache-control': 'public, max-age=300' });
  }

  const now = new Date().toISOString();
  let blob = false;
  try {
    await store().get('health:ping', { type: 'text' });
    blob = true;
  } catch (e) {
    blob = false;
  }
  const email = Boolean(process.env.RESEND_API_KEY);
  const payments = available().length > 0;
  let download = Boolean(process.env.SLATE_DOWNLOAD_URL);
  if (!download && blob) {
    try { download = Boolean(await store().getMetadata('artifact:latest')); } catch (e) { download = false; }
  }
  const ok = blob && email && payments;

  const secret = process.env.HEALTH_SECRET;
  const given = (event.headers || {})['x-health-secret'];
  if (blob && secret && given && safeEq(given, secret)) {
    try { await store().set('health:bot', JSON.stringify({ pinged: now })); } catch (e) { /* heartbeat is advisory */ }
  }

  const headers = {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, HEAD',
  };
  if (method === 'HEAD') {
    return { statusCode: ok ? 200 : 503, headers: { 'cache-control': 'no-store', ...headers }, body: '' };
  }
  return json(ok ? 200 : 503, {
    status: ok ? 'ok' : 'degraded',
    timestamp: now,
    checks: { blob, email, payments, download },
  }, headers);
};

import { serve } from '../lib/core.mjs';
export default serve(handle);
