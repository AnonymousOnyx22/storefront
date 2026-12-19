// static checks on the public site: published copy matches what the code does,
// and dead or misleading pieces do not come back.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = new URL('../public/', import.meta.url);
const read = p => readFileSync(fileURLToPath(new URL(p, root)), 'utf8');
const pages = readdirSync(fileURLToPath(root)).filter(f => f.endsWith('.html') && !f.startsWith('google'));

test('privacy discloses discord ticket transcripts and their retention', () => {
  const s = read('privacy.html');
  assert.doesNotMatch(s, /We do not access your Discord messages/);
  assert.match(s, /transcript/);
  assert.match(s, /180 days/);
});

test('refund page matches the clawback code: a dispute flags, a reversal revokes', () => {
  const s = read('refund.html');
  assert.doesNotMatch(s, /revoked immediately/);
  assert.match(s, /flagged while the dispute is open/);
});

test('one delivery promise across the site', () => {
  for (const f of pages) {
    const s = read(f);
    assert.doesNotMatch(s, /(arrives|delivered|emailed)[^.<]{0,40}(under|within) a minute|after (five|10|ten) minutes|in 2 minutes/i, f);
  }
  assert.doesNotMatch(read('assets/slate.js'), /key sent to \$\{esc\(a\.email\)\}/);
});

test('no unattributed testimonials or unbacked proof figures on the home page', () => {
  const s = read('index.html');
  assert.doesNotMatch(s, /class="proof-q"/);
  assert.doesNotMatch(s, /24\/7|&lt;1 min/);
});

test('checkout shows payment methods only from the live provider list', () => {
  assert.doesNotMatch(read('checkout.html'), /class="pay-icon"/);
  assert.match(read('checkout.html'), /id="payMethods" hidden/);
});

test('every public page has exactly one h1', () => {
  for (const f of pages) assert.equal((read(f).match(/<h1\b/g) || []).length, 1, f);
});

test('article structured data carries author and dates', () => {
  for (const f of ['what-is-hwid.html', 'rust-hwid-ban.html']) {
    const ld = JSON.parse(read(f).match(/<script type="application\/ld\+json">(.*?)<\/script>/s)[1]);
    assert.equal(ld['@type'], 'Article', f);
    assert.ok(ld.author && ld.datePublished && ld.image, f);
  }
});

test('app.js ships no demo code for markup that no page has', () => {
  const s = read('assets/app.js');
  for (const id of ['cliHud', 'basaltHud', 'espCards', '.tierpick', '.cat-tab', '.help-pill']) assert.ok(!s.includes(id), id);
});

test('the orphaned welcome page is gone', () => {
  assert.equal(existsSync(fileURLToPath(new URL('welcome.html', root))), false);
});

test('the my key page never puts the licence key in a download url', () => {
  assert.doesNotMatch(read('assets/slate.js'), /download\?key=/);
});
