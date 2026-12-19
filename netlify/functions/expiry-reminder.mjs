// POST /expiry-reminder (admin token) and the scheduled-reminders job.
// one renewal reminder per key per expiry date, sent once the key has three
// days or less left. a key whose paid stretch is two days or less gets none
// (core remindable), since "expires soon" would land within hours of buying it.
import {
  serve, json, store, listOrders, expiresAt, TIERS, siteUrl, adminAuth,
  sendEmail, limited, overLimit, clientIp, remindable, readKeyRecord,
} from '../lib/core.mjs';

const DAY = 864e5;
export const WINDOW = 3 * DAY;

function reminderEmail(acct, daysLeft) {
  const t = TIERS[acct.tier];
  const prod = (t && t.product) || 'onyx';
  const prodName = prod === 'flint' ? 'Flint' : 'Onyx';
  const exp = new Date(expiresAt(acct)).toISOString().slice(0, 10);
  const renewUrl = `${siteUrl()}/checkout.html?tier=${encodeURIComponent(acct.tier)}`;
  const login = `${siteUrl()}/login.html`;
  const mono = "ui-monospace,SFMono-Regular,Menlo,Consolas,'Liberation Mono',monospace";

  const urgency = daysLeft < 1 ? 'expires within a day' : `expires in ${daysLeft} day${daysLeft === 1 ? '' : 's'}`;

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

const sentId = acct => `reminded:${acct.key}:${expiresAt(acct)}`;
// markers written before reminders were keyed per key and expiry
const legacyIds = acct => ['3d', '1d'].map(p => `reminded:${p}:${acct.email}:${acct.tier}:${acct.started}`);

async function seen(s, id) {
  try { return Boolean(await s.get(id, { type: 'text' })); } catch { return false; }
}

/* keys that should get a reminder now and have not had one for this expiry */
export async function dueReminders(orders, now = Date.now(), s = store()) {
  const due = [];
  for (const acct of orders) {
    // unclaimed reseller stock sits under our own address
    if (!acct || !acct.email || !acct.key || acct.revoked) continue;
    if (/^reseller\+.*@useslate\.net$/.test(acct.email)) continue;
    // judged on the paid stretch, not the tier: stacked day keys run longer
    // than their tier, and a short top-up on a long tier does not
    if (!TIERS[acct.tier] || !remindable(acct)) continue;
    const exp = expiresAt(acct);
    if (!exp || exp <= now || exp - now > WINDOW) continue;
    if (await seen(s, sentId(acct))) continue;
    let legacy = false;
    for (const id of legacyIds(acct)) if (await seen(s, id)) { legacy = true; break; }
    if (legacy) continue;
    due.push(acct);
  }
  return due;
}

export async function runReminders({ now = Date.now(), s = store(), orders, budgetMs = 4000 } = {}) {
  // the order index is a copy: each due key is read again before its mail,
  // so a key renewed or revoked since is not reminded
  const stop = Date.now() + budgetMs;
  const list = orders || await listOrders({ s, budgetMs: Math.floor(budgetMs / 2) });
  let sent = 0, failed = 0, deferred = 0;
  const due = [];
  for (const row of await dueReminders(list, now, s)) {
    if (Date.now() >= stop) { deferred++; continue; }
    const fresh = orders ? row : await readKeyRecord(row.key).catch(() => null);
    if (fresh && (await dueReminders([fresh], now, s)).length) due.push(fresh);
  }
  for (const acct of due) {
    if (Date.now() >= stop) { deferred++; continue; }
    const left = expiresAt(acct) - now;
    const daysLeft = left < DAY ? 0 : Math.round(left / DAY);
    const { subject, text, html } = reminderEmail(acct, daysLeft);
    const r = await sendEmail(acct.email, subject, text, html);
    if (r.emailed) {
      await s.set(sentId(acct), String(Date.now())).catch(() => {});
      sent++;
    } else failed++;
  }
  await s.set('health:reminders', JSON.stringify({ ran: new Date(now).toISOString(), sent, failed, due: due.length, deferred, scanned: list.length })).catch(() => {});
  return { sent, failed, due: due.length, deferred, scanned: list.length };
}

export default serve(async event => {
  if (event.httpMethod !== 'POST') return json(405, { error: 'method_not_allowed' });
  const ip = clientIp(event);
  if (await limited(`reminder:ip:${ip}`, 10, 300_000)) return json(429, { error: 'rate_limited' });
  if (await overLimit(`admin:fail:${ip}`, 10, 900_000)) return json(429, { error: 'rate_limited' });
  const who = await adminAuth(event.headers || {});
  if (!who.ok) {
    if (who.count) await limited(`admin:fail:${ip}`, 10, 900_000);
    return json(401, { error: 'unauthorized' });
  }
  return json(200, { ok: true, ...(await runReminders()) });
});
