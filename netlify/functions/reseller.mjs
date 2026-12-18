// POST /reseller { action, token, ... }
// reseller dashboard API: list keys, buy bulk keys, check stats.
// auth is a reseller token stored in the blob store. crypto-only for bulk.
import {
  json, readBody, store, limited, issueKey, sendKeyEmail, notify,
  sellableTier, normEmail, isEmail, touch, serve, getOrder,
} from '../lib/core.mjs';

const VOLUME_TIERS = [
  { min: 50, discount: 0.45 },
  { min: 20, discount: 0.35 },
  { min: 5,  discount: 0.25 },
];

function discountFor(qty) {
  for (const t of VOLUME_TIERS) if (qty >= t.min) return t.discount;
  return 0;
}

async function getReseller(token) {
  if (!token || token.length < 8) return null;
  try {
    return await store().get(`reseller:${token}`, { type: 'json', consistency: 'strong' });
  } catch { return null; }
}

async function saveReseller(reseller) {
  await store().setJSON(`reseller:${reseller.token}`, reseller, { consistency: 'strong' });
}

async function listResellers() {
  const s = store();
  const out = [];
  let cursor;
  for (let guard = 0; guard < 20; guard++) {
    const page = await s.list({ prefix: 'reseller:', cursor });
    for (const b of page.blobs || []) {
      const r = await s.get(b.key, { type: 'json' });
      if (r) out.push(r);
    }
    if (!page.cursor) break;
    cursor = page.cursor;
  }
  return out;
}

const handle = async event => {
  if (event.httpMethod !== 'POST') return json(405, { error: 'method_not_allowed' });

  const ip = (event.headers || {})['x-nf-client-connection-ip'] || 'unknown';
  if (await limited(`reseller:ip:${ip}`, 60, 60_000)) return json(429, { error: 'rate_limited' });

  const body = readBody(event);
  const { action, token } = body;

  if (!token) return json(401, { error: 'no_token' });

  const reseller = await getReseller(token);
  if (!reseller || reseller.banned) return json(401, { error: 'invalid_token' });

  if (action === 'info') {
    return json(200, {
      ok: true,
      name: reseller.name,
      created: reseller.created,
      keys: reseller.keys || [],
      purchases: reseller.purchases || [],
      stats: {
        totalKeys: (reseller.keys || []).length,
        totalSpent: reseller.totalSpent || 0,
        balance: Number(reseller.balance || 0),
      },
      volumeTiers: VOLUME_TIERS,
    });
  }

  if (action === 'buy') {
    const tier = body.tier;
    const qty = Math.min(Math.max(parseInt(body.qty, 10) || 0, 1), 100);
    const emails = (Array.isArray(body.emails) ? body.emails : []).slice(0, qty).map(e => normEmail(e)).filter(isEmail);

    const tierDef = sellableTier(tier);
    if (!tierDef) return json(400, { error: 'bad_tier' });
    if (tierDef.bundle) return json(400, { error: 'no_bundle', message: 'Bundle tiers cannot be purchased through the reseller portal. Buy individual product tiers instead.' });
    if (qty < 5) return json(400, { error: 'min_5_keys', message: 'Minimum bulk order is 5 keys.' });

    const discount = discountFor(qty);
    const unitPrice = Math.round(tierDef.price * (1 - discount) * 100) / 100;
    const total = Math.round(unitPrice * qty * 100) / 100;

    if (body.confirm !== true) {
      return json(200, {
        ok: true,
        preview: true,
        tier,
        qty,
        discount: `${Math.round(discount * 100)}%`,
        unitPrice,
        total,
        currency: 'USD',
        paymentMethod: 'prepaid balance',
        balance: Number(reseller.balance || 0),
      });
    }

    /* confirmed purchase. keys are only minted against prepaid balance that
       the owner loaded after a real payment (admin action reseller-credit).
       without this check anyone holding a reseller token could mint unlimited
       free keys. */
    if (await limited(`reseller:buy:${reseller.token}`, 1, 10_000)) {
      return json(429, { error: 'rate_limited', message: 'Wait a few seconds between orders.' });
    }
    const fresh = await getReseller(token);
    if (!fresh || fresh.banned) return json(401, { error: 'invalid_token' });
    const balance = Math.round(Number(fresh.balance || 0) * 100) / 100;
    if (balance < total) {
      return json(402, {
        error: 'insufficient_balance',
        message: `This order is $${total.toFixed(2)} and your balance is $${balance.toFixed(2)}. Top up your balance first.`,
        balance,
        total,
      });
    }
    // an email that already has a customer account would be overwritten by a
    // fresh key, so those are refused rather than silently replaced.
    for (const e of emails) {
      if (await getOrder(e)) {
        return json(409, { error: 'email_has_account', message: `${e} already has a Slate account. Remove it from the list.` });
      }
    }
    // take the money before minting, so a failure mid-way never leaves free keys.
    fresh.balance = Math.round((balance - total) * 100) / 100;
    await saveReseller(fresh);
    Object.assign(reseller, fresh);

    const keys = [];
    for (let i = 0; i < qty; i++) {
      const slug = String(reseller.name || 'r').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 20) || 'r';
      const email = emails[i] || `reseller+${slug}-${Date.now()}-${i}@useslate.net`;
      const acct = await issueKey(email, tier);
      keys.push({ key: acct.key, email, tier, issued: Date.now() });
      if (emails[i]) {
        sendKeyEmail(acct).catch(() => {});
      }
    }

    reseller.keys = [...(reseller.keys || []), ...keys];
    reseller.purchases = [...(reseller.purchases || []), {
      date: Date.now(), tier, qty, total,
      discount: `${Math.round(discount * 100)}%`,
    }];
    reseller.totalSpent = (reseller.totalSpent || 0) + total;
    reseller.lastOrder = Date.now();
    await saveReseller(reseller);

    await notify('RESELLER BULK ORDER', [], 'sale', [
      { name: 'reseller', value: reseller.name },
      { name: 'tier', value: tierDef.label },
      { name: 'qty', value: String(qty) },
      { name: 'discount', value: `${Math.round(discount * 100)}%` },
      { name: 'total', value: `$${total}` },
      { name: 'balance left', value: `$${reseller.balance.toFixed(2)}` },
    ]).catch(() => {});

    return json(200, { ok: true, keys, total, balance: reseller.balance, discount: `${Math.round(discount * 100)}%` });
  }

  return json(400, { error: 'bad_action' });
};

export default serve(handle);
export { getReseller, saveReseller, listResellers, VOLUME_TIERS };
