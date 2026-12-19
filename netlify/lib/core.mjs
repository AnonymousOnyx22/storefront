// slate order core: key issuance, blob store, email, payment helpers.
// shared by every function under netlify/functions. keep it dependency free
// apart from @netlify/blobs (declared in storefront/package.json).

import { randomBytes, createHmac, createHash, timingSafeEqual } from 'node:crypto';
import { getStore } from '@netlify/blobs';
// every outside call gets a 15 second limit, so a hung provider cannot stall a function.
const fetch = (url, opts = {}) => globalThis.fetch(url, { signal: AbortSignal.timeout(15000), ...opts });

// product registry: add a new game by adding an entry here and tiers below.
// the checkout and admin UIs read this to build product selectors.
export const PRODUCTS = {
  onyx:   { name: 'Onyx',   game: 'Rust', type: 'HWID Spoofer',       active: true },
  flint:  { name: 'Flint',  game: 'Rust', type: 'Recoil Scripts',     active: true },
  bundle: { name: 'Bundle', game: 'Rust', type: 'Onyx + Flint',       active: true },
  basalt: { name: 'Basalt', game: 'Rust', type: 'External ESP/Aimbot', active: false },
};

export const DURATIONS = ['day', 'week', 'month', 'life'];

export const TIERS = {
  // onyx (hwid spoofer)
  day:     { label: '1 day',     price: 6.99,  days: 1,    resets: Infinity, product: 'onyx' },
  week:    { label: '7 days',    price: 14.99, days: 7,    resets: Infinity, product: 'onyx' },
  month:   { label: '30 days',   price: 29.99, days: 30,   resets: Infinity, product: 'onyx' },
  life:    { label: 'permanent', price: 69.99, days: null, resets: Infinity, product: 'onyx' },
  // retired: kept only so old records and admin history still resolve.
  quarter: { label: '90 days',   price: 59.99, days: 90,   resets: Infinity, retired: true, product: 'onyx' },
  once:    { label: 'one-time spoof', price: 12, days: null, resets: 0, retired: true, product: 'onyx' },
  // flint (recoil scripts)
  'flint-day':     { label: '1 day',     price: 6.99,  days: 1,    resets: Infinity, product: 'flint' },
  'flint-week':    { label: '7 days',    price: 14.99, days: 7,    resets: Infinity, product: 'flint' },
  'flint-month':   { label: '30 days',   price: 29.99, days: 30,   resets: Infinity, product: 'flint' },
  'flint-life':    { label: 'permanent', price: 69.99, days: null, resets: Infinity, product: 'flint' },
  // bundles: onyx + flint at 20% off combined price. issues two keys.
  'bundle-day':    { label: '1 day bundle',     price: 11.18, days: 1,    resets: Infinity, product: 'bundle', bundle: ['day', 'flint-day'] },
  'bundle-week':   { label: '7 day bundle',     price: 23.98, days: 7,    resets: Infinity, product: 'bundle', bundle: ['week', 'flint-week'] },
  'bundle-month':  { label: '30 day bundle',    price: 47.98, days: 30,   resets: Infinity, product: 'bundle', bundle: ['month', 'flint-month'] },
  'bundle-life':   { label: 'permanent bundle', price: 111.98, days: null, resets: Infinity, product: 'bundle', bundle: ['life', 'flint-life'] },
  // retired: kept only so old records and admin history still resolve.
  'basalt-day':     { label: '1 day',     price: 9.99,  days: 1,    resets: Infinity, retired: true, product: 'basalt' },
  'basalt-week':    { label: '7 days',    price: 24.99, days: 7,    resets: Infinity, retired: true, product: 'basalt' },
  'basalt-month':   { label: '30 days',   price: 44.99, days: 30,   resets: Infinity, retired: true, product: 'basalt' },
  'basalt-quarter': { label: '90 days',   price: 89.99, days: 90,   resets: Infinity, retired: true, product: 'basalt' },
  'basalt-life':    { label: 'permanent', price: 149.99, days: null, resets: Infinity, retired: true, product: 'basalt' },
};

export function tiersFor(product) {
  return Object.entries(TIERS)
    .filter(([, t]) => t.product === product && !t.retired)
    .map(([id, t]) => ({ id, ...t }));
}

export function activeProducts() {
  return Object.entries(PRODUCTS).filter(([, p]) => p.active).map(([id, p]) => ({ id, ...p }));
}

const DAY = 864e5;
const ABC = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

// the functions runtime exposes a global `Netlify.env` that shadows process.env
// inside @netlify/blobs, and on this runtime that view does not carry the blob
// context, so getStore() cannot find its credentials. decode the context from
// process.env ourselves and hand it over.
function blobContext() {
  const raw = process.env.NETLIFY_BLOBS_CONTEXT;
  if (!raw) return null;
  try {
    return JSON.parse(Buffer.from(raw, 'base64').toString('utf8'));
  } catch {
    return null;
  }
}

// netlify's v1 handler shim runs the function with NETLIFY_* stripped out of
// process.env, and the blob context is one of them. a v2 function (default
// export) keeps the full environment. this adapts a v1-style handler into a v2
// entry so the handlers stay plain objects and still get their credentials.
/* no endpoint takes more than a few kb: refuse anything bigger before
   parsing it, so a huge body cannot burn function time or memory. */
const MAX_BODY = 64 * 1024;
const tooLarge = () => new Response(JSON.stringify({ error: 'too_large' }), {
  status: 413,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});

/* read the body but stop at the cap, so a chunked upload with no
   content-length cannot make the function buffer megabytes first. */
async function readCapped(request) {
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > MAX_BODY) { reader.cancel().catch(() => {}); return null; }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString('utf8');
}

/* the json endpoints this site's pages call opt in with { browser: true }.
   a third-party page can only post text/plain, form or multipart bodies
   without a cors preflight, and no function answers one, so requiring
   application/json stops it posting through visitors' browsers. a foreign
   Origin is refused too; no Origin (curl, the apps) passes. */
const guardFail = (status, error) => new Response(JSON.stringify({ error }), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});
const ownOrigins = () => new Set([siteUrl(), process.env.URL, process.env.DEPLOY_PRIME_URL, process.env.DEPLOY_URL]
  .filter(Boolean).map(u => { try { return new URL(u).origin; } catch { return null; } }).filter(Boolean));
function browserGuard(request) {
  const type = String(request.headers.get('content-type') || '').toLowerCase();
  if (!type.startsWith('application/json')) return guardFail(415, 'json_required');
  const origin = request.headers.get('origin');
  if (origin === null) return null;
  const local = (process.env.CONTEXT === 'dev' || process.env.CONTEXT === 'local')
    && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
  return local || ownOrigins().has(origin) ? null : guardFail(403, 'bad_origin');
}

export const serve = (handler, { browser = false } = {}) => async (request, context) => {
  const url = new URL(request.url);
  const method = request.method.toUpperCase();
  if (browser && method === 'POST') {
    const no = browserGuard(request);
    if (no) return no;
  }
  const declared = Number(request.headers.get('content-length') || 0);
  if (declared > MAX_BODY) return tooLarge();
  const body = method === 'GET' || method === 'HEAD' ? '' : await readCapped(request);
  if (body === null) return tooLarge();
  const event = {
    httpMethod: method,
    path: url.pathname,
    rawUrl: request.url,
    rawQuery: url.search.replace(/^\?/, ''),
    queryStringParameters: Object.fromEntries(url.searchParams),
    multiValueQueryStringParameters: {},
    headers: Object.fromEntries(request.headers),
    body,
    isBase64Encoded: false,
  };
  let result;
  try {
    result = await handler(event, context);
  } catch (e) {
    console.error('serve: unhandled', e);
    return new Response(JSON.stringify({ error: 'internal' }), {
      status: 500,
      headers: { 'content-type': 'application/json; charset=utf-8' },
    });
  }
  if (result instanceof Response) return result;
  const { statusCode = 200, headers = {}, body: out = '', isBase64Encoded = false } = result || {};
  const payload = isBase64Encoded ? Buffer.from(out, 'base64') : out;
  return new Response(payload, { status: statusCode, headers });
};

export const store = () => {
  const ctx = blobContext();
  if (!ctx?.siteID || !ctx?.token) return getStore('slate');
  return getStore({
    name: 'slate',
    siteID: ctx.siteID,
    token: ctx.token,
    ...(ctx.edgeURL ? { edgeURL: ctx.edgeURL } : {}),
    ...(ctx.uncachedEdgeURL ? { uncachedEdgeURL: ctx.uncachedEdgeURL } : {}),
  });
};

export function json(statusCode, body, extra = {}) {
  return {
    statusCode,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra },
    body: JSON.stringify(body),
  };
}

