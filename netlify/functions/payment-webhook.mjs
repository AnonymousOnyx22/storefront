// POST /payment-webhook
// one door for every processor (paypal, payop, nowpayments, cryptomus).
// the provider is named by the ?p= query param (every invoice sets it), the
// `x-slate-provider` header, or inferred from the request. each signature is
// checked with that provider's own scheme before anything is issued.
//
// exactly-once issuance: a delivery must hold the payment's claim (and the
// buyer address's, so two payments never renew one key at once), and before
// any key record is written the planned records are saved as the payment's
// issue intent (paidref:). a retry after a crash finds the intent and reuses
// the same keys instead of minting new ones or stacking a renewal twice. the
// pending order is dropped and the reference marked fulfilled only at the end.
import {
  TIERS, tierOf, maskKey, maskEmail, json, getOrder, planOrder, planIssue, commitIssue,
  readPending, dropPending, claimPayment, releaseClaim, readIntent, writeIntent,
  normEmail, notify, siteUrl, alreadyFulfilled, markFulfilled, saveOrder, touch,
  deliverEmail, queueEmail, store, limited, mdSafe, clientIp, serve, keysFor, isActive, readKeyRecord, expiresAt,
} from '../lib/core.mjs';
import { providerById, paypalCaptureOf } from '../lib/payments.mjs';
import { removeRole } from '../lib/discord.mjs';
import { redeemReferral } from './referral.mjs';

const PAID = {
  // 'confirmed' means the chain has confirmed the buyer's tx, not that funds
  // have reached our wallet yet - nowpayments' own guidance is to fulfil on
  // 'finished' only. 'partially_paid' is deliberately excluded too: an
  // underpaid invoice must not grant the full-price key.
  nowpayments: ['finished'],
  cryptomus: ['paid', 'paid_over'],
  payop: ['success', 'paid', '1', 1],
  // a capture that paypal held for review arrives later as CAPTURE.COMPLETED.
  paypal: ['CHECKOUT.ORDER.APPROVED', 'PAYMENT.CAPTURE.COMPLETED'],
};

function inferProvider(headers, q, raw) {
  const named = q.p || q.provider || headers['x-slate-provider'];
  if (named) return providerById(String(named).toLowerCase());
  if (headers['x-nowpayments-sig']) return providerById('nowpayments');
  if (headers['paypal-transmission-id']) return providerById('paypal');
  if (headers['signature']) return providerById('payop');
  // cryptomus signs inside the body and sends no header.
  try {
    const b = JSON.parse(raw);
    if (b && typeof b === 'object' && typeof b.sign === 'string') return providerById('cryptomus');
  } catch (e) { /* not json */ }
  return null;
}

function paid(providerId, body) {
  if (providerId === 'paypal') return PAID.paypal.includes(body.event_type || '');
  const status = body.payment_status || body.status;
  const ok = PAID[providerId] || ['paid', 'success', 'completed'];
  return ok.includes(status);
}

function refOf(providerId, body) {
  if (providerId === 'payop') return body.order?.identifier || body.order?.id || body.identifier || null;
  if (providerId === 'paypal') {
    const r = body.resource || {};
    if (body.event_type === 'PAYMENT.CAPTURE.COMPLETED') return r.custom_id || null;
    const units = r.purchase_units || [];
    return units[0]?.reference_id || units[0]?.custom_id || null;
  }
  return body.order_id || body.orderId || body.order?.id || body.uuid || null;
}

/* the invoice amount a crypto callback carries, signed with the rest of the
   body: nowpayments' price_amount/price_currency and cryptomus'
   amount/currency are the fiat price the invoice was made for. a missing
   field reads as NaN or '' and so fails the check. */
const cut = v => (v == null ? null : String(v).slice(0, 64));
function cryptoInvoice(providerId, body) {
  if (providerId === 'nowpayments') {
    return {
      raw: cut(body.price_amount), amount: Number(body.price_amount), currency: String(body.price_currency || '').toUpperCase(),
      paymentId: cut(body.payment_id), paid: body.actually_paid == null ? null : cut(`${body.actually_paid} ${body.pay_currency || ''}`.trim()),
    };
  }
  if (providerId === 'cryptomus') {
    return {
      raw: cut(body.amount), amount: Number(body.amount), currency: String(body.currency || '').toUpperCase(),
      paymentId: cut(body.uuid), paid: body.payment_amount == null ? null : cut(`${body.payment_amount} ${body.payer_currency || ''}`.trim()),
    };
  }
  return null;
}

/* a nowpayments invoice can be paid twice (a second coin, a second tx). the
   repeat issues nothing, but money came in, so the owner is told once.
   orders fulfilled before paymentId was saved cannot be compared. */
async function flagRepeatPayment(providerId, ref, body) {
  if (providerId !== 'nowpayments' || body.payment_id == null) return;
  try {
    const pid = String(body.payment_id).slice(0, 64);
    const first = (await readIntent(providerId, ref))?.evidence?.paymentId || null;
    if (!first || first === pid) return;
    if (await limited(`repeatpay:${pid}`, 1, 86_400_000)) return;
    await notify('SECOND PAYMENT ON A FINISHED ORDER', [
      `provider: ${providerId}`, `ref: ${mdSafe(ref)}`, `payment: ${mdSafe(pid)}`,
      `paid: ${mdSafe(body.actually_paid ?? '?')} ${mdSafe(body.pay_currency || '')}`,
      'no second key was issued. refund it or comp a key by hand.',
    ], 'error');
  } catch (e) { /* an alert only: the duplicate is still acknowledged */ }
}

