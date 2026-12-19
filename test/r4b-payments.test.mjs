// gift planning, the "before" read of a payment's effect, and undo-payment
// refusing a ref that names no payment.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { startBlobs } from './_blobs.mjs';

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
const freshIp = () => `10.42.${Math.floor(++ipN / 250)}.${ipN % 250}`;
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

test('after a gift, the recipient\'s own purchase renews their longest key, not the gift key', async () => {
  const email = 'r4b-giftee@test.dev';
  await core.putPending('nowpayments', 'r4b-own-1', { email, tier: 'month', price: 29.99 });
  assert.equal((await call(HOOK, ...nowpay('r4b-own-1'))).data.issued, true);
  const own = await core.getOrder(email);
  const ownEnd = core.expiresAt(own);

  await core.putPending('nowpayments', 'r4b-gift-1', { email, tier: 'day', price: 6.64, gift: true, senderEmail: 'r4b-sender@test.dev' });
  assert.equal((await call(HOOK, ...nowpay('r4b-gift-1'))).data.issued, true);
  const gift = (await core.keysFor(email)).find(a => a.key !== own.key);
  assert.ok(gift, 'the gift is its own key');

  await core.putPending('nowpayments', 'r4b-own-2', { email, tier: 'week', price: 14.24 });
  assert.equal((await call(HOOK, ...nowpay('r4b-own-2'))).data.issued, true);
  const ownAfter = await core.readKeyRecord(own.key);
  const giftAfter = await core.readKeyRecord(gift.key);
  assert.equal(ownAfter.orders, 2, 'the paid key was renewed');
  assert.ok(Math.abs(core.expiresAt(ownAfter) - (ownEnd + 7 * DAY)) < 5000);
  assert.equal(giftAfter.orders, 1, 'the gift key was left alone');
});

test('a manual confirm after a gift renews the recipient\'s own key too', async () => {
  const email = 'r4b-giftee2@test.dev';
  const own = await core.issueKey(email, 'month', null);
  await core.putPending('nowpayments', 'r4b-gift-2', { email, tier: 'day', price: 6.64, gift: true, senderEmail: 'r4b-sender@test.dev' });
  assert.equal((await call(HOOK, ...nowpay('r4b-gift-2'))).data.issued, true);
  await core.putPending('nowpayments', 'r4b-man-1', { email, tier: 'week', price: 14.24 });
  const r = await admin({ action: 'confirm', ref: 'r4b-man-1', provider: 'nowpayments' });
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.keys, [own.key]);
});

test('a refund of a renewal on a key kept only in the email record leaves that key alive', async () => {
  const email = 'r4b-legacy@test.dev';
  const s = core.store();
  const legacy = await core.planIssue(email, 'month', null, {});
  // the half-written case: no key: entry and no key record, only the email record
  await s.setJSON(core.orderId(email), legacy);
  const end = core.expiresAt(legacy);
  await core.putPending('nowpayments', 'r4b-lg-1', { email, tier: 'week', price: 14.24 });
  assert.equal((await call(HOOK, ...nowpay('r4b-lg-1'))).data.issued, true);
  const intent = await core.readIntent('nowpayments', 'r4b-lg-1');
  assert.equal(intent.keys[0], legacy.key, 'renewed, not replaced');
  assert.equal(intent.effects[0].kind, 'changed', 'the key predates the payment');
  await call(HOOK, ...nowpay('r4b-lg-1', { payment_status: 'refunded' }));
  const after = await core.readKeyRecord(legacy.key);
  assert.equal(after.revoked, false);
  assert.ok(Math.abs(core.expiresAt(after) - end) < 5000, 'only the added week came off');
});

test('undo-payment answers not_found for a ref that names no payment, and closes nothing', async () => {
  const r = await admin({ action: 'undo-payment', ref: 'r4b-typo-1', provider: 'paypal' });
  assert.equal(r.status, 404);
  assert.equal(r.data.error, 'not_found');
  assert.equal(await core.alreadyFulfilled('paypal', 'r4b-typo-1'), false);
});

test('undo-payment still closes a pending order with no payment written yet', async () => {
  await core.putPending('paypal', 'r4b-open-1', { email: 'r4b-open@test.dev', tier: 'week', price: 14.99 });
  const r = await admin({ action: 'undo-payment', ref: 'r4b-open-1', provider: 'paypal' });
  assert.equal(r.status, 200);
  assert.equal(await core.alreadyFulfilled('paypal', 'r4b-open-1'), true);
  assert.equal(await core.peekPending('paypal', 'r4b-open-1'), null);
});

test('the "nothing added" alert tells the owner how to refund a bundle part', () => {
  const src = readFileSync(new URL('../netlify/functions/payment-webhook.mjs', import.meta.url), 'utf8');
  assert.match(src, /for a bundle, refund only that part\\'s share: a partial refund changes no key\./);
});