/* a request body as a plain object. junk, or json that is not an object
   (null, 1, "x", []), comes back as {} so a handler never reads a property
   off null. badJson() tells a handler to answer 400 instead. */
function parseBody(event) {
  if (!event || !event.body) return { ok: true, body: {} };
  const raw = event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body;
  let v;
  try { v = JSON.parse(raw); } catch (e) { return { ok: false, body: {} }; }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return { ok: false, body: {} };
  return { ok: true, body: v };
}
export function readBody(event) { return parseBody(event).body; }
export const badJson = event => !parseBody(event).ok;

/* strict on purpose: emails become blob keys and show up in the admin panel,
   discord and outgoing mail, so anything outside plain address characters is
   refused here rather than escaped later. */
export const isEmail = s => typeof s === 'string' && s.length <= 254
  && /^[a-z0-9._%+'-]{1,64}@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,24}$/i.test(s);
/* one person, one identity: strips +tags and, for gmail, dots, so an alias
   cannot be used to refer or gift yourself. only used for comparisons. */
export const canonEmail = s => {
  const e = normEmail(s);
  const at = e.lastIndexOf('@');
  if (at < 1) return e;
  let local = e.slice(0, at).split('+')[0];
  let domain = e.slice(at + 1);
  if (domain === 'googlemail.com') domain = 'gmail.com';
  if (domain === 'gmail.com') local = local.replace(/\./g, '');
  return `${local}@${domain}`;
};
/* own-property lookup: TIERS['__proto__'] or TIERS['constructor'] must never
   resolve to something truthy. use this for every tier id that came from a
   request. */
export const tierOf = id => (typeof id === 'string' && Object.hasOwn(TIERS, id) ? TIERS[id] : null);
/* flint is still in development, so flint and bundle tiers stay off sale
   until FLINT_ON_SALE=1 is set. old flint records still resolve. */
export const onSale = t => Boolean(t && !t.retired
  && ((t.product !== 'flint' && t.product !== 'bundle') || process.env.FLINT_ON_SALE === '1'));
export const sellableTier = id => { const t = tierOf(id); return onSale(t) ? t : null; };
/* the last 4 characters only: full keys never go to discord or logs. */
/* customer text going into a discord embed: escape markdown so it cannot
   fake a link, heading or bold alert line. */
export const mdSafe = v => String(v == null ? '' : v).replace(/([\\`*_~|>\[\]()#])/g, '\\$1');
export const maskKey = k => { const s = String(k || ''); return s.length > 4 ? `SLT-****-****-****-${s.slice(-4)}` : '****'; };
/* first letter and the domain only, for discord and logs. */
export const maskEmail = e => {
  const s = String(e || '');
  const at = s.lastIndexOf('@');
  return at < 1 ? '***' : `${s[0]}***${s.slice(at)}`;
};
export const normEmail = s => String(s || '').trim().toLowerCase();
export const normKey = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^SLT/, '').slice(0, 16)
  .replace(/(.{4})(?=.)/g, '$1-').replace(/^/, 'SLT-');
export const isKey = s => /^SLT(-\w{4}){4}$/.test(s);
/* one canonical machine fingerprint for every path that stores or compares
   one (activate.mjs, admin tools), so a bound key always matches the
   machine that bound it. */
export const normHwid = s => String(s || '').replace(/[^\w .:\-]/g, '').trim().toLowerCase().slice(0, 64);
/* the machine display name travels the same way as the fingerprint: same
   charset, same length cap. */
export const normMachineName = s => String(s || '').replace(/[^\w .:\-]/g, '').trim().slice(0, 32);

function newKey() {
  const b = randomBytes(16);
  let body = '';
  for (let i = 0; i < 16; i++) body += ABC[b[i] % ABC.length];
  return ['SLT', body.slice(0, 4), body.slice(4, 8), body.slice(8, 12), body.slice(12, 16)].join('-');
}

export const orderId = email => `order:${email}`;
export const orderKeyId = key => `order-k:${key}`;
export const keyId = key => `key:${key}`;

/* the site's own origin, for links that go inside email. netlify sets URL,
   but SLATE_SITE_URL wins so a custom domain is never at the mercy of a
   deploy preview url. */
export const siteUrl = () =>
  (process.env.SLATE_SITE_URL || process.env.URL || 'https://useslate.net').replace(/\/$/, '');

/* gated download: the link in the key email carries the key itself (the
   email already holds it); revocation and expiry close the link too. the my
   key page uses a short-lived token instead, so the key stays out of urls. */
export const downloadUrl = key =>
  `${siteUrl()}/.netlify/functions/download?key=${encodeURIComponent(key)}`;

// dl:<token> -> { key, at }, valid for DL_TTL; download.mjs still checks the key
export const DL_TTL = 10 * 60e3;
export async function issueDownloadToken(key) {
  const t = randomBytes(18).toString('base64url');
  await store().setJSON(`dl:${t}`, { key, at: Date.now() });
  return `/.netlify/functions/download?t=${t}`;
}
export async function redeemDownloadToken(t) {
  if (!/^[A-Za-z0-9_-]{24}$/.test(String(t || ''))) return null;
  const rec = await store().get(`dl:${t}`, { type: 'json', consistency: 'strong' });
  return rec && rec.key && Date.now() - Number(rec.at) <= DL_TTL ? rec.key : null;
}

/* ---------- optional out-of-band notifications ----------
   one webhook per feed, all optional, no bot and no gateway:
     DISCORD_WEBHOOK_SALES      #sales     a key was issued
     DISCORD_WEBHOOK_TICKETS    #tickets   a buyer opened a ticket
     DISCORD_WEBHOOK_ERRORS     #errors    failures, refunds, disputes
     DISCORD_WEBHOOK_CHANGELOG  public     release notes
   DISCORD_WEBHOOK_URL is the public announcements hook, so it is only ever a
   fallback for release notes. private feeds fall back to each other, never
   to a public channel. */
export const webhookFor = level => {
  const e = process.env;
  if (level === 'release') return e.DISCORD_WEBHOOK_CHANGELOG || e.DISCORD_WEBHOOK_URL || '';
  if (level === 'sale') return e.DISCORD_WEBHOOK_SALES || e.DISCORD_WEBHOOK_ERRORS || '';
  if (level === 'error') return e.DISCORD_WEBHOOK_ERRORS || e.DISCORD_WEBHOOK_SALES || e.DISCORD_WEBHOOK_TICKETS || '';
  return e.DISCORD_WEBHOOK_TICKETS || e.DISCORD_WEBHOOK_ERRORS || '';
};

export async function notify(title, lines = [], level = 'info', fields = []) {
  const hook = webhookFor(level);
  if (!hook) return { sent: false, reason: 'no discord webhook set' };
  const color = level === 'sale' ? 0xffffff : level === 'error' ? 0xff0000 : level === 'warn' ? 0xc0464f : 0x8c8c8c;
  const embed = {
    title: String(title).slice(0, 240),
    color,
    timestamp: new Date().toISOString(),
  };
  if (fields.length) {
    embed.fields = fields.slice(0, 25).map(f => ({
      name: String(f.name).slice(0, 256),
      value: String(f.value).slice(0, 1024),
      inline: f.inline !== false,
    }));
  }
  const desc = lines.filter(Boolean).map(l => String(l).slice(0, 900)).join('\n').slice(0, 3800);
  if (desc) embed.description = desc;
  try {
    const r = await fetch(hook, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'Slate', avatar_url: 'https://useslate.net/assets/og.svg', embeds: [embed], allowed_mentions: { parse: [] } }),
    });
    return { sent: r.ok, reason: r.ok ? null : `discord ${r.status}` };
  } catch (e) {
    return { sent: false, reason: String((e && e.message) || e) };
  }
}

export async function notifyRelease(version, changes = []) {
  const lines = changes.map(c => `\`${c.startsWith('+') || c.startsWith('-') ? c : '+ ' + c}\``);
  return notify(`v${version}`, lines, 'release');
}

/* pending payments: the checkout function writes one when it hands the buyer to
   a processor, the webhook reads it back to learn who paid for what. keyed by
   the order reference the processor echoes, so no email ever rides in a url. */
export const payId = (provider, ref) => `pay:${provider}:${ref}`;

export async function putPending(provider, ref, data) {
  await store().setJSON(payId(provider, ref), { ...data, at: Date.now() }, { consistency: 'strong' });
}

export async function takePending(provider, ref) {
  const id = payId(provider, ref);
  try {
    const rec = await store().get(id, { type: 'json', consistency: 'strong' });
    if (rec) await store().delete(id);
    return rec;
  } catch (e) { return null; }
}

/* fulfillment is one-shot per processor reference. the pending record is
   consumed on the first callback; a retried or replayed delivery (same
   signature, pending already gone) must be recognised as a duplicate and must
   not re-issue, re-clock the licence, or double-count the sale. */
/* read the pending order without consuming it. the webhook drops it only
   after the key is issued and the reference is marked fulfilled, so a crash
   halfway leaves the order in place for the processor's retry. */
export async function peekPending(provider, ref) {
  try { return await readPending(provider, ref); }
  catch (e) { return null; }
}
/* same read, but a store error throws, so the webhook answers 5xx and the
   processor retries instead of the order being written off as unknown. */
export async function readPending(provider, ref) {
  return store().get(payId(provider, ref), { type: 'json', consistency: 'strong' });
}
export async function dropPending(provider, ref) {
  try { await store().delete(payId(provider, ref)); } catch (e) { /* the fulfilled marker already blocks a replay */ }
}

/* a lock is one blob holding a random token. taking it is a real
   compare-and-set: onlyIfNew when there is none, onlyIfMatch on the etag of
   a released one or one older than ttl (its holder died), so of two takers
   exactly one wins. ttl must stay above the longest function run (26 s
   sync, 30 s scheduled). letting go is also a compare-and-set, and only of
   our own token, so a holder that overran never drops its successor's lock.
   needs @netlify/blobs 11: a client that reports no write result cannot
   lock, so this throws no_cas instead of guessing. written with set() and a
   string because @netlify/blobs 10.0.0 drops the condition on setJSON. */
const CLAIM_TTL = 120_000;
let casWarned = false;
export async function takeLock(id, ttl = CLAIM_TTL) {
  const s = store();
  const token = randomBytes(12).toString('hex');
  const r = await s.getWithMetadata(id, { type: 'json', consistency: 'strong' });
  const cur = r && r.data;
  if (cur && !cur.released && Date.now() - Number(cur.at || 0) < ttl) return null;
  if (cur && !r.etag) return null;
  const w = await s.set(id, JSON.stringify({ token, at: Date.now() }), cur ? { onlyIfMatch: r.etag } : { onlyIfNew: true });
  if (!w || typeof w.modified !== 'boolean') {
    if (!casWarned) {
      casWarned = true;
      notify('LOCKS REFUSED', ['the deployed @netlify/blobs has no conditional writes, so every lock is refused. deploy with @netlify/blobs 11.'], 'error').catch(() => {});
    }
    throw Object.assign(new Error('blobs client has no conditional writes'), { code: 'no_cas' });
  }
  return w.modified ? token : null;
}
export async function dropLock(id, token) {
  if (!token) return;
  const s = store();
  const r = await s.getWithMetadata(id, { type: 'json', consistency: 'strong' });
  if (!r || !r.data || r.data.token !== token || !r.etag) return;
  await s.set(id, JSON.stringify({ released: true, at: Date.now() }), { onlyIfMatch: r.etag });
}

/* one webhook at a time per payment (and, through withEmailLock, per
   address). a store error refuses the claim: the processor retries, and the
   issue intent (see payment-webhook) keeps a retry from minting a second key.
   the token stays in this process, so releaseClaim needs no new argument. */
const held = new Map();
export async function claimPayment(provider, ref) {
  const id = `claim:${provider}:${ref}`;
  try {
    const token = await takeLock(id);
    if (token) held.set(id, token);
    return Boolean(token);
  } catch (e) { return false; }
}
export async function releaseClaim(provider, ref) {
  const id = `claim:${provider}:${ref}`;
  const token = held.get(id);
  held.delete(id);
  try { await dropLock(id, token); } catch (e) { /* it times out on its own */ }
}

/* run fn holding the buyer's address lock, the one the webhook, refunds and
   manual confirms take. answers { busy: true } when it is held (or the store
   fails), else { value }. fn must re-read what it changes: anything read
   before the lock may be stale. never call this while holding an address
   lock: one call chain holds one address at a time. */
export async function withEmailLock(email, fn) {
  const e = normEmail(email);
  if (!e || !(await claimPayment('email', e))) return { busy: true };
  try { return { value: await fn() }; } finally { await releaseClaim('email', e); }
}

/* the issue intent: what a payment is going to issue (or issued), written
   before any key record, so a retry after a crash reuses the same keys
   instead of minting new ones or stacking a renewal twice. it doubles as the
   refund index (keys) that the clawback path reads. */
export const intentId = (provider, ref) => `paidref:${provider}:${ref}`;
export async function readIntent(provider, ref) {
  return store().get(intentId(provider, ref), { type: 'json', consistency: 'strong' });
}
export async function writeIntent(provider, ref, intent) {
  await store().setJSON(intentId(provider, ref), intent, { consistency: 'strong' });
}

export const fulfilledId = (provider, ref) => `fulfilled:${provider}:${ref}`;

export async function alreadyFulfilled(provider, ref) {
  if (!ref) return false;
  try {
    const seen = await store().get(fulfilledId(provider, ref), { consistency: 'strong' });
    return Boolean(seen);
  } catch (e) { return false; }
}

export async function markFulfilled(provider, ref) {
  if (!ref) return;
  try {
    await store().set(fulfilledId(provider, ref), String(Date.now()), { consistency: 'strong' });
  } catch (e) { /* best effort: a missed marker only re-opens the retry window */ }
}

// strong reads: a buyer can activate or open their download link within seconds
// of paying, and the default eventual reads will occasionally miss the write.
// a store error throws: read as "no record", it let a write move the email
// record over a key that only lived there, and the webhook mint a second key.
// the email record is a copy: when its key has its own record (the one
// written first), that record is the answer, so a copy left behind by a
// failed last write never stands in for the key.
// key: the caller's key. only then is an unparseable email record read past,
// through that key's own record; a store error still throws.
export async function getOrder(email, key) {
  const s = store();
  let cur;
  try {
    cur = await s.get(orderId(email), { type: 'json', consistency: 'strong' });
  } catch (e) {
    if (!(key && e && e.name === 'SyntaxError')) throw e;
    const own = await readKeyRecord(key);
    return own && normEmail(own.email) === normEmail(email) ? own : null;
  }
  if (!cur || !cur.key) return cur;
  const own = await s.get(orderKeyId(cur.key), { type: 'json', consistency: 'strong' });
  return own && normEmail(own.email) === normEmail(cur.email) ? own : cur;
}

export async function getOrderByKey(key) {
  try {
    const s = store();
    const specific = await s.get(orderKeyId(key), { type: 'json', consistency: 'strong' }).catch(() => null);
    if (specific) return specific;
    // older keys have no per-key record: the email record counts only if it
    // is this same key, never another key the address holds now.
    const email = await s.get(keyId(key), { type: 'text', consistency: 'strong' });
    if (!email) return null;
    const rec = await getOrder(email);
    return rec && rec.key === key ? rec : null;
  } catch (e) { return null; }
}

/* the same lookup as getOrderByKey, but a store error throws instead of
   reading as "no such key". anything that writes on the answer (the
   webhook's retry and refund paths) must use this one, or an outage looks
   like a missing key and an old copy gets written over the live record. */
export async function readKeyRecord(key) {
  const s = store();
  const specific = await s.get(orderKeyId(key), { type: 'json', consistency: 'strong' });
  if (specific) return specific;
  const email = await s.get(keyId(key), { type: 'text', consistency: 'strong' });
  if (!email) return null;
  const rec = await s.get(orderId(email), { type: 'json', consistency: 'strong' });
  return rec && rec.key === key ? rec : null;
}

/* is this account still usable today: not revoked and not past its end. */
export function isActive(acct) {
  if (!acct || acct.revoked || !TIERS[acct.tier]) return false;
  const exp = expiresAt(acct);
  return exp == null || exp > Date.now();
}

const productOf = acct => { const t = acct && tierOf(acct.tier); return (t && t.product) || null; };
const daysOf = t => (t.days == null ? Infinity : t.days);
const cents = n => Math.round(Number(n) * 100) / 100;
const strong = { consistency: 'strong' };

/* every key record an email holds. keys:{email} is the index; the email
   record is folded in so keys from before the index still count. a store
   error throws: a key missed here makes a renewal mint a second key. */
export async function keysFor(email) {
  email = normEmail(email);
  const s = store();
  let list = (await s.get(`keys:${email}`, { type: 'json', ...strong })) || [];
  const cur = await getOrder(email);
  if (cur && cur.key && !list.includes(cur.key)) list = [cur.key, ...list];
  const recs = await Promise.all(list.map(k =>
    s.get(orderKeyId(k), { type: 'json', ...strong })));
  return recs
    .map((a, i) => a || (cur && cur.key === list[i] ? cur : null))
    .filter(a => a && a.key && normEmail(a.email) === email);
}

/* the key a purchase of this product renews: the buyer's live key for it
   (the one that runs longest), else their newest unrevoked one. */
async function renewTarget(email, product) {
  const mine = (await keysFor(email)).filter(a => productOf(a) === product && !a.revoked);
  if (!mine.length) return null;
  const live = mine.filter(isActive);
  const end = a => { const e = expiresAt(a); return e == null ? Number.MAX_SAFE_INTEGER : e; };
  return (live.length ? live : mine).sort((a, b) => end(b) - end(a))[0];
}

/* work out the record a purchase produces, without writing anything.
   - a key belongs to one product: a purchase for another product renews the
     buyer's key for that product (found through keys:{email}) or mints one.
   - a renewal adds to the time left and never lowers the tier.
   - a permanent key is never cut down to a timed one.
   - a revoked key is never brought back by a purchase: a refunded or
     charged-back key stays dead and the buyer gets a fresh key.
   - an upgrade starts now but never ends sooner than the key already would.
   existing null means a fresh key unless opts.renew asks for the lookup.
   opts.paid is what was actually charged (crypto discount, upgrade diff). */
export async function planIssue(email, tier, existing = null, opts = {}) {
  const t = tierOf(tier);
  if (!t || t.retired) throw new Error('bad_tier');
  // a bundle is several keys: use planOrder/issueOrder for it.
  if (t.bundle) throw new Error('bundle_tier');
  email = normEmail(email);
  const now = Date.now();
  const paid = opts.paid == null || !Number.isFinite(Number(opts.paid)) ? t.price : cents(opts.paid);
  if (existing && normEmail(existing.email) !== email) existing = null;
  if (opts.upgrade && existing && (existing.revoked || productOf(existing) !== t.product)) throw new Error('upgrade_mismatch');
  if (existing && (existing.revoked || productOf(existing) !== t.product)) existing = await renewTarget(email, t.product);
  else if (!existing && opts.renew) existing = await renewTarget(email, t.product);

  const note = `${t.label} · $${paid}`;
  if (!existing) {
    return {
      email,
      key: newKey(),
      tier,
      started: now,
      resets: t.resets === Infinity ? null : t.resets,
      machine: null,
      created: now,
      revoked: false,
      spent: paid,
      orders: 1,
      paidAt: now,
      history: [{ at: now, what: 'purchase', note }],
    };
  }

  const old = TIERS[existing.tier];
  const active = isActive(existing);
  const acct = {
    ...existing,
    machine: existing.machine || null,
    spent: cents(Number(existing.spent || 0) + paid),
    orders: Number(existing.orders || 0) + 1,
    paidAt: now,
  };
  if (active && old.days == null) {
    // already permanent: kept. the payment is logged so it can be refunded.
    return touch(acct, opts.upgrade ? 'upgrade' : 'repurchase', `${note} (already permanent, kept)`);
  }
  let keep = tier;
  if (t.days == null) {
    acct.started = now;
  } else {
    const oldExp = active ? expiresAt(existing) : null;
    let end;
    if (opts.upgrade) {
      end = Math.max(now + t.days * DAY, oldExp || 0);
    } else {
      end = Math.max(now, oldExp || 0) + t.days * DAY;
      if (active && !old.retired && daysOf(old) > t.days) keep = existing.tier;
    }
    acct.started = end - TIERS[keep].days * DAY;
  }
  const kt = TIERS[keep];
  acct.tier = keep;
  acct.resets = kt.resets === Infinity ? null : Math.max(kt.resets, existing.resets ?? 0);
  return touch(acct, opts.upgrade ? 'upgrade' : 'repurchase', keep === tier ? note : `${note} (added to ${kt.label})`);
}

/* an older key may live only in the email record (no order-k: record). give
   it one before the email record moves to another key, or that key, its
   history and its payment evidence would be gone. a store error throws, so
   the email record is never moved over a key that could not be kept. */
async function keepLegacy(s, current, nextKey) {
  if (!current || !current.key || current.key === nextKey) return;
  const own = await s.get(orderKeyId(current.key), { type: 'json', ...strong });
  if (!own) await s.setJSON(orderKeyId(current.key), current, strong);
}

/* write a planned record. the email record only moves to this key when it
   points nowhere, at this key, at a key that is no longer usable, or at an
   older key for the same product; every key stays reachable by key and
   keys:{email} lists them all. same input, same writes, so a retry is safe.
   the key's own records go first and the email record last: a crash
   halfway leaves a key the retry finds by key and finishes, never a key
   seen only through the email record and planned again as a renewal. */
export async function commitIssue(acct) {
  const s = store();
  const email = acct.email;
  const current = await getOrder(email);
  const takeOver = !current || current.key === acct.key || !isActive(current)
    || productOf(current) === productOf(acct);
  if (takeOver) await keepLegacy(s, current, acct.key);
  await s.setJSON(orderKeyId(acct.key), acct, strong);
  await s.set(keyId(acct.key), email, strong);
  // renewals, refunds and /resend find keys through this index, so a failed
  // write throws and the retry adds it.
  const list = (await s.get(`keys:${email}`, { type: 'json', ...strong })) || [];
  if (!list.includes(acct.key)) await s.setJSON(`keys:${email}`, [...list, acct.key].slice(-50), strong);
  if (takeOver) await s.setJSON(orderId(email), acct, strong);
  return acct;
}

export async function issueKey(email, tier, existing = null, opts = {}) {
  return commitIssue(await planIssue(email, tier, existing, opts));
}

/* a purchase as a list of records: a bundle is one record per product, each
   renewing the buyer's key for that product or minting one. the price paid
   is split by list price so revenue adds up. */
export async function planOrder(email, tier, existing = null, opts = {}) {
  const t = tierOf(tier);
  if (!t || t.retired) throw new Error('bad_tier');
  if (!t.bundle) return [await planIssue(email, tier, existing, opts)];
  const subs = t.bundle.map(id => TIERS[id]);
  const sum = subs.reduce((a, x) => a + x.price, 0);
  const paid = opts.paid == null || !Number.isFinite(Number(opts.paid)) ? t.price : Number(opts.paid);
  const out = [];
  for (let i = 0; i < subs.length; i++) {
    // renew: false (a gift) keeps every part of the bundle a new key too.
    out.push(await planIssue(email, t.bundle[i], existing, { ...opts, upgrade: false, renew: opts.renew !== false, paid: cents(paid * subs[i].price / sum) }));
  }
  return out;
}

export async function issueOrder(email, tier, existing = null, opts = {}) {
  const out = [];
  for (const acct of await planOrder(email, tier, existing, opts)) out.push(await commitIssue(acct));
  return out;
}

/* save a changed record. the email record is only rewritten when it already
   points at this key, points nowhere, or points at a dead key while this one
   is live, so editing a second key never flips which key the email shows. */
export async function saveOrder(acct) {
  const s = store();
  const current = await getOrder(acct.email);
  const takeOver = !current || current.key === acct.key || (!isActive(current) && isActive(acct));
  if (takeOver) await keepLegacy(s, current, acct.key);
  // the per-key record is the truth (activate, refunds read it): it goes first.
  await s.setJSON(orderKeyId(acct.key), acct, strong);
  await s.set(keyId(acct.key), acct.email, strong);
  if (takeOver) await s.setJSON(orderId(acct.email), acct, strong);
  return acct;
}

/* should an expiry reminder go out for this key. a key whose paid stretch
   is two days or less (a 1-day key) would get "expires tomorrow" within hours
   of buying it, so those are skipped. the stretch runs from the last
   payment (paidAt) or, for older records, from created or started. */
export function remindable(acct) {
  if (!acct || acct.revoked) return false;
  const exp = expiresAt(acct);
  if (exp == null) return false;
  const from = Number(acct.paidAt || acct.created || acct.started || 0);
  return exp - from > 2 * DAY;
}

export function expiresAt(acct) {
  const t = TIERS[acct.tier];
  return t && t.days != null ? acct.started + t.days * DAY : null;
}

/* strip internals before an account leaves the server */
export function publicAccount(acct) {
  return {
    email: acct.email,
    key: acct.key,
    tier: acct.tier,
    started: acct.started,
    created: acct.created,
    resets: acct.resets === Infinity ? null : acct.resets,
    machine: acct.machine || null,
    expires: expiresAt(acct),
    lastReset: acct.lastReset || null,
  };
}

/* ---------- revocation and support history ---------- */
export const isRevoked = acct => Boolean(acct && acct.revoked);

/* every admin action lands here, so a support thread can be reconstructed later */
export function touch(acct, what, note) {
  acct.history = Array.isArray(acct.history) ? acct.history : [];
  acct.history.unshift({ at: Date.now(), what, note: note || null });
  acct.history = acct.history.slice(0, 50);
  return acct;
}

/* run fn over items, n at a time */
export async function pool(items, n, fn) {
  let i = 0;
  const work = async () => { while (i < items.length) { const x = items[i++]; await fn(x); } };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, work));
}

