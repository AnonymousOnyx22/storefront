// backups: one snapshot of every durable record in the blob store, kept as
// gzipped json under backup:<stamp>, the last BACKUP_KEEP (default 30) kept.
// optional off-site copy to any s3-compatible bucket (aws, r2, b2, wasabi),
// signed with sigv4 by hand so there is no sdk. a failure alerts discord.
//
// restore never deletes anything and, unless forced, never writes over a
// record that changed since the snapshot. dry run is the default.
import { createHash, createHmac, randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { store, notify, pool } from './core.mjs';

// short-lived or derived records. everything else in the store is backed up,
// so a new durable prefix is covered without touching this file.
// artifact:* is the product build (binary, tens of mb): read as text it would
// be mangled, bloat every snapshot and a restore would write the mangled copy
// back. it is re-uploaded from the build with scripts/upload-artifact.mjs.
// admin-auth:* (console sessions, last used 2FA step) is never backed up or
// restored, so a revoked session or an older code step cannot come back.
// dl:* are 10 minute download tokens: never worth keeping.
export const SKIP = ['rl:', 'telemetry:', 'hits:', 'claim:', 'backup:', 'health:', 'widget:', 'artifact:', 'index:', 'admin-auth:', 'dl:'];
// records the code deletes once they are used: a restore that creates them
// again re-sends key emails (mailq:) and lists paid checkouts as pending
// (pay:), and a released discord claim (dbind:) would lock the key to the
// old account again. they are only created when the restore names their prefix.
export const CONSUMED = ['pay:', 'mailq:', 'dbind:'];
// the durable prefixes the code writes today, for tests and the report.
export const DURABLE = [
  'order:', 'order-k:', 'key:', 'keys:', 'pay:', 'fulfilled:', 'paidref:', 'cap:',
  'ref:', 'refkey:', 'refused:', 'reseller:', 'ticket:', 'transcript:', 'dticket:', 'manifest:',
  'changelog:', 'mailq:', 'reminded:', 'uptime:', 'rorder:', 'dbind:', 'banwave:',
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

async function listEntries(s, prefix = '') {
  const out = [];
  for await (const page of s.list({ prefix, paginate: true })) {
    for (const b of page.blobs || []) out.push({ key: b.key, etag: b.etag || null });
  }
  return out;
}
const listKeys = async (s, prefix = '') => (await listEntries(s, prefix)).map(b => b.key);

const prefixOf = k => (k.indexOf(':') > 0 ? k.slice(0, k.indexOf(':') + 1) : k);

/* incremental: a record whose etag matches the base snapshot (the last
   backup) is copied from it, so a night reads only what changed. when the
   time budget runs out, a changed record keeps its older copy (and old etag,
   so the next run reads it) and a new one is left out; the result says how
   many, and the next run picks them up. */
export async function snapshot(s = store(), now = Date.now(), { base = null, budgetMs = Infinity, deadline = null } = {}) {
  // deadline is absolute, so time spent on the list and the base counts too
  const stop = deadline != null ? deadline : Date.now() + budgetMs;
  const listed = (await listEntries(s)).filter(b => isDurable(b.key));
  const old = (base && base.data) || {};
  const oldTags = (base && base.etags) || {};
  const data = {}, etags = {};
  const todo = [];
  for (const b of listed) {
    if (!legacyReseller(b.key) && b.etag && oldTags[b.key] === b.etag && typeof old[b.key] === 'string') { data[b.key] = old[b.key]; etags[b.key] = b.etag; }
    else todo.push(b);
  }
  let stale = 0, missing = 0;
  // a read error fails the whole backup instead of quietly dropping a record
  await pool(todo, 16, async b => {
    // a record from before reseller tokens were hashed is always read and
    // converted: a raw-token key is never copied into a backup
    if (legacyReseller(b.key)) {
      const v = await s.get(b.key, { type: 'text', consistency: 'strong' });
      // the live hashed record, if read too, wins over a converted old copy
      const h = v == null ? null : hashedReseller(b.key.slice('reseller:'.length), v);
      if (h && !(h[0] in data)) data[h[0]] = h[1];
      return;
    }
    if (Date.now() >= stop) {
      if (typeof old[b.key] === 'string') { data[b.key] = old[b.key]; etags[b.key] = oldTags[b.key] || null; stale++; } else missing++;
      return;
    }
    const v = await s.get(b.key, { type: 'text', consistency: 'strong' });
    if (v != null) { data[b.key] = v; etags[b.key] = b.etag; }
  });
  const prefixes = {};
  for (const k of Object.keys(data)) prefixes[prefixOf(k)] = (prefixes[prefixOf(k)] || 0) + 1;
  return { version: 2, createdAt: new Date(now).toISOString(), count: Object.keys(data).length, prefixes, data, etags,
    read: todo.length - stale - missing, stale, missing };
}

export const encode = snap => gzipSync(Buffer.from(JSON.stringify(snap)));

/* off-site copies are sealed with aes-256-gcm when BACKUP_ENC_KEY (32 bytes,
   hex or base64) is set: SLB1 | iv(12) | ciphertext | tag(16). */
const SEALED = Buffer.from('SLB1');
export function encKey(env = process.env) {
  const raw = String(env.BACKUP_ENC_KEY || '').trim();
  if (!raw) return null;
  const k = /^[0-9a-f]{64}$/i.test(raw) ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64');
  if (k.length !== 32) throw new Error('BACKUP_ENC_KEY must be 32 bytes, as 64 hex characters or base64');
  return k;
}
export function seal(bytes, key) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([c.update(bytes), c.final()]);
  return Buffer.concat([SEALED, iv, body, c.getAuthTag()]);
}
export function unseal(buf, key) {
  const d = createDecipheriv('aes-256-gcm', key, buf.subarray(4, 16));
  d.setAuthTag(buf.subarray(buf.length - 16));
  return Buffer.concat([d.update(buf.subarray(16, buf.length - 16)), d.final()]);
}

/* bytes or text back to a v2 snapshot. v1 backups (orders, resellers,
   tickets arrays) are mapped to their record keys; an email record is
   only rebuilt from the first order seen for that email. */
export function decode(input) {
  let buf = Buffer.isBuffer(input) ? input : input instanceof ArrayBuffer ? Buffer.from(input) : Buffer.from(String(input));
  if (buf.subarray(0, 4).equals(SEALED)) {
    const k = encKey();
    if (!k) throw new Error('this backup is encrypted: set BACKUP_ENC_KEY');
    buf = unseal(buf, k);
  }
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
export async function putObject(cfg, objectKey, bytes, { timeoutMs = 10000 } = {}) {
  const u = new URL(cfg.endpoint);
  const basePath = u.pathname.replace(/\/+$/, '');
  const path = `${basePath}/${cfg.bucket}/${objectKey}`;
  const { headers } = signS3({ method: 'PUT', host: u.host, path, region: cfg.region, keyId: cfg.keyId, secret: cfg.secret, body: bytes,
    headers: { 'content-type': 'application/gzip' } });
  const url = `${u.protocol}//${u.host}/` + path.replace(/^\//, '').split('/').map(rfc3986).join('/');
  const r = await fetch(url, { method: 'PUT', headers, body: bytes, signal: AbortSignal.timeout(timeoutMs) });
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

/* the newest backup, as the base for an incremental snapshot. a broken one
   only means this run reads everything. */
async function lastBackup(s) {
  try {
    const all = await listBackups(s);
    return all.length ? await readBackup(all[all.length - 1], s) : null;
  } catch (e) { return null; }
}

/* which copies to prune. a complete scheduled copy counts toward
   BACKUP_KEEP. a cut run (-part) is only a step to the next complete copy:
   it goes once a newer complete copy exists, and at most 3 are kept. a
   console or /backup copy (-manual) never pushes out a nightly one: at most
   BACKUP_KEEP of them, none older than the oldest kept nightly one. */
export function pruneList(names, n = keep()) {
  const all = [...names].sort();
  const isPart = k => k.endsWith('-part');
  const isManual = k => k.endsWith('-manual');
  const full = all.filter(k => !isPart(k) && !isManual(k));
  const keptFull = full.slice(Math.max(0, full.length - n));
  const drop = new Set(full.slice(0, full.length - keptFull.length));
  const newestComplete = all.filter(k => !isPart(k)).pop();
  const parts = all.filter(isPart);
  parts.forEach((k, i) => { if ((newestComplete && k < newestComplete) || i < parts.length - 3) drop.add(k); });
  const manual = all.filter(isManual);
  const floor = keptFull.length >= n ? keptFull[0] : null;
  manual.forEach((k, i) => { if (i < manual.length - n || (floor && k < floor)) drop.add(k); });
  return all.filter(k => drop.has(k));
}

// the console and POST /backup run in a 10 s function, the jobs in 30 s
const SYNC_REASONS = new Set(['admin', 'manual']);
const SYNC_READ_MS = 3000;
const SYNC_END_MS = 8000;
const SCHEDULED_END_MS = 26_000;

/* take a snapshot, store it, prune old copies, copy off-site. never throws:
   problems come back in the result and go to the error webhook.
   budgetMs bounds the reads, counted from the start of the run (the store
   list and the base backup included), so the run ends inside the
   function's time limit; an incomplete snapshot is still saved as -part and
   the next run (scheduled-backup retries hourly) finishes it. health is
   written before the off-site copy, whose timeout ends inside the limit. */
export async function runBackup({ s = store(), now = Date.now(), reason = 'scheduled', budgetMs = Infinity, limitMs = null } = {}) {
  const t0 = Date.now();
  const sync = SYNC_REASONS.has(reason);
  const readMs = sync ? Math.min(budgetMs, SYNC_READ_MS) : budgetMs;
  const end = limitMs != null ? t0 + limitMs : sync ? t0 + SYNC_END_MS : Number.isFinite(budgetMs) ? t0 + SCHEDULED_END_MS : Infinity;
  const out = { ok: false, reason, at: new Date(now).toISOString() };
  const problems = [];
  let bytes = null;
  let prev = null;
  try { prev = JSON.parse((await s.get('health:backup', { type: 'text' })) || 'null'); } catch (e) { prev = null; }
  try {
    const snap = await snapshot(s, now, { base: await lastBackup(s), deadline: t0 + readMs });
    bytes = encode(snap);
    out.read = snap.read;
    out.incomplete = snap.stale + snap.missing;
    if (out.incomplete) problems.push(`snapshot: ${snap.missing} new and ${snap.stale} changed records not read in time, the next run continues`);
    // a random tail keeps two runs in the same millisecond apart. the kind
    // goes last, so BACKUP_KEEP counts complete scheduled copies only
    const kind = out.incomplete ? '-part' : sync ? '-manual' : '';
    out.name = `backup:${new Date(now).toISOString().replace(/[:.]/g, '-')}-${randomBytes(2).toString('hex')}${kind}`;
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
      const drop = pruneList(all);
      for (const k of drop) await s.delete(k);
      out.retained = all.length - drop.length;
    } catch (e) { problems.push(`prune: ${(e && e.message) || e}`); }
  }

  const writeHealth = async () => {
    try {
      // lastOk: the last complete snapshot; lastOffsite: the last copy that left
      // the store. scheduled-uptime alerts when either is older than 26 hours.
      const lastOk = out.ok && !out.incomplete ? out.at : (prev && prev.lastOk) || null;
      const lastOffsite = out.offsite === 'uploaded' ? out.at : (prev && prev.lastOffsite) || null;
      await s.set('health:backup', JSON.stringify({ ran: out.at, ok: out.ok && !problems.length, count: out.count || 0,
        incomplete: out.incomplete || 0, offsite: out.offsite || null, lastOk, lastOffsite, problems }));
    } catch (e) { /* health is advisory */ }
  };

  if (out.ok) {
    let cfg = null;
    try {
      cfg = s3Config();
      if (!cfg) {
        out.offsite = 'not configured';
        problems.push('offsite: not configured, every copy sits in the same store as the data (set BACKUP_S3_*)');
      }
    } catch (e) {
      out.offsite = 'failed';
      problems.push(`offsite: ${(e && e.message) || e}`);
    }
    if (cfg) {
      // a run cut off during the upload still leaves its health record
      out.offsite = 'pending';
      await writeHealth();
      const timeoutMs = Math.min(10000, end - Date.now());
      try {
        if (timeoutMs < 1000) {
          out.offsite = 'deferred';
          problems.push('offsite: no time left in this run for the upload, the next scheduled run copies it');
        } else {
          const key = encKey();
          if (!key) problems.push('offsite: the copy is not encrypted (set BACKUP_ENC_KEY)');
          await putObject(cfg, `slate/${out.name.slice('backup:'.length)}.json.gz${key ? '.enc' : ''}`, key ? seal(bytes, key) : bytes, { timeoutMs });
          out.offsite = 'uploaded';
        }
      } catch (e) {
        out.offsite = 'failed';
        problems.push(`offsite: ${(e && e.message) || e}`);
      }
    }
  }

  out.problems = problems;
  await writeHealth();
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
   record that changes between the compare and the write is left alone.
   a used-up record (CONSUMED) is not created again unless the prefix names
   it. keys go in sorted order, 100 at a time, until budgetMs runs out; next
   is the key to pass back as after to carry on, null once done. a snapshot
   from before reseller tokens were hashed has its reseller records restored
   hashed; a raw-token key is never written back. */
const CHUNK = 100;
export async function restore(snap, { s = store(), prefix = '', apply = false, force = false, sample = 50, after = '', budgetMs = Infinity } = {}) {
  const data = { ...((snap && snap.data) || {}) };
  for (const k of Object.keys(data).filter(legacyReseller)) {
    const h = hashedReseller(k.slice('reseller:'.length), data[k]);
    delete data[k];
    if (h && !(h[0] in data)) data[h[0]] = h[1];
  }
  // only text values: anything else in a tampered or broken file is not a record
  const all = Object.keys(data).filter(k => k.startsWith(prefix) && isDurable(k) && !legacyReseller(k) && typeof data[k] === 'string').sort();
  const keys = after ? all.filter(k => k > after) : all;
  const res = { apply, force, prefix, total: all.length, create: [], overwrite: [], keptNewer: [], changed: [], consumed: [], same: 0, written: 0, next: null };
  const named = p => prefix.startsWith(p);
  const stop = Date.now() + budgetMs;
  // a chunk is not started when the last one, taken again, would end past
  // the budget, so a call ends near its budget instead of a chunk after it
  let last = 0;
  for (let i = 0; i < keys.length; i += CHUNK) {
    if (i && Date.now() + last >= stop) { res.next = keys[i - 1]; break; }
    const t = Date.now();
    await restoreChunk(keys.slice(i, i + CHUNK), data, res, { s, apply, force, named });
    last = Date.now() - t;
  }
  const cut = a => ({ n: a.length, keys: a.sort().slice(0, sample) });
  return { ...res, create: cut(res.create), overwrite: cut(res.overwrite), keptNewer: cut(res.keptNewer), changed: cut(res.changed), consumed: cut(res.consumed) };
}

async function restoreChunk(keys, data, res, { s, apply, force, named }) {
  const writes = [];
  const seen = new Map();
  await pool(keys, 16, async k => {
    const want = data[k];
    const cur = await s.get(k, { type: 'text', consistency: 'strong' });
    seen.set(k, cur);
    if (cur == null && CONSUMED.some(p => k.startsWith(p) && !named(p))) { res.consumed.push(k); return; }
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
}
