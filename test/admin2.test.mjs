// second-round tests for the admin console, backups, restore and reminders.
// run with: npm test
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startBlobs } from './_blobs.mjs';

let core, backup, records;
const DAY = 864e5;
const ADMIN = '../netlify/functions/admin.mjs';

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
  records = await import('../netlify/lib/records.mjs');
});
after(async () => { await stopBlobs(); });

let ipN = 0;
const call = async (mod, body, headers = {}) => {
  const handler = (await import(mod)).default;
  const res = await handler(new Request('https://useslate.net/.netlify/functions/x', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-nf-client-connection-ip': `10.1.0.${++ipN % 250}`, ...headers },
    body: JSON.stringify(body),
  }));
  let data = null;
  try { data = await res.json(); } catch {}
  return { status: res.status, data };
};
const admin = (body, headers = {}) => call(ADMIN, body, { 'x-admin-token': 'admin-secret-token', ...headers });

/* ---------- backup and restore ---------- */

test('the product build is not backed up and a restore never writes it', async () => {
  const s = core.store();
  const bin = Buffer.from([0xff, 0xfe, 0x00, 0x80, 0x4d, 0x5a]);
  await s.set('artifact:latest', bin, { metadata: { contentType: 'application/zip' } });
  const out = await backup.runBackup({ reason: 'test' });
  assert.equal(out.ok, true);
  const snap = await backup.readBackup(out.name);
  assert.ok(!('artifact:latest' in snap.data));

  // an older snapshot that did carry it (mangled as text) must not be written back
  const old = { version: 2, data: { 'artifact:flint:latest': 'mangled' } };
  const r = await backup.restore(old, { apply: true });
  assert.equal(r.total, 0);
  assert.equal(await s.get('artifact:flint:latest'), null);
  assert.deepEqual(Buffer.from(await s.get('artifact:latest', { type: 'arrayBuffer' })), bin);
});

test('a future start date in a backup does not beat a later edit', async () => {
  const s = core.store();
  const email = 'future-start@test.dev';
  // a live month key with 25 days left topped up with a week: the tier stays
  // month, so started lands in the future
  let a = await core.issueKey(email, 'month', null);
  a.started = Date.now() - 5 * DAY;
  await core.saveOrder(a);
  a = await core.issueKey(email, 'week', a);
  assert.equal(a.tier, 'month');
  assert.ok(a.started > Date.now());
  const { name } = await backup.runBackup({ reason: 'test' });

  // later the key is cut back by hand
  const r = await admin({ action: 'retier', key: a.key, tier: 'week' });
  assert.equal(r.status, 200);
  const live = await s.get(`order-k:${a.key}`, { type: 'json' });

  const snap = await backup.readBackup(name);
  const res = await backup.restore(snap, { prefix: `order-k:${a.key}`, apply: true });
  assert.equal(res.overwrite.n, 0);
  assert.equal(res.keptNewer.n, 1);
  assert.deepEqual(await s.get(`order-k:${a.key}`, { type: 'json' }), live);
});

test('restore skips values that are not text and leaves a record that changed mid-run', async () => {
  const s = core.store();
  const snap = { version: 2, data: {
    'ticket:BAD1': { not: 'text' },
    'ticket:RACE1': JSON.stringify({ id: 'RACE1', at: 1 }),
  } };
  const res0 = await backup.restore(snap, { prefix: 'ticket:BAD1', apply: true });
  assert.equal(res0.total, 0);
  assert.equal(await s.get('ticket:BAD1'), null);

  // a store whose first read says missing, then a live write lands
  let reads = 0;
  const racy = {
    get: async (k, o) => (++reads === 1 ? null : JSON.stringify({ id: 'RACE1', at: Date.now(), live: true })),
    set: async () => { throw new Error('must not write'); },
  };
  const res = await backup.restore(snap, { s: racy, prefix: 'ticket:RACE1', apply: true });
  assert.equal(res.written, 0);
  assert.equal(res.changed.n, 1);
});

/* ---------- reminders ---------- */

