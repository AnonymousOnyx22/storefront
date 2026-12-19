// POST /admin  { action, ... }
// the seller dashboard. login needs the x-admin-token header (and x-admin-totp
// when 2FA is on); every other call can use the x-admin-session it returns.
//
// actions: login sessions session-revoke stats list get revoke unrevoke reset unbind discord-unbind setresets
//          extend retier resend note export evidence release confirm pending undo-payment
//          reseller-list reseller-create reseller-credit reseller-ban reseller-unban
//          reseller-rotate reseller-reconcile
//          backup backup-list backup-restore banwave
//          analytics changelog set-manifest send-reminders health
//
// actions on one key take { key } (any key, a bundle's second one included)
// or { email } (the key the email record points at). revoke takes all:true
// to revoke every key the email holds (a ban, not a refund). undo-payment
// { provider, ref } takes back exactly what one payment added, for a refund.
//
// nothing here is reachable from the storefront: admin/index.html is noindex
// and nothing links to it. the token (or a session it bought) is the only door.
import { randomBytes } from 'node:crypto';
import {
  TIERS, PRODUCTS, maskKey, maskEmail, json, readBody, normEmail, isEmail, getOrder, issueKey,
  sendKeyEmail, queueEmail, expiresAt, touch, searchOrders,
  adminRow, adminAuth, adminSession, listAdminSessions, revokeAdminSessions, overLimit, toCsv, limited, refOf, store,
  notifyRelease, peekPending, dropPending, claimPayment, releaseClaim, alreadyFulfilled, markFulfilled,
  readIntent, writeIntent, readPending, planOrder, commitIssue, notify, clientIp, serve, readKeyRecord, withEmailLock,
  orderRows, pool, isRevoked,
} from '../lib/core.mjs';
import { removeRole } from '../lib/discord.mjs';
import { bindId } from './discord-interactions.mjs';
import { refreshPlan, applied, liveOf, payEffect, undoPayment } from './payment-webhook.mjs';
import {
  listResellers, createReseller, creditReseller, setResellerBanned, rotateReseller, migrateResellers, resumeOrders, adminView,
} from './reseller.mjs';
import { saveKeyRecord, loadByKey, keysForEmail } from '../lib/records.mjs';
import { runBackup, listBackups, readBackup, restore } from '../lib/backup.mjs';
import { dueReminders } from './expiry-reminder.mjs';
import { manifestHostOk } from '../lib/versions.mjs';

const DAY = 864e5;

const need = (cond, msg) => { if (!cond) throw Object.assign(new Error(msg), { code: msg }); };
// a sync function has 10 s: index and scan reads stop well before that
const READ_BUDGET = 4000;

