// scheduled every 4 hours: removes short-lived records so the store does not grow
// forever.
//   telemetry:<day>:*  crash reports older than 7 days
//   rl:*               rate limit counters idle for a day
//   claim:*            payment and reseller locks older than a day
//   uptime:<day>       uptime counts older than 90 days
//   hits:<day>:*       page view counts older than 90 days
//   pay:*              checkouts never paid, older than 60 days (never under 30)
//   reminded:*         reminder markers older than 120 days
//   dl:*               my key page download links older than a day (they work for 10 minutes)
// each run lists a prefix, then checks and deletes 16 at a time until its
// time budget (the scheduled limit is 30 s) runs out. what it does not reach
// is still there for the next run, every 4 hours, so nothing needs a cursor.
// the cheap prefixes go first and rl: (the biggest) last.
import { store, notify, pool } from '../lib/core.mjs';

export const config = { schedule: '0 */4 * * *' };
const BUDGET_MS = 22_000;

const DAY = 864e5;
export const PAY_MAX_AGE = 60 * DAY;
const PAY_FLOOR = 30 * DAY;

async function sweep(prefix, isOld, { stop = Infinity, limit = 20_000 } = {}) {
  const s = store();
  const keys = [];
  let cut = false;
  for await (const page of s.list({ prefix, paginate: true })) {
    for (const b of page.blobs || []) keys.push(b.key);
    if (keys.length >= limit) break;
    if (Date.now() >= stop) { cut = true; break; }
  }
  let removed = 0;
  await pool(keys, 16, async k => {
    if (Date.now() >= stop) { cut = true; return; }
    try {
      if (await isOld(k, s)) { await s.delete(k); removed++; }
    } catch (e) { /* skip one bad record, keep going */ }
  });
  const stopped = cut ? 'time' : keys.length >= limit ? 'limit' : null;
  return stopped ? { removed, seen: keys.length, stopped } : { removed, seen: keys.length };
}

const dayOf = key => Date.parse(key.split(':')[1] + 'T00:00:00Z');
const stampOld = maxAge => async (key, s) => {
  const rec = await s.get(key, { type: 'json' });
  const t = rec && (rec.t || rec.at);
  return !t || Date.now() - t > maxAge;
};
// pending payments: an undated record is kept, and nothing under 30 days goes
const payOld = now => async (key, s) => {
  const rec = await s.get(key, { type: 'json' });
  const t = rec && Number(rec.at);
  return Boolean(t) && now - t > Math.max(PAY_MAX_AGE, PAY_FLOOR);
};
const textStampOld = (now, maxAge) => async (key, s) => {
  const t = Number(await s.get(key, { type: 'text' }));
  return Boolean(t) && now - t > maxAge;
};

export async function cleanup(now = Date.now(), { budgetMs = BUDGET_MS } = {}) {
  const out = {};
  const stop = Date.now() + budgetMs;
  const run = async (name, prefix, isOld) => {
    try { out[name] = await sweep(prefix, isOld, { stop }); } catch (e) { out[name] = { error: String(e && e.message) }; }
  };
  // dated by name: no read per record
  await run('telemetry', 'telemetry:', async key => now - dayOf(key) > 7 * DAY);
  await run('uptime', 'uptime:20', async key => now - dayOf(key) > 90 * DAY);
  await run('hits', 'hits:20', async key => now - dayOf(key) > 90 * DAY);
  await run('claim', 'claim:', stampOld(DAY));
  await run('pay', 'pay:', payOld(now));
  await run('reminded', 'reminded:', textStampOld(now, 120 * DAY));
  await run('dl', 'dl:', stampOld(DAY));
  await run('rl', 'rl:', stampOld(DAY));
  return out;
}

export default async () => {
  const s = store();
  const out = await cleanup();
  const cut = Object.values(out).some(v => v && v.stopped);
  let prev = null;
  try { prev = JSON.parse((await s.get('health:cleanup', { type: 'text' })) || 'null'); } catch {}
  await s.set('health:cleanup', JSON.stringify({ ran: new Date().toISOString(), cut, out })).catch(() => {});
  // one cut run is normal while a backlog drains; two in a row means the
  // store grows faster than it is cleaned
  if (Object.values(out).some(v => v && v.error) || (cut && prev && prev.cut)) {
    await notify('CLEANUP PROBLEM', [JSON.stringify(out).slice(0, 900)], 'error').catch(() => {});
  }
  return new Response(JSON.stringify(out), { headers: { 'content-type': 'application/json' } });
};
