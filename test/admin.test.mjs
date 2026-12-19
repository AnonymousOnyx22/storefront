// tests for the admin console, reseller program, backups, reminders and
// the scheduled jobs. run with: npm test
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startBlobs } from './_blobs.mjs';

let core, backup, reseller;
const DAY = 864e5;
const ADMIN = '../netlify/functions/admin.mjs';
const RESELLER = '../netlify/functions/reseller.mjs';

let stopBlobs;
before(async () => {
  stopBlobs = await startBlobs();
  delete process.env.RESEND_API_KEY;
  delete process.env.DISCORD_WEBHOOK_URL;
  delete process.env.ADMIN_TOTP_SECRET;
  for (const k of ['BACKUP_S3_ENDPOINT', 'BACKUP_S3_BUCKET', 'BACKUP_S3_KEY_ID', 'BACKUP_S3_SECRET']) delete process.env[k];
  process.env.ADMIN_TOKEN = 'admin-secret-token';
  core = await import('../netlify/lib/core.mjs');
  backup = await import('../netlify/lib/backup.mjs');
  reseller = await import(RESELLER);
});
after(async () => { await stopBlobs(); });

let ipN = 0;
const call = async (mod, body, { method = 'POST', headers = {} } = {}) => {
  const handler = (await import(mod)).default;
  const init = { method, headers: { 'content-type': 'application/json', 'x-nf-client-connection-ip': `10.0.0.${++ipN % 250}`, ...headers } };
  if (method !== 'GET') init.body = JSON.stringify(body);
  const res = await handler(new Request('https://useslate.net/.netlify/functions/x', init));
  let data = null;
  try { data = await res.json(); } catch {}
  return { status: res.status, data };
};
const admin = (body, headers = {}) => call(ADMIN, body, { headers: { 'x-admin-token': 'admin-secret-token', ...headers } });

async function newReseller(balance = 0) {
  const r = await admin({ action: 'reseller-create', name: `shop ${Math.random().toString(36).slice(2, 6)}` });
  assert.equal(r.status, 200);
  if (balance) assert.equal((await admin({ action: 'reseller-credit', token: r.data.reseller.token, amount: balance, note: 'paid' })).status, 200);
  return r.data.reseller.token;
}

/* ---------- reseller ---------- */

test('reseller buy with no balance mints nothing', async () => {
  const token = await newReseller(0);
  const r = await call(RESELLER, { action: 'buy', token, tier: 'life', qty: 5, confirm: true });
  assert.equal(r.status, 402);
  assert.equal(r.data.error, 'insufficient_balance');
  const rec = await reseller.getReseller(token);
  assert.equal((rec.keys || []).length, 0);
});

test('reseller buy draws from the prepaid balance and caps the order size', async () => {
  const token = await newReseller(200);
  const big = await call(RESELLER, { action: 'buy', token, tier: 'week', qty: 51, confirm: true });
  assert.equal(big.status, 400);
  const r = await call(RESELLER, { action: 'buy', token, tier: 'week', qty: 5, confirm: true });
  assert.equal(r.status, 200);
  assert.equal(r.data.keys.length, 5);
  const unit = Math.round(14.99 * 0.75 * 100) / 100;
  assert.equal(r.data.balance, Math.round((200 - unit * 5) * 100) / 100);
  const rec = await reseller.getReseller(token);
  assert.equal(rec.balance, r.data.balance);
  assert.equal(rec.keys.length, 5);
  const one = await core.getOrderByKey(r.data.keys[0].key);
  assert.equal(one.reseller, rec.name);
  assert.equal(one.spent, unit, 'revenue is what the reseller paid, not list price');
});

test('two balance changes at once: one wins, the other is refused, balance never negative', async () => {
  const token = await newReseller(100);
  const [a, b] = await Promise.all([
    reseller.creditReseller(token, -60, 'x'),
    reseller.creditReseller(token, -60, 'y'),
  ]);
  const ok = [a, b].filter(x => x.reseller);
  assert.equal(ok.length, 1);
  assert.ok([a, b].some(x => x.busy));
  const rec = await reseller.getReseller(token);
  assert.equal(rec.balance, 40);
  const over = await reseller.creditReseller(token, -50, 'too much');
  assert.equal(over.error, 'insufficient_balance');
  assert.equal((await reseller.getReseller(token)).credits.length, 2, 'credit history is kept');
});

