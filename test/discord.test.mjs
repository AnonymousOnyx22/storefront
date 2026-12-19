// tests for the discord integration, the status bot's helpers and the small
// public endpoints. run with: npm test. no network: fetch is replaced per test.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startBlobs } from './_blobs.mjs';
import { generateKeyPairSync, sign as edSign } from 'node:crypto';

const GUILD = '111';
const APP = '999';
const realFetch = globalThis.fetch;
let calls = [];
let route = () => new Response(null, { status: 204 });

// every outside call lands here; route() decides the answer
const mockFetch = async (url, opts = {}) => {
  const call = { url: String(url), method: (opts.method || 'GET').toUpperCase(), body: opts.body ? JSON.parse(opts.body) : null };
  calls.push(call);
  return route(call);
};
const jsonRes = (status, data) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const pubHex = publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('hex');

let core, discord, interactions, store;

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
  globalThis.fetch = mockFetch;
  core = await import('../netlify/lib/core.mjs');
  discord = await import('../netlify/lib/discord.mjs');
  interactions = await import('../netlify/functions/discord-interactions.mjs');
  store = core.store;
});
after(async () => { await stopBlobs(); });

beforeEach(() => {
  calls = [];
  route = () => new Response(null, { status: 204 });
  globalThis.fetch = mockFetch;
});

// a signed interaction, as discord sends it
function signed(body, { ts = Math.floor(Date.now() / 1000), badSig = false } = {}) {
  const raw = JSON.stringify(body);
  let sig = edSign(null, Buffer.from(String(ts) + raw), privateKey).toString('hex');
  if (badSig) sig = sig.replace(/^./, c => (c === '0' ? '1' : '0'));
  return new Request('https://useslate.net/.netlify/functions/discord-interactions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-signature-ed25519': sig, 'x-signature-timestamp': String(ts) },
    body: raw,
  });
}

// a netlify-like context whose background work the test can wait for
const ctx = () => {
  const jobs = [];
  return { waitUntil: p => jobs.push(p), done: () => Promise.all(jobs) };
};

const user = { id: 'u1', username: 'buyer' };
const base = { application_id: APP, token: 'itok', guild_id: GUILD };

/* ---------- discord.mjs ---------- */

test('api() tells success from failure', async () => {
  route = () => new Response(null, { status: 204 });
  assert.deepEqual(await discord.api('PUT', '/x'), { ok: true, status: 204, data: null });
  route = () => jsonRes(403, { code: 50013, message: 'Missing Permissions' });
  const denied = await discord.api('PUT', '/x');
  assert.equal(denied.ok, false);
  assert.equal(denied.status, 403);
  route = () => { throw new TypeError('fetch failed'); };
  assert.deepEqual(await discord.api('GET', '/x'), { ok: false, status: 0, data: null });
  route = () => jsonRes(200, { id: 'c1' });
  assert.deepEqual((await discord.api('GET', '/x')).data, { id: 'c1' });
  // a rate limit longer than 2 s is reported, not waited out
  calls = [];
  route = () => jsonRes(429, { retry_after: 4 });
  const limited = await discord.api('GET', '/x');
  assert.equal(limited.ok, false);
  assert.equal(limited.status, 429);
  assert.equal(calls.length, 1);
});

test('role and channel helpers answer true or false', async () => {
  route = () => jsonRes(403, { code: 50013 });
  assert.equal(await discord.assignRole('u', 'r'), false);
  route = () => new Response(null, { status: 204 });
  assert.equal(await discord.assignRole('u', 'r'), true);
  // a member who left the server, or a channel already deleted, counts as done
  route = () => jsonRes(404, { code: 10007 });
  assert.equal(await discord.removeRole('u', 'r'), true);
  route = () => jsonRes(404, { code: 10011 });
  assert.equal(await discord.removeRole('u', 'r'), false);
  route = () => jsonRes(404, { code: 10003 });
  assert.equal(await discord.deleteChannel('c'), true);
  route = () => jsonRes(500, {});
  assert.equal(await discord.deleteChannel('c'), false);
  route = () => jsonRes(500, {});
  assert.equal(await discord.sendMessage('c', { content: 'x' }), null);
});

