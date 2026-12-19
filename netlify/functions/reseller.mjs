// POST /reseller { action, token, ... }
// reseller dashboard API: list keys, buy bulk keys, check stats.
// auth is a reseller token stored in the blob store. keys are only minted
// against the prepaid balance the owner loads from the admin console
// (reseller-credit), never on the reseller's word.
import { randomBytes } from 'node:crypto';
import {
  json, readBody, store, limited, overLimit, issueKey, sendKeyEmail, queueEmail, notify,
  sellableTier, normEmail, isEmail, touch, serve, getOrder, saveOrder, clientIp,
  orderId, orderKeyId, keyId, takeLock, dropLock, withEmailLock,
} from '../lib/core.mjs';

const VOLUME_TIERS = [
  { min: 50, discount: 0.45 },
  { min: 20, discount: 0.35 },
  { min: 5,  discount: 0.25 },
];
// one call has to finish inside the function time limit
export const MAX_PER_ORDER = 50;
const LOCK_MS = 120_000;
const cents = n => Math.round(Number(n || 0) * 100) / 100;

function discountFor(qty) {
  for (const t of VOLUME_TIERS) if (qty >= t.min) return t.discount;
  return 0;
}

// tokens are 32 base64url chars; anything else never reaches the store
const tokenOk = t => typeof t === 'string' && /^[A-Za-z0-9_-]{20,64}$/.test(t);

async function getReseller(token) {
  if (!tokenOk(token)) return null;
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
  for await (const page of s.list({ prefix: 'reseller:', paginate: true })) {
    for (const b of page.blobs || []) {
      const r = await s.get(b.key, { type: 'json' });
      if (r) out.push(r);
    }
  }
  return out;
}

/* one balance change at a time per reseller, on the same compare-and-set
   lock as payments. unlike claimPayment it fails closed: a store error
   throws, so nothing changes. */
const lockId = token => `claim:reseller:${token}`;

/* the balance write is itself conditional on the etag the record was read
   (or last written) with, so even a lost lock cannot spend one balance
   twice. a refused write throws, so the caller never mints on a deduction
   that did not stick. */
const tags = new WeakMap();
const writeFailed = () => Object.assign(new Error('balance_write_failed'), { code: 'balance_write_failed' });
async function commitReseller(rec) {
  const s = store();
  const id = `reseller:${rec.token}`;
  const etag = tags.get(rec);
  if (!etag) throw writeFailed();
  rec.txn = randomBytes(8).toString('hex');
  rec.rev = Number(rec.rev || 0) + 1;
  const w = await s.set(id, JSON.stringify(rec), { onlyIfMatch: etag });
  if (!w || w.modified !== true) throw writeFailed();
  let next = w.etag;
  if (!next) {
    // no etag on the write: read it back, and it must be ours
    const back = await s.getWithMetadata(id, { type: 'json', consistency: 'strong' });
    if (!back || !back.data || back.data.txn !== rec.txn) throw writeFailed();
    next = back.etag;
  }
  tags.set(rec, next);
  return rec;
}

/* run fn on a fresh copy of the reseller under the lock. busy or missing
   come back as { busy: true } / { missing: true }. */
async function withReseller(token, fn) {
  if (!tokenOk(token)) return { missing: true };
  const mine = await takeLock(lockId(token), LOCK_MS);
  if (!mine) return { busy: true };
  try {
    const r = await store().getWithMetadata(`reseller:${token}`, { type: 'json', consistency: 'strong' });
    if (!r || !r.data) return { missing: true };
    tags.set(r.data, r.etag);
    return await fn(r.data);
  } finally {
    await dropLock(lockId(token), mine).catch(() => { /* expires on its own */ });
  }
}

