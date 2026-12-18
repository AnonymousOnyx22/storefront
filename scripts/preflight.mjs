#!/usr/bin/env node
// slate go-live preflight.
//
//   node scripts/preflight.mjs            read the env, report what is missing
//   node scripts/preflight.mjs --live     also validate keys against their apis
//   node scripts/preflight.mjs --json     machine readable, for a deploy hook
//
// reads .env.local then .env, then process.env. later
// wins. never prints a secret, only whether it is present and shaped right.
//
// exit 0 = a sale can complete end to end
// exit 1 = something on the critical path is missing
// exit 2 = the env is fine but a live key check failed

import { readFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROVIDER_ENV } from '../netlify/lib/provider-env.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const STOREFRONT = resolve(HERE, '..');

const args = new Set(process.argv.slice(2));
const LIVE = args.has('--live');
const JSON_OUT = args.has('--json');

// --------------------------------------------------------------- env load

function parseEnv(text) {
  const out = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    out[m[1]] = v;
  }
  return out;
}

const env = {};
const sources = [];
for (const name of ['.env.local', '.env']) {
  const path = resolve(STOREFRONT, name);
  if (!existsSync(path)) continue;
  Object.assign(env, parseEnv(readFileSync(path, 'utf8')));
  sources.push(name);
}
for (const [k, v] of Object.entries(process.env)) {
  if (v !== undefined && v !== '') env[k] = v;
}

const get = k => (env[k] || '').trim();
const has = k => get(k).length > 0;

// --------------------------------------------------------------- checks

const rows = [];
const add = (group, name, state, note = '') => rows.push({ group, name, state, note });

const PLACEHOLDER = /your-domain|example\.com|changeme|xxx/i;
const masked = v => (v.length <= 8 ? '*'.repeat(v.length) : `${v.slice(0, 3)}…${v.slice(-2)} (${v.length})`);

// ---- payments: at least one complete provider --------------------------
// the var lists are the same ones checkout uses (netlify/lib/provider-env.mjs),
// so a provider is OK here exactly when checkout will hand buyers to it.
const LABELS = {
  paypal: 'PayPal REST',
  nowpayments: 'crypto, no approval, no chargebacks',
  cryptomus: 'crypto, backup',
  payop: 'cards + local rails (needs approval)',
};
const PROVIDERS = Object.entries(PROVIDER_ENV).map(([id, vars]) => ({ id, vars, label: LABELS[id] || id }));

const live = PROVIDERS.filter(p => p.vars.every(has));
for (const p of PROVIDERS) {
  const missing = p.vars.filter(v => !has(v));
  if (!missing.length) add('payments', p.id, 'OK', p.label);
  // half set up usually means the owner thinks it is live while checkout
  // skips it (or, for paypal, buyers would pay and never get a key).
  else if (missing.length < p.vars.length) add('payments', p.id, 'PARTIAL', `missing ${missing.join(', ')}: checkout skips this provider`);
  else add('payments', p.id, 'off', `missing ${missing.join(', ')}`);
}
add('payments', 'any provider live', live.length ? 'OK' : 'MISSING',
  live.length ? `${live.map(p => p.id).join(', ')} (checkout uses ${live[0].id} first)` : 'checkout will return no_payment');
if (live.some(p => p.id === 'paypal')) {
  add('payments', 'PAYPAL_SANDBOX', get('PAYPAL_SANDBOX') === '1' ? 'DANGER' : 'OK',
    get('PAYPAL_SANDBOX') === '1' ? 'sandbox: no real money is taken' : 'live api');
}

// ---- email: key delivery ----------------------------------------------
add('email', 'RESEND_API_KEY', has('RESEND_API_KEY') ? 'OK' : 'MISSING',
  has('RESEND_API_KEY') ? masked(get('RESEND_API_KEY')) : 'buyers get a key in the console only, no email');
const from = get('SLATE_FROM');
add('email', 'SLATE_FROM', from && !PLACEHOLDER.test(from) ? 'OK' : 'MISSING',
  from ? (PLACEHOLDER.test(from) ? 'still a placeholder' : from) : 'no sender address');

