// Netlify scheduled function: hourly. it takes the nightly backup at 03:00
// UTC, and in any other hour only finishes one the time limit cut short or
// replaces one that failed, so the store is never more than a day behind.
// see netlify/lib/backup.mjs for what is kept, the off-site copy and alerts.
import { store } from '../lib/core.mjs';
import { runBackup } from '../lib/backup.mjs';

export const config = { schedule: '15 * * * *' };

const DAY_MS = 864e5;

export async function backupDue(s = store(), now = Date.now()) {
  if (new Date(now).getUTCHours() === 3) return true;
  let h = null;
  try { h = JSON.parse((await s.get('health:backup', { type: 'text' })) || 'null'); } catch (e) { return true; }
  return !h || Boolean(h.incomplete) || !h.lastOk || now - Date.parse(h.lastOk) > DAY_MS;
}

export default async () => {
  if (!(await backupDue())) return new Response(JSON.stringify({ ok: true, skipped: 'up to date' }), { headers: { 'content-type': 'application/json' } });
  // the scheduled limit is 30 s: reads stop at 15 s, leaving room for the
  // write, the prune and the off-site copy
  const out = await runBackup({ reason: 'nightly', budgetMs: 15_000 });
  return new Response(JSON.stringify(out), { status: out.ok ? 200 : 500, headers: { 'content-type': 'application/json' } });
};