const productOfTier = id => tierOf(id)?.product || null;
const DAY = 864e5;

const handle = async event => {
  if (event.httpMethod !== 'POST') return json(405, { error: 'method_not_allowed' });
  // anyone can post here; cap one address before any outbound verify call.
  if (await limited(`webhook:ip:${clientIp(event)}`, 120, 60_000)) return json(429, { error: 'rate_limited' });

  const headers = event.headers || {};
  const q = event.queryStringParameters || {};
  const raw = event.isBase64Encoded
    ? Buffer.from(event.body || '', 'base64').toString('utf8')
    : (event.body || '');

  const provider = inferProvider(headers, q, raw);
  if (!provider) return json(400, { error: 'no_provider' });

  let valid = false;
  let verifyError = null;
  try { valid = Boolean(await provider.verify(raw, headers)); } catch (e) { verifyError = e; }
  if (verifyError) {
    console.error('slate webhook: verify network error from', provider.id, verifyError.message);
    if (!(await limited(`verifyerr:${provider.id}`, 1, 600_000))) {
      await notify('WEBHOOK ERROR: verify failed', [`provider: ${provider.id}`, `error: ${mdSafe(verifyError.message)}`], 'error').catch(() => {});
    }
    return json(500, { error: 'verify_failed' });
  }
  if (!valid) {
    console.error('slate webhook: bad signature from', provider.id);
    // anyone can post junk here, so alert at most once per 10 minutes per provider.
    if (!(await limited(`badsig:${provider.id}`, 1, 600_000))) {
      await notify('WEBHOOK ERROR: bad signature', [`provider: ${provider.id}`, 'further bad-signature alerts muted for 10 minutes'], 'error').catch(() => {});
    }
    return json(400, { error: 'bad_signature' });
  }

  let body;
  try { body = JSON.parse(raw); } catch (e) { return json(400, { error: 'bad_json' }); }
  if (!body || typeof body !== 'object') return json(400, { error: 'bad_json' });

  // money taken back: take back what it paid for.
  const clawback = clawbackOf(provider.id, body);
  if (clawback) return handleClawback(provider.id, clawback);

  // underpaid crypto: never issue, but tell the owner so it can be settled by hand.
  const underpaid = (provider.id === 'nowpayments' && body.payment_status === 'partially_paid')
    || (provider.id === 'cryptomus' && body.status === 'wrong_amount');
  if (underpaid) {
    const r = String(body.order_id || '');
    if (!(await limited(`partial:${r}`, 1, 86_400_000))) {
      await notify('UNDERPAID CRYPTO ORDER', [
        `provider: ${provider.id}`,
        `order: ${mdSafe(r)}`,
        `paid: ${mdSafe(body.actually_paid ?? body.payment_amount ?? '?')} ${mdSafe(body.pay_currency || body.payer_currency || '')} of ${mdSafe(body.pay_amount ?? body.amount ?? '?')}`,
        'no key issued. refund the difference or ask the buyer to pay the rest.',
      ], 'error').catch(() => {});
    }
    return json(200, { ok: true, ignored: 'partially_paid' });
  }

  // always answer 200 to a verified callback the processor may retry, even if we ignore it
  if (!paid(provider.id, body)) return json(200, { ok: true, ignored: 'not_paid' });

  let ref = refOf(provider.id, body);
  if (!ref && provider.id === 'paypal' && body.event_type === 'PAYMENT.CAPTURE.COMPLETED') {
    // a capture from an order made before custom_id was set: ask paypal.
    const orderId = body.resource?.supplementary_data?.related_ids?.order_id;
    if (orderId) {
      try {
        const order = await provider.getOrder(orderId);
        ref = order.purchase_units?.[0]?.reference_id || null;
      } catch (e) {
        console.error('slate webhook: paypal order lookup failed', e && e.message);
        return json(500, { error: 'lookup_failed' });
      }
    }
  }
  if (!ref) {
    await notify('WEBHOOK WARNING: paid event with no order reference', [`provider: ${provider.id}`], 'error').catch(() => {});
    return json(200, { ok: true, ignored: 'no_ref' });
  }

  // a reference already fulfilled is a retry or a replay: answer 200 before
  // capturing or issuing anything. a delivery that loses the claim to a
  // parallel one gets 503 so the processor tries again after it finishes.
  if (await alreadyFulfilled(provider.id, ref)) {
    await flagRepeatPayment(provider.id, ref, body);
    return json(200, { ok: true, ignored: 'duplicate', ref });
  }
  if (!(await claimPayment(provider.id, ref))) return json(503, { error: 'busy', ref });

  try {
    const out = await fulfil(provider, ref, body, headers);
    // another payment for the same address is being written: retry later.
    if (out && out.busy) return json(503, { error: 'busy', ref });
    return json(200, out);
  } catch (e) {
    console.error('slate webhook: fulfil failed', provider.id, ref, e && e.stack);
    await notify('WEBHOOK ERROR: order not finished, the processor will retry', [
      `provider: ${provider.id}`, `ref: ${mdSafe(ref)}`, `error: ${mdSafe((e && e.message) || e)}`,
    ], 'error').catch(() => {});
    return json(500, { error: 'fulfil_failed' });
  } finally {
    await releaseClaim(provider.id, ref);
  }
};

/* the price split a plan used, one entry per record (a bundle has two). */
const cents = n => Math.round(Number(n) * 100) / 100;
function slotsOf(tier, paid) {
  const t = TIERS[tier];
  const total = paid == null ? t.price : paid;
  if (!t.bundle) return [{ tier, paid: total }];
  const sum = t.bundle.reduce((a, id) => a + TIERS[id].price, 0);
  return t.bundle.map(id => ({ tier: id, paid: cents(total * TIERS[id].price / sum) }));
}

