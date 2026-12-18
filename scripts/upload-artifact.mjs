#!/usr/bin/env node
// Upload a local build into Netlify Blobs so download.mjs can serve it.
//
//   node scripts/upload-artifact.mjs [--product onyx|flint|basalt] <path>
//   node scripts/upload-artifact.mjs --product flint dist/flint.zip
//
// needs the production site's blob credentials: NETLIFY_SITE_ID and
// NETLIFY_AUTH_TOKEN (a personal access token), or a NETLIFY_BLOBS_CONTEXT
// for the live site. a `netlify dev` / `dev:exec` context points at the local
// sandbox, so the upload would never reach buyers: that is refused unless
// --dev is passed on purpose.
import { readFileSync } from 'node:fs';
import { basename, extname } from 'node:path';
import { createHash } from 'node:crypto';
import { getStore } from '@netlify/blobs';

const BLOB_KEYS = {
  onyx: 'artifact:latest',
  flint: 'artifact:flint:latest',
  basalt: 'artifact:basalt:latest',
};
const TYPES = { '.zip': 'application/zip', '.exe': 'application/vnd.microsoft.portable-executable', '.msi': 'application/x-msi' };

const args = process.argv.slice(2);
let product = 'onyx';
let dev = false;
let file = null;
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--product') product = String(args[++i] || '').toLowerCase();
  else if (a.startsWith('--product=')) product = a.slice(10).toLowerCase();
  else if (a === '--dev') dev = true;
  else if (!a.startsWith('--')) file = a;
}
if (!file || !Object.hasOwn(BLOB_KEYS, product)) {
  console.error('usage: node scripts/upload-artifact.mjs [--product onyx|flint|basalt] <path-to-build>');
  process.exit(1);
}
const BLOB_KEY = BLOB_KEYS[product];

function blobContext() {
  const raw = process.env.NETLIFY_BLOBS_CONTEXT;
  if (!raw) return null;
  try { return JSON.parse(Buffer.from(raw, 'base64').toString('utf8')); }
  catch { return null; }
}

const isLocal = u => /^https?:\/\/(localhost|127\.|0\.0\.0\.0|\[::1\])/i.test(String(u || ''));
const ctx = blobContext();
const devContext = process.env.NETLIFY_DEV === 'true' || process.env.CONTEXT === 'dev'
  || (ctx && (isLocal(ctx.edgeURL) || isLocal(ctx.uncachedEdgeURL)));
if (devContext && !dev) {
  console.error('refusing: this is a local netlify dev context, so the upload would land in the dev sandbox, not the live site.');
  console.error('run it outside `netlify dev` with NETLIFY_SITE_ID and NETLIFY_AUTH_TOKEN set, or pass --dev to upload to the sandbox on purpose.');
  process.exit(1);
}

let s;
const siteID = process.env.NETLIFY_SITE_ID || process.env.SITE_ID;
const token = process.env.NETLIFY_AUTH_TOKEN || process.env.NETLIFY_TOKEN;
if (siteID && token && !devContext) {
  s = getStore({ name: 'slate', siteID, token });
} else if (ctx?.siteID && ctx?.token) {
  s = getStore({ name: 'slate', siteID: ctx.siteID, token: ctx.token,
    ...(ctx.edgeURL ? { edgeURL: ctx.edgeURL } : {}),
    ...(ctx.uncachedEdgeURL ? { uncachedEdgeURL: ctx.uncachedEdgeURL } : {}) });
} else {
  console.error('no blob credentials. set NETLIFY_SITE_ID and NETLIFY_AUTH_TOKEN for the live site.');
  process.exit(1);
}

const data = readFileSync(file);
const sha256 = createHash('sha256').update(data).digest('hex');
const metadata = {
  filename: basename(file).replace(/[^\w.\-]/g, '_'),
  contentType: TYPES[extname(file).toLowerCase()] || 'application/octet-stream',
  size: data.length,
  sha256,
  product,
  uploadedAt: new Date().toISOString(),
};
console.log(`uploading ${file} (${(data.length / 1024 / 1024).toFixed(1)} MB, sha256 ${sha256.slice(0, 12)}) as ${BLOB_KEY}...`);

await s.set(BLOB_KEY, data, { metadata });
console.log(`done. download.mjs now serves this ${product} build to verified buyers.`);
