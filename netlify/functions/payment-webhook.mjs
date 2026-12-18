// POST /payment-webhook
// one door for every processor (paypal, payop, nowpayments, cryptomus).
// the provider is named by the `x-slate-provider` header, a ?p= query param,
// or inferred from the body. each signature is checked with that provider's
// own scheme before anything is issued.
import {
  TIERS, maskKey, json, getOrder, getOrderByKey, issueKey, sendKeyEmail, peekPending, dropPending, claimPayment, normEmail, notify, siteUrl,
  alreadyFulfilled, markFulfilled, saveOrder, touch, deliverEmail, queueEmail,
  store, limited, mdSafe,
} from '../lib/core.mjs';
import { providerById, available, PROVIDERS } from '../lib/payments.mjs';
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
  paypal: ['CHECKOUT.ORDER.APPROVED'],
};

function inferProvider(headers, q, raw) {
  const named = q.p || headers['x-slate-provider'];
  if (named) return providerById(String(named).toLowerCase());
  if (headers['x-nowpayments-sig']) return providerById('nowpayments');
  if (headers['signature']) return providerById('payop');
  if (headers['sign']) return providerById('cryptomus');
  if (headers['paypal-transmission-id']) return providerById('paypal');
  return available()[0] || null;
}


function paid(providerId, body) {
  if (providerId === 'paypal') {
    const eventType = body.event_type || '';
    return PAID.paypal.includes(eventType);
  }
  const status = body.payment_status || body.status;
  const ok = PAID[providerId] || ['paid', 'success', 'completed'];
  return ok.includes(status);
}

function refOf(providerId, body) {
  if (providerId === 'payop') return body.order?.identifier || body.order?.id || body.identifier || null;
  if (providerId === 'paypal') {
    const units = body.resource?.purchase_units || [];
    return units[0]?.reference_id || null;
  }
  return body.order_id || body.orderId || body.order?.id || body.uuid || null;
}

