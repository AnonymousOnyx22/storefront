// POST /.netlify/functions/discord-interactions
// discord interactions endpoint: ticket panel buttons and key verification.
// register this URL in the discord developer portal under "interactions endpoint url".
import {
  api, guildId, assignRole, getMember, createChannel,
  editChannelPerms, moveChannel, sendMessage, verifyInteraction,
  VIEW_CHANNEL, SEND_MESSAGES, READ_HISTORY,
} from '../lib/discord.mjs';
import {
  TIERS, sellableTier, onSale, getOrderByKey, isKey, normKey, json, serve, expiresAt,
  normEmail, isEmail, siteUrl, saveOrder, touch, store, limited, notify,
} from '../lib/core.mjs';

const PUBLIC_KEY = () => process.env.DISCORD_APP_PUBLIC_KEY || '';
const OPEN_CAT = () => process.env.DISCORD_OPEN_TICKETS_CATEGORY || '';
const CLOSED_CAT = () => process.env.DISCORD_CLOSED_TICKETS_CATEGORY || '';
const STAFF_ROLE = () => process.env.DISCORD_STAFF_ROLE_ID || '';
const VERIFIED_ROLE = () => process.env.DISCORD_VERIFIED_ROLE_ID || '';

// interaction types
const PING = 1;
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

async function followup(token, data) {
  const appId = process.env.DISCORD_APP_ID || '';
  return api('POST', `/webhooks/${appId}/${token}`, data);
}

/* slow work (making or closing a ticket channel) can pass discord's 3 second
   limit on a cold start, which shows "This interaction failed" and makes
   buyers click again. when the platform lets work continue after the reply,
   answer "thinking" at once and send the real answer as a follow-up. */
function makeDefer(context, token) {
  return (work, hidden) => {
    if (!context || typeof context.waitUntil !== 'function' || !token || !process.env.DISCORD_APP_ID) return work();
    context.waitUntil((async () => {
      let res;
      try { res = await work(); } catch (e) {
        console.error('discord: deferred work failed', e && e.message);
        res = respond(CHANNEL_MSG, { content: 'Something went wrong. Try again, or message staff directly.' });
      }
      let data = {};
      try { data = JSON.parse(res.body).data || {}; } catch {}
      if (hidden) data.flags = 64;
      await followup(token, data);
    })());
    return respond(DEFERRED_MSG, hidden ? { flags: 64 } : {});
  };
}

/* per-user ticket state lives in blobs: an in-memory map reset on every cold
   start and was not shared between instances, so the cooldown did nothing. */
const userTicketId = id => `dticket:user:${id}`;
async function ticketGate(user) {
  if (await limited(`dticket:${user.id}`, 1, 60_000)) return 'Wait a minute before opening another ticket.';
  try {
    const open = await store().get(userTicketId(user.id), { type: 'json' });
    if (open && open.channelId) return `You already have an open ticket: <#${open.channelId}>`;
  } catch (e) { /* store trouble: let them open one */ }
  return null;
}
async function rememberTicket(user, channelId) {
  try { await store().setJSON(userTicketId(user.id), { channelId, at: Date.now() }); } catch (e) {}
}
async function ticketFailed(label) {
  await notify('DISCORD TICKET FAILED', [`could not create a ${label} ticket channel. the open tickets category may be full (discord allows 50 channels per category) or the bot lost Manage Channels.`], 'error').catch(() => {});
  return ephemeral('Could not open a ticket right now. Try again in a few minutes, or message staff directly.');
}

async function createTicketChannel(prefix, label, user) {
  const openCat = OPEN_CAT();
  if (!openCat) return null;

  const guild = guildId();
  const staffRole = STAFF_ROLE();
  const tag = user.username.replace(/[^a-z0-9]/gi, '').slice(0, 12) || 'user';
  const suffix = Date.now().toString(36).slice(-4);

  const overwrites = [
    { id: guild, type: 0, deny: String(VIEW_CHANNEL), allow: '0' },
    { id: user.id, type: 1, allow: String(VIEW_CHANNEL | SEND_MESSAGES | READ_HISTORY), deny: '0' },
  ];
  if (staffRole) {
    overwrites.push({ id: staffRole, type: 0, allow: String(VIEW_CHANNEL | SEND_MESSAGES | READ_HISTORY), deny: '0' });
  }

  return createChannel(`${prefix}-${tag}-${suffix}`, {
    type: 0,
    parent_id: openCat,
    topic: `${label} ticket opened by ${user.username}`,
    permission_overwrites: overwrites,
  });
}

