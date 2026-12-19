// key record helpers for the admin, reseller and referral functions.
// core's saveOrder always rewrites order:{email}, which points the email at
// whatever key was saved last. here the email record only follows the key
// it already points at, so acting on a second key never hides the first.
import {
  store, getOrder, getOrderByKey, readKeyRecord, orderId, orderKeyId, keyId, normEmail, normKey, isKey,
} from './core.mjs';

const strong = { consistency: 'strong' };

export async function saveKeyRecord(acct) {
  const s = store();
  await s.setJSON(orderKeyId(acct.key), acct, strong);
  await s.set(keyId(acct.key), acct.email, strong);
  const cur = await getOrder(acct.email);
  if (!cur || cur.key === acct.key) await s.setJSON(orderId(acct.email), acct, strong);
  return acct;
}

// exactly this key's record, never the email's other key
export async function loadByKey(raw) {
  const key = normKey(raw);
  if (!isKey(key)) return null;
  const acct = await getOrderByKey(key);
  return acct && acct.key === key ? acct : null;
}

// every key an email holds: its email record plus the keys:{email} index.
// a store error throws: revoke all:true must never skip a key it could not read.
export async function keysForEmail(email) {
  const e = normEmail(email);
  const out = [];
  const seen = new Set();
  const primary = await getOrder(e);
  if (primary && primary.key) { out.push(primary); seen.add(primary.key); }
  const list = (await store().get(`keys:${e}`, { type: 'json', consistency: 'strong' })) || [];
  for (const k of list) {
    if (seen.has(k) || !isKey(k)) continue;
    const a = await readKeyRecord(k);
    // a stale index entry never pulls in a key held by another address
    if (a && a.key === k && normEmail(a.email) === e) { out.push(a); seen.add(a.key); }
  }
  return out;
}
