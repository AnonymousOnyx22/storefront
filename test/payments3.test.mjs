// third audit round: locks around refunds and referrals, strict reads on
// the paths that write, retired tiers, manual confirm retries.
// run with: npm test (no network: every outside call is faked).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startBlobs } from './_blobs.mjs';
import { createHmac } from 'node:crypto';

let core;
const DAY = 864e5;
const HOOK = '../netlify/functions/payment-webhook.mjs';
const ADMIN = '../netlify/functions/admin.mjs';
const realFetch = globalThis.fetch;
let stopBlobs;

before(async () => {
  stopBlobs = await startBlobs();
  for (const k of ['RESEND_API_KEY', 'DISCORD_WEBHOOK_URL', 'DISCORD_WEBHOOK_SALES', 'DISCORD_WEBHOOK_ERRORS', 'DISCORD_WEBHOOK_TICKETS', 'FLINT_ON_SALE', 'DISCORD_VERIFIED_ROLE_ID', 'DISCORD_BOT_TOKEN', 'ADMIN_TOTP_SECRET']) delete process.env[k];
  process.env.NOWPAYMENTS_API_KEY = 'k';
  process.env.NOWPAYMENTS_IPN_SECRET = 'ipn';
  process.env.ADMIN_TOKEN = 'admin-secret-token';
  core = await import('../netlify/lib/core.mjs');
});
after(async () => { globalThis.fetch = realFetch; await stopBlobs(); });
beforeEach(() => { globalThis.fetch = realFetch; });

let ipN = 0;
const freshIp = () => `10.7.${Math.floor(++ipN / 250)}.${ipN % 250}`;
const call = async (mod, body, { headers = {}, query = '' } = {}) => {
  const handler = (await import(mod)).default;
  const res = await handler(new Request('https://useslate.net/.netlify/functions/x' + query, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-nf-client-connection-ip': freshIp(), ...headers },
    body: JSON.stringify(body),
  }));
  let data = null;
  try { data = JSON.parse(await res.text()); } catch {}
  return { status: res.status, data };
};
const sortDeep = v => Array.isArray(v) ? v.map(sortDeep)
  : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, sortDeep(v[k])])) : v;
const nowpay = (ref, extra = {}) => {
  const body = { order_id: ref, payment_status: 'finished', price_amount: 999, price_currency: 'usd', payment_id: 1, ...extra };
  const sig = createHmac('sha512', 'ipn').update(JSON.stringify(sortDeep(body))).digest('hex');
  return [body, { query: '?p=nowpayments', headers: { 'x-nowpayments-sig': sig } }];
};
const admin = body => call(ADMIN, body, { headers: { 'x-admin-token': 'admin-secret-token' } });

async function savedPlan(ref, email, tier, price, existing, extra = {}) {
  const pending = { email, tier, price };
  await core.putPending('nowpayments', ref, pending);
  const evidence = { provider: 'nowpayments', ref, price };
  const accts = await core.planOrder(email, tier, existing, { renew: true, paid: price });
  for (const a of accts) a.evidence = [{ ...evidence }, ...(Array.isArray(a.evidence) ? a.evidence : [])];
  await core.writeIntent('nowpayments', ref, { v: 2, email, tier, ref, provider: 'nowpayments', keys: accts.map(a => a.key), accts, pending, evidence, committed: false, ...extra });
  return accts;
}

test('a refund waits while another payment for the address is being written', async () => {
  const email = 'refund-lock@test.dev';
  await core.putPending('nowpayments', 'rk-1', { email, tier: 'week', price: 14.24 });
  assert.equal((await call(HOOK, ...nowpay('rk-1'))).data.issued, true);
  const key = (await core.getOrder(email)).key;
  // a second payment for the same buyer holds the address
  assert.ok(await core.claimPayment('email', email));
  try {
    const busy = await call(HOOK, ...nowpay('rk-1', { payment_status: 'refunded' }));
    assert.equal(busy.status, 503, 'the refund does not write under another delivery');
    assert.equal((await core.getOrderByKey(key)).revoked, false);
  } finally { await core.releaseClaim('email', email); }
  const r = await call(HOOK, ...nowpay('rk-1', { payment_status: 'refunded' }));
  assert.equal(r.status, 200);
  assert.equal((await core.getOrderByKey(key)).revoked, true);
});

