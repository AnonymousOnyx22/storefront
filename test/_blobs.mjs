// shared test setup: a local blobs server per test file, and a fetch guard so
// a test that fakes fetch (paypal, discord, resend) never fakes the store's own
// calls. tests assign globalThis.fetch as usual; assigning the guard back (or
// the fetch saved before the guard) restores the real one.
import { mkdtempSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BlobsServer } from '@netlify/blobs/server';

const REAL = Symbol.for('slate.test.realFetch');

// the local server caches etags by file time and size, and two writes of the
// same size inside one clock step keep the old etag, so a conditional write
// can wrongly win. hash the content instead, as netlify's store behaves.
BlobsServer.generateETag = async p => {
  try { return `"${createHash('md5').update(await readFile(p)).digest('hex')}"`; } catch { return ''; }
};

function guardFetch(base) {
  const real = globalThis[REAL] ||= globalThis.fetch;
  let fake = real;
  const isStore = u => String((u && u.url) || u).startsWith(base);
  const guard = (u, o) => (isStore(u) ? real(u, o) : fake(u, o));
  guard.slateGuard = true;
  Object.defineProperty(globalThis, 'fetch', {
    configurable: true,
    get: () => guard,
    set: f => { fake = !f || f.slateGuard ? real : f; },
  });
}

export async function startBlobs() {
  const dir = mkdtempSync(join(tmpdir(), 'slate-blobs-'));
  const token = 'test-token';
  const server = new BlobsServer({ directory: dir, token, port: 0 });
  // the local server checks If-Match/If-None-Match and writes in separate
  // steps, so two conditional PUTs can both succeed; netlify's store is
  // atomic. one PUT at a time gives the tests the same behaviour.
  if (typeof server.put !== 'function') throw new Error('blobs server has no put()');
  const put = server.put.bind(server);
  let tail = Promise.resolve();
  server.put = (...a) => { const run = tail.then(() => put(...a)); tail = run.catch(() => {}); return run; };
  const info = await server.start();
  const port = info && info.port;
  if (!port && port !== 0) throw new Error('blobs server gave no port');
  const base = `http://localhost:${port}`;
  process.env.NETLIFY_BLOBS_CONTEXT = Buffer.from(JSON.stringify({
    siteID: 'test-site', token, edgeURL: base, uncachedEdgeURL: base,
  })).toString('base64');
  guardFetch(base);
  return async () => {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  };
}
