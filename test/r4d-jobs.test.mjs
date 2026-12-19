// backups, restore and the scheduled jobs' time budgets. no network.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startBlobs } from './_blobs.mjs';

let core, backup, stopBlobs;
const S3 = ['BACKUP_S3_ENDPOINT', 'BACKUP_S3_BUCKET', 'BACKUP_S3_KEY_ID', 'BACKUP_S3_SECRET', 'BACKUP_ENC_KEY'];
before(async () => {
  stopBlobs = await startBlobs();
  delete process.env.RESEND_API_KEY;
  delete process.env.DISCORD_WEBHOOK_URL;
  delete process.env.DISCORD_WEBHOOK_ERRORS;
  for (const k of S3) delete process.env[k];
  core = await import('../netlify/lib/core.mjs');
  backup = await import('../netlify/lib/backup.mjs');
});
after(async () => { await stopBlobs(); });

const withS3 = () => Object.assign(process.env, {
  BACKUP_S3_ENDPOINT: 'https://s3.example.test', BACKUP_S3_BUCKET: 'bk', BACKUP_S3_KEY_ID: 'id', BACKUP_S3_SECRET: 'sec',
});
const clearEnv = () => { for (const k of [...S3, 'DISCORD_WEBHOOK_ERRORS', 'BACKUP_KEEP']) delete process.env[k]; };

test('dbind: and banwave: are durable, and a released dbind: claim is not restored', async () => {
  assert.ok(backup.DURABLE.includes('dbind:'));
  assert.ok(backup.DURABLE.includes('banwave:'));
  assert.ok(backup.CONSUMED.includes('dbind:'));
  const s = core.store();
  await s.set('dbind:SLT-R4D-BIND', 'discord-user-1');
  const { name } = await backup.runBackup({ reason: 'test' });
  await s.delete('dbind:SLT-R4D-BIND');
  const snap = await backup.readBackup(name);
  assert.ok('dbind:SLT-R4D-BIND' in snap.data, 'backed up');
  const r = await backup.restore(snap, { apply: true });
  assert.equal(await s.get('dbind:SLT-R4D-BIND'), null);
  assert.ok(r.consumed.keys.includes('dbind:SLT-R4D-BIND'));
  await backup.restore(snap, { prefix: 'dbind:SLT-R4D-BIND', apply: true });
  assert.equal(await s.get('dbind:SLT-R4D-BIND'), 'discord-user-1', 'a named prefix is restored');
});

test('BACKUP_KEEP counts complete scheduled copies only', () => {
  const b = (d, k = '') => `backup:2026-12-${String(d).padStart(2, '0')}T03-15-00-000Z-ab12${k}`;
  assert.deepEqual(backup.pruneList([b(1), b(2), b(3)], 2), [b(1)]);
  // a cut run goes once a newer complete copy exists
  assert.deepEqual(backup.pruneList([b(1), b(2, '-part'), b(3)], 2), [b(2, '-part')]);
  // parts and console copies never push out a nightly one
  assert.deepEqual(backup.pruneList([b(1), b(2), b(3, '-part'), b(4, '-manual'), b(5, '-manual')], 2), []);
  assert.deepEqual(backup.pruneList([b(1, '-manual'), b(2), b(3), b(4, '-manual')], 2), [b(1, '-manual')]);
});

test('a cut run is saved as -part and a console run as -manual', async () => {
  await core.issueKey('r4d-part@test.dev', 'month', null);
  const cut = await backup.runBackup({ reason: 'test', budgetMs: 0 });
  assert.ok(cut.ok && cut.incomplete > 0);
  assert.match(cut.name, /-part$/);
  const manual = await backup.runBackup({ reason: 'admin', budgetMs: 4000 });
  assert.ok(manual.ok);
  assert.match(manual.name, /-manual$/);
  assert.ok(!(await backup.listBackups()).includes(cut.name), 'the part went once a complete copy existed');
});

