// Netlify scheduled function: runs twice daily at 10:00 and 18:00 UTC.
// the reminder rules and the email live in expiry-reminder.mjs.
import { store, notify } from '../lib/core.mjs';
import { runReminders } from './expiry-reminder.mjs';

export const config = { schedule: '0 10,18 * * *' };

const BUDGET_MS = 12_000;
// the sent-marker reads (one to three per key in the window) stop here, so
// the mails and the health write still fit the 30 s limit
const MARKER_STOP_MS = 9000;

/* the store, except that once stop has passed a reminded: marker reads as
   present: that key is left for the next run instead of read now. it never
   makes a key look due, so nothing is sent twice. */
export function markerBudget(s, stop) {
  const seen = { skipped: 0 };
  const get = (key, opts) => {
    if (typeof key === 'string' && key.startsWith('reminded:') && Date.now() >= stop) { seen.skipped++; return Promise.resolve('1'); }
    return s.get(key, opts);
  };
  const wrapped = new Proxy(s, {
    get(t, p) {
      if (p === 'get') return get;
      const v = t[p];
      return typeof v === 'function' ? v.bind(t) : v;
    },
  });
  return { s: wrapped, seen };
}

export default async () => {
  try {
    const { s, seen } = markerBudget(store(), Date.now() + MARKER_STOP_MS);
    const out = await runReminders({ s, budgetMs: BUDGET_MS });
    out.markersLater = seen.skipped;
    return new Response(JSON.stringify({ ok: true, ...out }), { headers: { 'content-type': 'application/json' } });
  } catch (e) {
    await notify('REMINDERS PROBLEM', [String((e && e.message) || e).slice(0, 300)], 'error').catch(() => {});
    return new Response(JSON.stringify({ ok: false }), { status: 500, headers: { 'content-type': 'application/json' } });
  }
};
