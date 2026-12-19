// static checks on site copy, headers and the admin console. reads files only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const read = p => readFileSync(fileURLToPath(new URL(`../${p}`, import.meta.url)), 'utf8');
const pages = readdirSync(fileURLToPath(new URL('../public/', import.meta.url))).filter(f => f.endsWith('.html'));

test('no page promises instant delivery', () => {
  for (const f of pages) assert.doesNotMatch(read(`public/${f}`), /instant (delivery|email)/i, f);
  assert.doesNotMatch(read('public/assets/slate.js'), /instant email/);
  for (const f of ['og.svg', 'og-rust-ban.svg']) assert.doesNotMatch(read(`public/assets/${f}`), /instant delivery/, f);
});

test('the products description names no payment method', () => {
  assert.doesNotMatch(read('public/products.html'), /crypto and card accepted/);
});

test('origin guard errors read as a stale page', () => {
  const s = read('public/assets/slate.js');
  assert.match(s, /bad_origin: '/);
  assert.match(s, /json_required: '/);
});

test('privacy covers gift recipients and the embed text in ticket transcripts', () => {
  const s = read('public/privacy.html');
  assert.match(s, /recipient's email address/);
  assert.match(s, /title and text of any embeds/);
});

test('sign-in and my-key pages send their origin on same-site requests', () => {
  const toml = read('netlify.toml');
  for (const path of ['/login.html', '/login', '/my-key', '/keys']) {
    const block = toml.split('[[headers]]').find(b => b.includes(`for = "${path}"\n`));
    assert.ok(block, path);
    assert.match(block, /referrer-policy = "same-origin"/, path);
  }
});

test('the console offers unlink discord on every key and flags a partial index', () => {
  const s = read('public/admin/admin.js');
  assert.doesNotMatch(s, /r\.discordId \? '<button data-a="discord-unbind">/);
  assert.match(s, /'<button data-a="discord-unbind">unlink discord<\/button>'/);
  assert.match(s, /indexComplete === false/);
});
