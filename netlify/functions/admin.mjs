// POST /admin  { action, ... }
// the seller dashboard. every call needs the x-admin-token header.
//
// actions: login stats list get revoke unrevoke reset unbind setresets
//          extend retier resend note export release confirm pending
//          reseller-list reseller-create reseller-ban reseller-unban
//          analytics changelog set-manifest send-reminders health
//
// nothing here is reachable from the storefront: admin/index.html is noindex
// and nothing links to it. the token is the only door.
import {
  TIERS, maskKey, json, readBody, normEmail, getOrder, saveOrder, issueKey,
  sendKeyEmail, expiresAt, isRevoked, touch, listOrders, searchOrders,
  adminRow, adminTokenOk, adminSession, overLimit, toCsv, limited, refOf, store,
  notifyRelease, takePending, markFulfilled, notify, siteUrl,
} from '../lib/core.mjs';
import { listResellers, getReseller, saveReseller } from './reseller.mjs';

const DAY = 864e5;

const need = (cond, msg) => { if (!cond) throw Object.assign(new Error(msg), { code: msg }); };

/* every ticket the support form has opened, newest first */
async function ticketRows() {
  const s = store();
  const out = [];
  let cursor;
  for (let guard = 0; guard < 40; guard++) {
    const page = await s.list({ prefix: 'ticket:', cursor });
    for (const b of page.blobs || []) {
      const t = await s.get(b.key, { type: 'json' });
      if (t) out.push(t);
    }
    if (!page.cursor) break;
    cursor = page.cursor;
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

async function load(email) {
  const acct = await getOrder(normEmail(email));
  need(acct, 'no_order');
  return acct;
}

const handle = async event => {
  if (event.httpMethod === 'GET') {
    return json(200, { ok: true, service: 'slate admin' });
  }
  if (event.httpMethod !== 'POST') return json(405, { error: 'method_not_allowed' });

  const ip = (event.headers || {})['x-nf-client-connection-ip'] || 'unknown';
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
      const acct = await load(body.email);
      return json(200, { ok: true, row: adminRow(acct), ref: refOf(acct.email) });
    }

    if (action === 'revoke' || action === 'unrevoke') {
      const acct = await load(body.email);
      acct.revoked = action === 'revoke';
      acct.revokedAt = acct.revoked ? Date.now() : null;
      touch(acct, action, String(body.note || '').slice(0, 200) || null);
      await saveOrder(acct);
      return json(200, { ok: true, row: adminRow(acct) });
    }

    if (action === 'unbind') {
      const acct = await load(body.email);
      const was = acct.machine && acct.machine.name;
      acct.machine = null;
      touch(acct, 'unbind', was || null);
      await saveOrder(acct);
      return json(200, { ok: true, row: adminRow(acct) });
    }

    if (action === 'reset') {
      // free reset: unbind and put the tier's allowance back
      const acct = await load(body.email);
      const t = TIERS[acct.tier];
      acct.machine = null;
      acct.resets = t && t.resets === Infinity ? null : (t ? t.resets : acct.resets);
      touch(acct, 'reset+', String(body.note || 'support reset').slice(0, 200));
      await saveOrder(acct);
      return json(200, { ok: true, row: adminRow(acct) });
    }

    if (action === 'setresets') {
      const acct = await load(body.email);
      const n = body.n === null ? null : Math.max(0, Number(body.n) || 0);
      acct.resets = n;
      touch(acct, 'setresets', String(n));
      await saveOrder(acct);
      return json(200, { ok: true, row: adminRow(acct) });
    }

    if (action === 'extend') {
      const acct = await load(body.email);
      const raw = Number(body.days) || 0;
      const days = Math.max(-3650, Math.min(raw, 3650));
      need(days !== 0, 'days_required');
      const t = TIERS[acct.tier];
      if (!t || t.days == null) return json(400, { error: 'tier_never_expires' });
      const base = Math.max(acct.started, Date.now());
      acct.started = base + days * DAY - t.days * DAY;
      touch(acct, 'extend', `${days > 0 ? '+' : ''}${days}d`);
      await saveOrder(acct);
      return json(200, { ok: true, row: adminRow(acct) });
    }

    if (action === 'retier') {
      const acct = await load(body.email);
      const t = TIERS[body.tier];
      need(t, 'bad_tier');
      acct.tier = body.tier;
      acct.resets = t.resets === Infinity ? null : t.resets;
      acct.started = Date.now();
      touch(acct, 'retier', t.label);
      await saveOrder(acct);
      return json(200, { ok: true, row: adminRow(acct) });
    }

    if (action === 'resend') {
      const acct = await load(body.email);
      const sent = await sendKeyEmail(acct);
      touch(acct, 'resend', sent.emailed ? 'sent' : `failed: ${sent.reason}`);
      await saveOrder(acct);
      return json(200, { ok: true, emailed: sent.emailed, reason: sent.reason || null });
    }

    if (action === 'note') {
      const acct = await load(body.email);
      acct.note = String(body.note || '').slice(0, 500) || null;
      touch(acct, 'note', acct.note);
      await saveOrder(acct);
      return json(200, { ok: true, row: adminRow(acct) });
    }

    if (action === 'issue') {
      // comp a key, for a refund-in-kind or a replacement
      const email = normEmail(body.email);
      const t = TIERS[body.tier];
      need(email && email.includes('@'), 'invalid_email');
      need(t, 'bad_tier');
      const acct = await issueKey(email, body.tier, await getOrder(email));
      touch(acct, 'comped', `by admin · ${t.label}`);
      await saveOrder(acct);
      const sent = await sendKeyEmail(acct);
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
      const ref = String(body.ref || '').trim();
      const provider = String(body.provider || 'paypal').trim();
      need(ref, 'ref_required');
      const pending = await takePending(provider, ref);
      need(pending, 'no_pending_order');
      const email = normEmail(pending.email);
      const tier = pending.tier;
      need(email && TIERS[tier], 'bad_pending_data');
      const existing = await getOrder(email);
      const acct = await issueKey(email, tier, existing);
      touch(acct, 'confirmed', `manual ${provider} · ${ref}`);
      await saveOrder(acct);
      await markFulfilled(provider, ref);
      const sent = await sendKeyEmail(acct);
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
      const all = await store().list({ prefix: 'pay:paypal:' });
      const rows = [];
      for (const { key } of all.blobs) {
        const data = await store().get(key, { type: 'json' });
        if (data) rows.push({ ref: key.replace('pay:paypal:', ''), ...data });
      }
      return json(200, { ok: true, rows });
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
      const extendDays = Math.max(0, Math.min(Number(body.extend) || 3, 30));
      const message = String(body.message || '').slice(0, 500) || `A ban wave has been detected. All active ${product} keys have been extended by ${extendDays} day(s) as compensation.`;

      const rows = await listOrders();
      const now = Date.now();
      let extended = 0;
      for (const acct of rows) {
        if (acct.revoked) continue;
        const t = TIERS[acct.tier];
        if (!t || (t.product || 'onyx') !== product) continue;
        if (t.days == null) continue; // permanent keys
        const exp = expiresAt(acct);
        if (exp != null && exp < now) continue; // already expired
        const base = Math.max(acct.started, now);
        acct.started = base + extendDays * DAY - t.days * DAY;
        touch(acct, 'banwave', `+${extendDays}d compensation`);
        await saveOrder(acct);
        extended++;
      }

      // post to Discord announcements
      const announceHook = process.env.DISCORD_WEBHOOK_URL || '';
      if (announceHook) {
        await fetch(announceHook, {
          method: 'POST',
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
      const { randomBytes: rb } = await import('node:crypto');
      const token = rb(24).toString('base64url');
      const reseller = { name, token, created: Date.now(), keys: [], totalSpent: 0, balance: 0, banned: false };
      await saveReseller(reseller);
      return json(200, { ok: true, reseller });
    }

    /* load prepaid balance after the reseller has actually paid you. bulk keys
       can only be bought against this balance. a negative amount takes it back. */
    if (action === 'reseller-credit') {
      const token = String(body.token || '').trim();
      const amount = Math.round(Number(body.amount) * 100) / 100;
      need(Number.isFinite(amount) && amount !== 0 && Math.abs(amount) <= 10000, 'bad_amount');
      const reseller = await getReseller(token);
      need(reseller, 'no_reseller');
      const before = Number(reseller.balance || 0);
      reseller.balance = Math.max(0, Math.round((before + amount) * 100) / 100);
      reseller.credits = [...(reseller.credits || []), {
        at: Date.now(), amount, note: String(body.note || '').slice(0, 120), after: reseller.balance,
      }];
      await saveReseller(reseller);
      await notify('RESELLER BALANCE', [], 'sale', [
        { name: 'reseller', value: reseller.name },
        { name: 'change', value: `${amount > 0 ? '+' : ''}$${amount.toFixed(2)}` },
        { name: 'balance', value: `$${reseller.balance.toFixed(2)}` },
      ]).catch(() => {});
      return json(200, { ok: true, reseller });
    }

    if (action === 'reseller-ban' || action === 'reseller-unban') {
      const token = String(body.token || '').trim();
      const reseller = await getReseller(token);
      need(reseller, 'no_reseller');
      reseller.banned = action === 'reseller-ban';
      await saveReseller(reseller);
      return json(200, { ok: true, reseller });
    }

    if (action === 'backup') {
      const s = store();
      const now = new Date();
      const dateKey = now.toISOString().slice(0, 10);
      const orders = await listOrders();
      const tickets = await ticketRows();
      let resellers = [];
      try { resellers = await listResellers(); } catch {}
      const backup = { version: 1, timestamp: now.toISOString(), orders, resellers, tickets };
      await s.set(`backup:${dateKey}`, JSON.stringify(backup));
      return json(200, { ok: true, date: dateKey, orders: orders.length, tickets: tickets.length, resellers: resellers.length });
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
      const url = String(body.url || '').trim();
      if (url) { let u = null; try { u = new URL(url); } catch {} need(u && u.protocol === 'https:', 'url_must_be_https'); }
      const hash = String(body.hash || '').trim().toLowerCase();
      if (hash) need(/^[0-9a-f]{64}$/.test(hash), 'bad_sha256');
      const manifest = {
        version,
        url: url || null,
        hash: hash || null,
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
      notifyRelease(version, manifest.notes ? [manifest.notes] : []).catch(() => {});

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
      const s = store();
      const orders = await listOrders();
      const now = Date.now();
      let pending3 = 0, pending1 = 0;
      for (const acct of orders) {
        if (!acct.email || !acct.tier || acct.revoked) continue;
        const exp = expiresAt(acct);
        if (!exp || exp < now) continue;
        const daysLeft = Math.ceil((exp - now) / DAY);
        const id3 = `3d:${acct.email}:${acct.tier}:${acct.started}`;
        const id1 = `1d:${acct.email}:${acct.tier}:${acct.started}`;
        const sent3 = Boolean(await s.get(`reminded:${id3}`, { type: 'text' }).catch(() => null));
        const sent1 = Boolean(await s.get(`reminded:${id1}`, { type: 'text' }).catch(() => null));
        if (daysLeft <= 3 && daysLeft > 1 && !sent3) pending3++;
        if (daysLeft <= 1 && !sent1) pending1++;
      }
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
import { serve } from '../lib/core.mjs';
export default serve(handle);
