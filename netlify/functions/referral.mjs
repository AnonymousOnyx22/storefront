// POST /referral { action: "create" | "redeem" | "info", email, key, code? }
// referral program: existing customers share a code, new buyers use it at checkout.
// referrer gets 3 days added per redemption. each code is redeemable up to 10 times.
import {
  json, readBody, isEmail, normEmail, normKey, isKey,
  getOrder, getOrderByKey, expiresAt, isRevoked, touch,
  limited, store, TIERS, safeEq, canonEmail, clientIp, claimPayment, releaseClaim,
} from '../lib/core.mjs';
import { saveKeyRecord } from '../lib/records.mjs';
import { randomBytes } from 'node:crypto';

const CODE_ABC = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const newCode = () => {
  const b = randomBytes(8);
  let s = '';
  for (let i = 0; i < 8; i++) s += CODE_ABC[b[i] % CODE_ABC.length];
  return s;
};

const MAX_USES = 10;
const REWARD_DAYS = 3;
const DAY = 864e5;

const handle = async event => {
  if (event.httpMethod !== 'POST') return json(405, { error: 'method_not_allowed' });
  if (await limited(`ref:ip:${clientIp(event)}`, 30, 600_000)) return json(429, { error: 'rate_limited' });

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
    if (byKey && safeEq(normEmail(byKey.email), email)) acct = byKey;
    else return json(401, { error: 'no_order' });
  }
  if (isRevoked(acct)) return json(403, { error: 'revoked' });

  const s = store();

  if (action === 'create') {
    const existing = acct.referralCode;
    if (existing) return json(200, { ok: true, code: existing, uses: acct.referralUses || 0, max: MAX_USES });
    // random and unguessable, and never written over someone else's code.
    let code = null;
    for (let i = 0; i < 5 && !code; i++) {
      const c = newCode();
      if (!(await s.get(`ref:${c}`, { type: 'text' }))) code = c;
    }
    if (!code) return json(503, { error: 'try_again' });
    acct.referralCode = code;
    acct.referralUses = 0;
    await saveKeyRecord(acct);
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

// called by payment-webhook when a referral code is on the pending record.
// the caller must not hold any address lock: this takes the referrer's.
// answers { busy: true } when the referrer's address stays locked, so the
// caller can retry; nothing is written then.
export async function redeemReferral(code, buyerEmail) {
  if (!code || !/^[A-Z0-9]{4,16}$/.test(code)) return null;
  const s = store();
  const referrerEmail = await s.get(`ref:${code}`, { type: 'text' });
  if (!referrerEmail) return null;
  // no self-referral through +aliases or gmail dots
  if (canonEmail(referrerEmail) === canonEmail(buyerEmail)) return null;
  // each buyer counts once per code, so repeat purchases cannot farm days
  const usedId = `refused:${code}:${canonEmail(buyerEmail)}`;
  if (await s.get(usedId, { type: 'text', consistency: 'strong' })) return null;

  // the referrer may be paying for a renewal right now: hold their address
  // like the webhook does, so neither write erases the other. without the
  // lock nothing is written.
  const rk = normEmail(referrerEmail);
  let locked = false;
  for (let i = 0; i < 3 && !locked; i++) {
    locked = await claimPayment('email', rk);
    if (!locked && i < 2) await new Promise(r => setTimeout(r, 1000));
  }
  if (!locked) return { busy: true };
  try {
    // checked again under the lock, so two buyers at once cannot pass the cap
    if (await s.get(usedId, { type: 'text', consistency: 'strong' })) return null;
    const out = await rewardReferrer(code, referrerEmail, buyerEmail);
    if (out) await s.set(usedId, String(Date.now()), { consistency: 'strong' });
    return out;
  } finally {
    await releaseClaim('email', rk);
  }
}

async function rewardReferrer(code, referrerEmail, buyerEmail) {
  // re-read under the lock so a renewal that just landed is kept
  const referrer = await getOrder(referrerEmail);
  if (!referrer || isRevoked(referrer)) return null;
  if ((referrer.referralUses || 0) >= MAX_USES) return null;
  const t = TIERS[referrer.tier];
  if (!t || t.days == null) {
    // permanent keys: just log the referral, no time extension
    referrer.referralUses = (referrer.referralUses || 0) + 1;
    touch(referrer, 'referral', `${buyerEmail} used code`);
    await saveKeyRecord(referrer);
    return { referrer: referrerEmail, reward: 'logged' };
  }

  // extend the referrer's key by pushing expiry forward
  const currentExpiry = expiresAt(referrer);
  const base = Math.max(currentExpiry, Date.now());
  referrer.started = base + REWARD_DAYS * DAY - t.days * DAY;
  referrer.referralUses = (referrer.referralUses || 0) + 1;
  touch(referrer, 'referral', `+${REWARD_DAYS}d from ${buyerEmail}`);
  await saveKeyRecord(referrer);

  return { referrer: referrerEmail, reward: `+${REWARD_DAYS} days` };
}

import { serve } from '../lib/core.mjs';
export default serve(handle);