test('a retried early refund still leaves alone a key the payment never wrote', async () => {
  const email = 'early-retry@test.dev';
  const old = await core.issueKey(email, 'month', null);
  await savedPlan('er-r', email, 'month', 28.49, await core.getOrder(email));
  assert.ok(await core.claimPayment('email', email));
  try {
    // the first delivery closes the order, then finds the address busy
    assert.equal((await call(HOOK, ...nowpay('er-r', { payment_status: 'refunded' }))).status, 503);
  } finally { await core.releaseClaim('email', email); }
  const r = await call(HOOK, ...nowpay('er-r', { payment_status: 'refunded' }));
  assert.equal(r.status, 200);
  assert.equal((await core.getOrderByKey(old.key)).revoked, false, 'the old key was never paid by this payment');
  assert.equal((await call(HOOK, ...nowpay('er-r'))).data.ignored, 'duplicate');
});

test('a refund that cannot read a key is retried, not acknowledged', async () => {
  const email = 'refund-read@test.dev';
  await core.putPending('nowpayments', 'rr-1', { email, tier: 'week', price: 14.24 });
  assert.equal((await call(HOOK, ...nowpay('rr-1'))).data.issued, true);
  const acct = await core.getOrder(email);
  const s = core.store();
  const good = await s.get(core.orderKeyId(acct.key), { type: 'text' });
  await s.set(core.orderKeyId(acct.key), '{broken');
  const r = await call(HOOK, ...nowpay('rr-1', { payment_status: 'refunded' }));
  assert.equal(r.status, 500, 'the processor retries');
  await s.set(core.orderKeyId(acct.key), good);
  assert.equal((await call(HOOK, ...nowpay('rr-1', { payment_status: 'refunded' }))).status, 200);
  assert.equal((await core.getOrderByKey(acct.key)).revoked, true);
});

test('an upgrade whose key cannot be read is retried, not written off', async () => {
  const email = 'up-read@test.dev';
  const a = await core.issueKey(email, 'month', null);
  const s = core.store();
  const good = await s.get(core.orderKeyId(a.key), { type: 'text' });
  await s.set(core.orderKeyId(a.key), '{broken');
  await core.putPending('nowpayments', 'ur-1', { email, key: a.key, tier: 'life', upgrade: true, fromTier: 'month', priceDiff: 40, price: 40 });
  const r = await call(HOOK, ...nowpay('ur-1'));
  assert.equal(r.status, 500);
  await s.set(core.orderKeyId(a.key), good);
  const again = await call(HOOK, ...nowpay('ur-1'));
  assert.equal(again.data.issued, true);
  assert.equal((await core.getOrderByKey(a.key)).tier, 'life');
});

test('a payment for a tier retired since checkout is answered once, not retried forever', async () => {
  await core.putPending('nowpayments', 'rt-1', { email: 'retired@test.dev', tier: 'quarter', price: 59.99 });
  const r = await call(HOOK, ...nowpay('rt-1'));
  assert.equal(r.status, 200);
  assert.equal(r.data.ignored, 'retired_tier');
  assert.equal(await core.getOrder('retired@test.dev'), null);
});

