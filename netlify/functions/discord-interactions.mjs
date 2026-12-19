// POST /.netlify/functions/discord-interactions
// discord interactions endpoint: ticket panel buttons and key verification.
// register this URL in the discord developer portal under "interactions endpoint url".
import {
  api, guildId, assignRole, createChannel, sendMessage, verifyInteraction,
  VIEW_CHANNEL, SEND_MESSAGES, READ_HISTORY, EMBED_LINKS,
} from '../lib/discord.mjs';
import {
  TIERS, sellableTier, onSale, getOrderByKey, isKey, normKey, json, serve, expiresAt,
  normEmail, isEmail, siteUrl, saveOrder, touch, store, limited, notify,
  readKeyRecord, withEmailLock,
} from '../lib/core.mjs';

const PUBLIC_KEY = () => process.env.DISCORD_APP_PUBLIC_KEY || '';
const OPEN_CAT = () => process.env.DISCORD_OPEN_TICKETS_CATEGORY || '';
const CLOSED_CAT = () => process.env.DISCORD_CLOSED_TICKETS_CATEGORY || '';
const STAFF_ROLE = () => process.env.DISCORD_STAFF_ROLE_ID || '';
const VERIFIED_ROLE = () => process.env.DISCORD_VERIFIED_ROLE_ID || '';

// interaction types
const PING = 1;
const COMMAND = 2;
const COMPONENT = 3;
const MODAL_SUBMIT = 5;

// response types
const PONG = 1;
const CHANNEL_MSG = 4;
const DEFERRED_MSG = 5;
const MODAL = 9;

const TICKET_CATEGORIES = {
  'ticket:purchase': { label: 'Purchase Support', prefix: 'purchase' },
  'ticket:hardware': { label: 'Hardware Issue', prefix: 'hardware' },
  'ticket:account':  { label: 'Account Issue', prefix: 'account' },
  'ticket:bug':      { label: 'Bug Report', prefix: 'bug' },
  'ticket:other':    { label: 'Other', prefix: 'other' },
};

function respond(type, data) {
  return json(200, { type, data });
}

function ephemeral(content) {
  return respond(CHANNEL_MSG, { content, flags: 64 });
}

// a signed request older than this is refused, so a captured one cannot be replayed later
const MAX_AGE_SEC = 300;

/* the first follow-up after a deferred reply replaces the "thinking" message
   (discord treats it as an edit of the original response). */
async function followup(appId, token, data) {
  const res = await api('POST', `/webhooks/${appId}/${token}`, { allowed_mentions: { parse: [] }, ...data });
  if (!res.ok) console.error('discord: could not deliver the deferred reply', res.status);
  return res.ok;
}

/* discord gives an interaction 3 seconds. anything that touches blobs or the
   discord api can pass that on a cold start, which shows "This interaction
   failed" and makes buyers click again. so the reply is "thinking" at once and
   the real answer replaces it when the work is done. without waitUntil (or
   without an app id) the work runs inline as before. */
export function makeDefer(context, appId, token) {
  return (work, hidden) => {
    if (!context || typeof context.waitUntil !== 'function' || !token || !appId) return work();
    context.waitUntil((async () => {
      let res;
      try { res = await work(); } catch (e) {
        console.error('discord: deferred work failed', e && e.message);
        res = ephemeral('Something went wrong. Try again, or message staff directly.');
      }
      let data = {};
      try { data = JSON.parse(res.body).data || {}; } catch {}
      if (!data.content && !data.embeds) data = { content: 'Done.' };
      if (hidden) data.flags = 64;
      await followup(appId, token, data);
    })());
    return respond(DEFERRED_MSG, hidden ? { flags: 64 } : {});
  };
}

/* per-user ticket state lives in blobs: an in-memory map reset on every cold
   start and was not shared between instances, so the cooldown did nothing.
   the cooldown is set when an attempt starts (so a double click does not make
   two channels) and cleared again if the channel could not be made. */
const COOLDOWN_MS = 60_000;
const userTicketId = id => `dticket:user:${id}`;
const coolId = id => `dticket:cool:${id}`;