test('reseller keys for an existing customer are new records and leave theirs alone', async () => {
  const email = 'loyal@test.dev';
  const mine = await core.issueKey(email, 'month', null);
  const token = await newReseller(500);
  const r = await call(RESELLER, { action: 'buy', token, tier: 'month', qty: 5, emails: [email], confirm: true });
  assert.equal(r.status, 200);
  const after = await core.getOrder(email);
  assert.equal(after.key, mine.key, 'the email still points at the customer key');
  assert.equal(after.started, mine.started, 'not renewed');
  assert.equal(after.orders, 1);
  const theirs = r.data.keys.find(k => k.email === email);
  assert.ok(theirs && theirs.key !== mine.key);
  const fresh = await core.getOrderByKey(theirs.key);
  assert.equal(fresh.email, email);
  const list = await core.store().get(`keys:${email}`, { type: 'json' });
  assert.ok(list.includes(mine.key) && list.includes(theirs.key));
});

test('reseller keys for a buyer are written under the buyer\'s address lock', async () => {
  const e = 'reseller-locked@test.dev';
  const unit = Math.round(14.99 * 0.75 * 100) / 100;
  const token = await newReseller(200);
  assert.ok(await core.claimPayment('email', e));
  let r;
  try {
    r = await call(RESELLER, { action: 'buy', token, tier: 'week', qty: 5, emails: [e, e], confirm: true });
  } finally { await core.releaseClaim('email', e); }
  // the keys exist, but stay on their holder until the address is free
  assert.equal(r.status, 202);
  assert.equal(r.data.pending, true);
  assert.equal((await core.keysFor(e)).length, 0, 'nothing written to a locked address');
  await reseller.resumeOrders(await reseller.getReseller(token), 0);
  const rec = await reseller.getReseller(token);
  assert.equal(rec.purchases[0].status, 'done');
  const theirs = rec.keys.filter(k => k.email === e).map(k => k.key);
  assert.equal(theirs.length, 2);
  const list = await core.store().get(`keys:${e}`, { type: 'json' });
  for (const k of theirs) assert.ok(list.includes(k));
  assert.ok(theirs.includes((await core.getOrder(e)).key));
  assert.equal(rec.balance, Math.round((200 - unit * 5) * 100) / 100, 'every key was delivered: nothing refunded');
});

test('bad reseller tokens lock the address out', async () => {
  const h = { 'x-nf-client-connection-ip': '6.6.6.6' };
  for (let i = 0; i < 10; i++) await call(RESELLER, { action: 'info', token: 'x'.repeat(32) }, { headers: h });
  const good = await newReseller(0);
  const r = await call(RESELLER, { action: 'info', token: good }, { headers: h });
  assert.equal(r.status, 429);
});

const ridOf = token => reseller.hashToken(token).slice(0, 16);

test('reseller tokens are never stored in clear, and old records move to their hash', async () => {
  const token = await newReseller(50);
  const s = core.store();
  const names = [];
  for await (const page of s.list({ prefix: '', paginate: true })) for (const b of page.blobs || []) names.push(b.key);
  assert.ok(!names.some(k => k.includes(token)), 'no blob key holds the token');
  assert.ok(!JSON.stringify(await s.get(`reseller:h:${reseller.hashToken(token)}`, { type: 'json' })).includes(token));
  // a record from before hashing still signs in, and the first write moves it
  const old = 'L'.repeat(32);
  await s.setJSON(`reseller:${old}`, { name: 'legacy', token: old, created: 1, keys: [], balance: 10, totalSpent: 0 });
  assert.equal((await call(RESELLER, { action: 'info', token: old })).status, 200);
  const list = await admin({ action: 'reseller-list' });
  assert.ok(list.data.migrated >= 1);
  assert.ok(!JSON.stringify(list.data).includes(old) && !JSON.stringify(list.data).includes(token), 'the list shows no token');
  assert.equal(await s.get(`reseller:${old}`), null);
  assert.equal((await reseller.getReseller(old)).balance, 10);
  // a backup carries only the hash
  const { name } = await backup.runBackup({ reason: 'test' });
  const snap = await backup.readBackup(name);
  assert.ok(!Object.keys(snap.data).some(k => k.includes(token) || k.includes(old)));
});

