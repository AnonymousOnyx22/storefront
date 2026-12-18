// POST /admin  { action, ... }
// the seller dashboard. every call needs the x-admin-token header.
//
// actions: login stats list get revoke unrevoke reset unbind setresets
//          extend retier resend note export evidence release confirm pending
//          reseller-list reseller-create reseller-credit reseller-ban reseller-unban
//          backup backup-list backup-restore banwave
//          analytics changelog set-manifest send-reminders health
//
// actions on one key take { key } (any key, a bundle's second one included)
// or { email } (the key the email record points at). revoke takes all:true
// to revoke every key the email holds, for refunds.
//
// nothing here is reachable from the storefront: admin/index.html is noindex
// and nothing links to it. the token is the only door.
import { randomBytes } from 'node:crypto';
import {
  TIERS, PRODUCTS, maskKey, json, readBody, normEmail, isEmail, getOrder, issueKey, issueOrder,
  sendKeyEmail, queueEmail, expiresAt, touch, listOrders, searchOrders,
  adminRow, adminTokenOk, adminSession, overLimit, toCsv, limited, refOf, store,
  notifyRelease, peekPending, dropPending, claimPayment, alreadyFulfilled, markFulfilled,
  notify, clientIp, serve,
} from '../lib/core.mjs';
import { listResellers, saveReseller, creditReseller, setResellerBanned } from './reseller.mjs';
import { saveKeyRecord, loadByKey, keysForEmail } from '../lib/records.mjs';
import { runBackup, listBackups, readBackup, restore } from '../lib/backup.mjs';
import { dueReminders } from './expiry-reminder.mjs';

const DAY = 864e5;

const need = (cond, msg) => { if (!cond) throw Object.assign(new Error(msg), { code: msg }); };

/* every ticket the support form has opened, newest first */
async function ticketRows() {
  const s = store();
  const out = [];
  for await (const page of s.list({ prefix: 'ticket:', paginate: true })) {
    for (const b of page.blobs || []) {
      const t = await s.get(b.key, { type: 'json' });
      if (t) out.push(t);
    }
  }
  return out.sort((a, b) => (b.at || 0) - (a.at || 0));
}

function auth(event) {
  const h = event.headers || {};
  if (!process.env.ADMIN_TOKEN) return 'no_admin_token';
  if (!adminTokenOk(h)) return 'bad_token';
  return null;
}

function stats(rows) {
  const now = Date.now();
  const live = rows.filter(r => !r.revoked && !(expiresAt(r) != null && now > expiresAt(r)));
  const byTier = {};
  for (const t of Object.keys(TIERS)) byTier[t] = rows.filter(r => r.tier === t).length;
  const revenue = rows.reduce((n, r) => n + Number(r.spent || 0), 0);
  const productOf = r => { const t = TIERS[r.tier]; return (t && t.product) || 'onyx'; };
  const byProduct = {};
  for (const r of rows) {
    const p = productOf(r);
    if (!byProduct[p]) byProduct[p] = { orders: 0, live: 0, revenue: 0 };
    byProduct[p].orders++;
    byProduct[p].revenue += Number(r.spent || 0);
    if (!r.revoked && !(expiresAt(r) != null && now > expiresAt(r))) byProduct[p].live++;
  }
  return {
    orders: rows.length,
    live: live.length,
    revoked: rows.filter(r => r.revoked).length,
    bound: rows.filter(r => r.machine).length,
    revenue,
    byTier,
    byProduct,
    last24: rows.filter(r => (r.created || 0) > now - DAY).length,
    last7: rows.filter(r => (r.created || 0) > now - 7 * DAY).length,
  };
}

/* the key the call names, or the email's current key */
async function load(body) {
  if (body && body.key) {
    const acct = await loadByKey(body.key);
    need(acct, 'no_order');
    return acct;
  }
  const acct = await getOrder(normEmail(body && body.email));
  need(acct, 'no_order');
  return acct;
}

/* new expiry for a timed key moved by days, counted from its current
   expiry. adding never lands earlier than now plus days on an expired key,
   and never shortens a live one. */
