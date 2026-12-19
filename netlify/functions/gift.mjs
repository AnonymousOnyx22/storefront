// POST /gift { senderEmail, recipientEmail, tier, provider?, tos? }
// gift key flow: buy a key for someone else. the sender pays, the recipient gets the key email.
import {
  sellableTier, canonEmail, json, readBody, badJson, isEmail, normEmail, limited, putPending, originOf, clientIp,
} from '../lib/core.mjs';
import { chooseProvider } from '../lib/payments.mjs';
import { tosRecord } from './checkout.mjs';

const handle = async event => {
  if (event.httpMethod !== 'POST') return json(405, { error: 'method_not_allowed' });
  if (badJson(event)) return json(400, { error: 'bad_json' });

  const body = readBody(event);
  const sender = normEmail(body.senderEmail);
  const recipient = normEmail(body.recipientEmail);
  const tier = body.tier;

  if (!isEmail(sender)) return json(400, { error: 'invalid_sender_email' });
  if (!isEmail(recipient)) return json(400, { error: 'invalid_recipient_email' });
  if (canonEmail(sender) === canonEmail(recipient)) return json(400, { error: 'cannot_gift_self' });
  // same on-sale list as checkout: flint and bundles only with FLINT_ON_SALE=1.
  const tierDef = sellableTier(tier);
  if (!tierDef) return json(400, { error: 'bad_tier' });
  const ip = clientIp(event);
  if (await limited(`gift:ip:${ip}`, 20, 600_000)) return json(429, { error: 'rate_limited' });
  if (await limited(`gift:${sender}:${ip}`, 10)) return json(429, { error: 'rate_limited' });
  // nothing reaches the recipient until a gift is paid, so this cap is per
  // caller: on the address alone anyone could block gifts to it.
  if (await limited(`gift:to:${canonEmail(recipient)}:${ip}`, 5, 3_600_000)) return json(429, { error: 'rate_limited' });
  // the sender address goes to the processor, which may mail it. past this
  // cap the invoice is still made, without the address.
  const mailSender = !(await limited(`gift:from:${canonEmail(sender)}`, 10, 3_600_000));

  const provider = chooseProvider(body.provider);
  if (body.provider && !provider) return json(409, { error: 'provider_unavailable' });
  if (!tosRecord(event, body)) return json(400, { error: 'tos_required' });
  if (!provider) return json(503, { error: 'no_payment' });

  const isCrypto = provider.id === 'nowpayments' || provider.id === 'cryptomus';
  const basePrice = tierDef.price;
  const price = isCrypto ? Math.round(basePrice * 0.95 * 100) / 100 : basePrice;

  // the payer is the sender, so receipts and any dispute go to them. the key
  // still goes to the recipient (pending.email).
  let session;
  try {
    session = await provider.create({ tier, email: mailSender ? sender : undefined, origin: originOf(event), price });
    const pending = {
      email: recipient,
      tier,
      price,
      gift: true,
      senderEmail: sender,
      cryptoDiscount: isCrypto || undefined,
    };
    if (session.paypalOrderId) pending.paypalOrderId = session.paypalOrderId;
    const tos = tosRecord(event, body);
    if (tos) pending.tos = tos;
    await putPending(provider.id, session.id, pending);
  } catch (e) {
    console.error('slate gift:', provider.id, e && e.message);
    return json(502, { error: 'payment_failed', provider: provider.id });
  }

  return json(200, { ok: true, url: session.url, provider: provider.id, ref: session.id, price });
};

import { serve } from '../lib/core.mjs';
export default serve(handle, { browser: true });