// the second argument is no longer used: the marker is a conditional write
export async function ticketGate(user) {
  const s = store();
  const strong = { type: 'json', consistency: 'strong' };
  let cool = null;
  let unread = false;
  try {
    cool = await s.getWithMetadata(coolId(user.id), strong);
    if (cool && cool.data && Date.now() - Number(cool.data.at || 0) < COOLDOWN_MS) return 'Wait a minute before opening another ticket.';
  } catch (e) { unread = true; /* store trouble: let them try */ }
  let open = null;
  try { open = await s.get(userTicketId(user.id), strong); } catch (e) {}
  if (open && open.channelId) {
    // a channel staff deleted by hand, or one already closed, no longer counts
    const ch = await api('GET', `/channels/${open.channelId}`);
    const closed = ch.ok && ch.data && CLOSED_CAT() && ch.data.parent_id === CLOSED_CAT();
    if (ch.status !== 404 && !closed) return `You already have an open ticket: <#${open.channelId}>`;
    await s.delete(userTicketId(user.id)).catch(() => {});
  }
  /* two clicks that both got here: the marker is written only if it is new,
     or only over the stale one that was read, so exactly one goes on. */
  const stale = cool && cool.data;
  if (unread || (stale && !cool.etag)) return null; // cannot write it safely: let them try
  try {
    const w = await s.set(coolId(user.id), JSON.stringify({ at: Date.now() }), stale ? { onlyIfMatch: cool.etag } : { onlyIfNew: true });
    if (w && w.modified === false) return 'Wait a minute before opening another ticket.';
  } catch (e) { /* store trouble: let them try */ }
  return null;
}
async function rememberTicket(user, channelId) {
  try { await store().setJSON(userTicketId(user.id), { channelId, at: Date.now() }); } catch (e) {}
}
async function ticketFailed(label, user) {
  await store().delete(coolId(user.id)).catch(() => {});
  await notify('DISCORD TICKET FAILED', [`could not create a ${label} ticket channel. the open tickets category may be full (discord allows 50 channels per category) or the bot lost Manage Channels.`], 'error').catch(() => {});
  return ephemeral('Could not open a ticket right now. Try again in a few minutes, or message staff directly.');
}

const closeRow = {
  type: 1,
  components: [{ type: 2, style: 4, label: 'Close Ticket', custom_id: 'ticket:close' }],
};

async function createTicketChannel(prefix, label, user, appId) {
  const openCat = OPEN_CAT();
  if (!openCat) return null;

  const guild = guildId();
  const staffRole = STAFF_ROLE();
  const name = String(user.username || '');
  const tag = name.replace(/[^a-z0-9]/gi, '').slice(0, 12) || 'user';
  const suffix = Date.now().toString(36).slice(-4);
  const member = String(VIEW_CHANNEL | SEND_MESSAGES | READ_HISTORY);

  const overwrites = [
    { id: guild, type: 0, deny: String(VIEW_CHANNEL), allow: '0' },
    { id: user.id, type: 1, allow: member, deny: '0' },
  ];
  // the bot itself must see the channel to post in it without administrator
  if (appId) overwrites.push({ id: appId, type: 1, allow: String(VIEW_CHANNEL | SEND_MESSAGES | READ_HISTORY | EMBED_LINKS), deny: '0' });
  if (staffRole) {
    overwrites.push({ id: staffRole, type: 0, allow: member, deny: '0' });
  }

  return createChannel(`${prefix}-${tag}-${suffix}`, {
    type: 0,
    parent_id: openCat,
    topic: `${label} ticket opened by ${name.slice(0, 40)}`,
    permission_overwrites: overwrites,
  });
}

// tier menu entries: only what is on sale, described by what it actually is
export function tierOptions() {
  return Object.entries(TIERS)
    .filter(([, t]) => onSale(t))
    .map(([k, t]) => {
      const product = t.product || 'onyx';
      const prod = product[0].toUpperCase() + product.slice(1);
      const what = product === 'flint' ? 'recoil scripts' : product === 'bundle' ? 'Onyx and Flint' : 'unlimited spoofs';
      return { label: `${prod} ${t.label} - $${t.price}`, value: k, description: `$${t.price} USD, ${what}` };
    })
    .slice(0, 25);
}

