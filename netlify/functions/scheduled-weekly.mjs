// scheduled mondays 13:00 UTC (8 AM Toronto): one summary of the past 7 days
// posted to the Discord info webhook, so there is no manual weekly review.
//   sales and renewals with their list-price total, refunds and revokes,
//   flagged disputes, uptime per service, key emails still waiting to retry.
import { store, notify, orderRows, isActive } from '../lib/core.mjs';

export const config = { schedule: '0 13 * * 1' };

const DAY = 864e5;
const money = note => {
  const m = /\$([0-9]+(?:\.[0-9]+)?)/.exec(String(note || ''));
  return m ? Number(m[1]) : 0;
};

export async function weeklySummary(now = Date.now()) {
  const since = now - 7 * DAY;
  const sum = { sales: 0, renewals: 0, gross: 0, revoked: 0, flagged: 0, activeKeys: 0, resellerKeys: 0 };
  // index rows keep every history entry from the last 8 days
  const { rows, complete } = await orderRows({ budgetMs: 15_000 });
  for (const acct of rows) {
    if (isActive(acct)) sum.activeKeys++;
    for (const h of acct.history || []) {
      if (!h || h.at < since) continue;
      // reseller keys were paid from prepaid balance, not at list price
      if (h.what === 'purchase' && acct.reseller) sum.resellerKeys++;
      else if (h.what === 'purchase') { sum.sales++; sum.gross += money(h.note); }
      else if (h.what === 'repurchase') { sum.renewals++; sum.gross += money(h.note); }
      else if (h.what === 'revoked' || h.what === 'revoke') sum.revoked++;
      else if (h.what === 'flagged') sum.flagged++;
    }
  }

  const s = store();
  const up = {};
  for (let d = 0; d < 7; d++) {
    const day = new Date(now - d * DAY).toISOString().slice(0, 10);
    let rec = null;
    try { rec = await s.get(`uptime:${day}`, { type: 'json' }); } catch {}
    if (!rec || !rec.n) continue;
    for (const [k, v] of Object.entries(rec)) {
      if (k === 'n') continue;
      up[k] = up[k] || { ok: 0, n: 0 };
      up[k].ok += v; up[k].n += rec.n;
    }
  }

  let mailWaiting = 0;
  try {
    for await (const page of s.list({ prefix: 'mailq:', paginate: true })) mailWaiting += (page.blobs || []).length;
  } catch {}

  const lines = [
    `sales: ${sum.sales}, renewals: ${sum.renewals}, list-price total: $${sum.gross.toFixed(2)}`,
    `revoked: ${sum.revoked} (refunds, chargebacks, manual), disputes flagged: ${sum.flagged}`,
    `active keys: ${sum.activeKeys}, reseller keys issued: ${sum.resellerKeys}`,
    `key emails waiting to retry: ${mailWaiting}`,
    ...(complete ? [] : ['the order index was still being built: the figures are short']),
    ...Object.entries(up).map(([k, v]) => `uptime ${k}: ${(100 * v.ok / v.n).toFixed(1)}%`),
  ];
  return { sum, up, mailWaiting, lines };
}

export default async () => {
  try {
    const out = await weeklySummary();
    await notify('Weekly summary', out.lines, 'info').catch(() => {});
    return new Response(JSON.stringify(out.sum), { headers: { 'content-type': 'application/json' } });
  } catch (e) {
    await notify('WEEKLY SUMMARY PROBLEM', [String((e && e.message) || e).slice(0, 300)], 'error').catch(() => {});
    return new Response(JSON.stringify({ ok: false }), { status: 500, headers: { 'content-type': 'application/json' } });
  }
};
