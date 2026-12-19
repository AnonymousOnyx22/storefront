// admin discord-unbind keeps the bind when the role could not be removed,
// and waits for a complete order index; the index refresh treats a store
// error on its own blob as an error.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startBlobs } from './_blobs.mjs';

let core;
const ADMIN = '../netlify/functions/admin.mjs';
const realFetch = globalThis.fetch;
let stopBlobs;
let roleStatus = 204;
let deletes = 0;
const discordFetch = async (url, opts = {}) => {
  if (String(url).startsWith('https://discord.com/') && opts.method === 'DELETE') {
    deletes++;
    return new Response(roleStatus === 204 ? null : JSON.stringify({ message: 'nope' }), { status: roleStatus });
  }
  return new Response('{}', { status: 200 });
};

before(async () => {
  stopBlobs = await startBlobs();
  for (const k of ['RESEND_API_KEY', 'DISCORD_WEBHOOK_URL', 'DISCORD_WEBHOOK_ERRORS', 'ADMIN_TOTP_SECRET']) delete process.env[k];
  Object.assign(process.env, {
    ADMIN_TOKEN: 'admin-secret-token',
    DISCORD_GUILD_ID: '111',
    DISCORD_BOT_TOKEN: 'test-bot-token',
    DISCORD_VERIFIED_ROLE_ID: 'role-v',
  });
  core = await import('../netlify/lib/core.mjs');
});
after(async () => {
  for (const k of ['DISCORD_GUILD_ID', 'DISCORD_BOT_TOKEN', 'DISCORD_VERIFIED_ROLE_ID']) delete process.env[k];
  globalThis.fetch = realFetch;
  await stopBlobs();
});
beforeEach(() => { globalThis.fetch = discordFetch; roleStatus = 204; deletes = 0; });

let ipN = 0;
const admin = async body => {
  const handler = (await import(ADMIN)).default;
  const res = await handler(new Request('https://useslate.net/.netlify/functions/x', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-nf-client-connection-ip': `10.44.${Math.floor(++ipN / 250)}.${ipN % 250}`, 'x-admin-token': 'admin-secret-token' },
    body: JSON.stringify(body),
  }));
  let data = null;
  try { data = await res.json(); } catch {}
  return { status: res.status, data };
};

async function boundKey(email, uid) {
  const acct = await core.issueKey(email, 'month');
  acct.discordId = uid;
  await core.saveOrder(acct);
  await core.store().setJSON(`dbind:${acct.key}`, { id: uid, at: Date.now() });
  return acct;
}

test('a failed role removal answers 502 and keeps the bind for a retry', async () => {
  const acct = await boundKey('r4b-unbind-fail@test.dev', 'u-fail');
  roleStatus = 500;
  const r = await admin({ action: 'discord-unbind', key: acct.key });
  assert.equal(r.status, 502);
  assert.equal(r.data.error, 'role_remove_failed');
  assert.equal(r.data.was, 'u-fail');
  assert.ok(deletes >= 1);
  assert.equal((await core.readKeyRecord(acct.key)).discordId, 'u-fail', 'the sweep can still find the account');
  assert.ok(await core.store().get(`dbind:${acct.key}`, { type: 'json' }), 'the claim stays');

  roleStatus = 204;
  const again = await admin({ action: 'discord-unbind', key: acct.key });
  assert.equal(again.status, 200);
  assert.equal(again.data.role, 'removed');
  assert.equal((await core.readKeyRecord(acct.key)).discordId, undefined);
  assert.equal(await core.store().get(`dbind:${acct.key}`, { type: 'json' }), null);
});

test('discord-unbind changes nothing while the order index is incomplete', async () => {
  const acct = await boundKey('r4b-unbind-idx@test.dev', 'u-idx');
  const s = core.store();
  // a record the index cannot read keeps it incomplete
  const bad = 'order-k:SLT-ZZZZ-ZZZZ-ZZZZ-ZZZZ';
  await s.set(bad, '{broken');
  try {
    const r = await admin({ action: 'discord-unbind', key: acct.key });
    assert.equal(r.status, 400);
    assert.equal(r.data.error, 'index_building');
    assert.equal(deletes, 0, 'no role call');
    assert.equal((await core.readKeyRecord(acct.key)).discordId, 'u-idx');
    assert.ok(await s.get(`dbind:${acct.key}`, { type: 'json' }));
  } finally {
    await s.delete(bad);
  }
  const ok = await admin({ action: 'discord-unbind', key: acct.key });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.was, 'u-idx');
});

/* a stand-in store for the index's own blob */
const fakeStore = getIndex => {
  const writes = [];
  return {
    writes,
    get: async key => (key === core.ORDER_INDEX ? getIndex() : null),
    list: async function* () { yield { blobs: [] }; },
    setJSON: async (key, v) => { writes.push([key, v]); },
  };
};

test('the index refresh throws on a store error reading the index, and writes nothing', async () => {
  const s = fakeStore(() => { throw Object.assign(new Error('store down'), { name: 'BlobsInternalError' }); });
  await assert.rejects(() => core.refreshOrderIndex({ s, budgetMs: 1000 }), /store down/);
  assert.equal(s.writes.length, 0);
});

test('an unparseable index is rebuilt', async () => {
  const s = fakeStore(() => { throw new SyntaxError('Unexpected token'); });
  const idx = await core.refreshOrderIndex({ s, budgetMs: 1000 });
  assert.equal(idx.complete, true);
  assert.equal(s.writes.length, 1);
  assert.equal(s.writes[0][0], core.ORDER_INDEX);
});