test('health is written before the off-site upload, and no upload starts without time left', async () => {
  withS3();
  const real = globalThis.fetch;
  let atUpload = null, puts = 0;
  globalThis.fetch = async (url, opts = {}) => {
    if (String(url).startsWith('https://s3.example.test')) {
      puts++;
      atUpload = JSON.parse(await core.store().get('health:backup', { type: 'text' }));
      return new Response('', { status: 200 });
    }
    return new Response('{}', { status: 200 });
  };
  try {
    const ok = await backup.runBackup({ reason: 'test' });
    assert.equal(ok.offsite, 'uploaded');
    assert.equal(atUpload.offsite, 'pending');
    assert.equal(atUpload.ran, ok.at);
    puts = 0;
    const late = await backup.runBackup({ reason: 'test', limitMs: 0 });
    assert.equal(late.offsite, 'deferred');
    assert.equal(puts, 0);
    assert.ok(late.problems.some(p => /no time left/.test(p)));
  } finally {
    globalThis.fetch = real;
    clearEnv();
  }
});

test('a restore call stops starting chunks at its budget', async () => {
  const s = core.store();
  for (let i = 0; i < 250; i++) await s.setJSON(`ticket:R4DC${String(i).padStart(4, '0')}`, { id: i, at: Date.now() });
  const { name } = await backup.runBackup({ reason: 'test' });
  const snap = await backup.readBackup(name);
  const r = await backup.restore(snap, { prefix: 'ticket:R4DC', budgetMs: 0 });
  assert.equal(r.next, 'ticket:R4DC0099', 'one chunk of 100, then next');
});

test('reminder marker reads stop at their deadline and never make a key due', async () => {
  const { markerBudget } = await import('../netlify/functions/scheduled-reminders.mjs');
  const s = core.store();
  await s.set('r4d:plain', 'x');
  const open = markerBudget(s, Date.now() + 60_000);
  assert.equal(await open.s.get('reminded:none:1', { type: 'text' }), null);
  const shut = markerBudget(s, Date.now() - 1);
  assert.equal(await shut.s.get('reminded:none:1', { type: 'text' }), '1');
  assert.equal(await shut.s.get('r4d:plain', { type: 'text' }), 'x', 'other reads pass through');
  assert.equal(shut.seen.skipped, 1);
});

test('the uptime index budget shrinks with the time already used', async () => {
  const { indexBudget } = await import('../netlify/functions/scheduled-uptime.mjs');
  const t0 = 1_000_000;
  assert.equal(indexBudget(t0, t0), 12_000);
  assert.equal(indexBudget(t0, t0 + 10_000), 8000);
  assert.equal(indexBudget(t0, t0 + 25_000), 0);
});

test('a mail job whose retry cannot be written alerts the owner', async () => {
  const { retryMail } = await import('../netlify/functions/scheduled-mailq.mjs');
  process.env.DISCORD_WEBHOOK_ERRORS = 'https://discord.example/api/webhooks/1/x';
  const acct = await core.issueKey('r4d-mq@test.dev', 'month', null);
  await core.queueEmail(acct, { kind: 'key' }, 'resend 500');
  const s = core.store();
  const realSet = s.constructor.prototype.setJSON;
  const realFetch = globalThis.fetch;
  const hooks = [];
  globalThis.fetch = async (url, opts = {}) => { hooks.push(String(url)); return new Response('{}', { status: 200 }); };
  s.constructor.prototype.setJSON = function (k, v, o) {
    return String(k) === `mailq:${acct.key}` ? Promise.reject(new Error('store down')) : realSet.call(this, k, v, o);
  };
  let out;
  try { out = await retryMail(Date.now() + 3600e3); } finally {
    s.constructor.prototype.setJSON = realSet;
    globalThis.fetch = realFetch;
    clearEnv();
  }
  assert.equal(out.writeFailed, 1);
  assert.ok(hooks.some(u => u.startsWith('https://discord.example/api/webhooks/1/x')), 'the owner was told');
  assert.ok(await s.get(`mailq:${acct.key}`), 'the job stays');
});