/* has this planned record already been written for this payment. a plan
   carries the payment's evidence, so the live record shows it once written;
   a plan without it falls back to its own paidAt and order count. */
export const applied = (live, a, providerId, ref) => {
  if (!live) return false;
  const mine = e => e && e.ref === ref && e.provider === providerId;
  if ((a.evidence || []).some(mine)) return (live.evidence || []).some(mine);
  return live.paidAt === a.paidAt && Number(live.orders || 0) === Number(a.orders || 0);
};

/* the live record of a planned key. a crash under the older write order
   could leave only the email record written, so a copy there counts too. */
export async function liveOf(email, key) {
  const live = await readKeyRecord(key);
  if (live) return live;
  const cur = await getOrder(email);
  return cur && cur.key === key ? cur : null;
}

const absorbed = a => {
  const h = (a.history || [])[0];
  return Boolean(h && /already permanent, kept\)$/.test(String(h.note || '')));
};

/* what a planned record does to the key it lands on. saved with the payment
   (intent.effects, the cap: index) before anything is written, so a refund
   takes back exactly that and nothing the key had before:
   - created: a key this payment minted. revoked, or only shortened when a
     later payment that still stands renewed it.
   - absorbed: already permanent, nothing added. left as it is.
   - changed: an existing key renewed or upgraded. the added time comes off
     and the tier goes back to the one it had. */
export function payEffect(prev, next) {
  const base = { key: next.key, newTier: next.tier, newEnd: expiresAt(next), at: Number(next.paidAt) || Date.now() };
  if (!prev) return { ...base, kind: 'created' };
  if (absorbed(next)) return { key: next.key, kind: 'absorbed' };
  return {
    ...base, kind: 'changed',
    prevTier: prev.tier, prevStarted: prev.started, prevResets: prev.resets ?? null,
    prevEnd: isActive(prev) ? expiresAt(prev) : null,
  };
}

function shorten(acct, ms, tier, resets) {
  const end = expiresAt(acct) - Math.max(0, ms);
  if (tier) { acct.tier = tier; acct.resets = resets ?? null; }
  acct.started = end - TIERS[acct.tier].days * DAY;
  return 'shortened';
}

/* undo one payment on one key record (changes acct, writes nothing). answers
   revoke, shortened, reverted, nothing, or manual (the owner decides). eff is
   null for a payment saved before effects were kept. */
export function takeBack(acct, eff, providerId, ref) {
  const mine = e => e && e.ref === ref && e.provider === providerId;
  if (!eff) {
    // older payment: revoke only a key that was never renewed or upgraded.
    const renewed = (acct.history || []).some(h => h && (h.what === 'repurchase' || h.what === 'upgrade'));
    return Number(acct.orders || 0) <= 1 && !renewed ? 'revoke' : 'manual';
  }
  if (eff.kind === 'absorbed') return 'nothing';
  const undone = Array.isArray(acct.undone) ? acct.undone : [];
  const curEnd = expiresAt(acct);
  if (eff.kind === 'created') {
    const others = (acct.evidence || []).some(e => e && !mine(e) && !undone.includes(`${e.provider}:${e.ref}`));
    if (!others) return 'revoke';
    // a later payment renewed this key and still stands: take off only this one's term.
    if (eff.newEnd == null || curEnd == null) return 'manual';
    return shorten(acct, eff.newEnd - eff.at, null);
  }
  if (eff.kind !== 'changed' || !TIERS[eff.prevTier]) return 'manual';
  if (eff.newEnd == null) {
    // this payment made the key permanent: put back the timed key it was.
    if (curEnd != null || acct.tier !== eff.newTier) return 'manual';
    acct.tier = eff.prevTier;
    acct.started = eff.prevStarted;
    acct.resets = eff.prevResets ?? null;
    return 'reverted';
  }
  if (curEnd == null) return 'manual';
  const added = eff.newEnd - Math.max(Number(eff.prevEnd) || 0, eff.at);
  const back = acct.tier === eff.newTier && TIERS[eff.prevTier].days != null ? eff.prevTier : null;
  return shorten(acct, added, back, eff.prevResets);
}

/* a saved plan that was never fully written, picked up by a retry. the key
   records may have moved on since (another payment renewed the key, a
   refund revoked it), so a slot not yet written is planned again from the
   live record instead of writing the old snapshot over it. an upgrade
   whose key is gone, revoked, moved or for another product by now answers
   'upgrade_lost': nothing is planned in its place. */
export async function refreshPlan(intent, providerId, ref, paid) {
  const slots = slotsOf(intent.tier, paid);
  if (!Array.isArray(intent.accts) || slots.length !== intent.accts.length) return false;
  const upgrade = Boolean(intent.pending && intent.pending.upgrade);
  const gift = Boolean(intent.pending && intent.pending.gift);
  let changed = false;
  for (let i = 0; i < slots.length; i++) {
    const a = intent.accts[i];
    const live = await liveOf(intent.email, a.key);
    if (applied(live, a, providerId, ref)) continue;
    // an upgrade pays for one key only: never a fresh key of the new tier,
    // and never another key the buyer holds.
    if (upgrade && (!live || live.revoked || normEmail(live.email) !== normEmail(intent.email)
      || productOfTier(live.tier) !== productOfTier(slots[i].tier))) return 'upgrade_lost';
    // a gift is always its own new key, never a renewal of the recipient's.
    const opts = { renew: !gift, paid: slots[i].paid };
    let next = null;
    if (live) {
      next = await planIssue(intent.email, slots[i].tier, live, { ...opts, upgrade });
    } else {
      // a new key that was never written: keep it, unless a key for that
      // product turned up since, which this payment should renew instead.
      const p = await planIssue(intent.email, slots[i].tier, null, opts);
      if ((p.history || [])[0]?.what !== 'purchase') next = p;
    }
    if (!next) continue;
    const prior = (Array.isArray(next.evidence) ? next.evidence : [])
      .filter(e => !(e && e.ref === ref && e.provider === providerId));
    next.evidence = [{ ...intent.evidence }, ...prior].slice(0, 10);
    intent.accts[i] = next;
    // the key the new plan lands on may not be a.key (that one was revoked since).
    if (Array.isArray(intent.effects)) intent.effects[i] = payEffect(await liveOf(intent.email, next.key), next);
    changed = true;
  }
  if (changed) intent.keys = intent.accts.map(a => a.key);
  return changed;
}

