// scheduled daily: removes short-lived records so the store does not grow
// forever.
//   telemetry:<day>:*  crash reports older than 7 days
//   rl:*               rate limit counters idle for a day
//   claim:*            payment and reseller locks older than a day
//   uptime:<day>       uptime counts older than 90 days
//   hits:<day>:*       page view counts older than 90 days
//   pay:*              checkouts never paid, older than 60 days (never under 30)
//   reminded:*         reminder markers older than 120 days
//   dl:*               my key page download links older than a day (they work for 10 minutes)
import { store, notify } from '../lib/core.mjs';

export const config = { schedule: '0 4 * * *' };

const DAY = 864e5;
export const PAY_MAX_AGE = 60 * DAY;
const PAY_FLOOR = 30 * DAY;

async function sweep(prefix, isOld, limit = 5000) {
  const s = store();
  let removed = 0, seen = 0;
  for await (const page of s.list({ prefix, paginate: true })) {
    for (const b of page.blobs || []) {
      if (++seen > limit) return { removed, stopped: 'limit' };
      try {
        if (await isOld(b.key, s)) { await s.delete(b.key); removed++; }
      } catch (e) { /* skip one bad record, keep going */ }
    }
  }
  return { removed };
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

export async function cleanup(now = Date.now()) {
  const out = {};
  const run = async (name, prefix, isOld) => {
    try { out[name] = await sweep(prefix, isOld); } catch (e) { out[name] = { error: String(e && e.message) }; }
  };
  await run('telemetry', 'telemetry:', async key => now - dayOf(key) > 7 * DAY);
  await run('rl', 'rl:', stampOld(DAY));
  await run('claim', 'claim:', stampOld(DAY));
  await run('uptime', 'uptime:20', async key => now - dayOf(key) > 90 * DAY);
  await run('hits', 'hits:20', async key => now - dayOf(key) > 90 * DAY);
  await run('pay', 'pay:', payOld(now));
  await run('reminded', 'reminded:', textStampOld(now, 120 * DAY));
  await run('dl', 'dl:', stampOld(DAY));
  return out;
}

export default async () => {
  const out = await cleanup();
  if (Object.values(out).some(v => v && v.error)) {
    await notify('CLEANUP PROBLEM', [JSON.stringify(out).slice(0, 900)], 'error').catch(() => {});
  }
  return new Response(JSON.stringify(out), { headers: { 'content-type': 'application/json' } });
};