/* ---------- admin: the order index ----------
   index:orders keeps one slim row per key record with the etag it was read
   at. a refresh lists order-k: and key: (names and etags only, no reads) and
   reads just the records that changed, 16 at a time, until its time budget
   runs out; what it did not reach is read by the next refresh. the console,
   the ban wave and the scheduled jobs read the index, never every order.
   rows are a copy: anything that writes re-reads the key under its lock. */
export const ORDER_INDEX = 'index:orders';
const INDEX_DAYS = 8 * DAY;
export function slimRow(acct, now = Date.now()) {
  const h = Array.isArray(acct.history) ? acct.history : [];
  return {
    email: acct.email, key: acct.key, tier: acct.tier, created: acct.created || 0, started: acct.started || 0,
    paidAt: acct.paidAt || null, resets: acct.resets === Infinity ? null : acct.resets ?? null,
    machine: acct.machine ? { name: acct.machine.name || '' } : null,
    revoked: Boolean(acct.revoked), revokedAt: acct.revokedAt || null, note: acct.note || null,
    spent: Number(acct.spent || 0), orders: Number(acct.orders || 0), reseller: acct.reseller || null,
    discordId: acct.discordId || null, discordRoleRemoved: acct.discordRoleRemoved || null,
    banwaves: Array.isArray(acct.banwaves) ? acct.banwaves : [],
    // the newest few, plus everything from the last week for the weekly summary
    history: h.filter((x, i) => i < 5 || (x && x.at > now - INDEX_DAYS)).slice(0, 20),
  };
}

