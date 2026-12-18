// sets up flint product channels in discord.
// creates a FLINT category with announcement, chat and support channels.
//
// usage:
//   DISCORD_BOT_TOKEN=... DISCORD_GUILD_ID=... node scripts/discord-setup-flint.mjs
//
// optional env:
//   DISCORD_STAFF_ROLE_ID    staff can see the support channel
//   DISCORD_FLINT_ROLE_ID    flint buyer role (gets access to gated channels)

import { makeApi, ensureCategory } from './discord-setup-api.mjs';

const TOKEN = process.env.DISCORD_BOT_TOKEN;
const GUILD = process.env.DISCORD_GUILD_ID;
const STAFF = process.env.DISCORD_STAFF_ROLE_ID;
const FLINT_ROLE = process.env.DISCORD_FLINT_ROLE_ID;

if (!TOKEN || !GUILD) { console.error('need DISCORD_BOT_TOKEN + DISCORD_GUILD_ID'); process.exit(1); }

const api = makeApi(TOKEN);

(async () => {
  console.log('creating FLINT category...');
  const cat = await ensureCategory(api, GUILD, 'FLINT');
  if (!cat) { console.error('failed to find or create the category'); process.exit(1); }
  const category = cat.category;
  console.log(`  category: ${category.id}${cat.reused ? ' (already there, reused)' : ''}`);

  const catId = category.id;

  const channels = [
    { name: 'flint-announcements', type: 5, topic: 'Flint updates, release status and patch notes.' },
    { name: 'flint-chat', type: 0, topic: 'General discussion about Flint.' },
    { name: 'flint-support', type: 0, topic: 'Help with Flint. Open a ticket for private issues.' },
  ];

  for (const ch of channels) {
    if (cat.has(ch.name)) { console.log(`#${ch.name} already exists, skipped`); continue; }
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
