const API = '/.netlify/functions/reseller';
let TOKEN = '';
let DATA = null;

async function call(body) {
  try {
    const r = await fetch(API, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...body, token: TOKEN }),
      signal: AbortSignal.timeout(20000),
    });
    const j = await r.json().catch(() => ({}));
    if (r.status === 401) { logout('signed out, token no longer valid'); }
    return j;
  } catch (e) {
    return { ok: false, error: 'network', message: 'could not reach the server, try again' };
  }
}

// server error codes the dashboard can hit, in words. anything else shows the
// server's own message.
const ERR = {
  rate_limited: 'too many requests. wait a few minutes and try again.',
  bad_tier: 'that tier is not on sale right now. pick another one.',
  busy: 'another order is still running. try again in a moment.',
};
const errText = res => res.message || ERR[res.error] || res.error || 'error';

function note(msg) {
  const el = document.getElementById('r-note');
  if (el) el.textContent = msg || '';
}

function logout(msg) {
  TOKEN = '';
  DATA = null;
  sessionStorage.removeItem('reseller_token');
  document.getElementById('dash').style.display = 'none';
  document.getElementById('login').style.display = '';
  document.getElementById('token-input').value = '';
  document.getElementById('login-error').textContent = typeof msg === 'string' ? msg : '';
}

// one click at a time: disable the button while the request runs.
async function busy(id, fn) {
  const b = document.getElementById(id);
  if (b && b.disabled) return;
  if (b) b.disabled = true;
  try { return await fn(); } finally { if (b) b.disabled = false; }
}

async function login() {
  const t = document.getElementById('token-input').value.trim();
  if (!t) return;
  TOKEN = t;
  const res = await call({ action: 'info' });
  if (!res.ok) {
    TOKEN = '';
    document.getElementById('login-error').textContent = res.error === 'network' ? res.message
      : res.error === 'rate_limited' ? 'too many tries. wait 15 minutes and try again.' : 'invalid token';
    return;
  }
  DATA = res;
  sessionStorage.setItem('reseller_token', TOKEN);
  render();
}

function render() {
  document.getElementById('login').style.display = 'none';
  document.getElementById('dash').style.display = 'block';
  document.getElementById('r-name').textContent = DATA.name;
  document.getElementById('s-keys').textContent = DATA.stats.totalKeys;
  document.getElementById('s-spent').textContent = '$' + (DATA.stats.totalSpent || 0).toFixed(2);
  var balEl = document.getElementById('s-balance');
  if (balEl) balEl.textContent = '$' + (DATA.stats.balance || 0).toFixed(2);
  renderTiers(DATA.tiers);
  renderKeys(DATA.keys || []);
  renderHistory(DATA.purchases || []);
}

// the server says what is on sale; the html list is only the fallback
function renderTiers(tiers) {
  const sel = document.getElementById('buy-tier');
  if (!sel || !Array.isArray(tiers) || !tiers.length) return;
  const keep = sel.value;
  sel.innerHTML = tiers.map(t =>
    `<option value="${esc(t.id)}">${esc(t.product)} ${esc(t.label)} - $${esc(Number(t.price).toFixed(2))}</option>`).join('');
  if (tiers.some(t => t.id === keep)) sel.value = keep;
}

// a key still on its holder address has no buyer yet
const unassigned = e => /^reseller\+[a-z0-9]+-[0-9a-f]{10}@useslate\.net$/.test(String(e || ''));

async function assignKey(key) {
  const email = (prompt('buyer email for ' + key + ':') || '').trim();
  if (!email) return;
  const res = await call({ action: 'assign', key, email });
  if (!res.ok) { note(errText(res)); return; }
  note(key + ' given to ' + res.email + (res.emailed ? ', key emailed' : ', email queued'));
  const info = await call({ action: 'info' });
  if (info.ok) { DATA = info; render(); }
}

function renderHistory(purchases) {
  const el = document.getElementById('purchase-history');
  if (!purchases.length) {
    el.innerHTML = '<div class="r-empty">no purchases yet</div>';
    return;
  }
  const state = p => (p.status === 'paid' ? 'issuing' : p.status || '');
  const rows = purchases.slice().reverse().map(p =>
    `<tr><td>${new Date(p.date).toLocaleDateString()}</td><td>${esc(p.tier)}</td><td>${p.qty}</td><td>$${esc((p.total || 0).toFixed(2))}</td><td>${esc(p.discount || '0%')}</td><td>${esc(state(p))}${p.refunded ? ' ($' + esc(Number(p.refunded).toFixed(2)) + ' back)' : ''}</td></tr>`
  ).join('');
  el.innerHTML = `<table><thead><tr><th>date</th><th>tier</th><th>qty</th><th>total</th><th>discount</th><th>status</th></tr></thead><tbody>${rows}</tbody></table>`;
}

