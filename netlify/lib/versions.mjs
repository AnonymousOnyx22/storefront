// the one place for the client apps' fallback version, used by /version and
// /update-check when no manifest has been pushed from the admin console.
// keep this at or below what actually shipped: a higher default tells every
// client there is an update with no download behind it.
export const DEFAULT_VERSIONS = {
  onyx:  { version: '1.2.0', url: null, hash: null, notes: '' },
  flint: { version: '0.1.0', url: null, hash: null, notes: '' },
};

export const knownProduct = p => Object.hasOwn(DEFAULT_VERSIONS, p);

/* the manifest for a product: the pushed one when it has a version, else the
   default. store is passed in so this file needs nothing from core. */
export async function latestFor(store, product) {
  if (!knownProduct(product)) return null;
  let manifest = null;
  try { manifest = await store.get(`manifest:${product}`, { type: 'json' }); } catch { manifest = null; }
  if (manifest && typeof manifest.version === 'string' && manifest.version) return { ...DEFAULT_VERSIONS[product], ...manifest };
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