test('a rotated token stops working and the new one keeps the balance', async () => {
  const token = await newReseller(30);
  const r = await admin({ action: 'reseller-rotate', id: ridOf(token) });
  assert.equal(r.status, 200);
  assert.equal((await call(RESELLER, { action: 'info', token })).status, 401);
  const info = await call(RESELLER, { action: 'info', token: r.data.token });
  assert.equal(info.data.stats.balance, 30);
});

test('a retried credit with the same id is applied once', async () => {
  const token = await newReseller(0);
  const one = await admin({ action: 'reseller-credit', id: ridOf(token), amount: 25, note: 'inv 1', creditId: 'credit-abc-123' });
  const two = await admin({ action: 'reseller-credit', id: ridOf(token), amount: 25, note: 'inv 1', creditId: 'credit-abc-123' });
  assert.equal(one.status, 200);
  assert.equal(two.data.duplicate, true);
  assert.equal((await reseller.getReseller(token)).balance, 25);
});

test('a retried order id is charged once', async () => {
  const token = await newReseller(200);
  const body = { action: 'buy', token, tier: 'week', qty: 5, order: 'abcdefabcdef', confirm: true };
  const a = await call(RESELLER, body);
  const b = await call(RESELLER, body);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.deepEqual(b.data.keys.map(k => k.key), a.data.keys.map(k => k.key));
  const rec = await reseller.getReseller(token);
  assert.equal(rec.purchases.length, 1);
  assert.equal(rec.keys.length, 5);
  assert.equal(rec.balance, a.data.balance);
});

test('an order cut off mid-mint is finished later, and refunded if it never finishes', async () => {
  const saved = { ...reseller.mint };
  try {
    // cut off: nothing minted in the first run, money held, no refund yet
    reseller.mint.budgetMs = 0;
    const token = await newReseller(200);
    const r = await call(RESELLER, { action: 'buy', token, tier: 'week', qty: 5, confirm: true });
    assert.equal(r.status, 202);
    let rec = await reseller.getReseller(token);
    assert.equal(rec.purchases[0].status, 'paid');
    assert.ok(rec.balance < 200);
    // the next run has time: same planned keys, settled once
    reseller.mint.budgetMs = 6000;
    await reseller.resumeOrders(rec, 0);
    rec = await reseller.getReseller(token);
    assert.equal(rec.purchases[0].status, 'done');
    assert.equal(rec.keys.length, 5);
    await reseller.resumeOrders(rec, 0);
    assert.equal((await reseller.getReseller(token)).keys.length, 5, 'a second resume changes nothing');

    // never gets time: refunded in full after the last try
    reseller.mint.budgetMs = 0;
    const t2 = await newReseller(200);
    await call(RESELLER, { action: 'buy', token: t2, tier: 'week', qty: 5, confirm: true });
    for (let i = 0; i < reseller.mint.attempts; i++) await reseller.resumeOrders(await reseller.getReseller(t2), 0);
    const r2 = await reseller.getReseller(t2);
    assert.equal(r2.purchases[0].status, 'refunded');
    assert.equal(r2.balance, 200);
    assert.equal(r2.keys.length, 0);
  } finally { Object.assign(reseller.mint, saved); }
});

test('a charged order with no mint record is held for review, never refunded blind', async () => {
  const token = await newReseller(100);
  await reseller.withReseller(token, async r => {
    r.balance = 40;
    r.purchases = [{ id: '0123456789ab', date: 1, tier: 'week', qty: 5, unitPrice: 12, total: 60, discount: '25%', status: 'paid' }];
    await core.store().setJSON(`reseller:h:${r.hash}`, { ...reseller.adminView(r), id: r.id });
    return {};
  });
  await reseller.resumeOrders(await reseller.getReseller(token), 0);
  const rec = await reseller.getReseller(token);
  assert.equal(rec.purchases[0].status, 'review');
  assert.equal(rec.balance, 40);
});