async function handlePurchaseButton(interaction) {
  const user = interaction.member?.user || interaction.user;
  if (!user) return ephemeral('Could not identify you.');

  const gate = await ticketGate(user);
  if (gate) return ephemeral(gate);
  if (!OPEN_CAT()) return ephemeral('Ticket system is not configured. Contact staff directly.');

  const ch = await createTicketChannel('purchase', 'Purchase', user);
  if (!ch) return ticketFailed('purchase');
  await rememberTicket(user, ch.id);

  const tierOptions = Object.entries(TIERS)
    .filter(([, t]) => onSale(t))
    .map(([k, t]) => {
      const prod = (t.product || 'onyx')[0].toUpperCase() + (t.product || 'onyx').slice(1);
      const desc = t.product === 'flint' ? `$${t.price} USD, recoil scripts` : `$${t.price} USD, unlimited spoofs`;
      return { label: `${prod} ${t.label} - $${t.price}`, value: k, description: desc };
    });

  await sendMessage(ch.id, {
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
          options: tierOptions,
        }],
      },
      {
        type: 1,
        components: [{
          type: 2,
          style: 4,
          label: 'Close Ticket',
          custom_id: 'ticket:close',
        }],
      },
    ],
  });

  return ephemeral(`Ticket created: <#${ch.id}>`);
}

