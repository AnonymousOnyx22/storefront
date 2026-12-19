// POST /reseller { action, token, ... }
// reseller dashboard API: list keys, buy bulk keys, assign a key to a buyer.
// auth is a reseller token. the store only holds its sha256: records live
// under reseller:h:<sha256>. keys are only minted against the prepaid
// balance the owner loads from the admin console (reseller-credit), never on
// the reseller's word.
import { randomBytes, createHash } from 'node:crypto';
import {
  json, readBody, store, limited, overLimit, sendKeyEmail, queueEmail, notify,
  sellableTier, normEmail, isEmail, touch, serve, clientIp, TIERS,
  orderId, orderKeyId, keyId, planIssue, commitIssue, withEmailLock, claimPayment, releaseClaim,
  takeLock, dropLock,
} from '../lib/core.mjs';

const VOLUME_TIERS = [
  { min: 50, discount: 0.45 },
  { min: 20, discount: 0.35 },
  { min: 5,  discount: 0.25 },
];
// one call has to finish inside the function time limit
export const MAX_PER_ORDER = 50;
const LOCK_MS = 120_000;
// minting starts no new batch after budgetMs; what is left is finished by
// the next info call. after `attempts` runs the rest is refunded. tests turn
// these down.
export const mint = { budgetMs: 6000, attempts: 3 };
const cents = n => Math.round(Number(n || 0) * 100) / 100;

function discountFor(qty) {
  for (const t of VOLUME_TIERS) if (qty >= t.min) return t.discount;
  return 0;
}

// tokens are 32 base64url chars; anything else never reaches the store
const tokenOk = t => typeof t === 'string' && /^[A-Za-z0-9_-]{20,64}$/.test(t);
export const hashToken = t => createHash('sha256').update(String(t)).digest('hex');
const recKey = hash => `reseller:h:${hash}`;
const idOf = hash => hash.slice(0, 16);
const rorderKey = (rid, oid) => `rorder:${rid}:${oid}`;
const orderIdOk = o => typeof o === 'string' && /^[0-9a-f]{12}$/.test(o);
// the throwaway address a reseller key is minted under until a buyer has it
const isHolder = e => /^reseller\+[a-z0-9]{1,20}-[0-9a-f]{10}@useslate\.net$/.test(String(e || ''));

/* a stored record as the code uses it: hash says where it lives; a record
   from before hashing also carries legacyToken so the first write can drop
   the raw-token copy. a rotated token leaves a tombstone, read as missing. */
function shape(r, hash, legacyToken) {
  if (!r || r.rotated) return null;
  const out = { ...r, hash, id: r.id || idOf(hash) };
  delete out.token;
  if (legacyToken) out.legacyToken = legacyToken;
  return out;
}
// what the admin console sees: never a token, never the hash
export function adminView(r) {
  const { hash, legacyToken, token, ...v } = r || {};
  return v;
}

/* the etag each record copy was read (or last written) with: the balance
   write is conditional on it, so even a lost lock cannot spend one balance
   twice. NEW marks a copy whose hashed key does not exist yet (a new
   reseller, a new token, a record still under its raw token). */
const tags = new WeakMap();
const NEW = Symbol('new');

/* a store error throws, so a caller under the lock fails closed */
async function readByHash(hash, legacyToken) {
  const s = store();
  const r = await s.getWithMetadata(recKey(hash), { type: 'json', consistency: 'strong' });
  if (r && r.data) {
    const out = shape(r.data, hash);
    if (out) tags.set(out, r.etag || null);
    return out;
  }
  // records from before hashing sit under the raw token (32 chars, as issued)
  if (!legacyToken || legacyToken.length !== 32) return null;
  const old = await s.get(`reseller:${legacyToken}`, { type: 'json', consistency: 'strong' });
  const out = old && old.token === legacyToken ? shape(old, hash, legacyToken) : null;
  if (out) tags.set(out, NEW);
  return out;
}