// ---- delivery: the gated download -------------------------------------
const dl = get('SLATE_DOWNLOAD_URL');
const dlOk = !dl || (/^https:\/\//.test(dl) && !PLACEHOLDER.test(dl));
add('delivery', 'SLATE_DOWNLOAD_URL', dlOk ? 'OK' : 'MISSING',
  !dl ? 'serving from Netlify Blobs (upload with scripts/upload-artifact.mjs)'
    : dlOk ? dl : 'not an https url, or still a placeholder');

const site = get('SLATE_SITE_URL');
add('delivery', 'SLATE_SITE_URL',
  site && !PLACEHOLDER.test(site) ? 'OK' : 'MISSING',
  site ? (PLACEHOLDER.test(site) ? 'still a placeholder' : site) : 'email links fall back to netlify URL');

// ---- seller console ----------------------------------------------------
const token = get('ADMIN_TOKEN');
add('console', 'ADMIN_TOKEN',
  token.length >= 24 ? 'OK' : token ? 'WEAK' : 'MISSING',
  token ? (token.length >= 24 ? masked(token) : `${token.length} chars, use 32+`) : 'admin.html refuses every call');
// TOTP removed: admin console uses token-only auth

// ---- optional ----------------------------------------------------------
// DISCORD_WEBHOOK_URL is the public announcements hook: private alerts never
// fall back to it, so it does not count as a feed here.
const hooks = ['DISCORD_WEBHOOK_SALES', 'DISCORD_WEBHOOK_ERRORS', 'DISCORD_WEBHOOK_TICKETS'].filter(has);
add('optional', 'discord feeds',
  hooks.length ? 'OK' : 'off',
  hooks.length ? hooks.map(h => h.replace('DISCORD_WEBHOOK_', '').toLowerCase()).join(' + ')
    : has('DISCORD_WEBHOOK_URL') ? 'only the public announcements hook is set; sales and error alerts are off'
      : 'no notifications, the console is the only signal');

// ---- safety ------------------------------------------------------------
add('safety', 'SLATE_DEMO', get('SLATE_DEMO') === '1' ? 'DANGER' : 'OK',
  get('SLATE_DEMO') === '1' ? 'free keys are being issued - turn this off' : 'off');

// --------------------------------------------------------------- live

const liveResults = [];
async function probe(name, fn) {
  if (!LIVE) return;
  try {
    const note = await fn();
    liveResults.push({ name, ok: true, note: note || 'reachable' });
  } catch (e) {
    liveResults.push({ name, ok: false, note: String((e && e.message) || e).slice(0, 160) });
  }
}

const timeout = ms => ({ signal: AbortSignal.timeout(ms) });

await probe('nowpayments', async () => {
  if (!has('NOWPAYMENTS_API_KEY')) throw new Error('no key');
  const r = await fetch('https://api.nowpayments.io/v1/status', {
    headers: { 'x-api-key': get('NOWPAYMENTS_API_KEY') }, ...timeout(8000),
  });
  if (!r.ok) throw new Error(`status ${r.status}`);
  const j = await r.json();
  if (j.message && /invalid/i.test(j.message)) throw new Error('api key rejected');
  return 'api key accepted';
});

const sendDomain = (from.match(/@([^>\s]+)/) || [])[1] || 'useslate.net';

await probe('resend', async () => {
  if (!has('RESEND_API_KEY')) throw new Error('no key');
  // read-only: list the account's domains and check the sender's is verified.
  // (a send-only key cannot list domains; that is reported, not failed.)
  const r = await fetch('https://api.resend.com/domains', {
    headers: { authorization: `Bearer ${get('RESEND_API_KEY')}` },
    ...timeout(8000),
  });
  if (r.status === 401) throw new Error('api key rejected');
  if (r.status === 403) return 'key accepted (send-only, domain not checked)';
  if (!r.ok) throw new Error(`status ${r.status}`);
  const j = await r.json();
  const d = (j.data || []).find(x => String(x.name).toLowerCase() === sendDomain.toLowerCase());
  if (!d) throw new Error(`${sendDomain} is not added in resend`);
  if (d.status !== 'verified') throw new Error(`${sendDomain} is ${d.status} in resend, not verified`);
  return `${sendDomain} verified`;
});

await probe('paypal', async () => {
  if (!live.some(p => p.id === 'paypal')) return 'not configured';
  const base = get('PAYPAL_SANDBOX') === '1' ? 'https://api-m.sandbox.paypal.com' : 'https://api-m.paypal.com';
  const r = await fetch(`${base}/v1/oauth2/token`, {
    method: 'POST',
    headers: {
      authorization: `Basic ${Buffer.from(`${get('PAYPAL_CLIENT_ID')}:${get('PAYPAL_SECRET')}`).toString('base64')}`,
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
    ...timeout(8000),
  });
  if (r.status === 401) throw new Error('client id or secret rejected');
  if (!r.ok) throw new Error(`status ${r.status}`);
  return 'credentials accepted';
});

const hook = get('DISCORD_WEBHOOK_SALES') || get('DISCORD_WEBHOOK_ERRORS') || get('DISCORD_WEBHOOK_TICKETS');
if (hook) {
  await probe('discord webhook', async () => {
    const r = await fetch(hook, timeout(8000));
    if (!r.ok) throw new Error(`status ${r.status}`);
    const j = await r.json();
    return `hooked to #${j.channel_id || 'channel'}`;
  });
}

await probe('download', async () => {
  if (dl) {
    const url = dl.replace('{key}', 'SLT-TEST-TEST-TEST-TEST');
    const r = await fetch(url, { method: 'HEAD', redirect: 'follow', ...timeout(10000) });
    if (!r.ok) throw new Error(`status ${r.status}`);
    const len = r.headers.get('content-length');
    return len ? `${Math.round(Number(len) / 1048576)} MB (external)` : 'reachable';
  }
  return 'blob-based (artifact:latest)';
});

// ---- dns: email deliverability -----------------------------------------
import { resolve as dnsResolve } from 'node:dns/promises';

// resend sends from the send.<domain> return path, so its SPF lives there.
await probe('spf record', async () => {
  const domain = `send.${sendDomain}`;
  const records = await dnsResolve(domain, 'TXT');
  const spf = records.map(r => r.join('')).find(r => r.startsWith('v=spf1'));
  if (!spf) throw new Error(`no SPF record on ${domain} -- add the one resend shows for the domain`);
  if (!spf.includes('amazonses') && !spf.includes('resend')) throw new Error(`SPF on ${domain} does not include resend's sender: ${spf}`);
  return spf.slice(0, 80);
});

await probe('dmarc record', async () => {
  const domain = sendDomain;
  const records = await dnsResolve(`_dmarc.${domain}`, 'TXT');
  const dmarc = records.flat().find(r => r.startsWith('v=DMARC1'));
  if (!dmarc) throw new Error(`no DMARC record on _dmarc.${domain} -- add: v=DMARC1; p=quarantine`);
  return dmarc.slice(0, 80);
});

await probe('dkim record', async () => {
  const domain = sendDomain;
  const records = await dnsResolve(`resend._domainkey.${domain}`, 'TXT');
  const dkim = records.map(r => r.join('')).find(r => r.includes('p='));
  if (!dkim) throw new Error(`no DKIM record for resend on ${domain}`);
  return 'resend DKIM key present';
});

// --------------------------------------------------------------- report

const CRITICAL = new Set(['MISSING', 'WEAK', 'DANGER', 'PARTIAL']);
const bad = rows.filter(r => CRITICAL.has(r.state));

if (JSON_OUT) {
  console.log(JSON.stringify({ sources, rows, live: liveResults, ok: !bad.length }, null, 2));
} else {
  const C = { OK: '\x1b[32m', off: '\x1b[90m', MISSING: '\x1b[31m', WEAK: '\x1b[33m', PARTIAL: '\x1b[33m', DANGER: '\x1b[35m', reset: '\x1b[0m', dim: '\x1b[90m' };
  console.log('');
  console.log('  slate preflight' + (LIVE ? '  (live)' : ''));
  console.log('  ' + '─'.repeat(66));
  if (sources.length) console.log(`  ${C.dim}read ${sources.join(', ')} + process.env${C.reset}`);
  else console.log(`  ${C.dim}no env file found in storefront/${C.reset}`);

  let group = '';
  for (const r of rows) {
    if (r.group !== group) {
      group = r.group;
      console.log('');
      console.log(`  ${C.dim}${group}${C.reset}`);
    }
    const tag = `${C[r.state] || ''}${r.state.padEnd(8)}${C.reset}`;
    const name = r.name.padEnd(22);
    console.log(`    ${tag} ${name} ${C.dim}${r.note}${C.reset}`);
  }

  if (LIVE) {
    console.log('');
    console.log(`  ${C.dim}live checks${C.reset}`);
    for (const r of liveResults) {
      const tag = r.ok ? `${C.OK}OK      ${C.reset}` : `${C.MISSING}FAIL    ${C.reset}`;
      console.log(`    ${tag} ${r.name.padEnd(22)} ${C.dim}${r.note}${C.reset}`);
    }
  }

  console.log('');
  console.log('  ' + '─'.repeat(66));
  if (bad.length) {
    console.log(`  ${C.MISSING}${bad.length} blocker${bad.length === 1 ? '' : 's'}${C.reset}: ${bad.map(r => r.name).join(', ')}`);
  } else {
    console.log(`  ${C.OK}clear to sell${C.reset}: a buyer can pay, get a key, and download.`);
  }
  console.log('');
}

const liveFailed = LIVE && liveResults.some(r => !r.ok);
process.exit(bad.length ? 1 : liveFailed ? 2 : 0);
