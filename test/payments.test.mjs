// tests for payments, key issuance and accounts: exactly-once fulfilment,
// provider signatures, refunds, upgrades, rate limits and the download.
// run with: npm test (no network: every outside call is faked).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { startBlobs } from './_blobs.mjs';

let stopBlobs;
let core;
const DAY = 864e5;
const HOOK = '../netlify/functions/payment-webhook.mjs';
const realFetch = globalThis.fetch;

before(async () => {
  stopBlobs = await startBlobs();
  for (const k of ['RESEND_API_KEY', 'DISCORD_WEBHOOK_URL', 'DISCORD_WEBHOOK_SALES', 'DISCORD_WEBHOOK_ERRORS', 'DISCORD_WEBHOOK_TICKETS', 'FLINT_ON_SALE', 'SLATE_DEMO', 'CONTEXT']) delete process.env[k];
  core = await import('../netlify/lib/core.mjs');
});
after(async () => { globalThis.fetch = realFetch; await stopBlobs(); });
beforeEach(() => { globalThis.fetch = realFetch; });

let ipN = 0;
const freshIp = () => `10.0.${Math.floor(++ipN / 250)}.${ipN % 250}`;
const call = async (mod, body, { method = 'POST', headers = {}, query = '' } = {}) => {
  const handler = (await import(mod)).default;
  const init = { method, headers: { 'content-type': 'application/json', 'x-nf-client-connection-ip': freshIp(), ...headers } };
  if (method !== 'GET' && method !== 'HEAD') init.body = typeof body === 'string' ? body : JSON.stringify(body);
  const res = await handler(new Request('https://useslate.net/.netlify/functions/x' + query, init));
  const text = method === 'HEAD' ? '' : await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch {}
  return { status: res.status, data, text, headers: res.headers };
};
const jsonRes = (body, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));

/* ---------------- input handling ---------------- */

test('json that is not an object is a 400, not a crash', async () => {
  assert.deepEqual(core.readBody({ body: 'null' }), {});
  assert.equal(core.badJson({ body: 'null' }), true);
  assert.equal(core.badJson({ body: '[1]' }), true);
  assert.equal(core.badJson({ body: '{"a":1}' }), false);
  assert.equal(core.badJson({ body: '' }), false);
  for (const mod of ['checkout', 'signin', 'resend', 'account', 'upgrade', 'gift', 'activate']) {
    const r = await call(`../netlify/functions/${mod}.mjs`, 'null');
    assert.equal(r.status, 400, mod);
  }
});

test('csv quotes carriage returns too', () => {
  assert.equal(core.csvCell('a\rb'), '"a\rb"');
  assert.equal(core.csvCell('-2+3'), "'-2+3");
});

/* ---------------- issuance rules ---------------- */

test('a renewal for one product finds that product key even when the email points at another', async () => {
  const email = 'multi@test.dev';
  const onyx = await core.issueKey(email, 'life', null);
  const flint = await core.issueKey(email, 'flint-week', onyx);
  assert.notEqual(flint.key, onyx.key);
  // the email record still shows the permanent onyx key
  const rec = await core.getOrder(email);
  assert.equal(rec.key, onyx.key);
  const again = await core.issueKey(email, 'flint-month', rec);
  assert.equal(again.key, flint.key, 'renewed the flint key instead of minting a third');
  assert.ok(core.expiresAt(again) >= core.expiresAt(flint) + 30 * DAY - 1000);
  assert.equal((await core.keysFor(email)).length, 2);
});

test('a shorter renewal adds time and keeps the longer tier', async () => {
  const a = await core.issueKey('short@test.dev', 'month', null);
  const end = core.expiresAt(a);
  const b = await core.issueKey('short@test.dev', 'day', a);
  assert.equal(b.tier, 'month');
  assert.ok(Math.abs(core.expiresAt(b) - (end + DAY)) < 1000);
});

test('a revoked key is never revived by a purchase: a fresh key is minted', async () => {
  const email = 'chargeback@test.dev';
  const a = await core.issueKey(email, 'month', null);
  a.revoked = true; a.revokedAt = Date.now(); a.revokedReason = 'reversal';
  await core.saveOrder(a);
  const b = await core.issueKey(email, 'day', await core.getOrder(email));
  assert.notEqual(b.key, a.key);
  assert.equal(b.revoked, false);
  assert.equal((await core.getOrderByKey(a.key)).revoked, true, 'the charged-back key stays dead');
  assert.equal((await core.getOrder(email)).key, b.key, 'the email now shows the working key');
});

test('an upgrade never ends sooner than the key already would', async () => {
  const email = 'up-long@test.dev';
  let a = await core.issueKey(email, 'day', null);
  for (let i = 0; i < 9; i++) a = await core.issueKey(email, 'day', a);
  const before = core.expiresAt(a);
  assert.ok(before > Date.now() + 9 * DAY);
  const b = await core.issueKey(email, 'week', a, { upgrade: true });
  assert.equal(b.key, a.key);
  assert.equal(b.tier, 'week');
  assert.ok(core.expiresAt(b) >= before - 1000);
});

test('bundle tiers go through planOrder and renew per product', async () => {
  await assert.rejects(core.issueKey('b@test.dev', 'bundle-week', null), /bundle_tier/);
  const email = 'bundle@test.dev';
  const onyx = await core.issueKey(email, 'week', null);
  const keys = await core.issueOrder(email, 'bundle-month', await core.getOrder(email), { paid: 47.98 });
  assert.equal(keys.length, 2);
  assert.equal(keys[0].key, onyx.key, 'the onyx half renewed the onyx key');
  assert.equal(core.TIERS[keys[1].tier].product, 'flint');
  const spent = keys[0].spent - onyx.spent + keys[1].spent;
  assert.ok(Math.abs(spent - 47.98) < 0.02, 'revenue is the bundle price, not two list prices');
});

test('saving a second key does not flip which key the email shows', async () => {
  const email = 'flip@test.dev';
  const onyx = await core.issueKey(email, 'life', null);
  const flint = await core.issueKey(email, 'flint-day', onyx);
  flint.note = 'edited';
  await core.saveOrder(flint);
  assert.equal((await core.getOrder(email)).key, onyx.key);
});