async function handleTierSelect(interaction) {
  const tier = interaction.data?.values?.[0];
  const t = sellableTier(tier);
  if (!t) return ephemeral('Invalid tier.');

  return respond(MODAL, {
    title: `Purchase: ${t.label} - $${t.price}`,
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

async function handlePurchaseEmail(interaction, tier) {
  const user = interaction.member?.user || interaction.user;
  if (!user) return ephemeral('Could not identify you.');

  const components = interaction.data?.components || [];
  const row = components[0]?.components || [];
  const rawEmail = row.find(c => c.custom_id === 'email_input')?.value || '';
  const email = normEmail(rawEmail);

  if (!isEmail(email)) return ephemeral('Invalid email address. Try again.');

  const t = sellableTier(tier);
  if (!t) return ephemeral('Invalid tier.');

  const site = siteUrl();
  // the email rides along so the buyer does not have to type it twice
  const checkoutUrl = `${site}/checkout.html?tier=${encodeURIComponent(tier)}&email=${encodeURIComponent(email)}`;

  const channelId = interaction.channel_id || interaction.channel?.id;
  if (channelId) {
    await sendMessage(channelId, {
      embeds: [{
        title: `Purchase: ${t.label} - $${t.price}`,
        description: [
          `**Tier:** ${t.label}`,
          `**Price:** $${t.price} USD`,
          `**Email:** \`${email}\``,
          '',
          `Click the link below to complete your purchase. Your key will be emailed to \`${email}\` automatically after payment.`,
          '',
          `**[Pay Now](${checkoutUrl})**`,
        ].join('\n'),
        color: 0xffffff,
        timestamp: new Date().toISOString(),
      }],
      components: [{
        type: 1,
        components: [{
          type: 2,
          style: 4,
          label: 'Close Ticket',
          custom_id: 'ticket:close',
        }],
      }],
    });
  }

  return ephemeral(`Checkout link posted in the ticket. Pay there and your key emails automatically.`);
}

async function handleTicketButton(customId, interaction, defer = work => work()) {
  if (customId === 'ticket:purchase') return handlePurchaseButton(interaction);

  const cat = Object.hasOwn(TICKET_CATEGORIES, customId) ? TICKET_CATEGORIES[customId] : null;
  if (!cat) return ephemeral('Unknown ticket type.');

  const user = interaction.member?.user || interaction.user;
  if (!user) return ephemeral('Could not identify you.');

  const gate = await ticketGate(user);
  if (gate) return ephemeral(gate);
  if (!OPEN_CAT()) return ephemeral('Ticket system is not configured. Contact staff directly.');

  return defer(async () => {
  const ch = await createTicketChannel(cat.prefix, cat.label, user);
  if (!ch) return ticketFailed(cat.label);
  await rememberTicket(user, ch.id);

  await sendMessage(ch.id, {
    content: `<@${user.id}>`,
    embeds: [{
      title: cat.label,
      description: `Ticket opened by <@${user.id}>.\nDescribe your issue below and staff will respond.`,
      color: 0xffffff,
      timestamp: new Date().toISOString(),
    }],
    components: [{
      type: 1,
      components: [{
        type: 2,
        style: 4,
        label: 'Close Ticket',
        custom_id: 'ticket:close',
      }],
    }],
  });

  return ephemeral(`Ticket created: <#${ch.id}>`);
  }, true);
}

async function handleTicketClose(interaction, defer = work => work()) {
  const channelId = interaction.channel_id || interaction.channel?.id;
  if (!channelId) return ephemeral('Could not identify channel.');

  const user = interaction.member?.user || interaction.user;
  const staffRole = STAFF_ROLE();
  const isStaff = staffRole && interaction.member?.roles?.includes(staffRole);
  const perms = BigInt(interaction.member?.permissions || '0');
  const isAdmin = (perms & (1n << 3n)) !== 0n;

  if (!isStaff && !isAdmin) return ephemeral('Only staff can close tickets.');

  const closedCat = CLOSED_CAT();
  if (!closedCat) return ephemeral('Closed tickets category is not configured.');

  return defer(async () => {
  /* discord gives an interaction 3 seconds, so the reads run together, then
     the writes run together, and the closing note is the interaction reply. */
  const [ch, msgs] = await Promise.all([
    api('GET', `/channels/${channelId}`),
    api('GET', `/channels/${channelId}/messages?limit=100`),
  ]);
  const overwrites = (ch && ch.permission_overwrites) || [];
  const members = overwrites.filter(ow => ow.type === 1).map(ow => ow.id);
  const locked = overwrites.map(ow => (ow.type === 1
    ? { id: ow.id, type: 1, allow: '0', deny: String(VIEW_CHANNEL) }
    : ow));

  // transcript: kept for 180 days as evidence for disputes and refunds
  const transcript = (Array.isArray(msgs) ? msgs : []).slice().reverse().map(m => ({
    at: m.timestamp, author: m.author?.username || '?', authorId: m.author?.id || null,
    content: String(m.content || '').slice(0, 2000),
    embeds: (m.embeds || []).map(e => [e.title, e.description].filter(Boolean).join(': ')).slice(0, 3),
  }));
  const s = store();
  await Promise.all([
    api('PATCH', `/channels/${channelId}`, { parent_id: closedCat, permission_overwrites: locked }),
    s.setJSON(`transcript:${channelId}`, {
      channelId, name: ch?.name || null, closedBy: user.id, closedAt: Date.now(), members, messages: transcript,
    }).catch(() => {}),
    s.setJSON(`dticket:closed:${channelId}`, { channelId, closedAt: Date.now() }).catch(() => {}),
    ...members.map(id => s.delete(userTicketId(id)).catch(() => {})),
  ]);

  return respond(CHANNEL_MSG, {
    embeds: [{
      title: 'Ticket Closed',
      description: `Closed by <@${user.id}>. A transcript was saved. This channel is deleted after 7 days.`,
      color: 0x8c8c8c,
      timestamp: new Date().toISOString(),
    }],
    allowed_mentions: { parse: [] },
  });
  }, false);
}

async function handleVerifyStart() {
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

async function handleVerifySubmit(interaction) {
  const user = interaction.member?.user || interaction.user;
  if (!user) return ephemeral('Could not identify you.');

  const roleId = VERIFIED_ROLE();
  if (!roleId) return ephemeral('Verification is not configured. Contact staff.');

  const components = interaction.data?.components || [];
  const row = components[0]?.components || [];
  const rawKey = row.find(c => c.custom_id === 'key_input')?.value || '';
  const key = normKey(rawKey);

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

  if (!order.discordId) {
    order.discordId = user.id;
    touch(order, 'discord_bind', `bound to ${user.username} (${user.id})`);
    await saveOrder(order);
  }

  const ok = await assignRole(user.id, roleId);
  if (!ok) {
    await notify('DISCORD ROLE FAILED', ['could not give Verified Buyer. check the bot role sits above Verified Buyer and DISCORD_VERIFIED_ROLE_ID is right.'], 'error').catch(() => {});
    return ephemeral('Your key is valid, but the role could not be added right now. Staff have been told.');
  }

  return ephemeral('Key verified. You now have the Verified Buyer role.');
}

async function handle(event, context) {
  if (event.httpMethod !== 'POST') {
    return json(405, { error: 'method not allowed' });
  }

  const signature = event.headers['x-signature-ed25519'] || '';
  const timestamp = event.headers['x-signature-timestamp'] || '';
  const rawBody = event.body || '';

  if (!verifyInteraction(rawBody, signature, timestamp, PUBLIC_KEY())) {
    return json(401, { error: 'invalid signature' });
  }

  let body;
  try { body = JSON.parse(rawBody); } catch { return json(400, { error: 'bad json' }); }

  if (body.type === PING) return respond(PONG);

  const customId = body.data?.custom_id || '';
  const defer = makeDefer(context, body.token);

  if (body.type === COMPONENT) {
    if (Object.hasOwn(TICKET_CATEGORIES, customId)) return handleTicketButton(customId, body, defer);
    if (customId === 'ticket:close') return handleTicketClose(body, defer);
    if (customId === 'verify:start') return handleVerifyStart();
    if (customId === 'purchase:tier') return handleTierSelect(body);
    return ephemeral('Unknown action.');
  }

  if (body.type === MODAL_SUBMIT) {
    if (customId === 'verify:submit') return handleVerifySubmit(body);
    if (customId.startsWith('purchase:email:')) {
      const tier = customId.replace('purchase:email:', '');
      return handlePurchaseEmail(body, tier);
    }
    return ephemeral('Unknown form.');
  }

  return json(400, { error: 'unhandled' });
}

export default serve(handle);
