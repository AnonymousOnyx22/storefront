// reseller orders: key emails queued before an order is done, keys that never
// reached their buyer stay in stock with one alert, one review alert, one
// stuck order per info call, a busy list on assign, the rotate tombstone and
// store errors at sign-in. run with: npm test
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { startBlobs } from './_blobs.mjs';

const RESELLER = '../netlify/functions/reseller.mjs';
const HOOK = 'https://hooks.test/r4c-errors';
let core, reseller, stopBlobs, proxy;
let posts = [];
const alerts = title => posts.filter(p => p.embeds && p.embeds[0] && p.embeds[0].title === title);

/* a pass-through in front of the test store that can refuse reads of
   reseller records (mode fail) or drop their etag (mode noetag) */
async function startProxy(target) {
  const state = { mode: 'pass' };
  const srv = http.createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const record = req.method === 'GET' && decodeURIComponent(req.url).includes('reseller:h:');
      if (record && state.mode === 'fail') { res.writeHead(400); res.end('refused'); return; }
      const headers = { ...req.headers };
      for (const h of ['host', 'content-length', 'connection']) delete headers[h];
      const up = await fetch(target + req.url, { method: req.method, headers, body: chunks.length ? Buffer.concat(chunks) : undefined, redirect: 'manual' });
      const out = {};
      up.headers.forEach((v, k) => { if (!['content-encoding', 'transfer-encoding', 'content-length', 'connection'].includes(k)) out[k] = v; });
      if (record && state.mode === 'noetag') delete out.etag;
      const body = Buffer.from(await up.arrayBuffer());
      res.writeHead(up.status, out);
      res.end(body);
    } catch (e) { res.writeHead(502); res.end(String(e)); }
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  state.url = `http://127.0.0.1:${srv.address().port}`;
  state.close = () => new Promise(r => { srv.close(r); srv.closeAllConnections(); });
  return state;
}
// point the store at the proxy while fn runs
async function viaProxy(mode, fn) {
  const raw = process.env.NETLIFY_BLOBS_CONTEXT;
  const ctx = JSON.parse(Buffer.from(raw, 'base64').toString());
  process.env.NETLIFY_BLOBS_CONTEXT = Buffer.from(JSON.stringify({ ...ctx, edgeURL: proxy.url, uncachedEdgeURL: proxy.url })).toString('base64');
  proxy.mode = mode;
  try { return await fn(); } finally { proxy.mode = 'pass'; process.env.NETLIFY_BLOBS_CONTEXT = raw; }
}

before(async () => {
  stopBlobs = await startBlobs();
  for (const k of ['RESEND_API_KEY', 'DISCORD_WEBHOOK_URL', 'DISCORD_WEBHOOK_SALES', 'DISCORD_WEBHOOK_TICKETS', 'ADMIN_TOTP_SECRET']) delete process.env[k];
  process.env.DISCORD_WEBHOOK_ERRORS = HOOK;
  process.env.ADMIN_TOKEN = 'admin-secret-token';
  const real = globalThis[Symbol.for('slate.test.realFetch')];
  globalThis.fetch = async (u, o = {}) => {
    if (String((u && u.url) || u) === HOOK) { posts.push(JSON.parse(o.body)); return new Response(null, { status: 204 }); }
    return real(u, o);
  };
  const ctx = JSON.parse(Buffer.from(process.env.NETLIFY_BLOBS_CONTEXT, 'base64').toString());
  proxy = await startProxy(ctx.edgeURL);
  core = await import('../netlify/lib/core.mjs');
  reseller = await import(RESELLER);
});
after(async () => { await proxy.close(); await stopBlobs(); delete process.env.DISCORD_WEBHOOK_ERRORS; });
beforeEach(() => { posts = []; });

