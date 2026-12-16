// POST /expiry-check (called by Netlify scheduled function or admin)
// scans all orders and emails users whose keys expire within 24 hours.
// idempotent: tracks which orders have been reminded to avoid dupes.
import {
  json, readBody, store, listOrders, expiresAt, TIERS, isRevoked,
  siteUrl, serve, adminTokenOk, notify,
} from '../lib/core.mjs';

const DAY = 864e5;

async function alreadyReminded(email) {
  try {
    const v = await store().get(`reminded:${email}`, { type: 'text' });
    return Boolean(v);
  } catch { return false; }
}

async function markReminded(email, exp) {
  try {
    await store().set(`reminded:${email}`, String(exp));
  } catch {}
}

function renewalEmail(acct, exp) {
  const t = TIERS[acct.tier];
  const prod = (t && t.product) || 'onyx';
  const prodName = prod === 'flint' ? 'Flint' : 'Onyx';
  const expDate = new Date(exp).toISOString().slice(0, 10);
  const renewUrl = `${siteUrl()}/checkout.html?tier=${acct.tier}`;
  const mono = "ui-monospace,SFMono-Regular,Menlo,Consolas,'Liberation Mono',monospace";

  const text = `your ${prodName} key expires ${expDate}

key       ${acct.key}
tier      ${t.label}
expires   ${expDate}

renew now to keep access:
  ${renewUrl}

if you have questions, open a ticket:
  ${siteUrl()}/help.html#contact
`;

  const html = `<!doctype html>
<html><head><meta charset="utf-8"></head>
<body style="margin:0;padding:0;background:#000;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#000;">
<tr><td align="center" style="padding:40px 16px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;">
<tr><td style="padding:0 2px 20px;">
  <span style="color:#7a7a7a;font:12px ${mono};letter-spacing:.14em;text-transform:uppercase;">${prodName}</span>
</td></tr>
<tr><td style="border:1px solid #fff;background:#000;padding:24px 26px;">
  <p style="margin:0 0 16px;color:#fff;font:14px/1.6 ${mono};">
    your ${prodName} key expires on <strong>${expDate}</strong>.
  </p>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 20px;border-top:1px solid #262626;border-bottom:1px solid #262626;">
    <tr><td style="padding:5px 0;color:#7a7a7a;font:13px ${mono};">key</td><td style="padding:5px 0;color:#fff;font:13px ${mono};text-align:right;">${acct.key}</td></tr>
    <tr><td style="padding:5px 0;color:#7a7a7a;font:13px ${mono};">tier</td><td style="padding:5px 0;color:#fff;font:13px ${mono};text-align:right;">${t.label}</td></tr>
    <tr><td style="padding:5px 0;color:#7a7a7a;font:13px ${mono};">expires</td><td style="padding:5px 0;color:#fff;font:13px ${mono};text-align:right;">${expDate}</td></tr>
  </table>
  <table role="presentation" cellpadding="0" cellspacing="0">
    <tr><td style="background:#fff;">
      <a href="${renewUrl}" style="display:inline-block;padding:13px 24px;color:#000;font:13px ${mono};font-weight:700;letter-spacing:.03em;text-decoration:none;">
        [ RENEW NOW ]
      </a>
    </td></tr>
  </table>
</td></tr>
<tr><td style="padding:16px 2px 0;color:#6e6e6e;font:12px/1.7 ${mono};">
  questions? <a href="${siteUrl()}/help.html#contact" style="color:#9a9a9a;">open a ticket</a>
</td></tr>
</table>
</td></tr>
</table>
</body></html>`;

  return { subject: `your ${prodName} key expires ${expDate}`, text, html };
}

async function sendReminder(acct, exp) {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) return { sent: false, reason: 'no api key' };
  const from = process.env.SLATE_FROM || 'Slate <keys@useslate.net>';
  const { subject, text, html } = renewalEmail(acct, exp);
  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ from, to: [acct.email], subject, text, html }),
    });
    return { sent: r.ok };
  } catch (e) {
    return { sent: false, reason: String(e && e.message || e) };
  }
}

const handle = async event => {
  if (event.httpMethod !== 'POST') return json(405, { error: 'method_not_allowed' });

  // auth: admin token required (triggered by scheduled function or admin)
  if (!adminTokenOk(event.headers || {})) return json(403, { error: 'bad_token' });

  const now = Date.now();
  const orders = await listOrders();
  let reminded = 0;
  let skipped = 0;

  for (const acct of orders) {
    if (isRevoked(acct)) continue;
    const exp = expiresAt(acct);
    if (exp == null) continue; // permanent keys don't expire
    if (exp < now) continue; // already expired
    if (exp - now > DAY) continue; // more than 24h left

    if (await alreadyReminded(acct.email)) { skipped++; continue; }

    const result = await sendReminder(acct, exp);
    if (result.sent) {
      await markReminded(acct.email, exp);
      reminded++;
    }
  }

  if (reminded > 0) {
    notify('EXPIRY REMINDERS', [`sent ${reminded} renewal reminders, skipped ${skipped} already reminded`], 'info').catch(() => {});
  }

  return json(200, { ok: true, reminded, skipped });
};

export default serve(handle);
