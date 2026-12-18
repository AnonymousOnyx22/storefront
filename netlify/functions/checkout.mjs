// POST /checkout { tier, email, provider? }
// GET  /checkout                      -> which processors are live and what they take
//
// the processor is picked by env, not by code. wire any one of paypal,
// payop (cards + local rails), nowpayments or cryptomus (crypto),
// and checkout starts using it.
import {
  sellableTier, json, readBody, isEmail, normEmail, getOrder, issueKey,
  sendKeyEmail, originOf, limited, putPending, rlHeaders, clientIp,
} from '../lib/core.mjs';
import { available, chooseProvider, methodList } from '../lib/payments.mjs';

const PURCHASES_DISABLED = false;

const handle = async event => {
  if (PURCHASES_DISABLED) {
    return json(503, { error: 'All products are currently in development. Purchases are not available.' });
  }

  if (event.httpMethod === 'GET') {
    return json(200, {
      ok: true,
      live: available().map(p => p.id),
      methods: methodList(),
    });
  }
  if (event.httpMethod !== 'POST') return json(405, { error: 'method_not_allowed' });

  const body = readBody(event);
  const tier = body.tier;
  const email = normEmail(body.email);
  // discord usernames: 2-32 of a-z 0-9 . _ (anything else is dropped, not stored)
  const discordRaw = String(body.discord || '').trim().toLowerCase().replace(/^@/, '');
  const discord = /^[a-z0-9._]{2,32}$/.test(discordRaw) ? discordRaw : '';

  const tierDef = sellableTier(tier);
  if (!tierDef) return json(400, { error: 'bad_tier' });
  if (!isEmail(email)) return json(400, { error: 'invalid_email' });
  if (await limited(`checkout:${email}`)) return json(429, { error: 'rate_limited' }, rlHeaders(12, 0, 60));
  if (await limited(`checkout:ip:${clientIp(event)}`, 20, 600_000)) return json(429, { error: 'rate_limited' }, rlHeaders(20, 0, 600));

  const provider = chooseProvider(body.provider);

  if (provider) {
    try {
      const isCrypto = provider.id === 'nowpayments' || provider.id === 'cryptomus';
      const basePrice = tierDef.price;
      const price = isCrypto ? Math.round(basePrice * 0.95 * 100) / 100 : basePrice;
      const session = await provider.create({ tier, email, origin: originOf(event), price });
      const pending = { email, tier };
      if (discord) pending.discord = discord;
      if (isCrypto) pending.cryptoDiscount = true;
      const refCode = String(body.referral || '').trim().toUpperCase();
      if (/^[A-Z0-9]{4,16}$/.test(refCode)) pending.referralCode = refCode;
      if (session.paypalOrderId) pending.paypalOrderId = session.paypalOrderId;
      await putPending(provider.id, session.id, pending);

      return json(200, { ok: true, url: session.url, provider: provider.id, ref: session.id, price });
    } catch (e) {
      console.error('slate checkout:', provider.id, e && e.message);
      return json(502, { error: 'payment_failed', provider: provider.id });
    }
  }

  // nothing wired up: refuse, unless this is a non-production test deploy
  const isDemo = process.env.SLATE_DEMO === '1'
    && process.env.CONTEXT !== 'production';
  if (!isDemo) return json(503, { error: 'no_payment' });

  const existing = await getOrder(email);
  const acct = await issueKey(email, tier, existing);
  const sent = await sendKeyEmail(acct);
  return json(200, {
    ok: true,
    demo: true,
    emailed: sent.emailed,
    key: sent.emailed ? undefined : acct.key,
  });
};

// v1 handler shim loses the blob context; serve() runs it as a v2 function.
import { serve } from '../lib/core.mjs';
export default serve(handle);
