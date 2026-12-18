// POST /gift { senderEmail, recipientEmail, tier, provider? }
// gift key flow: buy a key for someone else. the sender pays, the recipient gets the key email.
import {
  sellableTier, canonEmail, json, readBody, isEmail, normEmail, limited, putPending, originOf, clientIp,
} from '../lib/core.mjs';
import { chooseProvider } from '../lib/payments.mjs';

const handle = async event => {
  if (event.httpMethod !== 'POST') return json(405, { error: 'method_not_allowed' });

  const body = readBody(event);
  const sender = normEmail(body.senderEmail);
  const recipient = normEmail(body.recipientEmail);
  const tier = body.tier;

  if (!isEmail(sender)) return json(400, { error: 'invalid_sender_email' });
  if (!isEmail(recipient)) return json(400, { error: 'invalid_recipient_email' });
  if (canonEmail(sender) === canonEmail(recipient)) return json(400, { error: 'cannot_gift_self' });
  const tierDef = sellableTier(tier);
  if (!tierDef) return json(400, { error: 'bad_tier' });
  if (await limited(`gift:${sender}`, 10)) return json(429, { error: 'rate_limited' });
  if (await limited(`gift:ip:${clientIp(event)}`, 20, 600_000)) return json(429, { error: 'rate_limited' });
  if (await limited(`gift:to:${canonEmail(recipient)}`, 5, 3_600_000)) return json(429, { error: 'rate_limited' });

  const provider = chooseProvider(body.provider);
  if (!provider) return json(503, { error: 'no_payment' });

  const isCrypto = provider.id === 'nowpayments' || provider.id === 'cryptomus';
  const basePrice = tierDef.price;
  const price = isCrypto ? Math.round(basePrice * 0.95 * 100) / 100 : basePrice;

  // the payer is the sender, so receipts and any dispute go to them. the key
  // still goes to the recipient (pending.email).
  let session;
  try {
    session = await provider.create({ tier, email: sender, origin: originOf(event), price });
    await putPending(provider.id, session.id, {
      email: recipient,
      tier,
      gift: true,
      senderEmail: sender,
      cryptoDiscount: isCrypto || undefined,
    });
  } catch (e) {
    console.error('slate gift:', provider.id, e && e.message);
    return json(502, { error: 'payment_failed', provider: provider.id });
  }

  return json(200, { ok: true, url: session.url, provider: provider.id, ref: session.id, price });
};

import { serve } from '../lib/core.mjs';
export default serve(handle);