async function handlePurchaseButton(interaction, appId) {
  const user = interaction.member?.user || interaction.user;
  if (!user) return ephemeral('Could not identify you.');
  if (!OPEN_CAT()) return ephemeral('Ticket system is not configured. Contact staff directly.');

  const gate = await ticketGate(user);
  if (gate) return ephemeral(gate);

  const ch = await createTicketChannel('purchase', 'Purchase', user, appId);
  if (!ch) return ticketFailed('purchase', user);
  await rememberTicket(user, ch.id);

  const posted = await sendMessage(ch.id, {
    content: `<@${user.id}>`,
    embeds: [{
      title: 'Purchase',
      description: 'Select a tier below to get started. You pay on the checkout page and your key arrives by email.',
      color: 0xffffff,
      timestamp: new Date().toISOString(),
    }],
    components: [
      {
        type: 1,
        components: [{
          type: 3,
          custom_id: 'purchase:tier',
          placeholder: 'Select a tier',
          options: tierOptions(),
        }],
      },
      closeRow,
    ],
  });
  if (!posted) return ephemeral(`Ticket created: <#${ch.id}>. The tier menu could not be posted, so staff will help you there.`);

  return ephemeral(`Ticket created: <#${ch.id}>`);
}

function handleTierSelect(interaction) {
  const tier = interaction.data?.values?.[0];
  const t = sellableTier(tier);
  if (!t) return ephemeral('Invalid tier.');

  return respond(MODAL, {
    title: `Purchase: ${t.label} - $${t.price}`.slice(0, 45),
    custom_id: `purchase:email:${tier}`,
    components: [{
      type: 1,
      components: [{
        type: 4,
        custom_id: 'email_input',
        label: 'Email (your key will be sent here)',
        style: 1,
        placeholder: 'you@example.com',
        required: true,
        min_length: 5,
        max_length: 100,
      }],
    }],
  });
}

export const modalValue = (interaction, id) => {
  const rows = interaction.data?.components || [];
  for (const row of rows) {
    const hit = (row.components || []).find(c => c.custom_id === id);
    if (hit) return String(hit.value || '');
  }
  return '';
};

function readPurchaseEmail(interaction, tier) {
  const email = normEmail(modalValue(interaction, 'email_input'));
  if (!isEmail(email)) return { error: 'Invalid email address. Try again.' };
  const t = sellableTier(tier);
  if (!t) return { error: 'Invalid tier.' };
  return { email, t };
}

async function handlePurchaseEmail(interaction, tier, { email, t }) {
  const site = siteUrl();
  // the email rides along so the buyer does not have to type it twice
  const checkoutUrl = `${site}/checkout.html?tier=${encodeURIComponent(tier)}&email=${encodeURIComponent(email)}`;

  const channelId = interaction.channel_id || interaction.channel?.id;
  const posted = channelId ? await sendMessage(channelId, {
    embeds: [{
      title: `Purchase: ${t.label} - $${t.price}`,
      description: [
        `**Tier:** ${t.label}`,
        `**Price:** $${t.price} USD`,
        `**Email:** \`${email}\``,
        '',
        `Click the link below to complete your purchase. The checkout page is filled in with \`${email}\`; your key is emailed to the address entered there as soon as the payment clears.`,
        '',
        `**[Pay Now](${checkoutUrl})**`,
      ].join('\n'),
      color: 0xffffff,
      timestamp: new Date().toISOString(),
    }],
    components: [closeRow],
  }) : null;

  // if the ticket post failed, the buyer still gets the link, privately
  if (!posted) return ephemeral(`Pay here (the page is filled in with ${email}): ${checkoutUrl}`);
  return ephemeral('Checkout link posted in the ticket. Your key is emailed to the address on the checkout page once you pay.');
}

