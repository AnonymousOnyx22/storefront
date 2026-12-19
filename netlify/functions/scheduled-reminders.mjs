// Netlify scheduled function: runs twice daily at 10:00 and 18:00 UTC.
// the reminder rules and the email live in expiry-reminder.mjs.
import { notify } from '../lib/core.mjs';
import { runReminders } from './expiry-reminder.mjs';

export const config = { schedule: '0 10,18 * * *' };

export default async () => {
  try {
    const out = await runReminders({ budgetMs: 12_000 });
    return new Response(JSON.stringify({ ok: true, ...out }), { headers: { 'content-type': 'application/json' } });
  } catch (e) {
    await notify('REMINDERS PROBLEM', [String((e && e.message) || e).slice(0, 300)], 'error').catch(() => {});
    return new Response(JSON.stringify({ ok: false }), { status: 500, headers: { 'content-type': 'application/json' } });
  }
};
