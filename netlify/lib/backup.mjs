// backups: one snapshot of every durable record in the blob store, kept as
// gzipped json under backup:<stamp>, the last BACKUP_KEEP (default 30) kept.
// optional off-site copy to any s3-compatible bucket (aws, r2, b2, wasabi),
// signed with sigv4 by hand so there is no sdk. a failure alerts discord.
//
// restore never deletes anything and, unless forced, never writes over a
// record that changed since the snapshot. dry run is the default.
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { store, notify } from './core.mjs';

// short-lived or derived records. everything else in the store is backed up,
// so a new durable prefix is covered without touching this file.
// artifact:* is the product build (binary, tens of mb): read as text it would
// be mangled, bloat every snapshot and a restore would write the mangled copy
// back. it is re-uploaded from the build with scripts/upload-artifact.mjs.
export const SKIP = ['rl:', 'telemetry:', 'hits:', 'claim:', 'backup:', 'health:', 'widget:', 'artifact:'];
// the durable prefixes the code writes today, for tests and the report.
export const DURABLE = [
  'order:', 'order-k:', 'key:', 'keys:', 'pay:', 'fulfilled:', 'paidref:', 'cap:',
  'ref:', 'refkey:', 'refused:', 'reseller:', 'ticket:', 'transcript:', 'dticket:', 'manifest:',
  'changelog:', 'mailq:', 'reminded:', 'uptime:', 'rorder:',
];
export const isDurable = k => typeof k === 'string' && !SKIP.some(p => k.startsWith(p));

/* a reseller record from before tokens were hashed sits under the raw token.
   a backup only ever carries the hashed form (reseller:h:<sha256>, no token
   field), and a restore never writes a raw-token key back. */
const legacyReseller = k => k.startsWith('reseller:') && !k.startsWith('reseller:h:');
function hashedReseller(token, text) {
  try {
    const r = typeof text === 'string' ? JSON.parse(text) : text;
    if (!r || typeof r !== 'object' || r.token !== token) return null;
    const hash = createHash('sha256').update(token).digest('hex');
    const { token: _t, ...rest } = r;
    return [`reseller:h:${hash}`, JSON.stringify({ ...rest, id: rest.id || hash.slice(0, 16) })];
  } catch { return null; }
}

const keep = () => Math.min(Math.max(parseInt(process.env.BACKUP_KEEP, 10) || 30, 1), 365);

// run fn over items, n at a time
async function pool(items, n, fn) {
  let i = 0;
  const work = async () => { while (i < items.length) { const x = items[i++]; await fn(x); } };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, work));
}

async function listKeys(s, prefix = '') {
  const out = [];
  for await (const page of s.list({ prefix, paginate: true })) {
    for (const b of page.blobs || []) out.push(b.key);
  }
  return out;
}

const prefixOf = k => (k.indexOf(':') > 0 ? k.slice(0, k.indexOf(':') + 1) : k);

export async function snapshot(s = store(), now = Date.now()) {
  const keys = (await listKeys(s)).filter(isDurable);
  const data = {};
  // a read error fails the whole backup instead of quietly dropping a record
  await pool(keys, 16, async k => {
    const v = await s.get(k, { type: 'text', consistency: 'strong' });
    if (v == null) return;
    if (!legacyReseller(k)) { data[k] = v; return; }
    // the live hashed record, if read too, wins over a converted old copy
    const h = hashedReseller(k.slice('reseller:'.length), v);
    if (h && !(h[0] in data)) data[h[0]] = h[1];
  });
  const prefixes = {};
  for (const k of Object.keys(data)) prefixes[prefixOf(k)] = (prefixes[prefixOf(k)] || 0) + 1;
  return { version: 2, createdAt: new Date(now).toISOString(), count: Object.keys(data).length, prefixes, data };
}

export const encode = snap => gzipSync(Buffer.from(JSON.stringify(snap)));

/* bytes or text back to a v2 snapshot. v1 backups (orders, resellers,
   tickets arrays) are mapped to their record keys; an email record is
   only rebuilt from the first order seen for that email. */
export function decode(input) {
  let buf = Buffer.isBuffer(input) ? input : input instanceof ArrayBuffer ? Buffer.from(input) : Buffer.from(String(input));
  if (buf[0] === 0x1f && buf[1] === 0x8b) buf = gunzipSync(buf);
  const snap = JSON.parse(buf.toString('utf8'));
  if (snap && snap.version === 2 && snap.data && typeof snap.data === 'object') return snap;
  if (!snap || !Array.isArray(snap.orders)) throw new Error('not a backup');
  const data = {};
  for (const o of snap.orders) {
    if (!o || !o.key) continue;
    data[`order-k:${o.key}`] = JSON.stringify(o);
    if (o.email) {
      data[`key:${o.key}`] = o.email;
      if (!data[`order:${o.email}`]) data[`order:${o.email}`] = JSON.stringify(o);
    }
  }
  for (const r of snap.resellers || []) {
    const h = r && typeof r.token === 'string' ? hashedReseller(r.token, r) : null;
    if (h) data[h[0]] = h[1];
  }
  for (const t of snap.tickets || []) if (t && t.id) data[`ticket:${t.id}`] = JSON.stringify(t);
  return { version: 2, createdAt: snap.timestamp || snap.exportedAt || null, count: Object.keys(data).length, legacy: 1, data };
}

