// Netlify scheduled function: daily discord housekeeping.
//  1. removes Verified Buyer from every bound discord account whose key has
//     expired or been revoked (refund, chargeback, manual revoke).
//  2. deletes closed ticket channels after 7 days. their transcripts stay in
//     blobs (transcript:<channelId>) for 180 days, then are removed too.
// a discord category holds at most 50 channels, so without the cleanup the
// closed category fills and closing tickets starts failing.
import { store, listOrders, expiresAt, isRevoked, saveOrder, touch, notify } from '../lib/core.mjs';
import { removeRole, deleteChannel } from '../lib/discord.mjs';

export const config = { schedule: '30 9 * * *' };

const DAY = 864e5;

async function sweepRoles() {
  const roleId = process.env.DISCORD_VERIFIED_ROLE_ID || '';
  if (!roleId || !process.env.DISCORD_BOT_TOKEN) return { removed: 0, skipped: 'not configured' };
  const now = Date.now();
  let removed = 0, failed = 0;
  for (const acct of await listOrders()) {
    if (!acct.discordId || acct.discordRoleRemoved) continue;
    const exp = expiresAt(acct);
    const dead = isRevoked(acct) || (exp != null && now > exp);
    if (!dead) continue;
    if (await removeRole(acct.discordId, roleId)) {
      acct.discordRoleRemoved = now;
      touch(acct, 'discord_role_removed', isRevoked(acct) ? 'revoked' : 'expired');
      await saveOrder(acct);
      removed++;
    } else {
      failed++;
    }
  }
  return { removed, failed };
}

async function cleanTickets() {
  const s = store();
  const now = Date.now();
  let deleted = 0, transcripts = 0;
  let cursor;
  for (let guard = 0; guard < 20; guard++) {
    const page = await s.list({ prefix: 'dticket:closed:', cursor });
    for (const b of page.blobs || []) {
      const rec = await s.get(b.key, { type: 'json' });
      if (!rec || now - (rec.closedAt || 0) < 7 * DAY) continue;
      await deleteChannel(rec.channelId);
      await s.delete(b.key);
      deleted++;
    }
    if (!page.cursor) break;
    cursor = page.cursor;
  }
  cursor = undefined;
  for (let guard = 0; guard < 20; guard++) {
    const page = await s.list({ prefix: 'transcript:', cursor });
    for (const b of page.blobs || []) {
      const rec = await s.get(b.key, { type: 'json' });
      if (rec && now - (rec.closedAt || 0) > 180 * DAY) { await s.delete(b.key); transcripts++; }
    }
    if (!page.cursor) break;
    cursor = page.cursor;
  }
  return { deleted, transcripts };
}

export default async () => {
  const out = {};
  try { out.roles = await sweepRoles(); } catch (e) { out.roles = { error: String(e && e.message || e) }; }
  try { out.tickets = await cleanTickets(); } catch (e) { out.tickets = { error: String(e && e.message || e) }; }
  if (out.roles?.error || out.tickets?.error || out.roles?.failed) {
    await notify('DISCORD HOUSEKEEPING PROBLEM', [JSON.stringify(out).slice(0, 900)], 'error').catch(() => {});
  }
  console.log('scheduled-discord', JSON.stringify(out));
  return new Response(JSON.stringify(out), { headers: { 'content-type': 'application/json' } });
};