test('a referral is paid once, never while the referrer is locked, and never inside the buyer lock', async () => {
  const referrer = 'referrer@test.dev';
  const ref = await core.issueKey(referrer, 'month', null);
  const end = core.expiresAt(ref);
  ref.referralCode = 'REFCODE1';
  await core.saveOrder(ref);
  await core.store().set('ref:REFCODE1', referrer);

  const buyer = 'referred@test.dev';
  await core.putPending('nowpayments', 'rf-1', { email: buyer, tier: 'week', price: 14.24, referralCode: 'REFCODE1' });
  assert.ok(await core.claimPayment('email', referrer));
  let first;
  try {
    first = await call(HOOK, ...nowpay('rf-1'));
  } finally { await core.releaseClaim('email', referrer); }
  assert.equal(first.status, 503, 'retried later instead of writing without the lock');
  assert.equal(core.expiresAt(await core.getOrderByKey(ref.key)), end, 'nothing written');
  assert.equal(await core.store().get('refused:REFCODE1:referred@test.dev'), null, 'the buyer is not marked used');
  // the buyer's key is out already and the buyer's address is free again
  assert.ok((await core.getOrder(buyer)).key);
  assert.ok(await core.claimPayment('email', buyer));
  await core.releaseClaim('email', buyer);

  const retry = await call(HOOK, ...nowpay('rf-1'));
  assert.equal(retry.data.issued, true);
  const after = await core.getOrderByKey(ref.key);
  assert.equal(core.expiresAt(after), end + 3 * DAY);
  assert.equal(after.referralUses, 1);
  assert.equal((await core.keysFor(buyer)).length, 1, 'the retry issued nothing new');
  // the same buyer paying again does not pay the referrer again
  await core.putPending('nowpayments', 'rf-2', { email: buyer, tier: 'week', price: 14.24, referralCode: 'REFCODE1' });
  assert.equal((await call(HOOK, ...nowpay('rf-2'))).data.issued, true);
  assert.equal(core.expiresAt(await core.getOrderByKey(ref.key)), end + 3 * DAY);
});

test('a manual confirm retried after a crash renews from the live key', async () => {
  const email = 'confirm-stale@test.dev';
  const base = await core.issueKey(email, 'month', null);
  const end = core.expiresAt(base);
  // confirm A saved its plan and died before writing it
  const pending = { email, tier: 'month', price: 29.99 };
  await core.putPending('paypal', 'MAN-1', pending);
  const evidence = { provider: 'paypal', ref: 'MAN-1', manual: true, price: 29.99 };
  const accts = await core.planOrder(email, 'month', await core.getOrder(email), { renew: true, paid: 29.99 });
  for (const a of accts) a.evidence = [{ ...evidence }, ...(a.evidence || [])];
  await core.writeIntent('paypal', 'MAN-1', { v: 2, manual: true, email, tier: 'month', ref: 'MAN-1', provider: 'paypal', keys: accts.map(a => a.key), accts, pending, evidence, committed: false });
  // payment B for the same key landed in between
  await core.issueKey(email, 'month', await core.getOrder(email));
  const r = await admin({ action: 'confirm', ref: 'MAN-1', provider: 'paypal' });
  assert.equal(r.status, 200);
  const rec = await core.getOrderByKey(base.key);
  assert.equal(rec.orders, 3, 'B was not written over');
  assert.ok(core.expiresAt(rec) >= end + 60 * DAY - 5000);
});

test('the mail queue alert names no buyer address', async () => {
  const email = 'mailq-alert@test.dev';
  const acct = await core.issueKey(email, 'week', null);
  await core.store().setJSON(`mailq:${acct.key}`, { key: acct.key, email, kind: 'key', tries: core.MAILQ_MAX_TRIES, next: 0 });
  process.env.DISCORD_WEBHOOK_ERRORS = 'https://discord.test/errors';
  const posts = [];
  globalThis.fetch = (url, opts = {}) => {
    if (String(url).startsWith('https://discord.test')) { posts.push(String(opts.body)); return Promise.resolve(new Response('{}')); }
    return realFetch(url, opts);
  };
  try {
    const { retryMail } = await import('../netlify/functions/scheduled-mailq.mjs');
    const out = await retryMail();
    assert.equal(out.gaveUp, 1);
  } finally { delete process.env.DISCORD_WEBHOOK_ERRORS; }
  assert.ok(posts.some(p => p.includes('KEY EMAIL FAILED')));
  assert.ok(!posts.join('\n').includes(email));
});

