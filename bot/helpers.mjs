// pure helpers for the status bot, kept apart from the gateway code so they
// can be tested without the ws package or a discord connection.

// gateway intents
export const INTENTS = {
  GUILDS: 1 << 0,
  GUILD_MEMBERS: 1 << 1, // privileged: switch on "server members intent" in the developer portal
  GUILD_MODERATION: 1 << 2,
  GUILD_MESSAGES: 1 << 9,
  AUTO_MODERATION_EXECUTION: 1 << 21,
};

/* joins and leaves need GUILD_MEMBERS, bans GUILD_MODERATION, deletes
   GUILD_MESSAGES and automod actions AUTO_MODERATION_EXECUTION. */
export function intentsFor(members) {
  return INTENTS.GUILDS | INTENTS.GUILD_MODERATION | INTENTS.GUILD_MESSAGES
    | INTENTS.AUTO_MODERATION_EXECUTION | (members ? INTENTS.GUILD_MEMBERS : 0);
}

// close codes after which reconnecting with the same settings cannot work
export const FATAL_CLOSE = [4004, 4010, 4011, 4012, 4013, 4014];
export const DISALLOWED_INTENTS = 4014;

// 5s, 10s, 20s ... up to 5 minutes, with up to 20% jitter so watchers spread out
export function backoffMs(failures, rand = Math.random) {
  const base = Math.min(300_000, 5000 * 2 ** Math.max(0, failures - 1));
  return Math.round(base * (1 + 0.2 * rand()));
}

// the resume url from READY lacks the version and encoding, so add them
export function gatewayUrl(base) {
  const u = String(base || 'wss://gateway.discord.gg').replace(/\/?(\?.*)?$/, '');
  return `${u}/?v=10&encoding=json`;
}

// usernames go into embed markdown; escape it so a name cannot format the log
export const md = v => String(v == null ? '' : v).replace(/([\\`*_~|>\[\]()#@])/g, '\\$1');

// events from any other server the bot sits in are ignored
export const forGuild = (d, guild) => !guild || !d || !d.guild_id || d.guild_id === guild;

/* reads WATCHERS (or the legacy single-bot vars) into a list. entries without
   a token or a valid url are dropped, and a token used twice runs once: two
   gateway sessions on one token flap the presence and double every log. */
export function parseWatchers(env) {
  const errors = [];
  let raw;
  if (env.WATCHERS) {
    try { raw = JSON.parse(env.WATCHERS); } catch (e) { return { watchers: [], errors: [`bad WATCHERS JSON: ${e.message}`] }; }
    if (!Array.isArray(raw)) return { watchers: [], errors: ['WATCHERS must be a JSON array'] };
  } else if (env.DISCORD_BOT_TOKEN) {
    raw = [{
      name: env.CHECK_NAME || 'onyx',
      url: env.CHECK_URL || env.SLATE_SITE_URL || 'https://useslate.net',
      token: env.DISCORD_BOT_TOKEN,
      mode: env.CHECK_MODE || 'html',
      label: env.CHECK_LABEL || 'live',
    }];
  } else {
    return { watchers: [], errors: ['WATCHERS or DISCORD_BOT_TOKEN required'] };
  }
  const seen = new Set();
  const watchers = [];
  raw.forEach((w, i) => {
    const name = String((w && w.name) || `watcher${i + 1}`);
    if (!w || typeof w.token !== 'string' || !w.token) { errors.push(`${name}: no token, skipped`); return; }
    let ok = false;
    try { ok = /^https?:$/.test(new URL(w.url).protocol); } catch {}
    if (!ok) { errors.push(`${name}: bad url, skipped`); return; }
    if (seen.has(w.token)) { errors.push(`${name}: same token as another watcher, skipped`); return; }
    seen.add(w.token);
    watchers.push({ name, url: w.url, token: w.token, mode: w.mode || 'html', label: w.label || 'live' });
  });
  return { watchers, errors };
}

// is a site check a pass
export function validate(mode, status, body) {
  // the site's /health: 200 only while blobs, email and a payment provider all work
  if (mode === 'health') {
    if (status !== 200) return false;
    try { return JSON.parse(body).status === 'ok'; } catch { return false; }
  }
  if (mode === 'api') {
    if (status === 400) {
      try { return !!JSON.parse(body).error; } catch { return false; }
    }
    return status < 500;
  }
  if (mode === 'html') return status === 200 && String(body).includes('<html');
  return status < 500;
}

/* the http health answer. a watcher stopped on a fatal close code (bad token,
   intent refused) is left out: a restart cannot fix it and it was alerted
   once already, while counting it made render restart the whole service
   every minute, taking the good watchers down and alerting on every boot. */
export function healthOf(instances, started, now = Date.now()) {
  const grace = now - started < 3 * 60 * 1000;
  const stale = w => !w.lastCheckAt || now - w.lastCheckAt > 12 * 60 * 1000;
  const running = instances.filter(w => !w.fatal);
  // every watcher stopped on a fatal code: nothing works, so say so
  const ok = running.length > 0 && running.every(w => grace || (w.gatewayUp && !stale(w)));
  return { ok, stopped: instances.length - running.length };
}

// where the heartbeat goes: the site's own origin (SLATE_SITE_URL), https only
export function siteOrigin(env) {
  try {
    const u = new URL(env.SLATE_SITE_URL || 'https://useslate.net');
    return u.protocol === 'https:' ? u.origin : '';
  } catch { return ''; }
}

/* the heartbeat url, or null. the site counts the bot as alive only with
   HEALTH_SECRET, so it goes only while the watcher really holds a gateway
   session, and only to the site itself, never to whatever a watcher checks. */
/* the watcher that sends the heartbeat: the first one connected, so one
   watcher stopped on a fatal code does not make the site show discord down */
export function heartbeatSender(watchers) {
  return (watchers || []).find(w => w && w.gatewayUp && !w.fatal) || null;
}

export function heartbeatTo(w, env) {
  if (!env.HEALTH_SECRET || !w || !w.gatewayUp || w.fatal) return null;
  const site = siteOrigin(env);
  return site ? `${site}/.netlify/functions/health` : null;
}
