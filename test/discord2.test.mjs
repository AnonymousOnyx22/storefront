// second round of discord tests: key binding races, the daily role sweep,
// crash alert caps and the status bot's health answer. no network.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startBlobs } from './_blobs.mjs';
import { generateKeyPairSync, sign as edSign } from 'node:crypto';

const GUILD = '111';
const APP = '999';
let calls = [];
let route = () => new Response(null, { status: 204 });
const mockFetch = async (url, opts = {}) => {
  const call = { url: String(url), method: (opts.method || 'GET').toUpperCase(), body: opts.body ? JSON.parse(opts.body) : null };
  calls.push(call);
  return route(call);
};

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const pubHex = publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('hex');

let core, interactions, store;

let stopBlobs;
before(async () => {
  stopBlobs = await startBlobs();
  Object.assign(process.env, {
    DISCORD_APP_PUBLIC_KEY: pubHex,
    DISCORD_GUILD_ID: GUILD,
    DISCORD_BOT_TOKEN: 'test-bot-token',
    DISCORD_VERIFIED_ROLE_ID: 'role-v',
    DISCORD_OPEN_TICKETS_CATEGORY: 'cat-open',
    DISCORD_CLOSED_TICKETS_CATEGORY: 'cat-closed',
    DISCORD_STAFF_ROLE_ID: 'role-staff',
  });
  delete process.env.DISCORD_WEBHOOK_URL;
  delete process.env.DISCORD_WEBHOOK_ERRORS;
  delete process.env.ADMIN_TOTP_SECRET;
  process.env.ADMIN_TOKEN = 'admin-secret-token';
  globalThis.fetch = mockFetch;
  core = await import('../netlify/lib/core.mjs');
  interactions = await import('../netlify/functions/discord-interactions.mjs');
  store = core.store;
});
after(async () => { await stopBlobs(); });

beforeEach(() => {
  calls = [];
  route = () => new Response(null, { status: 204 });
  globalThis.fetch = mockFetch;
});

function signed(body) {
  const raw = JSON.stringify(body);
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = edSign(null, Buffer.from(ts + raw), privateKey).toString('hex');
  return new Request('https://useslate.net/.netlify/functions/discord-interactions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-signature-ed25519': sig, 'x-signature-timestamp': ts },
    body: raw,
  });
}
const ctx = () => {
  const jobs = [];
  return { waitUntil: p => jobs.push(p), done: () => Promise.all(jobs) };
};

const verifyAs = (u, key, token) => ({
  application_id: APP, token, guild_id: GUILD, type: 5, member: { user: u },
  data: { custom_id: 'verify:submit', components: [{ type: 1, components: [{ custom_id: 'key_input', value: key }] }] },
});

/* ---------- key binding ---------- */

test('claimBind picks one owner and keeps answering it', async () => {
  const [a, b] = await Promise.all([
    interactions.claimBind('KEYRACE', 'ua', 20),
    interactions.claimBind('KEYRACE', 'ub', 20),
  ]);
  assert.equal(a, b);
  assert.ok(a === 'ua' || a === 'ub');
  assert.equal(await interactions.claimBind('KEYRACE', 'uc', 0), a);
});

test('two accounts verifying one unbound key together: only one gets the role', async () => {
  const acct = await core.issueKey('race@example.com', 'month');
  const c1 = ctx(), c2 = ctx();
  await Promise.all([
    interactions.default(signed(verifyAs({ id: 'r1', username: 'a' }, acct.key, 't1')), c1),
    interactions.default(signed(verifyAs({ id: 'r2', username: 'b' }, acct.key, 't2')), c2),
  ]);
  await Promise.all([c1.done(), c2.done()]);
  const grants = calls.filter(x => x.method === 'PUT' && x.url.includes('/roles/role-v'));
  assert.equal(grants.length, 1);
  const winner = grants[0].url.includes('/members/r1/') ? 'r1' : 'r2';
  const loserTok = winner === 'r1' ? 't2' : 't1';
  const loser = calls.find(x => x.url.endsWith(`/webhooks/${APP}/${loserTok}`));
  assert.match(loser.body.content, /already bound to another Discord account/);
  assert.equal((await core.getOrderByKey(acct.key)).discordId, winner);
});

