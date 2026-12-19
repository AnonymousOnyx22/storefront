// scripts/preflight.mjs: the rows, the exit codes and the live probes.
// every run is a child process with its own env (--env-only, so a developer's
// .env.local never leaks in); live runs preload a fake network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const PREFLIGHT = join(here, '../scripts/preflight.mjs');
const NET = join(here, 'fixtures/preflight-net.mjs');
const ADMIN = 'tok_' + 'a'.repeat(40);
const BASE = {
  PATH: process.env.PATH,
  NOWPAYMENTS_API_KEY: 'np', NOWPAYMENTS_IPN_SECRET: 'ipn',
  RESEND_API_KEY: 're_SECRETVALUE123', SLATE_FROM: 'support@useslate.net',
  SLATE_SITE_URL: 'https://useslate.net', ADMIN_TOKEN: ADMIN,
};
const run = (env, args = [], live = false) => {
  const out = spawnSync(process.execPath, [...(live ? ['--import', NET] : []), PREFLIGHT, '--env-only', ...args], { env, encoding: 'utf8' });
  let rep = null;
  try { rep = JSON.parse(out.stdout); } catch {}
  return { code: out.status, stdout: out.stdout, rep };
};
const row = (rep, name) => rep.rows.find(r => r.name === name);
const probe = (rep, name) => rep.live.find(r => r.name === name);

test('preflight: a complete env is clear to sell and prints no part of a secret', () => {
  const { code, rep, stdout } = run(BASE, ['--json']);
  assert.equal(code, 0);
  assert.equal(rep.ok, true);
  assert.deepEqual(rep.sources, [], '--env-only reads no env file');
  assert.ok(!stdout.includes('tok_') && !stdout.includes('re_S'), 'masked shows the length only');
  for (const name of ['ADMIN_TOTP_SECRET', 'HEALTH_SECRET', 'discord bot']) assert.equal(row(rep, name).state, 'off');
  assert.match(row(rep, 'SLATE_DOWNLOAD_URL').note, /--live/);
  const text = run(BASE);
  assert.equal(text.code, 0);
  assert.ok(text.stdout.includes('clear to sell'));
  assert.ok(!text.stdout.includes('tok_') && !text.stdout.includes('re_S'));
});

test('preflight: IP_HASH_SALT and BACKUP_ENC_KEY warn when unset, a bad key is a blocker', () => {
  const unset = run({ ...BASE, BACKUP_S3_ENDPOINT: 'https://r2.test' }, ['--json']);
  assert.equal(unset.code, 0, 'unset is a warning, not a blocker');
  assert.equal(row(unset.rep, 'IP_HASH_SALT').state, 'off');
  assert.match(row(unset.rep, 'IP_HASH_SALT').note, /public constant/);
  assert.equal(row(unset.rep, 'BACKUP_ENC_KEY').state, 'off');
  assert.match(row(unset.rep, 'BACKUP_ENC_KEY').note, /unencrypted/);
  const key = 'ab'.repeat(32);
  const set = run({ ...BASE, IP_HASH_SALT: 'salt-value-123', BACKUP_ENC_KEY: key }, ['--json']);
  assert.equal(set.code, 0);
  assert.equal(row(set.rep, 'IP_HASH_SALT').state, 'OK');
  assert.equal(row(set.rep, 'BACKUP_ENC_KEY').state, 'OK');
  assert.ok(!set.stdout.includes(key) && !set.stdout.includes('salt-value-123'), 'masked');
  const b64 = run({ ...BASE, BACKUP_ENC_KEY: Buffer.alloc(32, 7).toString('base64') }, ['--json']);
  assert.equal(row(b64.rep, 'BACKUP_ENC_KEY').state, 'OK');
  const bad = run({ ...BASE, BACKUP_ENC_KEY: 'short' }, ['--json']);
  assert.equal(row(bad.rep, 'BACKUP_ENC_KEY').state, 'WEAK');
  assert.equal(bad.code, 1);
});

test('preflight: a TOTP secret with too few base32 characters is a blocker', () => {
  const weak = run({ ...BASE, ADMIN_TOTP_SECRET: 'abc' }, ['--json']);
  assert.equal(row(weak.rep, 'ADMIN_TOTP_SECRET').state, 'WEAK');
  assert.equal(weak.code, 1);
  assert.equal(row(run({ ...BASE, ADMIN_TOTP_SECRET: 'JBSWY3DPEHPK3PXP' }, ['--json']).rep, 'ADMIN_TOTP_SECRET').state, 'OK');
});

test('preflight: an external download url is a redirect, a same-host one streams the blob', () => {
  const ext = run({ ...BASE, SLATE_DOWNLOAD_URL: 'https://cdn.other.net/{product}/{key}.zip' }, ['--json']);
  assert.match(row(ext.rep, 'SLATE_DOWNLOAD_URL').note, /redirects to cdn\.other\.net/);
  const same = run({ ...BASE, SLATE_DOWNLOAD_URL: 'https://useslate.net/dl/{key}' }, ['--json']);
  assert.match(row(same.rep, 'SLATE_DOWNLOAD_URL').note, /streams the artifact blob/);
});

test('preflight --live: a paypal webhook without CHECKOUT.ORDER.APPROVED fails, and a missing build is never clear to sell', () => {
  const env = { ...BASE, PAYPAL_CLIENT_ID: 'c', PAYPAL_SECRET: 's', PAYPAL_WEBHOOK_ID: 'w', FAKE_PAYPAL_EVENTS: 'PAYMENT.CAPTURE.REFUNDED' };
  const text = run(env, ['--live'], true);
  assert.equal(text.code, 2, 'env fine, live check failed');
  assert.ok(!text.stdout.includes('clear to sell'));
  assert.match(text.stdout, /live checks? failed/);
  const { rep } = run(env, ['--live', '--json'], true);
  assert.equal(rep.ok, true);
  assert.equal(rep.liveOk, false);
  assert.equal(probe(rep, 'paypal').ok, true);
  assert.equal(probe(rep, 'paypal webhook').ok, false);
  assert.match(probe(rep, 'paypal webhook').note, /CHECKOUT\.ORDER\.APPROVED/);
  assert.equal(probe(rep, 'download').ok, false, 'no blob credentials: unchecked is a failure, not "blob-based"');
  assert.match(probe(rep, 'download').note, /NETLIFY_SITE_ID/);
});

test('preflight --live: a webhook subscribed to every event passes', () => {
  const env = { ...BASE, PAYPAL_CLIENT_ID: 'c', PAYPAL_SECRET: 's', PAYPAL_WEBHOOK_ID: 'w', FAKE_PAYPAL_EVENTS: '*' };
  const { rep } = run(env, ['--live', '--json'], true);
  assert.equal(probe(rep, 'paypal webhook').ok, true);
  assert.match(probe(rep, 'paypal webhook').note, /useslate\.net/);
  assert.equal(probe(rep, 'resend').ok, true);
  const all = run({ ...env, FAKE_PAYPAL_EVENTS: 'CHECKOUT.ORDER.APPROVED,PAYMENT.CAPTURE.COMPLETED,PAYMENT.CAPTURE.REFUNDED,PAYMENT.CAPTURE.REVERSED,CUSTOMER.DISPUTE.CREATED' }, ['--live', '--json'], true);
  assert.equal(probe(all.rep, 'paypal webhook').ok, true);
});
