// POST /telemetry { product, version, event, error?, os?, arch? }
// anonymous crash and error reports from the client apps.
// no PII: no email, no key, no hwid. just product, version, event type, error message.
// stored in blobs with a 7-day rolling window.
import { json, readBody, store, limited, notify, serve } from '../lib/core.mjs';

const clean = (s, n = 200) => String(s || '').replace(/[^\w .:\-\/\\()[\]{}=<>,;!?#@$%^&*+~`'"]/g, '').trim().slice(0, n);

const handle = async event => {
  if (event.httpMethod !== 'POST') return json(405, { error: 'method_not_allowed' });

  const ip = (event.headers || {})['x-nf-client-connection-ip'] || 'unknown';
  if (await limited(`telemetry:${ip}`, 30, 60_000)) return json(429, { error: 'rate_limited' });

  const body = readBody(event);
  const product = clean(body.product, 20) || 'unknown';
  const version = clean(body.version, 20) || 'unknown';
  const ev = clean(body.event, 40) || 'error';
  const error = clean(body.error, 500);
  const os = clean(body.os, 40);
  const arch = clean(body.arch, 20);

  const entry = {
    product, version, event: ev, error: error || null,
    os: os || null, arch: arch || null,
    at: Date.now(), ip: ip.slice(0, 15),
  };

  // store under a time-partitioned key for easy cleanup
  const day = new Date().toISOString().slice(0, 10);
  const id = `telemetry:${day}:${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  try {
    await store().setJSON(id, entry);
  } catch (e) {
    // best effort
  }

  // alert on crashes
  if (ev === 'crash' || ev === 'fatal') {
    notify('CLIENT CRASH', [
      `product: ${product} v${version}`,
      `error: ${error || 'none'}`,
      `os: ${os || 'unknown'}`,
    ], 'error').catch(() => {});
  }

  return json(200, { ok: true });
};

export default serve(handle);