async function fulfil(provider, ref, body, headers) {
  // re-check under the claim: a parallel delivery may have just finished.
  if (await alreadyFulfilled(provider.id, ref)) return { ok: true, ignored: 'duplicate', ref };

  // store errors throw from here on, so the processor retries instead of
  // the paid order being written off.
  let intent = await readIntent(provider.id, ref);
  if (intent && !Array.isArray(intent.accts)) {
    // an index left by the older webhook, which wrote it after issuing.
    await markFulfilled(provider.id, ref);
    return { ok: true, ignored: 'duplicate', ref };
  }
  const pending = (intent && intent.pending) || await readPending(provider.id, ref);
  const email = normEmail(pending?.email);
  const tier = pending?.tier;
  if (!email || !TIERS[tier]) {
    console.error('slate webhook: no pending order for', provider.id, ref);
    await notify('WEBHOOK WARNING: unknown order', [`provider: ${provider.id}`, `ref: ${mdSafe(ref)}`], 'error').catch(() => {});
    return { ok: true, ignored: 'unknown_order', ref };
  }
  // a tier taken off sale after the checkout cannot be planned (planOrder
  // throws), and a throw here would be retried forever. an approved paypal
  // order is not captured yet; otherwise the money is in, so the owner is told.
  if (!intent && TIERS[tier].retired) {
    await notify('PAID FOR A RETIRED TIER', [
      `provider: ${provider.id}`, `ref: ${mdSafe(ref)}`, `buyer: ${maskEmail(email)}`, `tier: ${mdSafe(tier)}`,
      'no key issued. if the money was taken, comp a key or refund it by hand.',
    ], 'error').catch(() => {});
    return { ok: true, ignored: 'retired_tier', ref };
  }

  // one payment per address at a time: two payments planned from the same
  // key record would each write their renewal over the other's.
  if (!(await claimPayment('email', email))) return { busy: true };
  let done;
  try {
    done = await fulfilLocked(provider, ref, body, headers, intent, pending, email, tier);
  } finally {
    await releaseClaim('email', email);
  }
  if (!done || !done.finished) return done;
  return finish(provider, ref, done);
}