test('1-day keys get no "expires tomorrow" reminder', async () => {
  const d = await core.issueKey('remind-d@test.dev', 'day', null);
  const m = await core.issueKey('remind-m@test.dev', 'month', null);
  assert.equal(core.remindable(d), false);
  assert.equal(core.remindable(m), true);
});

test('listOrders reads every key record', async () => {
  const rows = await core.listOrders();
  assert.ok(rows.length >= 10);
  assert.equal(new Set(rows.map(r => r.key)).size, rows.length);
});

/* ---------------- exactly-once fulfilment ---------------- */

const nowpay = (ref, extra = {}) => {
  process.env.NOWPAYMENTS_API_KEY = 'k';
  process.env.NOWPAYMENTS_IPN_SECRET = 'ipn';
  const sortDeep = v => Array.isArray(v) ? v.map(sortDeep)
    : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, sortDeep(v[k])])) : v;
  const body = { order_id: ref, payment_status: 'finished', price_amount: 999, price_currency: 'usd', payment_id: 1, ...extra };
  const sig = createHmac('sha512', 'ipn').update(JSON.stringify(sortDeep(body))).digest('hex');
  return [body, { query: '?p=nowpayments', headers: { 'x-nowpayments-sig': sig } }];
};

test('a crash after the plan was saved reuses the same key on retry', async () => {
  const email = 'crash@test.dev';
  const ref = 'crash-ref';
  await core.putPending('nowpayments', ref, { email, tier: 'month', price: 28.49 });
  // what a delivery that died after saving its plan leaves behind
  const accts = await core.planOrder(email, 'month', null, { renew: true, paid: 28.49 });
  await core.writeIntent('nowpayments', ref, { v: 2, email, tier: 'month', keys: accts.map(a => a.key), accts, pending: { email, tier: 'month', price: 28.49 }, evidence: { provider: 'nowpayments', ref }, committed: false });
  const r = await call(HOOK, ...nowpay(ref));
  assert.equal(r.status, 200);
  assert.equal(r.data.issued, true);
  const rec = await core.getOrder(email);
  assert.equal(rec.key, accts[0].key, 'the planned key, not a second one');
  assert.equal(rec.orders, 1);
  assert.equal(await core.store().get(core.payId('nowpayments', ref)), null, 'pending dropped only at the end');
  const again = await call(HOOK, ...nowpay(ref));
  assert.equal(again.data.ignored, 'duplicate');
});

test('a crash after the keys were written does not stack a renewal twice', async () => {
  const email = 'crash2@test.dev';
  const first = await core.issueKey(email, 'month', null);
  const ref = 'crash-ref-2';
  const pending = { email, tier: 'month', price: 29.99 };
  await core.putPending('nowpayments', ref, pending);
  const accts = await core.planOrder(email, 'month', await core.getOrder(email), { renew: true, paid: 29.99 });
  for (const a of accts) await core.commitIssue(a);
  await core.writeIntent('nowpayments', ref, { v: 2, email, tier: 'month', keys: accts.map(a => a.key), accts, pending, evidence: { provider: 'nowpayments', ref }, committed: true });
  const r = await call(HOOK, ...nowpay(ref));
  assert.equal(r.status, 200);
  const rec = await core.getOrderByKey(first.key);
  assert.equal(rec.orders, 2, 'renewed once, not twice');
  assert.ok(core.expiresAt(rec) < Date.now() + 61 * DAY);
});

test('a crash between a new key\'s writes finishes it on retry, never renews it twice', async () => {
  const email = 'half@test.dev', ref = 'half-ref', pending = { email, tier: 'month', price: 29.99 };
  await core.putPending('nowpayments', ref, pending);
  const accts = await core.planOrder(email, 'month', null, { renew: true, paid: 29.99 });
  const evidence = { provider: 'nowpayments', ref };
  for (const a of accts) a.evidence = [{ ...evidence }];
  await core.writeIntent('nowpayments', ref, { v: 2, email, tier: 'month', keys: accts.map(a => a.key), accts, pending, evidence, committed: false });
  // the older write order: only the email record landed
  await core.store().setJSON(core.orderId(email), accts[0]);
  assert.equal((await call(HOOK, ...nowpay(ref))).data.issued, true);
  const rec = await core.getOrderByKey(accts[0].key);
  assert.equal(rec.orders, 1);
  assert.ok(core.expiresAt(rec) < Date.now() + 31 * DAY);
  assert.deepEqual(await core.store().get(`keys:${email}`, { type: 'json' }), [accts[0].key]);
  assert.ok(await core.store().get(core.orderKeyId(accts[0].key), { type: 'json' }), 'the key record is written now');
});

test('a crash after only the key record was written finishes the rest on retry', async () => {
  const email = 'half2@test.dev', ref = 'half-ref-2', pending = { email, tier: 'month', price: 29.99 };
  await core.putPending('nowpayments', ref, pending);
  const accts = await core.planOrder(email, 'month', null, { renew: true, paid: 29.99 });
  const evidence = { provider: 'nowpayments', ref };
  for (const a of accts) a.evidence = [{ ...evidence }];
  await core.writeIntent('nowpayments', ref, { v: 2, email, tier: 'month', keys: accts.map(a => a.key), accts, pending, evidence, committed: false });
  // the new write order's first write
  await core.store().setJSON(core.orderKeyId(accts[0].key), accts[0]);
  assert.equal((await call(HOOK, ...nowpay(ref))).data.issued, true);
  assert.equal((await core.getOrder(email)).key, accts[0].key);
  assert.deepEqual(await core.store().get(`keys:${email}`, { type: 'json' }), [accts[0].key]);
  assert.equal((await core.getOrderByKey(accts[0].key)).orders, 1);
});

test('a store error before issuing is a 5xx (the processor retries), never an ack', async () => {
  const ref = 'store-down';
  await core.putPending('nowpayments', ref, { email: 'down@test.dev', tier: 'week' });
  // an unreadable intent record makes the read throw, like a store outage
  await core.store().set(core.intentId('nowpayments', ref), '{broken');
  const r = await call(HOOK, ...nowpay(ref));
  assert.equal(r.status, 500);
  assert.ok(await core.store().get(core.payId('nowpayments', ref)), 'the pending order is still there for the retry');
  await core.store().delete(core.intentId('nowpayments', ref));
  // and the claim was let go, so the retry goes through at once
  const ok = await call(HOOK, ...nowpay(ref));
  assert.equal(ok.data.issued, true);
});

