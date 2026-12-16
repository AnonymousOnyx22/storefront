// Netlify scheduled function: runs nightly at 03:00 UTC
// triggers the backup function to export all data
import { store, listOrders } from '../lib/core.mjs';

export const config = { schedule: '0 3 * * *' };

export default async () => {
  const s = store();
  const now = new Date();
  const dateKey = now.toISOString().slice(0, 10);
  const backupKey = `backup:${dateKey}`;

  // check if today's backup already exists
  try {
    const existing = await s.get(backupKey, { type: 'json' });
    if (existing) return new Response(JSON.stringify({ skipped: true, reason: 'already backed up today' }));
  } catch {}

  // collect all data
  const orders = await listOrders();

  let resellers = [];
  try {
    let cursor;
    for (let guard = 0; guard < 20; guard++) {
      const page = await s.list({ prefix: 'reseller:', cursor });
      for (const b of page.blobs || []) {
        const data = await s.get(b.key, { type: 'json' });
        if (data) resellers.push(data);
      }
      if (!page.cursor) break;
      cursor = page.cursor;
    }
  } catch {}

  let tickets = [];
  try {
    let cursor;
    for (let guard = 0; guard < 20; guard++) {
      const page = await s.list({ prefix: 'ticket:', cursor });
      for (const b of page.blobs || []) {
        const data = await s.get(b.key, { type: 'json' });
        if (data) tickets.push(data);
      }
      if (!page.cursor) break;
      cursor = page.cursor;
    }
  } catch {}

  const payload = { date: dateKey, orders, resellers, tickets, exportedAt: now.toISOString() };
  await s.setJSON(backupKey, payload);

  // keep only the 30 most recent backups
  try {
    let cursor;
    const keys = [];
    for (let guard = 0; guard < 10; guard++) {
      const page = await s.list({ prefix: 'backup:', cursor });
      for (const b of page.blobs || []) keys.push(b.key);
      if (!page.cursor) break;
      cursor = page.cursor;
    }
    keys.sort().reverse();
    for (const old of keys.slice(30)) {
      await s.delete(old);
    }
  } catch {}

  await s.set('health:backup', JSON.stringify({ ran: now.toISOString(), orders: orders.length, resellers: resellers.length, tickets: tickets.length }));

  return new Response(JSON.stringify({
    ok: true,
    date: dateKey,
    orders: orders.length,
    resellers: resellers.length,
    tickets: tickets.length,
  }));
};