const handle = async event => {
  if (event.httpMethod !== 'POST') return json(405, { error: 'method_not_allowed' });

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
    await notify('WEBHOOK ERROR: verify failed', [`provider: ${provider.id}`, `error: ${verifyError.message}`], 'error').catch(() => {});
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

  // money taken back: revoke the key it paid for.
  const clawback = clawbackOf(provider.id, body);
  if (clawback) return handleClawback(provider.id, clawback, body);

  // underpaid crypto: never issue, but tell the owner so it can be settled by hand.
  if (provider.id === 'nowpayments' && (body.payment_status === 'partially_paid')) {
    const r = String(body.order_id || '');
    if (!(await limited(`partial:${r}`, 1, 86_400_000))) {
      await notify('UNDERPAID CRYPTO ORDER', [
        `order: ${mdSafe(r)}`,
        `paid: ${mdSafe(body.actually_paid)} ${mdSafe(body.pay_currency || '')} of ${mdSafe(body.pay_amount)}`,
        'no key issued. refund the difference or ask the buyer to pay the rest.',
      ], 'error').catch(() => {});
    }
    return json(200, { ok: true, ignored: 'partially_paid' });
  }

  // always answer 200 to a verified callback the processor may retry, even if we ignore it
  if (!paid(provider.id, body)) return json(200, { ok: true, ignored: 'not_paid' });

  // a reference already fulfilled is a retry or a replay: answer 200 before
  // capturing or issuing anything. a delivery that loses the claim to a
  // parallel one gets 503 so the processor tries again after it finishes.
  const ref = refOf(provider.id, body);
  if (ref && await alreadyFulfilled(provider.id, ref)) {
    return json(200, { ok: true, ignored: 'duplicate', ref });
  }
  if (ref && !(await claimPayment(provider.id, ref))) {
    return json(503, { error: 'busy', ref });
  }

  // paypal: capture the approved order before issuing the key
  let captureEvidence = null;
  if (provider.id === 'paypal' && body.resource?.id) {
    try {
      const capture = await provider.capture(body.resource.id);
      if (capture.status !== 'COMPLETED') {
        console.error('slate webhook: paypal capture not completed', capture.status);
        await notify('WEBHOOK ERROR: PayPal capture incomplete', [`status: ${capture.status}`, `order: ${body.resource.id}`], 'error').catch(() => {});
        return json(200, { ok: true, ignored: 'capture_incomplete', status: capture.status });
      }
      const cap = capture.purchase_units?.[0]?.payments?.captures?.[0];
      captureEvidence = {
        captureId: cap?.id || body.resource.id,
        paypalOrderId: body.resource.id,
        payerEmail: capture.payer?.email_address || null,
        payerId: capture.payer?.payer_id || null,
        amount: cap?.amount?.value || null,
        currency: cap?.amount?.currency_code || null,
        capturedAt: cap?.create_time || new Date().toISOString(),
        webhookReceivedAt: new Date().toISOString(),
        transmissionId: headers['paypal-transmission-id'] || null,
      };
    } catch (e) {
      console.error('slate webhook: paypal capture failed', e && e.message);
      await notify('WEBHOOK ERROR: PayPal capture failed', [`error: ${e && e.message}`, `order: ${body.resource?.id || 'unknown'}`], 'error').catch(() => {});
      return json(500, { error: 'capture_failed' });
    }
  }

  const pending = ref ? await peekPending(provider.id, ref) : null;

  const email = normEmail(pending?.email);
  const tier = pending?.tier;

  if (!email || !TIERS[tier]) {
    console.error('slate webhook: no pending order for', provider.id, ref);
    await notify('WEBHOOK WARNING: unknown order', [`provider: ${provider.id}`, `ref: ${ref || 'none'}`], 'error').catch(() => {});
    return json(200, { ok: true, ignored: 'unknown_order', ref });
  }

  // bundle handling: issue multiple keys for combo tiers
  const tierDef = TIERS[tier];
  const isBundle = tierDef && tierDef.bundle;
  const issuedAccounts = [];

  if (isBundle) {
    for (const subTier of tierDef.bundle) {
      const acct = await issueKey(email, subTier, null);
      issuedAccounts.push(acct);
    }
  } else {
    // an upgrade changes the exact key it was bought for.
    let existing = null;
    if (pending?.upgrade && pending?.key) {
      const byKey = await getOrderByKey(pending.key);
      if (byKey && normEmail(byKey.email) === email) existing = byKey;
    }
    if (!existing) existing = await getOrder(email);
    const acct = await issueKey(email, tier, existing, { upgrade: Boolean(pending?.upgrade) });
    issuedAccounts.push(acct);
  }

  const primaryAcct = issuedAccounts[0];

  // evidence logging: store payment proof and delivery timestamps for dispute defense
  const evidence = {
    provider: provider.id,
    ref,
    paidAt: new Date().toISOString(),
    ...(captureEvidence || {}),
  };
  primaryAcct.evidence = Array.isArray(primaryAcct.evidence) ? primaryAcct.evidence : [];
  primaryAcct.evidence.unshift(evidence);
  primaryAcct.evidence = primaryAcct.evidence.slice(0, 10);

  // stamp before the side effects so a retry after a lost response is a no-op.
  await markFulfilled(provider.id, ref);
  await dropPending(provider.id, ref);
  try {
    await store().setJSON(`paidref:${provider.id}:${ref}`, { keys: issuedAccounts.map(a => a.key), email });
  } catch (e) { console.error('slate: payment index failed', e && e.message); }
  if (captureEvidence?.captureId) {
    try {
      await store().setJSON(`cap:${captureEvidence.captureId}`, { keys: issuedAccounts.map(a => a.key), email });
    } catch (e) { console.error('slate: capture index failed', e && e.message); }
  }

  let allEmailed = true;
  for (const acct of issuedAccounts) {
    const job = pending?.gift && pending?.senderEmail ? { kind: 'gift', senderEmail: pending.senderEmail }
      : pending?.upgrade && pending?.fromTier ? { kind: 'upgrade', fromTier: pending.fromTier }
      : { kind: 'key' };
    const sent = await deliverEmail(acct, job);
    if (!sent.emailed) {
      allEmailed = false;
      console.error('slate: key email failed', sent.reason, acct.email);
      const queued = await queueEmail(acct, job, sent.reason);
      // a queued email retries by itself; only tell the owner now if it could not be queued
      if (!queued) {
        await notify('KEY EMAIL FAILED', [`buyer: ${acct.email}`, `key: ${maskKey(acct.key)}`, `reason: ${sent.reason || 'unknown'}`, 'not queued for retry'], 'error').catch(() => {});
      }
    }
  }

  // finalize evidence with delivery proof
  evidence.keyDeliveredAt = new Date().toISOString();
  evidence.emailSent = allEmailed;
  evidence.downloadUrl = `${siteUrl()}/.netlify/functions/download?key=${encodeURIComponent(primaryAcct.key)}`;
  await saveOrder(primaryAcct);

  /* the buyer role is no longer handed out by searching the server for the
     name typed at checkout: discord's search matches name prefixes, so it gave
     the role to whoever matched first. buyers get it from the verify button in
     discord, which ties the key to the account that clicks it. */
  const discordTag = pending?.discord || '';

  // referral: reward the referrer if a code was used at checkout
  if (pending?.referralCode) {
    await redeemReferral(pending.referralCode, email).catch(e =>
      console.error('slate: referral redeem error', e && e.message)
    );
  }

  const keyList = issuedAccounts.map(a => `${maskKey(a.key)} (${TIERS[a.tier]?.product || 'onyx'})`).join('\n');
  await notify(isBundle ? 'BUNDLE SALE' : 'SALE', [], 'sale', [
    { name: 'key(s)', value: keyList },
    { name: 'tier', value: TIERS[tier].label },
    { name: 'price', value: `$${TIERS[tier].price}` },
    { name: 'buyer', value: primaryAcct.email },
    { name: 'provider', value: provider.id },
    { name: 'email', value: allEmailed ? 'delivered' : 'PARTIAL OR FAILED' },
    ...(discordTag ? [{ name: 'discord', value: `${mdSafe(discordTag)} (gets the role via the verify button)` }] : []),
    { name: 'admin', value: `[open console](${siteUrl()}/admin)`, inline: false },
  ]).catch(() => {});

  return json(200, { ok: true, issued: true, provider: provider.id, emailed: allEmailed, keys: issuedAccounts.length });
};

