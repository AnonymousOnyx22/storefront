// the email record as a copy: the key's own record wins, and an unreadable
// email record can be read past with the caller's key.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { startBlobs } from './_blobs.mjs';

let core;
const HOOK = '../netlify/functions/payment-webhook.mjs';
const realFetch = globalThis.fetch;
let stopBlobs;

before(async () => {
  stopBlobs = await startBlobs();
  for (const k of ['RESEND_API_KEY', 'DISCORD_WEBHOOK_URL', 'DISCORD_WEBHOOK_SALES', 'DISCORD_WEBHOOK_ERRORS', 'DISCORD_WEBHOOK_TICKETS', 'FLINT_ON_SALE', 'DISCORD_VERIFIED_ROLE_ID', 'DISCORD_BOT_TOKEN', 'ADMIN_TOTP_SECRET']) delete process.env[k];
  process.env.NOWPAYMENTS_API_KEY = 'k';
  process.env.NOWPAYMENTS_IPN_SECRET = 'ipn';
  core = await import('../netlify/lib/core.mjs');
});
after(async () => { globalThis.fetch = realFetch; await stopBlobs(); });
beforeEach(() => { globalThis.fetch = realFetch; });

let ipN = 0;
const freshIp = () => `10.41.${Math.floor(++ipN / 250)}.${ipN % 250}`;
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

test('a stale email copy never brings a revoked key back on the next purchase', async () => {
  const email = 'stale-copy@test.dev';
  const first = await core.issueKey(email, 'week');
  const s = core.store();
  // a revoke whose last write (the email record) failed: only the key's own record has it
  const own = await core.readKeyRecord(first.key);
  own.revoked = true;
  own.revokedAt = Date.now();
  await s.setJSON(core.orderKeyId(first.key), own);
  assert.equal((await s.get(core.orderId(email), { type: 'json' })).revoked, false, 'the copy is stale');
  assert.equal((await core.getOrder(email)).revoked, true, 'getOrder answers with the key\'s own record');

  await core.putPending('nowpayments', 'r4b-stale-1', { email, tier: 'week', price: 14.24 });
  const r = await call(HOOK, ...nowpay('r4b-stale-1'));
  assert.equal(r.status, 200);
  assert.equal(r.data.issued, true);
  const after = await core.getOrderByKey(first.key);
  assert.equal(after.revoked, true, 'the refunded key stays dead');
  assert.ok(after.revokedAt);
  const cur = await core.getOrder(email);
  assert.notEqual(cur.key, first.key, 'a fresh key was minted');
  assert.equal(cur.revoked, false);
});

test('an email copy whose key record belongs to another address is used as it is', async () => {
  const email = 'copy-owner@test.dev';
  const a = await core.issueKey(email, 'week');
  const s = core.store();
  await s.setJSON(core.orderKeyId(a.key), { ...a, email: 'someone-else@test.dev' });
  const got = await core.getOrder(email);
  assert.equal(got.email, email);
  assert.equal(got.key, a.key);
});

test('an unparseable email record is read past only with the caller\'s key', async () => {
  const email = 'corrupt-copy@test.dev';
  const a = await core.issueKey(email, 'week');
  const other = await core.issueKey('corrupt-other@test.dev', 'week');
  const s = core.store();
  await s.set(core.orderId(email), '{broken');
  await assert.rejects(() => core.getOrder(email), 'no key: still throws, so writers stop');
  const got = await core.getOrder(email, a.key);
  assert.equal(got.key, a.key);
  assert.equal(await core.getOrder(email, other.key), null, 'another address\'s key is not an answer');
  // a writer still refuses to go past it
  await assert.rejects(() => core.keysFor(email));
  assert.equal(await s.get(core.orderId(email), { type: 'text' }), '{broken');
});