test('member search only takes exact names, never a prefix match', async () => {
  const rows = [
    { user: { id: '1', username: 'nickolas' } },
    { user: { id: '2', username: 'Nick' } },
    { user: { id: '3', username: 'x' }, nick: 'nick' },
  ];
  assert.deepEqual(discord.exactMembers(rows, 'nick').map(m => m.user.id), ['2', '3']);
  route = () => jsonRes(200, rows);
  assert.deepEqual((await discord.searchMembers('nick', 1)).map(m => m.user.id), ['2']);
  assert.deepEqual(await discord.searchMembers(''), []);
});

/* ---------- interactions endpoint ---------- */

test('interactions: signature, replay window and guild are checked', async () => {
  const h = interactions.default;
  assert.equal((await h(signed({ type: 1 }), ctx())).status, 200);
  assert.deepEqual(await (await h(signed({ type: 1 }), ctx())).json(), { type: 1 });
  assert.equal((await h(signed({ type: 1 }, { badSig: true }), ctx())).status, 401);
  assert.equal((await h(signed({ type: 1 }, { ts: Math.floor(Date.now() / 1000) - 3600 }), ctx())).status, 401);
  const dm = await (await h(signed({ ...base, guild_id: undefined, user, type: 3, data: { custom_id: 'verify:start' } }), ctx())).json();
  assert.match(dm.data.content, /only works in the Slate server/);
  const other = await (await h(signed({ ...base, guild_id: '222', member: { user }, type: 3, data: { custom_id: 'verify:start' } }), ctx())).json();
  assert.match(other.data.content, /only works in the Slate server/);
  // a slash command gets an answer, not a failed interaction
  const cmd = await (await h(signed({ ...base, member: { user }, type: 2, data: { name: 'x' } }), ctx())).json();
  assert.equal(cmd.type, 4);
  assert.match(cmd.data.content, /Unknown command/);
  // a member of the server with no guild_id on the interaction is refused too
  const noGuild = await (await h(signed({ ...base, guild_id: undefined, member: { user }, type: 3, data: { custom_id: 'verify:start' } }), ctx())).json();
  assert.match(noGuild.data.content, /only works in the Slate server/);
  // with no server configured nothing runs
  delete process.env.DISCORD_GUILD_ID;
  try {
    const unset = await (await h(signed({ ...base, member: { user }, type: 3, data: { custom_id: 'verify:start' } }), ctx())).json();
    assert.match(unset.data.content, /not configured/);
  } finally {
    process.env.DISCORD_GUILD_ID = GUILD;
  }
});

async function verifyWith(roleStatus) {
  const acct = await core.issueKey(`v${roleStatus}@example.com`, 'month');
  calls = [];
  route = c => (c.url.includes('/roles/') ? new Response(roleStatus === 204 ? null : '{}', { status: roleStatus }) : new Response(null, { status: 204 }));
  const c = ctx();
  const res = await interactions.default(signed({
    ...base, type: 5, member: { user },
    data: { custom_id: 'verify:submit', components: [{ type: 1, components: [{ custom_id: 'key_input', value: acct.key }] }] },
  }), c);
  const first = await res.json();
  await c.done();
  const edit = calls.find(x => x.url.endsWith(`/webhooks/${APP}/itok`));
  return { first, edit, acct };
}

test('verify answers at once and only claims the role when discord gave it', async () => {
  const failed = await verifyWith(403);
  assert.equal(failed.first.type, 5);
  assert.equal(failed.first.data.flags, 64);
  assert.equal(failed.edit.method, 'POST');
  assert.match(failed.edit.body.content, /could not be added/);
  assert.equal(failed.edit.body.flags, 64);

  const ok = await verifyWith(204);
  assert.match(ok.edit.body.content, /You now have the Verified Buyer role/);
  assert.deepEqual(ok.edit.body.allowed_mentions, { parse: [] });
  assert.deepEqual(failed.edit.body.allowed_mentions, { parse: [] });
  const saved = await core.getOrderByKey(ok.acct.key);
  assert.equal(saved.discordId, 'u1');
});

test('re-verifying a renewed key clears the old role removal', async () => {
  const acct = await core.issueKey('renew@example.com', 'month');
  acct.discordId = 'u1';
  acct.discordRoleRemoved = Date.now() - 1000;
  await core.saveOrder(acct);
  const c = ctx();
  await interactions.default(signed({
    ...base, type: 5, member: { user },
    data: { custom_id: 'verify:submit', components: [{ type: 1, components: [{ custom_id: 'key_input', value: acct.key }] }] },
  }), c);
  await c.done();
  assert.equal((await core.getOrderByKey(acct.key)).discordRoleRemoved, undefined);
});

