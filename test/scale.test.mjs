// tests for the time-bounded jobs: the order index, incremental backups,
// resumable restore, cleanup budgets, the ban wave run id and the mail queue.
// run with: npm test
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startBlobs } from './_blobs.mjs';

let core, backup;
const DAY = 864e5;
const ADMIN = '../netlify/functions/admin.mjs';
let stopBlobs;
before(async () => {
  stopBlobs = await startBlobs();
  delete process.env.RESEND_API_KEY;
  delete process.env.DISCORD_WEBHOOK_URL;
  delete process.env.ADMIN_TOTP_SECRET;
  for (const k of ['BACKUP_S3_ENDPOINT', 'BACKUP_S3_BUCKET', 'BACKUP_S3_KEY_ID', 'BACKUP_S3_SECRET', 'BACKUP_ENC_KEY']) delete process.env[k];
  process.env.ADMIN_TOKEN = 'admin-secret-token';
  core = await import('../netlify/lib/core.mjs');
  backup = await import('../netlify/lib/backup.mjs');
});
after(async () => { await stopBlobs(); });

let ipN = 0;
const admin = async body => {
  const handler = (await import(ADMIN)).default;
  const res = await handler(new Request('https://useslate.net/.netlify/functions/admin', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-admin-token': 'admin-secret-token', 'x-nf-client-connection-ip': `10.1.0.${++ipN % 250}` },
    body: JSON.stringify(body),
  }));
  return { status: res.status, data: await res.json().catch(() => null) };
};

// counts the reads a store makes, everything else passes through
function counting(s) {
  const n = { get: 0 };
  return [new Proxy(s, { get: (t, p) => (p === 'get' ? (...a) => { n.get++; return t.get(...a); } : typeof t[p] === 'function' ? t[p].bind(t) : t[p]) }), n];
}

test('the order index reads only records that changed, and keeps legacy keys', async () => {
  const a = await core.issueKey('idx-a@test.dev', 'month', null);
  const b = await core.issueKey('idx-b@test.dev', 'month', null);
  // a legacy key: email record and key: mapping only, no order-k:
  const legacy = { ...(await core.issueKey('idx-legacy@test.dev', 'month', null)) };
  await core.store().delete(`order-k:${legacy.key}`);
  const first = await core.orderRows();
  assert.equal(first.complete, true);
  for (const k of [a.key, b.key, legacy.key]) assert.ok(first.rows.some(r => r.key === k), k);

  const [s, n] = counting(core.store());
  await core.refreshOrderIndex({ s });
  const idle = n.get;
  a.note = 'changed';
  await core.saveOrder(a);
  n.get = 0;
  await core.refreshOrderIndex({ s });
  // the index blob and the one changed record; the legacy key is tracked by its email record etag
  assert.ok(n.get <= idle + 1, `read ${n.get} after one change, ${idle} when idle`);
  assert.equal((await core.orderRows()).rows.find(r => r.key === a.key).note, 'changed');
});

test('an index refresh cut by its budget is incomplete and finishes on the next call', async () => {
  for (let i = 0; i < 40; i++) await core.issueKey(`idx-many-${i}@test.dev`, 'week', null);
  await core.store().delete(core.ORDER_INDEX);
  const cut = await core.refreshOrderIndex({ budgetMs: 0 });
  assert.equal(cut.complete, false);
  assert.ok(cut.left > 0);
  const done = await core.refreshOrderIndex();
  assert.equal(done.complete, true);
});

test('backups are incremental and a cut run is saved, flagged and finished later', async () => {
  const s = core.store();
  const full = await backup.runBackup({ reason: 'test' });
  assert.equal(full.ok, true);
  assert.equal(full.incomplete, 0);
  const [cs, n] = counting(s);
  const again = await backup.runBackup({ s: cs, reason: 'test' });
  // only health:backup and the base backup are read when nothing changed
  assert.ok(n.get <= 3, `idle backup read ${n.get} records`);
  assert.equal(again.count, full.count);

  const c = await core.issueKey('bk-new@test.dev', 'month', null);
  const cut = await backup.runBackup({ reason: 'test', budgetMs: 0 });
  assert.ok(cut.ok && cut.incomplete > 0);
  const h = JSON.parse(await s.get('health:backup', { type: 'text' }));
  assert.equal(h.lastOk, again.at, 'an incomplete run keeps the last complete time');
  const next = await backup.runBackup({ reason: 'test' });
  assert.equal(next.incomplete, 0);
  assert.ok(`order-k:${c.key}` in (await backup.readBackup(next.name)).data);
});

test('a stale backup alerts from the uptime job', async () => {
  const { backupStale } = await import('../netlify/functions/scheduled-uptime.mjs');
  const s = core.store();
  await s.set('health:backup', JSON.stringify({ ran: new Date().toISOString(), lastOk: new Date(Date.now() - 30 * 3600e3).toISOString() }));
  await s.delete('health:backup-alerted');
  assert.ok((await backupStale(s)).length >= 1);
  await s.set('health:backup', JSON.stringify({ ran: new Date().toISOString(), lastOk: new Date().toISOString() }));
  assert.equal(await backupStale(s), null);
});