/* every ticket the support form has opened, newest first */
async function ticketRows() {
  const s = store();
  const keys = [];
  for await (const page of s.list({ prefix: 'ticket:', paginate: true })) {
    for (const b of page.blobs || []) keys.push(b.key);
  }
  const out = [];
  await pool(keys, 16, async k => {
    const t = await s.get(k, { type: 'json' }).catch(() => null);
    if (t) out.push(t);
  });
  return out.sort((a, b) => (b.at || 0) - (a.at || 0));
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

/* change one key under its buyer's address lock (the one payments, refunds
   and confirms take), on a copy read fresh under the lock, so a payment
   landing now is not written over and a stale copy is never written back.
   a held lock answers busy (503); the console retries. */
async function withKey(body, fn) {
  const first = await load(body);
  const res = await withEmailLock(first.email, async () => {
    const acct = await readKeyRecord(first.key);
    need(acct && normEmail(acct.email) === normEmail(first.email), 'no_order');
    return fn(acct);
  });
  need(!res.busy, 'busy');
  return res.value;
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

const handle = async event => {
  if (event.httpMethod !== 'POST') return json(405, { error: 'method_not_allowed' });

  const ip = clientIp(event);
  if (await limited(`admin:${ip}`, 300)) return json(429, { error: 'rate_limited' });

  // ten wrong tokens or codes from one address lock it out for 15 minutes.
  // an expired or revoked session sent alone does not count.
  if (await overLimit(`admin:fail:${ip}`, 10, 900_000)) return json(429, { error: 'rate_limited' });
  const who = await adminAuth(event.headers || {});
  if (!who.ok) {
    if (who.count) await limited(`admin:fail:${ip}`, 10, 900_000);
    // the right token with a wrong or missing code: alert, at most every 10 minutes
    if (who.tokenOk && !(await limited('admin:codealert', 1, 600_000))) {
      await notify('ADMIN: right token, wrong code', [`from ${ip}`, 'if this was not you, rotate ADMIN_TOKEN'], 'error').catch(() => {});
    }
    return json(403, { error: who.reason });
  }

  const body = readBody(event);
  const action = String(body.action || '');

  try {
    if (action === 'login') {
      // a session is only minted by a fresh unlock (token, plus a code when
      // 2FA is on): renewing one from a session would let a stolen one live forever.
      // it is minted first: the code is already used, so a slow index read
      // must not cost the admin the session.
      const session = who.via === 'session' ? undefined
        : await adminSession({ ip, ua: (event.headers || {})['user-agent'], mfa: who.via === 'totp' });
      // a short index refresh for the stats; the keys tab repaints them.
      const { rows, complete } = await orderRows({ budgetMs: 2500 }).catch(() => ({ rows: [], complete: false }));
      return json(200, {
        ok: true,
        session,
        stats: stats(rows),
        indexComplete: complete,
      });
    }

    if (action === 'sessions') {
      const rows = await listAdminSessions();
      return json(200, { ok: true, rows: rows.map(r => ({ ...r, current: r.sid === who.sid })) });
    }

    if (action === 'session-revoke') {
      // all:true ends every session (this one too); sid ends one; neither ends the caller's own (sign out)
      const sid = body.all === true ? null : String(body.sid || who.sid || '');
      return json(200, { ok: true, revoked: await revokeAdminSessions(sid) });
    }

    if (action === 'stats') {
      const { rows, complete } = await orderRows({ budgetMs: READ_BUDGET });
      return json(200, { ok: true, stats: stats(rows), indexComplete: complete });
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
      const all = await orderRows({ budgetMs: READ_BUDGET });
      const rows = searchOrders(all.rows, body.q);
      const per = Math.min(Math.max(Number(body.per) || 40, 1), 200);
      const page = Math.max(Number(body.page) || 1, 1);
      const slice = rows.slice((page - 1) * per, page * per);
      return json(200, {
        ok: true,
        total: rows.length,
        page, per,
        rows: slice.map(adminRow),
        indexComplete: all.complete,
        // the dashboard figures are for the whole shop, not the search
        stats: { ...stats(all.rows), ticketsOpen: (await ticketRows()).filter(t => t.status !== 'closed').length },
      });
    }

    if (action === 'export') {
      const all = await orderRows({ budgetMs: READ_BUDGET });
      need(all.complete, 'index_building');
      const rows = searchOrders(all.rows, body.q).map(adminRow);
      const csv = toCsv(rows, ['email', 'key', 'tier', 'created', 'started', 'expires', 'resets', 'revoked', 'spent', 'orders', 'note']);
      return json(200, { ok: true, csv, count: rows.length });
    }

    if (action === 'get') {
      const acct = await load(body);
      const keys = (await keysForEmail(acct.email)).map(a => ({ key: a.key, tier: a.tier, revoked: Boolean(a.revoked), expires: expiresAt(a) }));
      return json(200, { ok: true, row: adminRow(acct), keys, ref: refOf(acct.email) });
    }

    if (action === 'revoke' || action === 'unrevoke') {
      const note = String(body.note || '').slice(0, 200) || null;
      return await withKey(body, async acct => {
        // all: every key the email holds (a ban). a refund is undo-payment, which
        // leaves alone keys and time the refunded payment did not add.
        // each one read strictly: a key that cannot be read is an error, not skipped.
        const targets = body.all
          ? (await Promise.all((await keysForEmail(acct.email)).map(a => readKeyRecord(a.key))))
            .filter(a => a && normEmail(a.email) === normEmail(acct.email))
          : [acct];
        if (!targets.some(a => a.key === acct.key)) targets.unshift(acct);
        for (const a of targets) {
          a.revoked = action === 'revoke';
          a.revokedAt = a.revoked ? Date.now() : null;
          touch(a, action, note);
          await saveKeyRecord(a);
        }
        const mine = targets.find(a => a.key === acct.key) || acct;
        return json(200, { ok: true, row: adminRow(mine), count: targets.length, keys: targets.map(a => a.key) });
      });
    }

    if (action === 'unbind') {
      return await withKey(body, async acct => {
        const was = acct.machine && acct.machine.name;
        acct.machine = null;
        touch(acct, 'unbind', was || null);
        await saveKeyRecord(acct);
        return json(200, { ok: true, row: adminRow(acct) });
      });
    }

    if (action === 'discord-unbind') {
      // frees the key's verified buyer bind so another discord account can
      // claim it: the claim blob, the record's discordId and, unless that
      // account holds another live key, the role.
      return await withKey(body, async acct => {
        const s = store();
        const claim = await s.get(bindId(acct.key), { type: 'json', consistency: 'strong' }).catch(() => null);
        const was = acct.discordId || (claim && claim.id) || null;
        if (!was) return json(200, { ok: true, row: adminRow(acct), was: null });
        const roleId = process.env.DISCORD_VERIFIED_ROLE_ID || '';
        let role = 'not configured';
        if (roleId && process.env.DISCORD_BOT_TOKEN) {
          const now = Date.now();
          // an index still being built may miss the account's other live key
          const { rows: others, complete } = await orderRows({ budgetMs: READ_BUDGET });
          need(complete, 'index_building');
          const other = others.some(o => o.key !== acct.key && String(o.discordId || '') === String(was)
            && !isRevoked(o) && !(expiresAt(o) != null && now > expiresAt(o)));
          role = other ? 'kept (another live key)' : ((await removeRole(was, roleId)) ? 'removed' : 'failed');
          // the daily sweep finds the account through discordId: keep it
          // (and the claim) so a retry or the sweep can still take the role off
          if (role === 'failed') return json(502, { error: 'role_remove_failed', was });
        }
        // the claim goes first: if the save then fails, the record still
        // names the old id, so verify keeps refusing others until a retry
        await s.delete(bindId(acct.key));
        delete acct.discordId;
        delete acct.discordRoleRemoved;
        touch(acct, 'discord_unbind', `was discord id ${was}, role ${role}`);
        await saveKeyRecord(acct);
        return json(200, { ok: true, row: adminRow(acct), was, role });
      });
    }

    if (action === 'reset') {
      // free reset: unbind and put the tier's allowance back
      return await withKey(body, async acct => {
        const t = TIERS[acct.tier];
        acct.machine = null;
        acct.resets = t && t.resets === Infinity ? null : (t ? t.resets : acct.resets);
        touch(acct, 'reset+', String(body.note || 'support reset').slice(0, 200));
        await saveKeyRecord(acct);
        return json(200, { ok: true, row: adminRow(acct) });
      });
    }

    if (action === 'setresets') {
      const n = body.n === null ? null : Math.max(0, Number(body.n) || 0);
      return await withKey(body, async acct => {
        acct.resets = n;
        touch(acct, 'setresets', String(n));
        await saveKeyRecord(acct);
        return json(200, { ok: true, row: adminRow(acct) });
      });
    }

    if (action === 'extend') {
      const raw = Number(body.days) || 0;
      const days = Math.max(-3650, Math.min(raw, 3650));
      need(days !== 0, 'days_required');
      return await withKey(body, async acct => {
        const t = TIERS[acct.tier];
        if (!t || t.days == null) return json(400, { error: 'tier_never_expires' });
        const next = shiftExpiry(acct, days);
        touch(acct, 'extend', `${days > 0 ? '+' : ''}${days}d, now ends ${new Date(next).toISOString().slice(0, 10)}`);
        await saveKeyRecord(acct);
        return json(200, { ok: true, row: adminRow(acct) });
      });
    }

    if (action === 'retier') {
      const t = Object.hasOwn(TIERS, String(body.tier)) ? TIERS[body.tier] : null;
      // retired tiers only resolve old records: a key is never moved onto one
      need(t && !t.bundle && !t.retired, 'bad_tier');
      return await withKey(body, async acct => {
        acct.tier = body.tier;
        acct.resets = t.resets === Infinity ? null : t.resets;
        acct.started = Date.now();
        touch(acct, 'retier', t.label);
        await saveKeyRecord(acct);
        return json(200, { ok: true, row: adminRow(acct) });
      });
    }

    if (action === 'resend') {
      // the mail goes out first, without the lock; only the log line is written under it
      const sent = await sendKeyEmail(await load(body));
      await withKey(body, async acct => {
        touch(acct, 'resend', sent.emailed ? 'sent' : `failed: ${sent.reason}`);
        await saveKeyRecord(acct);
      });
      return json(200, { ok: true, emailed: sent.emailed, reason: sent.reason || null });
    }

    if (action === 'note') {
      const text = String(body.note || '').slice(0, 500) || null;
      return await withKey(body, async acct => {
        acct.note = text;
        touch(acct, 'note', acct.note);
        await saveKeyRecord(acct);
        return json(200, { ok: true, row: adminRow(acct) });
      });
    }

    if (action === 'issue') {
      // comp a key, for a refund-in-kind or a replacement
      const email = normEmail(body.email);
      const t = Object.hasOwn(TIERS, String(body.tier)) ? TIERS[body.tier] : null;
      need(isEmail(email), 'invalid_email');
      need(t && !t.retired && !t.bundle, 'bad_tier');
      // a comp is free: it adds nothing to spent, so revenue stays real.
      // planned from the email record read under the address lock.
      const res = await withEmailLock(email, async () => {
        const a = await issueKey(email, body.tier, null, { paid: 0, renew: true });
        touch(a, 'comped', `by admin · ${t.label}`);
        return saveKeyRecord(a);
      });
      need(!res.busy, 'busy');
      const acct = res.value;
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
      // same shape as the webhook: one shot per reference, the plan is saved
      // as the issue intent before any key is written (so a retry after a
      // crash reuses it), bundles get both keys, an upgrade changes the key it
      // was bought for, and the pending order stays until the keys exist.
      const ref = String(body.ref || '').trim().slice(0, 120);
      const provider = String(body.provider || 'paypal').trim().replace(/[^a-z0-9_-]/gi, '').slice(0, 30);
      need(ref && provider, 'ref_required');
      need(!(await alreadyFulfilled(provider, ref)), 'already_fulfilled');
      need(await claimPayment(provider, ref), 'busy');
      let lockedEmail = null;
      try {
        let intent = await readIntent(provider, ref);
        const resumed = Boolean(intent);
        if (intent && !Array.isArray(intent.accts)) {
          // an index from an older run: the keys were issued
          await markFulfilled(provider, ref);
          need(false, 'already_fulfilled');
        }
        // the processor's webhook started this one: its retry finishes it
        need(!intent || intent.manual, 'webhook_in_progress');
        const pending = intent ? intent.pending : await peekPending(provider, ref);
        need(pending, 'no_pending_order');
        // an api checkout is issued by the webhook once paypal has the money;
        // confirming it by hand could issue a key for an uncaptured order
        need(intent || !pending.paypalOrderId || body.force === true, 'paypal_api_order');
        const email = normEmail(pending.email);
        const tier = String(pending.tier || '');
        const td = Object.hasOwn(TIERS, tier) ? TIERS[tier] : null;
        need(isEmail(email) && td && !td.retired, 'bad_pending_data');
        // same per-address lock as the webhook, so a manual confirm and a
        // payment for the same buyer cannot write over each other's renewal
        need(await claimPayment('email', email), 'busy');
        lockedEmail = email;
        const paidNum = Number(pending.price ?? pending.priceDiff);
        const paid = Number.isFinite(paidNum) && paidNum > 0 ? paidNum : undefined;

        if (!intent) {
          let existing = null;
          if (pending.upgrade && !td.bundle) {
            const target = pending.key ? await loadByKey(pending.key) : null;
            const prod = x => (TIERS[x] && TIERS[x].product) || null;
            need(target && normEmail(target.email) === email && !target.revoked && prod(target.tier) === td.product, 'upgrade_key_missing');
            existing = target;
          }
          // otherwise existing stays null: a gift is its own new key, and a
          // purchase renews the buyer's longest-running key (renew below), as in the webhook
          const evidence = { provider, ref, paidAt: new Date().toISOString(), manual: true, ...(paid ? { price: paid } : {}),
            ...(pending.tos ? { tosAcceptedAt: pending.tos.at, tosUa: pending.tos.ua || null, tosIpHash: pending.tos.ipHash || null, tosIpHashV: pending.tos.ipHashV || 1 } : {}) };
          const accts = await planOrder(email, tier, existing, { upgrade: Boolean(pending.upgrade) && !td.bundle, renew: !pending.gift, paid });
          // read before the 'confirmed' line below hides the "already permanent" note
          const effects = [];
          for (const a of accts) effects.push(payEffect(await liveOf(email, a.key), a));
          for (const a of accts) {
            a.evidence = [{ ...evidence }, ...(Array.isArray(a.evidence) ? a.evidence : [])].slice(0, 10);
            touch(a, 'confirmed', `manual ${provider} · ${ref}`);
          }
          intent = { v: 2, manual: true, email, tier, ref, provider, keys: accts.map(a => a.key), accts, effects, pending, evidence, committed: false, at: Date.now() };
          await writeIntent(provider, ref, intent);
        }

        let issued;
        if (!intent.committed) {
          // a retry after a crash: the keys may have moved on since the plan
          // was saved (another payment, a refund), so a slot not yet written
          // is planned again from the live record, as the webhook does.
          const refreshed = resumed ? await refreshPlan(intent, provider, ref, paid) : false;
          need(refreshed !== 'upgrade_lost', 'upgrade_key_missing');
          if (refreshed) await writeIntent(provider, ref, intent);
          for (const a of intent.accts) {
            // a slot already written is finished, not planned again
            const live = resumed ? await liveOf(email, a.key) : null;
            await commitIssue(live && applied(live, a, provider, ref) ? live : a);
          }
          intent.committed = true;
          intent.committedAt = Date.now();
          await writeIntent(provider, ref, intent);
          issued = await Promise.all(intent.accts.map(async a => (await readKeyRecord(a.key)) || a));
        } else {
          // written by an earlier attempt: keep any change made since
          issued = await Promise.all(intent.accts.map(async a => (await loadByKey(a.key)) || a));
        }
        await markFulfilled(provider, ref);
        await dropPending(provider, ref);
        // the keys are written: let the buyer's address go before the email and alert calls
        await releaseClaim('email', lockedEmail);
        lockedEmail = null;

        const acct = issued[0];
        let sent = { emailed: true };
        for (const a of issued) {
          const r = await sendKeyEmail(a);
          if (!r.emailed) { sent = r; await queueEmail(a, { kind: 'key' }, r.reason); }
        }
        await notify('SALE', [], 'sale', [
          { name: 'key', value: issued.map(a => maskKey(a.key)).join('\n') },
          { name: 'tier', value: td.label },
          { name: 'price', value: `$${paid ?? td.price}` },
          { name: 'buyer', value: maskEmail(email) },
          { name: 'provider', value: `${provider} (manual)` },
          { name: 'email', value: sent.emailed ? 'delivered' : `FAILED: ${sent.reason || 'unknown'}` },
        ]).catch(() => {});
        return json(200, { ok: true, row: adminRow(acct), keys: issued.map(a => a.key), emailed: sent.emailed });
      } finally {
        if (lockedEmail) await releaseClaim('email', lockedEmail);
        await releaseClaim(provider, ref);
      }
    }

    if (action === 'pending') {
      // list pending manual payments awaiting confirmation
      const s = store();
      const keys = [];
      for await (const page of s.list({ prefix: 'pay:paypal:', paginate: true })) {
        for (const { key } of page.blobs || []) keys.push(key);
      }
      const rows = [];
      await pool(keys, 16, async key => {
        const data = await s.get(key, { type: 'json' }).catch(() => null);
        if (data) rows.push({ ref: key.replace('pay:paypal:', ''), email: data.email, tier: data.tier, at: data.at });
      });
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
      // one run per click: the console sends a run id and sends it again until
      // done, so a call cut off by the time limit, a retry or a double click
      // carries on the same run. each key it extends is stamped with the id
      // (banwaves), so no key is extended twice by one run.
      const s = store();
      const runId = /^[\w-]{8,40}$/.test(String(body.run || '')) ? String(body.run) : randomBytes(8).toString('hex');
      const runKey = `banwave:${product}:${runId}`;
      let run = await s.get(runKey, { type: 'json', consistency: 'strong' });
      if (!run) {
        // a second click within 10 minutes is a new run: refused unless forced
        if (!body.force && await limited(`admin:banwave:${product}`, 1, 600_000)) return json(409, { error: 'banwave_ran_recently' });
        const message = String(body.message || '').slice(0, 500) || `A ban wave has been detected. All active ${product} keys have been extended by ${extendDays} day(s) as compensation.`;
        run = { product, extendDays, message, at: Date.now(), extended: 0, done: false };
        await s.setJSON(runKey, run, { consistency: 'strong' });
      }
      const reply = skipped => json(200, { ok: true, run: runId, done: run.done, extended: run.extended, extendDays: run.extendDays, message: run.message, skipped });
      if (run.done) return reply(run.skipped || []);
      const { extendDays: days, message } = run;

      // an index still being built may miss keys: the run is not done until it is whole
      const { rows, complete: indexed } = await orderRows({ budgetMs: 2000 });
      // keys an earlier call of this run already extended: not locked again
      const before = new Set(Array.isArray(run.keys) ? run.keys : []);
      // the wave's own time: a resumed call extends the same keys by the same days
      const now = run.at;
      const stop = Date.now() + 5000;
      let extended = 0, cut = false;
      const skipped = [], doneKeys = [];
      const due = acct => {
        if (!acct || acct.revoked) return false;
        if (Array.isArray(acct.banwaves) && acct.banwaves.includes(runId)) return false;
        const t = TIERS[acct.tier];
        if (!t || (t.product || 'onyx') !== product) return false;
        if (t.days == null) return false; // permanent keys
        const exp = expiresAt(acct);
        return exp != null && exp > now; // not already expired
      };
      // one address at a time per key, under its lock, on a fresh copy; a few
      // addresses in parallel so a large run fits the function's time limit.
      const byEmail = new Map();
      for (const row of rows) {
        if (before.has(row.key) || !due(row)) continue;
        const e = normEmail(row.email);
        if (!byEmail.has(e)) byEmail.set(e, []);
        byEmail.get(e).push(row.key);
      }
      const groups = [...byEmail.entries()];
      const work = async ([email, keys]) => {
        if (Date.now() >= stop) { cut = true; return; }
        const done = new Set();
        let res;
        try {
          res = await withEmailLock(email, async () => {
            for (const key of keys) {
              const acct = await readKeyRecord(key);
              if (!due(acct) || normEmail(acct.email) !== email) continue;
              shiftExpiry(acct, days, now);
              acct.banwaves = [...(Array.isArray(acct.banwaves) ? acct.banwaves : []), runId].slice(-20);
              touch(acct, 'banwave', `+${days}d compensation · ${runId}`);
              await saveKeyRecord(acct);
              done.add(key);
              doneKeys.push(key);
              extended++;
            }
          });
        } catch (e) { res = { busy: true }; }
        // a held or failed address is reported, never written without the lock
        if (res.busy) skipped.push(...keys.filter(k => !done.has(k)).map(maskKey));
      };
      await pool(groups, 16, work);
      if (!indexed) cut = true;

      // two calls of one run at once may race on these counts; the per-key
      // stamp is what stops a double payout
      const latest = (await s.get(runKey, { type: 'json', consistency: 'strong' }).catch(() => null)) || run;
      run = { ...latest, extended: (latest.extended || 0) + extended, keys: [...(latest.keys || []), ...doneKeys],
        done: !cut && !skipped.length, skipped: cut ? latest.skipped || [] : skipped };
      const announce = !cut && !latest.announced;
      if (announce) run.announced = Date.now();
      await s.setJSON(runKey, run, { consistency: 'strong' });
      if (cut) return reply([]);

      // post to Discord announcements, once per run after its first full pass
      const announceHook = announce ? process.env.DISCORD_WEBHOOK_URL || '' : '';
      if (announceHook) {
        await fetch(announceHook, {
          method: 'POST',
          signal: AbortSignal.timeout(10000),
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            username: 'Slate',
            allowed_mentions: { parse: [] },
            embeds: [{
              title: `BAN WAVE DETECTED`,
              description: message,
              color: 0xc0464f,
              fields: [
                { name: 'product', value: product, inline: true },
                { name: 'keys extended', value: `${run.extended} (+${days}d)`, inline: true },
              ],
              timestamp: new Date().toISOString(),
            }],
          }),
        }).catch(() => {});
      }

      if (skipped.length) {
        await notify('BAN WAVE: some keys not extended', [`product: ${product}`, `run: ${runId}`, `busy, run it again with this run id or extend by hand: ${skipped.join(', ')}`], 'error').catch(() => {});
      }
      return reply(skipped);
    }

    /* resellers are named by id, never by token: the store only has the
       token's hash. { token } still works for scripts. */
    const resRef = () => (body.id ? { id: String(body.id) } : { token: String(body.token || '').trim() });

    if (action === 'reseller-list') {
      // records still under a raw token move to their hash on the first list
      const migrated = await migrateResellers();
      const resellers = (await listResellers()).map(adminView);
      return json(200, { ok: true, resellers, migrated });
    }

    if (action === 'reseller-create') {
      const name = String(body.name || '').trim().slice(0, 40);
      need(name, 'name_required');
      const { reseller, token } = await createReseller(name);
      // the only time the token is shown
      return json(200, { ok: true, token, reseller: { ...adminView(reseller), token } });
    }

    if (action === 'reseller-rotate') {
      const res = await rotateReseller(resRef());
      if (res.busy) return json(409, { error: 'busy' });
      need(!res.missing, 'no_reseller');
      return json(200, { ok: true, token: res.token, reseller: adminView(res.reseller) });
    }

    /* load prepaid balance after the reseller has actually paid you. bulk keys
       can only be bought against this balance. a negative amount takes it back.
       creditId (kept by the console until the credit is confirmed) makes a
       retry after an error safe. */
    if (action === 'reseller-credit') {
      const amount = Math.round(Number(body.amount) * 100) / 100;
      const res = await creditReseller(resRef(), amount, body.note, 'admin', body.creditId);
      if (res.busy) return json(409, { error: 'busy' });
      need(!res.missing, 'no_reseller');
      need(!res.error, res.error);
      const reseller = res.reseller;
      if (!res.duplicate) {
        await notify('RESELLER BALANCE', [], 'sale', [
          { name: 'reseller', value: reseller.name },
          { name: 'change', value: `${amount > 0 ? '+' : ''}$${amount.toFixed(2)}` },
          { name: 'balance', value: `$${reseller.balance.toFixed(2)}` },
        ]).catch(() => {});
      }
      return json(200, { ok: true, duplicate: Boolean(res.duplicate), reseller: adminView(reseller) });
    }

    if (action === 'reseller-ban' || action === 'reseller-unban') {
      const res = await setResellerBanned(resRef(), action === 'reseller-ban');
      if (res.busy) return json(409, { error: 'busy' });
      need(!res.missing, 'no_reseller');
      return json(200, { ok: true, reseller: adminView(res.reseller) });
    }

    // finish or refund orders a reseller left cut off, without waiting for their next visit
    if (action === 'reseller-reconcile') {
      const r = (await listResellers()).find(x => x.id === String(body.id || ''));
      need(r, 'no_reseller');
      return json(200, { ok: true, ran: await resumeOrders(r, 0) });
    }

    if (action === 'backup') {
      // incomplete when the reads run out of time; the hourly job finishes it
      const out = await runBackup({ reason: 'admin', budgetMs: READ_BUDGET });
      return json(out.ok ? 200 : 500, out);
    }

    if (action === 'backup-list') {
      return json(200, { ok: true, backups: (await listBackups()).reverse() });
    }

    /* dry run unless apply:true. never deletes; a record that changed since
       the backup is kept unless force:true. prefix limits it to one kind.
       a big restore comes back with next: call again with after:next until
       next is null (the console does). */
    if (action === 'backup-restore') {
      const snap = await readBackup(String(body.name || ''));
      const prefix = String(body.prefix || '').slice(0, 40);
      const apply = body.apply === true;
      const after = typeof body.after === 'string' ? body.after.slice(0, 300) : '';
      // the limit counts restores, not the calls that carry one on
      if (apply && !after && await limited('admin:restore', 3, 600_000)) return json(429, { error: 'rate_limited' });
      const out = await restore(snap, { prefix, apply, force: body.force === true, after, budgetMs: 5000 });
      if (apply && (!after || !out.next)) {
        await notify('BACKUP RESTORED', [`from: ${body.name}`, `prefix: ${prefix || 'all'}`, `written: ${out.written}`, `kept newer: ${out.keptNewer.n}`,
          out.next ? `part, continues after ${out.next}` : 'done', body.force ? 'forced' : ''], 'error').catch(() => {});
      }
      return json(200, { ok: true, from: body.name, createdAt: snap.createdAt, ...out });
    }

    if (action === 'undo-payment') {
      // a refund: take back what that one payment added (a key it minted is
      // revoked, time or a tier it added comes off), as the webhook does.
      const ref = String(body.ref || '').trim().slice(0, 120);
      const provider = String(body.provider || 'paypal').trim().replace(/[^a-z0-9_-]/gi, '').slice(0, 30);
      need(ref && provider, 'ref_required');
      // only a payment that exists: a paid intent, or a pending order to close.
      // a mistyped ref must not mark an unknown order fulfilled.
      const it = await readIntent(provider, ref);
      if (!it && !(await readPending(provider, ref))) return json(404, { error: 'not_found' });
      return await undoPayment(provider, ref);
    }

    /* everything kept on one key, for a dispute or chargeback reply */
    if (action === 'evidence') {
      const acct = await load(body);
      const s = store();
      const t = TIERS[acct.tier] || {};
      // the key's own payment evidence names its paidref: and cap: records, so
      // those are read directly. deep:true also scans every index for older
      // payments, within the time budget (paymentIndexComplete says if it got
      // through them all).
      const ids = new Set();
      for (const e of Array.isArray(acct.evidence) ? acct.evidence : []) {
        if (e && e.provider && e.ref) ids.add(`paidref:${e.provider}:${e.ref}`);
        if (e && e.captureId) ids.add(`cap:${e.captureId}`);
      }
      // scope: 'evidence' (direct reads only), 'all' (every index read) or 'partial'
      let scope = 'evidence';
      const stop = Date.now() + 6000;
      if (body.deep === true) {
        scope = 'all';
        for (const prefix of ['paidref:', 'cap:']) {
          for await (const page of s.list({ prefix, paginate: true })) for (const b of page.blobs || []) ids.add(b.key);
        }
      }
      const payments = [];
      await pool([...ids], 16, async id => {
        if (scope === 'all' && Date.now() >= stop) { scope = 'partial'; return; }
        if (scope === 'partial') return;
        const idx = await s.get(id, { type: 'json' }).catch(() => null);
        if (idx && Array.isArray(idx.keys) && idx.keys.includes(acct.key)) payments.push({ index: id, keys: idx.keys, email: idx.email });
      });
      payments.sort((a, b) => (a.index < b.index ? -1 : 1));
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
        history: acct.history || [], payments: acct.evidence || [], paymentIndex: payments, paymentIndexScope: scope,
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
      const { rows } = await orderRows({ budgetMs: READ_BUDGET });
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
      const { rows: orders } = await orderRows({ budgetMs: READ_BUDGET });
      const now = Date.now();
      const due = await dueReminders(orders, now);
      const pending1 = due.filter(a => expiresAt(a) - now <= DAY).length;
      const pending3 = due.length - pending1;
      return json(200, { ok: true, pending3day: pending3, pending1day: pending1, total: orders.length,
        hint: 'POST to /expiry-reminder with admin token to send these' });
    }

    return json(400, { error: 'bad_action' });
  } catch (e) {
    // a held address lock is retryable
    if (e && e.code === 'busy') return json(503, { error: 'busy' });
    if (e && e.code) return json(400, { error: e.code });
    console.error('slate admin:', e);
    return json(500, { error: 'server_error' });
  }
};

// v1 handler shim loses the blob context; serve() runs it as a v2 function.
export default serve(handle);