test('closing a ticket never wipes overwrites when the channel cannot be read', async () => {
  route = c => (c.method === 'GET' ? jsonRes(500, {}) : new Response(null, { status: 204 }));
  const c = ctx();
  const res = await interactions.default(signed({
    ...base, type: 3, channel_id: 'chan1', member: { user, roles: ['role-staff'], permissions: '0' },
    data: { custom_id: 'ticket:close' },
  }), c);
  assert.equal((await res.json()).type, 5);
  await c.done();
  assert.ok(!calls.some(x => x.method === 'PATCH' && x.url.endsWith('/channels/chan1')));
  assert.match(calls.find(x => x.url.endsWith(`/webhooks/${APP}/itok`)).body.content, /Could not read this channel/);
});

test('closing a ticket locks members out but keeps the bot in', async () => {
  const overwrites = [
    { id: GUILD, type: 0, allow: '0', deny: '1024' },
    { id: 'u1', type: 1, allow: '3072', deny: '0' },
    { id: APP, type: 1, allow: '3072', deny: '0' },
  ];
  route = c => {
    if (c.method === 'GET' && c.url.endsWith('/channels/chan2')) return jsonRes(200, { id: 'chan2', name: 't', parent_id: 'cat-open', permission_overwrites: overwrites });
    if (c.method === 'GET') return jsonRes(200, []);
    if (c.method === 'PATCH' && c.url.endsWith('/channels/chan2')) return jsonRes(200, {});
    return new Response(null, { status: 204 });
  };
  await store().setJSON('dticket:user:u1', { channelId: 'chan2' });
  const c = ctx();
  await interactions.default(signed({
    ...base, type: 3, channel_id: 'chan2', member: { user: { id: 'staff' }, roles: ['role-staff'], permissions: '0' },
    data: { custom_id: 'ticket:close' },
  }), c);
  await c.done();
  const patch = calls.find(x => x.method === 'PATCH' && x.url.endsWith('/channels/chan2'));
  assert.equal(patch.body.parent_id, 'cat-closed');
  assert.equal(patch.body.permission_overwrites.find(o => o.id === 'u1').deny, String(1n << 10n));
  assert.equal(patch.body.permission_overwrites.find(o => o.id === APP).allow, '3072');
  assert.equal(await store().get('dticket:user:u1', { type: 'json' }), null);
  assert.ok(await store().get('dticket:closed:chan2', { type: 'json' }));
  assert.deepEqual(interactions.lockOverwrites([{ id: 'a', type: 1 }], 'a'), [{ id: 'a', type: 1 }]);
});

// closes channel `id` as staff, with `msgs` as discord's answer for its messages
async function closeWith(id, msgs) {
  route = c => {
    if (c.method === 'GET' && c.url.endsWith(`/channels/${id}`)) return jsonRes(200, { id, name: `t-${id}`, parent_id: 'cat-open', permission_overwrites: [{ id: 'u1', type: 1, allow: '3072', deny: '0' }] });
    if (c.method === 'GET' && c.url.includes(`/channels/${id}/messages`)) return jsonRes(200, msgs);
    if (c.method === 'PATCH') return jsonRes(200, {});
    // anything that is not discord is the dead store of the next test
    if (!c.url.startsWith('https://discord.com') && !c.url.startsWith('https://discord.example')) return new Response('denied', { status: 401 });
    return new Response(null, { status: 204 });
  };
  const c = ctx();
  await interactions.default(signed({
    ...base, type: 3, channel_id: id, member: { user: { id: 'staff' }, roles: ['role-staff'], permissions: '0' },
    data: { custom_id: 'ticket:close' },
  }), c);
  await c.done();
  return calls.find(x => x.url.endsWith(`/webhooks/${APP}/itok`)).body;
}

test('a transcript cut at discord\'s 100 message limit is marked as cut', async () => {
  const msgs = Array.from({ length: 100 }, (_, i) => ({ id: String(i), timestamp: new Date().toISOString(), author: { id: 'u1', username: 'b' }, content: `m${i}` }));
  const out = await closeWith('chan-long', msgs);
  assert.match(out.embeds[0].description, /A transcript was saved/);
  const t = await store().get('transcript:chan-long', { type: 'json' });
  assert.equal(t.truncated, true);
  assert.equal(t.messages.length, 100);
  calls = [];
  await closeWith('chan-short', [{ id: '1', author: { id: 'u1', username: 'b' }, content: 'hi' }]);
  assert.equal((await store().get('transcript:chan-short', { type: 'json' })).truncated, false);
});