async function getReseller(token) {
  if (!tokenOk(token)) return null;
  try { return await readByHash(hashToken(token), token); } catch { return null; }
}
// for sign-in: a store error throws instead of reading as a bad token
const readReseller = token => (tokenOk(token) ? readByHash(hashToken(token), token) : null);

async function listResellers() {
  const s = store();
  const byId = new Map();
  for await (const page of s.list({ prefix: 'reseller:', paginate: true })) {
    for (const b of page.blobs || []) {
      const r = await s.get(b.key, { type: 'json' });
      if (!r) continue;
      const hashed = b.key.startsWith('reseller:h:');
      const one = hashed ? shape(r, b.key.slice('reseller:h:'.length))
        : (r.token ? shape(r, hashToken(r.token), r.token) : null);
      // a moved record wins over a leftover raw-token copy
      if (one && (hashed || !byId.has(one.id))) byId.set(one.id, one);
    }
  }
  return [...byId.values()];
}

/* one balance change at a time per reseller, on the same compare-and-set
   lock as payments, named by the reseller's id (never the token). unlike
   claimPayment it fails closed: a store error throws, so nothing changes. */
const lockId = rid => `claim:reseller:${rid}`;

/* write the record under its hash, only if it is still the copy it was read
   as (onlyIfMatch on its etag; onlyIfNew for a hashed key that does not exist
   yet). a refused write throws, so the caller never mints on a deduction that
   did not stick. a record read from its raw-token key is moved here, and the
   raw-token key (the token in clear) is deleted. answers the stored copy,
   ready for the next conditional write. */
const writeFailed = () => Object.assign(new Error('balance_write_failed'), { code: 'balance_write_failed' });
async function commitReseller(rec) {
  const s = store();
  const { hash, legacyToken, token, ...data } = rec;
  const tag = tags.get(rec);
  if (!hash || !tag) throw writeFailed();
  const id = recKey(hash);
  data.id = rec.id || idOf(hash);
  data.txn = randomBytes(8).toString('hex');
  data.rev = Number(data.rev || 0) + 1;
  const w = await s.set(id, JSON.stringify(data), tag === NEW ? { onlyIfNew: true } : { onlyIfMatch: tag });
  if (!w || w.modified !== true) throw writeFailed();
  let next = w.etag;
  if (!next) {
    // no etag on the write: read it back, and it must be ours
    const back = await s.getWithMetadata(id, { type: 'json', consistency: 'strong' });
    if (!back || !back.data || back.data.txn !== data.txn || !back.etag) throw writeFailed();
    next = back.etag;
  }
  if (legacyToken) await s.delete(`reseller:${legacyToken}`).catch(() => {});
  // the caller's copy is now the stored one too
  Object.assign(rec, { id: data.id, txn: data.txn, rev: data.rev });
  delete rec.legacyToken;
  tags.set(rec, next);
  const out = shape(data, hash);
  tags.set(out, next);
  return out;
}

/* a reseller by { token }, { id } (admin console) or { rec } (already read).
   a bare string is a token, as before. */
async function findReseller(ref) {
  if (typeof ref === 'string') ref = { token: ref };
  if (!ref) return null;
  if (ref.rec) return ref.rec;
  if (ref.token) return getReseller(ref.token);
  if (typeof ref.id === 'string' && /^[0-9a-f]{16}$/.test(ref.id)) {
    return (await listResellers()).find(r => r.id === ref.id) || null;
  }
  return null;
}

/* run fn on a fresh copy of the reseller under the lock. busy or missing
   come back as { busy: true } / { missing: true }. */
async function withReseller(ref, fn) {
  const found = await findReseller(ref);
  if (!found) return { missing: true };
  const mine = await takeLock(lockId(found.id), LOCK_MS);
  if (!mine) return { busy: true };
  try {
    const fresh = await readByHash(found.hash, found.legacyToken);
    if (!fresh) return { missing: true };
    return await fn(fresh);
  } finally {
    await dropLock(lockId(found.id), mine).catch(() => { /* expires on its own */ });
  }
}

