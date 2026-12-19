// locks are real compare-and-set: the blobs client honours onlyIfNew and
// onlyIfMatch, one taker wins, a stale lock is taken over once, and a
// release never drops a lock someone else now holds.
// run with: npm test (no network: discord and email are not configured).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startBlobs } from './_blobs.mjs';

let core, reseller, interactions, stopBlobs;
before(async () => {
  stopBlobs = await startBlobs();
  for (const k of ['RESEND_API_KEY', 'DISCORD_WEBHOOK_URL', 'DISCORD_WEBHOOK_SALES', 'DISCORD_WEBHOOK_ERRORS', 'DISCORD_WEBHOOK_TICKETS']) delete process.env[k];
  globalThis.fetch = async () => new Response(null, { status: 204 });
  core = await import('../netlify/lib/core.mjs');
  reseller = await import('../netlify/functions/reseller.mjs');
  interactions = await import('../netlify/functions/discord-interactions.mjs');
});
after(async () => { await stopBlobs(); });

test('the blobs client does conditional writes (needs @netlify/blobs 11)', async () => {
  const s = core.store();
  const a = await s.set('cas:probe', 'a', { onlyIfNew: true });
  assert.equal(a.modified, true);
  assert.ok(a.etag);
  assert.equal((await s.set('cas:probe', 'b', { onlyIfNew: true })).modified, false);
  assert.equal((await s.setJSON('cas:probe', { b: 1 }, { onlyIfNew: true })).modified, false, 'setJSON keeps the condition too');
  assert.equal((await s.set('cas:probe', 'c', { onlyIfMatch: '"stale"' })).modified, false);
  assert.equal((await s.set('cas:probe', 'd', { onlyIfMatch: a.etag })).modified, true);
  assert.equal(await s.get('cas:probe'), 'd');
});

test('twenty deliveries at once: exactly one holds the claim', async () => {
  const got = await Promise.all(Array.from({ length: 20 }, () => core.claimPayment('race', 'r1')));
  assert.equal(got.filter(Boolean).length, 1);
  await core.releaseClaim('race', 'r1');
});

test('a stale claim is taken over by exactly one taker', async () => {
  await core.store().setJSON('claim:race:stale', { token: 'dead', at: Date.now() - 130_000 });
  const got = await Promise.all(Array.from({ length: 10 }, () => core.claimPayment('race', 'stale')));
  assert.equal(got.filter(Boolean).length, 1);
  await core.releaseClaim('race', 'stale');
});

test('release only drops our own token', async () => {
  assert.equal(await core.claimPayment('race', 'own'), true);
  // another instance took it over after our ttl
  await core.store().setJSON('claim:race:own', { token: 'other', at: Date.now() });
  await core.releaseClaim('race', 'own');
  assert.equal((await core.store().get('claim:race:own', { type: 'json' })).token, 'other');
  assert.equal(await core.claimPayment('race', 'own'), false, 'the new holder keeps it');
});

test('a released claim is free at once and kept as a dated tombstone', async () => {
  assert.equal(await core.claimPayment('race', 'rel'), true);
  await core.releaseClaim('race', 'rel');
  const t = await core.store().get('claim:race:rel', { type: 'json' });
  assert.equal(t.released, true);
  assert.ok(Date.now() - t.at < 5000, 'cleanup keeps it for a day');
  assert.equal(await core.claimPayment('race', 'rel'), true);
  await core.releaseClaim('race', 'rel');
});

const TOKEN = 'casTestReseller_0123456789ab';
// records live under the token's hash, with no token in them
const recKey = () => `reseller:h:${reseller.hashToken(TOKEN)}`;
const seed = balance => core.store().setJSON(recKey(), { id: reseller.hashToken(TOKEN).slice(0, 16), name: 'cas', balance, keys: [], credits: [], banned: false });

test('ten balance changes at once on one reseller: one lands, balance never double-spent', async () => {
  await seed(100);
  const out = await Promise.all(Array.from({ length: 10 }, (_, i) => reseller.creditReseller(TOKEN, -60, `t${i}`)));
  assert.equal(out.filter(x => x.reseller).length, 1);
  assert.equal((await reseller.getReseller(TOKEN)).balance, 40);
});

test('a balance write refuses if the record changed under it', async () => {
  await seed(50);
  await reseller.withReseller(TOKEN, async r => {
    await core.store().setJSON(recKey(), { ...reseller.adminView(r), balance: 1 }); // a restore or edit lands
    r.balance = 0;
    await assert.rejects(reseller.commitReseller(r), e => e.code === 'balance_write_failed');
    return {};
  });
  assert.equal((await reseller.getReseller(TOKEN)).balance, 1);
});

test('claimBind: ten accounts at once, one owner, stored and answered', async () => {
  const ids = await Promise.all(Array.from({ length: 10 }, (_, i) => interactions.claimBind('KEYCAS', `u${i}`)));
  assert.equal(new Set(ids).size, 1);
  assert.equal((await core.store().get('dbind:KEYCAS', { type: 'json' })).id, ids[0]);
});
