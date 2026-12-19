// last audit round: every path that writes a key record takes the buyer's
// address lock, and a referral pays the key its code was made on.
// run with: npm test (no network: every outside call is faked).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startBlobs } from './_blobs.mjs';
import { generateKeyPairSync, sign as edSign } from 'node:crypto';

const DAY = 864e5;
const GUILD = '111';
const APP = '999';
let core, stopBlobs;
let calls = [];
const mockFetch = async (url, opts = {}) => {
  calls.push({ url: String(url), method: (opts.method || 'GET').toUpperCase() });
  return new Response(null, { status: 204 });
};
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const pubHex = publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('hex');

before(async () => {
  stopBlobs = await startBlobs();
  for (const k of ['RESEND_API_KEY', 'DISCORD_WEBHOOK_URL', 'DISCORD_WEBHOOK_SALES', 'DISCORD_WEBHOOK_ERRORS', 'DISCORD_WEBHOOK_TICKETS', 'ADMIN_TOTP_SECRET']) delete process.env[k];
  Object.assign(process.env, {
    ADMIN_TOKEN: 'admin-secret-token',
    DISCORD_APP_PUBLIC_KEY: pubHex,
    DISCORD_GUILD_ID: GUILD,
    DISCORD_BOT_TOKEN: 'test-bot-token',
    DISCORD_VERIFIED_ROLE_ID: 'role-v',
  });
  core = await import('../netlify/lib/core.mjs');
});
after(async () => { await stopBlobs(); });
beforeEach(() => { calls = []; globalThis.fetch = mockFetch; });

let ipN = 0;
const freshIp = () => `10.9.${Math.floor(++ipN / 250)}.${ipN % 250}`;
const call = async (mod, body, headers = {}) => {
  const handler = (await import(mod)).default;
  const res = await handler(new Request('https://useslate.net/.netlify/functions/x', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-nf-client-connection-ip': freshIp(), ...headers },
    body: JSON.stringify(body),
  }));
  let data = null;
  try { data = JSON.parse(await res.text()); } catch {}
  return { status: res.status, data };
};
const admin = body => call('../netlify/functions/admin.mjs', body, { 'x-admin-token': 'admin-secret-token' });

// run fn while another writer holds the address
async function whileLocked(email, fn) {
  assert.ok(await core.claimPayment('email', email));
  try { return await fn(); } finally { await core.releaseClaim('email', email); }
}

test('activate binds only under the address lock, on a fresh copy', async () => {
  const email = 'act-lock@test.dev';
  const acct = await core.issueKey(email, 'month', null);
  const body = { key: acct.key, hwid: 'hwid-0001-aaaa', machine: 'PC1', version: '1.0', product: 'auto' };
  const busy = await whileLocked(email, () => call('../netlify/functions/activate.mjs', body));
  assert.equal(busy.status, 503);
  assert.equal(busy.data.error, 'busy');
  assert.equal((await core.getOrderByKey(acct.key)).machine, null, 'nothing bound without the lock');
  const ok = await call('../netlify/functions/activate.mjs', body);
  assert.equal(ok.status, 200);
  assert.equal((await core.getOrderByKey(acct.key)).machine.hwid, 'hwid-0001-aaaa');
  // an already bound key needs no lock: launches keep working while a payment runs
  const again = await whileLocked(email, () => call('../netlify/functions/activate.mjs', body));
  assert.equal(again.status, 200);
});

test('activate has no product wildcard', async () => {
  const flint = await core.issueKey('act-prod@test.dev', 'flint-week', null);
  const base = { key: flint.key, hwid: 'hwid-0003-aaaa', machine: 'PC1', version: '1.0' };
  const auto = await call('../netlify/functions/activate.mjs', { ...base, product: 'auto' });
  assert.equal(auto.status, 403);
  assert.equal(auto.data.error, 'wrong_product');
  const none = await call('../netlify/functions/activate.mjs', base);
  assert.equal(none.status, 403, 'no product is the onyx app');
  const ok = await call('../netlify/functions/activate.mjs', { ...base, product: 'flint' });
  assert.equal(ok.status, 200);
  const onyx = await core.issueKey('act-prod2@test.dev', 'week', null);
  const bogus = await call('../netlify/functions/activate.mjs', { key: onyx.key, hwid: 'hwid-0004-aaaa', machine: 'PC1', version: '1.0', product: 'bogus' });
  assert.equal(bogus.status, 400);
  assert.equal(bogus.data.error, 'bad_product');
});