async function createReseller(name) {
  const token = randomBytes(24).toString('base64url');
  const hash = hashToken(token);
  const rec = { id: idOf(hash), hash, name, created: Date.now(), keys: [], totalSpent: 0, balance: 0, banned: false };
  tags.set(rec, NEW);
  const reseller = await commitReseller(rec);
  return { reseller, token };
}

/* a new token for the same reseller (same id, balance and history). the old
   hash keeps a tombstone, so neither the old token nor an old backup of its
   record works again unless a restore is forced. the tombstone is written
   only over the copy that was read; if that is refused, the new record is
   taken away again and the old token keeps working. */
async function rotateReseller(ref) {
  let token = null;
  const res = await withReseller(ref, async r => {
    const s = store();
    token = randomBytes(24).toString('base64url');
    const moved = { ...r, hash: hashToken(token), rotatedAt: Date.now() };
    delete moved.legacyToken;
    tags.set(moved, NEW);
    const next = await commitReseller(moved);
    const old = tags.get(r);
    if (!old) {
      // no etag to write the tombstone against: undo, the old token stays
      await s.delete(recKey(next.hash)).catch(() => {});
      throw writeFailed();
    }
    const w = await s.set(recKey(r.hash), JSON.stringify({ rotated: true, id: r.id, at: Date.now() }),
      old === NEW ? { onlyIfNew: true } : { onlyIfMatch: old });
    if (!w || w.modified !== true) {
      await s.delete(recKey(next.hash)).catch(() => {});
      throw writeFailed();
    }
    if (r.legacyToken) await s.delete(`reseller:${r.legacyToken}`).catch(() => {});
    return { reseller: next };
  });
  return res.reseller ? { ...res, token } : res;
}

/* move every record still under a raw token to its hash. */
async function migrateResellers() {
  let moved = 0;
  for (const r of (await listResellers()).filter(x => x.legacyToken)) {
    const res = await withReseller({ rec: r }, async fresh => ({ reseller: await commitReseller(fresh) }));
    if (res.reseller) moved++;
  }
  return moved;
}

/* admin top-up (or take-back) with history. refuses to go below zero.
   creditId makes a retry safe: an id already in the history is not applied
   again. */
async function creditReseller(ref, amount, note, by = 'admin', creditId = null) {
  const amt = cents(amount);
  if (!Number.isFinite(amt) || amt === 0 || Math.abs(amt) > 10000) return { error: 'bad_amount' };
  const cid = typeof creditId === 'string' && /^[A-Za-z0-9_-]{8,40}$/.test(creditId) ? creditId : null;
  return withReseller(ref, async r => {
    if (cid && (r.credits || []).some(c => c.id === cid)) return { reseller: r, duplicate: true };
    const before = cents(r.balance);
    const after = cents(before + amt);
    if (after < 0) return { error: 'insufficient_balance', balance: before };
    r.balance = after;
    r.credits = [...(r.credits || []), { ...(cid ? { id: cid } : {}), at: Date.now(), amount: amt, before, after, by, note: String(note || '').slice(0, 120) }].slice(-500);
    return { reseller: await commitReseller(r) };
  });
}

async function setResellerBanned(ref, banned) {
  return withReseller(ref, async r => {
    r.banned = Boolean(banned);
    return { reseller: await commitReseller(r) };
  });
}

/* move a reseller key from its holder address to the buyer. the caller
   holds the buyer's address lock, the one payments, refunds and edits take,
   so a payment for the same address cannot drop a key from keys:{email}.
   only a key still on that holder address moves, so a key a buyer has is
   never taken away. same input, same writes, so a retry is safe. null when
   the key is not on the holder any more. a store error throws: reads are
   plain gets, so an error never reads as "no record yet". */
