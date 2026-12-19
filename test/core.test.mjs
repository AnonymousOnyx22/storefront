// unit tests for the shared backend and the input checks on public endpoints.
// run with: npm test (node's built-in test runner, no extra packages).
// blob storage runs against @netlify/blobs' local server in a temp folder.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BlobsServer } from '@netlify/blobs/server';

const dir = mkdtempSync(join(tmpdir(), 'slate-blobs-'));
const token = 'test-token';
const port = 18000 + Math.floor(Math.random() * 2000);
const server = new BlobsServer({ directory: dir, token, port });
let core;

before(async () => {
  await server.start();
  process.env.NETLIFY_BLOBS_CONTEXT = Buffer.from(JSON.stringify({
    siteID: 'test-site', token, edgeURL: `http://localhost:${port}`, uncachedEdgeURL: `http://localhost:${port}`,
  })).toString('base64');
  delete process.env.RESEND_API_KEY;
  delete process.env.DISCORD_WEBHOOK_URL;
  core = await import('../netlify/lib/core.mjs');
});

after(async () => {
  await server.stop();
  rmSync(dir, { recursive: true, force: true });
});

const DAY = 864e5;
const call = async (mod, body, { method = 'POST', headers = {}, query = '' } = {}) => {
  const handler = (await import(mod)).default;
  const init = { method, headers: { 'content-type': 'application/json', ...headers } };
  if (method !== 'GET') init.body = typeof body === 'string' ? body : JSON.stringify(body);
  const res = await handler(new Request('https://useslate.net/.netlify/functions/x' + query, init));
  let data = null;
  try { data = await res.json(); } catch {}
  return { status: res.status, data };
};

test('email check refuses junk and markup', () => {
  assert.equal(core.isEmail('a@b.co'), true);
  assert.equal(core.isEmail('x@y'), false);
  assert.equal(core.isEmail('<script>@x.com'), false);
  assert.equal(core.isEmail('a'.repeat(250) + '@b.co'), false);
  assert.equal(core.isEmail("o'neil@mail.com"), true);
});

test('canonEmail folds gmail dots and plus tags', () => {
  assert.equal(core.canonEmail('J.o.e+1@GMail.com'), 'joe@gmail.com');
  assert.equal(core.canonEmail('a.b+x@proton.me'), 'a.b@proton.me');
});

test('tier lookup ignores prototype keys and retired tiers', () => {
  assert.equal(core.tierOf('__proto__'), null);
  assert.equal(core.tierOf('constructor'), null);
  assert.ok(core.tierOf('month'));
  assert.equal(core.sellableTier('quarter'), null);
  assert.equal(core.sellableTier('basalt-life'), null);
});

test('csv cells cannot run formulas', () => {
  assert.equal(core.csvCell('=1+1'), "'=1+1");
  assert.equal(core.csvCell('@SUM(A1)'), "'@SUM(A1)");
  assert.equal(core.csvCell('a,b'), '"a,b"');
});

test('keys are masked and markdown is escaped for discord', () => {
  assert.equal(core.maskKey('SLT-AAAA-BBBB-CCCC-DDDD'), 'SLT-****-****-****-DDDD');
  assert.ok(!core.mdSafe('**bold** @everyone').includes('**bold**'));
});

test('client ip only accepts address characters', () => {
  assert.equal(core.clientIp({ headers: { 'x-nf-client-connection-ip': '1.2.3.4' } }), '1.2.3.4');
  assert.equal(core.clientIp({ headers: { 'x-nf-client-connection-ip': '<x>' } }), 'unknown');
});

test('new key, renewal stacks time, permanent never downgrades', async () => {
  const email = 'renew@test.dev';
  const a = await core.issueKey(email, 'week', null);
  assert.match(a.key, /^SLT-/);
  const exp1 = core.expiresAt(a);
  const b = await core.issueKey(email, 'month', a);
  assert.equal(b.key, a.key);
  assert.ok(core.expiresAt(b) >= exp1 + 30 * DAY - 1000, 'renewal keeps the days left');
  const c = await core.issueKey(email, 'life', b);
  assert.equal(core.expiresAt(c), null);
  const d = await core.issueKey(email, 'day', c);
  assert.equal(d.tier, 'life', 'a permanent key is not cut down to a day');
});

test('upgrade starts now instead of stacking', async () => {
  const email = 'upgrade@test.dev';
  const a = await core.issueKey(email, 'week', null);
  const b = await core.issueKey(email, 'month', a, { upgrade: true });
  const exp = core.expiresAt(b);
  assert.ok(exp <= Date.now() + 30 * DAY + 1000);
});

