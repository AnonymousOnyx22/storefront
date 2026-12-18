// GET or HEAD /health
// public health check for uptime monitors. answers 200 only when the blob
// store is reachable, email is configured and at least one payment provider
// is live, so a monitor on this url alerts when checkout cannot take money.
// HEAD gets the same status code with no body (uptime monitors default to it).
// the status bot records a heartbeat by sending x-health-secret, which must
// match HEALTH_SECRET; a user-agent alone does not count.
// a public hit writes nothing: the rate limit and the result cache live in
// memory, and only the bot's authenticated heartbeat writes a blob.
import { json, store, safeEq, serve } from '../lib/core.mjs';
import { available } from '../lib/payments.mjs';
import { ipTag, memLimited } from '../lib/public.mjs';

const CHECK_TTL = 15_000;
const HISTORY_TTL = 300_000;
let lastCheck = { at: 0, value: null };
let lastHistory = { at: 0, value: null };

async function checks() {
  const now = Date.now();
  if (lastCheck.value && now - lastCheck.at < CHECK_TTL) return lastCheck.value;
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
  const value = { blob, email, payments, download };
  lastCheck = { at: now, value };
  return value;
}

async function history() {
  const now = Date.now();
  if (lastHistory.value && now - lastHistory.at < HISTORY_TTL) return lastHistory.value;
  const s = store();
  const days = await Promise.all(Array.from({ length: 30 }, async (_, k) => {
    const day = new Date(now - (29 - k) * 864e5).toISOString().slice(0, 10);
    let rec = null;
    try { rec = await s.get(`uptime:${day}`, { type: 'json' }); } catch {}
    return { day, ...(rec || { n: 0 }) };
  }));
  lastHistory = { at: now, value: days };
  return days;
}

export const handle = async event => {
  const method = event.httpMethod;
  if (method !== 'GET' && method !== 'HEAD') return json(405, { error: 'method_not_allowed' });
  if (memLimited(`health:${ipTag(event)}`, 60, 60_000)) return json(429, { error: 'rate_limited' });

  // ?history=1: the last 30 days of check counts for the status page.
  if (method === 'GET' && (event.queryStringParameters || {}).history) {
    return json(200, { ok: true, days: await history() }, { 'cache-control': 'public, max-age=300' });
  }

  const now = new Date().toISOString();
  const c = await checks();
  const ok = c.blob && c.email && c.payments;

  const secret = process.env.HEALTH_SECRET;
  const given = (event.headers || {})['x-health-secret'];
  if (c.blob && secret && given && safeEq(String(given), secret)) {
    try { await store().set('health:bot', JSON.stringify({ pinged: now })); } catch (e) { /* heartbeat is advisory */ }
  }

  const headers = {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, HEAD',
  };
  if (method === 'HEAD') {
    return { statusCode: ok ? 200 : 503, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers }, body: '' };
  }
  return json(ok ? 200 : 503, {
    status: ok ? 'ok' : 'degraded',
    timestamp: now,
    checks: c,
  }, headers);
};

export default serve(handle);
