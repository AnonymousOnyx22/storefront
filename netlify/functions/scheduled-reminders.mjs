// Netlify scheduled function: runs twice daily at 10:00 and 18:00 UTC.
// the reminder rules and the email live in expiry-reminder.mjs.
import { runReminders } from './expiry-reminder.mjs';

export const config = { schedule: '0 10,18 * * *' };

export default async () => {
  const out = await runReminders();
  return new Response(JSON.stringify({ ok: true, ...out }), { headers: { 'content-type': 'application/json' } });
};
