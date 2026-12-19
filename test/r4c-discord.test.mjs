// discord key binds and the ticket gate use conditional writes: a released
// claim is a tombstone only the next claim replaces, a release never drops a
// newer claim, and a stale ticket cooldown is replaced once. run with: npm test
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startBlobs } from './_blobs.mjs';

let core, interactions, stopBlobs;
before(async () => {
  stopBlobs = await startBlobs();
  for (const k of ['RESEND_API_KEY', 'DISCORD_WEBHOOK_URL', 'DISCORD_WEBHOOK_SALES', 'DISCORD_WEBHOOK_ERRORS', 'DISCORD_WEBHOOK_TICKETS']) delete process.env[k];
  globalThis.fetch = async () => new Response(null, { status: 204 });
  core = await import('../netlify/lib/core.mjs');
  interactions = await import('../netlify/functions/discord-interactions.mjs');
});
after(async () => { await stopBlobs(); });

const bind = key => core.store().get(`dbind:${key}`, { type: 'json' });

test('a released bind is a tombstone, and the next claim takes it once', async () => {
  assert.equal(await interactions.claimBind('R4CKEY1', 'ua'), 'ua');
  await interactions.releaseBind('R4CKEY1', 'ua');
  const t = await bind('R4CKEY1');
  assert.equal(t.released, true);
  assert.equal(t.id, undefined, 'nobody owns it');
  assert.equal(await interactions.claimBind('R4CKEY1', 'ub'), 'ub');
  assert.equal(await interactions.claimBind('R4CKEY1', 'uc'), 'ub', 'the new owner keeps it');
  assert.equal((await bind('R4CKEY1')).id, 'ub');
});

test('a release by an old owner never drops a newer claim', async () => {
  assert.equal(await interactions.claimBind('R4CKEY2', 'ua'), 'ua');
  await interactions.releaseBind('R4CKEY2', 'ua');
  assert.equal(await interactions.claimBind('R4CKEY2', 'ub'), 'ub');
  await interactions.releaseBind('R4CKEY2', 'ua');
  assert.equal((await bind('R4CKEY2')).id, 'ub');
  await interactions.releaseBind('R4CKEY2', 'ua');
  assert.equal(await interactions.claimBind('R4CKEY2', 'uc'), 'ub');
});

test('ten accounts claim a released key at once: one owner', async () => {
  assert.equal(await interactions.claimBind('R4CKEY3', 'u0'), 'u0');
  await interactions.releaseBind('R4CKEY3', 'u0');
  const ids = await Promise.all(Array.from({ length: 10 }, (_, i) => interactions.claimBind('R4CKEY3', `v${i}`)));
  assert.equal(new Set(ids).size, 1);
  assert.ok(ids[0] && ids[0].startsWith('v'));
  assert.equal((await bind('R4CKEY3')).id, ids[0]);
});

test('a stale ticket cooldown is replaced once, and two clicks let one through', async () => {
  const u = { id: 'r4c-gate-1', username: 'g' };
  await core.store().setJSON(`dticket:cool:${u.id}`, { at: Date.now() - 120_000 });
  assert.equal(await interactions.ticketGate(u), null);
  assert.match(await interactions.ticketGate(u), /Wait a minute/);

  const u2 = { id: 'r4c-gate-2', username: 'h' };
  await core.store().setJSON(`dticket:cool:${u2.id}`, { at: Date.now() - 120_000 });
  const got = await Promise.all([interactions.ticketGate(u2), interactions.ticketGate(u2)]);
  assert.equal(got.filter(x => x === null).length, 1);
  assert.equal(got.filter(x => /Wait a minute/.test(String(x))).length, 1);
});

test('a fresh ticket gate writes its marker only if it is new', async () => {
  const u = { id: 'r4c-gate-3', username: 'i' };
  const got = await Promise.all([interactions.ticketGate(u), interactions.ticketGate(u), interactions.ticketGate(u)]);
  assert.equal(got.filter(x => x === null).length, 1);
  const rec = await core.store().get(`dticket:cool:${u.id}`, { type: 'json' });
  assert.ok(rec && Date.now() - rec.at < 5000);
});