export async function refreshOrderIndex({ s = store(), budgetMs = 6000, now = Date.now() } = {}) {
  const stop = Date.now() + budgetMs;
  // a store error throws: read as "no index", a short rebuild would be
  // written over the good one. only an unparseable index is rebuilt.
  const old = (await s.get(ORDER_INDEX, { type: 'json', consistency: 'strong' })
    .catch(e => { if (e && e.name === 'SyntaxError') return null; throw e; })) || {};
  const rows = old.rows && typeof old.rows === 'object' ? old.rows : {};
  const listed = new Map();
  for await (const page of s.list({ prefix: 'order-k:', paginate: true })) {
    for (const b of page.blobs || []) listed.set(b.key.slice('order-k:'.length), b.etag || null);
  }
  // keys from before the per-key records live only in the email record:
  // tracked by that record's etag
  const legacy = new Set();
  for await (const page of s.list({ prefix: 'key:', paginate: true })) {
    for (const b of page.blobs || []) { const k = b.key.slice('key:'.length); if (!listed.has(k)) legacy.add(k); }
  }
  const emailTags = new Map();
  if (legacy.size) {
    for await (const page of s.list({ prefix: 'order:', paginate: true })) {
      for (const b of page.blobs || []) emailTags.set(b.key.slice('order:'.length), b.etag || null);
    }
  }
  let changed = 0;
  for (const k of Object.keys(rows)) if (!listed.has(k) && !legacy.has(k)) { delete rows[k]; changed++; }
  const todo = [...listed].filter(([k, e]) => !e || !rows[k] || rows[k].e !== e);
  let left = 0;
  await pool(todo, 16, async ([k, e]) => {
    if (Date.now() >= stop) { left++; return; }
    let acct;
    try { acct = await s.get(orderKeyId(k), { type: 'json', consistency: 'strong' }); } catch (err) { left++; return; }
    if (acct && acct.key) rows[k] = { e, r: slimRow(acct, now) }; else delete rows[k];
    changed++;
  });
  // a legacy key leaves this list once a renewal gives it an order-k: record
  // an entry with r null is a legacy key whose email record now holds another
  // key: kept so it is not read again until that record changes
  const legacyTodo = [...legacy].filter(k => {
    const tag = rows[k] && emailTags.get(rows[k].m || (rows[k].r && normEmail(rows[k].r.email)));
    return !tag || rows[k].e !== `order:${tag}`;
  });
  await pool(legacyTodo, 16, async k => {
    if (Date.now() >= stop) { left++; return; }
    try {
      const email = await s.get(keyId(k), { type: 'text', consistency: 'strong' });
      const rec = email ? await s.get(orderId(email), { type: 'json', consistency: 'strong' }) : null;
      const tag = email && emailTags.get(email);
      if (!email) delete rows[k];
      else rows[k] = { e: tag ? `order:${tag}` : null, m: email, r: rec && rec.key === k ? slimRow(rec, now) : null };
      changed++;
    } catch (err) { left++; }
  });
  const idx = { at: now, complete: left === 0, left, rows };
  if (changed || old.complete !== idx.complete) await s.setJSON(ORDER_INDEX, idx).catch(() => {});
  return idx;
}