async function fulfilLocked(provider, ref, body, headers, intent, pending, email, tier) {
  const resumed = Boolean(intent);
  // an upgrade changes the exact key it was bought for, and only that key.
  let target = null;
  if (!intent && pending.upgrade) {
    target = pending.key ? await readKeyRecord(pending.key) : null;
    if (!target || normEmail(target.email) !== email || target.revoked || productOfTier(target.tier) !== productOfTier(tier)) {
      await notify('UPGRADE NOT APPLIED', [
        `provider: ${provider.id}`, `ref: ${mdSafe(ref)}`, `buyer: ${maskEmail(email)}`,
        `key: ${maskKey(pending.key)}`,
        'the key is gone, revoked or for another product. nothing was issued; refund or fix by hand.',
      ], 'error').catch(() => {});
      return { ok: true, ignored: 'upgrade_key_missing', ref };
    }
  }

  const expected = Number(pending.price ?? pending.priceDiff);
  let evidence = intent ? intent.evidence : {
    provider: provider.id,
    ref,
    paidAt: new Date().toISOString(),
    ...(Number.isFinite(expected) ? { price: expected } : {}),
    ...(pending.tos ? { tosAcceptedAt: pending.tos.at, tosUa: pending.tos.ua || null, tosIpHash: pending.tos.ipHash || null, tosIpHashV: pending.tos.ipHashV || 1 } : {}),
  };

  // paypal: take the money before issuing. a retry after a crash finds the
  // order already captured and carries on.
  if (provider.id === 'paypal' && !intent) {
    const res = body.resource || {};
    let order = null;
    let cap;
    let orderId;
    if (body.event_type === 'CHECKOUT.ORDER.APPROVED') {
      orderId = res.id;
      if (pending.paypalOrderId && orderId !== pending.paypalOrderId) {
        await notify('WEBHOOK WARNING: paypal order does not match checkout', [`ref: ${mdSafe(ref)}`, `order: ${mdSafe(orderId)}`, 'nothing captured or issued.'], 'error').catch(() => {});
        return { ok: true, ignored: 'order_mismatch', ref };
      }
      order = await provider.capture(orderId);
      if (order.failed) {
        await notify('WEBHOOK WARNING: PayPal capture refused', [`status: ${mdSafe(order.status)}`, `order: ${mdSafe(orderId)}`, 'no money taken, no key issued.'], 'error').catch(() => {});
        return { ok: true, ignored: 'capture_failed', status: order.status };
      }
      cap = paypalCaptureOf(order);
    } else {
      cap = res;
      orderId = res.supplementary_data?.related_ids?.order_id || pending.paypalOrderId || null;
      if (pending.paypalOrderId && orderId && orderId !== pending.paypalOrderId) {
        await notify('WEBHOOK WARNING: paypal capture does not match checkout', [`ref: ${mdSafe(ref)}`, `order: ${mdSafe(orderId)}`], 'error').catch(() => {});
        return { ok: true, ignored: 'order_mismatch', ref };
      }
    }
    const capStatus = cap?.status;
    if (capStatus !== 'COMPLETED') {
      // PENDING: paypal is holding the money (review, echeck). the key goes
      // out on PAYMENT.CAPTURE.COMPLETED; the pending order stays for it.
      await notify(capStatus === 'PENDING' ? 'PayPal payment held, key waits for it to clear' : 'WEBHOOK ERROR: PayPal capture incomplete', [
        `status: ${mdSafe(capStatus || order?.status || 'unknown')}`, `order: ${mdSafe(orderId || 'unknown')}`, `ref: ${mdSafe(ref)}`,
      ], 'error').catch(() => {});
      return { ok: true, ignored: capStatus === 'PENDING' ? 'capture_pending' : 'capture_incomplete', status: capStatus || order?.status || null };
    }
    const got = Number(cap.amount?.value);
    const currency = cap.amount?.currency_code || null;
    if (Number.isFinite(expected) && expected > 0 && (currency !== 'USD' || !(got + 0.005 >= expected))) {
      await notify('PAYPAL AMOUNT MISMATCH', [
        `ref: ${mdSafe(ref)}`, `paid: ${mdSafe(cap.amount?.value)} ${mdSafe(currency || '')}`, `expected: ${expected} USD`,
        'money was captured but no key was issued. refund it or confirm by hand.',
      ], 'error').catch(() => {});
      return { ok: true, ignored: 'amount_mismatch', ref };
    }
    evidence = {
      ...evidence,
      captureId: cap.id || null,
      paypalOrderId: orderId || null,
      payerEmail: order?.payer?.email_address || null,
      payerId: order?.payer?.payer_id || null,
      amount: cap.amount?.value || null,
      currency,
      capturedAt: cap.create_time || new Date().toISOString(),
      webhookReceivedAt: new Date().toISOString(),
      transmissionId: headers['paypal-transmission-id'] || null,
    };
    // the money is in from here: point the capture at this order now, so a
    // refund that lands while the keys are being written finds the order and
    // waits for its claim instead of answering "no matching key".
    if (cap.id) await store().setJSON(`cap:${cap.id}`, { keys: [], email, ref, provider: provider.id });
  }

  // crypto: the invoice amount and currency the processor signed must match
  // the server's own price, as paypal's capture does. an invoice made outside
  // checkout must not buy a key at another price.
  const inv = !intent && cryptoInvoice(provider.id, body);
  if (inv) {
    if (Number.isFinite(expected) && expected > 0 && (inv.currency !== 'USD' || !(inv.amount + 0.005 >= expected))) {
      await notify('CRYPTO AMOUNT MISMATCH', [
        `provider: ${provider.id}`, `ref: ${mdSafe(ref)}`,
        `invoice: ${mdSafe(inv.raw ?? 'none')} ${mdSafe(inv.currency)}`, `expected: ${expected} USD`,
        'no key was issued. check the payment in the processor dashboard, then refund or confirm by hand.',
      ], 'error').catch(() => {});
      return { ok: true, ignored: 'amount_mismatch', ref };
    }
    evidence = { ...evidence, amount: inv.raw, currency: inv.currency, paymentId: inv.paymentId, paidCrypto: inv.paid };
  }

  // plan once, save the plan, then write it. a retry reuses the plan.
  if (!intent) {
    // a gift is always its own new key: it never renews, upgrades or lands on
    // a key the recipient already holds, so taking it back touches only it.
    // a purchase renews the buyer's longest-running key for the product, not
    // whichever key the email record shows (a gift moves it to the gift key).
    const gift = Boolean(pending.gift);
    const existing = pending.upgrade ? target : null;
    const accts = await planOrder(email, tier, existing, {
      upgrade: Boolean(pending.upgrade),
      renew: !gift,
      paid: Number.isFinite(expected) && expected > 0 ? expected : undefined,
    });
    // what each record does to its key, read before anything is written.
    const effects = [];
    for (const a of accts) {
      effects.push(payEffect(await liveOf(email, a.key), a));
      a.evidence = [{ ...evidence }, ...(Array.isArray(a.evidence) ? a.evidence : [])].slice(0, 10);
    }
    intent = {
      v: 2, email, tier, ref, provider: provider.id,
      keys: accts.map(a => a.key), accts, effects, pending, evidence,
      committed: false, at: Date.now(),
    };
    await writeIntent(provider.id, ref, intent);
  }

  let accts;
  if (!intent.committed) {
    const refreshed = resumed ? await refreshPlan(intent, provider.id, ref, Number.isFinite(expected) && expected > 0 ? expected : undefined) : false;
    if (refreshed === 'upgrade_lost') {
      await notify('UPGRADE NOT APPLIED', [
        `provider: ${provider.id}`, `ref: ${mdSafe(ref)}`, `buyer: ${maskEmail(email)}`,
        `key: ${maskKey(pending.key)}`,
        'the key was revoked, moved or changed while this payment was finishing. nothing was issued; refund or fix by hand.',
      ], 'error').catch(() => {});
      return { ok: true, ignored: 'upgrade_key_missing', ref };
    }
    if (refreshed) await writeIntent(provider.id, ref, intent);
    for (const a of intent.accts) {
      // a slot an earlier attempt already wrote is left as it is now, and
      // its remaining writes are finished: that attempt may have died
      // between them. commitIssue writes the same thing twice harmlessly.
      const live = resumed ? await liveOf(email, a.key) : null;
      await commitIssue(live && applied(live, a, provider.id, ref) ? live : a);
    }
    intent.committed = true;
    intent.committedAt = Date.now();
    await writeIntent(provider.id, ref, intent);
    accts = await Promise.all(intent.accts.map(async a => (await readKeyRecord(a.key)) || a));
  } else {
    // already written by an earlier attempt: work from the live records so a
    // change made since (a bind, a reset) is not rolled back.
    accts = await Promise.all(intent.accts.map(async a => (await readKeyRecord(a.key)) || a));
  }

  if (intent.evidence?.captureId) {
    await store().setJSON(`cap:${intent.evidence.captureId}`, { keys: intent.keys, effects: intent.effects || null, email, ref, provider: provider.id });
  }

  const job = pending.gift && pending.senderEmail ? { kind: 'gift', senderEmail: pending.senderEmail }
    : pending.upgrade && pending.fromTier ? { kind: 'upgrade', fromTier: pending.fromTier }
    : { kind: 'key' };
  let allEmailed = intent.emailed !== undefined ? Boolean(intent.emailed) : true;
  if (intent.emailed === undefined) {
    for (const acct of accts) {
      // refunded while this payment was being finished: send nothing for it.
      if (acct.revoked) continue;
      const sent = await deliverEmail(acct, job);
      if (sent.emailed) continue;
      allEmailed = false;
      console.error('slate: key email failed', sent.reason, maskEmail(acct.email));
      const queued = await queueEmail(acct, job, sent.reason);
      // a queued email retries by itself; only tell the owner now if it could not be queued
      if (!queued) {
        await notify('KEY EMAIL FAILED', [`buyer: ${maskEmail(acct.email)}`, `key: ${maskKey(acct.key)}`, `reason: ${mdSafe(sent.reason || 'unknown')}`, 'not queued for retry'], 'error').catch(() => {});
      }
    }
    intent.emailed = allEmailed;
    try { await writeIntent(provider.id, ref, intent); } catch (e) { /* worst case a retry mails the key again */ }
  }

  // delivery proof on every key this payment paid for, for dispute defence.
  // read each record again: the buyer may have activated the key while the
  // emails went out, and that bind must not be written over.
  const deliveredAt = new Date().toISOString();
  for (const sent of accts) {
    const acct = (await readKeyRecord(sent.key)) || sent;
    const ev = (acct.evidence || []).find(e => e && e.ref === ref && e.provider === provider.id);
    if (!ev) continue;
    ev.keyDeliveredAt = ev.keyDeliveredAt || deliveredAt;
    ev.emailSent = allEmailed;
    ev.downloadUrl = `${siteUrl()}/.netlify/functions/download?key=${encodeURIComponent(acct.key)}`;
    await saveOrder(acct);
  }

  return { finished: true, intent, accts, allEmailed, pending, email, tier, expected };
}

