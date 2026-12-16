// POST /backup (admin token required)
// nightly data backup: exports all orders and resellers as JSON to a dated blob.
// call from a scheduled function, cron job, or the admin dashboard.
import {
  json, readBody, adminTokenOk, store, listOrders, limited,
} from '../lib/core.mjs';
import { listResellers } from './reseller.mjs';

const handle = async event => {
  if (event.httpMethod !== 'POST') return json(405, { error: 'method_not_allowed' });

  const h = event.headers || {};
  if (!adminTokenOk(h)) return json(403, { error: 'unauthorized' });

  const ip = h['x-nf-client-connection-ip'] || 'unknown';
  if (await limited(`backup:${ip}`, 5, 300_000)) return json(429, { error: 'rate_limited' });

  const s = store();
  const now = new Date();
  const dateKey = now.toISOString().slice(0, 10);
  const timestamp = now.toISOString();

  const orders = await listOrders();
  let resellers = [];
  try { resellers = await listResellers(); } catch {}

  // collect tickets
  const tickets = [];
  let cursor;
  for (let guard = 0; guard < 40; guard++) {
    const page = await s.list({ prefix: 'ticket:', cursor });
    for (const b of page.blobs || []) {
      const t = await s.get(b.key, { type: 'json' });
      if (t) tickets.push(t);
    }
    if (!page.cursor) break;
    cursor = page.cursor;
  }

  const backup = {
    version: 1,
    timestamp,
    counts: {
      orders: orders.length,
      resellers: resellers.length,
      tickets: tickets.length,
    },
    orders,
    resellers,
    tickets,
  };

  const blob = JSON.stringify(backup);
  await s.set(`backup:${dateKey}`, blob);

  // keep only 30 most recent backups
  const allBackups = await s.list({ prefix: 'backup:' });
  const keys = (allBackups.blobs || []).map(b => b.key).sort();
  if (keys.length > 30) {
    const toDelete = keys.slice(0, keys.length - 30);
    for (const k of toDelete) {
      await s.delete(k);
    }
  }

  return json(200, {
    ok: true,
    date: dateKey,
    size: blob.length,
    counts: backup.counts,
    retained: Math.min(keys.length, 30),
  });
};

import { serve } from '../lib/core.mjs';
export default serve(handle);