test('off-site copies are encrypted with BACKUP_ENC_KEY and still decode', () => {
  process.env.BACKUP_ENC_KEY = 'a'.repeat(64);
  try {
    const bytes = backup.encode({ version: 2, data: { 'order-k:X': '{}' } });
    const sealed = backup.seal(bytes, backup.encKey());
    assert.ok(!sealed.includes(Buffer.from('order-k')));
    assert.equal(backup.decode(sealed).data['order-k:X'], '{}');
    delete process.env.BACKUP_ENC_KEY;
    assert.throws(() => backup.decode(sealed), /BACKUP_ENC_KEY/);
  } finally { delete process.env.BACKUP_ENC_KEY; }
});

test('restore does not bring back used-up pay: and mailq: records unless asked', async () => {
  const s = core.store();
  const acct = await core.issueKey('rs-consumed@test.dev', 'month', null);
  await s.setJSON('pay:paypal:RS-1', { email: acct.email, tier: 'month', at: Date.now() });
  await core.queueEmail(acct, { kind: 'key' }, 'test');
  const { name } = await backup.runBackup({ reason: 'test' });
  await s.delete('pay:paypal:RS-1');
  await s.delete(`mailq:${acct.key}`);
  const snap = await backup.readBackup(name);
  const r = await backup.restore(snap, { apply: true });
  assert.equal(await s.get('pay:paypal:RS-1'), null);
  assert.equal(await s.get(`mailq:${acct.key}`), null);
  assert.ok(r.consumed.n >= 2);
  await backup.restore(snap, { prefix: 'pay:paypal:RS-1', apply: true });
  assert.ok(await s.get('pay:paypal:RS-1'), 'named prefix is restored');
});

test('restore in parts with after/next writes everything once', async () => {
  const s = core.store();
  for (let i = 0; i < 450; i++) await s.setJSON(`ticket:PART${String(i).padStart(4, '0')}`, { id: i, at: Date.now() });
  const { name } = await backup.runBackup({ reason: 'test' });
  for (let i = 0; i < 450; i++) await s.delete(`ticket:PART${String(i).padStart(4, '0')}`);
  const snap = await backup.readBackup(name);
  let after = '', written = 0, calls = 0;
  do {
    const r = await backup.restore(snap, { prefix: 'ticket:PART', apply: true, after, budgetMs: 0 });
    written += r.written; after = r.next; calls++;
  } while (after);
  assert.equal(written, 450);
  assert.ok(calls >= 3, 'cut into parts of 200');
});

test('cleanup runs every prefix within its budget and reports a cut', async () => {
  const { cleanup } = await import('../netlify/functions/scheduled-cleanup.mjs');
  const s = core.store();
  const now = Date.now();
  await s.setJSON('pay:x:old-budget', { at: now - 90 * DAY });
  for (let i = 0; i < 50; i++) await s.setJSON(`rl:budget:${i}`, { n: 1, t: now - 2 * DAY });
  const cut = await cleanup(now, { budgetMs: 0 });
  assert.ok(cut.rl.stopped === 'time');
  const out = await cleanup(now);
  assert.equal(await s.get('pay:x:old-budget'), null);
  assert.ok(!out.rl.stopped);
  assert.equal(await s.get('rl:budget:0'), null);
});

test('a ban wave run id never extends a key twice, even when called again', async () => {
  const a = await core.issueKey('bw-run@test.dev', 'flint-week', null);
  const end = core.expiresAt(a);
  const first = await admin({ action: 'banwave', product: 'flint', extend: 2, run: 'testrun-0001', force: true });
  assert.equal(first.status, 200);
  assert.equal(first.data.done, true);
  const again = await admin({ action: 'banwave', product: 'flint', extend: 2, run: 'testrun-0001', force: true });
  assert.equal(again.data.run, 'testrun-0001');
  assert.equal(core.expiresAt(await core.getOrderByKey(a.key)), end + 2 * DAY, 'the same run id pays out once');
  // the run record is gone (a crash before it was marked done): the per-key stamp still holds
  await core.store().delete('banwave:flint:testrun-0001');
  await admin({ action: 'banwave', product: 'flint', extend: 2, run: 'testrun-0001', force: true });
  assert.equal(core.expiresAt(await core.getOrderByKey(a.key)), end + 2 * DAY);
});

test('a mail job survives a store error while its key is read', async () => {
  const { retryMail } = await import('../netlify/functions/scheduled-mailq.mjs');
  const acct = await core.issueKey('mq-err@test.dev', 'month', null);
  await core.queueEmail(acct, { kind: 'key' }, 'resend 500');
  const s = core.store();
  const real = s.constructor.prototype.get;
  s.constructor.prototype.get = function (k, o) {
    return String(k).startsWith(`order-k:${acct.key}`) ? Promise.reject(new Error('store down')) : real.call(this, k, o);
  };
  try { await retryMail(Date.now() + 3600e3); } finally { s.constructor.prototype.get = real; }
  assert.ok(await s.get(`mailq:${acct.key}`), 'kept for the next run');
});

test('evidence finds the payment index without scanning every index', async () => {
  const email = 'ev-direct@test.dev';
  await core.putPending('paypal', 'EV-DIRECT-1', { email, tier: 'month' });
  assert.equal((await admin({ action: 'confirm', ref: 'EV-DIRECT-1', provider: 'paypal' })).status, 200);
  const acct = await core.getOrder(email);
  const e = await admin({ action: 'evidence', key: acct.key });
  assert.equal(e.data.evidence.paymentIndexScope, 'evidence');
  assert.ok(e.data.evidence.paymentIndex.some(p => p.index === 'paidref:paypal:EV-DIRECT-1'));
  const deep = await admin({ action: 'evidence', key: acct.key, deep: true });
  assert.equal(deep.data.evidence.paymentIndexScope, 'all');
});