/* the rest runs after the buyer's address is released: the referral takes
   the referrer's address, and holding two address locks at once could
   deadlock two buyers who referred each other. the payment claim is still
   held, and nothing is marked fulfilled until the referral is settled. */
async function finish(provider, ref, { intent, accts, allEmailed, pending, email, tier, expected }) {
  // referral: reward the referrer once, if a code was used at checkout.
  if (pending.referralCode && !intent.referralDone) {
    let r = null;
    try { r = await redeemReferral(pending.referralCode, email); } catch (e) { console.error('slate: referral redeem error', e && e.message); }
    // the referrer's own payment holds their address: retry the delivery later
    if (r && r.busy) return { busy: true };
    intent.referralDone = true;
    try { await writeIntent(provider.id, ref, intent); } catch (e) { /* the marker below still closes the order */ }
  }

  // a purchase that landed on a key that is already permanent adds nothing,
  // so the owner has to refund it.
  const kept = intent.accts.filter(absorbed);
  if (kept.length) {
    await notify('PAID BUT NOTHING ADDED: key already permanent', [
      `provider: ${provider.id}`, `ref: ${mdSafe(ref)}`, `buyer: ${maskEmail(email)}`,
      `key(s): ${kept.map(a => maskKey(a.key)).join(', ')}`,
      'the buyer already owns this product for good. refund this payment: a refund leaves the permanent key as it is.',
      'for a bundle, refund only that part\'s share: a partial refund changes no key.',
    ], 'error').catch(() => {});
  }

  await markFulfilled(provider.id, ref);
  await dropPending(provider.id, ref);

  /* the buyer role is no longer handed out by searching the server for the
     name typed at checkout: discord's search matches name prefixes, so it gave
     the role to whoever matched first. buyers get it from the verify button in
     discord, which ties the key to the account that clicks it. */
  const discordTag = pending.discord || '';
  const tierDef = TIERS[tier];
  const keyList = accts.map(a => `${maskKey(a.key)} (${TIERS[a.tier]?.product || 'onyx'})`).join('\n');
  await notify(tierDef.bundle ? 'BUNDLE SALE' : pending.upgrade ? 'UPGRADE' : 'SALE', [], 'sale', [
    { name: 'key(s)', value: keyList },
    { name: 'tier', value: tierDef.label },
    { name: 'price', value: `$${Number.isFinite(expected) && expected > 0 ? expected : tierDef.price}` },
    { name: 'buyer', value: maskEmail(email) },
    ...(pending.gift && pending.senderEmail ? [{ name: 'gift from', value: maskEmail(pending.senderEmail) }] : []),
    { name: 'provider', value: provider.id },
    { name: 'email', value: allEmailed ? 'delivered' : 'PARTIAL OR FAILED (queued for retry)' },
    ...(discordTag ? [{ name: 'discord', value: `${mdSafe(discordTag)} (gets the role via the verify button)` }] : []),
    { name: 'admin', value: `[open console](${siteUrl()}/admin)`, inline: false },
  ]).catch(() => {});

  return { ok: true, issued: true, provider: provider.id, emailed: allEmailed, keys: accts.length };
}