test('a hwid reset waits for the address lock and keeps a renewal', async () => {
  const email = 'reset-lock@test.dev';
  const acct = await core.issueKey(email, 'month', null);
  acct.machine = { name: 'PC1', hwid: 'hwid-0002-aaaa', at: Date.now() };
  await core.saveOrder(acct);
  const busy = await whileLocked(email, () => call('../netlify/functions/account.mjs', { email, key: acct.key, action: 'reset' }));
  assert.equal(busy.status, 503);
  assert.ok((await core.getOrderByKey(acct.key)).machine, 'still bound');
  // a renewal lands; the reset then writes on top of it, not over it
  const end = core.expiresAt(await core.issueKey(email, 'month', await core.getOrder(email)));
  const ok = await call('../netlify/functions/account.mjs', { email, key: acct.key, action: 'reset' });
  assert.equal(ok.status, 200);
  const rec = await core.getOrderByKey(acct.key);
  assert.equal(rec.machine, null);
  assert.equal(core.expiresAt(rec), end, 'the renewal was kept');
});

test('a referral code is made under the address lock and tied to its key', async () => {
  const email = 'code-lock@test.dev';
  const acct = await core.issueKey(email, 'month', null);
  const busy = await whileLocked(email, () => call('../netlify/functions/referral.mjs', { action: 'create', email, key: acct.key }));
  assert.equal(busy.status, 503);
  assert.equal((await core.getOrderByKey(acct.key)).referralCode, undefined);
  const ok = await call('../netlify/functions/referral.mjs', { action: 'create', email, key: acct.key });
  assert.equal(ok.status, 200);
  assert.equal(await core.store().get(`refkey:${ok.data.code}`), acct.key);
  assert.equal((await core.getOrderByKey(acct.key)).referralCode, ok.data.code);
});

