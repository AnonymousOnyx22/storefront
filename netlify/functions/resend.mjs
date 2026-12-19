// POST /resend { email }
// always the same answer, at the same speed, so the endpoint cannot be used
// to probe for orders: the lookup and the mail run after the reply.
// every unrevoked key the address holds is sent (onyx and flint each have one).
import { json, readBody, badJson, isEmail, normEmail, keysFor, sendKeyEmail, queueEmail, store, limited, clientIp } from '../lib/core.mjs';

const handle = async (event, context) => {
  if (event.httpMethod !== 'POST') return json(405, { error: 'method_not_allowed' });
  if (badJson(event)) return json(400, { error: 'bad_json' });

  const ip = clientIp(event);
  if (await limited(`resend:ip:${ip}`, 10, 600_000)) return json(429, { error: 'rate_limited' });

  const email = normEmail(readBody(event).email);
  if (!isEmail(email)) return json(400, { error: 'invalid_email' });
  if (await limited(`resend:${email}:${ip}`, 3, 600_000)) return json(429, { error: 'rate_limited' });

  const work = async () => {
    // the per-address cap counts every caller, so many ips cannot flood one
    // inbox. it only skips the send: a 429 would let a stranger lock a buyer
    // out of resend.
    if (await limited(`resend:${email}`, 5, 3_600_000)) return;
    const accts = (await keysFor(email)).filter(a => !a.revoked).slice(-5);
    // a failed send goes on the retry queue (scheduled-mailq), so "on its way"
    // stays true. a job already queued for that key is left as it is.
    for (const acct of accts) {
      const sent = await sendKeyEmail(acct);
      if (sent.emailed) continue;
      console.error('slate resend: key email failed', String(sent.reason || '').slice(0, 120));
      const queued = await store().get(`mailq:${acct.key}`, { type: 'json' }).catch(() => null);
      if (!queued) await queueEmail(acct, { kind: 'key' }, sent.reason);
    }
  };
  const run = () => work().catch(e => console.error('slate resend:', e && e.message));
  if (context && typeof context.waitUntil === 'function') context.waitUntil(run());
  else await run();

  return json(200, { ok: true, message: 'if an order exists for that address, the key is on its way.' });
};

// v1 handler shim loses the blob context; serve() runs it as a v2 function.
import { serve } from '../lib/core.mjs';
export default serve(handle, { browser: true });
