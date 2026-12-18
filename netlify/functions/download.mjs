// GET /download?key=SLT-XXXX-XXXX-XXXX-XXXX
// the link in the key email. a live, unrevoked, unexpired key gets the
// artifact streamed from blob storage; anything else gets a plain page
// saying why.
//
// SLATE_DOWNLOAD_URL is kept for backward compat: if set and it points to
// an external host (S3, R2, etc.), the function 302s there. if unset or
// same-origin, the function reads the "artifact" blob and streams it.
import { normKey, isKey, getOrderByKey, expiresAt, isRevoked, limited, store, TIERS, clientIp } from '../lib/core.mjs';

const BLOB_KEYS = {
  onyx:  'artifact:latest',
  flint: 'artifact:flint:latest',
  basalt: 'artifact:basalt:latest',
};
const FILENAMES = {
  onyx:  'slate-latest.zip',
  flint: 'flint-latest.zip',
  basalt: 'basalt-latest.zip',
};

const page = (code, title, body) => ({
  statusCode: code,
  headers: {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'x-robots-tag': 'noindex',
    'referrer-policy': 'no-referrer',
  },
  body: `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Slate - ${title}</title>
<style>
  html{background:#000;color:#fff;font:14px/1.6 ui-monospace,Menlo,Consolas,monospace}
  body{max-width:520px;margin:14vh auto;padding:0 20px}
  h1{font-size:16px;font-weight:500;margin:0 0 14px;letter-spacing:.02em}
  p{color:#8c8c8c;margin:0 0 10px}
  a{color:#fff}
  .box{border:1px solid #2a2a2a;padding:14px 16px;margin:18px 0}
</style>
<h1>${title}</h1>
<div class="box"><p>${body}</p></div>
<p><a href="/help.html#contact">open a ticket</a> &middot; <a href="/">Slate</a></p>`,
});

function isExternal(url) {
  if (!url) return false;
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:') return false;
    const site = process.env.SLATE_SITE_URL || process.env.URL || '';
    if (site) {
      const s = new URL(site);
      if (u.hostname === s.hostname) return false;
    }
    return true;
  } catch {
    return false;
  }
}

const handle = async event => {
  if (event.httpMethod !== 'GET' && event.httpMethod !== 'HEAD') {
    return page(405, 'method not allowed', 'this link only works as a normal browser link.');
  }

  const q = event.queryStringParameters || {};
  const key = normKey(q.key);
  if (await limited(`download:ip:${clientIp(event)}`, 30, 3_600_000)) {
    return page(429, 'too many attempts', 'wait a few minutes and open the link from your email again.');
  }
  if (!isKey(key)) return page(400, 'that link is incomplete', 'the key in the link is not valid. copy the whole link from your order email.');
  if (await limited(`download:${key}`, 20, 3_600_000)) {
    return page(429, 'too many attempts', 'wait a few minutes and open the link from your email again.');
  }

  const acct = await getOrderByKey(key);
  if (!acct) return page(404, 'no key matches', 'that key is not in the order list. check the link in your email, or open a ticket with the address you bought with.');
  if (isRevoked(acct)) return page(403, 'this key was revoked', 'the key was refunded or withdrawn, so the download is closed too. open a ticket if you think that is wrong.');

  const exp = expiresAt(acct);
  if (exp != null && Date.now() > exp) {
    const tierName = String(acct.tier).replace(/[<>&"']/g, '');
    return page(403, 'this key has expired', `the ${tierName} key ended on ${new Date(exp).toISOString().slice(0, 10)}. buy a new one to get a fresh link.`);
  }

  // external download URL (S3, R2, etc.): redirect there with per-key link
  const target = process.env.SLATE_DOWNLOAD_URL;
  if (isExternal(target)) {
    return {
      statusCode: 302,
      headers: {
        location: String(target).replace('{key}', encodeURIComponent(key)),
        'cache-control': 'no-store',
        'x-robots-tag': 'noindex',
        'referrer-policy': 'no-referrer',
      },
      body: '',
    };
  }

  // resolve product from tier
  const tierDef = TIERS[acct.tier];
  const product = (tierDef && tierDef.product) || 'onyx';
  const blobKey = BLOB_KEYS[product] || BLOB_KEYS.onyx;
  const filename = FILENAMES[product] || FILENAMES.onyx;

  // same-origin or no URL: stream from blob storage. a buffered function
  // response tops out near 6 MB once base64 encoded, and the zip is bigger,
  // so the blob is piped straight through as a stream instead.
  try {
    const stream = await store().get(blobKey, { type: 'stream' });
    if (!stream) return page(503, 'download not ready', 'no artifact has been uploaded yet. open a ticket and we will send it directly.');
    const headers = {
      'content-type': 'application/zip',
      'content-disposition': `attachment; filename="${filename}"`,
      'cache-control': 'no-store',
      'x-robots-tag': 'noindex',
      'referrer-policy': 'no-referrer',
    };
    if (event.httpMethod === 'HEAD') {
      if (stream.cancel) stream.cancel().catch(() => {});
      return new Response(null, { status: 200, headers });
    }
    return new Response(stream, { status: 200, headers });
  } catch (e) {
    console.error('download: blob read failed', e && e.message);
    return page(503, 'download not ready', 'the artifact store is not reachable right now. try again in a few minutes, or open a ticket.');
  }
};

import { serve } from '../lib/core.mjs';
export default serve(handle);