test('a stock key can be given to a buyer once, and they can then sign in', async () => {
  const token = await newReseller(200);
  const r = await call(RESELLER, { action: 'buy', token, tier: 'week', qty: 5, confirm: true });
  const k = r.data.keys[0];
  assert.match(k.email, /^reseller\+/);
  const a = await call(RESELLER, { action: 'assign', token, key: k.key, email: 'buyer1@test.dev' });
  assert.equal(a.status, 200);
  const acct = await core.getOrderByKey(k.key);
  assert.equal(acct.email, 'buyer1@test.dev');
  assert.equal((await core.getOrder('buyer1@test.dev')).key, k.key);
  const again = await call(RESELLER, { action: 'assign', token, key: k.key, email: 'other@test.dev' });
  assert.equal(again.status, 409, 'a key a buyer has is never moved');
  const signin = await call('../netlify/functions/signin.mjs', { email: 'buyer1@test.dev', key: k.key });
  assert.equal(signin.status, 200);
});

test('several keys for one buyer in one order all reach that buyer', async () => {
  const token = await newReseller(200);
  const email = 'multi@test.dev';
  const r = await call(RESELLER, { action: 'buy', token, tier: 'week', qty: 5, emails: [email, '', email, 'not-an-email', email], confirm: true });
  assert.equal(r.status, 200);
  const theirs = r.data.keys.filter(k => k.email === email);
  assert.equal(theirs.length, 3);
  for (const k of theirs) assert.equal((await core.getOrderByKey(k.key)).email, email);
  assert.equal(r.data.keys.filter(k => /^reseller\+/.test(k.email)).length, 2, 'blank and bad lines stay in stock');
  const list = await core.store().get(`keys:${email}`, { type: 'json' });
  assert.equal(list.length, 3);
});

test('the reseller form only offers tiers on sale', async () => {
  const token = await newReseller(0);
  const info = await call(RESELLER, { action: 'info', token });
  const ids = info.data.tiers.map(t => t.id);
  assert.ok(ids.includes('month'));
  if (process.env.FLINT_ON_SALE !== '1') assert.ok(!ids.some(id => id.startsWith('flint') || id.startsWith('bundle')));
});

/* ---------- admin ---------- */

test('admin GET is 405 and wrong tokens are refused', async () => {
  assert.equal((await call(ADMIN, null, { method: 'GET' })).status, 405);
  assert.equal((await call(ADMIN, { action: 'stats' }, { headers: { 'x-admin-token': 'no' } })).status, 403);
});

test('extend and ban wave add to the current expiry, never cut it short', async () => {
  const a = await core.issueKey('extend@test.dev', 'month', null);
  const exp = core.expiresAt(a);
  const r = await admin({ action: 'extend', key: a.key, days: 3 });
  assert.equal(r.status, 200);
  assert.ok(Math.abs(r.data.row.expires - (exp + 3 * DAY)) < 1000);

  const b = await core.issueKey('wave@test.dev', 'flint-month', null);
  const bexp = core.expiresAt(b);
  const w = await admin({ action: 'banwave', product: 'flint', extend: 3 });
  assert.equal(w.status, 200);
  const after = await core.getOrderByKey(b.key);
  assert.ok(Math.abs(core.expiresAt(after) - (bexp + 3 * DAY)) < 1000);
  const again = await admin({ action: 'banwave', product: 'flint', extend: 3 });
  assert.equal(again.status, 409, 'a second click does not pay out twice');
  assert.equal(core.expiresAt(await core.getOrderByKey(b.key)), core.expiresAt(after));
});

test('admin acts on the exact key, and revoke all covers every key of a refund', async () => {
  const email = 'bundle@test.dev';
  const onyx = await core.issueKey(email, 'month', null);
  const flint = await core.issueKey(email, 'flint-month', null);
  assert.equal((await core.getOrder(email)).key, onyx.key);

  const g = await admin({ action: 'get', key: flint.key });
  assert.equal(g.data.row.key, flint.key);
  assert.equal(g.data.keys.length, 2);

  const one = await admin({ action: 'revoke', key: flint.key });
  assert.equal(one.status, 200);
  assert.equal((await core.getOrderByKey(flint.key)).revoked, true);
  assert.equal((await core.getOrderByKey(onyx.key)).revoked, false);
  assert.equal((await core.getOrder(email)).key, onyx.key, 'the email record still points at the first key');

  await admin({ action: 'unrevoke', key: flint.key });
  const all = await admin({ action: 'revoke', email, all: true, note: 'refund' });
  assert.equal(all.data.count, 2);
  assert.equal((await core.getOrderByKey(flint.key)).revoked, true);
  assert.equal((await core.getOrderByKey(onyx.key)).revoked, true);
});

