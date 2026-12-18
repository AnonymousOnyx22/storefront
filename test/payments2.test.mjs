// second audit round: races and retries around fulfilment and refunds.
// run with: npm test (no network: every outside call is faked).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { BlobsServer } from '@netlify/blobs/server';

const server = new BlobsServer({ directory: '.', token: 't', port: 0 });
let core;
const DAY = 864e5;
const HOOK = '../netlify/functions/payment-webhook.mjs';
const realFetch = globalThis.fetch;

before(async () => {
  await server.start();
  process.env.NETLIFY_BLOBS_CONTEXT = Buffer.from(JSON.stringify({ siteID: 's', token: 't' })).toString('base64');
  for (const k of ['RESEND_API_KEY', 'DISCORD_WEBHOOK_URL', 'DISCORD_WEBHOOK_SALES', 'DISCORD_WEBHOOK_ERRORS', 'DISCORD_WEBHOOK_TICKETS', 'FLINT_ON_SALE', 'DISCORD_VERIFIED_ROLE_ID', 'DISCORD_BOT_TOKEN']) delete process.env[k];
  process.env.NOWPAYMENTS_API_KEY = 'k';
  process.env.NOWPAYMENTS_IPN_SECRET = 'ipn';
  core = await import('../netlify/lib/core.mjs');
});
after(async () => { globalThis.fetch = realFetch; await server.stop(); });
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
  const body = { order_id: ref, payment_status: 'finished', ...extra };
  const sig = createHmac('sha512', 'ipn').update(JSON.stringify(sortDeep(body))).digest('hex');
  return [body, { query: '?p=nowpayments', headers: { 'x-nowpayments-sig': sig } }];
};
const jsonRes = (body, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));

/* the plan a delivery saves before it writes anything, as the webhook makes it */
async function savedPlan(ref, email, tier, price, existing) {
  const pending = { email, tier, price };
  await core.putPending('nowpayments', ref, pending);
  const evidence = { provider: 'nowpayments', ref, price };
  const accts = await core.planOrder(email, tier, existing, { renew: true, paid: price });
  for (const a of accts) a.evidence = [{ ...evidence }, ...(Array.isArray(a.evidence) ? a.evidence : [])];
  await core.writeIntent('nowpayments', ref, { v: 2, email, tier, ref, provider: 'nowpayments', keys: accts.map(a => a.key), accts, pending, evidence, committed: false });
  return accts;
}

test('two payments for one address at once both add their time', async () => {
  const email = 'twice@test.dev';
  const base = await core.issueKey(email, 'month', null);
  const end = core.expiresAt(base);
  await core.putPending('nowpayments', 'tw-1', { email, tier: 'month', price: 28.49 });
  await core.putPending('nowpayments', 'tw-2', { email, tier: 'month', price: 28.49 });
  const [a, b] = await Promise.all([call(HOOK, ...nowpay('tw-1')), call(HOOK, ...nowpay('tw-2'))]);
  const busy = [a, b].filter(r => r.status === 503);
  assert.equal(busy.length, 1, 'the second payment for the address waits its turn');
  const retry = await call(HOOK, ...nowpay(a.status === 503 ? 'tw-1' : 'tw-2'));
  assert.equal(retry.data.issued, true);
  const rec = await core.getOrderByKey(base.key);
  assert.equal(rec.orders, 3);
  assert.ok(core.expiresAt(rec) >= end + 60 * DAY - 5000, 'both renewals count');
});

test('a resumed plan renews from the live key, not a stale copy', async () => {
  const email = 'stale@test.dev';
  const base = await core.issueKey(email, 'month', null);
  const end = core.expiresAt(base);
  // delivery A saved its plan and died before writing it
  await savedPlan('st-a', email, 'month', 28.49, await core.getOrder(email));
  // payment B for the same key finished in the meantime
  await core.issueKey(email, 'month', await core.getOrder(email));
  const r = await call(HOOK, ...nowpay('st-a'));
  assert.equal(r.data.issued, true);
  const rec = await core.getOrderByKey(base.key);
  assert.equal(rec.orders, 3, 'B was not written over');
  assert.ok(core.expiresAt(rec) >= end + 60 * DAY - 5000);
});

