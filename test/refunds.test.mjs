// refunds take back exactly what one payment added: a key it minted, time
// or a tier it added to an existing key, never more, and never twice.
// run with: npm test (no network: every outside call is faked).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { startBlobs } from './_blobs.mjs';

let stopBlobs;
let core;
const DAY = 864e5;
const HOOK = '../netlify/functions/payment-webhook.mjs';
const realFetch = globalThis.fetch;

before(async () => {
  stopBlobs = await startBlobs();
  for (const k of ['RESEND_API_KEY', 'DISCORD_WEBHOOK_URL', 'DISCORD_WEBHOOK_SALES', 'DISCORD_WEBHOOK_ERRORS', 'DISCORD_WEBHOOK_TICKETS', 'FLINT_ON_SALE', 'DISCORD_VERIFIED_ROLE_ID', 'DISCORD_BOT_TOKEN']) delete process.env[k];
  process.env.NOWPAYMENTS_API_KEY = 'k';
  process.env.NOWPAYMENTS_IPN_SECRET = 'ipn';
  core = await import('../netlify/lib/core.mjs');
});
after(async () => { globalThis.fetch = realFetch; await stopBlobs(); });
beforeEach(() => { globalThis.fetch = realFetch; });

let ipN = 0;
const freshIp = () => `10.9.${Math.floor(++ipN / 250)}.${ipN % 250}`;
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
const near = (a, b) => Math.abs(a - b) < 5000;

test('a refund of a renewal takes off only the time it added, once', async () => {
  const email = 'rf-renew@test.dev';
  const base = await core.issueKey(email, 'month', null);
  const end = core.expiresAt(base);
  await core.putPending('nowpayments', 'rf-1', { email, tier: 'week', price: 14.24 });
  assert.equal((await call(HOOK, ...nowpay('rf-1'))).data.issued, true);
  assert.ok(near(core.expiresAt(await core.getOrderByKey(base.key)), end + 7 * DAY));
  assert.equal((await call(HOOK, ...nowpay('rf-1', { payment_status: 'refunded' }))).status, 200);
  const after = await core.getOrderByKey(base.key);
  assert.equal(after.revoked, false, 'the month the buyer paid for before stays');
  assert.equal(after.tier, 'month');
  assert.ok(near(core.expiresAt(after), end));
  await call(HOOK, ...nowpay('rf-1', { payment_status: 'refunded' }));
  assert.ok(near(core.expiresAt(await core.getOrderByKey(base.key)), end), 'a retried refund takes nothing more');
});

test('a refund of a payment a permanent key absorbed leaves the key alone', async () => {
  const email = 'rf-life@test.dev';
  const life = await core.issueKey(email, 'life', null);
  await core.putPending('nowpayments', 'rf-2', { email, tier: 'day', price: 6.64 });
  await call(HOOK, ...nowpay('rf-2'));
  await call(HOOK, ...nowpay('rf-2', { payment_status: 'refunded' }));
  const after = await core.getOrderByKey(life.key);
  assert.equal(after.revoked, false);
  assert.equal(after.tier, 'life');
});

test('a refund of an upgrade puts the key back on its old tier and end', async () => {
  const email = 'rf-up@test.dev';
  const wk = await core.issueKey(email, 'week', null);
  const end = core.expiresAt(wk);
  await core.putPending('nowpayments', 'rf-3', { email, key: wk.key, tier: 'life', upgrade: true, fromTier: 'week', priceDiff: 55, price: 55 });
  assert.equal((await call(HOOK, ...nowpay('rf-3'))).data.issued, true);
  assert.equal((await core.getOrderByKey(wk.key)).tier, 'life');
  await call(HOOK, ...nowpay('rf-3', { payment_status: 'refunded' }));
  const after = await core.getOrderByKey(wk.key);
  assert.equal(after.revoked, false);
  assert.equal(after.tier, 'week');
  assert.ok(near(core.expiresAt(after), end));
});

test('a gift to an existing customer is its own key, and taking it back touches nothing else', async () => {
  const to = 'rf-victim@test.dev';
  const life = await core.issueKey(to, 'life', null);
  await core.putPending('nowpayments', 'rf-4', { email: to, tier: 'day', price: 6.64, gift: true, senderEmail: 'rf-sender@test.dev' });
  assert.equal((await call(HOOK, ...nowpay('rf-4'))).data.issued, true);
  const keys = await core.keysFor(to);
  assert.equal(keys.length, 2, 'the gift is a new key');
  const gift = keys.find(a => a.key !== life.key);
  assert.equal(gift.tier, 'day');
  assert.equal((await core.getOrderByKey(life.key)).orders, 1, 'the permanent key was not renewed');
  await call(HOOK, ...nowpay('rf-4', { payment_status: 'refunded' }));
  assert.equal((await core.getOrderByKey(gift.key)).revoked, true);
  assert.equal((await core.getOrderByKey(life.key)).revoked, false, "the recipient's own key stays live");
  // a bundle gift: both parts new keys, the recipient's timed key untouched
  const to2 = 'rf-victim2@test.dev';
  const mo = await core.issueKey(to2, 'month', null);
  await core.putPending('nowpayments', 'rf-4b', { email: to2, tier: 'bundle-day', price: 10.62, gift: true, senderEmail: 'rf-sender@test.dev' });
  await call(HOOK, ...nowpay('rf-4b'));
  assert.equal((await core.keysFor(to2)).length, 3);
  assert.equal(core.expiresAt(await core.getOrderByKey(mo.key)), core.expiresAt(mo));
});

test('a refund of the payment that minted a key keeps the time a later payment added', async () => {
  const email = 'rf-first@test.dev';
  await core.putPending('nowpayments', 'rf-5a', { email, tier: 'week', price: 14.24 });
  await call(HOOK, ...nowpay('rf-5a'));
  const key = (await core.getOrder(email)).key;
  await core.putPending('nowpayments', 'rf-5b', { email, tier: 'week', price: 14.24 });
  await call(HOOK, ...nowpay('rf-5b'));
  const end = core.expiresAt(await core.getOrderByKey(key));
  await call(HOOK, ...nowpay('rf-5a', { payment_status: 'refunded' }));
  const after = await core.getOrderByKey(key);
  assert.equal(after.revoked, false, 'the second payment still stands');
  assert.ok(near(core.expiresAt(after), end - 7 * DAY));
  await call(HOOK, ...nowpay('rf-5b', { payment_status: 'refunded' }));
  assert.equal(core.isActive(await core.getOrderByKey(key)), false, 'both refunded: nothing paid for is left');
});

test('an older payment saved without effects never revokes a key it only renewed', async () => {
  const email = 'rf-legacy@test.dev';
  const base = await core.issueKey(email, 'month', null);
  await core.putPending('nowpayments', 'rf-6', { email, tier: 'week', price: 14.24 });
  await call(HOOK, ...nowpay('rf-6'));
  const intent = await core.readIntent('nowpayments', 'rf-6');
  delete intent.effects;
  await core.writeIntent('nowpayments', 'rf-6', intent);
  await call(HOOK, ...nowpay('rf-6', { payment_status: 'refunded' }));
  const after = await core.getOrderByKey(base.key);
  assert.equal(after.revoked, false);
  assert.equal(after.history[0].what, 'flagged');
});
