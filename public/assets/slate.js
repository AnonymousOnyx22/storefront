/* slate: checkout -> emailed key -> account.
   Talks to /.netlify/functions/*. Only on a local preview (localhost or
   file://) with no functions running does it fall back to a browser-only
   demo; on the real site a failed call is always shown as an error. */
(() => {
'use strict';
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
const fast = () => reduce || document.documentElement.classList.contains('still');
const SPIN = ['|', '/', '-', '\\'];
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const TIERS = {
  // Onyx (HWID Spoofer)
  day:     { label: '1 day',     price: 6.99,  days: 1,    resets: Infinity, product: 'onyx' },
  week:    { label: '7 days',    price: 14.99, days: 7,    resets: Infinity, product: 'onyx' },
  month:   { label: '30 days',   price: 29.99, days: 30,   resets: Infinity, product: 'onyx' },
  life:    { label: 'permanent', price: 69.99, days: null, resets: Infinity, product: 'onyx' },
  // Flint (Rust Recoil Scripts)
  'flint-day':      { label: '1 day',     price: 6.99,  days: 1,    resets: Infinity, product: 'flint' },
  'flint-week':     { label: '7 days',    price: 14.99, days: 7,    resets: Infinity, product: 'flint' },
  'flint-month':    { label: '30 days',   price: 29.99, days: 30,   resets: Infinity, product: 'flint' },
  'flint-life':     { label: 'permanent', price: 69.99, days: null, resets: Infinity, product: 'flint' },
  // Bundles (Onyx + Flint, 20% off)
  'bundle-day':     { label: '1 day',     price: 11.18, days: 1,    resets: Infinity, product: 'bundle' },
  'bundle-week':    { label: '7 days',    price: 23.98, days: 7,    resets: Infinity, product: 'bundle' },
  'bundle-month':   { label: '30 days',   price: 47.98, days: 30,   resets: Infinity, product: 'bundle' },
  'bundle-life':    { label: 'permanent', price: 111.98, days: null, resets: Infinity, product: 'bundle' },
  // retired: not sold, kept so older keys still show on the my key page
  quarter:          { label: '90 days',   price: 59.99, days: 90,   resets: Infinity, product: 'onyx', retired: true },
  once:             { label: 'one-time spoof', price: 12, days: null, resets: 0,  product: 'onyx', retired: true },
  'basalt-day':     { label: '1 day',     price: 9.99,  days: 1,    resets: Infinity, product: 'basalt', retired: true },
  'basalt-week':    { label: '7 days',    price: 24.99, days: 7,    resets: Infinity, product: 'basalt', retired: true },
  'basalt-month':   { label: '30 days',   price: 44.99, days: 30,   resets: Infinity, product: 'basalt', retired: true },
  'basalt-quarter': { label: '90 days',   price: 89.99, days: 90,   resets: Infinity, product: 'basalt', retired: true },
  'basalt-life':    { label: 'permanent', price: 149.99, days: null, resets: Infinity, product: 'basalt', retired: true },
};
const tierOf = id => TIERS[id] || { label: String(id || 'unknown'), price: 0, days: null, resets: Infinity, product: 'onyx', retired: true };
// tiers the server's upgrade.mjs can move up from, and where to
const UPGRADES = {
  day: ['week', 'month', 'life'], week: ['month', 'life'], month: ['life'],
  'flint-day': ['flint-week', 'flint-month', 'flint-life'], 'flint-week': ['flint-month', 'flint-life'], 'flint-month': ['flint-life'],
};
const RESET_COOLDOWN = 7 * 864e5; // account.mjs: one reset per 7 days
const DAY = 864e5;

/* ---------- storage (demo fallback only) ---------- */
const db = {
  get(k) { try { return JSON.parse(localStorage.getItem('slate:' + k)); } catch (e) { return null; } },
  set(k, v) { try { localStorage.setItem('slate:' + k, JSON.stringify(v)); } catch (e) {} },
  del(k) { try { localStorage.removeItem('slate:' + k); } catch (e) {} },
};
const accounts = () => db.get('accounts') || {};
const saveAccount = a => { const all = accounts(); all[a.email] = a; db.set('accounts', all); };
const findAccount = email => accounts()[email.toLowerCase()] || null;

/* ---------- api ---------- */
/* the browser-only demo runs only on a local preview. on the real site a
   failed call is shown as an error, never as a fake key. */
const LOCAL = location.protocol === 'file:' || /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
const offline = () => (LOCAL ? { offline: true } : { ok: false, error: 'unreachable' });

async function post(name, body) {
  let r;
  try {
    r = await fetch(`/.netlify/functions/${name}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout ? AbortSignal.timeout(20000) : undefined,
    });
  } catch (e) {
    return offline();
  }
  // 404/405/501 means the function is not deployed. Anything else is a real answer.
  if (r.status === 404 || r.status === 405 || r.status === 501) return offline();
  let data = null;
  try { data = await r.json(); } catch (e) { return offline(); }
  if (!data || typeof data !== 'object') return offline();
  if (!r.ok) return { ok: false, error: data.error || `http ${r.status}` };
  return data;
}

/* ---------- helpers ---------- */
const ABC = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function rand(n, set = ABC) {
  const b = new Uint8Array(n); crypto.getRandomValues(b);
  return [...b].map(x => set[x % set.length]).join('');
}
const newKey = () => ['SLT', rand(4), rand(4), rand(4), rand(4)].join('-');
const normKey = s => String(s).toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^SLT/, '').slice(0, 16).replace(/(.{4})(?=.)/g, '$1-').replace(/^/, 'SLT-');
const maskKey = k => k.replace(/^(SLT-\w{4})-\w{4}-\w{4}-(\w{4})$/, '$1-••••-••••-$2');
const isEmail = s => /^\S+@\S+\.\S+$/.test(s);
const fmtDate = t => { const d = new Date(t); return !t || isNaN(d) ? '-' : d.toISOString().slice(0, 10); };
// the server sends `expires` with the account; the tier table is only the fallback (demo)
const expiresAt = a => a.expires !== undefined ? a.expires : (tierOf(a.tier).days == null ? null : a.started + tierOf(a.tier).days * DAY);
const isExpired = a => { const e = expiresAt(a); return e != null && Date.now() > e; };
const resetsText = n => n === Infinity || n === null || n === undefined ? 'unlimited, one every 7 days' : String(n);
const humanError = e => ({
  invalid_email: 'that email looks incomplete. the key goes there, so check it.',
  invalid_key: 'keys look like SLT-XXXX-XXXX-XXXX-XXXX.',
  no_order: 'no key matches that email. check the order email or use resend key.',
  no_payment: 'checkout is down for a moment. nothing was charged. try again in a few minutes or open a ticket.',
  payment_failed: 'the payment provider did not answer. nothing was charged. try again in a minute.',
  provider_unavailable: 'that payment method just went offline. nothing was charged. reload the page and pick another.',
  unreachable: 'could not reach the server. nothing was charged. check your connection and try again.',
  subject_too_short: 'give the ticket a subject.',
  body_too_short: 'a few more words about what happened.',
  email_failed: 'the key was created but the email failed to send. use resend key, or contact support.',
  rate_limited: 'too many attempts. wait a minute and try again.',
  revoked: 'this key has been revoked. open a ticket if you think that is a mistake.',
  reset_cooldown: 'one reset every 7 days. the next one is not available yet.',
  no_resets: 'no resets left on this key.',
  not_bound: 'the key is not bound to a PC yet, so there is nothing to reset.',
  already_bound: 'the key is already bound to a PC.',
  bad_tier: 'that tier is not on sale. pick another one.',
  tier_retired: 'that tier is no longer sold.',
  key_expired: 'the key has expired. buy a new one instead of upgrading.',
  invalid_upgrade: 'that upgrade is not available for this key.',
  no_price_difference: 'that tier does not cost more, so there is nothing to upgrade.',
  invalid_sender_email: 'your email looks incomplete.',
  invalid_recipient_email: 'the recipient email looks incomplete.',
  cannot_gift_self: 'a gift has to go to someone else. buy a key normally for yourself.',
  store_failed: 'the ticket could not be saved. try again in a minute or ask on discord.',
  try_again: 'something went wrong. try again in a minute.',
  busy: 'your key is being updated right now. try again in a moment.',
  tos_required: 'tick the box to agree to the terms and refund policy.',
  bad_origin: 'this page is out of date. reload it and try again.',
  json_required: 'this page is out of date. reload it and try again.',
}[e] || `error: ${esc(e || 'something went wrong')}.`);

async function steps(box, list) {
  for (const s of list) {
    const line = document.createElement('div'); box.appendChild(line);
    for (let i = 0; i < (fast() ? 1 : 8); i++) { line.textContent = `${SPIN[i % 4]} ${s}`; await sleep(70); }
    line.textContent = `✓ ${s}`;
  }
}
function say(box, html) { box.insertAdjacentHTML('beforeend', `<div>${html}</div>`); }

/* ============ CHECKOUT ============ */
(function checkout() {
  const form = $('#buyForm'); if (!form) return;
  const status = $('#buyStatus'), submit = $('#buySubmit'), inbox = $('#inbox'), feats = $('#tierFeats');
  const tierToggle = $('#tierToggle');
  const params = new URLSearchParams(location.search);

  /* back from the payment provider. the webhook issues the key and emails it;
     this page only says so, and hides the form so nobody pays twice. */
  if (params.get('paid') === '1' || params.get('cancel') === '1') {
    const paid = params.get('paid') === '1';
    const box = document.createElement('div');
    box.className = 'term';
    box.setAttribute('role', 'status');
    box.innerHTML = paid
      ? `<div class="term-bar"><span>~/checkout</span><span>payment received</span></div>
<div class="term-body"><p><b>payment received. check your email.</b></p>
<p>the key goes to the email entered at checkout (the recipient, for a gift) as soon as the provider confirms the payment, usually within a few minutes. crypto can take longer. check spam too.</p>
<p class="d">no need to pay again. no email after 30 minutes? use <a href="/help.html#resend">resend key</a> or <a href="/help.html#contact">open a ticket</a>.</p>
<p><a class="btn ghost" href="/checkout.html">buy another key</a></p></div>`
      : `<div class="term-bar"><span>~/checkout</span><span>payment cancelled</span></div>
<div class="term-body"><p><b>payment cancelled.</b> nothing was charged. you can try again below.</p></div>`;
    form.before(box);
    if (paid) { form.hidden = true; return; }
  }

  let product = 'onyx';
  let tier = params.get('tier');
  if (tier && tier.startsWith('flint-')) product = 'flint';
  if (params.get('product') === 'flint') product = 'flint';
  if (product === 'flint') { location.href = '/flint.html'; return; }
  if (!TIERS[tier] || TIERS[tier].retired) tier = 'month';
  const isGift = params.get('gift') === '1';
  const refIn = $('#buyReferral');
  const refParam = (params.get('ref') || '').trim().toUpperCase();
  if (refIn && /^[A-Z0-9]{4,16}$/.test(refParam)) refIn.value = refParam;
  // the discord purchase ticket sends the email it collected, so the buyer
  // does not have to type it again (for a gift it fills "your email")
  const emailIn = $('#buyEmail');
  const emailParam = (params.get('email') || '').trim().toLowerCase();
  if (emailIn && !emailIn.value && emailParam.length <= 254 && isEmail(emailParam)) emailIn.value = emailParam;

  const SLATE_TIERS = ['day', 'week', 'month', 'life'];
  const FLINT_TIERS = ['flint-day', 'flint-week', 'flint-month', 'flint-life'];
  const BUNDLE_TIERS = ['bundle-day', 'bundle-week', 'bundle-month', 'bundle-life'];

  const HINT = {
    day:     'one day, unlimited spoofs. good for a single session or a test.',
    week:    'the 30 day key works out to $1.00 a day.',
    month:   `permanent is $${TIERS.life.price} once and never expires.`,
    life:    'nothing to renew, ever.',
    'flint-day':      'one day of Flint. good to try it out.',
    'flint-week':     'the 30 day key works out to $1.00 a day.',
    'flint-month':    `permanent is $${TIERS['flint-life'].price} once and never expires.`,
    'flint-life':     'nothing to renew, ever.',
    'bundle-day':     'both products, one day. 20% off combined price.',
    'bundle-week':    'both products, 7 days. 20% off combined price.',
    'bundle-month':   'both products, 30 days. 20% off combined price.',
    'bundle-life':    'both products, permanent. 20% off combined price.',
  };
  const hint = $('#tierHint');

  function rebuildTiers() {
    const list = product === 'bundle' ? BUNDLE_TIERS : product === 'flint' ? FLINT_TIERS : SLATE_TIERS;
    tierToggle.innerHTML = list.map(k => {
      const t = TIERS[k];
      const isLife = k.endsWith('-life') || k === 'life';
      const save = product === 'bundle' ? ' <span style="color:#888;font-size:11px">(20% off)</span>' : '';
      return `<button type="button" data-tier="${k}"${isLife ? ' class="tier-life"' : ''} aria-pressed="false">${t.label} &middot; $${t.price}${save}</button>`;
    }).join('');
    if (!list.includes(tier)) tier = list[2];
    $$('[data-tier]', tierToggle).forEach(b => b.addEventListener('click', () => { tier = b.dataset.tier; paint(); }));
  }

  const onyxHint = $('#onyxHint');
  function paint() {
    const t = TIERS[tier];
    if (hint) hint.textContent = HINT[tier] || '';
    $$('[data-tier]', form).forEach(b => b.setAttribute('aria-pressed', String(b.dataset.tier === tier)));
    $$('[data-product]', form).forEach(b => b.setAttribute('aria-pressed', String(b.dataset.product === product)));
    const feat = product === 'bundle'
      ? 'onyx + flint · 2 keys · all updates · key by email'
      : product === 'flint'
      ? '1 machine · all weapons · all updates · key by email'
      : '1 machine · unlimited spoofs · all updates · key by email';
    feats.textContent = feat;
    submit.textContent = `pay $${t.price} ->`;
    if (onyxHint) onyxHint.hidden = (product === 'onyx' || product === 'bundle');
  }

  const prodBtns = $$('[data-product]', form);
  if (prodBtns.length) {
    prodBtns.forEach(b => b.addEventListener('click', () => {
      product = b.dataset.product;
      rebuildTiers();
      paint();
    }));
  }
  rebuildTiers();
  paint();

  if (isGift) {
    const emailField = $('#buyEmail').closest('.co-field');
    if (emailField) {
      const gf = document.createElement('div');
      gf.className = 'co-field';
      gf.innerHTML = '<label for="giftRecipient">recipient email</label><span class="co-hint">the key goes to this person</span><input type="email" id="giftRecipient" placeholder="friend@example.com" required>';
      emailField.after(gf);
      const lbl = emailField.querySelector('label');
      if (lbl) lbl.textContent = 'your email';
      const hint = emailField.querySelector('.co-hint');
      if (hint) hint.textContent = 'you are buying this as a gift';
    }
  }

  /* payment methods: ask the backend which processors are live, and show
     only those. nothing live, or no answer: say so up front. a local preview
     keeps its demo path quietly. */
  const methods = $('#payMethods');
  let provider = null;
  const unavailable = () => { if (!LOCAL) say(status, humanError('no_payment')); };
  fetch('/.netlify/functions/checkout')
    .then(r => r.json())
    .then(j => {
      if (!j || !j.live || !j.live.length) { unavailable(); return; }
      if (methods && j.methods && j.methods.length) {
        const PAY_ICON = {
          paypal: ['PayPal', '<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none"><path d="M7.4 21.5l.6-3.8h-2L8.6 3h6c2.5 0 4.2 1.6 3.8 4-.5 3-3 4.5-5.8 4.5H11l-1 6.5H7.4z" fill="#009cde"/><path d="M9.2 14.5l.6-3.8h1.8c1.8 0 3.3-.8 3.6-3 .2-1.5-.8-2.5-2.5-2.5h-3L7.4 18h2.4l-.6 3.5" fill="#003087" opacity=".6"/></svg>'],
          visa: ['Visa', '<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none"><path d="M9.6 8l-2.4 8h2l2.4-8h-2zm4.4 0l-2.4 8h2l2.4-8h-2zm-8.5 0L3 12.5 4.8 8H3.1l-.6 2 .6 2H5l.5-4h-.5zm13 0l-1 3.5L16.5 8H15l2 8h2l2-8h-2z" fill="#1a1f71"/></svg>'],
          mastercard: ['Mastercard', '<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none"><circle cx="9" cy="12" r="6" fill="#eb001b" opacity=".9"/><circle cx="15" cy="12" r="6" fill="#f79e1b" opacity=".9"/><path d="M12 7.5a6 6 0 010 9 6 6 0 000-9z" fill="#ff5f00"/></svg>'],
          btc: ['BTC', '<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="10" fill="#f7931a"/><path d="M14.5 10.5c.3-1.8-1.1-2.5-3-3l.6-2.5-1.5-.4-.6 2.4-1.2-.3.6-2.4-1.5-.4-.6 2.5-3 .7.4 1.6s1.1.3 1.1.3c.6.1.7.6.7.9l-.8 3.3c0 .1.1.1.1.2h-.1l-1.2 4.6c-.1.2-.3.6-.8.4l-1.1-.3L2 19l2.8.7.6-2.5 1.5.4-.6 2.4 1.5.4.6-2.5c2.5.5 4.4.3 5.2-2 .6-1.8 0-2.9-1.4-3.6 1-.2 1.7-1 1.9-2.4z" fill="#fff"/></svg>'],
          eth: ['ETH', '<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none"><path d="M12 2l-6 10 6 3.5L18 12z" fill="#627eea"/><path d="M12 2L6 12l6-2.5V2z" fill="#627eea" opacity=".6"/><path d="M12 16.5L6 13l6 9v-5.5z" fill="#627eea"/><path d="M12 16.5l6-3.5-6 9v-5.5z" fill="#627eea" opacity=".6"/></svg>'],
          usdt: ['USDT', '<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="10" fill="#26a17b"/><path d="M13.5 11.8v-1.5H17V8H7v2.3h3.5v1.5c-3 .1-5.2.7-5.2 1.4s2.2 1.3 5.2 1.4v4.2h2V14.6c3-.1 5.2-.7 5.2-1.4s-2.2-1.3-5.2-1.4z" fill="#fff"/></svg>'],
          usdc: ['USDC', '<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="10" fill="#2775ca"/><path d="M15 14c0-1.5-1-2-3-2.3s-2.5-.7-2.5-1.5.8-1.3 2-1.3 2 .5 2.1 1.2h1.6c-.2-1.5-1.3-2.5-3.2-2.7V6h-1.5v1.4c-1.8.3-3 1.4-3 2.9 0 1.6 1 2.2 3 2.5s2.5.8 2.5 1.6-.9 1.4-2 1.4-2.3-.6-2.4-1.5H7c.1 1.7 1.4 2.7 3.5 3V19H12v-1.4c1.8-.3 3-1.4 3-3z" fill="#fff"/></svg>'],
          ltc: ['LTC', '<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="10" fill="#345d9d"/><path d="M10.5 6h2l-1.8 6.5h2.5l-.5 1.8H9.5l.5-1.8h1.3L13 6h-1L10.5 6zM9 14.5l1.5-5" stroke="#fff" stroke-width="1" fill="none" stroke-linecap="round"/></svg>'],
          xmr: ['XMR', '<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="10" fill="#ff6600"/><path d="M6 16V9l6 5 6-5v7" stroke="#fff" stroke-width="1.5" fill="none" stroke-linejoin="round"/><path d="M4 16h4v-1H4zm12 0h4v-1h-4z" fill="#fff"/></svg>'],
          trx: ['TRX', '<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="10" fill="#ef0027"/><path d="M8 7h8l-2 10-4-3z" fill="#fff" opacity=".9"/></svg>'],
        };
        const icons = j.methods.map(m => { const p = PAY_ICON[m]; return p ? `<span class="pay-icon" data-pay="${esc(m)}">${p[1]}${p[0]}</span>` : `<span class="pay-icon" data-pay="${esc(m)}">${esc(m)}</span>`; }).join('');
        methods.innerHTML = `<div class="co-pay-track">${icons}${icons}</div>`;
        methods.hidden = false;
      }
      provider = j.live[0];
      /* more than one processor live: let the buyer pick, otherwise every
         order goes to the first one and the other methods shown above are
         never offered. the server takes `provider` and checks it is live. */
      const PROVIDER_LABEL = { paypal: 'PayPal', payop: 'card', nowpayments: 'crypto', cryptomus: 'crypto' };
      const seen = new Set();
      const choices = j.live.filter(id => {
        const l = PROVIDER_LABEL[id] || id;
        if (seen.has(l)) return false;
        seen.add(l); return true;
      });
      if (methods && choices.length > 1) {
        const pick = document.createElement('div');
        pick.className = 'toggle';
        pick.setAttribute('role', 'group');
        pick.setAttribute('aria-label', 'Pay with');
        pick.style.marginTop = '8px';
        pick.innerHTML = choices.map(id => `<button type="button" data-pay-provider="${esc(id)}" aria-pressed="${id === provider}">pay with ${esc(PROVIDER_LABEL[id] || id)}</button>`).join('');
        $$('[data-pay-provider]', pick).forEach(b => b.addEventListener('click', () => {
          provider = b.dataset.payProvider;
          $$('[data-pay-provider]', pick).forEach(x => x.setAttribute('aria-pressed', String(x === b)));
        }));
        methods.after(pick);
      }
    })
    .catch(unavailable);

  function inboxFor(acct, email, local) {
    const exp = expiresAt(acct);
    const prod = (TIERS[acct.tier] && TIERS[acct.tier].product) || 'onyx';
    const prodName = prod === 'flint' ? 'Flint' : 'Onyx';
    inbox.innerHTML =
`<span class="d">from</span>     Onyx
<span class="d">to</span>       ${esc(email)}
<span class="d">subject</span>  your ${prodName} key

<span class="d">key</span>      ${esc(acct.key)}
<span class="d">tier</span>     ${esc(tierOf(acct.tier).label)}
<span class="d">expires</span>  ${exp ? fmtDate(exp) : 'never'}
<span class="d">resets</span>   ${resetsText(acct.resets)}

<span class="d">paste this into ${prodName} on the pc:</span>
  ${esc(acct.key)}

<span class="d">manage the key:</span>
  sign in at <a href="/login.html?email=${encodeURIComponent(email)}">slate / my key</a> with this email and key.${local ? '\n\n<span class="d">// demo inbox. on a live deploy this email is sent by the checkout function and the key is never rendered here.</span>' : ''}`;
    $('#inboxBar').textContent = 'inbox · 1 new';
  }

  form.addEventListener('submit', async e => {
    e.preventDefault();
    const email = $('#buyEmail').value.trim().toLowerCase();
    const discord = (($('#buyDiscord') || {}).value || '').trim();
    status.textContent = '';
    if (!isEmail(email)) { say(status, 'error: that email looks incomplete. the key goes there, so check it.'); return; }

    // live path
    const referral = (($('#buyReferral') || {}).value || '').trim().toUpperCase();
    if (referral && !/^[A-Z0-9]{4,16}$/.test(referral)) { say(status, 'error: a referral code is letters and digits only. check it or leave it empty.'); return; }
    const tosBox = $('#buyTos');
    if (tosBox && !tosBox.checked) { say(status, 'error: tick the box to agree to the terms and refund policy.'); return; }
    const tos = Boolean(tosBox && tosBox.checked);
    submit.disabled = true;
    let res;
    if (isGift) {
      const recipient = (($('#giftRecipient') || {}).value || '').trim().toLowerCase();
      if (!isEmail(recipient)) { say(status, 'error: recipient email looks incomplete.'); submit.disabled = false; return; }
      res = await post('gift', { tier, senderEmail: email, recipientEmail: recipient, provider, tos });
    } else {
      const payload = { tier, email, provider, tos };
      if (discord) payload.discord = discord;
      if (referral) payload.referral = referral;
      res = await post('checkout', payload);
    }
    if (!res.offline) {
      submit.disabled = false;
      if (!res.ok) { say(status, humanError(res.error)); return; }
      if (res.url) { say(status, 'redirecting to payment...'); location.href = res.url; return; }
      if (res.key) { inboxFor({ key: res.key, tier, started: Date.now(), resets: null }, email, false); }
      say(status, `key sent to ${esc(email)}. <span class="d">account ready, sign in with the email and key.</span>`);
      return;
    }

    // demo path: no functions deployed, keep everything in this browser
    const prev = findAccount(email);
    // [real] POST /checkout -> payment provider -> webhook issues the key
    await steps(status, ['creating order', 'confirming payment', prev ? 'reusing your key' : 'generating key', 'emailing key', prev ? 'updating account' : 'creating account']);
    const t = TIERS[tier];
    const acct = prev
      ? { ...prev, tier, started: Date.now(), resets: t.resets === Infinity ? null : Math.max(t.resets, prev.resets ?? 0) }
      : { email, key: newKey(), tier, started: Date.now(), resets: t.resets === Infinity ? null : t.resets, machine: null, created: Date.now() };
    saveAccount(acct);
    say(status, `key sent to ${esc(email)}. <span class="d">account ready, sign in with the email and key.</span>`);
    submit.disabled = false;
    inboxFor(acct, email, true);
  });
})();

/* ============ KEYS (sign in + account) ============ */
(function keys() {
  const form = $('#keyForm'); if (!form) return;
  const status = $('#keyStatus'), submit = $('#keySubmit'), emailIn = $('#keyEmail'), keyIn = $('#keyIn');
  const keyRow = $('#keyRow'), authbox = $('#authbox'), acctBox = $('#acct'), head = $('#keysHead'), sub = $('#keysSub');
  const L = window.B3D && window.B3D.lock;
  const refresh = () => { if (reduce && L) L.settle(); };
  const pre = new URLSearchParams(location.search).get('email'); if (pre) emailIn.value = pre;

  // padlock: the key slides in as the license key is typed
  function sync() {
    if (!L || L.st.open) return;
    const on = form.contains(document.activeElement) || keyIn.value.length > 0;
    L.st.focus = on; L.st.keyOn = on;
    L.st.key = Math.min(1, keyIn.value.replace(/-/g, '').length / 19);
    refresh();
  }
  form.addEventListener('focusin', sync);
  form.addEventListener('focusout', () => setTimeout(sync, 0));
  keyIn.addEventListener('input', sync);
  keyIn.addEventListener('blur', () => { if (keyIn.value.replace(/[^a-z0-9]/gi, '').length >= 19) keyIn.value = normKey(keyIn.value); });
  const shake = () => { if (L) { L.st.jig = 1; L.st.focus = true; refresh(); } };
  function openLock() {
    if (!L) return;
    L.st.turnGoal = Math.PI / 2; L.st.open = true;
    setTimeout(() => { L.st.focus = false; L.st.vy = 0.3; }, fast() ? 0 : 900);
    refresh();
  }
  function closeLock() { if (L) { Object.assign(L.st, { open: false, turnGoal: 0, jig: 0, key: 0, keyOn: false, focus: false }); refresh(); } }

  let mode = 'signin';
  $$('#authbox .tabs button').forEach(b => b.addEventListener('click', () => {
    mode = b.dataset.mode;
    $$('#authbox .tabs button').forEach(x => x.setAttribute('aria-selected', String(x === b)));
    keyRow.hidden = mode !== 'signin';
    submit.textContent = mode === 'signin' ? 'sign in' : 'resend key';
    status.textContent = '';
  }));

  form.addEventListener('submit', async e => {
    e.preventDefault();
    const email = emailIn.value.trim().toLowerCase();
    status.textContent = '';
    if (!isEmail(email)) { say(status, 'error: that email looks incomplete. use the one from checkout.'); shake(); return; }
    submit.disabled = true;

    if (mode === 'resend') {
      // [real] POST /resend; always the same answer so emails can't be probed
      const res = await post('resend', { email });
      if (res.offline) await steps(status, ['looking up orders', 'queueing email']);
      else if (!res.ok) { say(status, humanError(res.error)); submit.disabled = false; return; }
      say(status, 'if an order exists for that email, the key is on its way.');
      submit.disabled = false; return;
    }

    const key = normKey(keyIn.value); keyIn.value = key;
    if (!/^SLT(-\w{4}){4}$/.test(key)) { say(status, 'error: keys look like SLT-XXXX-XXXX-XXXX-XXXX.'); shake(); submit.disabled = false; return; }

    const res = await post('signin', { email, key });
    if (!res.offline) {
      if (!res.ok) { say(status, humanError(res.error)); shake(); submit.disabled = false; return; }
      await steps(status, ['resolving account', 'checking key', 'opening session']);
      session = { email, key, remote: true, account: res.account };
      openLock();
      await sleep(fast() ? 0 : 500);
      submit.disabled = false;
      showAccount();
      return;
    }

    // demo path
    await steps(status, ['resolving account', 'checking key']);
    const acct = findAccount(email);
    if (!acct || acct.key !== key) {
      say(status, 'error: no key matches that email. check the order email or use resend key.');
      shake(); submit.disabled = false; return;
    }
    await steps(status, ['opening session']);
    session = { email, key, remote: false };
    db.set('session', email);
    openLock();
    await sleep(fast() ? 0 : 700);
    submit.disabled = false;
    showAccount();
  });

  /* ---------- account view ---------- */
  let reveal = false;
  let session = null;

  function current() {
    if (!session) return null;
    if (session.remote) return session.account;
    const email = db.get('session'); return email && findAccount(email);
  }

  function render() {
    const a = current();
    if (!a) return signOut();
    const t = tierOf(a.tier), exp = expiresAt(a), dead = isExpired(a);
    const left = exp ? Math.max(0, Math.ceil((exp - Date.now()) / DAY)) : null;
    const nextReset = a.lastReset ? a.lastReset + RESET_COOLDOWN : 0;
    const coolDays = nextReset > Date.now() ? Math.ceil((nextReset - Date.now()) / DAY) : 0;
    const canReset = a.machine && !dead && !coolDays && (a.resets === null || a.resets === undefined || a.resets > 0);
    const rebuy = t.retired || !TIERS[a.tier] ? 'month' : a.tier;
    $('#acctBar').textContent = a.email;
    $('#acctBody').innerHTML = `
<dl class="kv">
  <dt>key</dt><dd><code id="acctKey">${esc(reveal ? a.key : maskKey(String(a.key)))}</code> <button class="copy" data-act="reveal">${reveal ? 'hide' : 'show'}</button><button class="copy" data-act="copy">copy</button></dd>
  <dt>tier</dt><dd>${esc(t.label)}</dd>
  <dt>status</dt><dd>${dead ? 'expired <span class="d">// the app stops working, your pc keeps its identity</span>' : 'active'}</dd>
  <dt>expires</dt><dd>${exp ? `${fmtDate(exp)} <span class="d">// ${left}d left</span>` : 'never'}</dd>
  <dt>machine</dt><dd>${a.machine ? `${esc(a.machine.name)} <span class="d">// id ${esc(a.machine.hwid)} · bound ${fmtDate(a.machine.at)}</span>` : '<span class="d">not bound yet. open Onyx on the PC and paste your key.</span>'}</dd>
  <dt>resets</dt><dd>${resetsText(a.resets)}${coolDays ? ` <span class="d">// next reset in ${coolDays}d</span>` : ''}</dd>
  <dt>since</dt><dd>${a.created ? fmtDate(a.created) : '-'}</dd>
</dl>
<div class="acct-actions">
  ${dead ? `<a class="btn" href="/checkout.html?tier=${encodeURIComponent(rebuy)}">re-buy ${esc(tierOf(rebuy).label)} -&gt;</a>` : `<button class="btn" data-act="download">download loader</button>`}
  ${a.machine ? `<button class="btn${dead ? ' ghost' : ''}" data-act="reset" ${canReset ? '' : 'disabled'}>move to another pc</button>` : ''}
  ${!dead && UPGRADES[a.tier] ? `<button class="btn ghost" data-act="upgrade">upgrade tier</button>` : ''}
  <button class="btn ghost" data-act="gift">gift a key</button>
  <button class="btn ghost" data-act="referral">my referral code</button>
  <button class="btn ghost" data-act="resend">resend key</button>
  <button class="btn ghost" data-act="out">sign out</button>
</div>
<div class="status" id="acctStatus" role="status" aria-live="polite"></div>`;
  }
  function showAccount() {
    authbox.hidden = true; acctBox.hidden = false;
    head.innerHTML = '<span class="p">$</span> my key';
    sub.textContent = 'Your key, the machine it is bound to, and the resets you have left.';
    render();
  }
  function signOut() {
    session = null; reveal = false;
    db.del('session');
    acctBox.hidden = true; authbox.hidden = false;
    head.innerHTML = '<span class="p">$</span> my key';
    sub.textContent = 'Sign in with the email you bought with and the key from your order. No password: those two things are your account.';
    keyIn.value = ''; status.textContent = ''; closeLock();
  }
  acctBox.addEventListener('click', async e => {
    const b = e.target.closest('[data-act]'); if (!b || b.disabled) return;
    const a = current(); if (!a) return signOut();
    const out = $('#acctStatus');
    switch (b.dataset.act) {
      case 'reveal': reveal = !reveal; render(); break;
      case 'copy':
        navigator.clipboard && navigator.clipboard.writeText(a.key).catch(() => {});
        b.textContent = 'copied'; setTimeout(() => { b.textContent = 'copy'; }, 1400); break;
      case 'reset': {
        if (!confirm('move this key to another PC? it unbinds from this one and activates on the next PC you open Onyx on.')) return;
        b.disabled = true; out.textContent = '';
        await steps(out, ['unbinding this pc', 'freeing the key']);
        if (session.remote) {
          const r = await post('account', { email: a.email, key: a.key, action: 'reset' });
          if (r.offline || !r.ok) {
            say(out, r.error === 'reset_cooldown' && r.days ? `one reset every 7 days. the next one is available in ${Number(r.days)} day${Number(r.days) === 1 ? '' : 's'}.` : humanError(r.error));
            b.disabled = false; return;
          }
          session.account = r.account;
        } else {
          a.machine = null; a.lastReset = Date.now(); if (a.resets !== null && a.resets !== undefined) a.resets--;
          saveAccount(a);
        }
        render(); say($('#acctStatus'), 'key freed. open Onyx on the new PC and paste your key.'); break;
      }
      case 'download': {
        // a 10 minute link from the server, so the key never goes in a url
        b.disabled = true; out.textContent = '';
        const r = session.remote ? await post('account', { email: a.email, key: a.key, action: 'download' }) : { offline: true };
        b.disabled = false;
        if (r.offline) { say(out, 'downloads are not available offline.'); break; }
        if (!r.ok || !r.url) { say(out, humanError(r.error)); break; }
        location.href = r.url;
        break;
      }
      case 'upgrade': {
        // only the moves upgrade.mjs accepts; the price is the difference
        const next = UPGRADES[a.tier];
        if (!next) { say(out, 'this key cannot be upgraded.'); break; }
        const cur = tierOf(a.tier);
        const opts = next.filter(k => TIERS[k]).map(k => ({ tier: k, label: TIERS[k].label, diff: (TIERS[k].price - cur.price).toFixed(2) }));
        const pick = prompt('upgrade to which tier? type the number:\n' + opts.map((o, i) => `${i + 1}. ${o.label} (+$${o.diff})`).join('\n'));
        const idx = parseInt(pick, 10) - 1;
        if (isNaN(idx) || !opts[idx]) break;
        if (!confirm(`pay $${opts[idx].diff} to move this key to ${opts[idx].label}? by continuing you agree to the terms (useslate.net/terms) and the refund policy (useslate.net/refund).`)) break;
        b.disabled = true; out.textContent = '';
        const r = await post('upgrade', { email: a.email, key: a.key, targetTier: opts[idx].tier, tos: true });
        b.disabled = false;
        if (r.offline) { say(out, 'upgrade not available offline.'); break; }
        if (!r.ok) { say(out, humanError(r.error)); break; }
        if (r.url) { say(out, 'redirecting to payment...'); location.href = r.url; break; }
        // ok without a payment url: no provider is live, nothing was charged
        say(out, 'upgrades cannot be paid online right now. nothing was charged. try again later or open a ticket.');
        break;
      }
      case 'gift': {
        location.href = `/checkout.html?tier=${encodeURIComponent(TIERS[a.tier] && !TIERS[a.tier].retired ? a.tier : 'month')}&gift=1`;
        break;
      }
      case 'referral': {
        b.disabled = true; out.textContent = '';
        await steps(out, ['loading referral code']);
        const r = await post('referral', { action: 'create', email: a.email, key: a.key });
        b.disabled = false;
        if (r.offline) { say(out, 'referrals not available offline.'); break; }
        if (!r.ok) { say(out, humanError(r.error)); break; }
        const max = Number(r.max || r.maxUses) || 10;
        // referral.mjs: +3 days per new buyer, each buyer counted once; a permanent key only counts the use
        say(out, `your referral code: <b>${esc(r.code)}</b><br>share it and get 3 days added to your key for each new buyer who uses it (max ${max} uses). a permanent key counts the use but gets no days.<br>used: ${Number(r.uses) || 0} / ${max}`);
        break;
      }
      case 'resend': {
        b.disabled = true; out.textContent = '';
        const r = await post('resend', { email: a.email });
        if (r.offline) await steps(out, ['queueing email']);
        else if (!r.ok) { say(out, humanError(r.error)); b.disabled = false; break; }
        say(out, `the key is on its way to ${esc(a.email)}. check spam too. nothing after 30 minutes? <a href="/help.html#contact">open a ticket</a>.`); b.disabled = false; break;
      }
      case 'out': signOut(); break;
    }
  });

  // resume a demo session on reload (local preview only; on the real site
  // clear anything an older build left behind)
  if (!LOCAL) { db.del('session'); db.del('accounts'); }
  else if (db.get('session') && findAccount(db.get('session'))) {
    session = { email: db.get('session'), key: findAccount(db.get('session')).key, remote: false };
    openLock(); showAccount();
  }
})();

/* ============ SUPPORT TICKET ============ */
(function tickets() {
  const form = $('#ticketForm'); if (!form) return;
  const status = $('#ticketStatus'), submit = $('#ticketSubmit'), bar = $('#ticketBar');

  form.addEventListener('submit', async e => {
    e.preventDefault();
    status.textContent = '';
    const email = $('#tEmail').value.trim().toLowerCase();
    const key = $('#tKey').value.trim();
    const subject = $('#tSubject').value.trim();
    const body = $('#tBody').value.trim();

    if (!isEmail(email)) { say(status, 'error: that email looks incomplete. replies go there.'); return; }
    if (subject.length < 3) { say(status, 'error: give the ticket a subject.'); return; }
    if (body.length < 10) { say(status, 'error: a few more words about what happened.'); return; }

    submit.disabled = true;
    const res = await post('ticket', { email, key, subject, body });
    submit.disabled = false;

    if (res.offline) {
      say(status, `no ticket system on this copy. <span class="d">on the live site this opens a ticket and the reply goes to ${esc(email)}.</span>`);
      return;
    }
    if (!res.ok) { say(status, humanError(res.error)); return; }

    form.reset();
    bar.textContent = 'sent';
    say(status, `ticket <b>${esc(res.id)}</b> opened. reply goes to ${esc(email)}.`);
  });
})();
})();
