// restore the blob store from a backup. dry run unless --apply.
//
//   node scripts/restore.mjs <file.json.gz[.enc] | file.json | backup:NAME> [--prefix order-k:] [--apply] [--force]
//
// pay:, mailq: and dbind: records missing now were used up (paid, sent,
// released) and are not created again unless --prefix names them
// (--prefix mailq: re-sends those key emails). an encrypted off-site copy needs BACKUP_ENC_KEY.
//
// a file is an off-site copy (or a v1 json backup); backup:NAME is read from
// the store itself (list them in the admin console). needs NETLIFY_SITE_ID
// and NETLIFY_AUTH_TOKEN (a personal access token) in the environment.
// never deletes. a record that changed since the backup is kept unless
// --force. the report lists what would be created, overwritten and kept.
import { readFileSync } from 'node:fs';
import { getStore } from '@netlify/blobs';
import { decode, restore, readBackup } from '../netlify/lib/backup.mjs';

const args = process.argv.slice(2);
const flag = f => args.includes(f);
const opt = f => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : undefined; };
const source = args.find((a, i) => !a.startsWith('--') && args[i - 1] !== '--prefix');

// a bare --prefix would otherwise mean "everything"
if (flag('--prefix') && (!opt('--prefix') || opt('--prefix').startsWith('--'))) {
  console.error('--prefix needs a value, e.g. --prefix order-k:');
  process.exit(2);
}
if (!source) {
  console.error('usage: node scripts/restore.mjs <file | backup:NAME> [--prefix p] [--apply] [--force]');
  process.exit(2);
}
const siteID = process.env.NETLIFY_SITE_ID;
const token = process.env.NETLIFY_AUTH_TOKEN;
if (!siteID || !token) {
  console.error('set NETLIFY_SITE_ID and NETLIFY_AUTH_TOKEN first');
  process.exit(2);
}

const s = getStore({ name: 'slate', siteID, token });
const snap = source.startsWith('backup:') ? await readBackup(source, s) : decode(readFileSync(source));
const out = await restore(snap, { s, prefix: opt('--prefix') || '', apply: flag('--apply'), force: flag('--force'), sample: 200 });

console.log(`backup taken ${snap.createdAt || 'unknown'}, ${out.total} records${out.prefix ? ` under ${out.prefix}` : ''}`);
console.log(`missing now (create):     ${out.create.n}`);
console.log(`older now (overwrite):    ${out.overwrite.n}${out.force ? ' (forced)' : ''}`);
console.log(`changed since (kept):     ${out.keptNewer.n}`);
console.log(`used up, not recreated:   ${out.consumed.n}`);
if (out.apply) console.log(`changed while restoring:  ${out.changed.n} (kept)`);
console.log(`unchanged:                ${out.same}`);
for (const [label, part] of [['create', out.create], ['overwrite', out.overwrite], ['kept', out.keptNewer], ['changed', out.changed]]) {
  for (const k of part.keys) console.log(`  ${label}  ${k}`);
}
console.log(out.apply ? `written: ${out.written}` : 'dry run, nothing written. add --apply to write.');