let ipN = 0;
const call = async (body, ip) => {
  const handler = (await import(RESELLER)).default;
  const res = await handler(new Request('https://useslate.net/.netlify/functions/reseller', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-nf-client-connection-ip': ip || `10.4.3.${++ipN % 250}` },
    body: JSON.stringify(body),
  }));
  let data = null;
  try { data = await res.json(); } catch {}
  return { status: res.status, data };
};
async function newReseller(balance) {
  const { token } = await reseller.createReseller(`r4c ${Math.random().toString(36).slice(2, 6)}`);
  if (balance) assert.ok((await reseller.creditReseller(token, balance, 'paid')).reseller);
  return token;
}
const lockOf = rec => `claim:reseller:${rec.id}`;
async function holding(id, fn) {
  const t = await core.takeLock(id, 120_000);
  assert.ok(t, 'lock taken');
  try { return await fn(); } finally { await core.dropLock(id, t); }
}
async function planted(token, purchases) {
  await reseller.withReseller(token, async r => {
    r.purchases = purchases;
    await core.store().setJSON(`reseller:h:${r.hash}`, { ...reseller.adminView(r), id: r.id });
    return {};
  });
}
const noPlan = id => ({ id, date: 1, tier: 'week', qty: 5, unitPrice: 12, total: 60, discount: '25%', status: 'paid' });

test('buyer key emails are queued before the order is marked done', async () => {
  const saved = { ...reseller.mint };
  try {
    reseller.mint.budgetMs = 0;
    const token = await newReseller(200);
    const buyer = 'r4c-queue@test.dev';
    assert.equal((await call({ action: 'buy', token, tier: 'week', qty: 5, emails: [buyer, buyer], confirm: true })).status, 202);
    reseller.mint.budgetMs = 6000;
    let rec = await reseller.getReseller(token);
    const oid = rec.purchases[0].id;
    // minted and handed over, but the settle cannot take the lock
    const out = await holding(lockOf(rec), () => reseller.runOrder(rec, oid));
    assert.equal(out.status, 202);
    rec = await reseller.getReseller(token);
    assert.equal(rec.purchases[0].status, 'paid', 'not settled yet');
    const { plan } = await core.store().get(`rorder:${rec.id}:${oid}`, { type: 'json' });
    const theirs = plan.filter(p => p.email === buyer).map(p => p.key);
    assert.equal(theirs.length, 2);
    for (const k of theirs) {
      const q = await core.store().get(`mailq:${k}`, { type: 'json' });
      assert.ok(q && q.email === buyer, 'queued while the order is still paid');
    }
    for (const p of plan.filter(x => !x.email)) assert.equal(await core.store().get(`mailq:${p.key}`), null, 'stock keys are not mailed');
    await reseller.resumeOrders(rec, 0);
    assert.equal((await reseller.getReseller(token)).purchases[0].status, 'done');
    // email is not configured here, so they wait for the mail queue job
    for (const k of theirs) assert.ok(await core.store().get(`mailq:${k}`));
  } finally { Object.assign(reseller.mint, saved); }
});

test('keys whose buyer address stays busy end in stock, unmailed, with one alert', async () => {
  const buyer = 'r4c-busy@test.dev';
  const token = await newReseller(200);
  assert.ok(await core.claimPayment('email', buyer));
  try {
    const r = await call({ action: 'buy', token, tier: 'week', qty: 5, emails: [buyer, buyer], confirm: true });
    assert.equal(r.status, 202);
    for (let i = 1; i < reseller.mint.attempts; i++) await reseller.resumeOrders(await reseller.getReseller(token), 0);
  } finally { await core.releaseClaim('email', buyer); }
  const rec = await reseller.getReseller(token);
  const p = rec.purchases[0];
  assert.equal(p.status, 'done');
  assert.equal(p.unhanded, 2);
  assert.equal(rec.keys.length, 5);
  assert.ok(rec.keys.every(k => /^reseller\+/.test(k.email)), 'every key shows as stock');
  assert.equal((await core.keysFor(buyer)).length, 0);
  for (const k of rec.keys) assert.equal(await core.store().get(`mailq:${k.key}`), null);
  assert.equal(alerts('RESELLER KEYS NOT HANDED').length, 1);
  await reseller.resumeOrders(rec, 0);
  assert.equal(alerts('RESELLER KEYS NOT HANDED').length, 1, 'a settled order alerts once');
  const a = await call({ action: 'assign', token, key: rec.keys[0].key, email: buyer });
  assert.equal(a.status, 200, 'the reseller can still assign it');
});

