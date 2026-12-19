// POST /account { email, key, action: "reset" | "download" }
// what the keys page calls for the reset-hwid button. binding a machine only
// happens in the app (activate.mjs), which sends the real fingerprint; the old
// web "simulate activation" bound a real key to a made-up PC and is gone.
import { json, readBody, badJson, isEmail, normEmail, normKey, isKey, getOrder, getOrderByKey, saveOrder, publicAccount, isRevoked, touch, limited, safeEq, clientIp, readKeyRecord, withEmailLock, issueDownloadToken } from '../lib/core.mjs';

const handle = async event => {
  if (event.httpMethod !== 'POST') return json(405, { error: 'method_not_allowed' });
  if (badJson(event)) return json(400, { error: 'bad_json' });

  const body = readBody(event);
  const email = normEmail(body.email);
  const key = normKey(body.key);
  const action = body.action;

  if (!isEmail(email)) return json(400, { error: 'invalid_email' });
  if (!isKey(key)) return json(400, { error: 'invalid_key' });
  const ip = clientIp(event);
  if (await limited(`account:ip:${ip}`, 60, 600_000)) return json(429, { error: 'rate_limited' });
  if (await limited(`account:${email}:${ip}`, 20)) return json(429, { error: 'rate_limited' });

  if (action === 'bind') return json(410, { error: 'bind_in_app', message: 'open the app on the PC to bind this key.' });
  if (action !== 'reset' && action !== 'download') return json(400, { error: 'bad_action' });

  let acct = await getOrder(email, key);
  if (!acct || !safeEq(acct.key, key)) {
    const byKey = await getOrderByKey(key);
    if (byKey && safeEq(normEmail(byKey.email), email)) acct = byKey;
    else return json(401, { error: 'no_order' });
  }
  if (isRevoked(acct)) return json(403, { error: 'revoked' });
  // a 10 minute link for the download button; download.mjs checks expiry and revocation again
  if (action === 'download') return json(200, { ok: true, url: await issueDownloadToken(acct.key) });

  // the reset writes the record: hold the buyer's address like a payment
  // does, and reset a fresh copy so a renewal landing now is kept.
  const res = await withEmailLock(acct.email, async () => {
    const live = await readKeyRecord(acct.key);
    if (!live || !safeEq(normEmail(live.email), email)) return json(401, { error: 'no_order' });
    if (isRevoked(live)) return json(403, { error: 'revoked' });
    if (!live.machine) return json(400, { error: 'not_bound' });
    if (live.resets !== null && live.resets !== undefined && live.resets <= 0) return json(403, { error: 'no_resets' });
    const COOLDOWN = 7 * 864e5;
    if (live.lastReset && Date.now() - live.lastReset < COOLDOWN) {
      const nextReset = live.lastReset + COOLDOWN;
      return json(429, { error: 'reset_cooldown', nextReset, days: Math.ceil((nextReset - Date.now()) / 864e5) });
    }
    live.machine = null;
    live.lastReset = Date.now();
    if (live.resets !== null && live.resets !== undefined) live.resets -= 1;
    touch(live, 'reset', 'customer self-serve');
    await saveOrder(live);
    return json(200, { ok: true, account: publicAccount(live) });
  });
  if (res.busy) return json(503, { error: 'busy', message: 'try again in a moment' });
  return res.value;
};

// v1 handler shim loses the blob context; serve() runs it as a v2 function.
import { serve } from '../lib/core.mjs';
export default serve(handle, { browser: true });
