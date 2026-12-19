// slate product status bot. runs multiple watchers in one process, each with
// its own discord gateway connection and presence. one service, multiple bot
// users -- one per product, each showing that product's live status.
//
// env:
//   WATCHERS                  JSON array of watcher configs (see below)
//   DISCORD_GUILD_ID          server id (shared)
//   DISCORD_STATUS_CHANNEL    channel for site up/down alerts (shared, optional)
//   DISCORD_LOG_CHANNEL       channel for audit/mod log embeds (shared, optional)
//   RENDER_EXTERNAL_URL       set by render/railway; used for self-ping keep-alive
//
// WATCHERS format (JSON array, each entry):
//   { "name": "onyx", "url": "https://useslate.net/status", "token": "...", "mode": "html", "label": "live" }
//   { "name": "flint", "url": "https://useslate.net/flint", "token": "...", "mode": "html", "label": "in development" }
//
// mode is html (page answers 200 with html), api, or health (the site's
// /.netlify/functions/health answers status ok).
//
// each watcher shows presence like "onyx: live" or "flint: in development".
// if a health check fails, it switches to "onyx: down" with dnd status.
//
// legacy single-bot env vars still work if WATCHERS is not set:
//   DISCORD_BOT_TOKEN, CHECK_URL, CHECK_NAME, CHECK_MODE
//
//   HEALTH_SECRET             same value as on netlify; the site counts the bot alive only with it
//   SLATE_SITE_URL            the site the heartbeat goes to (https only, default https://useslate.net)
//   LOG_MEMBERS               joins and leaves are logged when the server members intent is on in
//                             the developer portal. set LOG_MEMBERS=0 to never ask for it. if the
//                             portal refuses it, the bot drops it, says so once, and keeps running.
//
// run one service with all watchers in WATCHERS. never run two copies of this
// bot with the same token: each copy opens its own gateway session.

import { WebSocket } from 'ws';
import { createServer } from 'node:http';
import {
  intentsFor, FATAL_CLOSE, DISALLOWED_INTENTS, backoffMs, gatewayUrl, md, forGuild, parseWatchers, validate, healthOf,
  heartbeatTo, heartbeatSender, siteOrigin,
} from './helpers.mjs';

const GUILD = process.env.DISCORD_GUILD_ID;
const STATUS_CHANNEL = process.env.DISCORD_STATUS_CHANNEL;
const LOG_CHANNEL = process.env.DISCORD_LOG_CHANNEL;
// outage alerts belong in #errors, not buried among sales
const ALERT_WEBHOOK = process.env.DISCORD_WEBHOOK_ERRORS || process.env.ALERT_WEBHOOK || '';
const STARTED = Date.now();
if (process.env.HEALTH_SECRET && !siteOrigin(process.env)) console.error('[bot] SLATE_SITE_URL must be an https url; no heartbeat will be sent');
if (LOG_CHANNEL && !GUILD) console.error('[bot] DISCORD_GUILD_ID is not set; events from every server the bot is in will be logged');
const CHECK_INTERVAL = 5 * 60 * 1000;
const KEEPALIVE_INTERVAL = 4 * 60 * 1000;

// a crash in one handler must not kill every watcher. a rejection is logged and
// the bot keeps going; a thrown exception leaves the process in an unknown
// state, so it exits and render restarts it.
process.on('unhandledRejection', e => console.error('[bot] unhandled rejection:', (e && e.stack) || e));
process.on('uncaughtException', e => {
  console.error('[bot] uncaught exception, exiting for a clean restart:', (e && e.stack) || e);
  process.exit(1);
});

const parsed = parseWatchers(process.env);
for (const err of parsed.errors) console.error(`[bot] ${err}`);
if (!parsed.watchers.length) { console.error('[bot] no usable watcher, stopping'); process.exit(1); }
const watchers = parsed.watchers;
console.log(`[bot] ${watchers.length} watcher(s): ${watchers.map(w => w.name).join(', ')}`);

