// POST /activate { key, hwid, machine, version }
// the app calls this on every launch. it is the only place a key becomes a
// bound machine, and the only place expiry and revocation are enforced before
// the spoofer runs.
//
// trust model: hwid is supplied by the client and is therefore spoofable.
// that is fine. this stops one key on ten PCs, not a determined reverse
// engineer. anything stronger needs a server-issued challenge, which is not
// worth the support load at this price.
import {
  json, readBody, badJson, normKey, isKey, getOrderByKey, saveOrder, expiresAt,
  isRevoked, touch, limited, normHwid, normMachineName, TIERS, rlHeaders, clientIp,
  readKeyRecord, withEmailLock, PRODUCTS,
} from '../lib/core.mjs';

const clean = (v, n) => String(v || '').replace(/[^\w .:\-]/g, '').trim().slice(0, n);

const handle = async event => {
  if (event.httpMethod !== 'POST') return json(405, { error: 'method_not_allowed' });

  const ip = clientIp(event);
  if (await limited(`activate:ip:${ip}`, 60, 300_000)) return json(429, { error: 'rate_limited' }, rlHeaders(60, 0, 300));
  if (badJson(event)) return json(400, { error: 'bad_json' });

  const body = readBody(event);
  const key = normKey(body.key);
  if (!isKey(key)) return json(400, { error: 'invalid_key' });
  if (await limited(`activate:key:${key}`, 30, 300_000)) return json(429, { error: 'rate_limited' }, rlHeaders(30, 0, 300));

  const hwid = normHwid(body.hwid);
  if (hwid.length < 8) return json(400, { error: 'bad_hwid' });

  // the app names its product and a key only opens that product. no field,
  // or the old "auto", is the onyx app.
  let requestProduct = clean(body.product, 20).toLowerCase() || 'onyx';
  if (requestProduct === 'auto') requestProduct = 'onyx';
  if (!Object.hasOwn(PRODUCTS, requestProduct) || requestProduct === 'bundle') return json(400, { error: 'bad_product' });
  // every check, run on the first read and again on the fresh copy under the lock
  const gate = acct => {
    if (!acct) return json(404, { error: 'no_order' });
    if (isRevoked(acct)) return json(403, { error: 'revoked' });
    // product check: a flint key cannot activate onyx and vice versa
    const tierDef = TIERS[acct.tier];
    const keyProduct = (tierDef && tierDef.product) || 'onyx';
    if (requestProduct !== keyProduct) {
      return json(403, { error: 'wrong_product', reason: `this key is for ${keyProduct}, not ${requestProduct}` });
    }
    const exp = expiresAt(acct);
    if (exp != null && Date.now() > exp) return json(403, { error: 'expired', expires: exp });
    const bound = acct.machine;
    if (bound && bound.hwid && bound.hwid !== hwid) {
      /* one PC per key. the fix is a reset on the site, which spends a reset. */
      return json(409, {
        error: 'machine_mismatch',
        bound: { name: bound.name || 'another PC', at: bound.at || null },
        resets: acct.resets,
      });
    }
    return null;
  };

  let acct = await getOrderByKey(key);
  const denied = gate(acct);
  if (denied) return denied;

  if (!acct.machine || !acct.machine.hwid) {
    // binding writes the record: hold the buyer's address like a payment does,
    // and bind on a fresh copy so a renewal landing now is not written over.
    const res = await withEmailLock(acct.email, async () => {
      const live = await readKeyRecord(key);
      const no = gate(live);
      if (no) return { no };
      const bound = live.machine;
      if (!bound) {
        live.machine = {
          name: normMachineName(body.machine) || 'DESKTOP-UNKNOWN',
          hwid,
          at: Date.now(),
        };
        touch(live, 'activate', `${live.machine.name} · v${clean(body.version, 12) || '?'}`);
        await saveOrder(live);
      } else if (!bound.hwid) {
        /* bound before the app existed, or by the key page without a fingerprint.
           adopt this machine instead of handing out a free pass to every PC. */
        bound.hwid = hwid;
        bound.at = Date.now();
        bound.name = bound.name || normMachineName(body.machine) || 'DESKTOP-UNKNOWN';
        touch(live, 'activate', `${bound.name} · fingerprint adopted`);
        await saveOrder(live);
      }
      return { acct: live };
    });
    if (res.busy) return json(503, { error: 'busy', message: 'try again in a moment' });
    if (res.value.no) return res.value.no;
    acct = res.value.acct;
  }

  const keyProduct = (TIERS[acct.tier] && TIERS[acct.tier].product) || 'onyx';
  const exp = expiresAt(acct);
  return json(200, {
    ok: true,
    tier: acct.tier,
    product: keyProduct,
    expires: exp,
    resets: acct.resets,
    machine: acct.machine.name,
    bound: true,
  });
};

// v1 handler shim loses the blob context; serve() runs it as a v2 function.
import { serve } from '../lib/core.mjs';
export default serve(handle);