/* every order as a slim row, newest first. complete is false while the index
   is still being built (a fresh store, or a big change since the last run). */
export async function orderRows(opts = {}) {
  const idx = await refreshOrderIndex(opts);
  const rows = Object.values(idx.rows).map(x => x.r).filter(Boolean).sort((a, b) => (b.created || 0) - (a.created || 0));
  return { rows, complete: idx.complete, left: idx.left, at: idx.at };
}

/* kept for callers that only want the rows */
export async function listOrders(opts) {
  return (await orderRows(opts)).rows;
}

export function searchOrders(rows, q) {
  const s = String(q || '').trim().toLowerCase();
  if (!s) return rows;
  return rows.filter(r =>
    String(r.email || '').includes(s) ||
    String(r.key || '').toLowerCase().includes(s) ||
    String(r.tier || '').includes(s) ||
    String((r.machine && r.machine.name) || '').toLowerCase().includes(s));
}

export function adminRow(acct) {
  return {
    email: acct.email,
    key: acct.key,
    tier: acct.tier,
    created: acct.created || acct.started || 0,
    started: acct.started || 0,
    expires: expiresAt(acct),
    resets: acct.resets === Infinity ? null : acct.resets,
    machine: acct.machine || null,
    discordId: acct.discordId || null,
    revoked: Boolean(acct.revoked),
    revokedAt: acct.revokedAt || null,
    note: acct.note || null,
    history: acct.history || [],
    spent: Number(acct.spent || 0),
    orders: Number(acct.orders || 0),
    evidence: acct.evidence || [],
  };
}

/* ---------- admin auth: bearer token ---------- */
export function safeEq(a, b) {
  const key = randomBytes(32);
  const x = createHmac('sha256', key).update(String(a)).digest();
  const y = createHmac('sha256', key).update(String(b)).digest();
  return timingSafeEqual(x, y);
}

/* optional second step for the seller console. set ADMIN_TOTP_SECRET (base32,
   the same secret an authenticator app scans) and the console then asks for a
   6 digit code at unlock. unset = token only. a fresh unlock (the token, plus
   a code when 2FA is on) buys a 12 hour session, signed with the admin token
   and kept in the store so it can be listed and revoked. the console then
   sends the session alone, so the token never sits in the tab. */
function base32(s) {
  const abc = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const c of String(s).toUpperCase().replace(/[^A-Z2-7]/g, '')) bits += abc.indexOf(c).toString(2).padStart(5, '0');
  const out = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(out);
}
export function totpCode(secret, t = Date.now()) {
  const ctr = Buffer.alloc(8);
  ctr.writeBigUInt64BE(BigInt(Math.floor(t / 30_000)));
  const h = createHmac('sha1', base32(secret)).update(ctr).digest();
  const o = h[h.length - 1] & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}
/* the 30 second step a code matches (one step either side for clock drift), or -1 */
export function totpStep(code, secret = process.env.ADMIN_TOTP_SECRET, now = Date.now()) {
  const c = String(code || '').replace(/\D/g, '');
  if (!secret || c.length !== 6) return -1;
  for (const d of [-30_000, 0, 30_000]) {
    if (safeEq(totpCode(secret, now + d), c)) return Math.floor((now + d) / 30_000);
  }
  return -1;
}
export function totpOk(code, secret = process.env.ADMIN_TOTP_SECRET) {
  if (!secret) return true;
  return totpStep(code, secret) >= 0;
}

// admin-auth:* is left out of backups (backup.mjs SKIP): a restore must never
// bring back a revoked session or an older used-code step.
const AUTH = 'admin-auth:';
const SESSION_MS = 12 * 3_600_000;

/* a code works once: the step it matched is kept, and a code for that step or
   an earlier one is refused. the step is written conditionally, so two calls
   with one code cannot both pass. a store error refuses the code. */
