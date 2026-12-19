// every hard-coded price on the site and in the discord setup script must
// match core TIERS, so a price change in one place cannot drift.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { TIERS } from '../netlify/lib/core.mjs';

const read = p => readFileSync(fileURLToPath(new URL(`../${p}`, import.meta.url)), 'utf8');
const money = n => Number(n).toFixed(2);

test('slate.js tier table matches core TIERS', () => {
  const src = read('public/assets/slate.js');
  const rows = [...src.matchAll(/^\s*'?([a-z-]+)'?:\s*\{\s*label:\s*'[^']*',\s*price:\s*([\d.]+)/gm)];
  assert.ok(rows.length >= 4);
  for (const [, id, price] of rows) {
    assert.ok(TIERS[id], id);
    assert.equal(money(price), money(TIERS[id].price), id);
  }
});

test('index.html tier cards match core TIERS', () => {
  const src = read('public/index.html');
  const cards = [...src.matchAll(/tier-price">\$([\d.]+)<[\s\S]*?checkout\.html\?tier=([a-z-]+)/g)];
  assert.equal(cards.length, 4);
  for (const [, price, id] of cards) assert.equal(money(price), money(TIERS[id].price), id);
});

test('"from" and "keys start at" prices match the cheapest onyx tier', () => {
  const art = read('public/rust-hwid-ban.html').match(/Keys start at \$([\d.]+)/);
  assert.ok(art);
  assert.equal(money(art[1]), money(TIERS.day.price));
  const prod = read('public/products.html').match(/from <b>\$([\d.]+)<\/b>/);
  assert.ok(prod);
  assert.equal(money(prod[1]), money(TIERS.day.price));
});

test('reseller and admin tier lists match core TIERS', () => {
  const opts = [...read('public/reseller/index.html').matchAll(/<option value="([a-z-]+)">[^<]*\$([\d.]+)</g)];
  assert.ok(opts.length >= 4);
  for (const [, id, price] of opts) assert.equal(money(price), money(TIERS[id].price), id);
  const rows = [...read('public/admin/index.html').matchAll(/<td>(onyx|flint)<\/td><td>(\w+)<\/td><td>\$([\d.]+)<\/td>/g)];
  assert.ok(rows.length >= 4);
  for (const [, prod, t, price] of rows) {
    const id = (prod === 'flint' ? 'flint-' : '') + (t === 'lifetime' ? 'life' : t);
    assert.equal(money(price), money(TIERS[id].price), id);
  }
});

test('discord products embed reads its prices from core TIERS', () => {
  const src = read('scripts/discord-setup-products.mjs');
  assert.match(src, /import \{[^}]*\bTIERS\b[^}]*\} from '\.\.\/netlify\/lib\/(core|tiers)\.mjs'/);
  assert.match(src, /Object\.values\(TIERS\)/);
  assert.doesNotMatch(src, /'(1 day|7 days|30 days|permanent)\s+\$[\d.]+'/, 'no hard-coded price line');
  assert.doesNotMatch(src, /\$\d+\.\d\d\b/, 'no hard-coded price');
});