test('the bound owner can verify again', async () => {
  const acct = await core.issueKey('again@example.com', 'month');
  for (const tok of ['a1', 'a2']) {
    const c = ctx();
    await interactions.default(signed(verifyAs({ id: 'same', username: 's' }, acct.key, tok)), c);
    await c.done();
  }
  assert.equal(calls.filter(x => x.method === 'PUT' && x.url.includes('/members/same/roles/role-v')).length, 2);
});

// one verify, waited out; answers the follow-up's text
async function verifyOnce(u, key, token) {
  const c = ctx();
  await interactions.default(signed(verifyAs(u, key, token)), c);
  await c.done();
  return calls.filter(x => x.url.endsWith(`/webhooks/${APP}/${token}`)).pop().body.content;
}

let ipN = 0;
async function admin(body) {
  const { default: h } = await import('../netlify/functions/admin.mjs');
  const res = await h(new Request('https://useslate.net/.netlify/functions/admin', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-admin-token': 'admin-secret-token', 'x-nf-client-connection-ip': `10.9.0.${++ipN % 250}` },
    body: JSON.stringify(body),
  }));
  return { status: res.status, data: await res.json() };
}

test('admin discord-unbind frees a key for another account', async () => {
  const acct = await core.issueKey('unbind@example.com', 'month');
  assert.match(await verifyOnce({ id: 'ub1', username: 'a' }, acct.key, 'ub-t1'), /You now have the Verified Buyer role/);
  const got = await admin({ action: 'get', key: acct.key });
  assert.equal(got.data.row.discordId, 'ub1');

  calls = [];
  const out = await admin({ action: 'discord-unbind', key: acct.key });
  assert.equal(out.status, 200);
  assert.equal(out.data.was, 'ub1');
  assert.equal(out.data.role, 'removed');
  assert.equal(out.data.row.discordId, null);
  assert.ok(calls.some(x => x.method === 'DELETE' && x.url.includes('/members/ub1/roles/role-v')));
  assert.equal((await core.getOrderByKey(acct.key)).discordId, undefined);
  assert.equal(await store().get(`dbind:${acct.key}`, { type: 'json' }), null);

  assert.match(await verifyOnce({ id: 'ub2', username: 'b' }, acct.key, 'ub-t2'), /You now have the Verified Buyer role/);
  assert.equal((await core.getOrderByKey(acct.key)).discordId, 'ub2');
});

test('discord-unbind keeps the role when the account holds another live key', async () => {
  const a = await core.issueKey('keep-a@example.com', 'month');
  const b = await core.issueKey('keep-b@example.com', 'month');
  assert.match(await verifyOnce({ id: 'ub3', username: 'c' }, a.key, 'ub-t3'), /Verified Buyer/);
  assert.match(await verifyOnce({ id: 'ub3', username: 'c' }, b.key, 'ub-t4'), /Verified Buyer/);
  calls = [];
  const out = await admin({ action: 'discord-unbind', key: a.key });
  assert.equal(out.status, 200);
  assert.match(out.data.role, /^kept/);
  assert.ok(!calls.some(x => x.method === 'DELETE' && x.url.includes('/roles/')));
  assert.equal((await core.getOrderByKey(a.key)).discordId, undefined);
  assert.equal((await core.getOrderByKey(b.key)).discordId, 'ub3');
});

test('a verify that loses the address lock gives its claim back', async () => {
  const acct = await core.issueKey('lostlock@example.com', 'month');
  const held = await core.withEmailLock(acct.email, () => verifyOnce({ id: 'ub4', username: 'd' }, acct.key, 'ub-t5'));
  assert.match(held.value, /Could not verify right now/);
  { const t = await store().get(`dbind:${acct.key}`, { type: 'json' }); assert.ok(!t || !t.id); }
  assert.match(await verifyOnce({ id: 'ub5', username: 'e' }, acct.key, 'ub-t6'), /You now have the Verified Buyer role/);
  assert.equal((await core.getOrderByKey(acct.key)).discordId, 'ub5');
});

/* ---------- ticket gate ---------- */

