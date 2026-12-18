// scheduled every 30 minutes: retries key emails that failed at purchase time.
// each record is mailq:<key>. tries wait 30, 60, 90... minutes apart. after
// MAILQ_MAX_TRIES the record is dropped and the owner gets one alert with the
// buyer and a masked key, so a resend can be done from the admin console.
import { store, notify, getOrderByKey, deliverEmail, maskKey, maskEmail, mdSafe, MAILQ_MAX_TRIES } from '../lib/core.mjs';

export const config = { schedule: '*/30 * * * *' };

export async function retryMail(now = Date.now()) {
  const s = store();
  const out = { sent: 0, retried: 0, gaveUp: 0 };
  for await (const page of s.list({ prefix: 'mailq:', paginate: true })) {
    for (const b of page.blobs || []) {
      let job;
      try { job = await s.get(b.key, { type: 'json' }); } catch (e) { continue; }
      if (!job || (job.next && job.next > now)) continue;
      const acct = await getOrderByKey(job.key).catch(() => null);
      // gone or revoked (refund, chargeback) since it was queued: nothing to send
      if (!acct || acct.revoked) { await s.delete(b.key).catch(() => {}); continue; }
      const res = await deliverEmail(acct, job);
      if (res.emailed) {
        await s.delete(b.key).catch(() => {});
        out.sent++;
        continue;
      }
      const tries = (job.tries || 1) + 1;
      if (tries > MAILQ_MAX_TRIES) {
        await s.delete(b.key).catch(() => {});
        out.gaveUp++;
        await notify('KEY EMAIL FAILED', [
          `buyer: ${maskEmail(acct.email)}`, `key: ${maskKey(acct.key)}`,
          `reason: ${mdSafe(res.reason || 'unknown')}`, `gave up after ${MAILQ_MAX_TRIES} tries, resend it from the admin console`,
        ], 'error').catch(() => {});
        continue;
      }
      await s.setJSON(b.key, { ...job, tries, next: now + tries * 30 * 60e3, reason: String(res.reason || '').slice(0, 300) }).catch(() => {});
      out.retried++;
    }
  }
  return out;
}

export default async () => {
  const out = await retryMail();
  return new Response(JSON.stringify(out), { headers: { 'content-type': 'application/json' } });
};