async function moveKey(s, key, holder, email) {
  const cur = await s.get(orderKeyId(key), { type: 'json', consistency: 'strong' });
  if (!cur || (cur.email !== holder && cur.email !== email)) return null;
  const next = cur.email === email ? cur : touch({ ...cur, email }, 'reseller', 'handed to buyer');
  await s.setJSON(orderKeyId(key), next, { consistency: 'strong' });
  await s.set(keyId(key), email, { consistency: 'strong' });
  // a new customer gets an email record; an existing one keeps theirs
  if (!(await s.get(orderId(email), { type: 'json', consistency: 'strong' }))) {
    await s.setJSON(orderId(email), next, { consistency: 'strong' });
  }
  const list = (await s.get(`keys:${email}`, { type: 'json', consistency: 'strong' })) || [];
  if (!list.includes(key)) await s.setJSON(`keys:${email}`, [...list, key].slice(-50), { consistency: 'strong' });
  await s.delete(orderId(holder)).catch(() => {});
  await s.delete(`keys:${holder}`).catch(() => {});
  return next;
}

/* one key to one buyer, under that buyer's lock. null when the lock is busy
   or the key is not on the holder any more. */
async function handOff(key, holder, email) {
  const res = await withEmailLock(email, () => moveKey(store(), key, holder, email));
  return res.busy ? null : res.value;
}

/* mint one planned key of an order. a key that already exists for this
   order is not minted again. a reseller key is always a brand new record
   under a throwaway address, so an existing customer's key is never renewed,
   re-tiered or pointed away from. handing it to the buyer comes after. */
async function mintPlanned(p, j) {
  const s = store();
  let acct = await s.get(orderKeyId(p.key), { type: 'json', consistency: 'strong' });
  if (acct && acct.rorder !== j.id) throw new Error('planned key taken');
  if (!acct) {
    const plan = await planIssue(p.holder, j.tier, null, { paid: j.unitPrice });
    plan.key = p.key;
    plan.reseller = j.name;
    plan.rorder = j.id;
    touch(plan, 'reseller', `${j.name} · order ${j.id} · $${j.unitPrice}`);
    acct = await commitIssue(plan);
  }
  return acct;
}

/* hand each minted key to its buyer: one job per buyer address, which takes
   that address's lock once and moves its keys one after another; different
   buyers in parallel, ten at a time. a busy lock or an error leaves the rest
   of that buyer's keys on their holder for the next run. */
async function handOffPlanned(j, started) {
  const s = store();
  const groups = new Map();
  for (const p of j.plan) if (p.email) (groups.get(p.email) || groups.set(p.email, []).get(p.email)).push(p);
  const list = [...groups.entries()];
  for (let i = 0; i < list.length; i += 10) {
    if (Date.now() - started >= mint.budgetMs) break;
    await Promise.allSettled(list.slice(i, i + 10).map(([email, g]) => withEmailLock(email, async () => {
      for (const p of g) {
        const a = await s.get(orderKeyId(p.key), { type: 'json', consistency: 'strong' });
        if (a && a.rorder === j.id && a.email !== p.email) await moveKey(s, p.key, p.holder, p.email);
      }
    })));
  }
}

// minted keys that should be with a buyer and are still on their holder
const unhandedOf = (j, minted) => {
  const want = new Map(j.plan.filter(p => p.email).map(p => [p.key, p.email]));
  return minted.filter(a => want.has(a.key) && want.get(a.key) !== a.email).length;
};

// the planned keys that exist now: the truth for what an order delivered
async function mintedOf(j) {
  const s = store();
  const recs = await Promise.all(j.plan.map(p => s.get(orderKeyId(p.key), { type: 'json', consistency: 'strong' })));
  return recs.filter(a => a && a.rorder === j.id);
}

