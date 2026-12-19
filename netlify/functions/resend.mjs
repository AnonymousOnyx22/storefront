// POST /resend { email }
// always the same answer, so the endpoint cannot be used to probe for orders.
// every unrevoked key the address holds is sent (onyx and flint each have one).
import { json, readBody, badJson, isEmail, normEmail, keysFor, sendKeyEmail, queueEmail, store, limited, clientIp } from '../lib/core.mjs';

const handle = async event => {
  if (event.httpMethod !== 'POST') return json(405, { error: 'method_not_allowed' });
  if (badJson(event)) return json(400, { error: 'bad_json' });

  const ip = clientIp(event);
  if (await limited(`resend:ip:${ip}`, 10, 600_000)) return json(429, { error: 'rate_limited' });

  const email = normEmail(readBody(event).email);
  if (!isEmail(email)) return json(400, { error: 'invalid_email' });
  if (await limited(`resend:${email}:${ip}`, 3, 600_000)) return json(429, { error: 'rate_limited' });
  // the per-address cap counts every caller, so spreading requests over
  // many addresses cannot flood one inbox.
  if (await limited(`resend:${email}`, 5, 3_600_000)) return json(429, { error: 'rate_limited' });

  const accts = (await keysFor(email)).filter(a => !a.revoked).slice(-5);
  // a failed send goes on the retry queue (scheduled-mailq), so "on its way"
  // stays true. a job already queued for that key is left as it is.
  for (const acct of accts) {
    const sent = await sendKeyEmail(acct);
    if (sent.emailed) continue;
    const queued = await store().get(`mailq:${acct.key}`, { type: 'json' }).catch(() => null);
    if (!queued) await queueEmail(acct, { kind: 'key' }, sent.reason);
  }

  return json(200, { ok: true, message: 'if an order exists for that address, the key is on its way.' });
};

// v1 handler shim loses the blob context; serve() runs it as a v2 function.
import { serve } from '../lib/core.mjs';
export default serve(handle);
