// POST /payment-webhook
// one door for every processor (paypal, payop, nowpayments, cryptomus).
// the provider is named by the `x-slate-provider` header, a ?p= query param,
// or inferred from the body. each signature is checked with that provider's
// own scheme before anything is issued.
import {
  TIERS, maskKey, json, getOrder, getOrderByKey, issueKey, sendKeyEmail, takePending, normEmail, notify, siteUrl,
  alreadyFulfilled, markFulfilled, saveOrder, touch, giftEmail, upgradeEmail, sendEmail,
} from '../lib/core.mjs';
import { providerById, available, PROVIDERS } from '../lib/payments.mjs';
import { searchMembers, assignRole } from '../lib/discord.mjs';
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
    notify('WEBHOOK ERROR: verify failed', [`provider: ${provider.id}`, `error: ${verifyError.message}`], 'error').catch(() => {});
    return json(500, { error: 'verify_failed' });
  }
  if (!valid) {
    console.error('slate webhook: bad signature from', provider.id);
    notify('WEBHOOK ERROR: bad signature', [`provider: ${provider.id}`], 'error').catch(() => {});
    return json(400, { error: 'bad_signature' });
  }

  let body;
  try { body = JSON.parse(raw); } catch (e) { return json(400, { error: 'bad_json' }); }

  // always answer 200 to a verified callback the processor may retry, even if we ignore it
  if (!paid(provider.id, body)) return json(200, { ok: true, ignored: 'not_paid' });

  // paypal: capture the approved order before issuing the key
  let captureEvidence = null;
  if (provider.id === 'paypal' && body.resource?.id) {
    try {
      const capture = await provider.capture(body.resource.id);
      if (capture.status !== 'COMPLETED') {
        console.error('slate webhook: paypal capture not completed', capture.status);
        notify('WEBHOOK ERROR: PayPal capture incomplete', [`status: ${capture.status}`, `order: ${body.resource.id}`], 'error').catch(() => {});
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
      notify('WEBHOOK ERROR: PayPal capture failed', [`error: ${e && e.message}`, `order: ${body.resource?.id || 'unknown'}`], 'error').catch(() => {});
      return json(500, { error: 'capture_failed' });
    }
  }

  const ref = refOf(provider.id, body);
  const pending = ref ? await takePending(provider.id, ref) : null;

  // duplicate delivery: the pending record is one-shot. a null read on a
  // reference we have already fulfilled is a retry or a replay, not a first
  // sale, so answer 200 without re-issuing the key or re-clocking the licence.
  if (ref && !pending && await alreadyFulfilled(provider.id, ref)) {
    return json(200, { ok: true, ignored: 'duplicate', ref });
  }

  const email = normEmail(pending?.email);
  const tier = pending?.tier;

  if (!email || !TIERS[tier]) {
    console.error('slate webhook: no pending order for', provider.id, ref);
    notify('WEBHOOK WARNING: unknown order', [`provider: ${provider.id}`, `ref: ${ref || 'none'}`], 'error').catch(() => {});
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
    const existing = await getOrder(email);
    const acct = await issueKey(email, tier, existing);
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

  let allEmailed = true;
  for (const acct of issuedAccounts) {
    let sent;
    if (pending?.gift && pending?.senderEmail) {
      const { subject, text, html } = giftEmail(acct, pending.senderEmail);
      sent = await sendEmail(acct.email, subject, text, html);
    } else if (pending?.upgrade && pending?.fromTier) {
      const { subject, text, html } = upgradeEmail(acct, pending.fromTier);
      sent = await sendEmail(acct.email, subject, text, html);
    } else {
      sent = await sendKeyEmail(acct);
    }
    if (!sent.emailed) {
      allEmailed = false;
      console.error('slate: key email failed', sent.reason, acct.email);
      notify('KEY EMAIL FAILED', [`buyer: ${acct.email}`, `key: ${maskKey(acct.key)}`, `reason: ${sent.reason || 'unknown'}`], 'error').catch(() => {});
    }
  }

  // finalize evidence with delivery proof
  evidence.keyDeliveredAt = new Date().toISOString();
  evidence.emailSent = allEmailed;
  evidence.downloadUrl = `${siteUrl()}/.netlify/functions/download?key=${encodeURIComponent(primaryAcct.key)}`;
  await saveOrder(primaryAcct);

  // try to assign verified buyer role if a discord username was provided at checkout
  const discordTag = pending?.discord || '';
  const verifiedRole = process.env.DISCORD_VERIFIED_ROLE_ID || '';
  let roleAssigned = false;
  if (discordTag && verifiedRole) {
    try {
      const members = await searchMembers(discordTag, 1);
      if (members && members.length && members[0].user) {
        await assignRole(members[0].user.id, verifiedRole);
        roleAssigned = true;
      }
    } catch (e) {
      console.error('slate: discord role assignment failed', e && e.message);
    }
  }

  // referral: reward the referrer if a code was used at checkout
  if (pending?.referralCode) {
    redeemReferral(pending.referralCode, email).catch(e =>
      console.error('slate: referral redeem error', e && e.message)
    );
  }

  const keyList = issuedAccounts.map(a => `${maskKey(a.key)} (${TIERS[a.tier]?.product || 'onyx'})`).join('\n');
  notify(isBundle ? 'BUNDLE SALE' : 'SALE', [], 'sale', [
    { name: 'key(s)', value: keyList },
    { name: 'tier', value: TIERS[tier].label },
    { name: 'price', value: `$${TIERS[tier].price}` },
    { name: 'buyer', value: primaryAcct.email },
    { name: 'provider', value: provider.id },
    { name: 'email', value: allEmailed ? 'delivered' : 'PARTIAL OR FAILED' },
    ...(discordTag ? [{ name: 'discord', value: `${discordTag}${roleAssigned ? ' (role assigned)' : ' (not found in server)'}` }] : []),
    { name: 'admin', value: `[open console](${siteUrl()}/admin)`, inline: false },
  ]).catch(() => {});

  return json(200, { ok: true, issued: true, provider: provider.id, emailed: allEmailed, keys: issuedAccounts.length });
};

// v1 handler shim loses the blob context; serve() runs it as a v2 function.
import { serve } from '../lib/core.mjs';
export default serve(handle);