async function handleTicketButton(customId, interaction, defer, appId) {
  if (customId === 'ticket:purchase') return defer(() => handlePurchaseButton(interaction, appId), true);

  const cat = Object.hasOwn(TICKET_CATEGORIES, customId) ? TICKET_CATEGORIES[customId] : null;
  if (!cat) return ephemeral('Unknown ticket type.');

  const user = interaction.member?.user || interaction.user;
  if (!user) return ephemeral('Could not identify you.');
  if (!OPEN_CAT()) return ephemeral('Ticket system is not configured. Contact staff directly.');

  return defer(async () => {
    const gate = await ticketGate(user);
    if (gate) return ephemeral(gate);

    const ch = await createTicketChannel(cat.prefix, cat.label, user, appId);
    if (!ch) return ticketFailed(cat.label, user);
    await rememberTicket(user, ch.id);

    const posted = await sendMessage(ch.id, {
      content: `<@${user.id}>`,
      embeds: [{
        title: cat.label,
        description: `Ticket opened by <@${user.id}>.\nDescribe your issue below and staff will respond.`,
        color: 0xffffff,
        timestamp: new Date().toISOString(),
      }],
      components: [closeRow],
    });
    if (!posted) console.error('discord: ticket opened but the first message failed', ch.id);

    return ephemeral(`Ticket created: <#${ch.id}>`);
  }, true);
}

/* closing locks members out and moves the channel. the bot's own overwrite is
   kept, or it could not post in or delete the channel later. */
export function lockOverwrites(overwrites, botId) {
  return (overwrites || []).map(ow => (ow.type === 1 && ow.id !== botId
    ? { id: ow.id, type: 1, allow: '0', deny: String(VIEW_CHANNEL) }
    : ow));
}

async function closeTicket(channelId, user, closedCat, appId) {
  /* the reads run together, then the writes run together. */
  const [ch, msgs] = await Promise.all([
    api('GET', `/channels/${channelId}`),
    api('GET', `/channels/${channelId}/messages?limit=100`),
  ]);
  // without the current overwrites the patch below would wipe them and open the channel to everyone
  if (!ch.ok || !ch.data) return ephemeral('Could not read this channel. Try again in a minute.');
  if (ch.data.parent_id === closedCat) return ephemeral('This ticket is already closed.');
  const overwrites = ch.data.permission_overwrites || [];
  const members = overwrites.filter(ow => ow.type === 1 && ow.id !== appId).map(ow => ow.id);

  const moved = await api('PATCH', `/channels/${channelId}`, { parent_id: closedCat, permission_overwrites: lockOverwrites(overwrites, appId) });
  if (!moved.ok) {
    return ephemeral('Could not close this ticket. The closed tickets category may be full (50 channels) or the bot lost Manage Channels.');
  }

  // transcript: kept for 180 days as evidence for disputes and refunds
  const got = msgs.ok && Array.isArray(msgs.data) ? msgs.data : [];
  const transcript = got.slice().reverse().map(m => ({
    at: m.timestamp, author: m.author?.username || '?', authorId: m.author?.id || null,
    content: String(m.content || '').slice(0, 2000),
    embeds: (m.embeds || []).map(e => [e.title, e.description].filter(Boolean).join(': ')).slice(0, 3),
  }));
  const s = store();
  const [saved] = await Promise.all([
    s.setJSON(`transcript:${channelId}`, {
      channelId, name: ch.data.name || null, closedBy: user.id, closedAt: Date.now(), members, messages: transcript,
      // discord answers at most 100: older messages, the first ones, are not in it
      truncated: got.length >= 100, readFailed: !msgs.ok,
    }).then(() => true, () => false),
    s.setJSON(`dticket:closed:${channelId}`, { channelId, closedAt: Date.now() }).catch(() => {}),
    ...members.map(id => s.delete(userTicketId(id)).catch(() => {})),
  ]);
  if (!saved) await notify('DISCORD TRANSCRIPT NOT SAVED', [`ticket ${ch.data.name || channelId} was closed but its transcript could not be stored. the channel is deleted in 7 days.`], 'error').catch(() => {});

  return respond(CHANNEL_MSG, {
    embeds: [{
      title: 'Ticket Closed',
      description: `Closed by <@${user.id}>. ${saved ? 'A transcript was saved.' : 'The transcript could not be saved; staff were told.'} This channel is deleted after 7 days.`,
      color: 0x8c8c8c,
      timestamp: new Date().toISOString(),
    }],
    allowed_mentions: { parse: [] },
  });
}

