// discord REST helpers for the storefront. no gateway, no sdk, plain fetch.
// used by the interactions endpoint and the payment webhook for role assignment.
import { verify as cryptoVerify } from 'node:crypto';
// discord answers in well under a second; 6 s per call keeps a deferred
// reply (several calls in a row) inside the function's time limit.
const fetch = (url, opts = {}) => globalThis.fetch(url, { signal: AbortSignal.timeout(6000), ...opts });

const TOKEN = () => process.env.DISCORD_BOT_TOKEN || '';
const GUILD = () => process.env.DISCORD_GUILD_ID || '';

/* every call answers { ok, status, data } and never throws: a network error
   or timeout comes back as status 0. a 204 is ok with data null, so callers
   can tell a success from a failure (both used to come back null). */
export async function api(method, path, body, _retries = 0) {
  const opts = {
    method,
    headers: {
      authorization: `Bot ${TOKEN()}`,
      'content-type': 'application/json',
    },
  };
  if (body !== undefined && body !== null) opts.body = JSON.stringify(body);
  let r;
  try {
    r = await fetch(`https://discord.com/api/v10${path}`, opts);
  } catch (e) {
    console.error(`discord ${method} ${path}:`, e && e.message);
    return { ok: false, status: 0, data: null };
  }
  if (r.status === 429 && _retries < 2) {
    const d = await r.json().catch(() => ({}));
    const wait = Number(d.retry_after) || 1;
    // a long bucket would outlast the function, so only short waits are retried
    if (wait <= 2) {
      await new Promise(res => setTimeout(res, wait * 1000 + 250));
      return api(method, path, body, _retries + 1);
    }
    return { ok: false, status: 429, data: d };
  }
  const text = r.status === 204 ? '' : await r.text().catch(() => '');
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  if (!r.ok) console.error(`discord ${method} ${path} ${r.status}: ${text.slice(0, 200)}`);
  return { ok: r.ok, status: r.status, data };
}

export const guildId = () => GUILD();

// true or false, for calls whose success matters to what we tell the user.
export async function apiOk(method, path, body) {
  return (await api(method, path, body)).ok;
}

// discord error codes that mean the thing is already gone
const UNKNOWN_CHANNEL = 10003;
const UNKNOWN_MEMBER = 10007;
const gone = (res, code) => res.status === 404 && res.data && res.data.code === code;

export async function assignRole(userId, roleId) {
  return apiOk('PUT', `/guilds/${GUILD()}/members/${userId}/roles/${roleId}`, {});
}

// a member who left the server has no role to remove, so that counts as done.
export async function removeRole(userId, roleId) {
  const res = await api('DELETE', `/guilds/${GUILD()}/members/${userId}/roles/${roleId}`);
  return res.ok || gone(res, UNKNOWN_MEMBER);
}

export async function getMember(userId) {
  const res = await api('GET', `/guilds/${GUILD()}/members/${userId}`);
  return res.ok ? res.data : null;
}

/* discord's member search matches by prefix, so "nick" finds "nickolas".
   only exact username or nickname matches come back, never a near miss. */
export async function searchMembers(query, limit = 5) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return [];
  const res = await api('GET', `/guilds/${GUILD()}/members/search?query=${encodeURIComponent(q)}&limit=${Math.min(100, Math.max(limit, 10))}`);
  if (!res.ok || !Array.isArray(res.data)) return [];
  return exactMembers(res.data, q).slice(0, limit);
}

export const exactMembers = (rows, query) => {
  const q = String(query || '').trim().toLowerCase();
  return (rows || []).filter(m => m && m.user && [m.user.username, m.nick, m.user.global_name]
    .some(n => typeof n === 'string' && n.toLowerCase() === q));
};

export async function createChannel(name, opts = {}) {
  const res = await api('POST', `/guilds/${GUILD()}/channels`, { name, ...opts });
  return res.ok ? res.data : null;
}

export async function editChannelPerms(channelId, overwriteId, allow, deny, type = 0) {
  return apiOk('PUT', `/channels/${channelId}/permissions/${overwriteId}`, {
    type,
    allow: String(allow),
    deny: String(deny),
  });
}

export async function moveChannel(channelId, parentId) {
  return apiOk('PATCH', `/channels/${channelId}`, { parent_id: parentId });
}

// answers the posted message, or null when it could not be posted
export async function sendMessage(channelId, data) {
  const res = await api('POST', `/channels/${channelId}/messages`, { allowed_mentions: { parse: ['users'] }, ...data });
  return res.ok ? res.data : null;
}

// a channel someone already deleted by hand counts as deleted
export async function deleteChannel(channelId) {
  const res = await api('DELETE', `/channels/${channelId}`);
  return res.ok || gone(res, UNKNOWN_CHANNEL);
}

// ed25519 verification for discord interaction webhooks.
// uses node's built-in crypto (node 16+), no npm deps.
export function verifyInteraction(rawBody, signature, timestamp, publicKey) {
  if (!signature || !timestamp || !publicKey) return false;
  try {
    const msg = Buffer.from(timestamp + rawBody);
    const sig = Buffer.from(signature, 'hex');
    const key = Buffer.from(publicKey, 'hex');
    const derPrefix = Buffer.from('302a300506032b6570032100', 'hex');
    const derKey = Buffer.concat([derPrefix, key]);
    return cryptoVerify(null, msg, { key: derKey, format: 'der', type: 'spki' }, sig);
  } catch {
    return false;
  }
}

// discord permission bits used by the ticket system
export const VIEW_CHANNEL = 1n << 10n;
export const SEND_MESSAGES = 1n << 11n;
export const READ_HISTORY = 1n << 16n;
export const MANAGE_CHANNELS = 1n << 4n;
export const EMBED_LINKS = 1n << 14n;