test('manifest needs https on an allowed host and a sha256', async () => {
  const base = { action: 'set-manifest', product: 'onyx', version: '1.3.0' };
  const hash = 'a'.repeat(64);
  assert.equal((await admin({ ...base, url: 'http://useslate.net/a.exe', hash })).data.error, 'url_must_be_https');
  assert.equal((await admin({ ...base, url: 'https://evil.example/a.exe', hash })).data.error, 'url_host_not_allowed');
  assert.equal((await admin({ ...base, url: 'https://useslate.net.evil.example/a.exe', hash })).data.error, 'url_host_not_allowed');
  assert.equal((await admin({ ...base, url: 'https://useslate.net/a.exe' })).data.error, 'sha256_required');
  const ok = await admin({ ...base, url: 'https://dl.useslate.net/a.exe', hash });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.manifest.hash, hash);
});

test('evidence export holds history, payment proof and other keys', async () => {
  const email = 'dispute@test.dev';
  await core.putPending('paypal', 'MANUAL-1', { email, tier: 'bundle-week' });
  const c = await admin({ action: 'confirm', ref: 'MANUAL-1', provider: 'paypal' });
  assert.equal(c.status, 200);
  const again = await admin({ action: 'confirm', ref: 'MANUAL-1', provider: 'paypal' });
  assert.equal(again.data.error, 'already_fulfilled');
  const keys = await core.store().get(`keys:${email}`, { type: 'json' });
  assert.equal(keys.length, 2, 'a bundle confirmed by hand gets both keys');

  const e = await admin({ action: 'evidence', key: keys[1] });
  assert.equal(e.status, 200);
  assert.equal(e.data.evidence.key, keys[1]);
  assert.ok(e.data.evidence.history.length >= 1);
  assert.ok(e.data.evidence.paymentIndex.some(p => p.index === 'paidref:paypal:MANUAL-1'));
  assert.equal(e.data.evidence.otherKeys.length, 1);
});

/* ---------- backups ---------- */

test('sigv4 matches the aws documented example', () => {
  const r = backup.signS3({
    method: 'PUT', host: 'examplebucket.s3.amazonaws.com', path: '/test$file.text', region: 'us-east-1',
    keyId: 'AKIAIOSFODNN7EXAMPLE', secret: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', body: 'Welcome to Amazon S3.',
    headers: { date: 'Fri, 24 May 2013 00:00:00 GMT', 'x-amz-storage-class': 'REDUCED_REDUNDANCY' },
    now: new Date('2013-05-24T00:00:00Z'),
  });
  assert.equal(r.signature, '98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd');
});

test('backup keeps every durable prefix and skips counters', async () => {
  const s = core.store();
  for (const k of ['pay:x:1', 'fulfilled:x:1', 'paidref:x:1', 'cap:1', 'ref:ABCD', 'refused:ABCD:a', 'manifest:onyx', 'ticket:T1'])
    await s.setJSON(k, { at: Date.now() });
  for (const k of ['rl:a', 'telemetry:2026-01-01:x', 'hits:2026-01-01:index', 'claim:x:1']) await s.setJSON(k, { t: 1 });
  const out = await backup.runBackup({ reason: 'test' });
  assert.equal(out.ok, true);
  assert.equal(out.offsite, 'not configured');
  const snap = await backup.readBackup(out.name);
  for (const k of ['pay:x:1', 'fulfilled:x:1', 'paidref:x:1', 'cap:1', 'ref:ABCD', 'manifest:onyx', 'ticket:T1']) assert.ok(k in snap.data, k);
  for (const k of ['rl:a', 'telemetry:2026-01-01:x', 'hits:2026-01-01:index', 'claim:x:1']) assert.ok(!(k in snap.data), k);
  assert.ok(Object.keys(snap.data).some(k => k.startsWith('order-k:')));
  assert.ok(Object.keys(snap.data).some(k => k.startsWith('reseller:')));
});