function orderBody(rec, p, j) {
  const short = j.qty - Number(p.minted || 0);
  return {
    status: p.minted ? 200 : 500,
    body: {
      ok: Boolean(p.minted), keys: (rec.keys || []).filter(k => k.order === j.id),
      total: cents(j.total - (p.refunded || 0)), refunded: p.refunded || 0, balance: cents(rec.balance), discount: j.discount, order: j.id,
      ...(short ? { error: 'partial', message: `${short} key(s) could not be issued and were refunded to your balance.` } : {}),
      ...(p.unhanded ? { unhanded: p.unhanded, notice: `${p.unhanded} key(s) could not be given to their buyer and are in your stock. Assign them from your key list.` } : {}),
    },
  };
}

/* record what an order delivered and refund what it did not, once: under
   the reseller lock on a fresh read. a settled order is only reported. */
async function settle(reseller, j, minted) {
  return withReseller({ rec: reseller }, async rec => {
    const p = (rec.purchases || []).find(x => x.id === j.id);
    if (!p) return { status: 409, body: { error: 'not_charged', order: j.id } };
    if (p.status !== 'paid') return orderBody(rec, p, j);
    const short = j.qty - minted.length;
    const refund = cents(j.unitPrice * short);
    rec.balance = cents(rec.balance + refund);
    p.status = short ? (minted.length ? 'partial' : 'refunded') : 'done';
    p.minted = minted.length;
    if (refund) p.refunded = refund;
    // keys still on their holder are in stock: not mailed, the reseller assigns them
    const unhanded = unhandedOf(j, minted);
    if (unhanded) p.unhanded = unhanded;
    const have = new Set((rec.keys || []).map(k => k.key));
    rec.keys = [...(rec.keys || []), ...minted.filter(a => !have.has(a.key))
      .map(a => ({ key: a.key, email: a.email, tier: j.tier, issued: a.created || Date.now(), order: j.id }))];
    rec.totalSpent = cents(Number(rec.totalSpent || 0) + j.total - refund);
    rec.lastOrder = Date.now();
    const saved = await commitReseller(rec);
    return { ...orderBody(saved, p, j), settledNow: true, refund, unhanded };
  });
}

/* the keys of an order that are with the buyer they were bought for */
const deliveredOf = (j, minted) => {
  const want = new Map(j.plan.filter(p => p.email).map(p => [p.key, p.email]));
  return minted.filter(a => want.get(a.key) === a.email);
};

/* key emails go on the mail queue before the order is marked done, so a
   kill after that cannot lose one. mailq:<key> is one record per key, so
   queueing again on a later run is safe. throws if any write failed. */
async function queueKeys(j, mine) {
  const ok = await Promise.all(mine.map(a => queueEmail(a, { kind: 'key' }, `reseller order ${j.id}`)));
  if (ok.includes(false)) throw Object.assign(new Error('mail queue write failed'), { code: 'mailq_failed' });
}

/* as many queued key emails as time allows go out now, one at a time
   (resend rate limit), and leave the queue. the rest go out with the next
   mail queue run. */
async function sendKeys(mine, started) {
  const s = store();
  for (const a of mine) {
    if (Date.now() - started >= mint.budgetMs + 2000) break;
    const sent = await sendKeyEmail(a);
    if (sent.emailed) await s.delete(`mailq:${a.key}`).catch(() => {});
  }
}

/* mint what an order still owes, then settle it. safe to run again, and
   info runs it after a kill: the planned keys are fixed before the order is
   charged, a key that exists is not minted twice, and settle writes the
   refund once. one run per order at a time. */
