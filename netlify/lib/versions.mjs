// the one place for the client apps' fallback version, used by /version and
// /update-check when no manifest has been pushed from the admin console.
// keep this at or below what actually shipped: a higher default tells every
// client there is an update with no download behind it.
export const DEFAULT_VERSIONS = {
  onyx:  { version: '1.2.0', url: null, hash: null, notes: '' },
  flint: { version: '0.1.0', url: null, hash: null, notes: '' },
};

export const knownProduct = p => Object.hasOwn(DEFAULT_VERSIONS, p);

// manifest urls: https on the site's own host (or one listed in UPDATE_URL_HOSTS)
export function manifestHostOk(u) {
  const hosts = String(process.env.UPDATE_URL_HOSTS || 'useslate.net').split(',').map(h => h.trim().toLowerCase()).filter(Boolean);
  const h = u.hostname.toLowerCase();
  return hosts.some(a => h === a || h.endsWith(`.${a}`));
}

/* a stored manifest is served only if admin set-manifest would take it today:
   a.b.c version, https url on an allowed host with no credentials, a sha256. */
export function manifestValid(m) {
  if (!m || typeof m.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(m.version)) return false;
  let u = null;
  try { u = new URL(String(m.url || '')); } catch { u = null; }
  return Boolean(u && u.protocol === 'https:' && !u.username && !u.password && manifestHostOk(u)
    && /^[0-9a-f]{64}$/.test(String(m.hash || '')));
}

/* the manifest for a product: the pushed one when it passes manifestValid,
   else the default. store is passed in so this file needs nothing from core. */
export async function latestFor(store, product) {
  if (!knownProduct(product)) return null;
  let manifest = null;
  try { manifest = await store.get(`manifest:${product}`, { type: 'json' }); } catch { manifest = null; }
  if (manifestValid(manifest)) return { ...DEFAULT_VERSIONS[product], ...manifest };
  if (manifest) console.warn(`slate: stored manifest:${product} fails the url/sha256 checks, serving the default`);
  return { ...DEFAULT_VERSIONS[product] };
}

// numeric compare of a.b.c; "1.2.0-beta" reads as 1.2.0, junk as 0
export function compareVersions(a, b) {
  const parts = v => String(v || '').split('.').slice(0, 3).map(x => parseInt(x, 10) || 0);
  const pa = parts(a), pb = parts(b);
  for (let i = 0; i < 3; i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}