/* admin top-up (or take-back) with history. refuses to go below zero. */
async function creditReseller(token, amount, note, by = 'admin') {
  const amt = cents(amount);
  if (!Number.isFinite(amt) || amt === 0 || Math.abs(amt) > 10000) return { error: 'bad_amount' };
  return withReseller(token, async r => {
    const before = cents(r.balance);
    const after = cents(before + amt);
    if (after < 0) return { error: 'insufficient_balance', balance: before };
    r.balance = after;
    r.credits = [...(r.credits || []), { at: Date.now(), amount: amt, before, after, by, note: String(note || '').slice(0, 120) }].slice(-500);
    return { reseller: await commitReseller(r) };
  });
}

async function setResellerBanned(token, banned) {
  return withReseller(token, async r => {
    r.banned = Boolean(banned);
    return { reseller: await commitReseller(r) };
  });
}

/* a reseller key is always a brand new key record. it is minted under a
   throwaway address and then handed to the buyer's email, so an existing
   customer's key is never renewed, re-tiered or pointed away from. with an
   email, the caller holds that address's lock (see mintFor). */
async function mintFresh(email, tier, meta) {
  const s = store();
  const holder = `reseller+${meta.slug}-${randomBytes(5).toString('hex')}@useslate.net`;
  // read before minting: a store error then mints nothing
  const had = email ? await getOrder(email) : null;
  const acct = await issueKey(holder, tier, null);
  acct.reseller = meta.name;
  acct.spent = meta.unitPrice;
  touch(acct, 'reseller', `${meta.name} · order ${meta.orderId} · $${meta.unitPrice}`);
  if (!email) {
    await saveOrder(acct);
    return acct;
  }
  acct.email = email;
  await s.setJSON(orderKeyId(acct.key), acct, { consistency: 'strong' });
  await s.set(keyId(acct.key), email, { consistency: 'strong' });
  // a new customer gets an email record; an existing one keeps theirs
  if (!had) await s.setJSON(orderId(email), acct, { consistency: 'strong' });
  await s.delete(orderId(holder)).catch(() => {});
  await s.delete(`keys:${holder}`).catch(() => {});
  return acct;
}

async function addToKeyList(email, keys) {
  const s = store();
  try {
    const list = (await s.get(`keys:${email}`, { type: 'json', consistency: 'strong' })) || [];
    const next = [...list, ...keys.filter(k => !list.includes(k))].slice(-50);
    await s.setJSON(`keys:${email}`, next, { consistency: 'strong' });
  } catch (e) { console.error('slate reseller: key index write failed', e && e.message); }
}

/* one recipient's keys, minted one after another under that address's lock
   (the one payments, refunds and edits take), so a payment for the same
   address cannot drop a key from keys:{email}. a held lock mints nothing
   for that address: its keys are refunded like any other short mint. */
async function mintFor(email, n, tier, meta) {
  const minted = [];
  if (!email) {
    try { minted.push(await mintFresh(null, tier, meta)); } catch (e) { return { minted, error: e }; }
    return { minted };
  }
  const res = await withEmailLock(email, async () => {
    try {
      for (let k = 0; k < n; k++) minted.push(await mintFresh(email, tier, meta));
      return null;
    } catch (e) {
      return e;
    } finally {
      if (minted.length) await addToKeyList(email, minted.map(a => a.key));
    }
  });
  // busy: a payment is writing that address now. a shortfall, not a failure.
  if (res.busy) return { minted };
  return res.value ? { minted, error: res.value } : { minted };
}