async function runOrder(reseller, oid) {
  const s = store();
  const started = Date.now();
  const pending = extra => ({ status: 202, body: { ok: true, pending: true, order: oid, message: 'Your keys are still being issued. They show up here in a minute or two.', ...extra } });
  const run = `${reseller.id}-${oid}`;
  if (!(await claimPayment('rorder', run))) return pending();
  try {
    const cur = await readByHash(reseller.hash, reseller.legacyToken);
    const p = cur && (cur.purchases || []).find(x => x.id === oid);
    // never mint for an order whose charge did not land
    if (!p) return { status: 409, body: { error: 'not_charged', order: oid } };
    if (p.status === 'review') return { status: 409, body: { error: 'review', order: oid } };
    const j = await s.get(rorderKey(cur.id, oid), { type: 'json', consistency: 'strong' });
    if (!j) {
      // charged with no plan on file: an order from before plans were kept, cut
      // off mid-mint. keys may exist, so it is never refunded blind
      let flagged = false;
      const r = await withReseller({ rec: cur }, async rec => {
        const q = (rec.purchases || []).find(x => x.id === oid);
        if (q && q.status === 'paid') { q.status = 'review'; await commitReseller(rec); flagged = true; }
        return {};
      });
      // busy: the next run flags it. the alert goes once, with the flag
      if (r.busy) return pending();
      if (r.missing) return { status: 401, body: { error: 'invalid_token' } };
      if (flagged) await notify('RESELLER ORDER NEEDS REVIEW', [`reseller: ${cur.name}`, `order: ${oid}`, `${p.qty}x ${p.tier}, $${p.total}`,
        'no mint record: count the keys with this order in their history, credit back the rest'], 'error').catch(() => {});
      return { status: 409, body: { error: 'review', order: oid, message: 'This order is being checked by hand.' } };
    }
    if (p.status !== 'paid') return orderBody(cur, p, j);
    j.attempts = Number(j.attempts || 0) + 1;
    await s.setJSON(rorderKey(cur.id, oid), j, { consistency: 'strong' });

    let failure = null;
    for (let i = 0; i < j.plan.length && !failure; i += 10) {
      if (Date.now() - started >= mint.budgetMs) break;
      for (const g of await Promise.allSettled(j.plan.slice(i, i + 10).map(x => mintPlanned(x, j)))) {
        if (g.status === 'rejected') failure = failure || g.reason || new Error('mint failed');
      }
    }
    await handOffPlanned(j, started);
    const minted = await mintedOf(j);
    const short = j.qty - minted.length;
    // out of time with tries left: the next run finishes it, nothing refunded yet
    if ((short || unhandedOf(j, minted)) && !failure && j.attempts < mint.attempts) return pending({ minted: minted.length, qty: j.qty });

    const mine = deliveredOf(j, minted);
    try { await queueKeys(j, mine); } catch (e) {
      // nothing is marked done until every buyer's email is on the queue
      console.error('slate reseller: key emails not queued', e && e.message);
      return pending({ minted: minted.length, qty: j.qty });
    }
    const out = await settle(cur, j, minted);
    if (out.busy) return pending({ minted: minted.length, qty: j.qty });
    if (out.missing) return { status: 401, body: { error: 'invalid_token' } };
    if (out.status === 409) {
      // the charge is no longer on record: hold the emails and tell staff
      await Promise.all(mine.map(a => s.delete(`mailq:${a.key}`).catch(() => {})));
      await notify('RESELLER ORDER NOT ON RECORD', [`reseller: ${j.name}`, `order: ${oid}`, `${minted.length} key(s) minted, emails held`,
        'the charge is missing from the reseller record: check it before sending or revoking these keys'], 'error').catch(() => {});
      return { status: out.status, body: out.body };
    }
    await sendKeys(mine, started);
    if (out.settledNow) {
      if (failure) console.error('slate reseller: mint failed', failure);
      if (out.unhanded) {
        await notify('RESELLER KEYS NOT HANDED', [`reseller: ${j.name}`, `order: ${oid}`, `${out.unhanded} key(s) stayed in stock: the buyer's address was busy on every try`,
          'not emailed: the reseller assigns them from the dashboard'], 'error').catch(() => {});
      }
      if (short) {
        await notify('RESELLER ORDER SHORT', [`reseller: ${j.name}`, `order: ${oid}`, `minted ${minted.length} of ${j.qty}`, `refunded $${out.refund.toFixed(2)} to balance`], 'error').catch(() => {});
      }
      await notify('RESELLER BULK ORDER', [], 'sale', [
        { name: 'reseller', value: j.name },
        { name: 'tier', value: (TIERS[j.tier] && TIERS[j.tier].label) || j.tier },
        { name: 'qty', value: String(minted.length) },
        { name: 'discount', value: j.discount },
        { name: 'total', value: `$${cents(j.total - out.refund)}` },
        { name: 'balance left', value: `$${out.body.balance.toFixed(2)}` },
      ]).catch(() => {});
    }
    return { status: out.status, body: out.body };
  } finally {
    await releaseClaim('rorder', run);
  }
}