function handleTicketClose(interaction, defer, appId) {
  const channelId = interaction.channel_id || interaction.channel?.id;
  if (!channelId) return ephemeral('Could not identify channel.');

  const user = interaction.member?.user || interaction.user;
  if (!user) return ephemeral('Could not identify you.');
  const staffRole = STAFF_ROLE();
  const isStaff = Boolean(staffRole && interaction.member?.roles?.includes(staffRole));
  let perms = 0n;
  try { perms = BigInt(interaction.member?.permissions || '0'); } catch {}
  const isAdmin = (perms & (1n << 3n)) !== 0n;

  if (!isStaff && !isAdmin) return ephemeral('Only staff can close tickets.');

  const closedCat = CLOSED_CAT();
  if (!closedCat) return ephemeral('Closed tickets category is not configured.');

  return defer(() => closeTicket(channelId, user, closedCat, appId), false);
}

function handleVerifyStart() {
  return respond(MODAL, {
    title: 'Verify Your Key',
    custom_id: 'verify:submit',
    components: [{
      type: 1,
      components: [{
        type: 4,
        custom_id: 'key_input',
        label: 'License Key',
        style: 1,
        placeholder: 'SLT-XXXX-XXXX-XXXX-XXXX',
        required: true,
        min_length: 10,
        max_length: 30,
      }],
    }],
  });
}

/* the order record is read, changed and written whole, so two accounts that
   submit one unbound key together would both pass the "not bound yet" check
   and both get the role. a separate claim blob, written only if new (or only
   over the released claim that was read: a compare-and-set), picks exactly
   one of them; the loser reads the winner. answers the discord id that owns
   the key, or null on store trouble or a client with no write result. */
export const bindId = key => `dbind:${key}`;
export async function claimBind(key, userId) {
  const s = store();
  const strong = { type: 'json', consistency: 'strong' };
  try {
    const cur = await s.getWithMetadata(bindId(key), strong);
    const was = cur && cur.data;
    if (was && was.id && !was.released) return String(was.id);
    if (was && !cur.etag) return null;
    const w = await s.set(bindId(key), JSON.stringify({ id: userId, at: Date.now() }), was ? { onlyIfMatch: cur.etag } : { onlyIfNew: true });
    if (!w || typeof w.modified !== 'boolean') return null;
    if (w.modified) return String(userId);
    const back = await s.get(bindId(key), strong);
    return back && back.id && !back.released ? String(back.id) : null;
  } catch (e) {
    return null;
  }
}

/* a claim whose bind never reached the key record (lock busy, save failed,
   key revoked meanwhile) would block every other account with nothing in
   the admin console to show it, so the try that made it gives it back. */
export async function releaseBind(key, userId) {
  const s = store();
  try {
    // only over the claim that was read, so a newer claim is never dropped
    const cur = await s.getWithMetadata(bindId(key), { type: 'json', consistency: 'strong' });
    if (!cur || !cur.data || cur.data.released || String(cur.data.id) !== String(userId) || !cur.etag) return;
    await s.set(bindId(key), JSON.stringify({ released: true, at: Date.now() }), { onlyIfMatch: cur.etag });
  } catch (e) { /* the admin discord-unbind clears it by hand */ }
}