test('a referral rewards the key the code was made on, not the key the email shows', async () => {
  const { redeemReferral } = await import('../netlify/functions/referral.mjs');
  const email = 'ref-owner@test.dev';
  const a = await core.issueKey(email, 'month', null);
  const made = await call('../netlify/functions/referral.mjs', { action: 'create', email, key: a.key });
  const code = made.data.code;
  // a second key for the same product: the email record moves to it
  const b = await core.issueKey(email, 'week', null);
  assert.equal((await core.getOrder(email)).key, b.key);
  const aEnd = core.expiresAt(a);
  const bEnd = core.expiresAt(b);

  const r = await redeemReferral(code, 'buyer-one@test.dev');
  assert.equal(r.reward, '+3 days');
  const a1 = await core.getOrderByKey(a.key);
  assert.equal(core.expiresAt(a1), aEnd + 3 * DAY);
  assert.equal(a1.referralUses, 1);
  assert.equal(core.expiresAt(await core.getOrderByKey(b.key)), bEnd, 'the other key is untouched');

  // a code from before refkey: is found by the code saved on the key
  await core.store().delete(`refkey:${code}`);
  await redeemReferral(code, 'buyer-two@test.dev');
  assert.equal(core.expiresAt(await core.getOrderByKey(a.key)), aEnd + 6 * DAY);
  assert.equal(core.expiresAt(await core.getOrderByKey(b.key)), bEnd);

  // the code's key revoked: the email record's key gets it instead
  const dead = await core.getOrderByKey(a.key);
  dead.revoked = true;
  await core.saveOrder(dead);
  await redeemReferral(code, 'buyer-three@test.dev');
  assert.equal(core.expiresAt(await core.getOrderByKey(a.key)), aEnd + 6 * DAY);
  assert.equal(core.expiresAt(await core.getOrderByKey(b.key)), bEnd + 3 * DAY);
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
async function verify(key, id) {
  const jobs = [];
  const c = { waitUntil: p => jobs.push(p) };
  const handler = (await import('../netlify/functions/discord-interactions.mjs')).default;
  await handler(signed({
    application_id: APP, token: 'itok', guild_id: GUILD, type: 5, member: { user: { id, username: id } },
    data: { custom_id: 'verify:submit', components: [{ type: 1, components: [{ custom_id: 'key_input', value: key }] }] },
  }), c);
  await Promise.all(jobs);
}

test('discord verify binds only under the address lock', async () => {
  const email = 'dverify-lock@test.dev';
  const acct = await core.issueKey(email, 'month', null);
  await whileLocked(email, () => verify(acct.key, 'u-lock'));
  assert.equal((await core.getOrderByKey(acct.key)).discordId, undefined, 'nothing written without the lock');
  assert.ok(!calls.some(c => c.url.includes('/roles/')), 'no role handed out');
  await verify(acct.key, 'u-lock');
  assert.equal((await core.getOrderByKey(acct.key)).discordId, 'u-lock');
});

test('the role sweep writes nothing while the address is locked', async () => {
  const email = 'sweep-lock@test.dev';
  const acct = await core.issueKey(email, 'week', null);
  acct.discordId = 'u-sweep';
  acct.started = Date.now() - 30 * DAY;
  await core.saveOrder(acct);
  const run = async () => (await (await (await import('../netlify/functions/scheduled-discord.mjs')).default()).json());
  await whileLocked(email, run);
  assert.equal((await core.getOrderByKey(acct.key)).discordRoleRemoved, undefined);
  await run();
  assert.ok((await core.getOrderByKey(acct.key)).discordRoleRemoved);
});

test('admin key actions answer busy while a payment holds the address', async () => {
  const email = 'admin-lock@test.dev';
  const acct = await core.issueKey(email, 'month', null);
  const end = core.expiresAt(acct);
  for (const body of [
    { action: 'extend', key: acct.key, days: 5 },
    { action: 'note', key: acct.key, note: 'x' },
    { action: 'revoke', key: acct.key },
    { action: 'retier', key: acct.key, tier: 'week' },
    { action: 'unbind', key: acct.key },
    { action: 'issue', email, tier: 'week' },
  ]) {
    const r = await whileLocked(email, () => admin(body));
    assert.equal(r.status, 503, body.action);
    assert.equal(r.data.error, 'busy');
  }
  const rec = await core.getOrderByKey(acct.key);
  assert.equal(core.expiresAt(rec), end);
  assert.ok(!rec.revoked && !rec.note && rec.tier === 'month');
  assert.equal((await core.keysFor(email)).length, 1, 'no comp key issued');

  // free again: the change is made on the live record, a renewal included
  await core.issueKey(email, 'month', await core.getOrder(email));
  const ok = await admin({ action: 'extend', key: acct.key, days: 5 });
  assert.equal(ok.status, 200);
  assert.equal(core.expiresAt(await core.getOrderByKey(acct.key)), end + 35 * DAY);
});

test('a ban wave skips a locked address and reports it', async () => {
  const email = 'banwave-lock@test.dev';
  const acct = await core.issueKey(email, 'month', null);
  const end = core.expiresAt(acct);
  const r = await whileLocked(email, () => admin({ action: 'banwave', product: 'onyx', extend: 2, force: true }));
  assert.equal(r.status, 200);
  assert.ok(r.data.skipped.length >= 1);
  assert.equal(core.expiresAt(await core.getOrderByKey(acct.key)), end, 'not written without the lock');
  const again = await admin({ action: 'banwave', product: 'onyx', extend: 2, force: true });
  assert.equal(again.data.skipped.length, 0);
  assert.equal(core.expiresAt(await core.getOrderByKey(acct.key)), end + 2 * DAY);
});
