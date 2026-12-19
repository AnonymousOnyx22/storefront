// POST /signin { email, key } -> account
// the key is the password. no sessions, no cookies, nothing to steal server side.
import { json, readBody, badJson, isEmail, normEmail, normKey, isKey, getOrder, getOrderByKey, publicAccount, isRevoked, limited, safeEq, clientIp } from '../lib/core.mjs';

const handle = async event => {
  if (event.httpMethod !== 'POST') return json(405, { error: 'method_not_allowed' });
  if (badJson(event)) return json(400, { error: 'bad_json' });

  const body = readBody(event);
  const email = normEmail(body.email);
  const key = normKey(body.key);

  if (!isEmail(email)) return json(400, { error: 'invalid_email' });
  if (!isKey(key)) return json(400, { error: 'invalid_key' });
  // keyed on the caller's address as well as the email: a limit on the email
  // alone let anyone lock a buyer out of their own key page. a key has 80
  // bits, so guessing is not what these limits are for.
  const ip = clientIp(event);
  if (await limited(`signin:ip:${ip}`, 30, 600_000)) return json(429, { error: 'rate_limited' });
  if (await limited(`signin:${email}:${ip}`)) return json(429, { error: 'rate_limited' });

  let acct = await getOrder(email, key);
  if (!acct || !safeEq(acct.key, key)) {
    const byKey = await getOrderByKey(key);
    if (byKey && safeEq(normEmail(byKey.email), email)) acct = byKey;
    else return json(401, { error: 'no_order' });
  }
  if (isRevoked(acct)) return json(403, { error: 'revoked' });

  return json(200, { ok: true, account: publicAccount(acct) });
};

// v1 handler shim loses the blob context; serve() runs it as a v2 function.
import { serve } from '../lib/core.mjs';
export default serve(handle, { browser: true });