/* orders cut off mid-mint (a kill at the time limit) are finished here.
   one order per call: each run takes up to the mint budget, and info has to
   answer inside the function time limit. the next call takes the next one. */
async function resumeOrders(reseller, minAge = 30_000, max = 1) {
  let ran = 0;
  for (const p of (reseller.purchases || []).filter(x => x.status === 'paid' && Date.now() - Number(x.date || 0) > minAge).slice(0, max)) {
    try { await runOrder(reseller, p.id); ran++; } catch (e) { console.error('slate reseller: resume failed', e); }
  }
  return ran;
}

async function buy(token, body, reseller) {
  const tier = String(body.tier || '');
  const asked = parseInt(body.qty, 10) || 0;
  const qty = Math.min(Math.max(asked, 1), MAX_PER_ORDER);
  // emails[i] goes with key i; a blank or bad line leaves that key in stock
  const emails = (Array.isArray(body.emails) ? body.emails : []).slice(0, qty).map(e => normEmail(e)).map(e => (isEmail(e) ? e : null));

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

  // the dashboard sends one order id per confirmed order, so a retry after a
  // timeout picks up that order instead of paying for a second one
  const oid = orderIdOk(body.order) ? body.order : randomBytes(6).toString('hex');
  if ((reseller.purchases || []).some(x => x.id === oid)) {
    const again = await runOrder(reseller, oid);
    return json(again.status, again.body);
  }

  if (await limited(`reseller:buy:${reseller.id}`, 1, 10_000)) {
    return json(429, { error: 'rate_limited', message: 'Wait a few seconds between orders.' });
  }

  const slug = String(reseller.name || 'r').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 20) || 'r';
  const plan = [];
  for (let i = 0; i < qty; i++) {
    const holder = `reseller+${slug}-${randomBytes(5).toString('hex')}@useslate.net`;
    plan.push({ key: (await planIssue(holder, tier, null)).key, holder, email: emails[i] || null });
  }

  let res;
  try {
    res = await withReseller({ rec: reseller }, async fresh => {
      if (fresh.banned) return { status: 401, body: { error: 'invalid_token' } };
      if ((fresh.purchases || []).some(x => x.id === oid)) return { retry: true };
      const balance = cents(fresh.balance);
      if (balance < total) {
        return { status: 402, body: {
          error: 'insufficient_balance',
          message: `This order is $${total.toFixed(2)} and your balance is $${balance.toFixed(2)}. Top up your balance first.`,
          balance, total,
        } };
      }
      // the plan is written before the money moves, so a charged order can
      // always be finished or refunded from it
      await store().setJSON(rorderKey(fresh.id, oid), {
        id: oid, rid: fresh.id, name: fresh.name, tier, qty, unitPrice, total, discount: pct, at: Date.now(), attempts: 0, plan,
      }, { consistency: 'strong' });
      fresh.balance = cents(balance - total);
      fresh.purchases = [...(fresh.purchases || []), { id: oid, date: Date.now(), tier, qty, unitPrice, total, discount: pct, status: 'paid' }];
      await commitReseller(fresh);
      return { charged: true };
    });
  } catch (e) {
    if (e && e.code === 'balance_write_failed') {
      // if the deduction landed after all, the order shows as paid and the next info call finishes it
      await notify('RESELLER BALANCE CHECK FAILED', [`reseller: ${reseller.name}`, `order: ${oid}`, `total: $${total.toFixed(2)}`, 'finishes on the next info call if the charge landed'], 'error').catch(() => {});
      return json(409, { error: 'busy', message: 'The balance changed while ordering. Try again: the same order is never charged twice.' });
    }
    throw e;
  }

  if (res.busy) return json(409, { error: 'busy', message: 'Another order is still running. Try again in a moment.' });
  if (res.missing) return json(401, { error: 'invalid_token' });
  if (res.status) return json(res.status, res.body);
  const out = await runOrder(reseller, oid);
  return json(out.status, out.body);
}