test('reminders follow the paid stretch, not the tier', async () => {
  const { dueReminders } = await import('../netlify/functions/expiry-reminder.mjs');
  const now = Date.now();
  // six day keys stacked: tier day, but six paid days
  let stack = await core.issueKey('stack-day@test.dev', 'day', null);
  for (let i = 0; i < 5; i++) stack = await core.issueKey(stack.email, 'day', stack);
  assert.equal(stack.tier, 'day');
  stack.started -= 4 * DAY; stack.paidAt -= 4 * DAY; // two days left
  // a week key with hours left topped up with one day: tier stays week
  let top = await core.issueKey('topup@test.dev', 'week', null);
  top.started = now - 7 * DAY + 6 * 3600e3;
  top.paidAt = now - 7 * DAY;
  await core.saveOrder(top);
  top = await core.issueKey(top.email, 'day', top);
  assert.equal(top.tier, 'week');
  const due = await dueReminders([stack, top], now);
  assert.deepEqual(due.map(a => a.key), [stack.key]);
});

/* ---------- admin ---------- */

test('a comped key adds nothing to revenue', async () => {
  const email = 'comp@test.dev';
  const r = await admin({ action: 'issue', email, tier: 'month' });
  assert.equal(r.status, 200);
  assert.equal(r.data.row.spent, 0);
  const again = await admin({ action: 'issue', email, tier: 'month' });
  assert.equal(again.data.row.spent, 0, 'a comp on top of a key does not count as a sale');
  const { weeklySummary } = await import('../netlify/functions/scheduled-weekly.mjs');
  const w = await weeklySummary();
  assert.ok(!w.lines.join(' ').includes('NaN'));
});

test('an admin session is only minted against a fresh code', async () => {
  process.env.ADMIN_TOTP_SECRET = 'JBSWY3DPEHPK3PXP';
  try {
    const code = core.totpCode(process.env.ADMIN_TOTP_SECRET);
    const first = await admin({ action: 'login' }, { 'x-admin-totp': code });
    assert.equal(first.status, 200);
    assert.ok(first.data.session);
    const bySession = await admin({ action: 'login' }, { 'x-admin-session': first.data.session });
    assert.equal(bySession.status, 200);
    assert.equal(bySession.data.session, undefined, 'a session cannot renew itself');
    const none = await admin({ action: 'stats' });
    assert.equal(none.status, 403);
  } finally {
    delete process.env.ADMIN_TOTP_SECRET;
  }
});

test('manual confirm charges the upgrade difference and survives a retry', async () => {
  const email = 'confirm-up@test.dev';
  const a = await core.issueKey(email, 'month', null);
  await core.putPending('paypal', 'UP-1', { email, key: a.key, tier: 'life', upgrade: true, fromTier: 'month', priceDiff: 40, price: 40 });
  const r = await admin({ action: 'confirm', ref: 'UP-1', provider: 'paypal' });
  assert.equal(r.status, 200);
  assert.equal(r.data.row.key, a.key);
  assert.equal(r.data.row.tier, 'life');
  assert.equal(r.data.row.spent, Math.round((a.spent + 40) * 100) / 100);

  // a crash after the keys were written: the retry reuses the saved plan
  await core.store().delete('fulfilled:paypal:UP-1');
  await core.putPending('paypal', 'UP-1', { email, key: a.key, tier: 'life', upgrade: true, priceDiff: 40, price: 40 });
  const again = await admin({ action: 'confirm', ref: 'UP-1', provider: 'paypal' });
  assert.equal(again.status, 200);
  const rec = await core.getOrderByKey(a.key);
  assert.equal(rec.spent, r.data.row.spent, 'not charged twice');
  assert.equal(rec.orders, r.data.row.orders);
});

test('manual confirm leaves webhook orders to the webhook', async () => {
  const email = 'confirm-hook@test.dev';
  // a paypal checkout order the webhook has started on
  await core.putPending('paypal', 'HOOK-1', { email, tier: 'month', price: 29.99, paypalOrderId: 'PO-1' });
  await core.writeIntent('paypal', 'HOOK-1', { v: 2, accts: [], keys: [], committed: false });
  const r = await admin({ action: 'confirm', ref: 'HOOK-1', provider: 'paypal' });
  assert.equal(r.data.error, 'webhook_in_progress');
  assert.equal((await core.keysFor(email)).length, 0);

  // an api order nobody has touched needs an explicit force
  await core.putPending('paypal', 'API-1', { email, tier: 'month', price: 29.99, paypalOrderId: 'PO-2' });
  const soft = await admin({ action: 'confirm', ref: 'API-1', provider: 'paypal' });
  assert.equal(soft.data.error, 'paypal_api_order');
  assert.equal((await core.keysFor(email)).length, 0);
  assert.ok(await core.claimPayment('paypal', 'API-1'), 'a refused confirm releases its claim');
  await core.releaseClaim('paypal', 'API-1');
  const forced = await admin({ action: 'confirm', ref: 'API-1', provider: 'paypal', force: true });
  assert.equal(forced.status, 200);
  assert.equal((await core.keysFor(email)).length, 1);
});