export function shiftExpiry(acct, days, now = Date.now()) {
  const t = TIERS[acct.tier];
  const exp = expiresAt(acct);
  const next = days > 0 ? Math.max(exp, now) + days * DAY : exp + days * DAY;
  acct.started = next - t.days * DAY;
  return next;
}

// manifest urls: https on the site's own host (or one listed in UPDATE_URL_HOSTS)
export function manifestHostOk(u) {
  const hosts = String(process.env.UPDATE_URL_HOSTS || 'useslate.net').split(',').map(h => h.trim().toLowerCase()).filter(Boolean);
  const h = u.hostname.toLowerCase();
  return hosts.some(a => h === a || h.endsWith(`.${a}`));
}

const handle = async event => {
  if (event.httpMethod !== 'POST') return json(405, { error: 'method_not_allowed' });

  const ip = clientIp(event);
  if (await limited(`admin:${ip}`, 300)) return json(429, { error: 'rate_limited' });

  // ten wrong tokens or codes from one address lock it out for 15 minutes.
  if (await overLimit(`admin:fail:${ip}`, 10, 900_000)) return json(429, { error: 'rate_limited' });
  const bad = auth(event);
  if (bad) {
    if (bad === 'bad_token') await limited(`admin:fail:${ip}`, 10, 900_000);
    return json(403, { error: bad });
  }

  const body = readBody(event);
  const action = String(body.action || '');

  try {
    if (action === 'login') {
      const rows = await listOrders();
      const tickets = await ticketRows();
      return json(200, {
        ok: true,
        session: process.env.ADMIN_TOTP_SECRET ? adminSession() : undefined,
        stats: { ...stats(rows), ticketsOpen: tickets.filter(t => t.status !== 'closed').length },
      });
    }

    if (action === 'stats') {
      return json(200, { ok: true, stats: stats(await listOrders()) });
    }

    if (action === 'health') {
      const s = store();
      let backup = null, reminders = null, bot = null;
      try { backup = JSON.parse(await s.get('health:backup', { type: 'text' }) || 'null'); } catch {}
      try { reminders = JSON.parse(await s.get('health:reminders', { type: 'text' }) || 'null'); } catch {}
      try { bot = JSON.parse(await s.get('health:bot', { type: 'text' }) || 'null'); } catch {}
      return json(200, { ok: true, backup, reminders, bot });
    }

    if (action === 'list') {
      const rows = searchOrders(await listOrders(), body.q);
      const per = Math.min(Math.max(Number(body.per) || 40, 1), 200);
      const page = Math.max(Number(body.page) || 1, 1);
      const slice = rows.slice((page - 1) * per, page * per);
      return json(200, {
        ok: true,
        total: rows.length,
        page, per,
        rows: slice.map(adminRow),
        stats: { ...stats(rows), ticketsOpen: (await ticketRows()).filter(t => t.status !== 'closed').length },
      });
    }

    if (action === 'export') {
      const rows = searchOrders(await listOrders(), body.q).map(adminRow);
      const csv = toCsv(rows, ['email', 'key', 'tier', 'created', 'started', 'expires', 'resets', 'revoked', 'spent', 'orders', 'note']);
      return json(200, { ok: true, csv, count: rows.length });
    }

    if (action === 'get') {
      const acct = await load(body);
      const keys = (await keysForEmail(acct.email)).map(a => ({ key: a.key, tier: a.tier, revoked: Boolean(a.revoked), expires: expiresAt(a) }));
      return json(200, { ok: true, row: adminRow(acct), keys, ref: refOf(acct.email) });
    }

    if (action === 'revoke' || action === 'unrevoke') {
      const acct = await load(body);
      // all: every key the email holds, so a refunded bundle leaves nothing working
      const targets = body.all ? await keysForEmail(acct.email) : [acct];
      const note = String(body.note || '').slice(0, 200) || null;
      for (const a of targets) {
        a.revoked = action === 'revoke';
        a.revokedAt = a.revoked ? Date.now() : null;
        touch(a, action, note);
        await saveKeyRecord(a);
      }
      const mine = targets.find(a => a.key === acct.key) || acct;
      return json(200, { ok: true, row: adminRow(mine), count: targets.length, keys: targets.map(a => a.key) });
    }

    if (action === 'unbind') {
      const acct = await load(body);
      const was = acct.machine && acct.machine.name;
      acct.machine = null;
      touch(acct, 'unbind', was || null);
      await saveKeyRecord(acct);
      return json(200, { ok: true, row: adminRow(acct) });
    }

    if (action === 'reset') {
      // free reset: unbind and put the tier's allowance back
      const acct = await load(body);
      const t = TIERS[acct.tier];
      acct.machine = null;
      acct.resets = t && t.resets === Infinity ? null : (t ? t.resets : acct.resets);
      touch(acct, 'reset+', String(body.note || 'support reset').slice(0, 200));
      await saveKeyRecord(acct);
      return json(200, { ok: true, row: adminRow(acct) });
    }

    if (action === 'setresets') {
      const acct = await load(body);
      const n = body.n === null ? null : Math.max(0, Number(body.n) || 0);
      acct.resets = n;
      touch(acct, 'setresets', String(n));
      await saveKeyRecord(acct);
      return json(200, { ok: true, row: adminRow(acct) });
    }

    if (action === 'extend') {
      const acct = await load(body);
      const raw = Number(body.days) || 0;
      const days = Math.max(-3650, Math.min(raw, 3650));
      need(days !== 0, 'days_required');
      const t = TIERS[acct.tier];
      if (!t || t.days == null) return json(400, { error: 'tier_never_expires' });
      const next = shiftExpiry(acct, days);
      touch(acct, 'extend', `${days > 0 ? '+' : ''}${days}d, now ends ${new Date(next).toISOString().slice(0, 10)}`);
      await saveKeyRecord(acct);
      return json(200, { ok: true, row: adminRow(acct) });
    }

    if (action === 'retier') {
      const acct = await load(body);
      const t = Object.hasOwn(TIERS, String(body.tier)) ? TIERS[body.tier] : null;
      need(t && !t.bundle, 'bad_tier');
      acct.tier = body.tier;
      acct.resets = t.resets === Infinity ? null : t.resets;
      acct.started = Date.now();
      touch(acct, 'retier', t.label);
      await saveKeyRecord(acct);
      return json(200, { ok: true, row: adminRow(acct) });
    }

    if (action === 'resend') {
      const acct = await load(body);
      const sent = await sendKeyEmail(acct);
      touch(acct, 'resend', sent.emailed ? 'sent' : `failed: ${sent.reason}`);
      await saveKeyRecord(acct);
      return json(200, { ok: true, emailed: sent.emailed, reason: sent.reason || null });
    }

    if (action === 'note') {
      const acct = await load(body);
      acct.note = String(body.note || '').slice(0, 500) || null;
      touch(acct, 'note', acct.note);
      await saveKeyRecord(acct);
      return json(200, { ok: true, row: adminRow(acct) });
    }

    if (action === 'issue') {
      // comp a key, for a refund-in-kind or a replacement
      const email = normEmail(body.email);
      const t = Object.hasOwn(TIERS, String(body.tier)) ? TIERS[body.tier] : null;
      need(isEmail(email), 'invalid_email');
      need(t && !t.retired && !t.bundle, 'bad_tier');
      const acct = await issueKey(email, body.tier, await getOrder(email));
      touch(acct, 'comped', `by admin · ${t.label}`);
      await saveKeyRecord(acct);
      const sent = await sendKeyEmail(acct);
      if (!sent.emailed) await queueEmail(acct, { kind: 'key' }, sent.reason);
      return json(200, { ok: true, row: adminRow(acct), emailed: sent.emailed });
    }

    if (action === 'tickets') {
      const rows = await ticketRows();
      const open = rows.filter(t => t.status !== 'closed');
      return json(200, { ok: true, total: rows.length, open: open.length, rows: rows.slice(0, 200) });
    }

    if (action === 'ticket-close' || action === 'ticket-open') {
      const id = String(body.id || '').toUpperCase();
      const rec = await store().get(`ticket:${id}`, { type: 'json' });
      need(rec, 'no_ticket');
      rec.status = action === 'ticket-open' ? 'open' : 'closed';
      rec.closedAt = rec.status === 'closed' ? Date.now() : null;
      await store().setJSON(`ticket:${id}`, rec);
      return json(200, { ok: true, ticket: rec });
    }

    if (action === 'confirm') {
      // confirm a manual payment (paypal f&f) and issue the key
      // same shape as the webhook: one shot per reference, bundles get both
      // keys, an upgrade changes the key it was bought for, and the pending
      // order stays until the keys exist.
      const ref = String(body.ref || '').trim().slice(0, 120);
      const provider = String(body.provider || 'paypal').trim().replace(/[^a-z0-9_-]/gi, '').slice(0, 30);
      need(ref && provider, 'ref_required');
      need(!(await alreadyFulfilled(provider, ref)), 'already_fulfilled');
      need(await claimPayment(provider, ref), 'busy');
      const pending = await peekPending(provider, ref);
      need(pending, 'no_pending_order');
      const email = normEmail(pending.email);
      const tier = pending.tier;
      need(isEmail(email) && Object.hasOwn(TIERS, String(tier)), 'bad_pending_data');
      const issued = [];
      if (TIERS[tier].bundle) {
        issued.push(...(await issueOrder(email, tier, null)));
      } else {
        let existing = null;
        if (pending.upgrade && pending.key) {
          const byKey = await loadByKey(pending.key);
          if (byKey && normEmail(byKey.email) === email) existing = byKey;
        }
        if (!existing) existing = await getOrder(email);
        issued.push(await issueKey(email, tier, existing, { upgrade: Boolean(pending.upgrade) }));
      }
      const acct = issued[0];
      acct.evidence = [{ provider, ref, paidAt: new Date().toISOString(), manual: true }, ...(Array.isArray(acct.evidence) ? acct.evidence : [])].slice(0, 10);
      for (const a of issued) {
        touch(a, 'confirmed', `manual ${provider} · ${ref}`);
        await saveKeyRecord(a);
      }
      await markFulfilled(provider, ref);
      await dropPending(provider, ref);
      try { await store().setJSON(`paidref:${provider}:${ref}`, { keys: issued.map(a => a.key), email }); } catch (e) { /* index only */ }
      let sent = { emailed: true };
      for (const a of issued) {
        const r = await sendKeyEmail(a);
        if (!r.emailed) { sent = r; await queueEmail(a, { kind: 'key' }, r.reason); }
      }
      await notify('SALE', [], 'sale', [
        { name: 'key', value: maskKey(acct.key) },
        { name: 'tier', value: TIERS[tier].label },
        { name: 'price', value: `$${TIERS[tier].price}` },
        { name: 'buyer', value: email },
        { name: 'provider', value: `${provider} (manual)` },
        { name: 'email', value: sent.emailed ? 'delivered' : `FAILED: ${sent.reason || 'unknown'}` },
      ]).catch(() => {});
      return json(200, { ok: true, row: adminRow(acct), emailed: sent.emailed });
    }

    if (action === 'pending') {
      // list pending manual payments awaiting confirmation
      const s = store();
      const rows = [];
      for await (const page of s.list({ prefix: 'pay:paypal:', paginate: true })) {
        for (const { key } of page.blobs || []) {
          const data = await s.get(key, { type: 'json' });
          if (data) rows.push({ ref: key.replace('pay:paypal:', ''), email: data.email, tier: data.tier, at: data.at });
        }
      }
      return json(200, { ok: true, rows: rows.sort((a, b) => (b.at || 0) - (a.at || 0)).slice(0, 200) });
    }

    if (action === 'release') {
      const ver = String(body.version || '').slice(0, 40);
      const changes = Array.isArray(body.changes) ? body.changes.map(c => String(c).slice(0, 200)) : [];
      if (!ver) return json(400, { error: 'version_required' });
      const sent = await notifyRelease(ver, changes);
      return json(200, { ok: true, ...sent });
    }

    if (action === 'banwave') {
      const product = String(body.product || 'onyx').toLowerCase();
      need(Object.hasOwn(PRODUCTS, product) && product !== 'bundle', 'bad_product');
      const extendDays = Math.max(1, Math.min(Math.floor(Number(body.extend)) || 3, 30));
      const message = String(body.message || '').slice(0, 500) || `A ban wave has been detected. All active ${product} keys have been extended by ${extendDays} day(s) as compensation.`;
      // a double click must not pay out twice
      if (!body.force && await limited(`admin:banwave:${product}`, 1, 600_000)) return json(409, { error: 'banwave_ran_recently' });

      const rows = await listOrders();
      const now = Date.now();
      let extended = 0;
      for (const row of rows) {
        // work on the freshest copy of this exact key
        const acct = await loadByKey(row.key);
        if (!acct || acct.revoked) continue;
        const t = TIERS[acct.tier];
        if (!t || (t.product || 'onyx') !== product) continue;
        if (t.days == null) continue; // permanent keys
        const exp = expiresAt(acct);
        if (exp == null || exp <= now) continue; // already expired
        shiftExpiry(acct, extendDays, now);
        touch(acct, 'banwave', `+${extendDays}d compensation`);
        await saveKeyRecord(acct);
        extended++;
      }

      // post to Discord announcements
      const announceHook = process.env.DISCORD_WEBHOOK_URL || '';
      if (announceHook) {
        await fetch(announceHook, {
          method: 'POST',
          signal: AbortSignal.timeout(10000),
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            username: 'Slate',
            embeds: [{
              title: `BAN WAVE DETECTED`,
              description: message,
              color: 0xc0464f,
              fields: [
                { name: 'product', value: product, inline: true },
                { name: 'keys extended', value: `${extended} (+${extendDays}d)`, inline: true },
              ],
              timestamp: new Date().toISOString(),
            }],
          }),
        }).catch(() => {});
      }

      return json(200, { ok: true, extended, extendDays, message });
    }

    if (action === 'reseller-list') {
      const resellers = await listResellers();
      return json(200, { ok: true, resellers });
    }

    if (action === 'reseller-create') {
      const name = String(body.name || '').trim().slice(0, 40);
      need(name, 'name_required');
      const token = randomBytes(24).toString('base64url');
      const reseller = { name, token, created: Date.now(), keys: [], totalSpent: 0, balance: 0, banned: false };
      await saveReseller(reseller);
      return json(200, { ok: true, reseller });
    }

    /* load prepaid balance after the reseller has actually paid you. bulk keys
       can only be bought against this balance. a negative amount takes it back. */
    if (action === 'reseller-credit') {
      const token = String(body.token || '').trim();
      const amount = Math.round(Number(body.amount) * 100) / 100;
      const res = await creditReseller(token, amount, body.note);
      if (res.busy) return json(409, { error: 'busy' });
      need(!res.missing, 'no_reseller');
      need(!res.error, res.error);
      const reseller = res.reseller;
      await notify('RESELLER BALANCE', [], 'sale', [
        { name: 'reseller', value: reseller.name },
        { name: 'change', value: `${amount > 0 ? '+' : ''}$${amount.toFixed(2)}` },
        { name: 'balance', value: `$${reseller.balance.toFixed(2)}` },
      ]).catch(() => {});
      return json(200, { ok: true, reseller });
    }

    if (action === 'reseller-ban' || action === 'reseller-unban') {
      const token = String(body.token || '').trim();
      const res = await setResellerBanned(token, action === 'reseller-ban');
      if (res.busy) return json(409, { error: 'busy' });
      need(!res.missing, 'no_reseller');
      return json(200, { ok: true, reseller: res.reseller });
    }

    if (action === 'backup') {
      const out = await runBackup({ reason: 'admin' });
      return json(out.ok ? 200 : 500, out);
    }

    if (action === 'backup-list') {
      return json(200, { ok: true, backups: (await listBackups()).reverse() });
    }

    /* dry run unless apply:true. never deletes; a record that changed since
       the backup is kept unless force:true. prefix limits it to one kind. */
    if (action === 'backup-restore') {
      const snap = await readBackup(String(body.name || ''));
      const prefix = String(body.prefix || '').slice(0, 40);
      const apply = body.apply === true;
      if (apply && await limited('admin:restore', 3, 600_000)) return json(429, { error: 'rate_limited' });
      const out = await restore(snap, { prefix, apply, force: body.force === true });
      if (apply) {
        await notify('BACKUP RESTORED', [`from: ${body.name}`, `prefix: ${prefix || 'all'}`, `written: ${out.written}`, `kept newer: ${out.keptNewer.n}`, body.force ? 'forced' : ''], 'error').catch(() => {});
      }
      return json(200, { ok: true, from: body.name, createdAt: snap.createdAt, ...out });
    }

    /* everything kept on one key, for a dispute or chargeback reply */
    if (action === 'evidence') {
      const acct = await load(body);
      const s = store();
      const t = TIERS[acct.tier] || {};
      const payments = [];
      for (const prefix of ['paidref:', 'cap:']) {
        for await (const page of s.list({ prefix, paginate: true })) {
          for (const b of page.blobs || []) {
            const idx = await s.get(b.key, { type: 'json' }).catch(() => null);
            if (idx && Array.isArray(idx.keys) && idx.keys.includes(acct.key)) payments.push({ index: b.key, keys: idx.keys, email: idx.email });
          }
        }
      }
      const others = (await keysForEmail(acct.email)).filter(a => a.key !== acct.key)
        .map(a => ({ key: a.key, tier: a.tier, created: a.created || null, revoked: Boolean(a.revoked) }));
      const tickets = (await ticketRows()).filter(x => normEmail(x.email) === normEmail(acct.email) || x.key === acct.key);
      return json(200, { ok: true, evidence: {
        generatedAt: new Date().toISOString(),
        key: acct.key, email: acct.email, product: t.product || null, tier: acct.tier, tierLabel: t.label || null,
        listPrice: t.price ?? null, spent: Number(acct.spent || 0), orders: Number(acct.orders || 0),
        created: acct.created || null, started: acct.started || null, expires: expiresAt(acct),
        revoked: Boolean(acct.revoked), revokedAt: acct.revokedAt || null, reseller: acct.reseller || null,
        machine: acct.machine || null, lastReset: acct.lastReset || null, discordId: acct.discordId || null,
        history: acct.history || [], payments: acct.evidence || [], paymentIndex: payments,
        otherKeys: others, tickets,
      } });
    }

    if (action === 'analytics') {
      const s = store();
      const days = Math.min(Math.max(Number(body.days) || 7, 1), 30);
      const result = [];
      for (let i = 0; i < days; i++) {
        const d = new Date(Date.now() - i * 864e5).toISOString().slice(0, 10);
        const counts = {};
        let total = 0;
        // scan per-page keys (hits:{date}:{page})
        let cursor;
        for (let guard = 0; guard < 10; guard++) {
          const page = await s.list({ prefix: `hits:${d}:`, cursor });
          for (const b of page.blobs || []) {
            const pg = b.key.slice(`hits:${d}:`.length);
            const n = Number(await s.get(b.key, { type: 'text' }).catch(() => '0')) || 0;
            if (n) { counts[pg] = n; total += n; }
          }
          if (!page.cursor) break;
          cursor = page.cursor;
        }
        // fallback: read legacy single-blob format
        if (!total) {
          try {
            const legacy = await s.get(`hits:${d}`, { type: 'json' });
            if (legacy) { Object.assign(counts, legacy); total = legacy._total || 0; }
          } catch {}
        }
        if (total) { counts._total = total; result.push({ date: d, counts }); }
      }
      return json(200, { ok: true, days: result });
    }

    if (action === 'set-manifest') {
      const product = String(body.product || 'onyx').toLowerCase();
      const version = String(body.version || '').trim();
      need(version, 'version_required');
      need(/^\d+\.\d+\.\d+$/.test(version), 'bad_version');
      need(['onyx', 'flint'].includes(product), 'bad_product');
      // clients download and run this file, so it has to be https on our
      // own host and pinned to a sha256
      const url = String(body.url || '').trim();
      let u = null;
      try { u = new URL(url); } catch {}
      need(u, 'url_required');
      need(u.protocol === 'https:' && !u.username && !u.password, 'url_must_be_https');
      need(manifestHostOk(u), 'url_host_not_allowed');
      const hash = String(body.hash || '').trim().toLowerCase();
      need(/^[0-9a-f]{64}$/.test(hash), 'sha256_required');
      const manifest = {
        version,
        url: u.href,
        hash,
        notes: String(body.notes || '').slice(0, 500),
        mandatory: Boolean(body.mandatory),
        updatedAt: Date.now(),
      };
      await store().setJSON(`manifest:${product}`, manifest);

      // auto-append to changelog entries
      const changelogKey = `changelog:${product}`;
      let entries = [];
      try { entries = await store().get(changelogKey, { type: 'json' }) || []; } catch {}
      entries.unshift({
        version,
        notes: manifest.notes,
        date: new Date().toISOString().slice(0, 10),
        mandatory: manifest.mandatory,
      });
      entries = entries.slice(0, 100);
      await store().setJSON(changelogKey, entries);

      // notify discord
      await notifyRelease(version, manifest.notes ? [manifest.notes] : []).catch(() => {});

      return json(200, { ok: true, manifest });
    }

    if (action === 'changelog') {
      const product = String(body.product || 'onyx').toLowerCase();
      const changelogKey = `changelog:${product}`;
      let entries = [];
      try { entries = await store().get(changelogKey, { type: 'json' }) || []; } catch {}
      return json(200, { ok: true, entries });
    }

    if (action === 'revenue-analytics') {
      const rows = await listOrders();
      const days = Math.min(Math.max(Number(body.days) || 30, 1), 90);
      const now = Date.now();
      const daily = [];
      for (let i = days - 1; i >= 0; i--) {
        const d = new Date(now - i * DAY).toISOString().slice(0, 10);
        let rev = 0, count = 0;
        const byProd = {};
        for (const r of rows) {
          const cd = new Date(r.created || 0).toISOString().slice(0, 10);
          if (cd !== d) continue;
          const amt = Number(r.spent || 0);
          rev += amt;
          count++;
          const prod = (TIERS[r.tier] && TIERS[r.tier].product) || 'onyx';
          if (!byProd[prod]) byProd[prod] = { rev: 0, count: 0 };
          byProd[prod].rev += amt;
          byProd[prod].count++;
        }
        daily.push({ date: d, revenue: rev, orders: count, byProduct: byProd });
      }
      const totals = { revenue: 0, orders: 0, byProduct: {} };
      for (const d of daily) {
        totals.revenue += d.revenue;
        totals.orders += d.orders;
        for (const [p, v] of Object.entries(d.byProduct)) {
          if (!totals.byProduct[p]) totals.byProduct[p] = { rev: 0, count: 0 };
          totals.byProduct[p].rev += v.rev;
          totals.byProduct[p].count += v.count;
        }
      }
      return json(200, { ok: true, daily, totals });
    }

    if (action === 'send-reminders') {
      // a preview only: the scheduled job sends them
      const orders = await listOrders();
      const now = Date.now();
      const due = await dueReminders(orders, now);
      const pending1 = due.filter(a => expiresAt(a) - now <= DAY).length;
      const pending3 = due.length - pending1;
      return json(200, { ok: true, pending3day: pending3, pending1day: pending1, total: orders.length,
        hint: 'POST to /expiry-reminder with admin token to send these' });
    }

    return json(400, { error: 'bad_action' });
  } catch (e) {
    if (e && e.code) return json(400, { error: e.code });
    console.error('slate admin:', e);
    return json(500, { error: 'server_error' });
  }
};

// v1 handler shim loses the blob context; serve() runs it as a v2 function.
export default serve(handle);