test('a different product gets its own key and keeps the first one', async () => {
  const email = 'two@test.dev';
  const onyx = await core.issueKey(email, 'life', null);
  const flint = await core.issueKey(email, 'flint-day', onyx);
  assert.notEqual(flint.key, onyx.key);
  const rec = await core.getOrder(email);
  assert.equal(rec.key, onyx.key, 'the email record still points at the permanent onyx key');
  const byKey = await core.getOrderByKey(flint.key);
  assert.equal(byKey.tier, 'flint-day');
});

test('repurchase clears a revoked key', async () => {
  const email = 'revoked@test.dev';
  const a = await core.issueKey(email, 'week', null);
  const b = await core.issueKey(email, 'week', { ...a, revoked: true, revokedAt: Date.now() });
  assert.equal(b.revoked, false);
});

test('only one webhook delivery can claim a payment', async () => {
  assert.equal(await core.claimPayment('paypal', 'ref1'), true);
  assert.equal(await core.claimPayment('paypal', 'ref1'), false, 'a fresh claim blocks the next delivery');
});

test('rate limiter blocks after the limit', async () => {
  let blocked = false;
  for (let i = 0; i < 5; i++) blocked = await core.limited('test:rl', 3, 60_000);
  assert.equal(blocked, true);
});

test('oversized bodies are refused before parsing', async () => {
  const r = await call('../netlify/functions/checkout.mjs', 'x'.repeat(70 * 1024));
  assert.equal(r.status, 413);
});

test('checkout refuses bad tiers and emails', async () => {
  assert.equal((await call('../netlify/functions/checkout.mjs', { tier: '__proto__', email: 'a@b.co' })).status, 400);
  assert.equal((await call('../netlify/functions/checkout.mjs', { tier: 'quarter', email: 'a@b.co' })).status, 400);
  assert.equal((await call('../netlify/functions/checkout.mjs', { tier: 'month', email: 'nope' })).status, 400);
  assert.equal((await call('../netlify/functions/checkout.mjs', '{not json')).status, 400);
});

test('checkout with no live provider never hands out a key', async () => {
  const r = await call('../netlify/functions/checkout.mjs', { tier: 'month', email: 'buyer@test.dev', tos: true });
  assert.equal(r.status, 503);
  assert.equal(r.data.key, undefined);
});

test('sign in with a wrong key fails', async () => {
  const email = 'signin@test.dev';
  await core.issueKey(email, 'week', null);
  const r = await call('../netlify/functions/signin.mjs', { email, key: 'SLT-AAAA-AAAA-AAAA-AAAA' });
  assert.notEqual(r.status, 200);
});

test('resend gives the same answer whether or not an order exists', async () => {
  const a = await call('../netlify/functions/resend.mjs', { email: 'nobody@test.dev' });
  const b = await call('../netlify/functions/resend.mjs', { email: 'renew@test.dev' });
  assert.equal(a.status, 200);
  assert.deepEqual(a.data, b.data);
});

test('payment webhook refuses an unsigned call', async () => {
  const r = await call('../netlify/functions/payment-webhook.mjs', { payment_status: 'finished', order_id: 'x' }, { query: '?provider=nowpayments' });
  assert.notEqual(r.status, 200);
});

test('a signed crypto payment issues one key, and a replay issues nothing', async () => {
  const { createHmac } = await import('node:crypto');
  process.env.NOWPAYMENTS_API_KEY = 'k';
  process.env.NOWPAYMENTS_IPN_SECRET = 'ipn-secret';
  const email = 'crypto@test.dev';
  await core.putPending('nowpayments', 'order-123', { email, tier: 'month' });
  const sortDeep = v => Array.isArray(v) ? v.map(sortDeep)
    : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, sortDeep(v[k])])) : v;
  const body = { order_id: 'order-123', payment_status: 'finished', price_amount: 29.99, price_currency: 'usd' };
  const sig = createHmac('sha512', 'ipn-secret').update(JSON.stringify(sortDeep(body))).digest('hex');
  const opts = { query: '?provider=nowpayments', headers: { 'x-nowpayments-sig': sig } };
  const first = await call('../netlify/functions/payment-webhook.mjs', body, opts);
  assert.equal(first.status, 200);
  const acct = await core.getOrder(email);
  assert.ok(acct && acct.tier === 'month', 'the key was issued');
  const replay = await call('../netlify/functions/payment-webhook.mjs', body, opts);
  assert.equal(replay.status, 200);
  assert.equal(replay.data.ignored, 'duplicate');
  const again = await core.getOrder(email);
  assert.equal(again.orders, 1, 'the replay did not issue or extend anything');
  delete process.env.NOWPAYMENTS_API_KEY;
  delete process.env.NOWPAYMENTS_IPN_SECRET;
});