/* ---------- s3 sigv4 ---------- */
const sha256hex = b => createHash('sha256').update(b).digest('hex');
const hmac = (k, s) => createHmac('sha256', k).update(s).digest();
const rfc3986 = s => encodeURIComponent(s).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());

/* returns the headers to send (host is set by fetch itself). extra headers
   are signed too. path is the raw object path, encoded here once. */
export function signS3({ method = 'PUT', host, path, region, keyId, secret, body = '', headers = {}, now = new Date(), service = 's3' }) {
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const day = amzDate.slice(0, 8);
  const payloadHash = sha256hex(body);
  const all = { ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v).trim()])),
    host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate };
  const names = Object.keys(all).sort();
  const canonPath = '/' + String(path).replace(/^\//, '').split('/').map(seg => rfc3986(seg)).join('/');
  const canonical = [method, canonPath, '', names.map(n => `${n}:${all[n]}\n`).join(''), names.join(';'), payloadHash].join('\n');
  const scope = `${day}/${region}/${service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256hex(canonical)].join('\n');
  const kSign = hmac(hmac(hmac(hmac(`AWS4${secret}`, day), region), service), 'aws4_request');
  const signature = createHmac('sha256', kSign).update(toSign).digest('hex');
  const out = { ...all };
  delete out.host;
  out.authorization = `AWS4-HMAC-SHA256 Credential=${keyId}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}`;
  return { headers: out, signature, canonical };
}

export function s3Config(env = process.env) {
  const cfg = {
    endpoint: String(env.BACKUP_S3_ENDPOINT || '').replace(/\/+$/, ''),
    bucket: env.BACKUP_S3_BUCKET || '',
    keyId: env.BACKUP_S3_KEY_ID || '',
    secret: env.BACKUP_S3_SECRET || '',
    region: env.BACKUP_S3_REGION || 'us-east-1',
  };
  const set = [cfg.endpoint, cfg.bucket, cfg.keyId, cfg.secret].filter(Boolean).length;
  if (set === 0) return null;
  if (set < 4) throw new Error('BACKUP_S3_* is only partly set: need endpoint, bucket, key id and secret');
  if (!/^https:\/\//.test(cfg.endpoint)) throw new Error('BACKUP_S3_ENDPOINT must be https');
  return cfg;
}

// path-style put, works on aws, r2, b2 and minio alike
export async function putObject(cfg, objectKey, bytes) {
  const u = new URL(cfg.endpoint);
  const basePath = u.pathname.replace(/\/+$/, '');
  const path = `${basePath}/${cfg.bucket}/${objectKey}`;
  const { headers } = signS3({ method: 'PUT', host: u.host, path, region: cfg.region, keyId: cfg.keyId, secret: cfg.secret, body: bytes,
    headers: { 'content-type': 'application/gzip' } });
  const url = `${u.protocol}//${u.host}/` + path.replace(/^\//, '').split('/').map(rfc3986).join('/');
  const r = await fetch(url, { method: 'PUT', headers, body: bytes, signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error(`s3 put ${r.status}: ${(await r.text().catch(() => '')).slice(0, 200)}`);
  return { key: objectKey, bytes: bytes.length };
}

/* ---------- run ---------- */
const toAb = b => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);

export async function listBackups(s = store()) {
  return (await listKeys(s, 'backup:')).sort();
}

export async function readBackup(name, s = store()) {
  if (!/^backup:[\w.\-]+$/.test(String(name))) throw Object.assign(new Error('bad_backup_name'), { code: 'bad_backup_name' });
  const ab = await s.get(name, { type: 'arrayBuffer', consistency: 'strong' });
  if (!ab) throw Object.assign(new Error('no_backup'), { code: 'no_backup' });
  return decode(Buffer.from(ab));
}

/* take a snapshot, store it, prune old copies, copy off-site. never throws:
   problems come back in the result and go to the error webhook. */