test('the ticket gate lets one of two clicks through', async () => {
  const u = { id: 'gate-1', username: 'g' };
  assert.equal(await interactions.ticketGate(u, 0), null);
  assert.match(await interactions.ticketGate(u, 0), /Wait a minute/);

  const u2 = { id: 'gate-2', username: 'h' };
  route = c => (c.method === 'POST' && c.url.endsWith(`/guilds/${GUILD}/channels`) ? new Response(JSON.stringify({ id: 'gchan' }), { status: 201 }) : new Response(JSON.stringify({ id: 'm' }), { status: 200 }));
  const click = tok => ({ application_id: APP, token: tok, guild_id: GUILD, type: 3, member: { user: u2 }, data: { custom_id: 'ticket:hardware' } });
  const c1 = ctx(), c2 = ctx();
  await Promise.all([
    interactions.default(signed(click('g1')), c1),
    interactions.default(signed(click('g2')), c2),
  ]);
  await Promise.all([c1.done(), c2.done()]);
  assert.equal(calls.filter(x => x.method === 'POST' && x.url.endsWith(`/guilds/${GUILD}/channels`)).length, 1);
  const replies = ['g1', 'g2'].map(t => calls.find(x => x.url.endsWith(`/webhooks/${APP}/${t}`)).body.content);
  assert.equal(replies.filter(t => /Wait a minute/.test(t)).length, 1);
  assert.equal(replies.filter(t => /Ticket created/.test(t)).length, 1);
});

/* ---------- daily role sweep ---------- */

test('the sweep keeps the role of an account that still holds a live key', async () => {
  const DAY = 864e5;
  const expired = async (email, discordId) => {
    const a = await core.issueKey(email, 'month');
    a.started = Date.now() - 40 * DAY;
    a.discordId = discordId;
    return core.saveOrder(a);
  };
  const oldKey = await expired('multi-old@example.com', 'multi');
  const live = await core.issueKey('multi-new@example.com', 'month');
  live.discordId = 'multi';
  await core.saveOrder(live);
  const lone = await expired('lone@example.com', 'lone');

  const out = await (await (await import('../netlify/functions/scheduled-discord.mjs')).default()).json();
  const removals = calls.filter(x => x.method === 'DELETE' && x.url.includes('/roles/role-v'));
  assert.ok(removals.some(x => x.url.includes('/members/lone/')));
  assert.ok(!removals.some(x => x.url.includes('/members/multi/')));
  assert.ok(out.roles.kept >= 1);
  assert.ok((await core.getOrderByKey(lone.key)).discordRoleRemoved);
  assert.equal((await core.getOrderByKey(oldKey.key)).discordRoleRemoved, undefined);
});

/* ---------- telemetry ---------- */

test('crash alerts are capped per hour however the error text varies', async () => {
  process.env.DISCORD_WEBHOOK_ERRORS = 'https://discord.example/api/webhooks/1/x';
  const { default: h } = await import('../netlify/functions/telemetry.mjs');
  for (let i = 0; i < 25; i++) {
    const res = await h(new Request('https://useslate.net/.netlify/functions/telemetry', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-nf-client-connection-ip': `10.0.0.${i}` },
      body: JSON.stringify({ product: 'onyx', version: '1.0.0', event: 'crash', error: `boom ${i}` }),
    }), ctx());
    assert.equal(res.status, 200);
  }
  delete process.env.DISCORD_WEBHOOK_ERRORS;
  const alerts = calls.filter(x => x.url.startsWith('https://discord.example/'));
  assert.ok(alerts.length > 0 && alerts.length <= 12, `alerts sent: ${alerts.length}`);
});

/* ---------- status bot health ---------- */

test('a watcher stopped on a fatal code does not fail the bot health check', async () => {
  const { healthOf } = await import('../bot/helpers.mjs');
  const now = Date.now();
  const started = now - 60 * 60_000;
  const good = { gatewayUp: true, lastCheckAt: now - 60_000 };
  const dead = { fatal: 4004, gatewayUp: false };
  assert.deepEqual(healthOf([good, dead], started, now), { ok: true, stopped: 1 });
  assert.equal(healthOf([good, { gatewayUp: false, lastCheckAt: now }], started, now).ok, false);
  assert.equal(healthOf([good, { gatewayUp: true, lastCheckAt: now - 20 * 60_000 }], started, now).ok, false);
  assert.equal(healthOf([{ gatewayUp: false }], now - 1000, now).ok, true);
  // every watcher stopped: the bot does nothing, so it is not healthy
  assert.equal(healthOf([{ fatal: 4004 }], started, now).ok, false);
  assert.deepEqual(healthOf([{ fatal: 4004 }, { fatal: 4014 }], started, now), { ok: false, stopped: 2 });
});
