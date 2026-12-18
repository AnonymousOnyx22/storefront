// Netlify scheduled function: runs nightly at 03:00 UTC.
// see netlify/lib/backup.mjs for what is kept, the off-site copy and alerts.
import { runBackup } from '../lib/backup.mjs';

export const config = { schedule: '0 3 * * *' };

export default async () => {
  const out = await runBackup({ reason: 'nightly' });
  return new Response(JSON.stringify(out), { status: out.ok ? 200 : 500, headers: { 'content-type': 'application/json' } });
};