test('only one delivery holds a claim, and a released claim can be taken again', async () => {
  assert.equal(await core.claimPayment('x', 'c1'), true);
  assert.equal(await core.claimPayment('x', 'c1'), false);
  await core.releaseClaim('x', 'c1');
  assert.equal(await core.claimPayment('x', 'c1'), true);
});

/* ---------------- cryptomus ---------------- */

const cryptomusSign = (obj, key) => {
  const php = JSON.stringify(obj).replace(/\//g, '\\/')
    .replace(/[\u0080-\uffff]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  return createHash('md5').update(Buffer.from(php).toString('base64') + key).digest('hex');
};

test('cryptomus: the body sign is checked the way cryptomus makes it', async () => {
  process.env.CRYPTOMUS_MERCHANT = 'm';
  process.env.CRYPTOMUS_KEY = 'cm-key';
  const { providerById } = await import('../netlify/lib/payments.mjs');
  const p = providerById('cryptomus');
  const body = { type: 'payment', uuid: 'u-1', order_id: 'cm-1', status: 'paid', amount: '14.24', currency: 'USD', url: 'https://pay.cryptomus.com/x/y', note: 'caf\u00e9' };
  const signed = JSON.stringify({ ...body, sign: cryptomusSign(body, 'cm-key') });
  assert.equal(p.verify(signed, {}), true);
  assert.equal(p.verify(JSON.stringify({ ...body, sign: cryptomusSign(body, 'wrong') }), {}), false);
  assert.equal(p.verify(JSON.stringify(body), {}), false, 'no sign, no pass');
  assert.equal(p.verify(JSON.stringify({ ...body, status: 'paid_over', sign: cryptomusSign(body, 'cm-key') }), {}), false, 'a changed body fails');

  // end to end, with no header at all: the provider is found from the body
  await core.putPending('cryptomus', 'cm-1', { email: 'cm@test.dev', tier: 'week', price: 14.24 });
  const r = await call(HOOK, signed);
  assert.equal(r.status, 200);
  assert.equal(r.data.issued, true);
  assert.equal((await core.getOrder('cm@test.dev')).tier, 'week');
});

test('a crypto callback for another amount or currency issues nothing', async () => {
  const email = 'amount@test.dev';
  const ref = 'amount-ref';
  await core.putPending('nowpayments', ref, { email, tier: 'month', price: 28.49 });
  const low = await call(HOOK, ...nowpay(ref, { price_amount: 1 }));
  assert.equal(low.data.ignored, 'amount_mismatch');
  assert.equal(await core.getOrder(email), null);
  assert.ok(await core.store().get(core.payId('nowpayments', ref)), 'the pending order stays for a manual confirm');
  const eur = await call(HOOK, ...nowpay(ref, { price_amount: 28.49, price_currency: 'eur' }));
  assert.equal(eur.data.ignored, 'amount_mismatch');
  assert.equal(await core.getOrder(email), null);
  const none = await call(HOOK, ...nowpay(ref, { price_amount: undefined, price_currency: undefined }));
  assert.equal(none.data.ignored, 'amount_mismatch', 'no amount is no match');
  const ok = await call(HOOK, ...nowpay(ref, { price_amount: 28.49 }));
  assert.equal(ok.data.issued, true);
  const ev = (await core.getOrder(email)).evidence[0];
  assert.equal(ev.paymentId, '1');
  assert.equal(ev.amount, '28.49');
  assert.equal(ev.currency, 'USD');

  process.env.CRYPTOMUS_MERCHANT = 'm';
  process.env.CRYPTOMUS_KEY = 'cm-key';
  await core.putPending('cryptomus', 'cm-amt', { email: 'cm-amt@test.dev', tier: 'week', price: 14.24 });
  const cm = (amount, currency = 'USD') => {
    const b = { type: 'payment', uuid: 'u-amt', order_id: 'cm-amt', status: 'paid', amount, currency };
    return JSON.stringify({ ...b, sign: cryptomusSign(b, 'cm-key') });
  };
  const cmLow = await call(HOOK, cm('1.00'));
  assert.equal(cmLow.data.ignored, 'amount_mismatch');
  assert.equal(await core.getOrder('cm-amt@test.dev'), null);
  const cmOk = await call(HOOK, cm('14.24'));
  assert.equal(cmOk.data.issued, true);
  assert.equal((await core.getOrder('cm-amt@test.dev')).evidence[0].paymentId, 'u-amt');
});

test('a second nowpayments payment on a finished order alerts once', async () => {
  process.env.DISCORD_WEBHOOK_ERRORS = 'https://discord.test/errors';
  const posts = [];
  globalThis.fetch = (url, opts = {}) => {
    if (String(url).startsWith('https://discord.test')) { posts.push(String(opts.body)); return jsonRes({}); }
    return realFetch(url, opts);
  };
  try {
    const ref = 'repeat-ref';
    await core.putPending('nowpayments', ref, { email: 'repeat@test.dev', tier: 'week', price: 14.24 });
    const first = await call(HOOK, ...nowpay(ref, { payment_id: 101 }));
    assert.equal(first.data.issued, true);
    const keys = (await core.keysFor('repeat@test.dev')).length;
    posts.length = 0;
    const second = await call(HOOK, ...nowpay(ref, { payment_id: 102, actually_paid: 0.001, pay_currency: 'btc' }));
    assert.equal(second.data.ignored, 'duplicate');
    const alerts = () => posts.filter(p => p.includes('SECOND PAYMENT ON A FINISHED ORDER')).length;
    assert.equal(alerts(), 1);
    assert.equal((await core.keysFor('repeat@test.dev')).length, keys, 'no second key');
    await call(HOOK, ...nowpay(ref, { payment_id: 102 }));
    assert.equal(alerts(), 1, 'the same repeat alerts once');
    await call(HOOK, ...nowpay(ref, { payment_id: 101 }));
    assert.equal(alerts(), 1, 'a replay of the first payment is silent');
  } finally {
    delete process.env.DISCORD_WEBHOOK_ERRORS;
  }
});

test('every invoice names its provider in the callback url', async () => {
  process.env.CRYPTOMUS_MERCHANT = 'm';
  process.env.CRYPTOMUS_KEY = 'cm-key';
  const sent = [];
  globalThis.fetch = (url, opts = {}) => {
    sent.push(String(opts.body || ''));
    if (String(url).includes('cryptomus')) return jsonRes({ result: { url: 'https://pay.cryptomus.com/i' } });
    return jsonRes({ invoice_url: 'https://nowpayments.io/i' });
  };
  const { providerById } = await import('../netlify/lib/payments.mjs');
  await providerById('cryptomus').create({ tier: 'week', email: 'a@b.co', origin: 'https://useslate.net' });
  await providerById('nowpayments').create({ tier: 'week', email: 'a@b.co', origin: 'https://useslate.net' });
  assert.ok(sent[0].includes('payment-webhook?p=cryptomus'));
  assert.ok(sent[1].includes('payment-webhook?p=nowpayments'));
});

/* ---------------- paypal ---------------- */

function paypalMock(state) {
  return (url, opts = {}) => {
    const u = String(url);
    if (!u.includes('paypal.com')) return realFetch(url, opts);
    if (u.endsWith('/v1/oauth2/token')) return jsonRes({ access_token: 'tok', expires_in: 3600 });
    if (u.endsWith('/verify-webhook-signature')) {
      state.verified = JSON.parse(opts.body).webhook_event;
      return jsonRes({ verification_status: 'SUCCESS' });
    }
    if (u.endsWith('/capture')) {
      state.captures = (state.captures || 0) + 1;
      if (state.capture === 'already') return jsonRes({ name: 'UNPROCESSABLE_ENTITY', details: [{ issue: 'ORDER_ALREADY_CAPTURED' }] }, 422);
      return jsonRes(state.order);
    }
    if (/\/v2\/checkout\/orders\/[^/]+$/.test(u)) return jsonRes(state.order);
    return jsonRes({}, 404);
  };
}
const ppOrder = (id, ref, status, amount) => ({
  id, status: 'COMPLETED', payer: { email_address: 'payer@pp.test', payer_id: 'P1' },
  purchase_units: [{ reference_id: ref, payments: { captures: [{ id: `CAP-${id}`, status, amount: { value: amount, currency_code: 'USD' }, create_time: '2026-12-18T00:00:00Z' }] } }],
});
const ppHeaders = { 'paypal-transmission-id': 't1', 'paypal-transmission-sig': 's1', 'paypal-auth-algo': 'SHA256withRSA', 'paypal-cert-url': 'https://api.paypal.com/c', 'paypal-transmission-time': 'now' };

test('paypal: an order already captured by an earlier attempt still issues the key', async () => {
  Object.assign(process.env, { PAYPAL_CLIENT_ID: 'c', PAYPAL_SECRET: 's', PAYPAL_WEBHOOK_ID: 'w', PAYPAL_SANDBOX: '1' });
  const state = { capture: 'already', order: ppOrder('PP1', 'pp-ref-1', 'COMPLETED', '29.99') };
  globalThis.fetch = paypalMock(state);
  await core.putPending('paypal', 'pp-ref-1', { email: 'pp@test.dev', tier: 'month', price: 29.99, paypalOrderId: 'PP1' });
  const event = { event_type: 'CHECKOUT.ORDER.APPROVED', resource: { id: 'PP1', purchase_units: [{ reference_id: 'pp-ref-1' }] } };
  const raw = JSON.stringify(event);
  const r = await call(HOOK, raw, { headers: ppHeaders });
  assert.equal(r.status, 200);
  assert.equal(r.data.issued, true);
  assert.deepEqual(state.verified, event, 'the event went to paypal as sent');
  const acct = await core.getOrder('pp@test.dev');
  assert.equal(acct.evidence[0].captureId, 'CAP-PP1');
  const idx = await core.store().get('cap:CAP-PP1', { type: 'json' });
  assert.deepEqual(idx.keys, [acct.key]);
});

test('paypal: a held capture issues nothing until CAPTURE.COMPLETED arrives', async () => {
  const state = { order: ppOrder('PP2', 'pp-ref-2', 'PENDING', '14.99') };
  globalThis.fetch = paypalMock(state);
  await core.putPending('paypal', 'pp-ref-2', { email: 'held@test.dev', tier: 'week', price: 14.99, paypalOrderId: 'PP2' });
  const approved = { event_type: 'CHECKOUT.ORDER.APPROVED', resource: { id: 'PP2', purchase_units: [{ reference_id: 'pp-ref-2' }] } };
  const r = await call(HOOK, approved, { headers: ppHeaders });
  assert.equal(r.data.ignored, 'capture_pending');
  assert.equal(await core.getOrder('held@test.dev'), null);
  const done = { event_type: 'PAYMENT.CAPTURE.COMPLETED', resource: { id: 'CAP-PP2', status: 'COMPLETED', custom_id: 'pp-ref-2', amount: { value: '14.99', currency_code: 'USD' }, supplementary_data: { related_ids: { order_id: 'PP2' } } } };
  const r2 = await call(HOOK, done, { headers: ppHeaders });
  assert.equal(r2.data.issued, true);
  assert.equal((await core.getOrder('held@test.dev')).tier, 'week');
});

test('paypal: an underpaid capture issues nothing', async () => {
  const state = { order: ppOrder('PP3', 'pp-ref-3', 'COMPLETED', '0.01') };
  globalThis.fetch = paypalMock(state);
  await core.putPending('paypal', 'pp-ref-3', { email: 'cheap@test.dev', tier: 'life', price: 69.99, paypalOrderId: 'PP3' });
  const r = await call(HOOK, { event_type: 'CHECKOUT.ORDER.APPROVED', resource: { id: 'PP3', purchase_units: [{ reference_id: 'pp-ref-3' }] } }, { headers: ppHeaders });
  assert.equal(r.data.ignored, 'amount_mismatch');
  assert.equal(await core.getOrder('cheap@test.dev'), null);
});

test('paypal: a full refund revokes, a partial refund only flags, and a re-buy mints a fresh key', async () => {
  globalThis.fetch = paypalMock({});
  const acct = await core.getOrder('pp@test.dev');
  const refund = value => ({ event_type: 'PAYMENT.CAPTURE.REFUNDED', resource: { id: 'R1', amount: { value }, links: [{ rel: 'up', href: 'https://api.paypal.com/v2/payments/captures/CAP-PP1' }] } });
  const partial = await call(HOOK, refund('5.00'), { headers: ppHeaders });
  assert.equal(partial.status, 200);
  assert.equal((await core.getOrderByKey(acct.key)).revoked, false);
  const full = await call(HOOK, refund('29.99'), { headers: ppHeaders });
  assert.equal(full.data.clawback, 'refund');
  const dead = await core.getOrderByKey(acct.key);
  assert.equal(dead.revoked, true);
  assert.equal(dead.revokedReason, 'refund');
  const rebuy = await core.issueKey('pp@test.dev', 'day', await core.getOrder('pp@test.dev'));
  assert.notEqual(rebuy.key, acct.key);
  assert.equal((await core.getOrderByKey(acct.key)).revoked, true);
});

test('paypal: a reversal (refund-shaped resource, no custom_id) takes the payment back', async () => {
  const state = { order: ppOrder('PP9', 'pp-ref-9', 'COMPLETED', '14.99') };
  globalThis.fetch = paypalMock(state);
  await core.putPending('paypal', 'pp-ref-9', { email: 'rev@test.dev', tier: 'week', price: 14.99, paypalOrderId: 'PP9' });
  await call(HOOK, { event_type: 'CHECKOUT.ORDER.APPROVED', resource: { id: 'PP9', purchase_units: [{ reference_id: 'pp-ref-9' }] } }, { headers: ppHeaders });
  const acct = await core.getOrder('rev@test.dev');
  const reversal = { event_type: 'PAYMENT.CAPTURE.REVERSED', resource: { id: 'RV-1', status: 'COMPLETED', amount: { value: '14.99', currency_code: 'USD' },
    links: [{ rel: 'self', href: 'https://api.paypal.com/v2/payments/refunds/RV-1' }, { rel: 'up', href: 'https://api.paypal.com/v2/payments/captures/CAP-PP9' }] } };
  // while the order holds its claim, the reversal waits (it found the order through cap:)
  assert.ok(await core.claimPayment('paypal', 'pp-ref-9'));
  try { assert.equal((await call(HOOK, reversal, { headers: ppHeaders })).status, 503); }
  finally { await core.releaseClaim('paypal', 'pp-ref-9'); }
  const r = await call(HOOK, reversal, { headers: ppHeaders });
  assert.equal(r.data.clawback, 'reversal');
  assert.equal((await core.getOrderByKey(acct.key)).revoked, true);
});

test('paypal: a dispute only flags; a dispute decided for the buyer takes the payment back', async () => {
  const state = { order: ppOrder('PP10', 'pp-ref-10', 'COMPLETED', '14.99') };
  globalThis.fetch = paypalMock(state);
  await core.putPending('paypal', 'pp-ref-10', { email: 'dsp@test.dev', tier: 'week', price: 14.99, paypalOrderId: 'PP10' });
  await call(HOOK, { event_type: 'CHECKOUT.ORDER.APPROVED', resource: { id: 'PP10', purchase_units: [{ reference_id: 'pp-ref-10' }] } }, { headers: ppHeaders });
  const key = (await core.getOrder('dsp@test.dev')).key;
  const tx = { disputed_transactions: [{ seller_transaction_id: 'CAP-PP10' }] };
  await call(HOOK, { event_type: 'CUSTOMER.DISPUTE.CREATED', resource: tx }, { headers: ppHeaders });
  assert.equal((await core.getOrderByKey(key)).revoked, false);
  await call(HOOK, { event_type: 'CUSTOMER.DISPUTE.RESOLVED', resource: { ...tx, dispute_outcome: { outcome_code: 'RESOLVED_SELLER_FAVOUR' } } }, { headers: ppHeaders });
  assert.equal((await core.getOrderByKey(key)).revoked, false, 'a won dispute changes nothing');
  await call(HOOK, { event_type: 'CUSTOMER.DISPUTE.RESOLVED', resource: { ...tx, dispute_outcome: { outcome_code: 'RESOLVED_BUYER_FAVOUR' } } }, { headers: ppHeaders });
  assert.equal((await core.getOrderByKey(key)).revoked, true);
});

test('paypal counts as live only with its webhook id, same as preflight', async () => {
  const { providerById } = await import('../netlify/lib/payments.mjs');
  delete process.env.PAYPAL_WEBHOOK_ID;
  assert.equal(providerById('paypal').configured(), false);
  const here = dirname(fileURLToPath(import.meta.url));
  const env = { PATH: process.env.PATH, PAYPAL_CLIENT_ID: 'c', PAYPAL_SECRET: 's', NOWPAYMENTS_API_KEY: 'a', NOWPAYMENTS_IPN_SECRET: 'b' };
  const out = spawnSync(process.execPath, [join(here, '../scripts/preflight.mjs'), '--env-only', '--json'], { env, encoding: 'utf8' });
  const rep = JSON.parse(out.stdout);
  assert.equal(rep.ok, false, 'a half set up paypal is a blocker, not clear to sell');
  assert.equal(rep.rows.find(r => r.name === 'paypal').state, 'PARTIAL');
  process.env.PAYPAL_WEBHOOK_ID = 'w';
});

/* ---------------- checkout, gift, upgrade, accounts ---------------- */

test('flint and bundles are off sale on the server unless FLINT_ON_SALE=1', async () => {
  for (const tier of ['flint-week', 'bundle-month']) {
    assert.equal((await call('../netlify/functions/checkout.mjs', { tier, email: 'f@test.dev' })).status, 400);
    assert.equal((await call('../netlify/functions/gift.mjs', { tier, senderEmail: 'a@test.dev', recipientEmail: 'b@test.dev' })).status, 400);
  }
  process.env.FLINT_ON_SALE = '1';
  assert.ok(core.sellableTier('flint-week'));
  delete process.env.FLINT_ON_SALE;
});

test('the free demo path only opens on a local dev run', async () => {
  const { demoAllowed } = await import('../netlify/functions/checkout.mjs');
  assert.equal(demoAllowed({ SLATE_DEMO: '1' }), false, 'no CONTEXT: closed');
  assert.equal(demoAllowed({ SLATE_DEMO: '1', CONTEXT: 'production' }), false);
  assert.equal(demoAllowed({ SLATE_DEMO: '1', CONTEXT: 'deploy-preview' }), false);
  assert.equal(demoAllowed({ SLATE_DEMO: '1', CONTEXT: 'dev' }), true);
  for (const k of ['NOWPAYMENTS_API_KEY', 'PAYPAL_CLIENT_ID', 'CRYPTOMUS_KEY']) delete process.env[k];
  process.env.SLATE_DEMO = '1';
  const r = await call('../netlify/functions/checkout.mjs', { tier: 'week', email: 'demo@test.dev', tos: true });
  delete process.env.SLATE_DEMO;
  assert.equal(r.status, 503);
  assert.equal(await core.getOrder('demo@test.dev'), null);
});

test('checkout records terms acceptance and the price on the pending order', async () => {
  process.env.NOWPAYMENTS_API_KEY = 'k';
  process.env.NOWPAYMENTS_IPN_SECRET = 'ipn';
  globalThis.fetch = () => jsonRes({ invoice_url: 'https://nowpayments.io/i' });
  const r = await call('../netlify/functions/checkout.mjs', { tier: 'month', email: 'tos@test.dev', tos: true, provider: 'nowpayments' }, { headers: { 'user-agent': 'test-ua', 'x-nf-client-connection-ip': '203.0.113.7' } });
  assert.equal(r.status, 200);
  const p = await core.store().get(core.payId('nowpayments', r.data.ref), { type: 'json' });
  assert.equal(p.price, 28.49);
  assert.equal(p.tos.ua, 'test-ua');
  assert.match(p.tos.ipHash, /^[0-9a-f]{16}$/);
  assert.equal(p.tos.ipHashV, 2);
  assert.notEqual(p.tos.ipHash, createHash('sha256').update('slate-tos:203.0.113.7').digest('hex').slice(0, 16), 'keyed, not a plain sha256');
  assert.equal(p.tos.ipHash, core.hashTag('slate-tos:203.0.113.7', 16));
});

test('payop stays off without PAYOP_ENABLED', async () => {
  const { providerById, available, chooseProvider } = await import('../netlify/lib/payments.mjs');
  Object.assign(process.env, { PAYOP_PUBLIC_KEY: 'pk', PAYOP_SECRET: 'ps' });
  delete process.env.PAYOP_ENABLED;
  try {
    const raw = JSON.stringify({ order: { id: 'po-1' }, status: 'success' });
    const sig = createHmac('sha256', 'ps').update(raw).digest('hex');
    assert.equal(providerById('payop').configured(), false);
    assert.ok(!available().some(p => p.id === 'payop'));
    assert.equal(chooseProvider('payop'), null);
    assert.equal(providerById('payop').verify(raw, { signature: sig }), false);
    process.env.PAYOP_ENABLED = '1';
    assert.equal(providerById('payop').configured(), true);
    assert.equal(providerById('payop').verify(raw, { signature: sig }), true);
  } finally {
    for (const k of ['PAYOP_PUBLIC_KEY', 'PAYOP_SECRET', 'PAYOP_ENABLED']) delete process.env[k];
  }
});

test('a picked provider that is not live is refused, never swapped', async () => {
  const { chooseProvider } = await import('../netlify/lib/payments.mjs');
  const keep = {};
  for (const k of ['PAYPAL_CLIENT_ID', 'PAYPAL_SECRET', 'PAYPAL_WEBHOOK_ID', 'CRYPTOMUS_MERCHANT', 'CRYPTOMUS_KEY']) { keep[k] = process.env[k]; delete process.env[k]; }
  process.env.NOWPAYMENTS_API_KEY = 'k';
  process.env.NOWPAYMENTS_IPN_SECRET = 'ipn';
  let invoices = 0;
  globalThis.fetch = () => { invoices++; return jsonRes({ invoice_url: 'https://nowpayments.io/i' }); };
  try {
    assert.equal(chooseProvider('cryptomus'), null);
    assert.equal(chooseProvider().id, 'nowpayments');
    const before = (await core.store().list({ prefix: 'pay:' })).blobs.length;
    const r = await call('../netlify/functions/checkout.mjs', { tier: 'month', email: 'swap@test.dev', tos: true, provider: 'cryptomus' });
    assert.equal(r.status, 409);
    assert.equal(r.data.error, 'provider_unavailable');
    assert.equal(invoices, 0, 'no invoice at another processor');
    assert.equal((await core.store().list({ prefix: 'pay:' })).blobs.length, before, 'no pending order written');
    const g = await call('../netlify/functions/gift.mjs', { tier: 'week', senderEmail: 'swap-a@test.dev', recipientEmail: 'swap-b@test.dev', tos: true, provider: 'cryptomus' });
    assert.equal(g.status, 409);
    assert.equal(g.data.error, 'provider_unavailable');
  } finally {
    for (const [k, v] of Object.entries(keep)) if (v !== undefined) process.env[k] = v;
  }
});

test('upgrade takes toTier from the key page, binds the exact key, and refuses ended keys', async () => {
  for (const k of ['NOWPAYMENTS_API_KEY', 'PAYPAL_CLIENT_ID', 'CRYPTOMUS_KEY', 'PAYOP_SECRET']) delete process.env[k];
  const a = await core.issueKey('upg@test.dev', 'day', null);
  const r = await call('../netlify/functions/upgrade.mjs', { email: a.email, key: a.key, toTier: 'week', tos: true });
  assert.equal(r.status, 200);
  assert.equal(r.data.target, 'week');
  assert.equal(r.data.diff, 8);
  const old = await core.issueKey('upg-old@test.dev', 'day', null);
  old.started = Date.now() - 3 * DAY;
  await core.saveOrder(old);
  const r2 = await call('../netlify/functions/upgrade.mjs', { email: old.email, key: old.key, targetTier: 'week' });
  assert.equal(r2.status, 403);
  assert.equal(r2.data.error, 'key_expired');
});

test('a paid upgrade changes only the key it was bought for', async () => {
  const email = 'upg2@test.dev';
  const onyx = await core.issueKey(email, 'day', null);
  const flint = await core.issueKey(email, 'flint-day', onyx);
  await core.putPending('nowpayments', 'upg-ref', { email, key: flint.key, tier: 'flint-week', upgrade: true, fromTier: 'flint-day', priceDiff: 8, price: 8 });
  const r = await call(HOOK, ...nowpay('upg-ref'));
  assert.equal(r.data.issued, true);
  assert.equal((await core.getOrderByKey(flint.key)).tier, 'flint-week');
  assert.equal((await core.getOrderByKey(onyx.key)).tier, 'day', 'the onyx key was not touched');
  // an upgrade for a key that no longer belongs to the buyer issues nothing
  await core.putPending('nowpayments', 'upg-ref-2', { email, key: 'SLT-AAAA-AAAA-AAAA-AAAA', tier: 'week', upgrade: true, fromTier: 'day', price: 8 });
  const r2 = await call(HOOK, ...nowpay('upg-ref-2'));
  assert.equal(r2.data.ignored, 'upgrade_key_missing');
  assert.equal((await core.getOrderByKey(onyx.key)).tier, 'day');
});

test('the web can no longer bind a key to a made-up PC', async () => {
  const a = await core.issueKey('bind@test.dev', 'week', null);
  const r = await call('../netlify/functions/account.mjs', { email: a.email, key: a.key, action: 'bind', machine: { hwid: 'deadbeefcafe', name: 'X' } });
  assert.equal(r.status, 410);
  assert.equal((await core.getOrderByKey(a.key)).machine, null);
});

test('hammering sign-in for an email does not lock the owner out from their own address', async () => {
  const a = await core.issueKey('victim@test.dev', 'week', null);
  const attacker = { 'x-nf-client-connection-ip': '6.6.6.6' };
  for (let i = 0; i < 15; i++) await call('../netlify/functions/signin.mjs', { email: a.email, key: 'SLT-BBBB-BBBB-BBBB-BBBB' }, { headers: attacker });
  const blocked = await call('../netlify/functions/signin.mjs', { email: a.email, key: a.key }, { headers: attacker });
  assert.equal(blocked.status, 429);
  const owner = await call('../netlify/functions/signin.mjs', { email: a.email, key: a.key });
  assert.equal(owner.status, 200);
});

test('resend cannot flood one inbox from many addresses, and never locks the owner out', async () => {
  await core.issueKey('flood@test.dev', 'week', null);
  process.env.RESEND_API_KEY = 'test-resend';
  let mails = 0;
  globalThis.fetch = (url, opts = {}) => {
    if (String(url).startsWith('https://api.resend.com')) { mails++; return jsonRes({ id: 'm' }); }
    return realFetch(url, opts);
  };
  try {
    for (let i = 0; i < 7; i++) assert.equal((await call('../netlify/functions/resend.mjs', { email: 'flood@test.dev' })).status, 200);
    assert.equal(mails, 5);
  } finally {
    delete process.env.RESEND_API_KEY;
  }
});

test('gift caps are per caller, and the sender cap only drops the address', async () => {
  process.env.NOWPAYMENTS_API_KEY = 'k';
  process.env.NOWPAYMENTS_IPN_SECRET = 'ipn';
  const sent = [];
  globalThis.fetch = (url, opts = {}) => {
    if (String(url).includes('nowpayments.io')) { sent.push(JSON.parse(opts.body)); return jsonRes({ invoice_url: 'https://nowpayments.io/i' }); }
    return realFetch(url, opts);
  };
  const gift = (sender, recipient, ip) => call('../netlify/functions/gift.mjs',
    { tier: 'week', senderEmail: sender, recipientEmail: recipient, tos: true, provider: 'nowpayments' },
    { headers: { 'x-nf-client-connection-ip': ip || freshIp() } });
  const ipA = freshIp();
  for (let i = 0; i < 5; i++) assert.equal((await gift(`g${i}@test.dev`, 'giftee@test.dev', ipA)).status, 200);
  assert.equal((await gift('g5@test.dev', 'giftee@test.dev', ipA)).status, 429, 'one caller is capped');
  assert.equal((await gift('g6@test.dev', 'giftee@test.dev')).status, 200, 'another caller is not');

  sent.length = 0;
  for (let i = 0; i < 10; i++) assert.equal((await gift('busy.sender@test.dev', `r${i}@test.dev`)).status, 200);
  assert.ok(sent.every(b => b.customer_email === 'busy.sender@test.dev'));
  const over = await gift('busy.sender@test.dev', 'r10@test.dev');
  assert.equal(over.status, 200, 'past the sender cap the gift still goes through');
  assert.equal(sent.at(-1).customer_email, undefined, 'without the address at the processor');
  const p = await core.store().get(core.payId('nowpayments', over.data.ref), { type: 'json' });
  assert.equal(p.senderEmail, 'busy.sender@test.dev');
  assert.equal(p.email, 'r10@test.dev');

  sent.length = 0;
  const buy = () => call('../netlify/functions/checkout.mjs', { tier: 'week', email: 'many.invoices@test.dev', tos: true, provider: 'nowpayments' });
  for (let i = 0; i < 30; i++) assert.equal((await buy()).status, 200);
  const last = await buy();
  assert.equal(last.status, 200, 'checkout is never refused on the address alone');
  assert.equal(sent.at(-1).customer_email, undefined);
  assert.equal(sent.at(-2).customer_email, 'many.invoices@test.dev');
  assert.equal((await core.store().get(core.payId('nowpayments', last.data.ref), { type: 'json' })).email, 'many.invoices@test.dev');
});

test('upgrade refuses a buyer who has not accepted the terms, and records it when they have', async () => {
  const a = await core.issueKey('upg-tos@test.dev', 'day', null);
  const no = await call('../netlify/functions/upgrade.mjs', { email: a.email, key: a.key, targetTier: 'week' });
  assert.equal(no.status, 400);
  assert.equal(no.data.error, 'tos_required');
  process.env.NOWPAYMENTS_API_KEY = 'k';
  process.env.NOWPAYMENTS_IPN_SECRET = 'ipn';
  globalThis.fetch = () => jsonRes({ invoice_url: 'https://nowpayments.io/i' });
  let yes;
  try {
    yes = await call('../netlify/functions/upgrade.mjs', { email: a.email, key: a.key, targetTier: 'week', tos: true, provider: 'nowpayments' }, { headers: { 'user-agent': 'test-ua' } });
  } finally { delete process.env.NOWPAYMENTS_API_KEY; delete process.env.NOWPAYMENTS_IPN_SECRET; }
  assert.equal(yes.status, 200);
  const p = await core.store().get(core.payId('nowpayments', yes.data.ref), { type: 'json' });
  assert.equal(p.upgrade, true);
  assert.equal(p.key, a.key);
  assert.equal(p.tos.ua, 'test-ua');
});

test('resend queues a key email that fails to send, and still gives the same answer', async () => {
  const a = await core.issueKey('resend-fail@test.dev', 'week', null);
  process.env.RESEND_API_KEY = 're_test';
  globalThis.fetch = async (url, opts) => (String(url).startsWith('https://api.resend.com')
    ? new Response('down', { status: 500 }) : realFetch(url, opts));
  let r;
  try { r = await call('../netlify/functions/resend.mjs', { email: a.email }); } finally { delete process.env.RESEND_API_KEY; }
  assert.equal(r.status, 200);
  assert.equal(r.data.ok, true);
  const q = await core.store().get(`mailq:${a.key}`, { type: 'json' });
  assert.ok(q, 'the failed send is on the retry queue');
  assert.equal(q.kind, 'key');
});

/* ---------------- download ---------------- */

test('download streams the product build with its upload metadata; HEAD reads nothing', async () => {
  const a = await core.issueKey('dl@test.dev', 'week', null);
  const miss = await call('../netlify/functions/download.mjs', null, { method: 'GET', query: `?key=${a.key}` });
  assert.equal(miss.status, 503);
  const data = Buffer.alloc(1024, 7);
  await core.store().set('artifact:latest', data, { metadata: { filename: 'onyx-1.4.zip', contentType: 'application/zip', size: data.length } });
  const head = await call('../netlify/functions/download.mjs', null, { method: 'HEAD', query: `?key=${a.key}` });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), '1024');
  const get = await call('../netlify/functions/download.mjs', null, { method: 'GET', query: `?key=${a.key}` });
  assert.equal(get.status, 200);
  assert.match(get.headers.get('content-disposition'), /onyx-1\.4\.zip/);
  assert.equal(get.text.length, 1024);
});