test('restore dry run reports, apply fills gaps, newer records stay unless forced', async () => {
  const s = core.store();
  const a = await core.issueKey('restore-a@test.dev', 'month', null);
  const b = await core.issueKey('restore-b@test.dev', 'month', null);
  const { name } = await backup.runBackup({ reason: 'test' });
  await s.delete(`order-k:${a.key}`);
  const newer = { ...b, history: [{ at: Date.now() + 5000, what: 'note', note: 'later' }, ...b.history] };
  await s.setJSON(`order-k:${b.key}`, newer);

  const dry = await admin({ action: 'backup-restore', name, prefix: 'order-k:' });
  assert.equal(dry.status, 200);
  assert.ok(dry.data.create.keys.includes(`order-k:${a.key}`));
  assert.ok(dry.data.keptNewer.keys.includes(`order-k:${b.key}`));
  assert.equal(dry.data.written, 0);
  assert.equal(await s.get(`order-k:${a.key}`), null, 'dry run wrote nothing');

  const wet = await admin({ action: 'backup-restore', name, prefix: 'order-k:', apply: true });
  assert.ok(wet.data.written >= 1);
  assert.equal((await s.get(`order-k:${a.key}`, { type: 'json' })).key, a.key);
  assert.equal((await s.get(`order-k:${b.key}`, { type: 'json' })).history[0].note, 'later');

  const snap = await backup.readBackup(name);
  const forced = await backup.restore(snap, { prefix: `order-k:${b.key}`, apply: true, force: true });
  assert.equal(forced.overwrite.n, 1);
  assert.notEqual((await s.get(`order-k:${b.key}`, { type: 'json' })).history[0].note, 'later');
});

test('old v1 backups still decode', () => {
  const snap = backup.decode(JSON.stringify({ version: 1, orders: [{ key: 'SLT-AAAA-BBBB-CCCC-DDDD', email: 'v1@test.dev' }], resellers: [], tickets: [] }));
  assert.ok(snap.data['order-k:SLT-AAAA-BBBB-CCCC-DDDD']);
  assert.equal(snap.data['key:SLT-AAAA-BBBB-CCCC-DDDD'], 'v1@test.dev');
});

