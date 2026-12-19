// POST /backup (admin token required)
// takes a backup now. same run as the nightly job: every durable record,
// kept in the store and copied off-site when BACKUP_S3_* is set.
import { json, adminAuth, limited, overLimit, clientIp, serve } from '../lib/core.mjs';
import { runBackup } from '../lib/backup.mjs';

const handle = async event => {
  if (event.httpMethod !== 'POST') return json(405, { error: 'method_not_allowed' });

  // rate limits before auth, and bad tokens count toward the admin lockout
  const ip = clientIp(event);
  if (await limited(`backup:ip:${ip}`, 5, 300_000)) return json(429, { error: 'rate_limited' });
  if (await overLimit(`admin:fail:${ip}`, 10, 900_000)) return json(429, { error: 'rate_limited' });
  const who = await adminAuth(event.headers || {});
  if (!who.ok) {
    if (who.count) await limited(`admin:fail:${ip}`, 10, 900_000);
    return json(403, { error: 'unauthorized' });
  }

  // a sync function has 10 s: reads stop at 3 s and the off-site upload
  // ends by 8 s. an incomplete snapshot is saved and the hourly job finishes it
  const out = await runBackup({ reason: 'manual', budgetMs: 3000, limitMs: 8000 });
  return json(out.ok ? 200 : 500, out);
};

export default serve(handle);