async function useTotp(code) {
  const step = totpStep(code);
  if (step < 0) return false;
  const s = store();
  try {
    const r = await s.getWithMetadata(`${AUTH}totp`, { type: 'json', consistency: 'strong' });
    const last = r && r.data;
    if (last && Number(last.step) >= step) return false;
    if (r && !r.etag) return false;
    const w = await s.set(`${AUTH}totp`, JSON.stringify({ step, at: Date.now() }), r ? { onlyIfMatch: r.etag } : { onlyIfNew: true });
    return Boolean(w && w.modified === true);
  } catch (e) { return false; }
}

const sessionSig = (exp, sid) => createHmac('sha256', String(process.env.ADMIN_TOKEN || '')).update(`admin-session:${exp}:${sid}`).digest('hex');
const sessionKey = sid => `${AUTH}s:${sid}`;
const isSid = v => /^[0-9a-f]{24}$/.test(String(v || ''));

/* meta.mfa: the unlock passed a 2FA code. a session minted without one stops
   working once ADMIN_TOTP_SECRET is set. */
export async function adminSession(meta = {}) {
  const exp = Date.now() + SESSION_MS;
  const sid = randomBytes(12).toString('hex');
  await store().setJSON(sessionKey(sid), {
    sid, created: Date.now(), exp, mfa: meta.mfa === true,
    ip: String(meta.ip || '').slice(0, 45), ua: String(meta.ua || '').slice(0, 120),
  }, { consistency: 'strong' });
  return `${exp}.${sid}.${sessionSig(exp, sid)}`;
}

/* the session id when the header is live: signed, unexpired and still stored */
async function sessionSid(v) {
  const [exp, sid, sig] = String(v || '').split('.');
  if (!(Number(exp) > Date.now()) || !isSid(sid) || !sig || !safeEq(sig, sessionSig(exp, sid))) return null;
  try {
    const rec = await store().get(sessionKey(sid), { type: 'json', consistency: 'strong' });
    return rec && Number(rec.exp) > Date.now() && (rec.mfa === true || !process.env.ADMIN_TOTP_SECRET) ? sid : null;
  } catch (e) { return null; }
}

/* live sessions, newest first. expired ones are deleted on the way. */
export async function listAdminSessions() {
  const s = store();
  const out = [];
  for await (const page of s.list({ prefix: `${AUTH}s:`, paginate: true })) {
    for (const b of page.blobs || []) {
      const r = await s.get(b.key, { type: 'json', consistency: 'strong' }).catch(() => null);
      if (r && Number(r.exp) > Date.now()) out.push({ sid: r.sid, created: r.created, exp: r.exp, ip: r.ip || '', ua: r.ua || '' });
      else if (r) await s.delete(b.key).catch(() => {});
    }
  }
  return out.sort((a, b) => (b.created || 0) - (a.created || 0));
}

/* revoke one session by id, or every listed one with null. answers the count. */
export async function revokeAdminSessions(sid) {
  if (sid === null) {
    const all = await listAdminSessions();
    await Promise.all(all.map(r => store().delete(sessionKey(r.sid))));
    return all.length;
  }
  if (!isSid(sid)) return 0;
  const s = store();
  // an unknown id answers 0; a read error still deletes and counts it
  const had = await s.get(sessionKey(sid), { type: 'json', consistency: 'strong' }).catch(() => undefined);
  await s.delete(sessionKey(sid));
  return had === null ? 0 : 1;
}

/* who is calling an admin endpoint. a live session alone is enough; else the
   token, plus a code not used before when 2FA is on. count says whether the
   failure goes toward the lockout: a dead session sent alone is a console left
   open, not a guess, so it never locks the admin's own address out. a missing
   or wrong code answers like a wrong token; tokenOk is for the server's own
   alert only and is never sent to the caller.
   async: always await it (a promise is truthy). */
export async function adminAuth(headers = {}) {
  const want = process.env.ADMIN_TOKEN;
  if (!want) return { ok: false, reason: 'no_admin_token', count: false };
  const sess = headers['x-admin-session'];
  if (sess) {
    const sid = await sessionSid(sess);
    if (sid) return { ok: true, via: 'session', sid };
  }
  const got = headers['x-admin-token'] || headers['X-Admin-Token'] || '';
  if (!got) return { ok: false, reason: sess ? 'session_expired' : 'bad_token', count: !sess };
  if (!safeEq(got, want)) return { ok: false, reason: 'bad_token', count: true };
  if (!process.env.ADMIN_TOTP_SECRET) return { ok: true, via: 'token' };
  if (await useTotp(headers['x-admin-totp'])) return { ok: true, via: 'totp' };
  return { ok: false, reason: 'bad_token', count: true, tokenOk: true };
}

/* read a rate counter without adding to it. */
export async function overLimit(key, max, windowMs) {
  try {
    const rec = await store().get(rlId(key), { type: 'json', consistency: 'strong' });
    return Boolean(rec && Date.now() - rec.t <= windowMs && Number(rec.n) >= max);
  } catch (e) { return false; }
}

/* a stable, non-reversible id for a support ticket reference */
export const refOf = email => createHash('sha256').update(String(email)).digest('hex').slice(0, 8);

/* ---------- csv ---------- */
/* a leading = + - @ (or tab/cr) makes excel and sheets run the cell as a
   formula, so those get a leading apostrophe. */