test('a transcript that could not be stored is not reported as saved', async () => {
  const ctxRaw = process.env.NETLIFY_BLOBS_CONTEXT;
  const dead = JSON.parse(Buffer.from(ctxRaw, 'base64').toString('utf8'));
  dead.edgeURL = 'https://blobs.invalid';
  dead.uncachedEdgeURL = 'https://blobs.invalid';
  process.env.DISCORD_WEBHOOK_ERRORS = 'https://discord.example/api/webhooks/1/x';
  process.env.NETLIFY_BLOBS_CONTEXT = Buffer.from(JSON.stringify(dead)).toString('base64');
  let out;
  try {
    out = await closeWith('chan-nostore', []);
  } finally {
    process.env.NETLIFY_BLOBS_CONTEXT = ctxRaw;
    delete process.env.DISCORD_WEBHOOK_ERRORS;
  }
  assert.match(out.embeds[0].description, /could not be saved/);
  assert.doesNotMatch(out.embeds[0].description, /A transcript was saved/);
  const alert = calls.find(x => x.url.startsWith('https://discord.example/'));
  assert.ok(alert, 'staff were alerted');
  assert.match(alert.body.embeds[0].title, /TRANSCRIPT NOT SAVED/);
});

test('non staff cannot close a ticket', async () => {
  const res = await interactions.default(signed({
    ...base, type: 3, channel_id: 'c', member: { user, roles: [], permissions: 'junk' },
    data: { custom_id: 'ticket:close' },
  }), ctx());
  assert.match((await res.json()).data.content, /Only staff/);
});