async function buy(token, body, reseller) {
  const tier = String(body.tier || '');
  const asked = parseInt(body.qty, 10) || 0;
  const qty = Math.min(Math.max(asked, 1), MAX_PER_ORDER);
  const emails = (Array.isArray(body.emails) ? body.emails : []).slice(0, qty).map(e => normEmail(e)).filter(isEmail);

  const tierDef = sellableTier(tier);
  if (!tierDef) return json(400, { error: 'bad_tier' });
  if (tierDef.bundle) return json(400, { error: 'no_bundle', message: 'Bundle tiers cannot be purchased through the reseller portal. Buy individual product tiers instead.' });
  if (qty < 5) return json(400, { error: 'min_5_keys', message: 'Minimum bulk order is 5 keys.' });
  if (asked > MAX_PER_ORDER) {
    return json(400, { error: 'max_per_order', message: `At most ${MAX_PER_ORDER} keys per order. Split larger orders.` });
  }

  const discount = discountFor(qty);
  const unitPrice = cents(tierDef.price * (1 - discount));
  const total = cents(unitPrice * qty);
  const pct = `${Math.round(discount * 100)}%`;

  if (body.confirm !== true) {
    return json(200, {
      ok: true, preview: true, tier, qty, discount: pct, unitPrice, total,
      currency: 'USD', paymentMethod: 'prepaid balance', balance: cents(reseller.balance),
    });
  }

  if (await limited(`reseller:buy:${token}`, 1, 10_000)) {
    return json(429, { error: 'rate_limited', message: 'Wait a few seconds between orders.' });
  }

  const id = randomBytes(6).toString('hex');
  let res;
  try {
    res = await withReseller(token, async fresh => {
      if (fresh.banned) return { status: 401, body: { error: 'invalid_token' } };
      const balance = cents(fresh.balance);
      if (balance < total) {
        return { status: 402, body: {
          error: 'insufficient_balance',
          message: `This order is $${total.toFixed(2)} and your balance is $${balance.toFixed(2)}. Top up your balance first.`,
          balance, total,
        } };
      }

      // take the money first and make sure it stuck, then mint.
      fresh.balance = cents(balance - total);
      fresh.purchases = [...(fresh.purchases || []), { id, date: Date.now(), tier, qty, unitPrice, total, discount: pct, status: 'paid' }];
      let rec = await commitReseller(fresh);

      const slug = String(rec.name || 'r').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 20) || 'r';
      const meta = { name: rec.name, slug, unitPrice, orderId: id };
      // one job per recipient address (keys with none are one job each)
      const jobs = [];
      const byRecipient = new Map();
      for (let j = 0; j < qty; j++) {
        const e = emails[j] || null;
        if (!e) { jobs.push({ email: null, n: 1 }); continue; }
        if (!byRecipient.has(e)) { const job = { email: e, n: 0 }; byRecipient.set(e, job); jobs.push(job); }
        byRecipient.get(e).n++;
      }
      const minted = [];
      let failure = null;
      for (let i = 0; i < jobs.length && !failure; i += 10) {
        const batch = jobs.slice(i, i + 10).map(job => mintFor(job.email, job.n, tier, meta));
        for (const g of await Promise.allSettled(batch)) {
          if (g.status !== 'fulfilled') { failure = failure || g.reason || new Error('mint failed'); continue; }
          minted.push(...g.value.minted);
          if (g.value.error) failure = failure || g.value.error;
        }
      }

      // anything that could not be minted goes straight back on the balance
      const short = qty - minted.length;
      const refund = cents(unitPrice * short);
      const keys = minted.map(a => ({ key: a.key, email: a.email, tier, issued: Date.now(), order: id }));
      rec.balance = cents(rec.balance + refund);
      const p = (rec.purchases || []).find(x => x.id === id);
      if (p) { p.status = short ? (minted.length ? 'partial' : 'refunded') : 'done'; p.minted = minted.length; if (refund) p.refunded = refund; }
      rec.keys = [...(rec.keys || []), ...keys];
      rec.totalSpent = cents(Number(rec.totalSpent || 0) + total - refund);
      rec.lastOrder = Date.now();
      try {
        rec = await commitReseller(rec);
      } catch (e) {
        // the keys exist and were paid for; the dashboard list and any refund are behind
        await notify('RESELLER ORDER NOT SAVED', [`reseller: ${rec.name}`, `order: ${id}`, `minted: ${minted.length}`, `refund owed: $${refund.toFixed(2)}`], 'error').catch(() => {});
      }

      // keys:{email} was written under each address's lock in mintFor
      const mine = minted.filter(a => emails.includes(a.email));
      await Promise.allSettled(mine.map(async a => {
        const sent = await sendKeyEmail(a);
        if (!sent.emailed) await queueEmail(a, { kind: 'key' }, sent.reason);
      }));

      if (failure) {
        console.error('slate reseller: mint failed', failure);
        await notify('RESELLER ORDER SHORT', [`reseller: ${rec.name}`, `order: ${id}`, `minted ${minted.length} of ${qty}`, `refunded $${refund.toFixed(2)} to balance`], 'error').catch(() => {});
      }
      await notify('RESELLER BULK ORDER', [], 'sale', [
        { name: 'reseller', value: rec.name },
        { name: 'tier', value: tierDef.label },
        { name: 'qty', value: String(minted.length) },
        { name: 'discount', value: pct },
        { name: 'total', value: `$${cents(total - refund)}` },
        { name: 'balance left', value: `$${cents(rec.balance).toFixed(2)}` },
      ]).catch(() => {});

      return { status: minted.length ? 200 : 500, body: {
        ok: minted.length > 0, keys, total: cents(total - refund), refunded: refund, balance: cents(rec.balance), discount: pct, order: id,
        ...(short ? { error: 'partial', message: `${short} key(s) could not be issued and were refunded to your balance.` } : {}),
      } };
    });
  } catch (e) {
    if (e && e.code === 'balance_write_failed') {
      // nothing was minted. if the deduction landed anyway, owner credits it back by order id.
      await notify('RESELLER BALANCE CHECK FAILED', [`reseller: ${reseller.name}`, `order: ${id}`, `total: $${total.toFixed(2)}`, 'no keys issued, check the balance'], 'error').catch(() => {});
      return json(409, { error: 'busy', message: 'The balance changed while ordering. Nothing was issued. Try again.' });
    }
    throw e;
  }

  if (res.busy) return json(409, { error: 'busy', message: 'Another order is still running. Try again in a moment.' });
  if (res.missing) return json(401, { error: 'invalid_token' });
  return json(res.status, res.body);
}

