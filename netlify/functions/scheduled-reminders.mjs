// Netlify scheduled function: runs twice daily at 10:00 and 18:00 UTC
// scans orders and sends expiry reminder emails
import { store, listOrders, expiresAt, TIERS } from '../lib/core.mjs';

export const config = { schedule: '0 10,18 * * *' };

const DAY = 864e5;

function reminderEmail(acct, daysLeft) {
  const t = TIERS[acct.tier];
  const prod = (t && t.product) || 'onyx';
  const prodName = prod === 'flint' ? 'Flint' : 'Onyx';
  const exp = new Date(expiresAt(acct)).toISOString().slice(0, 10);
  const site = process.env.SLATE_SITE_URL || 'https://useslate.net';
  const renewUrl = `${site}/checkout.html?tier=${acct.tier}`;
  const login = `${site}/login.html`;
  const mono = "ui-monospace,SFMono-Regular,Menlo,Consolas,'Liberation Mono',monospace";
  const urgency = daysLeft <= 1 ? 'expires tomorrow' : `expires in ${daysLeft} days`;

  const text = `your ${prodName} key ${urgency}\n\nkey: ${acct.key}\ntier: ${t.label}\nexpires: ${exp}\n\nrenew: ${renewUrl}\nmanage: ${login}\n`;
  const html = `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0;padding:0;background:#000;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#000;"><tr><td align="center" style="padding:40px 16px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;"><tr><td style="border:1px solid #fff;background:#000;padding:24px 26px;"><p style="margin:0 0 16px;color:#fff;font:14px/1.6 ${mono};"><span style="color:#7a7a7a;">$</span> your ${prodName} key ${urgency} (${exp}).</p><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 20px;border-top:1px solid #262626;border-bottom:1px solid #262626;"><tr><td style="padding:5px 0;color:#7a7a7a;font:13px ${mono};">key</td><td style="padding:5px 0;color:#fff;font:13px ${mono};text-align:right;">${acct.key}</td></tr><tr><td style="padding:5px 0;color:#7a7a7a;font:13px ${mono};">tier</td><td style="padding:5px 0;color:#fff;font:13px ${mono};text-align:right;">${t.label}</td></tr></table><p style="margin:0 0 16px;color:#d6d6d6;font:13px/1.6 ${mono};">renew to keep access on the same machine.</p><table role="presentation" cellpadding="0" cellspacing="0"><tr><td style="background:#fff;"><a href="${renewUrl}" style="display:inline-block;padding:13px 24px;color:#000;font:13px ${mono};font-weight:700;text-decoration:none;">[ RENEW &rarr; ]</a></td></tr></table></td></tr><tr><td style="padding:16px 2px 0;color:#6e6e6e;font:12px/1.7 ${mono};">manage your key: <a href="${login}" style="color:#9a9a9a;">my key</a></td></tr></table></td></tr></table></body></html>`;

  return { subject: `your ${prodName} key ${urgency}`, text, html };
}

async function sendEmail(to, subject, text, html) {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) return false;
  const from = process.env.SLATE_FROM || 'Slate <keys@useslate.net>';
  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ from, to: [to], subject, text, html }),
    });
    return r.ok;
  } catch { return false; }
}

async function alreadySent(s, id) {
  try { return Boolean(await s.get(`reminded:${id}`, { type: 'text' })); } catch { return false; }
}
async function markSent(s, id) {
  await s.set(`reminded:${id}`, String(Date.now()));
}

export default async () => {
  const s = store();
  const now = Date.now();
  const orders = await listOrders();

  let count = 0;

  for (const acct of orders) {
    if (!acct.email || !acct.tier || acct.revoked) continue;
    const exp = expiresAt(acct);
    if (!exp || exp < now) continue;

    const left = exp - now;
    const daysLeft = Math.ceil(left / DAY);
    const id3 = `3d:${acct.email}:${acct.tier}:${acct.started}`;
    const id1 = `1d:${acct.email}:${acct.tier}:${acct.started}`;

    let shouldSend = false;
    let id = null;
    let days = daysLeft;

    if (daysLeft <= 3 && daysLeft > 1 && !await alreadySent(s, id3)) {
      shouldSend = true; id = id3;
    } else if (daysLeft <= 1 && !await alreadySent(s, id1)) {
      shouldSend = true; id = id1; days = 1;
    }

    if (shouldSend) {
      const { subject, text, html } = reminderEmail(acct, days);
      if (await sendEmail(acct.email, subject, text, html)) {
        await markSent(s, id);
        count++;
      }
    }
  }

  await s.set('health:reminders', JSON.stringify({ ran: new Date().toISOString(), sent: count, scanned: orders.length }));

  return new Response(JSON.stringify({ ok: true, sent: count, scanned: orders.length }));
};