// every outside call gets a time limit and never throws
const send = async (url, opts, ms = 10000) => {
  try { return await fetch(url, { ...opts, signal: AbortSignal.timeout(ms) }); } catch (e) {
    console.error(`[bot] ${opts && opts.method || 'GET'} ${String(url).replace(/\/api\/webhooks\/.*/, '/api/webhooks/...')}: ${e && e.message}`);
    return null;
  }
};

const alert = (embed) => {
  if (!ALERT_WEBHOOK) return Promise.resolve(null);
  return send(ALERT_WEBHOOK, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ embeds: [embed], allowed_mentions: { parse: [] } }),
  });
};

// -- discord REST (shared, uses per-call token) --
const discordApi = async (token, method, path, body, _retries = 0) => {
  const opts = { method, headers: { authorization: `Bot ${token}`, 'content-type': 'application/json' } };
  if (body) opts.body = JSON.stringify(body);
  const r = await send(`https://discord.com/api/v10${path}`, opts, 15000);
  if (!r) return null;
  if (r.status === 429 && _retries < 3) {
    const retry = Number((await r.json().catch(() => ({}))).retry_after) || 2;
    await new Promise(res => setTimeout(res, Math.min(retry, 60) * 1000 + 500));
    return discordApi(token, method, path, body, _retries + 1);
  }
  if (r.status === 204) return null;
  const text = await r.text().catch(() => '');
  if (!r.ok) {
    console.error(`${method} ${path} ${r.status}: ${text.slice(0, 200)}`);
    return null;
  }
  try { return text ? JSON.parse(text) : null; } catch { return null; }
};

// -- audit log (uses first watcher's token) --
const log = async (title, description, color = 0x8c8c8c, fields = []) => {
  if (!LOG_CHANNEL || !watchers[0]) return;
  await discordApi(watchers[0].token, 'POST', `/channels/${LOG_CHANNEL}/messages`, {
    embeds: [{
      title,
      description,
      color,
      fields,
      timestamp: new Date().toISOString(),
    }],
    allowed_mentions: { parse: [] },
  });
};

// -- health check --
const runCheck = async (url, mode) => {
  const t = Date.now();
  try {
    const r = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      signal: AbortSignal.timeout(12000),
      headers: { 'user-agent': 'slate-bot/1.0' },
    });
    const ms = Date.now() - t;
    if (r.status >= 500) return { ok: false, ms, detail: `HTTP ${r.status}` };
    const body = await r.text();
    const passed = validate(mode, r.status, body);
    return { ok: passed, ms, detail: passed ? `${r.status}` : `${r.status} (bad body)` };
  } catch (err) {
    return { ok: false, ms: Date.now() - t, detail: (err && (err.code || err.message)) || 'timeout' };
  }
};

// -- per-watcher gateway state --
class Watcher {
  constructor(config) {
    this.name = config.name;
    this.url = config.url;
    this.token = config.token;
    this.mode = config.mode || 'html';
    this.label = config.label || 'live';
    this.ws = null;
    this.heartbeatInterval = null;
    this.heartbeatStart = null;
    this.reconnectTimer = null;
    this.acked = true;
    this.seq = null;
    this.sessionId = null;
    this.resumeUrl = null;
    this.lastStatus = null;
    this.botUser = null;
    this.failures = 0;
    // only the first watcher logs server events, so only it asks for members
    this.members = false;
  }

  get open() { return Boolean(this.ws && this.ws.readyState === WebSocket.OPEN); }

  sendJson(payload) {
    if (!this.open) return false;
    try { this.ws.send(JSON.stringify(payload)); return true; } catch (e) {
      console.error(`[${this.name}] send failed:`, e && e.message);
      return false;
    }
  }

  sendPresence(up) {
    this.sendJson({
      op: 3,
      d: {
        since: null,
        activities: [{
          name: up ? `${this.name}: ${this.label}` : `${this.name}: down`,
          type: 3,
        }],
        status: up ? 'online' : 'dnd',
        afk: false,
      },
    });
  }