export const csvCell = v => {
  let s = v == null ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
export const toCsv = (rows, cols) =>
  [cols.join(','), ...rows.map(r => cols.map(c => csvCell(r[c])).join(','))].join('\n');

/* ---------- email ----------
   one template, two callers: the first key (payment-webhook, admin issue)
   and every resend (admin resend, the /resend self-serve endpoint). table
   layout, inline styles only - this has to survive outlook's word engine,
   not just a modern mail client. */
export function keyEmail(acct) {
  const t = TIERS[acct.tier];
  const prod = t.product || 'onyx';
  const exp = expiresAt(acct);
  const expTxt = exp ? new Date(exp).toISOString().slice(0, 10) : 'never';
  const resets = acct.resets === null || acct.resets === Infinity ? 'unlimited' : String(acct.resets);
  const dl = downloadUrl(acct.key);
  const login = `${siteUrl()}/login.html`;
  const help = `${siteUrl()}/help.html#contact`;

  const isBasalt = prod === 'basalt';
  const isFlint = prod === 'flint';
  const prodName = isFlint ? 'Flint' : isBasalt ? 'Basalt' : 'Onyx';

  const text = isFlint
? `your Flint key

key       ${acct.key}
tier      ${t.label}
expires   ${expTxt}
resets    ${resets}

set up:
  1. download Flint   ${dl}
  2. run Flint.exe as administrator
  3. paste the key above when the app asks
  4. select your weapon and press START

manage your key:
  ${login}
  sign in with this email and the key above. no password.

if the download link ever stops working, your key was refunded or
revoked. open a ticket: ${help}

Flint is by Slate. windows 10 and 11, 64-bit.

need a hardware spoofer? check out Onyx at ${siteUrl()}
`
: isBasalt
? `your Basalt key

key       ${acct.key}
tier      ${t.label}
expires   ${expTxt}
resets    ${resets}

set up:
  1. download Basalt   ${dl}
  2. run basalt.exe as administrator
  3. paste the key above when prompted
  4. open Rust, press INSERT to open the menu

manage your key:
  ${login}
  sign in with this email and the key above. no password.

if the download link ever stops working, your key was refunded or
revoked. open a ticket: ${help}

Basalt is by Slate. windows 10 and 11, 64-bit.
`
: `your Onyx key

key       ${acct.key}
tier      ${t.label}
expires   ${expTxt}
resets    ${resets}

set up:
  1. download Onyx   ${dl}
  2. run the installer and allow it
  3. paste the key above when the app asks
  4. press SPOOF MY PC, then restart

manage your key, resets, and the PC it is bound to:
  ${login}
  sign in with this email and the key above. no password.

if the download link ever stops working, your key was refunded or
revoked. open a ticket: ${help}

Onyx is by Slate. windows 10 and 11, 64-bit, uefi.

need recoil scripts? check out Flint at ${siteUrl()}/flint
`;

  const mono = "ui-monospace,SFMono-Regular,Menlo,Consolas,'Liberation Mono',monospace";
  // monochrome only - no color anywhere. matches the storefront and the cli
  // (brutal.py's "stark black-and-white... high-contrast inverted badges"),
  // not a one-off palette for this email.
  const row = (k, v) =>
    `<tr><td style="padding:5px 0;color:#7a7a7a;font:13px ${mono};">${k}</td>` +
    `<td style="padding:5px 0;color:#fff;font:13px ${mono};text-align:right;">${v}</td></tr>`;
  const step = (n, label) =>
    `<tr><td valign="top" style="padding:4px 0;width:22px;color:#fff;font:13px ${mono};font-weight:700;">[${n}]</td>` +
    `<td style="padding:4px 0;color:#d6d6d6;font:13px/1.5 ${mono};">${label}</td></tr>`;

  const html = `<!doctype html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#000;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#000;">
    <tr><td align="center" style="padding:40px 16px;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;">
        <tr><td style="padding:0 2px 20px;">
          <span style="color:#7a7a7a;font:12px ${mono};letter-spacing:.14em;text-transform:uppercase;">${prodName}</span>
        </td></tr>

        <tr><td style="border:1px solid #fff;background:#000;">
          <!-- terminal chrome bar, same pattern as the storefront's .term-bar -->
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-bottom:1px solid #fff;">
            <tr>
              <td style="padding:9px 14px;color:#fff;font:12px ${mono};">~/${prodName}</td>
              <td align="right" style="padding:9px 14px;color:#7a7a7a;font:12px ${mono};">new key</td>
            </tr>
          </table>

          <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
            <tr><td style="padding:24px 26px 22px;">
              <p style="margin:0 0 20px;color:#fff;font:14px/1.6 ${mono};">
                <span style="color:#7a7a7a;">$</span> your key is below. keep this email &mdash; it's how you sign in later.
              </p>

              <!-- the key, rendered as an inverted terminal badge: white fill, black text -->
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 22px;">
                <tr><td align="center" style="padding:3px 0 8px;">
                  <span style="display:block;color:#7a7a7a;font:11px ${mono};letter-spacing:.16em;text-transform:uppercase;">license key</span>
                </td></tr>
                <tr><td align="center" style="padding:0 0 4px;">
                  <table role="presentation" cellpadding="0" cellspacing="0"><tr><td style="background:#fff;padding:12px 18px;">
                    <span style="display:inline-block;color:#000;font:20px ${mono};font-weight:700;letter-spacing:.08em;">${acct.key}</span>
                  </td></tr></table>
                </td></tr>
              </table>

              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 24px;border-top:1px solid #262626;border-bottom:1px solid #262626;">
                ${row('tier', t.label)}
                ${row('expires', expTxt)}
                ${row('resets', resets)}
              </table>

              <p style="margin:0 0 10px;color:#7a7a7a;font:11px ${mono};letter-spacing:.1em;text-transform:uppercase;">set up</p>
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 26px;">
                ${isFlint
                  ? `${step(1, 'download Flint')}
                ${step(2, 'run Flint.exe as administrator')}
                ${step(3, 'paste the key above when the app asks')}
                ${step(4, 'select your weapon and press START')}`
                : isBasalt
                  ? `${step(1, 'download Basalt')}
                ${step(2, 'run basalt.exe as administrator')}
                ${step(3, 'paste the key above when prompted')}
                ${step(4, 'open Rust, press INSERT to open the menu')}`
                  : `${step(1, 'download Onyx')}
                ${step(2, 'run the installer and allow it')}
                ${step(3, 'paste the key above when the app asks')}
                ${step(4, 'press SPOOF MY PC, then restart')}`}
              </table>

              <!-- inverted button, same white-fill/black-text treatment as the key badge -->
              <table role="presentation" cellpadding="0" cellspacing="0">
                <tr><td style="background:#fff;">
                  <a href="${dl}" style="display:inline-block;padding:13px 24px;color:#000;font:13px ${mono};font-weight:700;letter-spacing:.03em;text-decoration:none;">
                    [ DOWNLOAD ${prodName.toUpperCase()} &rarr; ]
                  </a>
                </td></tr>
              </table>
            </td></tr>
          </table>
        </td></tr>

        <tr><td style="padding:20px 2px 0;color:#6e6e6e;font:12px/1.7 ${mono};">
          manage your key, resets, and the PC it's bound to on the
          <a href="${login}" style="color:#9a9a9a;">my key</a> page &mdash; sign in with this email and the key above, no password.<br><br>
          if the download link above ever stops working, this key was refunded or revoked.
          <a href="${help}" style="color:#9a9a9a;">open a ticket</a> if that looks wrong.
        </td></tr>
        ${isFlint
          ? `<tr><td style="padding:12px 2px 0;color:#6e6e6e;font:11px ${mono};">need a hardware spoofer? <a href="${siteUrl()}" style="color:#9a9a9a;">check out Onyx</a></td></tr>`
          : isBasalt ? ''
          : `<tr><td style="padding:12px 2px 0;color:#6e6e6e;font:11px ${mono};">need recoil scripts? <a href="${siteUrl()}/flint" style="color:#9a9a9a;">check out Flint</a></td></tr>`
        }
      </table>
    </td></tr>
  </table>
</body>
</html>`;
  return { subject: `your ${prodName} key`, text, html };
}

/* key email retry queue. a failed delivery is saved as mailq:<key> and the
   scheduled-mailq function retries it every 30 minutes, waiting longer each
   time. the owner is alerted only when the last try fails. */
export const MAILQ_MAX_TRIES = 6;

export async function deliverEmail(acct, job = {}) {
  if (job.kind === 'gift' && job.senderEmail) {
    const { subject, text, html } = giftEmail(acct, job.senderEmail);
    return sendEmail(acct.email, subject, text, html);
  }
  if (job.kind === 'upgrade' && job.fromTier) {
    const { subject, text, html } = upgradeEmail(acct, job.fromTier);
    return sendEmail(acct.email, subject, text, html);
  }
  return sendKeyEmail(acct);
}

export async function queueEmail(acct, job, reason) {
  try {
    await store().setJSON(`mailq:${acct.key}`, {
      key: acct.key, email: acct.email, kind: job.kind || 'key',
      senderEmail: job.senderEmail || null, fromTier: job.fromTier || null,
      tries: 1, next: Date.now() + 30 * 60e3, reason: String(reason || '').slice(0, 300), at: Date.now(),
    });
    return true;
  } catch (e) {
    console.error('slate: mail queue write failed', e && e.message);
    return false;
  }
}

export async function sendKeyEmail(acct) {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) return { emailed: false, reason: 'RESEND_API_KEY not set' };
  const from = process.env.SLATE_FROM || 'Slate <keys@useslate.net>';
  const { subject, text, html } = keyEmail(acct);
  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ from, to: [acct.email], subject, text, html }),
    });
    if (!r.ok) return { emailed: false, reason: `resend ${r.status}: ${(await r.text()).slice(0, 300)}` };
    return { emailed: true };
  } catch (e) {
    return { emailed: false, reason: String(e && e.message || e) };
  }
}

const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function giftEmail(acct, senderEmail) {
  const safeSender = esc(senderEmail);
  const t = TIERS[acct.tier];
  const prod = (t && t.product) || 'onyx';
  const prodName = prod === 'flint' ? 'Flint' : 'Onyx';
  const exp = expiresAt(acct);
  const expTxt = exp ? new Date(exp).toISOString().slice(0, 10) : 'never';
  const dl = downloadUrl(acct.key);
  const login = `${siteUrl()}/login.html`;
  const mono = "ui-monospace,SFMono-Regular,Menlo,Consolas,'Liberation Mono',monospace";

  const text = `someone sent you a ${prodName} key

${safeSender} bought you a ${prodName} key.

key       ${acct.key}
tier      ${t.label}
expires   ${expTxt}

download: ${dl}
manage:   ${login}
`;

  const html = `<!doctype html><html><head><meta charset="utf-8"></head>
<body style="margin:0;padding:0;background:#000;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#000;"><tr><td align="center" style="padding:40px 16px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;">
  <tr><td style="padding:0 2px 20px;"><span style="color:#7a7a7a;font:12px ${mono};letter-spacing:.14em;text-transform:uppercase;">${prodName} / gift</span></td></tr>
  <tr><td style="border:1px solid #fff;background:#000;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-bottom:1px solid #fff;">
      <tr><td style="padding:9px 14px;color:#fff;font:12px ${mono};">~/${prodName}</td><td align="right" style="padding:9px 14px;color:#7a7a7a;font:12px ${mono};">gift key</td></tr>
    </table>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td style="padding:24px 26px 22px;">
      <p style="margin:0 0 20px;color:#fff;font:14px/1.6 ${mono};"><span style="color:#7a7a7a;">$</span> someone sent you a ${prodName} key.</p>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 22px;"><tr><td align="center" style="padding:3px 0 8px;"><span style="display:block;color:#7a7a7a;font:11px ${mono};letter-spacing:.16em;text-transform:uppercase;">license key</span></td></tr><tr><td align="center" style="padding:0 0 4px;"><table role="presentation" cellpadding="0" cellspacing="0"><tr><td style="background:#fff;padding:12px 18px;"><span style="display:inline-block;color:#000;font:20px ${mono};font-weight:700;letter-spacing:.08em;">${acct.key}</span></td></tr></table></td></tr></table>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 24px;border-top:1px solid #262626;border-bottom:1px solid #262626;">
        <tr><td style="padding:5px 0;color:#7a7a7a;font:13px ${mono};">tier</td><td style="padding:5px 0;color:#fff;font:13px ${mono};text-align:right;">${t.label}</td></tr>
        <tr><td style="padding:5px 0;color:#7a7a7a;font:13px ${mono};">expires</td><td style="padding:5px 0;color:#fff;font:13px ${mono};text-align:right;">${expTxt}</td></tr>
        <tr><td style="padding:5px 0;color:#7a7a7a;font:13px ${mono};">from</td><td style="padding:5px 0;color:#fff;font:13px ${mono};text-align:right;">${safeSender}</td></tr>
      </table>
      <table role="presentation" cellpadding="0" cellspacing="0"><tr><td style="background:#fff;"><a href="${dl}" style="display:inline-block;padding:13px 24px;color:#000;font:13px ${mono};font-weight:700;letter-spacing:.03em;text-decoration:none;">[ DOWNLOAD ${prodName.toUpperCase()} &rarr; ]</a></td></tr></table>
    </td></tr></table>
  </td></tr>
  <tr><td style="padding:20px 2px 0;color:#6e6e6e;font:12px/1.7 ${mono};">manage your key on the <a href="${login}" style="color:#9a9a9a;">my key</a> page.</td></tr>
</table></td></tr></table></body></html>`;

  return { subject: `someone sent you a ${prodName} key`, text, html };
}

