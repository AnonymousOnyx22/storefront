// shared discord REST helper for the discord-setup-* scripts (not a setup script itself).
// every call has a time limit, 429s are retried at most 3 times, and a network
// error is logged and answers null instead of crashing the script half way.
export function makeApi(token) {
  const api = async (method, path, body, _retries = 0) => {
    const opts = {
      method,
      headers: { authorization: `Bot ${token}`, 'content-type': 'application/json' },
      signal: AbortSignal.timeout(15000),
    };
    if (body) opts.body = JSON.stringify(body);
    let r;
    try { r = await fetch(`https://discord.com/api/v10${path}`, opts); } catch (e) {
      console.error(`${method} ${path}: ${e && e.message}`);
      return null;
    }
    if (r.status === 429 && _retries < 3) {
      const d = await r.json().catch(() => ({}));
      await new Promise(res => setTimeout(res, (Math.min(Number(d.retry_after) || 2, 60) * 1000) + 500));
      return api(method, path, body, _retries + 1);
    }
    if (r.status === 204) return null;
    const text = await r.text().catch(() => '');
    if (!r.ok) { console.error(`${method} ${path} ${r.status}: ${text.slice(0, 300)}`); return null; }
    try { return text ? JSON.parse(text) : null; } catch { return null; }
  };
  return api;
}

/* re-running a channel script must not make a second category. this reuses a
   category with the same name and reports which channels already sit in it. */
export async function ensureCategory(api, guild, name) {
  const all = await api('GET', `/guilds/${guild}/channels`);
  if (!Array.isArray(all)) return null;
  const found = all.find(c => c.type === 4 && String(c.name).toLowerCase() === name.toLowerCase());
  const category = found || await api('POST', `/guilds/${guild}/channels`, { name, type: 4 });
  if (!category) return null;
  const inside = new Set(all.filter(c => c.parent_id === category.id).map(c => String(c.name).toLowerCase()));
  return { category, reused: Boolean(found), has: ch => inside.has(String(ch).toLowerCase()) };
}