test('authenticator codes match the RFC 6238 test vector', () => {
  assert.equal(core.totpCode('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', 59000), '287082');
});

test('admin console: token alone works until 2FA is on, then a code or session is needed', async () => {
  process.env.ADMIN_TOKEN = 'admin-secret-token';
  const admin = '../netlify/functions/admin.mjs';
  const ok = await call(admin, { action: 'stats' }, { headers: { 'x-admin-token': 'admin-secret-token' } });
  assert.equal(ok.status, 200);
  const bad = await call(admin, { action: 'stats' }, { headers: { 'x-admin-token': 'wrong' } });
  assert.equal(bad.status, 403);
  process.env.ADMIN_TOTP_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  const noCode = await call(admin, { action: 'stats' }, { headers: { 'x-admin-token': 'admin-secret-token', 'x-nf-client-connection-ip': '9.9.9.9' } });
  assert.equal(noCode.status, 403);
  const code = core.totpCode(process.env.ADMIN_TOTP_SECRET);
  const login = await call(admin, { action: 'login' }, { headers: { 'x-admin-token': 'admin-secret-token', 'x-admin-totp': code } });
  assert.equal(login.status, 200);
  assert.ok(login.data.session);
  const withSession = await call(admin, { action: 'stats' }, { headers: { 'x-admin-token': 'admin-secret-token', 'x-admin-session': login.data.session } });
  assert.equal(withSession.status, 200);
  delete process.env.ADMIN_TOTP_SECRET;
  delete process.env.ADMIN_TOKEN;
});

test('ten wrong admin tokens lock that address out', async () => {
  process.env.ADMIN_TOKEN = 'admin-secret-token';
  const admin = '../netlify/functions/admin.mjs';
  const h = { 'x-admin-token': 'nope', 'x-nf-client-connection-ip': '7.7.7.7' };
  for (let i = 0; i < 10; i++) await call(admin, { action: 'stats' }, { headers: h });
  const r = await call(admin, { action: 'stats' }, { headers: { 'x-admin-token': 'admin-secret-token', 'x-nf-client-connection-ip': '7.7.7.7' } });
  assert.equal(r.status, 429);
  delete process.env.ADMIN_TOKEN;
});

test('failed key emails retry, then alert once after the last try', async () => {
  const { retryMail } = await import('../netlify/functions/scheduled-mailq.mjs');
  const acct = await core.issueKey('retry@example.com', 'month', null);
  assert.ok(await core.queueEmail(acct, { kind: 'key' }, 'resend 500'));
  // no RESEND_API_KEY: every try fails until it gives up
  let now = Date.now();
  let gaveUp = 0;
  for (let i = 0; i < core.MAILQ_MAX_TRIES + 1; i++) {
    now += 10 * 3600e3;
    gaveUp += (await retryMail(now)).gaveUp;
  }
  // earlier tests also queued emails (no email key in tests), so at least this one gave up
  assert.ok(gaveUp >= 1);
  assert.equal(await core.store().get(`mailq:${acct.key}`), null);

  // with email working, the next run sends it and clears the record
  await core.queueEmail(acct, { kind: 'key' }, 'resend 500');
  process.env.RESEND_API_KEY = 'test';
  const real = globalThis.fetch;
  globalThis.fetch = (url, opts) => String(url).startsWith('https://api.resend.com')
    ? Promise.resolve(new Response('{}', { status: 200 })) : real(url, opts);
  try {
    const r = await retryMail(Date.now() + 3600e3);
    assert.ok(r.sent >= 1);
  } finally {
    globalThis.fetch = real;
    delete process.env.RESEND_API_KEY;
  }
  assert.equal(await core.store().get(`mailq:${acct.key}`), null);
});

test('weekly summary counts the week of sales', async () => {
  const { weeklySummary } = await import('../netlify/functions/scheduled-weekly.mjs');
  await core.issueKey('weekly@example.com', 'week', null);
  const out = await weeklySummary();
  assert.ok(out.sum.sales >= 1);
  assert.ok(out.sum.gross > 0);
  assert.ok(out.lines.length >= 4);
});