test('the my key page downloads through a short-lived token, never the key', async () => {
  const a = await core.issueKey('dl-token@test.dev', 'week', null);
  const r = await call('../netlify/functions/account.mjs', { email: a.email, key: a.key, action: 'download' });
  assert.equal(r.status, 200);
  assert.match(r.data.url, /^\/\.netlify\/functions\/download\?t=[A-Za-z0-9_-]{24}$/);
  assert.ok(!r.data.url.includes(a.key));
  const wrong = await call('../netlify/functions/account.mjs', { email: a.email, key: 'SLT-AAAA-AAAA-AAAA-AAAA', action: 'download' });
  assert.equal(wrong.status, 401);
  const data = Buffer.alloc(64, 1);
  await core.store().set('artifact:latest', data, { metadata: { filename: 'onyx.zip', contentType: 'application/zip', size: data.length } });
  const t = r.data.url.split('?t=')[1];
  const ok = await call('../netlify/functions/download.mjs', null, { method: 'GET', query: `?t=${t}` });
  assert.equal(ok.status, 200);
  assert.equal(ok.text.length, 64);
  const bad = await call('../netlify/functions/download.mjs', null, { method: 'GET', query: '?t=AAAAAAAAAAAAAAAAAAAAAAAA' });
  assert.equal(bad.status, 410);
  // an old token stops working
  await core.store().setJSON(`dl:${t}`, { key: a.key, at: Date.now() - core.DL_TTL - 1 });
  assert.equal((await call('../netlify/functions/download.mjs', null, { method: 'GET', query: `?t=${t}` })).status, 410);
});

