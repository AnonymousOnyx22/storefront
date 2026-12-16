// POST /reseller { action, token, ... }
// reseller dashboard API: list keys, buy bulk keys, check stats.
// auth is a reseller token stored in the blob store. crypto-only for bulk.
import {
  json, readBody, store, limited, issueKey, sendKeyEmail, notify,
  TIERS, normEmail, isEmail, touch, serve,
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
      },
      volumeTiers: VOLUME_TIERS,
    });
  }

  if (action === 'buy') {
    const tier = body.tier;
    const qty = Math.min(Math.max(parseInt(body.qty, 10) || 0, 1), 100);
    const emails = (body.emails || []).slice(0, qty).map(e => normEmail(e)).filter(isEmail);

    if (!TIERS[tier] || TIERS[tier].retired) return json(400, { error: 'bad_tier' });
    if (TIERS[tier].bundle) return json(400, { error: 'no_bundle', message: 'Bundle tiers cannot be purchased through the reseller portal. Buy individual product tiers instead.' });
    if (qty < 5) return json(400, { error: 'min_5_keys', message: 'Minimum bulk order is 5 keys.' });

    const discount = discountFor(qty);
    const unitPrice = Math.round(TIERS[tier].price * (1 - discount) * 100) / 100;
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
        paymentMethod: 'crypto only',
      });
    }

    // confirmed purchase: generate keys
    const keys = [];
    for (let i = 0; i < qty; i++) {
      const email = emails[i] || `reseller+${reseller.name}+${Date.now()}+${i}@useslate.net`;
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

    notify('RESELLER BULK ORDER', [], 'sale', [
      { name: 'reseller', value: reseller.name },
      { name: 'tier', value: TIERS[tier].label },
      { name: 'qty', value: String(qty) },
      { name: 'discount', value: `${Math.round(discount * 100)}%` },
      { name: 'total', value: `$${total}` },
    ]).catch(() => {});

    return json(200, { ok: true, keys, total, discount: `${Math.round(discount * 100)}%` });
  }

  return json(400, { error: 'bad_action' });
};

export default serve(handle);
export { getReseller, saveReseller, listResellers, VOLUME_TIERS };
