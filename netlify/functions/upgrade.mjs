// POST /upgrade { email, key, targetTier, tos: true } (toTier is accepted
// too)
// key upgrade path: pay the difference to move to a higher tier.
// returns the price difference and a checkout URL if a provider is available.
// the pending order names the exact key, and the webhook upgrades only that key.
import {
  TIERS, sellableTier, json, readBody, badJson, isEmail, normEmail, normKey, isKey,
  getOrder, getOrderByKey, isRevoked, isActive, limited, putPending, originOf, safeEq, clientIp,
} from '../lib/core.mjs';
import { chooseProvider } from '../lib/payments.mjs';
import { tosRecord } from './checkout.mjs';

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
  if (badJson(event)) return json(400, { error: 'bad_json' });

  const body = readBody(event);
  const email = normEmail(body.email);
  const key = normKey(body.key);
  const target = typeof body.targetTier === 'string' ? body.targetTier : body.toTier;

  if (!isEmail(email)) return json(400, { error: 'invalid_email' });
  if (!isKey(key)) return json(400, { error: 'invalid_key' });
  const ip = clientIp(event);
  if (await limited(`upgrade:ip:${ip}`, 30, 600_000)) return json(429, { error: 'rate_limited' });
  if (await limited(`upgrade:${email}:${ip}`, 10)) return json(429, { error: 'rate_limited' });

  let acct = await getOrder(email, key);
  if (!acct || !safeEq(acct.key, key)) {
    const byKey = await getOrderByKey(key);
    if (byKey && safeEq(normEmail(byKey.email), email)) acct = byKey;
    else return json(401, { error: 'no_order' });
  }
  if (isRevoked(acct)) return json(403, { error: 'revoked' });
  // an ended key buys a new one; an upgrade only moves a live key up.
  if (!isActive(acct)) return json(403, { error: 'key_expired' });

  const current = TIERS[acct.tier];
  const targetDef = sellableTier(target);
  if (!current || !targetDef) return json(400, { error: 'bad_tier' });

  const allowed = UPGRADE_MAP[acct.tier];
  if (!allowed || !allowed.includes(target)) return json(400, { error: 'invalid_upgrade' });

  const diff = Math.round((targetDef.price - current.price) * 100) / 100;
  if (diff <= 0) return json(400, { error: 'no_price_difference' });
  // same rule as checkout and gift: no invoice without the terms box.
  const tos = tosRecord(event, body);
  if (!tos) return json(400, { error: 'tos_required' });

  const provider = chooseProvider(body.provider);
  if (body.provider && !provider) return json(409, { error: 'provider_unavailable' });
  if (!provider) return json(200, { ok: true, diff, target, noProvider: true });

  let session;
  try {
    session = await provider.create({ tier: target, email, origin: originOf(event), price: diff });
    const pending = {
      email,
      key: acct.key,
      tier: target,
      upgrade: true,
      fromTier: acct.tier,
      priceDiff: diff,
      price: diff,
      tos,
    };
    if (session.paypalOrderId) pending.paypalOrderId = session.paypalOrderId;
    await putPending(provider.id, session.id, pending);
  } catch (e) {
    console.error('slate upgrade:', provider.id, e && e.message);
    return json(503, { error: 'payment_failed', provider: provider.id });
  }

  return json(200, { ok: true, diff, target, url: session.url, provider: provider.id, ref: session.id });
};

import { serve } from '../lib/core.mjs';
export default serve(handle, { browser: true });