  async postStatusUpdate(up, result) {
    const embed = {
      title: up ? `${this.name.toUpperCase()}: RECOVERED` : `${this.name.toUpperCase()}: DOWN`,
      color: up ? 0x2ecc71 : 0xe74c3c,
      description: up
        ? `${this.name} is back online (${result.ms}ms)`
        : `${this.name} is unreachable: ${md(result.detail)}`,
      footer: { text: this.url },
      timestamp: new Date().toISOString(),
    };

    if (STATUS_CHANNEL) {
      await discordApi(this.token, 'POST', `/channels/${STATUS_CHANNEL}/messages`, { embeds: [embed], allowed_mentions: { parse: [] } });
    }
    await alert(embed);
  }

  async checkAndUpdate() {
    try {
      const result = await runCheck(this.url, this.mode);
      this.lastCheckAt = Date.now();
      this.sendPresence(result.ok);

      if (this.lastStatus !== null && this.lastStatus !== result.ok) {
        await this.postStatusUpdate(result.ok, result);
      }
      this.lastStatus = result.ok;
      console.log(`[${this.name}] ${result.ok ? 'UP' : 'DOWN'} ${result.ms}ms`);

      // heartbeat: one per round, from the first connected watcher, only to
      // the site (see heartbeatTo). the check itself still runs while
      // disconnected, so down alerts work.
      const beat = this === heartbeatSender(instances) ? heartbeatTo(this, process.env) : null;
      if (beat) {
        await send(beat, {
          headers: { 'user-agent': 'slate-bot/1.0', 'x-health-secret': process.env.HEALTH_SECRET },
        }, 8000);
      }
    } catch (e) {
      console.error(`[${this.name}] check failed:`, e && e.message);
    }
  }

  /* a heartbeat with no ack since the last one means a zombie connection:
     drop it and reconnect (resuming), as discord asks. */
  heartbeat() {
    if (!this.open) return;
    if (!this.acked) {
      console.error(`[${this.name}] no heartbeat ack, reconnecting`);
      try { this.ws.terminate(); } catch {}
      return;
    }
    this.acked = false;
    this.sendJson({ op: 1, d: this.seq });
  }

  stopHeartbeat() {
    if (this.heartbeatStart) clearTimeout(this.heartbeatStart);
    if (this.heartbeatInterval) clearInterval(this.heartbeatInterval);
    this.heartbeatStart = null;
    this.heartbeatInterval = null;
  }

  identify() {
    this.sendJson({
      op: 2,
      d: {
        token: this.token,
        // guilds, moderation (bans), guild messages, automod execution, and
        // server members (privileged) for the watcher that logs joins.
        intents: intentsFor(this.members),
        properties: { os: 'linux', browser: 'slate-bot', device: 'slate-bot' },
        presence: {
          activities: [{ name: `${this.name}: checking...`, type: 3 }],
          status: 'idle',
          afk: false,
        },
      },
    });
  }

  resume() {
    this.sendJson({ op: 6, d: { token: this.token, session_id: this.sessionId, seq: this.seq } });
  }

