// POST /ticket { email, key?, subject, body }
// a support ticket that lands in the seller console instead of a mailbox.
// no email is sent anywhere: nothing about this path needs a domain, a DNS
// record or a provider account, which is the point.
import { randomBytes } from 'node:crypto';
import { json, readBody, isEmail, normEmail, normKey, isKey, store, limited, notify, siteUrl, maskKey, mdSafe, getOrderByKey, canonEmail, serve } from '../lib/core.mjs';
import { ipTag } from '../lib/public.mjs';

export const ticketId = () => randomBytes(4).toString('hex').toUpperCase();

const handle = async event => {
  if (event.httpMethod !== 'POST') return json(405, { error: 'method_not_allowed' });

  if (await limited(`ticket:ip:${ipTag(event)}`, 6, 300_000)) return json(429, { error: 'rate_limited' });

  const body = readBody(event);
  const email = normEmail(body.email);
  const subject = String(body.subject || '').trim().slice(0, 120);
  const text = String(body.body || '').trim().slice(0, 4000);
  const key = body.key ? normKey(body.key) : '';

  if (!isEmail(email)) return json(400, { error: 'invalid_email' });
  if (subject.length < 3) return json(400, { error: 'subject_too_short' });
  if (text.length < 10) return json(400, { error: 'body_too_short' });
  if (key && !isKey(key)) return json(400, { error: 'invalid_key' });
  // per address and caller: a ticket mails no one, so a cap on the address
  // alone would only let anyone keep a buyer from opening tickets. the
  // per-ip cap above stops floods.
  if (await limited(`ticket:${canonEmail(email)}:${ipTag(event)}`, 4, 600_000)) return json(429, { error: 'rate_limited' });

  /* anyone can type any key, so staff see whether it belongs to this email
     before trusting a claim about it. */
  let keyOwned = null;
  if (key) {
    const order = await getOrderByKey(key).catch(() => null);
    keyOwned = Boolean(order && order.email && canonEmail(order.email) === canonEmail(email));
  }

  const id = ticketId();
  const rec = {
    id,
    email,
    key: key || null,
    keyOwned,
    subject,
    body: text,
    at: Date.now(),
    status: 'open',
  };

  try {
    await store().setJSON(`ticket:${id}`, rec);
  } catch (e) {
    console.error('slate ticket:', e);
    return json(500, { error: 'store_failed' });
  }

  /* the ticket is already safe in blobs. a dead webhook must never cost the
     buyer their submission, so this is fire and forget. */
  await notify(`TICKET #${id.slice(-6)}`, [mdSafe(subject)], 'warn', [
    { name: 'from', value: email },
    ...(rec.key ? [{ name: 'key', value: `${maskKey(rec.key)} (${keyOwned ? 'matches this email' : 'NOT this email'})` }] : []),
    { name: 'message', value: mdSafe(text.slice(0, 800)), inline: false },
    { name: 'admin', value: `[open console](${siteUrl()}/admin)`, inline: false },
  ]).catch(() => {});

  return json(200, { ok: true, id });
};

// v1 handler shim loses the blob context; serve() runs it as a v2 function.
export default serve(handle, { browser: true });