test('a resumed plan never brings back a key revoked since', async () => {
  const email = 'revived@test.dev';
  const base = await core.issueKey(email, 'week', null);
  await savedPlan('rv-a', email, 'week', 14.24, await core.getOrder(email));
  const dead = await core.getOrderByKey(base.key);
  dead.revoked = true;
  await core.saveOrder(dead);
  const r = await call(HOOK, ...nowpay('rv-a'));
  assert.equal(r.data.issued, true);
  assert.equal((await core.getOrderByKey(base.key)).revoked, true, 'the refunded key stays dead');
  const live = (await core.keysFor(email)).filter(a => !a.revoked);
  assert.equal(live.length, 1, 'the buyer gets a fresh key for the money');
  assert.notEqual(live[0].key, base.key);
});

test('records written before the commit flag are not written twice', async () => {
  const email = 'halfway@test.dev';
  const base = await core.issueKey(email, 'month', null);
  const accts = await savedPlan('hw-a', email, 'month', 28.49, await core.getOrder(email));
  for (const a of accts) await core.commitIssue(a);
  // the buyer binds the key before the retry arrives
  const bound = await core.getOrderByKey(base.key);
  bound.machine = { name: 'PC', hwid: 'abcdefgh1234', at: Date.now() };
  await core.saveOrder(bound);
  const r = await call(HOOK, ...nowpay('hw-a'));
  assert.equal(r.data.issued, true);
  const rec = await core.getOrderByKey(base.key);
  assert.equal(rec.orders, 2, 'renewed once');
  assert.equal(rec.machine && rec.machine.hwid, 'abcdefgh1234', 'the bind made in between is kept');
});

test('a bind made while the key email goes out is not lost', async () => {
  const email = 'quick@test.dev';
  process.env.RESEND_API_KEY = 're_test';
  globalThis.fetch = async (url, opts = {}) => {
    if (String(url).startsWith('https://api.resend.com')) {
      // the buyer activates the moment the mail lands
      const acct = (await core.keysFor(email))[0];
      acct.machine = { name: 'FAST', hwid: 'fastfastfast', at: Date.now() };
      await core.saveOrder(acct);
      return jsonRes({ id: 'm1' });
    }
    return realFetch(url, opts);
  };
  try {
    await core.putPending('nowpayments', 'qk-1', { email, tier: 'week', price: 14.24 });
    const r = await call(HOOK, ...nowpay('qk-1'));
    assert.equal(r.data.issued, true);
  } finally { delete process.env.RESEND_API_KEY; }
  const rec = (await core.keysFor(email))[0];
  assert.equal(rec.machine && rec.machine.hwid, 'fastfastfast');
  assert.ok(rec.evidence[0].keyDeliveredAt, 'delivery proof still saved');
});

test('a refund that lands before the keys were written closes the order', async () => {
  const email = 'early@test.dev';
  const old = await core.issueKey(email, 'month', null);
  // renewal planned, nothing written yet
  await savedPlan('er-a', email, 'month', 28.49, await core.getOrder(email));
  const refund = await call(HOOK, ...nowpay('er-a', { payment_status: 'refunded' }));
  assert.equal(refund.status, 200);
  assert.equal((await core.getOrderByKey(old.key)).revoked, false, 'a key this payment never touched stays live');
  const late = await call(HOOK, ...nowpay('er-a'));
  assert.equal(late.data.ignored, 'duplicate', 'the paid callback cannot issue after the refund');
  assert.equal((await core.getOrderByKey(old.key)).orders, 1);
  // no plan at all yet: same
  await core.putPending('nowpayments', 'er-b', { email: 'early2@test.dev', tier: 'week', price: 14.24 });
  await call(HOOK, ...nowpay('er-b', { payment_status: 'refunded' }));
  assert.equal((await call(HOOK, ...nowpay('er-b'))).data.ignored, 'duplicate');
  assert.equal(await core.getOrder('early2@test.dev'), null);
});

