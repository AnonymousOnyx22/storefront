#!/usr/bin/env node
// Upload a local artifact zip into Netlify Blobs so download.mjs can serve it.
// Usage: node scripts/upload-artifact.mjs artifacts/slate-latest.zip
//
// Requires NETLIFY_BLOBS_CONTEXT in the environment (set by `netlify dev`)
// or run via: npx netlify dev:exec node scripts/upload-artifact.mjs <path>
import { readFileSync } from 'node:fs';
import { getStore } from '@netlify/blobs';

const BLOB_KEY = 'artifact:latest';

const file = process.argv[2];
if (!file) {
  console.error('usage: node scripts/upload-artifact.mjs <path-to-zip>');
  process.exit(1);
}

function blobContext() {
  const raw = process.env.NETLIFY_BLOBS_CONTEXT;
  if (!raw) return null;
  try { return JSON.parse(Buffer.from(raw, 'base64').toString('utf8')); }
  catch { return null; }
}

const ctx = blobContext();

let s;
if (ctx?.siteID) {
  s = getStore({ name: 'slate', siteID: ctx.siteID, token: ctx.token,
      ...(ctx.edgeURL ? { edgeURL: ctx.edgeURL } : {}),
      ...(ctx.uncachedEdgeURL ? { uncachedEdgeURL: ctx.uncachedEdgeURL } : {}) });
} else {
  // dev:exec doesn't always inject blob context; fall back to API token + site ID.
  const siteID = process.env.NETLIFY_SITE_ID || process.env.SITE_ID;
  const token = process.env.NETLIFY_AUTH_TOKEN || process.env.NETLIFY_TOKEN;
  if (siteID && token) {
    s = getStore({ name: 'slate', siteID, token });
  } else {
    console.error('No blob context found. Either:');
    console.error('  1. Run via: npx netlify blobs:set slate "artifact:latest" --input <path>');
    console.error('  2. Set NETLIFY_SITE_ID and NETLIFY_AUTH_TOKEN env vars');
    process.exit(1);
  }
}

const data = readFileSync(file);
console.log(`uploading ${file} (${(data.length / 1024 / 1024).toFixed(1)} MB) as ${BLOB_KEY}...`);

await s.set(BLOB_KEY, data, { consistency: 'strong' });
console.log('done. download.mjs will now serve this artifact to verified buyers.');
