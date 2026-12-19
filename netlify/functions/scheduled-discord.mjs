// Netlify scheduled function: daily discord housekeeping.
//  1. removes Verified Buyer from every bound discord account whose key has
//     expired or been revoked (refund, chargeback, manual revoke).
//  2. deletes closed ticket channels after 7 days (the record stays until
//     discord confirms the delete). their transcripts stay in blobs
//     (transcript:<channelId>) for 180 days, then are removed too.
//  3. drops ticket cooldown markers older than a day.
// a discord category holds at most 50 channels, so without the cleanup the
// closed category fills and closing tickets starts failing.
import { store, orderRows, pool, getOrderByKey, expiresAt, isRevoked, saveOrder, touch, notify, readKeyRecord, withEmailLock } from '../lib/core.mjs';
import { removeRole, deleteChannel } from '../lib/discord.mjs';

export const config = { schedule: '30 9 * * *' };

// the scheduled limit is 30 s. the role sweep goes first and stops starting
// new removals at ROLE_STOP_MS; ticket cleanup uses what is left up to
// TICKET_STOP_MS. both carry on the next day: each removal is marked on its
// key and each ticket record stays until its channel is gone.
const ROLE_STOP_MS = 12_000;
const TICKET_STOP_MS = 20_000;
const INDEX_BUDGET_MS = 5000;

const DAY = 864e5;

const deadAt = (acct, now) => {
  const exp = expiresAt(acct);
  return isRevoked(acct) || (exp != null && now > exp);
};

export async function sweepRoles(stop = Date.now() + ROLE_STOP_MS, { indexBudgetMs = INDEX_BUDGET_MS } = {}) {
  const roleId = process.env.DISCORD_VERIFIED_ROLE_ID || '';
  if (!roleId || !process.env.DISCORD_BOT_TOKEN) return { removed: 0, skipped: 'not configured' };
  const now = Date.now();
  let removed = 0, failed = 0, kept = 0, later = 0;
  const { rows: all, complete } = await orderRows({ budgetMs: Math.max(0, Math.min(indexBudgetMs, stop - Date.now())) });
  // a partial index can miss a live key, and then the live set below would
  // be short: remove nothing until the index is whole
  if (!complete) return { removed: 0, failed: 0, kept: 0, later: all.length, skipped: 'index incomplete' };
  // one discord account can hold several keys: a live one keeps the role
  const live = new Set(all.filter(a => a.discordId && !deadAt(a, now)).map(a => String(a.discordId)));
  for (const listed of all) {
    if (!listed.discordId || listed.discordRoleRemoved || !deadAt(listed, now)) continue;
    // checked on the listed copy first, so these are not read again every day
    if (live.has(String(listed.discordId))) { kept++; continue; }
    if (Date.now() >= stop) { later++; continue; }
    // the listing is a copy: a key renewed a moment ago must not be
    // overwritten with the stale copy, so read it again before changing it
    const acct = (await getOrderByKey(listed.key)) || listed;
    if (!acct.discordId || acct.discordRoleRemoved || !deadAt(acct, now)) continue;
    if (live.has(String(acct.discordId))) { kept++; continue; }
    // the flag is written under the buyer's address lock on a fresh copy, so
    // a renewal paid this second is not written over. busy: next run.
    let res;
    try {
      res = await withEmailLock(acct.email, async () => {
        const cur = await readKeyRecord(acct.key);
        if (!cur || !cur.discordId || cur.discordRoleRemoved || !deadAt(cur, Date.now())) return 'skip';
        if (!(await removeRole(cur.discordId, roleId))) return 'failed';
        cur.discordRoleRemoved = now;
        touch(cur, 'discord_role_removed', isRevoked(cur) ? 'revoked' : 'expired');
        await saveOrder(cur);
        return 'removed';
      });
    } catch (e) { res = { value: 'failed' }; }
    if (res.busy || res.value === 'failed') failed++;
    else if (res.value === 'removed') removed++;
  }
  return { removed, failed, kept, later };
}

export async function cleanTickets(stop = Date.now() + (TICKET_STOP_MS - ROLE_STOP_MS)) {
  const s = store();
  const now = Date.now();
  let deleted = 0, transcripts = 0, stuck = 0, cooldowns = 0, later = false;
  const over = () => (Date.now() >= stop ? (later = true) : false);
  // closed channels first (a full closed category stops ticket closing).
  // without a bot token nothing can be deleted, so the records wait.
  let cursor;
  for (let guard = 0; guard < 20 && process.env.DISCORD_BOT_TOKEN && !over(); guard++) {
    const page = await s.list({ prefix: 'dticket:closed:', cursor });
    for (const b of page.blobs || []) {
      if (over()) break;
      const rec = await s.get(b.key, { type: 'json' });
      if (!rec || now - (rec.closedAt || 0) < 7 * DAY) continue;
      // keep the record when discord refused, so the next run tries again
      if (rec.channelId && !(await deleteChannel(rec.channelId))) { stuck++; continue; }
      await s.delete(b.key);
      deleted++;
    }
    if (!page.cursor) break;
    cursor = page.cursor;
  }
  // ticket cooldown markers only matter for a minute
  cursor = undefined;
  for (let guard = 0; guard < 20 && !over(); guard++) {
    const page = await s.list({ prefix: 'dticket:cool:', cursor });
    await pool(page.blobs || [], 16, async b => {
      if (over()) return;
      const rec = await s.get(b.key, { type: 'json' }).catch(() => null);
      if (!rec || now - (rec.at || 0) > DAY) { await s.delete(b.key); cooldowns++; }
    });
    if (!page.cursor) break;
    cursor = page.cursor;
  }
  // transcripts last: nothing breaks when an old one waits a day
  cursor = undefined;
  for (let guard = 0; guard < 20 && !over(); guard++) {
    const page = await s.list({ prefix: 'transcript:', cursor });
    await pool(page.blobs || [], 16, async b => {
      if (over()) return;
      const rec = await s.get(b.key, { type: 'json' }).catch(() => null);
      if (rec && now - (rec.closedAt || 0) > 180 * DAY) { await s.delete(b.key); transcripts++; }
    });
    if (!page.cursor) break;
    cursor = page.cursor;
  }
  return { deleted, transcripts, stuck, cooldowns, later };
}

export default async () => {
  const t0 = Date.now();
  const out = {};
  try { out.roles = await sweepRoles(t0 + ROLE_STOP_MS); } catch (e) { out.roles = { error: String(e && e.message || e) }; }
  try { out.tickets = await cleanTickets(t0 + TICKET_STOP_MS); } catch (e) { out.tickets = { error: String(e && e.message || e) }; }
  if (out.roles?.error || out.tickets?.error || out.roles?.failed || out.tickets?.stuck || out.roles?.skipped === 'index incomplete') {
    await notify('DISCORD HOUSEKEEPING PROBLEM', [JSON.stringify(out).slice(0, 900)], 'error').catch(() => {});
  }
  console.log('scheduled-discord', JSON.stringify(out));
  return new Response(JSON.stringify(out), { headers: { 'content-type': 'application/json' } });
};
