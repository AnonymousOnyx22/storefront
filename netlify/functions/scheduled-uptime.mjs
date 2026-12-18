// scheduled every 15 minutes: checks each service and counts the result per
// day, so the status page shows real 30 day uptime instead of made-up bars.
// GET /health?history=1 serves the counts.
//   api       blob store answers
//   checkout  blob store answers and a payment provider is live
//   download  an artifact is uploaded or an external download url is set
//   site      the home page answers 200
//   discord   the status bot sent a heartbeat in the last 20 minutes
// it also refreshes the order count the header badge shows (at most hourly),
// so the public /widget never has to list every order.
import { store, siteUrl, notify } from '../lib/core.mjs';
import { available } from '../lib/payments.mjs';
import { refreshOrderCount } from '../lib/public.mjs';

export const config = { schedule: '*/15 * * * *' };

export async function runChecks() {
  const s = store();
  const r = { api: false, checkout: false, download: false, site: false, discord: false };
  try { await s.get('health:ping', { type: 'text' }); r.api = true; } catch {}
  r.checkout = r.api && available().length > 0 && Boolean(process.env.RESEND_API_KEY);
  r.download = Boolean(process.env.SLATE_DOWNLOAD_URL);
  if (!r.download && r.api) {
    try { r.download = Boolean(await s.getMetadata('artifact:latest')); } catch {}
  }
  try {
    const res = await fetch(`${siteUrl()}/`, { signal: AbortSignal.timeout(10000) });
    r.site = res.ok;
  } catch {}
  try {
    const bot = JSON.parse((await s.get('health:bot', { type: 'text' })) || 'null');
    r.discord = Boolean(bot && Date.now() - Date.parse(bot.pinged) < 20 * 60_000);
  } catch {}
  return r;
}

export default async () => {
  const s = store();
  const r = await runChecks();
  const day = new Date().toISOString().slice(0, 10);
  const id = `uptime:${day}`;
  try {
    const cur = (await s.get(id, { type: 'json', consistency: 'strong' })) || { n: 0 };
    cur.n += 1;
    for (const k of Object.keys(r)) cur[k] = (cur[k] || 0) + (r[k] ? 1 : 0);
    await s.setJSON(id, cur);
  } catch (e) {
    console.error('uptime: write failed', e && e.message);
  }
  // checkout down two checks in a row: tell the owner once per hour.
  if (!r.checkout) {
    try {
      const prev = await s.get('uptime:last-checkout', { type: 'text' });
      const alerted = await s.get('uptime:alerted', { type: 'text' });
      if (prev === 'down' && (!alerted || Date.now() - Number(alerted) > 3_600_000)) {
        await notify('CHECKOUT DOWN', ['two checks in a row could not take payments', 'open /health for the failing part'], 'error');
        await s.set('uptime:alerted', String(Date.now()));
      }
    } catch {}
  }
  try { await s.set('uptime:last-checkout', r.checkout ? 'up' : 'down'); } catch {}
  if (r.api) {
    try { await refreshOrderCount(s); } catch (e) { console.error('uptime: order count failed', e && e.message); }
  }
  return new Response(JSON.stringify({ ok: true, checks: r }));
};
