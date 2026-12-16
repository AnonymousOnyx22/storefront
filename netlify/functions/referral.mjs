// POST /referral { action: "create" | "redeem" | "info", email, key, code? }
// referral program: existing customers share a code, new buyers use it at checkout.
// referrer gets 3 days added per redemption. each code is redeemable up to 10 times.
import {
  json, readBody, isEmail, normEmail, normKey, isKey,
  getOrder, getOrderByKey, saveOrder, expiresAt, isRevoked, touch,
  limited, store, TIERS, notify, safeEq,
} from '../lib/core.mjs';

const MAX_USES = 10;
const REWARD_DAYS = 3;
const DAY = 864e5;

const handle = async event => {
  if (event.httpMethod !== 'POST') return json(405, { error: 'method_not_allowed' });

  const body = readBody(event);
  const action = body.action;
  const email = normEmail(body.email);
  const key = normKey(body.key);

  if (!isEmail(email)) return json(400, { error: 'invalid_email' });
  if (!isKey(key)) return json(400, { error: 'invalid_key' });
  if (await limited(`ref:${email}`, 20)) return json(429, { error: 'rate_limited' });

  let acct = await getOrder(email);
  if (!acct || !safeEq(acct.key, key)) {
    const byKey = await getOrderByKey(key);
    if (byKey && safeEq(byKey.email, email)) acct = byKey;
    else return json(401, { error: 'no_order' });
  }
  if (isRevoked(acct)) return json(403, { error: 'revoked' });

  const s = store();

  if (action === 'create') {
    const existing = acct.referralCode;
    if (existing) return json(200, { ok: true, code: existing, uses: acct.referralUses || 0, max: MAX_USES });
    const code = email.split('@')[0].slice(0, 6).toUpperCase().replace(/[^A-Z0-9]/g, '') + Math.random().toString(36).slice(2, 6).toUpperCase();
    acct.referralCode = code;
    acct.referralUses = 0;
    await saveOrder(acct);
    await s.set(`ref:${code}`, email);
    return json(200, { ok: true, code, uses: 0, max: MAX_USES });
  }

  if (action === 'info') {
    return json(200, {
      ok: true,
      code: acct.referralCode || null,
      uses: acct.referralUses || 0,
      max: MAX_USES,
      rewardDays: REWARD_DAYS,
    });
  }

  return json(400, { error: 'bad_action' });
};

// called by payment-webhook when a referral code is on the pending record
export async function redeemReferral(code, buyerEmail) {
  if (!code) return null;
  const s = store();
  const referrerEmail = await s.get(`ref:${code}`, { type: 'text' });
  if (!referrerEmail) return null;
  const referrer = await getOrder(referrerEmail);
  if (!referrer || isRevoked(referrer)) return null;
  if ((referrer.referralUses || 0) >= MAX_USES) return null;
  if (referrerEmail === buyerEmail) return null;

  const t = TIERS[referrer.tier];
  if (!t || t.days == null) {
    // permanent keys: just log the referral, no time extension
    referrer.referralUses = (referrer.referralUses || 0) + 1;
    touch(referrer, 'referral', `${buyerEmail} used code`);
    await saveOrder(referrer);
    return { referrer: referrerEmail, reward: 'logged' };
  }

  // extend the referrer's key by pushing expiry forward
  const currentExpiry = referrer.started + t.days * DAY;
  const base = Math.max(currentExpiry, Date.now());
  referrer.started = base + REWARD_DAYS * DAY - t.days * DAY;
  referrer.referralUses = (referrer.referralUses || 0) + 1;
  touch(referrer, 'referral', `+${REWARD_DAYS}d from ${buyerEmail}`);
  await saveOrder(referrer);

  return { referrer: referrerEmail, reward: `+${REWARD_DAYS} days` };
}

import { serve } from '../lib/core.mjs';
export default serve(handle);
