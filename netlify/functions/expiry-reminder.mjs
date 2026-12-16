// POST /expiry-reminder (admin-triggered or scheduled)
// scans all orders, sends reminder emails to keys expiring in 3 days or 24 hours.
// tracks which reminders were sent to avoid duplicates.
import { serve, json, store, listOrders, expiresAt, TIERS, siteUrl, adminTokenOk } from '../lib/core.mjs';

const DAY = 864e5;

function reminderEmail(acct, daysLeft) {
  const t = TIERS[acct.tier];
  const prod = (t && t.product) || 'onyx';
  const prodName = prod === 'flint' ? 'Flint' : 'Onyx';
  const exp = new Date(expiresAt(acct)).toISOString().slice(0, 10);
  const renewUrl = `${siteUrl()}/checkout.html?tier=${acct.tier}`;
  const login = `${siteUrl()}/login.html`;
  const mono = "ui-monospace,SFMono-Regular,Menlo,Consolas,'Liberation Mono',monospace";

  const urgency = daysLeft <= 1 ? 'expires tomorrow' : `expires in ${daysLeft} days`;

  const text = `your ${prodName} key ${urgency}

key       ${acct.key}
tier      ${t.label}
expires   ${exp}

renew now: ${renewUrl}
manage your key: ${login}

after expiry the key stops working but your PC keeps its identity.
renew any time to pick up where you left off on the same machine.
`;

  const html = `<!doctype html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#000;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#000;">
    <tr><td align="center" style="padding:40px 16px;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;">
        <tr><td style="padding:0 2px 20px;">
          <span style="color:#7a7a7a;font:12px ${mono};letter-spacing:.14em;text-transform:uppercase;">${prodName} / renewal</span>
        </td></tr>
        <tr><td style="border:1px solid #fff;background:#000;">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-bottom:1px solid #fff;">
            <tr>
              <td style="padding:9px 14px;color:#fff;font:12px ${mono};">~/${prodName}</td>
              <td align="right" style="padding:9px 14px;color:#7a7a7a;font:12px ${mono};">${urgency}</td>
            </tr>
          </table>
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
            <tr><td style="padding:24px 26px 22px;">
              <p style="margin:0 0 20px;color:#fff;font:14px/1.6 ${mono};">
                <span style="color:#7a7a7a;">$</span> your ${prodName} key ${urgency} (${exp}).
              </p>
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 24px;border-top:1px solid #262626;border-bottom:1px solid #262626;">
                <tr><td style="padding:5px 0;color:#7a7a7a;font:13px ${mono};">key</td><td style="padding:5px 0;color:#fff;font:13px ${mono};text-align:right;">${acct.key}</td></tr>
                <tr><td style="padding:5px 0;color:#7a7a7a;font:13px ${mono};">tier</td><td style="padding:5px 0;color:#fff;font:13px ${mono};text-align:right;">${t.label}</td></tr>
                <tr><td style="padding:5px 0;color:#7a7a7a;font:13px ${mono};">expires</td><td style="padding:5px 0;color:#fff;font:13px ${mono};text-align:right;">${exp}</td></tr>
              </table>
              <p style="margin:0 0 20px;color:#d6d6d6;font:13px/1.6 ${mono};">
                after expiry the key stops working, but your PC keeps its identity. renew any time to pick up where you left off on the same machine.
              </p>
              <table role="presentation" cellpadding="0" cellspacing="0">
                <tr><td style="background:#fff;">
                  <a href="${renewUrl}" style="display:inline-block;padding:13px 24px;color:#000;font:13px ${mono};font-weight:700;letter-spacing:.03em;text-decoration:none;">
                    [ RENEW ${prodName.toUpperCase()} &rarr; ]
                  </a>
                </td></tr>
              </table>
            </td></tr>
          </table>
        </td></tr>
        <tr><td style="padding:20px 2px 0;color:#6e6e6e;font:12px/1.7 ${mono};">
          manage your key on the <a href="${login}" style="color:#9a9a9a;">my key</a> page.
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;

  return {
    subject: `your ${prodName} key ${urgency}`,
    text,
    html,
  };
}

async function sendReminder(acct, daysLeft) {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) return false;
  const from = process.env.SLATE_FROM || 'Slate <keys@useslate.net>';
  const { subject, text, html } = reminderEmail(acct, daysLeft);
  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ from, to: [acct.email], subject, text, html }),
    });
    return r.ok;
  } catch { return false; }
}

export default serve(async event => {
  if (event.httpMethod !== 'POST') return json(405, { error: 'method' });
  if (!adminTokenOk(event.headers)) return json(401, { error: 'unauthorized' });

  const s = store();
  const now = Date.now();
  const orders = await listOrders();

  let sentKey = null;
  try { sentKey = await s.get('reminder:sent', { type: 'json' }); } catch {}
  const sent = sentKey || {};

  let sent3 = 0, sent1 = 0, skipped = 0;

  for (const acct of orders) {
    if (!acct.email || !acct.tier || acct.revoked) continue;
    const exp = expiresAt(acct);
    if (!exp) continue; // permanent keys
    if (exp < now) continue; // already expired

    const left = exp - now;
    const daysLeft = Math.ceil(left / DAY);
    const id3 = `3d:${acct.email}:${acct.tier}:${acct.started}`;
    const id1 = `1d:${acct.email}:${acct.tier}:${acct.started}`;

    if (daysLeft <= 3 && daysLeft > 1 && !sent[id3]) {
      if (await sendReminder(acct, daysLeft)) {
        sent[id3] = now;
        sent3++;
      }
    } else if (daysLeft <= 1 && !sent[id1]) {
      if (await sendReminder(acct, daysLeft)) {
        sent[id1] = now;
        sent1++;
      }
    } else {
      skipped++;
    }
  }

  // prune sent records older than 60 days
  const cutoff = now - 60 * DAY;
  for (const k of Object.keys(sent)) {
    if (sent[k] < cutoff) delete sent[k];
  }
  await s.setJSON('reminder:sent', sent);

  return json(200, { ok: true, sent3, sent1, skipped, total: orders.length });
});
