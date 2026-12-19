// admin sign-in: the session comes before the index read, a code works once
// even when sent twice at the same moment, token-only sessions end when 2FA
// is turned on, and revoking an unknown session counts nothing.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startBlobs } from './_blobs.mjs';

let core;
const ADMIN = '../netlify/functions/admin.mjs';
const SECRET = 'JBSWY3DPEHPK3PXP';
let stopBlobs;

before(async () => {
  stopBlobs = await startBlobs();
  for (const k of ['RESEND_API_KEY', 'DISCORD_WEBHOOK_URL', 'DISCORD_WEBHOOK_ERRORS', 'ADMIN_TOTP_SECRET']) delete process.env[k];
  process.env.ADMIN_TOKEN = 'admin-secret-token';
  core = await import('../netlify/lib/core.mjs');
});
after(async () => { delete process.env.ADMIN_TOTP_SECRET; await stopBlobs(); });

let ipN = 0;
const call = async (mod, body, headers = {}) => {
  const handler = (await import(mod)).default;
  const res = await handler(new Request('https://useslate.net/.netlify/functions/x', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-nf-client-connection-ip': `10.43.${Math.floor(++ipN / 250)}.${ipN % 250}`, ...headers },
    body: JSON.stringify(body),
  }));
  let data = null;
  try { data = await res.json(); } catch {}
  return { status: res.status, data };
};
const admin = (body, headers = {}) => call(ADMIN, body, { 'x-admin-token': 'admin-secret-token', ...headers });

test('login answers with a session and the index state', async () => {
  const r = await admin({ action: 'login' });
  assert.equal(r.status, 200);
  assert.ok(r.data.session);
  assert.equal(typeof r.data.indexComplete, 'boolean');
  assert.ok(r.data.stats);
});

test('one code sent twice at once unlocks once', async () => {
  process.env.ADMIN_TOTP_SECRET = SECRET;
  try {
    await core.store().delete('admin-auth:totp');
    const code = core.totpCode(SECRET);
    const [a, b] = await Promise.all([
      admin({ action: 'login' }, { 'x-admin-totp': code }),
      admin({ action: 'login' }, { 'x-admin-totp': code }),
    ]);
    assert.deepEqual([a.status, b.status].sort(), [200, 403]);
  } finally {
    delete process.env.ADMIN_TOTP_SECRET;
  }
});

test('a session minted without 2FA stops working once 2FA is on', async () => {
  const plain = await admin({ action: 'login' });
  const s = { 'x-admin-session': plain.data.session };
  assert.equal((await call(ADMIN, { action: 'stats' }, s)).status, 200);
  process.env.ADMIN_TOTP_SECRET = SECRET;
  try {
    const refused = await call(ADMIN, { action: 'stats' }, s);
    assert.equal(refused.status, 403);
    assert.equal(refused.data.error, 'session_expired');
    await core.store().delete('admin-auth:totp');
    const withCode = await admin({ action: 'login' }, { 'x-admin-totp': core.totpCode(SECRET) });
    assert.equal(withCode.status, 200);
    assert.equal((await call(ADMIN, { action: 'stats' }, { 'x-admin-session': withCode.data.session })).status, 200);
  } finally {
    delete process.env.ADMIN_TOTP_SECRET;
  }
  // with 2FA off again the plain session is live for the rest of its time
  assert.equal((await call(ADMIN, { action: 'stats' }, s)).status, 200);
});

test('revoking an unknown session id answers 0, a known one 1', async () => {
  const login = await admin({ action: 'login' });
  const [, sid] = login.data.session.split('.');
  const unknown = await admin({ action: 'session-revoke', sid: '0123456789abcdef01234567' });
  assert.equal(unknown.status, 200);
  assert.equal(unknown.data.revoked, 0);
  const known = await admin({ action: 'session-revoke', sid });
  assert.equal(known.data.revoked, 1);
  assert.equal((await call(ADMIN, { action: 'stats' }, { 'x-admin-session': login.data.session })).status, 403);
});