/* give a key from stock (still on its holder address) to a buyer. */
async function assign(body, reseller) {
  if (await limited(`reseller:assign:${reseller.id}`, 30, 60_000)) return json(429, { error: 'rate_limited' });
  const key = String(body.key || '').trim().toUpperCase();
  const email = normEmail(body.email);
  if (!isEmail(email)) return json(400, { error: 'invalid_email' });
  const entry = (reseller.keys || []).find(k => k.key === key);
  if (!entry) return json(404, { error: 'no_key' });
  if (!isHolder(entry.email)) return json(409, { error: 'already_assigned', message: 'That key already belongs to a buyer.' });
  const cur = await store().get(orderKeyId(key), { type: 'json', consistency: 'strong' });
  if (!cur || cur.revoked) return json(409, { error: 'revoked', message: 'That key is revoked.' });
  const moved = await handOff(key, entry.email, email);
  if (!moved) return json(409, { error: 'busy', message: 'Try again in a moment.' });
  // the key is the buyer's now; the reseller's list follows under its lock
  const update = () => withReseller({ rec: reseller }, async rec => {
    const k = (rec.keys || []).find(x => x.key === key);
    if (k) { k.email = email; await commitReseller(rec); }
    return { done: true };
  }).catch(e => { console.error('slate reseller: assign list update failed', e); return { failed: true }; });
  let listed = await update();
  if (listed.busy) { await new Promise(r => setTimeout(r, 300)); listed = await update(); }
  const sent = await sendKeyEmail(moved);
  if (!sent.emailed) await queueEmail(moved, { kind: 'key' }, sent.reason);
  if (!listed.done) {
    return json(202, { ok: true, key, email, emailed: sent.emailed, listStale: true,
      message: 'The buyer has the key, but your list did not update. Assign it to the same address again to fix the list.' });
  }
  return json(200, { ok: true, key, email, emailed: sent.emailed });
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

  let reseller;
  try { reseller = await readReseller(token); } catch (e) {
    // store trouble is not a bad token: it never counts toward the lockout
    console.error('slate reseller: record read failed', e && e.message);
    return json(503, { error: 'unavailable', message: 'Try again in a moment.' });
  }
  if (!reseller || reseller.banned) {
    if (!reseller) await limited(`reseller:fail:${ip}`, 10, 900_000);
    return json(401, { error: 'invalid_token' });
  }

  if (action === 'info') {
    if (await resumeOrders(reseller)) reseller = (await getReseller(token)) || reseller;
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
      // what can be bought right now, so the form never offers a tier the server refuses
      tiers: Object.keys(TIERS).filter(id => { const t = sellableTier(id); return t && !t.bundle; })
        .map(id => ({ id, product: TIERS[id].product, label: TIERS[id].label, price: TIERS[id].price })),
    });
  }

  if (action === 'buy') return buy(token, body, reseller);
  if (action === 'assign') return assign(body, reseller);

  return json(400, { error: 'bad_action' });
};

export default serve(handle);
export {
  getReseller, listResellers, createReseller, rotateReseller, migrateResellers, creditReseller,
  setResellerBanned, withReseller, commitReseller, runOrder, resumeOrders, VOLUME_TIERS,
};
