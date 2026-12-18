// scheduled daily: removes short-lived records so the store does not grow
// forever.
//   telemetry:<day>:*  crash reports older than 7 days
//   rl:*               rate limit counters idle for a day
//   claim:*            payment claims older than a day
//   uptime:<day>       uptime counts older than 90 days
import { store, notify } from '../lib/core.mjs';

export const config = { schedule: '0 4 * * *' };

const DAY = 864e5;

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

export default async () => {
  const now = Date.now();
  const out = {};
  try { out.telemetry = await sweep('telemetry:', async key => now - dayOf(key) > 7 * DAY); } catch (e) { out.telemetry = { error: String(e && e.message) }; }
  try { out.rl = await sweep('rl:', stampOld(DAY)); } catch (e) { out.rl = { error: String(e && e.message) }; }
  try { out.claim = await sweep('claim:', stampOld(DAY)); } catch (e) { out.claim = { error: String(e && e.message) }; }
  try { out.uptime = await sweep('uptime:20', async key => now - dayOf(key) > 90 * DAY); } catch (e) { out.uptime = { error: String(e && e.message) }; }
  if (Object.values(out).some(v => v && v.error)) {
    await notify('CLEANUP PROBLEM', [JSON.stringify(out).slice(0, 900)], 'error').catch(() => {});
  }
  return new Response(JSON.stringify(out), { headers: { 'content-type': 'application/json' } });
};