/* ---------- refunds, reversals, chargebacks ----------
   paypal sends these once the webhook is subscribed to PAYMENT.CAPTURE.REFUNDED,
   PAYMENT.CAPTURE.REVERSED, CUSTOMER.DISPUTE.CREATED and
   CUSTOMER.DISPUTE.RESOLVED. nowpayments sends
   payment_status "refunded", cryptomus status "refund_paid". what that
   payment added is taken back (see takeBack) and the owner is told; a
   dispute only flags (the owner may win it), and so does a partial refund.
   a dispute decided for the buyer takes the payment back. a revoked key
   stays dead: a later purchase mints a fresh key instead of reviving it. */
// a refund object's capture: its rel=up link, never an order's link.
const captureOfRefund = r => {
  const up = (r.links || []).find(l => l && l.rel === 'up' && /\/payments\/captures\/[^/]+$/.test(String(l.href || '')));
  return up ? String(up.href).split('/').pop() : null;
};

function clawbackOf(providerId, body) {
  if (providerId === 'paypal') {
    const t = body.event_type || '';
    const r = body.resource || {};
    // a reversal's resource is a refund object, like a refund's: r.id is the
    // refund's own id. fall back to r.id only for a capture-shaped resource.
    if (t === 'PAYMENT.CAPTURE.REVERSED') return { kind: 'reversal', captureId: captureOfRefund(r) || r.id || null, orderRef: r.custom_id || null, revoke: true };
    if (t === 'PAYMENT.CAPTURE.REFUNDED') {
      const captureId = captureOfRefund(r);
      const total = r.seller_payable_breakdown?.total_refunded_amount?.value ?? r.amount?.value;
      return { kind: 'refund', captureId, orderRef: r.custom_id || null, refunded: total == null ? null : Number(total), revoke: true };
    }
    if (t === 'CUSTOMER.DISPUTE.CREATED') {
      const tx = (r.disputed_transactions || [])[0] || {};
      return { kind: 'dispute', captureId: tx.seller_transaction_id, revoke: false };
    }
    if (t === 'CUSTOMER.DISPUTE.RESOLVED' && r.dispute_outcome?.outcome_code === 'RESOLVED_BUYER_FAVOUR') {
      const tx = (r.disputed_transactions || [])[0] || {};
      return { kind: 'dispute lost', captureId: tx.seller_transaction_id || null, revoke: true };
    }
    return null;
  }
  if (providerId === 'nowpayments' && body.payment_status === 'refunded') {
    return { kind: 'refund', orderRef: String(body.order_id || ''), revoke: true };
  }
  if (providerId === 'cryptomus' && body.status === 'refund_paid') {
    return { kind: 'refund', orderRef: String(body.order_id || ''), revoke: true };
  }
  return null;
}

async function handleClawback(providerId, c) {
  // a paypal refund often carries no custom_id: the capture index names the
  // order, so the claim below and the intent lookup still work.
  if (!c.orderRef && c.captureId) {
    try {
      const idx = await store().get(`cap:${c.captureId}`, { type: 'json', consistency: 'strong' });
      if (idx && idx.provider === providerId && idx.ref) c.orderRef = String(idx.ref);
    } catch (e) { return json(500, { error: 'store_unavailable' }); }
  }
  // never at the same time as the payment's own fulfilment: a refund read
  // halfway through issuing would miss the keys it is about to write.
  const lockRef = c.orderRef || null;
  if (lockRef && !(await claimPayment(providerId, lockRef))) return json(503, { error: 'busy' });
  try {
    return await clawback(providerId, c);
  } finally {
    if (lockRef) await releaseClaim(providerId, lockRef);
  }
}

/* a refund given by hand or a dispute settled outside paypal: the admin
   console takes one payment back exactly like the webhook does. */
export function undoPayment(providerId, ref) {
  return handleClawback(providerId, { kind: 'manual refund', orderRef: ref, revoke: true });
}