/* ---------------- discord ---------------- */

test('private alerts never fall back to the public announcements hook', () => {
  process.env.DISCORD_WEBHOOK_URL = 'https://discord.test/public';
  assert.equal(core.webhookFor('sale'), '');
  assert.equal(core.webhookFor('error'), '');
  assert.equal(core.webhookFor('ticket'), '');
  assert.equal(core.webhookFor('release'), 'https://discord.test/public');
  process.env.DISCORD_WEBHOOK_ERRORS = 'https://discord.test/errors';
  assert.equal(core.webhookFor('sale'), 'https://discord.test/errors');
  delete process.env.DISCORD_WEBHOOK_URL;
  delete process.env.DISCORD_WEBHOOK_ERRORS;
  assert.equal(core.maskEmail('buyer@mail.com'), 'b***@mail.com');
});

test('sale alerts carry masked keys and emails only', async () => {
  process.env.DISCORD_WEBHOOK_SALES = 'https://discord.test/sales';
  const posts = [];
  globalThis.fetch = (url, opts = {}) => {
    if (String(url).startsWith('https://discord.test')) { posts.push(String(opts.body)); return jsonRes({}); }
    return realFetch(url, opts);
  };
  await core.putPending('nowpayments', 'mask-ref', { email: 'secret.buyer@test.dev', tier: 'week', price: 14.24 });
  const r = await call(HOOK, ...nowpay('mask-ref'));
  delete process.env.DISCORD_WEBHOOK_SALES;
  assert.equal(r.data.issued, true);
  const key = (await core.getOrder('secret.buyer@test.dev')).key;
  const all = posts.join('\n');
  assert.ok(posts.length >= 1);
  assert.ok(!all.includes(key), 'no full key');
  assert.ok(!all.includes('secret.buyer@test.dev'), 'no full email');
});

/* ---------------- small core fixes ---------------- */

test('an old key with no record of its own never resolves to the address\'s current key', async () => {
  const cur = await core.issueKey('legacy@test.dev', 'week', null);
  await core.store().set(core.keyId('SLT-OLDD-OLDD-OLDD-OLDD'), 'legacy@test.dev');
  assert.equal(await core.getOrderByKey('SLT-OLDD-OLDD-OLDD-OLDD'), null);
  assert.equal((await core.getOrderByKey(cur.key)).key, cur.key);
});

test('a chunked body with no length header is still capped', async () => {
  const handler = (await import('../netlify/functions/signin.mjs')).default;
  const big = new TextEncoder().encode('x'.repeat(16 * 1024));
  let sent = 0;
  const body = new ReadableStream({ pull(c) { if (sent++ < 8) c.enqueue(big); else c.close(); } });
  const res = await handler(new Request('https://useslate.net/.netlify/functions/signin', { method: 'POST', body, duplex: 'half' }));
  assert.equal(res.status, 413);
});