test('the key list for an email never includes a key another address holds', async () => {
  const mine = await core.issueKey('idx-a@test.dev', 'month', null);
  const theirs = await core.issueKey('idx-b@test.dev', 'month', null);
  await core.store().setJSON('keys:idx-a@test.dev', [mine.key, theirs.key]);
  const keys = (await records.keysForEmail('idx-a@test.dev')).map(a => a.key);
  assert.deepEqual(keys, [mine.key]);
  const r = await admin({ action: 'revoke', email: 'idx-a@test.dev', all: true });
  assert.equal(r.data.count, 1);
  assert.equal((await core.getOrderByKey(theirs.key)).revoked, false);
});

test('retier refuses retired tiers', async () => {
  const a = await core.issueKey('retier-retired@test.dev', 'month', null);
  for (const tier of ['quarter', 'once', 'basalt-month']) {
    const r = await admin({ action: 'retier', key: a.key, tier });
    assert.equal(r.status, 400, tier);
    assert.equal(r.data.error, 'bad_tier', tier);
    assert.equal((await core.getOrderByKey(a.key)).tier, 'month', tier);
  }
});

test('undo-payment takes back one payment like the webhook, and needs a ref', async () => {
  const email = 'undo@test.dev';
  const base = await core.issueKey(email, 'month', null);
  const end = core.expiresAt(base);
  await core.putPending('paypal', 'ff-1', { email, tier: 'week', price: 14.99 });
  assert.equal((await admin({ action: 'confirm', ref: 'ff-1', provider: 'paypal' })).status, 200);
  assert.equal((await admin({ action: 'undo-payment', provider: 'paypal' })).status, 400);
  const r = await admin({ action: 'undo-payment', ref: 'ff-1', provider: 'paypal' });
  assert.equal(r.status, 200);
  const after = await core.getOrderByKey(base.key);
  assert.equal(after.revoked, false);
  assert.ok(Math.abs(core.expiresAt(after) - end) < 5000);
});

/* ---------- console auth ---------- */

test('a 2FA code works once, and a dead session never locks the admin out', async () => {
  process.env.ADMIN_TOTP_SECRET = 'JBSWY3DPEHPK3PXP';
  const ip = { 'x-nf-client-connection-ip': '10.9.9.9' };
  try {
    await core.store().delete('admin-auth:totp');
    const code = core.totpCode(process.env.ADMIN_TOTP_SECRET);
    const first = await admin({ action: 'login' }, { ...ip, 'x-admin-totp': code });
    assert.equal(first.status, 200);
    assert.ok(first.data.session);
    const replay = await admin({ action: 'login' }, { ...ip, 'x-admin-totp': code });
    assert.equal(replay.status, 403, 'a used code is refused');
    assert.equal(replay.data.error, 'bad_token');
    // a console left open past its session: many calls with a dead session alone
    const dead = `${Date.now() - 1000}.${'0'.repeat(24)}.x`;
    for (let i = 0; i < 12; i++) {
      const r = await call(ADMIN, { action: 'stats' }, { ...ip, 'x-admin-session': dead });
      assert.equal(r.status, 403);
      assert.equal(r.data.error, 'session_expired');
    }
    const ok = await call(ADMIN, { action: 'stats' }, { ...ip, 'x-admin-session': first.data.session });
    assert.equal(ok.status, 200, 'the address is not locked out');
  } finally {
    delete process.env.ADMIN_TOTP_SECRET;
  }
});

test('the right token with a wrong code counts toward the lockout and alerts once', async () => {
  process.env.ADMIN_TOTP_SECRET = 'JBSWY3DPEHPK3PXP';
  process.env.DISCORD_WEBHOOK_ERRORS = 'https://discord.test/api/webhooks/1/x';
  const saved = globalThis.fetch;
  const posts = [];
  globalThis.fetch = async (u, o) => { posts.push(JSON.parse(o.body)); return new Response('', { status: 204 }); };
  const ip = { 'x-nf-client-connection-ip': '10.9.9.8' };
  try {
    // counter names are keyed hashes: clear the admin ones (the alert gate among them)
    const { blobs } = await core.store().list({ prefix: 'rl:admin:' });
    for (const b of blobs) await core.store().delete(b.key);
    for (let i = 0; i < 10; i++) {
      const r = await admin({ action: 'stats' }, { ...ip, 'x-admin-totp': '000000' });
      assert.equal(r.status, 403);
      assert.equal(r.data.error, 'bad_token', 'answers like a wrong token');
    }
    assert.equal(posts.length, 1, 'one alert, not one per try');
    assert.match(posts[0].embeds[0].title, /right token, wrong code/);
    await core.store().delete('admin-auth:totp');
    const locked = await admin({ action: 'login' }, { ...ip, 'x-admin-totp': core.totpCode(process.env.ADMIN_TOTP_SECRET) });
    assert.equal(locked.status, 429, 'ten wrong codes lock the address out');
  } finally {
    globalThis.fetch = saved;
    delete process.env.ADMIN_TOTP_SECRET;
    delete process.env.DISCORD_WEBHOOK_ERRORS;
  }
});