const handle = async event => {
  if (event.httpMethod !== 'POST') return json(405, { error: 'method_not_allowed' });

  // rate limits first, then auth. ten bad tokens lock the address out.
  const ip = clientIp(event);
  if (await limited(`reseller:ip:${ip}`, 60, 60_000)) return json(429, { error: 'rate_limited' });
  if (await overLimit(`reseller:fail:${ip}`, 10, 900_000)) return json(429, { error: 'rate_limited' });

  const body = readBody(event);
  const { action, token } = body;

  if (!token) return json(401, { error: 'no_token' });

  const reseller = await getReseller(token);
  if (!reseller || reseller.banned) {
    if (!reseller) await limited(`reseller:fail:${ip}`, 10, 900_000);
    return json(401, { error: 'invalid_token' });
  }

  if (action === 'info') {
    return json(200, {
      ok: true,
      name: reseller.name,
      created: reseller.created,
      keys: reseller.keys || [],
      purchases: reseller.purchases || [],
      credits: (reseller.credits || []).map(c => ({ at: c.at, amount: c.amount, after: c.after })),
      stats: {
        totalKeys: (reseller.keys || []).length,
        totalSpent: reseller.totalSpent || 0,
        balance: cents(reseller.balance),
      },
      volumeTiers: VOLUME_TIERS,
      maxPerOrder: MAX_PER_ORDER,
    });
  }

  if (action === 'buy') return buy(token, body, reseller);

  return json(400, { error: 'bad_action' });
};

export default serve(handle);
export { getReseller, saveReseller, listResellers, creditReseller, setResellerBanned, withReseller, commitReseller, VOLUME_TIERS };
