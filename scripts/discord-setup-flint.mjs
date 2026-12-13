// sets up flint product channels in discord.
// creates a FLINT category with announcement, chat and support channels.
//
// usage:
//   DISCORD_BOT_TOKEN=... DISCORD_GUILD_ID=... node scripts/discord-setup-flint.mjs
//
// optional env:
//   DISCORD_STAFF_ROLE_ID    staff can see the support channel
//   DISCORD_FLINT_ROLE_ID    flint buyer role (gets access to gated channels)

const TOKEN = process.env.DISCORD_BOT_TOKEN;
const GUILD = process.env.DISCORD_GUILD_ID;
const STAFF = process.env.DISCORD_STAFF_ROLE_ID;
const FLINT_ROLE = process.env.DISCORD_FLINT_ROLE_ID;

if (!TOKEN || !GUILD) { console.error('need DISCORD_BOT_TOKEN + DISCORD_GUILD_ID'); process.exit(1); }

const api = async (method, path, body, _retries = 0) => {
  const opts = { method, headers: { authorization: `Bot ${TOKEN}`, 'content-type': 'application/json' } };
  if (body) opts.body = JSON.stringify(body);
  const r = await fetch(`https://discord.com/api/v10${path}`, opts);
  if (r.status === 429 && _retries < 3) {
    const d = await r.json().catch(() => ({}));
    await new Promise(res => setTimeout(res, ((d.retry_after || 2) * 1000) + 500));
    return api(method, path, body, _retries + 1);
  }
  if (r.status === 204) return null;
  const text = await r.text();
  if (!r.ok) { console.error(`${method} ${path} ${r.status}: ${text.slice(0, 300)}`); return null; }
  return text ? JSON.parse(text) : null;
};

(async () => {
  console.log('creating FLINT category...');
  const category = await api('POST', `/guilds/${GUILD}/channels`, {
    name: 'FLINT',
    type: 4,
  });
  if (!category) { console.error('failed to create category'); process.exit(1); }
  console.log(`  category: ${category.id}`);

  const catId = category.id;

  const channels = [
    { name: 'flint-announcements', type: 5, topic: 'Flint updates, release status and patch notes.' },
    { name: 'flint-chat', type: 0, topic: 'General discussion about Flint.' },
    { name: 'flint-support', type: 0, topic: 'Help with Flint. Open a ticket for private issues.' },
  ];

  for (const ch of channels) {
    console.log(`creating #${ch.name}...`);
    const payload = {
      name: ch.name,
      type: ch.type,
      topic: ch.topic,
      parent_id: catId,
    };

    if (ch.name === 'flint-announcements') {
      payload.permission_overwrites = [
        { id: GUILD, type: 0, deny: '2048' },
      ];
      if (STAFF) {
        payload.permission_overwrites.push(
          { id: STAFF, type: 0, allow: '2048' }
        );
      }
    }

    const created = await api('POST', `/guilds/${GUILD}/channels`, payload);
    if (created) {
      console.log(`  #${ch.name}: ${created.id}`);
    }
  }

  console.log('\n--- flint channels created ---');
  console.log('category id:', catId);

  if (FLINT_ROLE) {
    console.log('\nflint buyer role configured: ' + FLINT_ROLE);
  } else {
    console.log('\ntip: create a "flint" role in discord and set DISCORD_FLINT_ROLE_ID to gate channels later.');
  }

  console.log('done.');
})();
