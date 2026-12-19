// static checks on the checkout page script (there is no dom harness):
// the discord purchase ticket's ?email= fills the email field, and only
// with something shaped like an address.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../public/assets/slate.js', import.meta.url), 'utf8');
const start = src.indexOf('/* ============ CHECKOUT ============ */');
const end = src.indexOf('/* ============', start + 10);
const checkout = src.slice(start, end);

test('checkout reads ?email= and fills the field only with a valid address', () => {
  assert.ok(start >= 0 && end > start, 'checkout block found');
  assert.ok(checkout.includes("params.get('email')"));
  const sets = checkout.split('\n').filter(l => /(emailIn|\$\('#buyEmail'\))\.value\s*=[^=]/.test(l));
  assert.ok(sets.length >= 1, 'the field is filled somewhere');
  for (const l of sets) assert.match(l, /isEmail\(/, `unchecked assignment: ${l.trim()}`);
});