/* ---------- refunds, reversals, chargebacks ----------
   paypal sends these once the webhook is subscribed to PAYMENT.CAPTURE.REFUNDED,
   PAYMENT.CAPTURE.REVERSED and CUSTOMER.DISPUTE.CREATED. nowpayments sends
   payment_status "refunded". the key that money paid for is revoked and the
   owner is told; a dispute only flags (the owner may win it), a refund or
   reversal revokes. */
function clawbackOf(providerId, body) {
  if (providerId === 'paypal') {
    const t = body.event_type || '';
    const r = body.resource || {};
    if (t === 'PAYMENT.CAPTURE.REVERSED') return { kind: 'reversal', captureId: r.id, revoke: true };
    if (t === 'PAYMENT.CAPTURE.REFUNDED') {
      const up = (r.links || []).find(l => l.rel === 'up');
      const captureId = up?.href ? up.href.split('/').pop() : null;
      return { kind: 'refund', captureId, revoke: true };
    }
    if (t === 'CUSTOMER.DISPUTE.CREATED') {
      const tx = (r.disputed_transactions || [])[0] || {};
      return { kind: 'dispute', captureId: tx.seller_transaction_id, revoke: false };
    }
    return null;
  }
  if (providerId === 'nowpayments' && body.payment_status === 'refunded') {
    return { kind: 'refund', orderRef: String(body.order_id || ''), revoke: true };
  }
  return null;
}

async function handleClawback(providerId, c, body) {
  let keys = [];
  try {
    if (c.captureId) {
      const idx = await store().get(`cap:${c.captureId}`, { type: 'json' });
      keys = idx?.keys || [];
    } else if (c.orderRef) {
      const idx = await store().get(`paidref:${providerId}:${c.orderRef}`, { type: 'json' });
      keys = idx?.keys || [];
    }
  } catch (e) { /* fall through to the owner alert */ }

  const done = [];
  for (const key of keys) {
    const acct = await getOrderByKey(key);
    if (!acct) continue;
    if (c.revoke && !acct.revoked) {
      acct.revoked = true;
      acct.revokedAt = Date.now();
      touch(acct, 'revoked', `${providerId} ${c.kind}`);
      await saveOrder(acct);
      const roleId = process.env.DISCORD_VERIFIED_ROLE_ID || '';
      if (acct.discordId && roleId) removeRole(acct.discordId, roleId).catch(() => {});
    } else {
      touch(acct, 'flagged', `${providerId} ${c.kind} opened`);
      await saveOrder(acct);
    }
    done.push(maskKey(key));
  }

  await notify(`PAYMENT ${c.kind.toUpperCase()}`, [
    `provider: ${providerId}`,
    done.length
      ? `${c.revoke ? 'revoked' : 'flagged'}: ${done.join(', ')}`
      : `no matching key found automatically (ref ${mdSafe(c.captureId || c.orderRef || 'none')}). check the admin console.`,
    c.kind === 'dispute' ? 'answer the dispute with the evidence saved on the order.' : '',
  ], 'error').catch(() => {});

  return json(200, { ok: true, clawback: c.kind, keys: done.length });
}

// v1 handler shim loses the blob context; serve() runs it as a v2 function.
import { serve } from '../lib/core.mjs';
export default serve(handle);
