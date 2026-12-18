// POST /upgrade { email, key, targetTier }
// key upgrade path: pay the difference to move to a higher tier.
// returns the price difference and a checkout URL if a provider is available.
import {
  TIERS, tierOf, json, readBody, isEmail, normEmail, normKey, isKey,
  getOrder, getOrderByKey, isRevoked, isActive, limited, putPending, originOf, safeEq,
} from '../lib/core.mjs';
import { chooseProvider } from '../lib/payments.mjs';

const UPGRADE_MAP = {
  day: ['week', 'month', 'life'],
  week: ['month', 'life'],
  month: ['life'],
  'flint-day': ['flint-week', 'flint-month', 'flint-life'],
  'flint-week': ['flint-month', 'flint-life'],
  'flint-month': ['flint-life'],
};

const handle = async event => {
  if (event.httpMethod === 'GET') {
    return json(200, { ok: true, upgrades: UPGRADE_MAP });
  }
  if (event.httpMethod !== 'POST') return json(405, { error: 'method_not_allowed' });

  const body = readBody(event);
  const email = normEmail(body.email);
  const key = normKey(body.key);
  const target = body.targetTier;

  if (!isEmail(email)) return json(400, { error: 'invalid_email' });
  if (!isKey(key)) return json(400, { error: 'invalid_key' });
  if (await limited(`upgrade:${email}`, 10)) return json(429, { error: 'rate_limited' });

  let acct = await getOrder(email);
  if (!acct || !safeEq(acct.key, key)) {
    const byKey = await getOrderByKey(key);
    if (byKey && safeEq(normEmail(byKey.email), email)) acct = byKey;
    else return json(401, { error: 'no_order' });
  }
  if (isRevoked(acct)) return json(403, { error: 'revoked' });
  if (!isActive(acct)) return json(403, { error: 'key_expired' });

  const current = TIERS[acct.tier];
  const targetDef = tierOf(target);
  if (!current || !targetDef) return json(400, { error: 'bad_tier' });
  if (targetDef.retired) return json(400, { error: 'tier_retired' });

  const allowed = UPGRADE_MAP[acct.tier];
  if (!allowed || !allowed.includes(target)) return json(400, { error: 'invalid_upgrade' });

  const diff = Math.round((targetDef.price - current.price) * 100) / 100;
  if (diff <= 0) return json(400, { error: 'no_price_difference' });

  const provider = chooseProvider(body.provider);
  if (!provider) return json(200, { ok: true, diff, target, noProvider: true });

  let session;
  try {
    session = await provider.create({ tier: target, email, origin: originOf(event), price: diff });
    await putPending(provider.id, session.id, {
      email,
      key: acct.key,
      tier: target,
      upgrade: true,
      fromTier: acct.tier,
      priceDiff: diff,
    });
  } catch (e) {
    console.error('slate upgrade:', provider.id, e && e.message);
    return json(503, { error: 'payment_failed', provider: provider.id });
  }

  return json(200, { ok: true, diff, target, url: session.url, provider: provider.id, ref: session.id });
};

import { serve } from '../lib/core.mjs';
export default serve(handle);