test('a session works on its own, is listed, and stops working once revoked', async () => {
  assert.equal(core.adminTokenOk, undefined, 'the sync check is gone');
  const login = await admin({ action: 'login' });
  assert.ok(login.data.session, 'token-only unlock also gets a session');
  const s = { 'x-admin-session': login.data.session };
  assert.equal((await call(ADMIN, { action: 'stats' }, s)).status, 200, 'no token needed with a session');
  assert.equal((await call(ADMIN, { action: 'login' }, s)).data.session, undefined, 'a session cannot renew itself');
  const list = await call(ADMIN, { action: 'sessions' }, s);
  assert.ok(list.data.rows.some(r => r.current));
  assert.ok(!JSON.stringify(list.data).includes('admin-secret-token'));
  // the other admin endpoints take the session too
  assert.equal((await call('../netlify/functions/backup.mjs', {}, s)).status, 200);
  assert.equal((await call(ADMIN, { action: 'session-revoke' }, s)).data.revoked, 1);
  const gone = await call(ADMIN, { action: 'stats' }, s);
  assert.equal(gone.status, 403);
  assert.equal(gone.data.error, 'session_expired');
  assert.equal((await call('../netlify/functions/backup.mjs', {}, s)).status, 403);
  // a forged signature on a stored id is refused
  const [exp, sid] = login.data.session.split('.');
  const again = await admin({ action: 'login' });
  const [, sid2] = again.data.session.split('.');
  const forged = await call(ADMIN, { action: 'stats' }, { 'x-admin-session': `${exp}.${sid2}.${'0'.repeat(64)}` });
  assert.equal(forged.status, 403);
  assert.ok(sid && sid2 && sid !== sid2);
  // end all
  const all = await call(ADMIN, { action: 'session-revoke', all: true }, { 'x-admin-session': again.data.session });
  assert.ok(all.data.revoked >= 1);
  assert.equal((await call(ADMIN, { action: 'stats' }, { 'x-admin-session': again.data.session })).status, 403);
  assert.equal(backup.isDurable('admin-auth:s:0123456789abcdef01234567'), false, 'sessions are never backed up');
  assert.equal(backup.isDurable('admin-auth:totp'), false);
});

test('a stored manifest that set-manifest would refuse is not served', async () => {
  const s = core.store();
  const upd = (await import('../netlify/functions/update-check.mjs')).default;
  const check = async n => (await upd(new Request('https://useslate.net/.netlify/functions/update-check?product=flint&version=0.0.1',
    { headers: { 'x-nf-client-connection-ip': `10.2.0.${n}` } }))).json();
  await s.setJSON('manifest:flint', { version: '9.9.9', url: 'http://files.example.net/flint.exe', hash: null, notes: 'old' });
  const bad = await check(1);
  assert.equal(bad.latest, '0.1.0', 'falls back to the default');
  assert.notEqual(bad.url, 'http://files.example.net/flint.exe');
  const good = { version: '0.2.0', url: 'https://useslate.net/dl/flint-0.2.0.zip', hash: 'a'.repeat(64) };
  await s.setJSON('manifest:flint', good);
  assert.equal((await check(2)).url, good.url);
  await s.delete('manifest:flint');
});

test('the console page frames nothing and carries no playbook before sign-in', async () => {
  const { readFileSync } = await import('node:fs');
  const toml = readFileSync(new URL('../netlify.toml', import.meta.url), 'utf8');
  assert.match(toml, /frame-src 'none'/);
  assert.ok(!toml.includes('claude.site'));
  const html = readFileSync(new URL('../public/admin/index.html', import.meta.url), 'utf8');
  assert.ok(!/<iframe/i.test(html));
  assert.ok(!/claude\.site/i.test(html));
  assert.ok(!/playbook/i.test(html));
});