test('ticket cooldown is kept in blobs and released when the channel fails', async () => {
  const u = { id: 'u-cool', username: 'cool' };
  const open = async () => {
    const c = ctx();
    await interactions.default(signed({ ...base, type: 3, member: { user: u }, data: { custom_id: 'ticket:bug' } }), c);
    await c.done();
    return calls.filter(x => x.url.endsWith(`/webhooks/${APP}/itok`)).pop().body.content;
  };
  // channel creation fails: the user may try again straight away
  route = () => jsonRes(403, { code: 50013 });
  assert.match(await open(), /Could not open a ticket/);
  assert.equal(await store().get('dticket:cool:u-cool', { type: 'json' }), null);
  // success, then a second click within the minute is refused
  route = c => (c.method === 'POST' && c.url.endsWith('/channels') ? jsonRes(201, { id: 'newchan' }) : jsonRes(200, { id: 'm' }));
  assert.match(await open(), /Ticket created: <#newchan>/);
  const created = calls.find(x => x.url.endsWith(`/guilds/${GUILD}/channels`));
  assert.ok(created.body.permission_overwrites.some(o => o.id === APP));
  assert.match(await open(), /Wait a minute/);
});

test('an open ticket that staff deleted by hand no longer blocks a new one', async () => {
  const u = { id: 'u-gone', username: 'gone' };
  await store().setJSON('dticket:user:u-gone', { channelId: 'deleted' });
  route = c => {
    if (c.method === 'GET' && c.url.endsWith('/channels/deleted')) return jsonRes(404, { code: 10003 });
    if (c.method === 'POST' && c.url.endsWith('/channels')) return jsonRes(201, { id: 'fresh' });
    return jsonRes(200, { id: 'm' });
  };
  const c = ctx();
  await interactions.default(signed({ ...base, type: 3, member: { user: u }, data: { custom_id: 'ticket:other' } }), c);
  await c.done();
  assert.match(calls.find(x => x.url.endsWith(`/webhooks/${APP}/itok`)).body.content, /Ticket created: <#fresh>/);
});

test('purchase email falls back to a private link when the ticket post fails', async () => {
  route = c => (c.url.endsWith(`/webhooks/${APP}/itok`) ? new Response(null, { status: 204 }) : jsonRes(403, {}));
  const c = ctx();
  const res = await interactions.default(signed({
    ...base, type: 5, channel_id: 'chan', member: { user },
    data: { custom_id: 'purchase:email:month', components: [{ type: 1, components: [{ custom_id: 'email_input', value: 'A@Example.com' }] }] },
  }), c);
  assert.equal((await res.json()).type, 5);
  await c.done();
  const fallback = calls.find(x => x.url.endsWith(`/webhooks/${APP}/itok`)).body.content;
  assert.match(fallback, /checkout\.html\?tier=month&email=a%40example\.com/);
  assert.doesNotMatch(fallback, /automatically/);
  const bad = await interactions.default(signed({
    ...base, type: 5, member: { user },
    data: { custom_id: 'purchase:email:month', components: [{ type: 1, components: [{ custom_id: 'email_input', value: 'nope' }] }] },
  }), ctx());
  assert.match((await bad.json()).data.content, /Invalid email/);
});

test('tier menu describes bundles as bundles', () => {
  process.env.FLINT_ON_SALE = '1';
  const opts = interactions.tierOptions();
  delete process.env.FLINT_ON_SALE;
  assert.match(opts.find(o => o.value === 'bundle-month').description, /Onyx and Flint/);
  assert.match(opts.find(o => o.value === 'flint-day').description, /recoil/);
  assert.ok(!opts.some(o => o.value === 'quarter'));
});

/* ---------- scheduled-discord ---------- */

test('closed ticket records stay until discord really deleted the channel', async () => {
  const old = Date.now() - 8 * 864e5;
  await store().setJSON('dticket:closed:keep', { channelId: 'keep', closedAt: old });
  await store().setJSON('dticket:closed:gone', { channelId: 'gone', closedAt: old });
  route = c => (c.url.endsWith('/channels/keep') ? jsonRes(500, {}) : jsonRes(404, { code: 10003 }));
  const roleId = process.env.DISCORD_VERIFIED_ROLE_ID;
  delete process.env.DISCORD_VERIFIED_ROLE_ID;
  const out = await (await (await import('../netlify/functions/scheduled-discord.mjs')).default()).json();
  process.env.DISCORD_VERIFIED_ROLE_ID = roleId;
  assert.equal(out.tickets.stuck, 1);
  assert.ok(await store().get('dticket:closed:keep', { type: 'json' }));
  assert.equal(await store().get('dticket:closed:gone', { type: 'json' }), null);
});

/* ---------- small public endpoints ---------- */

const call = async (mod, { method = 'GET', query = '', headers = {}, body } = {}) => {
  const handler = (await import(mod)).default;
  const init = { method, headers: { 'content-type': 'application/json', ...headers } };
  if (body !== undefined) init.body = typeof body === 'string' ? body : JSON.stringify(body);
  const res = await handler(new Request('https://useslate.net/.netlify/functions/x' + query, init), ctx());
  let data = null;
  try { data = await res.json(); } catch {}
  return { status: res.status, data, res };
};

const blobKeys = async () => (await store().list()).blobs.map(b => b.key);

test('health: HEAD answers 200, public hits write nothing, heartbeat needs the secret', async () => {
  Object.assign(process.env, { RESEND_API_KEY: 're_test', PAYPAL_CLIENT_ID: 'a', PAYPAL_SECRET: 'b', PAYPAL_WEBHOOK_ID: 'c', HEALTH_SECRET: 'hs' });
  const beforeKeys = await blobKeys();
  const head = await call('../netlify/functions/health.mjs', { method: 'HEAD', headers: { 'x-nf-client-connection-ip': '9.9.9.9' } });
  assert.equal(head.status, 200);
  const get = await call('../netlify/functions/health.mjs', { headers: { 'user-agent': 'slate-bot/1.0' } });
  assert.equal(get.status, 200);
  assert.equal(get.data.status, 'ok');
  assert.deepEqual(await blobKeys(), beforeKeys);
  await call('../netlify/functions/health.mjs', { headers: { 'x-health-secret': 'wrong' } });
  assert.equal(await store().get('health:bot'), null);
  await call('../netlify/functions/health.mjs', { headers: { 'x-health-secret': 'hs' } });
  assert.ok(JSON.parse(await store().get('health:bot')).pinged);
  for (const k of ['RESEND_API_KEY', 'PAYPAL_CLIENT_ID', 'PAYPAL_SECRET', 'PAYPAL_WEBHOOK_ID', 'HEALTH_SECRET']) delete process.env[k];
});

test('widget reads the saved order count and never lists orders', async () => {
  const pub = await import('../netlify/lib/public.mjs');
  const s = store();
  await s.setJSON('order:count1@example.com', { key: 'x' });
  assert.ok(await pub.refreshOrderCount(s, Date.now(), true) >= 1);
  // even a stale saved figure is served as is: counting is the scheduled job's work
  await s.setJSON(pub.ORDER_COUNT_KEY, { n: 42, at: 0 });
  route = () => jsonRes(404, { code: 50004 });
  const r = await call('../netlify/functions/widget.mjs');
  assert.equal(r.status, 200);
  assert.equal(r.data.orders, 42);
  assert.equal(r.data.online, null);
});

test('version and update-check share one default and compare versions sanely', async () => {
  const v = await import('../netlify/lib/versions.mjs');
  for (const product of ['onyx', 'flint']) {
    const a = await call('../netlify/functions/version.mjs', { query: `?product=${product}` });
    const b = await call('../netlify/functions/update-check.mjs', { query: `?product=${product}&version=0.0.1` });
    assert.equal(a.data.version, b.data.latest);
    assert.equal(a.data.version, v.DEFAULT_VERSIONS[product].version);
  }
  assert.ok(v.compareVersions('1.10.0', '1.9.9') > 0);
  assert.equal(v.compareVersions('1.2.0-beta', '1.2.0'), 0);
  assert.equal(v.compareVersions('junk', '0.0.0'), 0);
  const dl = 'https://useslate.net/dl/onyx-1.3.0.zip';
  await store().setJSON('manifest:onyx', { version: '1.3.0', url: dl, hash: 'b'.repeat(64) });
  const up = await call('../netlify/functions/update-check.mjs', { query: '?product=onyx&version=1.2.0' });
  assert.equal(up.data.update, true);
  assert.equal(up.data.url, dl);
  assert.equal((await call('../netlify/functions/version.mjs', { query: '?product=onyx' })).data.download, dl);
  assert.equal((await call('../netlify/functions/version.mjs', { query: '?product=__proto__' })).status, 400);
  await store().delete('manifest:onyx');
});

test('telemetry stores no ip and caps the size', async () => {
  const ip = '203.0.113.77';
  const r = await call('../netlify/functions/telemetry.mjs', {
    method: 'POST', headers: { 'x-nf-client-connection-ip': ip },
    body: { product: 'onyx', version: '1.2.0', event: 'error', error: 'x'.repeat(5000), ip },
  });
  assert.equal(r.status, 200);
  const keys = await blobKeys();
  assert.ok(!keys.some(k => k.includes(ip)));
  const k = keys.find(x => x.startsWith('telemetry:2'));
  const entry = await store().get(k, { type: 'json' });
  assert.ok(!JSON.stringify(entry).includes(ip));
  assert.ok(entry.error.length <= 500);
  const big = await call('../netlify/functions/telemetry.mjs', { method: 'POST', body: { error: 'y'.repeat(9000) } });
  assert.equal(big.status, 413);
});

test('ticket and hit keep raw ips out of the store', async () => {
  const ip = '198.51.100.23';
  await call('../netlify/functions/hit.mjs', { method: 'POST', headers: { 'x-nf-client-connection-ip': ip }, body: { page: '/help' } });
  const t = await call('../netlify/functions/ticket.mjs', {
    method: 'POST', headers: { 'x-nf-client-connection-ip': ip },
    body: { email: 'help@example.com', subject: 'hello', body: 'something broke here' },
  });
  assert.equal(t.status, 200);
  assert.ok(!(await blobKeys()).some(k => k.includes(ip)));
});

test('a ticket says whether its key belongs to the sender', async () => {
  const acct = await core.issueKey('owner@example.com', 'week');
  const mine = await call('../netlify/functions/ticket.mjs', { method: 'POST', body: { email: 'owner@example.com', key: acct.key, subject: 'help', body: 'please help me now' } });
  const theirs = await call('../netlify/functions/ticket.mjs', { method: 'POST', body: { email: 'other@example.com', key: acct.key, subject: 'help', body: 'please help me now' } });
  assert.equal((await store().get(`ticket:${mine.data.id}`, { type: 'json' })).keyOwned, true);
  assert.equal((await store().get(`ticket:${theirs.data.id}`, { type: 'json' })).keyOwned, false);
});

test('memLimited and ipTag', async () => {
  const pub = await import('../netlify/lib/public.mjs');
  const t = Date.now();
  assert.equal(pub.memLimited('k', 2, 1000, t), false);
  assert.equal(pub.memLimited('k', 2, 1000, t), false);
  assert.equal(pub.memLimited('k', 2, 1000, t), true);
  assert.equal(pub.memLimited('k', 2, 1000, t + 2000), false);
  const tag = pub.ipTag({ headers: { 'x-nf-client-connection-ip': '1.2.3.4' } });
  assert.match(tag, /^[0-9a-f]{16}$/);
  assert.equal(pub.ipTag({ headers: {} }), 'unknown');
});

/* ---------- status bot helpers ---------- */

test('bot asks for the intents its handlers need', async () => {
  const b = await import('../bot/helpers.mjs');
  const withMembers = b.intentsFor(true);
  assert.ok(withMembers & (1 << 1));
  assert.ok(withMembers & (1 << 2));
  assert.ok(withMembers & (1 << 9));
  assert.ok(withMembers & (1 << 21));
  assert.equal(b.intentsFor(false) & (1 << 1), 0);
});

test('bot watcher config drops bad entries and duplicate tokens', async () => {
  const b = await import('../bot/helpers.mjs');
  const { watchers, errors } = b.parseWatchers({ WATCHERS: JSON.stringify([
    { name: 'onyx', url: 'https://useslate.net', token: 't1' },
    { name: 'dup', url: 'https://useslate.net/flint', token: 't1' },
    { name: 'notoken', url: 'https://useslate.net' },
    { name: 'badurl', url: 'nope', token: 't2' },
  ]) });
  assert.deepEqual(watchers.map(w => w.name), ['onyx']);
  assert.equal(errors.length, 3);
  assert.equal(b.parseWatchers({ WATCHERS: '{bad' }).watchers.length, 0);
  assert.equal(b.parseWatchers({}).watchers.length, 0);
  assert.equal(b.parseWatchers({ DISCORD_BOT_TOKEN: 'x' }).watchers.length, 1);
});

test('bot reconnect, gateway url, guild filter and markdown escaping', async () => {
  const b = await import('../bot/helpers.mjs');
  assert.equal(b.backoffMs(1, () => 0), 5000);
  assert.equal(b.backoffMs(3, () => 0), 20000);
  assert.equal(b.backoffMs(50, () => 0), 300000);
  assert.ok(b.backoffMs(1, () => 1) <= 6000);
  assert.equal(b.gatewayUrl('wss://x.discord.gg'), 'wss://x.discord.gg/?v=10&encoding=json');
  assert.equal(b.gatewayUrl(), 'wss://gateway.discord.gg/?v=10&encoding=json');
  assert.equal(b.forGuild({ guild_id: 'a' }, 'b'), false);
  assert.equal(b.forGuild({ guild_id: 'a' }, 'a'), true);
  assert.ok(!b.md('**x** [y](z)').includes('**x**'));
  assert.equal(b.validate('html', 200, '<html>'), true);
  assert.equal(b.validate('api', 400, '{"error":"x"}'), true);
  assert.equal(b.validate('api', 400, 'nope'), false);
  assert.equal(b.validate('health', 200, '{"status":"ok"}'), true);
  assert.equal(b.validate('health', 503, '{"status":"degraded"}'), false);
  assert.equal(b.validate('health', 200, '<html>'), false);
});

test('bot heartbeat goes only while connected, and only to the site over https', async () => {
  const b = await import('../bot/helpers.mjs');
  const env = { HEALTH_SECRET: 's' };
  const up = { gatewayUp: true, url: 'http://elsewhere.example/page' };
  assert.equal(b.heartbeatTo(up, env), 'https://useslate.net/.netlify/functions/health');
  assert.equal(b.heartbeatTo({ ...up, gatewayUp: false }, env), null);
  assert.equal(b.heartbeatTo({ ...up, fatal: 4004 }, env), null);
  assert.equal(b.heartbeatTo(up, { ...env, SLATE_SITE_URL: 'http://x.example' }), null);
  assert.equal(b.heartbeatTo(up, { ...env, SLATE_SITE_URL: 'https://shop.example/path' }), 'https://shop.example/.netlify/functions/health');
  assert.equal(b.heartbeatTo(up, {}), null);
});

test('restore fetch', () => { globalThis.fetch = realFetch; });
