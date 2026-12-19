// POST /checkout { tier, email, provider?, discord?, referral?, tos? }
// GET  /checkout                      -> which processors are live and what they take
//
// the processor is picked by env, not by code. wire any one of paypal,
// payop (cards + local rails), nowpayments or cryptomus (crypto),
// and checkout starts using it.
import {
  sellableTier, json, readBody, badJson, isEmail, normEmail, issueOrder,
  sendKeyEmail, originOf, limited, putPending, rlHeaders, clientIp, hashTag,
} from '../lib/core.mjs';
import { available, chooseProvider, methodList } from '../lib/payments.mjs';

const PURCHASES_DISABLED = false;

/* the free demo key path only ever runs on a local `netlify dev`. CONTEXT is
   set to dev there; production, previews, branch deploys or a missing
   CONTEXT all refuse, so a stray SLATE_DEMO=1 can never hand out keys. */
export const demoAllowed = (env = process.env) =>
  env.SLATE_DEMO === '1' && (env.CONTEXT === 'dev' || env.CONTEXT === 'local');

/* proof for a dispute that the buyer ticked the terms box: when, from what
   browser, and a keyed hash of the address (not the address itself). the
   owner can hash a disputed ip with IP_HASH_SALT to compare. v2 is keyed;
   v1 records were a plain sha256. */
export function tosRecord(event, body) {
  if (body.tos !== true && body.tosAccepted !== true) return null;
  const h = event.headers || {};
  return {
    at: Date.now(),
    ua: String(h['user-agent'] || '').slice(0, 200),
    ipHash: hashTag(`slate-tos:${clientIp(event)}`, 16),
    ipHashV: 2,
  };
}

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
  if (badJson(event)) return json(400, { error: 'bad_json' });

  const body = readBody(event);
  const tier = body.tier;
  const email = normEmail(body.email);
  // discord usernames: 2-32 of a-z 0-9 . _ (anything else is dropped, not stored)
  const discordRaw = String(body.discord || '').trim().toLowerCase().replace(/^@/, '');
  const discord = /^[a-z0-9._]{2,32}$/.test(discordRaw) ? discordRaw : '';

  // server-side on-sale list: retired tiers, and flint and bundles unless
  // FLINT_ON_SALE=1, are refused whatever the page sends.
  const tierDef = sellableTier(tier);
  if (!tierDef) return json(400, { error: 'bad_tier' });
  if (!isEmail(email)) return json(400, { error: 'invalid_email' });
  // the page makes the buyer tick the terms box; an old cached page or a
  // direct call without it is refused before any invoice exists.
  if (!tosRecord(event, body)) return json(400, { error: 'tos_required' });
  const ip = clientIp(event);
  if (await limited(`checkout:ip:${ip}`, 20, 600_000)) return json(429, { error: 'rate_limited' }, rlHeaders(20, 0, 600));
  if (await limited(`checkout:${email}:${ip}`)) return json(429, { error: 'rate_limited' }, rlHeaders(12, 0, 60));
  // every checkout makes an invoice that may mail the address. past this cap
  // the invoice is still made, without the address, so strangers can neither
  // flood the inbox through the processor nor lock the buyer out.
  const mailBuyer = !(await limited(`checkout:${email}`, 30, 600_000));

  const provider = chooseProvider(body.provider);
  if (body.provider && !provider) return json(409, { error: 'provider_unavailable' });

  if (provider) {
    try {
      const isCrypto = provider.id === 'nowpayments' || provider.id === 'cryptomus';
      const basePrice = tierDef.price;
      const price = isCrypto ? Math.round(basePrice * 0.95 * 100) / 100 : basePrice;
      const session = await provider.create({ tier, email: mailBuyer ? email : undefined, origin: originOf(event), price });
      const pending = { email, tier, price };
      if (discord) pending.discord = discord;
      if (isCrypto) pending.cryptoDiscount = true;
      const refCode = String(body.referral || '').trim().toUpperCase();
      if (/^[A-Z0-9]{4,16}$/.test(refCode)) pending.referralCode = refCode;
      if (session.paypalOrderId) pending.paypalOrderId = session.paypalOrderId;
      const tos = tosRecord(event, body);
      if (tos) pending.tos = tos;
      await putPending(provider.id, session.id, pending);

      return json(200, { ok: true, url: session.url, provider: provider.id, ref: session.id, price });
    } catch (e) {
      console.error('slate checkout:', provider.id, e && e.message);
      return json(502, { error: 'payment_failed', provider: provider.id });
    }
  }

  // nothing wired up: refuse, unless this is a local dev run with demo on
  if (!demoAllowed()) return json(503, { error: 'no_payment' });

  const accts = await issueOrder(email, tier, null, { renew: true });
  const sent = await sendKeyEmail(accts[0]);
  return json(200, {
    ok: true,
    demo: true,
    emailed: sent.emailed,
    key: sent.emailed ? undefined : accts[0].key,
  });
};

// v1 handler shim loses the blob context; serve() runs it as a v2 function.
import { serve } from '../lib/core.mjs';
export default serve(handle, { browser: true });