test('the review alert goes once, not on every poll while the lock is busy', async () => {
  const token = await newReseller(100);
  await planted(token, [noPlan('0a0b0c0d0e0f')]);
  const rec = await reseller.getReseller(token);
  await holding(lockOf(rec), async () => {
    for (let i = 0; i < 3; i++) assert.equal((await reseller.runOrder(rec, '0a0b0c0d0e0f')).status, 202);
  });
  assert.equal((await reseller.getReseller(token)).purchases[0].status, 'paid');
  assert.equal(alerts('RESELLER ORDER NEEDS REVIEW').length, 0);
  for (let i = 0; i < 3; i++) await reseller.runOrder(await reseller.getReseller(token), '0a0b0c0d0e0f');
  assert.equal((await reseller.getReseller(token)).purchases[0].status, 'review');
  assert.equal(alerts('RESELLER ORDER NEEDS REVIEW').length, 1);
});

test('info resumes at most one stuck order per call', async () => {
  const token = await newReseller(100);
  await planted(token, [noPlan('111111111111'), noPlan('222222222222')]);
  assert.equal(await reseller.resumeOrders(await reseller.getReseller(token), 0), 1);
  let st = (await reseller.getReseller(token)).purchases.map(x => x.status).sort();
  assert.deepEqual(st, ['paid', 'review']);
  await call({ action: 'info', token });
  st = (await reseller.getReseller(token)).purchases.map(x => x.status);
  assert.deepEqual(st, ['review', 'review'], 'the next call takes the next one');
});

test('assign answers listStale when the reseller list is locked, and a repeat fixes it', async () => {
  const token = await newReseller(200);
  const buyer = 'r4c-assign@test.dev';
  const r = await call({ action: 'buy', token, tier: 'week', qty: 5, confirm: true });
  assert.equal(r.status, 200);
  const k = r.data.keys[0];
  const rec = await reseller.getReseller(token);
  const a = await holding(lockOf(rec), () => call({ action: 'assign', token, key: k.key, email: buyer }));
  assert.equal(a.status, 202);
  assert.equal(a.data.listStale, true);
  assert.equal((await core.getOrderByKey(k.key)).email, buyer, 'the buyer has the key');
  assert.match((await reseller.getReseller(token)).keys.find(x => x.key === k.key).email, /^reseller\+/);
  const again = await call({ action: 'assign', token, key: k.key, email: buyer });
  assert.equal(again.status, 200);
  assert.equal((await reseller.getReseller(token)).keys.find(x => x.key === k.key).email, buyer);
});

test('a store error reading the record is not a bad token and never locks the address out', async () => {
  const token = await newReseller(0);
  const ip = '7.7.7.7';
  await viaProxy('fail', async () => {
    for (let i = 0; i < 12; i++) assert.equal((await call({ action: 'info', token }, ip)).status, 503);
  });
  assert.equal((await call({ action: 'info', token }, ip)).status, 200);
});

test('rotate writes no tombstone without an etag, and the old token keeps working', async () => {
  const token = await newReseller(30);
  const hashed = async () => {
    const out = [];
    for await (const page of core.store().list({ prefix: 'reseller:h:', paginate: true })) for (const b of page.blobs || []) out.push(b.key);
    return out.sort();
  };
  const before = await hashed();
  let err = null;
  await viaProxy('noetag', () => reseller.rotateReseller(token).catch(e => { err = e; }));
  assert.equal(err && err.code, 'balance_write_failed');
  assert.deepEqual(await hashed(), before, 'no new record left behind');
  const info = await call({ action: 'info', token });
  assert.equal(info.status, 200);
  assert.equal(info.data.stats.balance, 30);
});
