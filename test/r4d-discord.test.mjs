// daily discord job: the role sweep trusts only a complete order index, and
// ticket cleanup stops at its deadline. no network.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startBlobs } from './_blobs.mjs';

const DAY = 864e5;
let calls = [];
const mockFetch = async (url, opts = {}) => {
  calls.push({ url: String(url), method: (opts.method || 'GET').toUpperCase() });
  return new Response(null, { status: 204 });
};

let core, job, stopBlobs;
before(async () => {
  stopBlobs = await startBlobs();
  Object.assign(process.env, {
    DISCORD_GUILD_ID: '111',
    DISCORD_BOT_TOKEN: 'test-bot-token',
    DISCORD_VERIFIED_ROLE_ID: 'role-v',
  });
  delete process.env.DISCORD_WEBHOOK_URL;
  delete process.env.DISCORD_WEBHOOK_ERRORS;
  globalThis.fetch = mockFetch;
  core = await import('../netlify/lib/core.mjs');
  job = await import('../netlify/functions/scheduled-discord.mjs');
});
after(async () => { await stopBlobs(); });
beforeEach(() => { calls = []; globalThis.fetch = mockFetch; });

test('the role sweep removes nothing while the order index is incomplete', async () => {
  const a = await core.issueKey('r4d-sweep@example.com', 'week', null);
  a.started = Date.now() - 30 * DAY;
  a.discordId = 'u-r4d';
  await core.saveOrder(a);
  const cut = await job.sweepRoles(Date.now() + 10_000, { indexBudgetMs: 0 });
  assert.equal(cut.skipped, 'index incomplete');
  assert.equal(cut.removed, 0);
  assert.ok(!calls.some(c => c.method === 'DELETE' && c.url.includes('/roles/')));
  assert.equal((await core.getOrderByKey(a.key)).discordRoleRemoved, undefined);

  const full = await job.sweepRoles(Date.now() + 10_000);
  assert.equal(full.skipped, undefined);
  assert.equal(full.removed, 1);
  assert.ok((await core.getOrderByKey(a.key)).discordRoleRemoved);
});

test('ticket cleanup starts no work past its deadline and keeps the records', async () => {
  const old = Date.now() - 8 * DAY;
  await core.store().setJSON('dticket:closed:r4d', { channelId: 'r4d', closedAt: old });
  await core.store().setJSON('transcript:r4d-old', { closedAt: Date.now() - 200 * DAY });
  const out = await job.cleanTickets(Date.now() - 1);
  assert.equal(out.later, true);
  assert.equal(out.deleted, 0);
  assert.ok(await core.store().get('dticket:closed:r4d', { type: 'json' }));
  assert.ok(await core.store().get('transcript:r4d-old', { type: 'json' }));

  const done = await job.cleanTickets(Date.now() + 10_000);
  assert.equal(done.later, false);
  assert.equal(done.deleted, 1);
  assert.equal(done.transcripts, 1);
});

test('the daily run reports the role sweep and the ticket cleanup', async () => {
  const out = await (await job.default()).json();
  assert.ok(out.roles && !out.roles.error);
  assert.ok(out.tickets && !out.tickets.error);
});