test('opening a ticket answers discord at once and finishes in a follow-up', async () => {
  const { generateKeyPairSync, sign } = await import('node:crypto');
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  Object.assign(process.env, {
    DISCORD_APP_PUBLIC_KEY: raw.toString('hex'), DISCORD_APP_ID: '111', DISCORD_BOT_TOKEN: 'bot',
    DISCORD_OPEN_TICKETS_CATEGORY: '222', DISCORD_GUILD_ID: '333',
  });
  const posted = [];
  const real = globalThis.fetch;
  globalThis.fetch = (url, opts = {}) => {
    if (!String(url).startsWith('https://discord.com')) return real(url, opts);
    posted.push([opts.method || 'GET', String(url)]);
    const body = String(url).includes('/guilds/') && opts.method === 'POST' ? { id: '444' } : { id: '555' };
    return Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } }));
  };
  try {
    const interaction = JSON.stringify({ type: 3, token: 'tok', guild_id: '333', data: { custom_id: 'ticket:hardware' }, member: { user: { id: '999', username: 'buyer' } } });
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = sign(null, Buffer.from(ts + interaction), privateKey).toString('hex');
    const handler = (await import('../netlify/functions/discord-interactions.mjs')).default;
    const later = [];
    const res = await handler(new Request('https://useslate.net/.netlify/functions/discord-interactions', {
      method: 'POST', body: interaction,
      headers: { 'content-type': 'application/json', 'x-signature-ed25519': sig, 'x-signature-timestamp': ts },
    }), { waitUntil: p => later.push(p) });
    const data = await res.json();
    assert.equal(data.type, 5);
    assert.equal(later.length, 1);
    await Promise.all(later);
    assert.ok(posted.some(([m, u]) => m === 'POST' && u.includes('/webhooks/111/tok')));
  } finally {
    globalThis.fetch = real;
    for (const k of ['DISCORD_APP_PUBLIC_KEY', 'DISCORD_APP_ID', 'DISCORD_BOT_TOKEN', 'DISCORD_OPEN_TICKETS_CATEGORY', 'DISCORD_GUILD_ID']) delete process.env[k];
  }
});

test('keysFor and renewal planning throw on a store error', async () => {
  const email = 'keys-broken@test.dev';
  const a = await core.issueKey(email, 'month', null);
  const s = core.store();
  const good = await s.get(core.orderKeyId(a.key), { type: 'text' });
  await s.set(core.orderKeyId(a.key), '{broken');
  try {
    await assert.rejects(core.keysFor(email));
    await assert.rejects(core.planIssue(email, 'week', null, { renew: true }));
  } finally {
    await s.set(core.orderKeyId(a.key), good);
  }
  assert.equal((await core.keysFor(email)).length, 1);
  // same for the admin's list of an address's keys
  const list = await s.get(`keys:${email}`, { type: 'text' });
  await s.set(`keys:${email}`, '{broken');
  try {
    const records = await import('../netlify/lib/records.mjs');
    await assert.rejects(records.keysForEmail(email));
  } finally {
    await s.set(`keys:${email}`, list);
  }
});

test('rate counter names hold no ip, email or key', async () => {
  const a = 'signin:a@b.co:203.0.113.9';
  const b = 'activate:key:SLT-AAAA-BBBB-CCCC-DDDD';
  for (let i = 0; i < 5; i++) { await core.limited(a, 5); await core.limited(b, 5); }
  const { blobs } = await core.store().list({ prefix: 'rl:' });
  const names = blobs.map(x => x.key);
  assert.ok(names.length >= 2);
  for (const n of names) {
    assert.ok(!n.includes('203.0.113.9') && !n.includes('a@b.co') && !n.includes('SLT-'), n);
    assert.match(n, /^rl:[a-z]+:[0-9a-f]{32}$/);
  }
  assert.ok(names.some(n => n.startsWith('rl:signin:')) && names.some(n => n.startsWith('rl:activate:')));
  assert.equal(await core.overLimit(a, 5, 60_000), true, 'overLimit reads the same counter');
  assert.equal(await core.overLimit('signin:other@b.co:203.0.113.9', 5, 60_000), false);
});