// quote every cell and neutralize spreadsheet formulas (=, +, -, @ at the start).
function csvCell(v) {
  let s = String(v == null ? '' : v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return '"' + s.replace(/"/g, '""') + '"';
}

function exportKeys() {
  if (!DATA || !DATA.keys || !DATA.keys.length) return;
  const csv = 'key,tier,email,date\n' + DATA.keys.map(k =>
    [k.key, k.tier, k.email || '', new Date(k.issued).toISOString().slice(0,10)].map(csvCell).join(',')
  ).join('\n');
  const blob = new Blob([csv], { type: 'text/csv' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `slate-reseller-keys-${new Date().toISOString().slice(0,10)}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function copyAllKeys() {
  if (!DATA || !DATA.keys || !DATA.keys.length) return;
  const text = DATA.keys.map(k => k.key).join('\n');
  navigator.clipboard.writeText(text).then(
    () => note(DATA.keys.length + ' keys copied to clipboard'),
    () => note('copy failed, use export CSV instead'));
}

function renderKeys(keys) {
  const el = document.getElementById('keys-table');
  if (!keys.length) {
    el.innerHTML = '<div class="r-empty">no keys yet</div>';
    return;
  }
  const who = k => (unassigned(k.email)
    ? `<button class="r-assign" data-key="${esc(k.key)}" style="background:none;border:1px solid #333;color:#888;padding:2px 8px;font:11px/1.5 'IBM Plex Mono',monospace;cursor:pointer">assign</button>`
    : esc(k.email));
  const rows = keys.slice().reverse().map(k =>
    `<tr><td class="k">${esc(k.key)}</td><td>${esc(k.tier)}</td><td>${who(k)}</td><td>${new Date(k.issued).toLocaleDateString()}</td></tr>`
  ).join('');
  el.innerHTML = `<table><thead><tr><th>key</th><th>tier</th><th>email</th><th>date</th></tr></thead><tbody>${rows}</tbody></table>`;
}

function esc(s) {
  const d = document.createElement('div');
  d.textContent = s || '';
  return d.innerHTML;
}

async function preview() {
  const tier = document.getElementById('buy-tier').value;
  const qty = parseInt(document.getElementById('buy-qty').value, 10) || 5;
  document.getElementById('buy-error').textContent = '';
  const res = await call({ action: 'buy', tier, qty });
  if (!res.ok) {
    document.getElementById('buy-error').textContent = errText(res);
    document.getElementById('buy-preview').innerHTML = '';
    return;
  }
  if (res.preview) {
    const previewEl = document.getElementById('buy-preview');
    previewEl.innerHTML = `
      <div class="r-preview">
        ${esc(res.qty)}x ${esc(res.tier)} at $${esc(res.unitPrice)} each (${esc(res.discount)} off)<br>
        <span class="total">total: $${esc(res.total)}</span><br>
        <span style="color:#888">paid from your prepaid balance ($${esc((res.balance || 0).toFixed(2))}). contact admin to top up.</span>
        <br><button class="r-confirm" id="confirm-btn">confirm order</button>
      </div>`;
    // one id per previewed order: pressing confirm again after an error or a
    // timeout finishes that same order and never pays twice
    const order = Array.from(crypto.getRandomValues(new Uint8Array(6)), b => b.toString(16).padStart(2, '0')).join('');
    // line i is the buyer of key i; a blank line keeps that key in stock
    const emails = document.getElementById('buy-emails').value.split(/\r?\n/).map(e => e.trim());
    while (emails.length && !emails[emails.length - 1]) emails.pop();
    document.getElementById('confirm-btn').addEventListener('click', () => busy('confirm-btn', () => confirmBuy(tier, qty, order, emails)));
  }
}

// an order cut off at the time limit finishes on the next info call
async function waitForOrder(order, tries = 8) {
  for (let i = 0; i < tries; i++) {
    await new Promise(r => setTimeout(r, 20000));
    const info = await call({ action: 'info' });
    if (!info.ok) continue;
    DATA = info; render();
    const p = (info.purchases || []).find(x => x.id === order);
    if (p && p.status !== 'paid') { note('order ' + order + ': ' + p.status); return; }
  }
  note('order ' + order + ' is still being issued. sign in again later to see it.');
}

async function confirmBuy(tier, qty, order, emails) {
  document.getElementById('buy-error').textContent = '';
  const res = await call({ action: 'buy', tier, qty, order, emails, confirm: true });
  if (!res.ok) {
    document.getElementById('buy-error').textContent = errText(res);
    return;
  }
  if (res.pending) {
    document.getElementById('buy-preview').innerHTML = `<div class="r-preview">${esc(res.message || 'still issuing')}</div>`;
    waitForOrder(order);
    return;
  }
  document.getElementById('buy-preview').innerHTML =
    `<div class="r-preview"><span class="total">${res.keys.length} keys issued</span><br>discount: ${esc(res.discount)} / total: $${esc(res.total)}` +
    (res.refunded ? `<br>${esc(res.message || '')}` : '') + `</div>`;
  const info = await call({ action: 'info' });
  if (info.ok) { DATA = info; render(); }
}

(function() {
  document.getElementById('login-btn').addEventListener('click', () => busy('login-btn', login));
  document.getElementById('preview-btn').addEventListener('click', () => busy('preview-btn', preview));
  document.getElementById('logout-btn').addEventListener('click', () => logout());
  document.getElementById('export-btn').addEventListener('click', exportKeys);
  document.getElementById('copy-btn').addEventListener('click', copyAllKeys);
  document.getElementById('keys-table').addEventListener('click', e => {
    const b = e.target.closest('.r-assign');
    if (b) assignKey(b.dataset.key);
  });
  document.getElementById('token-input').addEventListener('keydown', e => { if (e.key === 'Enter') login(); });

  const saved = sessionStorage.getItem('reseller_token');
  if (saved) {
    TOKEN = saved;
    call({ action: 'info' }).then(res => {
      if (res.ok) { DATA = res; render(); }
    });
  }
})();