test('a resumed upgrade whose key was revoked meanwhile issues nothing', async () => {
  const email = 'up-lost@test.dev';
  const a = await core.issueKey(email, 'month', null);
  const b = await core.issueKey(email, 'flint-week', null);
  const pending = { email, key: a.key, tier: 'life', upgrade: true, fromTier: 'month', priceDiff: 40, price: 40 };
  await core.putPending('nowpayments', 'ul-1', pending);
  const evidence = { provider: 'nowpayments', ref: 'ul-1', price: 40 };
  const accts = await core.planOrder(email, 'life', a, { upgrade: true, renew: true, paid: 40 });
  for (const x of accts) x.evidence = [{ ...evidence }, ...(Array.isArray(x.evidence) ? x.evidence : [])];
  await core.writeIntent('nowpayments', 'ul-1', { v: 2, email, tier: 'life', ref: 'ul-1', provider: 'nowpayments', keys: accts.map(x => x.key), accts, pending, evidence, committed: false });
  // refunded before the retry
  const dead = await core.getOrderByKey(a.key);
  dead.revoked = true;
  await core.saveOrder(dead);
  const r = await call(HOOK, ...nowpay('ul-1'));
  assert.equal(r.status, 200);
  assert.equal(r.data.ignored, 'upgrade_key_missing');
  assert.equal((await core.keysFor(email)).some(k => k.tier === 'life'), false, 'no fresh life key');
  assert.equal((await core.getOrderByKey(a.key)).revoked, true);
  assert.equal((await core.getOrderByKey(b.key)).tier, 'flint-week', 'the other key is left alone');
});

test('an unreadable email record stops the payment instead of being written over', async () => {
  const email = 'legacy-broken@test.dev';
  const s = core.store();
  // an older key that lives only in the email record
  const legacy = await core.planIssue(email, 'month', null, {});
  await s.setJSON(core.orderId(email), legacy);
  await s.set(core.keyId(legacy.key), email);
  const good = await s.get(core.orderId(email), { type: 'text' });
  await s.set(core.orderId(email), '{broken');
  await core.putPending('nowpayments', 'lb-1', { email, tier: 'week', price: 14.24 });
  const r = await call(HOOK, ...nowpay('lb-1'));
  assert.equal(r.status, 500);
  assert.equal(await s.get(core.orderId(email), { type: 'text' }), '{broken');
  await s.set(core.orderId(email), good);
  assert.equal((await call(HOOK, ...nowpay('lb-1'))).data.issued, true);
  const rec = await core.getOrderByKey(legacy.key);
  assert.ok(rec);
  assert.equal(rec.orders, 2, 'renewed, not replaced');
  assert.ok(await s.get(core.orderKeyId(legacy.key), { type: 'json' }));
});

test('a refund that cannot read the buyer\'s other keys is retried before revoking', async () => {
  const email = 'role-read@test.dev';
  await core.putPending('nowpayments', 'rl-1', { email, tier: 'week', price: 14.24 });
  assert.equal((await call(HOOK, ...nowpay('rl-1'))).data.issued, true);
  const acct = await core.getOrder(email);
  acct.discordId = '424242';
  await core.saveOrder(acct);
  const s = core.store();
  const list = await s.get(`keys:${email}`, { type: 'text' });
  await s.set(`keys:${email}`, '{broken');
  Object.assign(process.env, { DISCORD_VERIFIED_ROLE_ID: 'role-v', DISCORD_BOT_TOKEN: 'test-bot-token', DISCORD_GUILD_ID: '111' });
  const calls = [];
  globalThis.fetch = (url, opts = {}) => {
    if (String(url).includes('discord.com')) { calls.push({ url: String(url), method: opts.method }); return Promise.resolve(new Response(null, { status: 204 })); }
    return realFetch(url, opts);
  };
  try {
    const r = await call(HOOK, ...nowpay('rl-1', { payment_status: 'refunded' }));
    assert.equal(r.status, 500);
    assert.equal((await core.getOrderByKey(acct.key)).revoked, false);
    await s.set(`keys:${email}`, list);
    assert.equal((await call(HOOK, ...nowpay('rl-1', { payment_status: 'refunded' }))).status, 200);
    assert.equal((await core.getOrderByKey(acct.key)).revoked, true);
    assert.ok(calls.some(c => c.method === 'DELETE' && c.url.includes('/members/424242/roles/role-v')));
  } finally {
    for (const k of ['DISCORD_VERIFIED_ROLE_ID', 'DISCORD_BOT_TOKEN', 'DISCORD_GUILD_ID']) delete process.env[k];
  }
});
