// GET /download?key=SLT-XXXX-XXXX-XXXX-XXXX  (the link in the key email)
// GET /download?t=<token>                  (the my key page, 10 minutes) a live, unrevoked, unexpired key gets the
// artifact streamed from blob storage; anything else gets a plain page
// saying why.
//
// SLATE_DOWNLOAD_URL is kept for backward compat: if set and it points to
// an external host (S3, R2, etc.), the function 302s there ({key} and
// {product} are filled in). if unset or same-origin, the function streams
// the product's artifact blob, which never passes through a buffered
// response (those cap near 6 MB).
import { normKey, isKey, getOrderByKey, expiresAt, isRevoked, limited, store, TIERS, clientIp, redeemDownloadToken } from '../lib/core.mjs';

export const BLOB_KEYS = {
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
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'",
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

// a filename from upload metadata, kept to plain characters for the header.
const safeName = (v, fallback) => {
  const s = String(v || '').replace(/[^\w.\-]/g, '').slice(0, 80);
  return /\.[a-z0-9]{2,4}$/i.test(s) ? s : fallback;
};
const safeType = v => (/^[\w.+\-]+\/[\w.+\-]+$/.test(String(v || '')) ? String(v) : 'application/zip');

const handle = async event => {
  const head = event.httpMethod === 'HEAD';
  if (event.httpMethod !== 'GET' && !head) {
    return page(405, 'method not allowed', 'this link only works as a normal browser link.');
  }

  const q = event.queryStringParameters || {};
  if (await limited(`download:ip:${clientIp(event)}`, 30, 3_600_000)) {
    return page(429, 'too many attempts', 'wait a few minutes and open the link from your email again.');
  }
  // ?t= comes from the my key page and maps to a key for 10 minutes
  const fromToken = q.t != null ? await redeemDownloadToken(q.t) : null;
  if (q.t != null && !fromToken) return page(410, 'this download link has expired', 'sign in on the my key page and press download again.');
  const key = normKey(fromToken || q.key);
  if (!isKey(key)) return page(400, 'that link is incomplete', 'the key in the link is not valid. copy the whole link from your order email.');
  // mail scanners check links with HEAD; that must not spend the buyer's quota.
  if (!head && await limited(`download:${key}`, 20, 3_600_000)) {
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

  const tierDef = TIERS[acct.tier];
  const product = (tierDef && tierDef.product) || 'onyx';

  // external download URL (S3, R2, etc.): redirect there with per-key link
  const target = process.env.SLATE_DOWNLOAD_URL;
  if (isExternal(target)) {
    return {
      statusCode: 302,
      headers: {
        location: String(target).replace('{key}', encodeURIComponent(key)).replace('{product}', encodeURIComponent(product)),
        'cache-control': 'no-store',
        'x-robots-tag': 'noindex',
        'referrer-policy': 'no-referrer',
      },
      body: '',
    };
  }

  const blobKey = BLOB_KEYS[product] || BLOB_KEYS.onyx;
  try {
    const s = store();
    // metadata first: a HEAD never reads the file, and a missing artifact is
    // reported without opening a stream.
    const meta = typeof s.getMetadata === 'function' ? await s.getMetadata(blobKey) : null;
    if (typeof s.getMetadata === 'function' && !meta) {
      return page(503, 'download not ready', 'no artifact has been uploaded yet. open a ticket and we will send it directly.');
    }
    const md = (meta && meta.metadata) || {};
    const headers = {
      'content-type': safeType(md.contentType),
      'content-disposition': `attachment; filename="${safeName(md.filename, FILENAMES[product] || FILENAMES.onyx)}"`,
      'cache-control': 'no-store',
      'x-robots-tag': 'noindex',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
    };
    if (Number.isFinite(Number(md.size)) && Number(md.size) > 0) headers['content-length'] = String(Number(md.size));
    if (head) return new Response(null, { status: 200, headers });
    const stream = await s.get(blobKey, { type: 'stream' });
    if (!stream) return page(503, 'download not ready', 'no artifact has been uploaded yet. open a ticket and we will send it directly.');
    return new Response(stream, { status: 200, headers });
  } catch (e) {
    console.error('download: blob read failed', e && e.message);
    return page(503, 'download not ready', 'the artifact store is not reachable right now. try again in a few minutes, or open a ticket.');
  }
};

import { serve } from '../lib/core.mjs';
export default serve(handle);
