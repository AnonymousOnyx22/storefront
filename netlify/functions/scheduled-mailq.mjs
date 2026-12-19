// scheduled every 30 minutes: retries key emails that failed at purchase time.
// each record is mailq:<key>. tries wait 30, 60, 90... minutes apart. after
// MAILQ_MAX_TRIES the record is dropped and the owner gets one alert with the
// buyer and a masked key, so a resend can be done from the admin console.
import { store, notify, readKeyRecord, deliverEmail, maskKey, maskEmail, mdSafe, MAILQ_MAX_TRIES } from '../lib/core.mjs';

export const config = { schedule: '*/30 * * * *' };

// each send can take up to 15 s (the fetch timeout) and the scheduled limit
// is 30 s: no new send starts after this, the rest wait for the next run
const BUDGET_MS = 12_000;

export async function retryMail(now = Date.now(), { budgetMs = BUDGET_MS } = {}) {
  const s = store();
  const stop = Date.now() + budgetMs;
  const out = { sent: 0, retried: 0, gaveUp: 0, kept: 0 };
  const failedKeys = [];
  for await (const page of s.list({ prefix: 'mailq:', paginate: true })) {
    for (const b of page.blobs || []) {
      if (Date.now() >= stop) { out.kept++; continue; }
      let job;
      try { job = await s.get(b.key, { type: 'json' }); } catch (e) { continue; }
      if (!job || (job.next && job.next > now)) continue;
      // a store error is not "gone": the job stays for the next run
      let acct;
      try { acct = await readKeyRecord(job.key); } catch (e) { out.kept++; continue; }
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
      // a lost write leaves tries where it was, so the job would never reach
      // the give-up alert: counted, and the owner is told below
      try {
        await s.setJSON(b.key, { ...job, tries, next: now + tries * 30 * 60e3, reason: String(res.reason || '').slice(0, 300) });
        out.retried++;
      } catch (e) {
        out.writeFailed = (out.writeFailed || 0) + 1;
        failedKeys.push(maskKey(acct.key));
      }
    }
  }
  if (out.writeFailed) {
    await notify('MAIL QUEUE PROBLEM', [
      `${out.writeFailed} failed key email(s) could not be marked for the next try`,
      `keys: ${failedKeys.slice(0, 5).join(', ')}`, 'they are retried every run until the store write works, check the blob store',
    ], 'error').catch(() => {});
  }
  return out;
}

export default async () => {
  let out;
  try { out = await retryMail(); } catch (e) {
    out = { error: String((e && e.message) || e) };
    await notify('MAIL QUEUE PROBLEM', [out.error.slice(0, 300)], 'error').catch(() => {});
  }
  return new Response(JSON.stringify(out), { headers: { 'content-type': 'application/json' } });
};
