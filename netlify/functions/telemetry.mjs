// POST /telemetry { product, version, event, error?, os?, arch? }
// anonymous crash and error reports from the client apps.
// no PII: no email, no key, no hwid, no ip. just product, version, event type,
// error message. stored in blobs; scheduled-cleanup removes days older than 7.
import { createHash } from 'node:crypto';
import { json, readBody, store, limited, overLimit, notify, serve, mdSafe } from '../lib/core.mjs';
import { ipTag } from '../lib/public.mjs';

// stored reports per day across everyone; past this, reports are accepted and dropped
const DAILY_CAP = 5000;
// crash alerts to #errors per hour across every product and error
const ALERTS_PER_HOUR = 12;

export const clean = (s, n = 200) => String(s == null ? '' : s).slice(0, n * 4)
  .replace(/[^\w .:\-\/\\()[\]{}=<>,;!?#@$%^&*+~`'"]/g, '').trim().slice(0, n);

export function entryOf(body) {
  const b = body && typeof body === 'object' ? body : {};
  return {
    product: clean(b.product, 20) || 'unknown',
    version: clean(b.version, 20) || 'unknown',
    event: clean(b.event, 40) || 'error',
    error: clean(b.error, 500) || null,
    os: clean(b.os, 40) || null,
    arch: clean(b.arch, 20) || null,
    at: Date.now(),
  };
}

export const handle = async event => {
  if (event.httpMethod !== 'POST') return json(405, { error: 'method_not_allowed' });
  // a report is a few hundred bytes; anything far bigger is not from the client
  if ((event.body || '').length > 8192) return json(413, { error: 'too_large' });

  if (await limited(`telemetry:${ipTag(event)}`, 30, 60_000)) return json(429, { error: 'rate_limited' });

  const entry = entryOf(readBody(event));
  const day = new Date().toISOString().slice(0, 10);

  // store under a time-partitioned key for easy cleanup. past the daily cap
  // nothing is written and nothing is alerted.
  if (await limited(`telemetry:day:${day}`, DAILY_CAP, 864e5)) return json(200, { ok: true });
  const id = `telemetry:${day}:${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try { await store().setJSON(id, entry); } catch (e) { /* best effort */ }

  /* alert on crashes: one per product, version and error per hour, so a crash
     loop on many pcs does not flood #errors. the error text is the caller's,
     so varying it made a new alert (and a new blob) every time: a global
     hourly cap bounds both. text is escaped for discord. */
  if (entry.event === 'crash' || entry.event === 'fatal') {
    const sig = createHash('sha256').update(`${entry.product}|${entry.version}|${(entry.error || '').slice(0, 60)}`).digest('hex').slice(0, 16);
    if (!(await overLimit('telemetry:alerts', ALERTS_PER_HOUR, 3_600_000))
      && !(await limited(`telemetry:alert:${sig}`, 1, 3_600_000))
      && !(await limited('telemetry:alerts', ALERTS_PER_HOUR, 3_600_000))) {
      await notify('CLIENT CRASH', [
        `product: ${mdSafe(entry.product)} v${mdSafe(entry.version)}`,
        `error: ${mdSafe(entry.error || 'none')}`,
        `os: ${mdSafe(entry.os || 'unknown')}`,
      ], 'error').catch(() => {});
    }
  }

  return json(200, { ok: true });
};

export default serve(handle);
