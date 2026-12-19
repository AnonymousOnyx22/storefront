// POST /verify { key }   (GET /verify?key= still answers for builds already
// shipped). read only. the CLI calls this on activation and on a re-check.
import { json, normKey, isKey, getOrderByKey, expiresAt, isRevoked, limited, clientIp, readBody } from '../lib/core.mjs';

const handle = async event => {
  // a key in a query string lands in request logs and proxies, so new builds
  // post it. GET stays until every shipped build does.
  const get = event.httpMethod === 'GET';
  if (!get && event.httpMethod !== 'POST') return json(405, { error: 'method_not_allowed' });

  const q = get ? (event.queryStringParameters || {}) : readBody(event);
  const key = normKey(q.key);
  if (!isKey(key)) return json(400, { error: 'invalid_key' });
  if (await limited(`verify:ip:${clientIp(event)}`, 120, 300_000)) return json(429, { error: 'rate_limited' });
  if (await limited(`verify:${key}`, 60)) return json(429, { error: 'rate_limited' });

  const acct = await getOrderByKey(key);
  if (!acct) return json(404, { valid: false, error: 'no_order' });

  if (isRevoked(acct)) return json(200, { valid: false, revoked: true, error: 'revoked' });

  const exp = expiresAt(acct);
  const expired = exp != null && Date.now() > exp;
  return json(200, {
    valid: !expired,
    expired,
    tier: acct.tier,
    expires: exp,
    resets: acct.resets,
    bound: Boolean(acct.machine),
  });
};

// v1 handler shim loses the blob context; serve() runs it as a v2 function.
import { serve } from '../lib/core.mjs';
export default serve(handle);