async function handleVerifySubmit(interaction) {
  const user = interaction.member?.user || interaction.user;
  if (!user) return ephemeral('Could not identify you.');

  const roleId = VERIFIED_ROLE();
  if (!roleId) return ephemeral('Verification is not configured. Contact staff.');

  const key = normKey(modalValue(interaction, 'key_input'));

  if (!isKey(key)) return ephemeral('Invalid key format. Keys look like SLT-XXXX-XXXX-XXXX-XXXX.');
  if (await limited(`dverify:${user.id}`, 5, 600_000)) return ephemeral('Too many tries. Wait 10 minutes and try again.');

  const order = await getOrderByKey(key);
  if (!order) return ephemeral('Key not found. Check the key and try again.');
  if (order.revoked) return ephemeral('This key has been revoked.');
  const exp = expiresAt(order);
  if (exp != null && Date.now() > exp) return ephemeral('This key has expired. Renew to keep the role.');

  if (order.discordId && order.discordId !== user.id) {
    return ephemeral('This key is already bound to another Discord account.');
  }

  // bind on first use, before the role, so two accounts cannot race for one key
  let claimed = false;
  if (!order.discordId) {
    const owner = await claimBind(key, user.id);
    if (owner !== user.id) {
      return ephemeral(owner ? 'This key is already bound to another Discord account.' : 'Could not verify right now. Try again in a minute.');
    }
    claimed = true;
  }

  // the bind and the role flag change the key record: hold the buyer's
  // address like a payment does and write a fresh copy, so a renewal or a
  // revoke landing now is not written over.
  if (!order.discordId || order.discordRoleRemoved) {
    let res;
    try {
      res = await withEmailLock(order.email, async () => {
        const live = await readKeyRecord(key);
        if (!live) return 'Key not found. Check the key and try again.';
        if (live.revoked) return 'This key has been revoked.';
        const end = expiresAt(live);
        if (end != null && Date.now() > end) return 'This key has expired. Renew to keep the role.';
        if (live.discordId && live.discordId !== user.id) return 'This key is already bound to another Discord account.';
        let changed = false;
        if (!live.discordId) {
          live.discordId = user.id;
          touch(live, 'discord_bind', `bound to discord id ${user.id}`);
          changed = true;
        }
        // the role goes back on below, so the daily sweep must be free to take it away again
        if (live.discordRoleRemoved) { delete live.discordRoleRemoved; changed = true; }
        if (changed) await saveOrder(live);
        return null;
      });
    } catch (e) {
      console.error('discord: could not save the bind', e && e.message);
      res = { busy: true };
    }
    if ((res.busy || res.value) && claimed) await releaseBind(key, user.id);
    if (res.busy) return ephemeral('Could not verify right now. Try again in a minute.');
    if (res.value) return ephemeral(res.value);
  }

  const ok = await assignRole(user.id, roleId);
  if (!ok) {
    await notify('DISCORD ROLE FAILED', ['could not give Verified Buyer. check the bot role sits above Verified Buyer and DISCORD_VERIFIED_ROLE_ID is right.'], 'error').catch(() => {});
    return ephemeral('Your key is valid, but the role could not be added right now. Staff have been told.');
  }

  return ephemeral('Key verified. You now have the Verified Buyer role.');
}

export async function handle(event, context) {
  if (event.httpMethod !== 'POST') {
    return json(405, { error: 'method not allowed' });
  }

  const headers = event.headers || {};
  const signature = headers['x-signature-ed25519'] || '';
  const timestamp = headers['x-signature-timestamp'] || '';
  const rawBody = event.body || '';

  if (!verifyInteraction(rawBody, signature, timestamp, PUBLIC_KEY())) {
    return json(401, { error: 'invalid signature' });
  }
  if (!(Math.abs(Date.now() / 1000 - Number(timestamp)) <= MAX_AGE_SEC)) {
    return json(401, { error: 'stale request' });
  }

  let body;
  try { body = JSON.parse(rawBody); } catch { return json(400, { error: 'bad json' }); }
  if (!body || typeof body !== 'object') return json(400, { error: 'bad json' });

  if (body.type === PING) return respond(PONG);

  /* buttons and forms only work inside the slate server, never in a dm (no
     member) or another guild. with no server configured nothing works. */
  const guild = guildId();
  if (!guild) return ephemeral('The Slate server is not configured. Contact staff.');
  if (body.guild_id !== guild || !body.member) return ephemeral('This only works in the Slate server.');

  const customId = String(body.data?.custom_id || '');
  const appId = body.application_id || process.env.DISCORD_APP_ID || '';
  const defer = makeDefer(context, appId, body.token);

  if (body.type === COMPONENT) {
    if (Object.hasOwn(TICKET_CATEGORIES, customId)) return handleTicketButton(customId, body, defer, appId);
    if (customId === 'ticket:close') return handleTicketClose(body, defer, appId);
    if (customId === 'verify:start') return handleVerifyStart();
    if (customId === 'purchase:tier') return handleTierSelect(body);
    return ephemeral('Unknown action.');
  }

  if (body.type === MODAL_SUBMIT) {
    if (customId === 'verify:submit') return defer(() => handleVerifySubmit(body), true);
    if (customId.startsWith('purchase:email:')) {
      const tier = customId.slice('purchase:email:'.length);
      const read = readPurchaseEmail(body, tier);
      if (read.error) return ephemeral(read.error);
      return defer(() => handlePurchaseEmail(body, tier, read), true);
    }
    return ephemeral('Unknown form.');
  }

  if (body.type === COMMAND) return ephemeral('Unknown command.');

  return json(400, { error: 'unhandled' });
}

export default serve(handle);