test('a stranger cannot use up a buyer\'s ticket quota', async () => {
  const ticket = '../netlify/functions/ticket.mjs';
  const body = { email: 'victim@test.dev', subject: 'help', body: 'please help me now' };
  for (let i = 0; i < 5; i++) await call(ticket, body, { headers: { 'x-nf-client-connection-ip': '198.51.100.1' } });
  const blocked = await call(ticket, body, { headers: { 'x-nf-client-connection-ip': '198.51.100.1' } });
  assert.equal(blocked.status, 429, 'the caller who spent the quota is capped');
  const owner = await call(ticket, body, { headers: { 'x-nf-client-connection-ip': '198.51.100.2' } });
  assert.equal(owner.status, 200, 'another caller for the same address is not');
});

test('resend answers before it looks anything up, and never 429s on the address cap', async () => {
  await core.issueKey('rs@test.dev', 'week', null);
  process.env.RESEND_API_KEY = 'test-resend';
  const real = globalThis.fetch;
  let mails = 0;
  globalThis.fetch = (url, opts = {}) => {
    if (String(url).startsWith('https://api.resend.com')) { mails++; return Promise.resolve(new Response('{"id":"m"}', { status: 200 })); }
    return real(url, opts);
  };
  try {
    const handler = (await import('../netlify/functions/resend.mjs')).default;
    const jobs = [];
    const send = ip => handler(new Request('https://useslate.net/.netlify/functions/resend', {
      method: 'POST', body: JSON.stringify({ email: 'rs@test.dev' }),
      headers: { 'content-type': 'application/json', 'x-nf-client-connection-ip': ip },
    }), { waitUntil: p => jobs.push(p) });
    const res = await send('192.0.2.1');
    assert.equal(res.status, 200);
    assert.equal(mails, 0, 'nothing sent before the answer');
    await Promise.all(jobs);
    assert.equal(mails, 1);
    for (let i = 2; i <= 7; i++) {
      assert.equal((await send(`192.0.2.${i}`)).status, 200);
      await Promise.all(jobs);
    }
    assert.equal(mails, 5, 'the address cap still holds the mail to five an hour');
  } finally {
    globalThis.fetch = real;
    delete process.env.RESEND_API_KEY;
  }
});

test('public posts need json and this site\'s origin', async () => {
  process.env.SLATE_SITE_URL = 'https://useslate.net';
  const ticket = '../netlify/functions/ticket.mjs';
  const body = { email: 'csrf@test.dev', subject: 'help', body: 'please help me now' };
  const tickets = async () => (await core.store().list({ prefix: 'ticket:' })).blobs.length;
  try {
    const before = await tickets();
    const plain = await call(ticket, body, { headers: { 'content-type': 'text/plain', 'x-nf-client-connection-ip': '198.51.100.10' } });
    assert.equal(plain.status, 415);
    assert.equal(plain.data.error, 'json_required');
    const foreign = await call(ticket, body, { headers: { origin: 'https://evil.example', 'x-nf-client-connection-ip': '198.51.100.11' } });
    assert.equal(foreign.status, 403);
    assert.equal(foreign.data.error, 'bad_origin');
    assert.equal(await tickets(), before, 'nothing written');
    const own = await call(ticket, body, { headers: { origin: 'https://useslate.net', 'x-nf-client-connection-ip': '198.51.100.12' } });
    assert.equal(own.status, 200);
    const none = await call(ticket, body, { headers: { 'x-nf-client-connection-ip': '198.51.100.13' } });
    assert.equal(none.status, 200, 'no origin (curl, the apps) passes');
    const app = await call('../netlify/functions/activate.mjs', { key: 'SLT-AAAA-AAAA-AAAA-AAAA', hwid: 'hwid-0009-aaaa' }, { headers: { 'content-type': 'text/plain' } });
    assert.notEqual(app.status, 415, 'activate is not guarded');
  } finally {
    delete process.env.SLATE_SITE_URL;
  }
});

test('verify takes the key in a POST body, and GET still answers', async () => {
  const a = await core.issueKey('verify-post@test.dev', 'week', null);
  const mod = '../netlify/functions/verify.mjs';
  const post = await call(mod, { key: a.key });
  assert.equal(post.status, 200);
  assert.equal(post.data.valid, true);
  const get = await call(mod, null, { method: 'GET', query: `?key=${a.key}` });
  assert.equal(get.status, 200);
  assert.deepEqual(get.data, post.data);
  assert.equal((await call(mod, { key: a.key }, { method: 'PUT' })).status, 405);
  assert.equal((await call(mod, { key: 'nope' })).status, 400);
});