  scheduleReconnect(wait, resume) {
    if (this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect(resume && this.resumeUrl ? gatewayUrl(this.resumeUrl) : null);
    }, wait);
  }

  async onMessage(raw) {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    if (msg.s) this.seq = msg.s;

    switch (msg.op) {
      case 10: {
        const interval = Number(msg.d && msg.d.heartbeat_interval) || 41250;
        this.stopHeartbeat();
        this.acked = true;
        // the first beat waits a random part of the interval, as discord asks
        this.heartbeatStart = setTimeout(() => {
          this.heartbeat();
          this.heartbeatInterval = setInterval(() => this.heartbeat(), interval);
        }, Math.floor(interval * Math.random()));
        if (this.sessionId && this.resumeUrl) this.resume();
        else this.identify();
        break;
      }
      case 11: this.acked = true; break;
      case 1: this.sendJson({ op: 1, d: this.seq }); break;
      // reconnect: a non-1000 code keeps the session resumable
      case 7: try { this.ws.close(4900); } catch {} break;
      case 9: {
        // invalid session: d says whether it can still be resumed
        if (!msg.d) { this.sessionId = null; this.resumeUrl = null; this.seq = null; }
        await new Promise(r => setTimeout(r, 1000 + Math.floor(Math.random() * 4000)));
        if (this.sessionId) this.resume();
        else this.identify();
        break;
      }
      case 0: {
        const t = msg.t;
        const d = msg.d || {};
        if (t === 'READY') {
          this.sessionId = d.session_id;
          this.resumeUrl = d.resume_gateway_url;
          this.botUser = d.user;
          this.gatewayUp = true;
          this.failures = 0;
          console.log(`[${this.name}] connected as ${d.user && d.user.username}`);
          await this.checkAndUpdate();
        }
        if (t === 'RESUMED') {
          this.gatewayUp = true;
          this.failures = 0;
          console.log(`[${this.name}] resumed`);
        }
        // only the first watcher handles server events (audit log), and only for our server
        if (this === instances[0] && forGuild(d, GUILD)) {
          const handler = EVENTS[t];
          if (handler) await handler(d);
        }
        break;
      }
    }
  }

  connect(url) {
    const gateway = url || gatewayUrl();
    console.log(`[${this.name}] connecting...`);
    let ws;
    try { ws = new WebSocket(gateway); } catch (e) {
      console.error(`[${this.name}] could not open the gateway:`, e && e.message);
      this.failures += 1;
      this.scheduleReconnect(backoffMs(this.failures), false);
      return;
    }
    this.ws = ws;

    ws.on('message', raw => {
      this.onMessage(raw).catch(e => console.error(`[${this.name}] event error:`, e && e.message));
    });

    ws.on('close', (code) => {
      if (this.ws !== ws) return;
      this.stopHeartbeat();
      this.gatewayUp = false;
      // the portal has the members intent off: carry on without it, say so once
      if (code === DISALLOWED_INTENTS && this.members) {
        this.members = false;
        console.error(`[${this.name}] server members intent is off in the developer portal; joins and leaves will not be logged`);
        alert({ title: `${this.name} bot: member logging off`, description: 'discord refused the server members intent (4014). switch on "server members intent" in the developer portal, then restart the service, to log joins and leaves.', color: 0xffa500 });
        this.sessionId = null; this.resumeUrl = null;
        this.scheduleReconnect(5000, false);
        return;
      }
      if (FATAL_CLOSE.includes(code)) {
        console.error(`[${this.name}] fatal close code ${code}, not reconnecting`);
        this.fatal = code;
        alert({ title: `${this.name} bot stopped`, description: `discord closed the connection with code ${code} (4004 bad token, 4014 intent not enabled). fix it and restart the service.`, color: 0xff0000 });
        return;
      }
      const resumable = code !== 4007 && code !== 4009 && Boolean(this.sessionId);
      if (!resumable) { this.sessionId = null; this.resumeUrl = null; this.seq = null; }
      // wait longer after each failed attempt: 5s, 10s, 20s... up to 5 minutes
      this.failures += 1;
      const wait = backoffMs(this.failures);
      console.log(`[${this.name}] disconnected (${code}), reconnecting in ${Math.round(wait / 1000)}s...`);
      this.scheduleReconnect(wait, resumable);
    });

    ws.on('error', (err) => {
      console.error(`[${this.name}] ws error:`, err && err.message);
    });
  }
}

// -- event handlers (audit log, run by first watcher only) --
const handleMemberAdd = async (d) => {
  const tag = md(d.user?.username || 'unknown');
  const id = d.user?.id || '?';
  let age = null;
  try { age = Math.floor((Date.now() - (Number(BigInt(id) >> 22n) + 1420070400000)) / 86400000); } catch {}
  const fields = [];
  if (age !== null) fields.push({ name: 'account age', value: `${age} days`, inline: true });
  fields.push({ name: 'id', value: String(id), inline: true });
  await log('Member Joined', `**${tag}** (<@${id}>)`, 0x2ecc71, fields);
};

