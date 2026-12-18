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
  renderKeys(DATA.keys || []);
  renderHistory(DATA.purchases || []);
}

function renderHistory(purchases) {
  const el = document.getElementById('purchase-history');
  if (!purchases.length) {
    el.innerHTML = '<div class="r-empty">no purchases yet</div>';
    return;
  }
  const rows = purchases.slice().reverse().map(p =>
    `<tr><td>${new Date(p.date).toLocaleDateString()}</td><td>${esc(p.tier)}</td><td>${p.qty}</td><td>$${esc((p.total || 0).toFixed(2))}</td><td>${esc(p.discount || '0%')}</td></tr>`
  ).join('');
  el.innerHTML = `<table><thead><tr><th>date</th><th>tier</th><th>qty</th><th>total</th><th>discount</th></tr></thead><tbody>${rows}</tbody></table>`;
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
  const rows = keys.slice().reverse().map(k =>
    `<tr><td class="k">${esc(k.key)}</td><td>${esc(k.tier)}</td><td>${esc(k.email)}</td><td>${new Date(k.issued).toLocaleDateString()}</td></tr>`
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
    document.getElementById('confirm-btn').addEventListener('click', () => busy('confirm-btn', () => confirmBuy(tier, qty)));
  }
}

async function confirmBuy(tier, qty) {
  document.getElementById('buy-error').textContent = '';
  const res = await call({ action: 'buy', tier, qty, confirm: true });
  if (!res.ok) {
    document.getElementById('buy-error').textContent = errText(res);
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
  document.getElementById('token-input').addEventListener('keydown', e => { if (e.key === 'Enter') login(); });

  const saved = sessionStorage.getItem('reseller_token');
  if (saved) {
    TOKEN = saved;
    call({ action: 'info' }).then(res => {
      if (res.ok) { DATA = res; render(); }
    });
  }
})();