test('a refund after fulfilment still revokes', async () => {
  const email = 'late-refund@test.dev';
  await core.putPending('nowpayments', 'lr-1', { email, tier: 'week', price: 14.24 });
  assert.equal((await call(HOOK, ...nowpay('lr-1'))).data.issued, true);
  const r = await call(HOOK, ...nowpay('lr-1', { payment_status: 'refunded' }));
  assert.equal(r.data.keys, 1);
  assert.equal((await core.getOrder(email)).revoked, true);
});

test('a purchase absorbed by a permanent key alerts the owner', async () => {
  const email = 'forever@test.dev';
  await core.issueKey(email, 'life', null);
  process.env.DISCORD_WEBHOOK_ERRORS = 'https://discord.test/errors';
  const posts = [];
  globalThis.fetch = (url, opts = {}) => {
    if (String(url).startsWith('https://discord.test')) { posts.push(String(opts.body)); return jsonRes({}); }
    return realFetch(url, opts);
  };
  try {
    await core.putPending('nowpayments', 'pf-1', { email, tier: 'month', price: 28.49 });
    assert.equal((await call(HOOK, ...nowpay('pf-1'))).data.issued, true);
  } finally { delete process.env.DISCORD_WEBHOOK_ERRORS; }
  assert.ok(posts.some(p => p.includes('PAID BUT NOTHING ADDED')));
  assert.ok(!posts.join('\n').includes(email));
});

test('a refund keeps the discord role when the account holds another live key', async () => {
  process.env.DISCORD_VERIFIED_ROLE_ID = 'role1';
  process.env.DISCORD_BOT_TOKEN = 'bot';
  const deletes = [];
  globalThis.fetch = (url, opts = {}) => {
    if (String(url).startsWith('https://discord.com')) { deletes.push(String(url)); return Promise.resolve(new Response(null, { status: 204 })); }
    return realFetch(url, opts);
  };
  try {
    const email = 'roles@test.dev';
    const onyx = await core.issueKey(email, 'life', null);
    onyx.discordId = 'u1';
    await core.saveOrder(onyx);
    await core.putPending('nowpayments', 'rl-1', { email, tier: 'flint-week', price: 14.24 });
    process.env.FLINT_ON_SALE = '1';
    assert.equal((await call(HOOK, ...nowpay('rl-1'))).data.issued, true);
    const flint = (await core.keysFor(email)).find(a => a.tier === 'flint-week');
    flint.discordId = 'u1';
    await core.saveOrder(flint);
    await call(HOOK, ...nowpay('rl-1', { payment_status: 'refunded' }));
    assert.equal((await core.getOrderByKey(flint.key)).revoked, true);
    assert.equal(deletes.length, 0, 'the onyx key still earns the role');
  } finally {
    for (const k of ['DISCORD_VERIFIED_ROLE_ID', 'DISCORD_BOT_TOKEN', 'FLINT_ON_SALE']) delete process.env[k];
  }
});

test('an old key kept only in the email record survives a new key taking the record', async () => {
  const email = 'oldrec@test.dev';
  const old = { email, key: 'SLT-LGCY-LGCY-LGCY-LGCY', tier: 'week', started: Date.now() - 30 * DAY, created: Date.now() - 30 * DAY, revoked: true, history: [] };
  await core.store().setJSON(core.orderId(email), old);
  await core.store().set(core.keyId(old.key), email);
  const fresh = await core.issueKey(email, 'week', await core.getOrder(email));
  assert.notEqual(fresh.key, old.key);
  assert.equal((await core.getOrder(email)).key, fresh.key);
  const kept = await core.getOrderByKey(old.key);
  assert.ok(kept, 'the old key still resolves');
  assert.equal(kept.revoked, true);
});

test('checkout and gift refuse a buyer who has not accepted the terms', async () => {
  const c = await call('../netlify/functions/checkout.mjs', { tier: 'month', email: 'notos@test.dev' });
  assert.equal(c.status, 400);
  assert.equal(c.data.error, 'tos_required');
  const g = await call('../netlify/functions/gift.mjs', { tier: 'month', senderEmail: 'from@test.dev', recipientEmail: 'to@test.dev' });
  assert.equal(g.status, 400);
  assert.ok(['tos_required', 'no_payment'].includes(g.data.error));
});