export async function runBackup({ s = store(), now = Date.now(), reason = 'scheduled' } = {}) {
  const out = { ok: false, reason, at: new Date(now).toISOString() };
  const problems = [];
  let bytes = null;
  try {
    const snap = await snapshot(s, now);
    bytes = encode(snap);
    // a random tail keeps two runs in the same millisecond apart
    out.name = `backup:${new Date(now).toISOString().replace(/[:.]/g, '-')}-${randomBytes(2).toString('hex')}`;
    await s.set(out.name, toAb(bytes));
    out.count = snap.count;
    out.prefixes = snap.prefixes;
    out.bytes = bytes.length;
    out.ok = true;
  } catch (e) {
    problems.push(`snapshot: ${(e && e.message) || e}`);
  }

  if (out.ok) {
    try {
      const all = await listBackups(s);
      const drop = all.slice(0, Math.max(0, all.length - keep()));
      for (const k of drop) await s.delete(k);
      out.retained = all.length - drop.length;
    } catch (e) { problems.push(`prune: ${(e && e.message) || e}`); }

    try {
      const cfg = s3Config();
      if (!cfg) out.offsite = 'not configured';
      else {
        await putObject(cfg, `slate/${out.name.slice('backup:'.length)}.json.gz`, bytes);
        out.offsite = 'uploaded';
      }
    } catch (e) {
      out.offsite = 'failed';
      problems.push(`offsite: ${(e && e.message) || e}`);
    }
  }

  out.problems = problems;
  try {
    await s.set('health:backup', JSON.stringify({ ran: out.at, ok: out.ok && !problems.length, count: out.count || 0, offsite: out.offsite || null, problems }));
  } catch (e) { /* health is advisory */ }
  if (problems.length) {
    await notify('BACKUP PROBLEM', [`run: ${reason}`, ...problems.map(p => String(p).slice(0, 300)),
      out.ok ? 'the in-store copy was saved' : 'no backup was saved this run'], 'error').catch(() => {});
  }
  return out;
}

/* ---------- restore ---------- */
const lastAt = v => {
  let m = 0;
  for (const f of ['at', 'updatedAt', 'created', 'closedAt', 'revokedAt', 'lastOrder', 'lastReset']) {
    if (typeof v[f] === 'number' && v[f] > m) m = v[f];
  }
  if (Array.isArray(v.history) && v.history[0] && typeof v.history[0].at === 'number') m = Math.max(m, v.history[0].at);
  for (const list of [v.credits, v.purchases]) {
    const last = Array.isArray(list) && list[list.length - 1];
    if (last) m = Math.max(m, Number(last.at || last.date) || 0);
  }
  // started is when the paid time is counted from, not when the record
  // changed: a renewal onto a longer tier puts it in the future, which would
  // make an old copy look newer than a later edit. only a last resort.
  if (!m && typeof v.started === 'number') m = v.started;
  return m;
};
// newest time a record carries, or null for plain text and bare values
export function stampOf(text) {
  try {
    const v = JSON.parse(text);
    if (v && typeof v === 'object' && !Array.isArray(v)) return lastAt(v) || null;
  } catch {}
  return null;
}

/* compares a snapshot with the live store. a record missing now is created;
   one the snapshot shows as newer is overwritten; one that changed since
   (or cannot be dated) is kept unless force. nothing is ever deleted. a
   record that changes between the compare and the write is left alone. */
export async function restore(snap, { s = store(), prefix = '', apply = false, force = false, sample = 50 } = {}) {
  const data = { ...((snap && snap.data) || {}) };
  // a snapshot from before tokens were hashed: its reseller records go back hashed
  for (const k of Object.keys(data).filter(legacyReseller)) {
    const h = hashedReseller(k.slice('reseller:'.length), data[k]);
    delete data[k];
    if (h && !(h[0] in data)) data[h[0]] = h[1];
  }
  // only text values: anything else in a tampered or broken file is not a record
  const keys = Object.keys(data).filter(k => k.startsWith(prefix) && isDurable(k) && !legacyReseller(k) && typeof data[k] === 'string').sort();
  const res = { apply, force, prefix, total: keys.length, create: [], overwrite: [], keptNewer: [], changed: [], same: 0, written: 0 };
  const writes = [];
  const seen = new Map();
  await pool(keys, 16, async k => {
    const want = data[k];
    const cur = await s.get(k, { type: 'text', consistency: 'strong' });
    seen.set(k, cur);
    if (cur == null) { res.create.push(k); writes.push(k); return; }
    if (cur === want) { res.same++; return; }
    const a = stampOf(want), b = stampOf(cur);
    if (force || (a != null && b != null && a > b)) { res.overwrite.push(k); writes.push(k); return; }
    res.keptNewer.push(k);
  });
  if (apply) {
    await pool(writes, 8, async k => {
      // a live write since the compare wins over the backup
      const now = await s.get(k, { type: 'text', consistency: 'strong' });
      if (now !== seen.get(k)) { res.changed.push(k); return; }
      await s.set(k, data[k]);
      res.written++;
    });
  }
  const cut = a => ({ n: a.length, keys: a.sort().slice(0, sample) });
  return { ...res, create: cut(res.create), overwrite: cut(res.overwrite), keptNewer: cut(res.keptNewer), changed: cut(res.changed) };
}