const memberEvent = (title, color) => async (d) => {
  const tag = md(d.user?.username || 'unknown');
  const id = d.user?.id || '?';
  await log(title, `**${tag}** (<@${id}>)`, color, [
    { name: 'id', value: String(id), inline: true },
  ]);
};

const handleMessageDelete = async (d) => {
  const channelId = d.channel_id;
  // deletions in the log channel itself are not logged again
  if (!channelId || channelId === LOG_CHANNEL) return;
  const fields = [{ name: 'channel', value: `<#${channelId}>`, inline: true }];
  if (d.id) fields.push({ name: 'message id', value: String(d.id), inline: true });
  await log('Message Deleted', `A message was deleted in <#${channelId}>.`, 0xffa500, fields);
};

const handleAutoModExecution = async (d) => {
  const user = d.user_id ? `<@${d.user_id}>` : 'unknown';
  const rule = d.rule_trigger_type;
  const action = d.action?.type;
  const content = String(d.content || '').slice(0, 200);
  const matched = String(d.matched_keyword || d.matched_content || '');

  const triggerNames = { 1: 'keyword', 3: 'spam', 4: 'keyword preset', 5: 'mention spam', 6: 'member profile' };
  const actionNames = { 1: 'block message', 2: 'alert', 3: 'timeout', 4: 'block interaction' };

  const fields = [
    { name: 'user', value: user, inline: true },
    { name: 'trigger', value: triggerNames[rule] || `type ${rule}`, inline: true },
    { name: 'action', value: actionNames[action] || `type ${action}`, inline: true },
  ];
  if (matched) fields.push({ name: 'matched', value: md(matched.slice(0, 100)) });
  if (content) fields.push({ name: 'content', value: md(content) });
  if (d.channel_id) fields.push({ name: 'channel', value: `<#${d.channel_id}>`, inline: true });

  await log('AutoMod Action', `AutoMod triggered on ${user}.`, 0xffa500, fields);
};

const EVENTS = {
  GUILD_MEMBER_ADD: handleMemberAdd,
  GUILD_MEMBER_REMOVE: memberEvent('Member Left', 0xe74c3c),
  GUILD_BAN_ADD: memberEvent('Member Banned', 0xe74c3c),
  GUILD_BAN_REMOVE: memberEvent('Member Unbanned', 0x2ecc71),
  MESSAGE_DELETE: handleMessageDelete,
  AUTO_MODERATION_ACTION_EXECUTION: handleAutoModExecution,
};

// -- start all watchers --
const instances = watchers.map((config, i) => {
  const w = new Watcher(config);
  if (i === 0 && LOG_CHANNEL) w.members = process.env.LOG_MEMBERS !== '0';
  // stagger connections so we don't hit discord's identify rate limit
  setTimeout(() => w.connect(), i * 6000);
  setInterval(() => { w.checkAndUpdate().catch(() => {}); }, CHECK_INTERVAL);
  return w;
});

// -- keep-alive self-ping --
const extUrl = process.env.RENDER_EXTERNAL_URL || process.env.RAILWAY_PUBLIC_DOMAIN;
if (extUrl) {
  const pingUrl = extUrl.startsWith('http') ? extUrl : `https://${extUrl}`;
  console.log(`[bot] keep-alive pinging ${pingUrl} every ${KEEPALIVE_INTERVAL / 1000}s`);
  setInterval(() => { send(pingUrl, {}, 10000).catch(() => {}); }, KEEPALIVE_INTERVAL);
} else {
  console.log('[bot] no external URL set, skipping self-ping keep-alive');
}

// -- http health endpoint --
const PORT = process.env.PORT || 3000;
/* answers 503 when a bot has lost discord or stopped checking, so render and
   uptimerobot see a dead bot as down instead of a happy 200. a watcher stopped
   on a fatal code only shows in the stopped count (see healthOf). no urls or
   bot names on a public page. */
createServer((req, res) => {
  const h = healthOf(instances, STARTED);
  res.writeHead(h.ok ? 200 : 503, { 'content-type': 'application/json' });
  res.end(JSON.stringify(h));
}).listen(PORT, () => console.log(`[bot] http health on :${PORT}`));