test('off-site copy is uploaded when configured, and a failure alerts', async () => {
  Object.assign(process.env, {
    BACKUP_S3_ENDPOINT: 'https://s3.example.test', BACKUP_S3_BUCKET: 'bk', BACKUP_S3_KEY_ID: 'id', BACKUP_S3_SECRET: 'sec',
    DISCORD_WEBHOOK_ERRORS: 'https://discord.test/hook',
  });
  const real = globalThis.fetch;
  const seen = [];
  let fail = false;
  globalThis.fetch = async (url, opts = {}) => {
    seen.push([opts.method, String(url), opts.headers || {}]);
    if (String(url).startsWith('https://s3.example.test')) return new Response('', { status: fail ? 500 : 200 });
    return new Response('{}', { status: 200 });
  };
  try {
    const ok = await backup.runBackup({ reason: 'test' });
    assert.equal(ok.offsite, 'uploaded');
    const put = seen.find(([m, u]) => m === 'PUT' && u.startsWith('https://s3.example.test/bk/slate/'));
    assert.ok(put && /^AWS4-HMAC-SHA256 Credential=id\//.test(put[2].authorization));
    fail = true;
    seen.length = 0;
    const bad = await backup.runBackup({ reason: 'test' });
    assert.equal(bad.offsite, 'failed');
    assert.ok(seen.some(([, u]) => u === 'https://discord.test/hook'), 'the failure went to discord');
  } finally {
    globalThis.fetch = real;
    for (const k of ['BACKUP_S3_ENDPOINT', 'BACKUP_S3_BUCKET', 'BACKUP_S3_KEY_ID', 'BACKUP_S3_SECRET', 'DISCORD_WEBHOOK_ERRORS']) delete process.env[k];
  }
});

test('backup keeps only the newest copies', async () => {
  process.env.BACKUP_KEEP = '2';
  try {
    for (let i = 0; i < 3; i++) await backup.runBackup({ reason: 'test', now: Date.now() + i * 1000 });
    assert.equal((await backup.listBackups()).length, 2);
  } finally { delete process.env.BACKUP_KEEP; }
});

/* ---------- scheduled jobs ---------- */

test('cleanup prunes old pay, hits and markers but never young payments', async () => {
  const { cleanup } = await import('../netlify/functions/scheduled-cleanup.mjs');
  const s = core.store();
  const now = Date.now();
  await s.setJSON('pay:nowpayments:young', { email: 'a@b.co', at: now - 20 * DAY });
  await s.setJSON('pay:nowpayments:old', { email: 'a@b.co', at: now - 90 * DAY });
  await s.setJSON('pay:nowpayments:undated', { email: 'a@b.co' });
  const oldDay = new Date(now - 120 * DAY).toISOString().slice(0, 10);
  await s.set(`hits:${oldDay}:index`, '4');
  await s.set(`hits:${new Date(now).toISOString().slice(0, 10)}:index`, '4');
  await s.set('reminded:old', String(now - 200 * DAY));
  await cleanup(now);
  assert.ok(await s.get('pay:nowpayments:young'));
  assert.ok(await s.get('pay:nowpayments:undated'));
  assert.equal(await s.get('pay:nowpayments:old'), null);
  assert.equal(await s.get(`hits:${oldDay}:index`), null);
  assert.ok(await s.get(`hits:${new Date(now).toISOString().slice(0, 10)}:index`));
  assert.equal(await s.get('reminded:old'), null);
});

test('reminders skip short keys and go once per key per expiry', async () => {
  const { dueReminders, runReminders } = await import('../netlify/functions/expiry-reminder.mjs');
  const now = Date.now();
  const day = await core.issueKey('rem-day@test.dev', 'day', null);
  const week = await core.issueKey('rem-week@test.dev', 'week', null);
  week.started = week.paidAt = now - 5 * DAY; // bought five days ago, two left
  await core.saveOrder(week);
  const due = await dueReminders([day, week], now);
  assert.deepEqual(due.map(a => a.key), [week.key]);

  process.env.RESEND_API_KEY = 'test';
  const real = globalThis.fetch;
  let sent = 0;
  globalThis.fetch = async url => { if (String(url).startsWith('https://api.resend.com')) sent++; return new Response('{}', { status: 200 }); };
  try {
    await runReminders({ now, orders: [day, week] });
    await runReminders({ now: now + 3600e3, orders: [day, week] });
  } finally {
    globalThis.fetch = real;
    delete process.env.RESEND_API_KEY;
  }
  assert.equal(sent, 1);

  // a renewal moves the expiry, so the next one gets its own reminder
  week.started += 30 * DAY;
  assert.equal((await dueReminders([week], now + 30 * DAY)).length, 1);

  // markers from before the change still count
  const legacy = await core.issueKey('rem-legacy@test.dev', 'week', null);
  legacy.started = legacy.paidAt = now - 5 * DAY;
  await core.store().set(`reminded:3d:${legacy.email}:${legacy.tier}:${legacy.started}`, '1');
  assert.equal((await dueReminders([legacy], now)).length, 0);
});

test('weekly summary does not count reseller stock as sales', async () => {
  const { weeklySummary } = await import('../netlify/functions/scheduled-weekly.mjs');
  const out = await weeklySummary();
  assert.ok(out.sum.resellerKeys >= 5);
});

test('queued key emails for a revoked key are dropped, not sent', async () => {
  const { retryMail } = await import('../netlify/functions/scheduled-mailq.mjs');
  const acct = await core.issueKey('mailq-revoked@test.dev', 'month', null);
  await core.queueEmail(acct, { kind: 'key' }, 'resend 500');
  acct.revoked = true;
  await core.saveOrder(acct);
  await retryMail(Date.now() + 3600e3);
  assert.equal(await core.store().get(`mailq:${acct.key}`), null);
});