async function clawback(providerId, c) {
  let keys = [];
  let owner = null;
  let effects = null;
  let payAmt = null;
  let onlyThisPayment = false;
  let closed = false;
  try {
    if (c.captureId) {
      const idx = await store().get(`cap:${c.captureId}`, { type: 'json', consistency: 'strong' });
      keys = idx?.keys || [];
      owner = idx?.email || null;
      if (Array.isArray(idx?.effects)) effects = idx.effects;
    }
    if (c.orderRef) {
      const idx = await readIntent(providerId, c.orderRef);
      if (!keys.length) keys = idx?.keys || [];
      owner = owner || idx?.email || null;
      if (!effects && Array.isArray(idx?.effects)) effects = idx.effects;
      // the whole payment's amount, which the per-key evidence (cut to 10) may have lost.
      payAmt = idx?.evidence?.amount ?? null;
      // the money went back before the keys were all written: close the
      // order so a retried payment callback can never issue them now, and
      // touch only the keys this payment had already written.
      const uncommitted = Boolean(idx && Array.isArray(idx.accts) && !idx.committed);
      const open = uncommitted || (!idx && !keys.length);
      // set on every delivery, not only the one that closes the order: a
      // retried refund must still leave alone the keys this payment never wrote.
      onlyThisPayment = uncommitted;
      if (c.revoke && open && !(await alreadyFulfilled(providerId, c.orderRef))) {
        const pend = idx?.pending || await readPending(providerId, c.orderRef);
        const price = Number(pend?.price ?? pend?.priceDiff);
        const part = c.refunded != null && Number.isFinite(price) && c.refunded + 0.005 < price;
        if (!part) {
          await markFulfilled(providerId, c.orderRef);
          await dropPending(providerId, c.orderRef);
          closed = true;
        }
      }
    }
    if (!owner && keys.length) owner = (await readKeyRecord(keys[0]))?.email || null;
  } catch (e) {
    // a store error must not be acked: the processor retries.
    return json(500, { error: 'store_unavailable' });
  }

  // the buyer's address is held while the keys change, like the webhook
  // holds it: a renewal written from a copy read before the revoke would
  // otherwise bring the refunded key back.
  const lockEmail = owner ? normEmail(owner) : null;
  if (lockEmail && !(await claimPayment('email', lockEmail))) return json(503, { error: 'busy' });
  try {
    return await revokeKeys(providerId, c, keys, onlyThisPayment, closed, effects, payAmt);
  } catch (e) {
    console.error('slate webhook: clawback failed', providerId, e && e.message);
    return json(500, { error: 'store_unavailable' });
  } finally {
    if (lockEmail) await releaseClaim('email', lockEmail);
  }
}

async function revokeKeys(providerId, c, keys, onlyThisPayment, closed, effects = null, payAmt = null) {
  const done = [];
  const manual = [];
  let partial = false;
  const mark = `${providerId}:${c.orderRef}`;
  for (const key of keys) {
    // a read error throws: answering 200 on a key that could not be read
    // would leave a refunded key working.
    const acct = await readKeyRecord(key);
    if (!acct) continue;
    if (onlyThisPayment && !(acct.evidence || []).some(e => e && e.ref === c.orderRef && e.provider === providerId)) continue;
    let revoke = c.revoke;
    if (revoke && c.kind === 'refund' && c.refunded != null && c.captureId) {
      // a partial refund (goodwill credit) flags the key instead of killing it.
      const ev = (acct.evidence || []).find(e => e && e.captureId === c.captureId);
      const paidAmt = Number(payAmt ?? ev?.amount);
      if (Number.isFinite(paidAmt) && c.refunded + 0.005 < paidAmt) { revoke = false; partial = true; }
    }
    if (revoke) {
      const undone = Array.isArray(acct.undone) ? acct.undone : [];
      // a retried refund: this payment was already taken back on this key.
      if (c.orderRef && undone.includes(mark)) { done.push(`${maskKey(key)} (already done)`); continue; }
      const eff = effects ? (effects.find(x => x && x.key === key) || { kind: 'unknown' }) : null;
      const how = takeBack(acct, eff, providerId, c.orderRef);
      if (how === 'revoke') {
        if (!acct.revoked) {
          const roleId = process.env.DISCORD_VERIFIED_ROLE_ID || '';
          // the same discord account may hold another live key: keep the role then.
          // read before the revoke is saved: a store error throws here and the
          // retry does the whole key again, role included.
          const other = acct.discordId && roleId
            && (await keysFor(acct.email)).some(o => o.key !== acct.key && o.discordId === acct.discordId && isActive(o));
          acct.revoked = true;
          acct.revokedAt = Date.now();
          acct.revokedReason = c.kind;
          if (c.orderRef) acct.undone = [...undone, mark].slice(-20);
          touch(acct, 'revoked', `${providerId} ${c.kind}`);
          await saveOrder(acct);
          if (acct.discordId && roleId && !other) await removeRole(acct.discordId, roleId).catch(() => {});
        }
      } else if (how === 'manual') {
        touch(acct, 'flagged', `${providerId} ${c.kind}: key had other payments, adjust by hand`);
        await saveOrder(acct);
        manual.push(maskKey(key));
      } else {
        // shortened, reverted or nothing: the key keeps what it had before this payment.
        if (c.orderRef) acct.undone = [...undone, mark].slice(-20);
        touch(acct, 'refund-undo', `${providerId} ${c.kind}: ${how === 'nothing' ? 'nothing to take back' : how}`);
        await saveOrder(acct);
      }
      done.push(`${maskKey(key)} ${how === 'revoke' ? 'revoked' : how === 'nothing' ? 'left as it was' : how}`);
    } else {
      touch(acct, 'flagged', `${providerId} ${partial ? 'partial refund' : `${c.kind} opened`}`);
      await saveOrder(acct);
      done.push(maskKey(key));
    }
  }

  const verb = c.revoke && !partial ? 'taken back' : 'flagged';
  await notify(`PAYMENT ${c.kind.toUpperCase()}${partial ? ' (PARTIAL)' : ''}`, [
    `provider: ${providerId}`,
    done.length
      ? `${verb}: ${done.join(', ')}`
      : `no matching key found automatically (ref ${mdSafe(c.captureId || c.orderRef || 'none')}). check the admin console.`,
    manual.length ? `check by hand, nothing changed: ${manual.join(', ')}` : '',
    closed ? 'the order was not finished yet; it is now closed and will not issue a key.' : '',
    c.kind === 'dispute' ? 'answer the dispute with the evidence saved on the order.' : '',
  ], 'error').catch(() => {});

  return json(200, { ok: true, clawback: c.kind, keys: done.length });
}

// v1 handler shim loses the blob context; serve() runs it as a v2 function.
export default serve(handle);