export function upgradeEmail(acct, fromTier) {
  const t = TIERS[acct.tier];
  const ft = TIERS[fromTier];
  const prod = (t && t.product) || 'onyx';
  const prodName = prod === 'flint' ? 'Flint' : 'Onyx';
  const exp = expiresAt(acct);
  const expTxt = exp ? new Date(exp).toISOString().slice(0, 10) : 'never';
  const login = `${siteUrl()}/login.html`;
  const mono = "ui-monospace,SFMono-Regular,Menlo,Consolas,'Liberation Mono',monospace";

  const text = `your ${prodName} key has been upgraded

key       ${acct.key}
was       ${ft ? ft.label : fromTier}
now       ${t.label}
expires   ${expTxt}

manage:   ${login}
`;

  const html = `<!doctype html><html><head><meta charset="utf-8"></head>
<body style="margin:0;padding:0;background:#000;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#000;"><tr><td align="center" style="padding:40px 16px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;">
  <tr><td style="padding:0 2px 20px;"><span style="color:#7a7a7a;font:12px ${mono};letter-spacing:.14em;text-transform:uppercase;">${prodName} / upgrade</span></td></tr>
  <tr><td style="border:1px solid #fff;background:#000;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-bottom:1px solid #fff;">
      <tr><td style="padding:9px 14px;color:#fff;font:12px ${mono};">~/${prodName}</td><td align="right" style="padding:9px 14px;color:#7a7a7a;font:12px ${mono};">upgraded</td></tr>
    </table>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td style="padding:24px 26px 22px;">
      <p style="margin:0 0 20px;color:#fff;font:14px/1.6 ${mono};"><span style="color:#7a7a7a;">$</span> your ${prodName} key has been upgraded to ${t.label}.</p>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 24px;border-top:1px solid #262626;border-bottom:1px solid #262626;">
        <tr><td style="padding:5px 0;color:#7a7a7a;font:13px ${mono};">key</td><td style="padding:5px 0;color:#fff;font:13px ${mono};text-align:right;">${acct.key}</td></tr>
        <tr><td style="padding:5px 0;color:#7a7a7a;font:13px ${mono};">was</td><td style="padding:5px 0;color:#fff;font:13px ${mono};text-align:right;">${ft ? ft.label : fromTier}</td></tr>
        <tr><td style="padding:5px 0;color:#7a7a7a;font:13px ${mono};">now</td><td style="padding:5px 0;color:#fff;font:13px ${mono};text-align:right;">${t.label}</td></tr>
        <tr><td style="padding:5px 0;color:#7a7a7a;font:13px ${mono};">expires</td><td style="padding:5px 0;color:#fff;font:13px ${mono};text-align:right;">${expTxt}</td></tr>
      </table>
      <p style="margin:0 0 16px;color:#d6d6d6;font:13px/1.6 ${mono};">same key, same machine. the new tier takes effect immediately.</p>
    </td></tr></table>
  </td></tr>
  <tr><td style="padding:20px 2px 0;color:#6e6e6e;font:12px/1.7 ${mono};">manage your key on the <a href="${login}" style="color:#9a9a9a;">my key</a> page.</td></tr>
</table></td></tr></table></body></html>`;

  return { subject: `your ${prodName} key has been upgraded`, text, html };
}

export async function sendEmail(to, subject, text, html) {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) return { emailed: false, reason: 'RESEND_API_KEY not set' };
  const from = process.env.SLATE_FROM || 'Slate <keys@useslate.net>';
  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ from, to: [to], subject, text, html }),
    });
    if (!r.ok) return { emailed: false, reason: `resend ${r.status}: ${(await r.text()).slice(0, 300)}` };
    return { emailed: true };
  } catch (e) {
    return { emailed: false, reason: String(e && e.message || e) };
  }
}

/* ---------- rate limit, shared across every function instance ----------
   netlify functions are serverless: a burst of traffic can land on several
   cold instances, each with its own memory, so an in-process Map only ever
   throttled one instance at a time - the other instances had no idea a
   limit existed. backing it with the blob store makes the limit real across
   the whole site, at the cost of two blob round trips per check.

   read-then-write, not atomic: a handful of truly simultaneous requests can
   slip past the edge of the count. that is fine for abuse mitigation and
   nothing financial leans on it - the payment amount and tier always come
   from the server's own records (see issueKey/checkout.mjs), never from
   anything this limiter gates.

   fails open: if the store is unreachable, let the request through rather
   than lock out a paying buyer over blob-store trouble. */
/* the caller's address as netlify reports it. used to key per-ip rate limits. */
export function clientIp(event) {
  const h = (event && event.headers) || {};
  const ip = h['x-nf-client-connection-ip'] || String(h['x-forwarded-for'] || '').split(',')[0].trim();
  return /^[0-9a-f:.]{3,45}$/i.test(ip) ? ip : 'unknown';
}

/* the secret behind every keyed hash of an ip or address kept in the store
   (rate counters, ipTag, the terms record). IP_HASH_SALT only: the admin
   token is not reused, so rotating it changes no stored hash. without it
   the hashes still work but use a public constant. */
let warnedSalt = false;
export const hashSalt = () => {
  const s = process.env.IP_HASH_SALT;
  if (s) return s;
  if (!warnedSalt) { warnedSalt = true; console.error('slate: IP_HASH_SALT is not set; ip hashes use a public constant'); }
  return 'slate-ip';
};
export const hashTag = (v, n = 32) => createHmac('sha256', hashSalt()).update(String(v)).digest('hex').slice(0, n);

/* a rate counter's blob name: the namespace (checkout, resend, ...) and a
   keyed hash of the rest, so no ip, email or key sits in a blob name. */
function rlId(key) {
  const s = String(key);
  const i = s.indexOf(':');
  return `rl:${i > 0 ? s.slice(0, i) : 'x'}:${hashTag(s)}`;
}

export async function limited(key, max = 12, windowMs = 60_000) {
  const id = rlId(key);
  const now = Date.now();
  let rec = null;
  try {
    rec = await store().get(id, { type: 'json', consistency: 'strong' });
  } catch (e) {
    return false;
  }
  if (!rec || typeof rec.t !== 'number' || now - rec.t > windowMs) {
    try { await store().setJSON(id, { n: 1, t: now }); } catch (e) {}
    return false;
  }
  const n = Number(rec.n || 0) + 1;
  try { await store().setJSON(id, { n, t: rec.t }); } catch (e) {}
  return n > max;
}

export function rlHeaders(max, remaining, resetSec) {
  return {
    'x-ratelimit-limit': String(max),
    'x-ratelimit-remaining': String(Math.max(0, remaining)),
    'x-ratelimit-reset': String(Math.ceil(resetSec)),
  };
}

export function originOf(event) {
  if (process.env.URL) return process.env.URL.replace(/\/$/, '');
  const h = event.headers || {};
  const host = h.host || h['x-forwarded-host'];
  const proto = h['x-forwarded-proto'] || 'https';
  return host ? `${proto}://${host}` : 'https://useslate.net';
}
