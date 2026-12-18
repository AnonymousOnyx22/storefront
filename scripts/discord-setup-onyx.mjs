// sets up onyx product channels in discord.
// creates an ONYX category with announcement, chat and support channels.
//
// usage:
//   DISCORD_BOT_TOKEN=... DISCORD_GUILD_ID=... node scripts/discord-setup-onyx.mjs
//
// optional env:
//   DISCORD_STAFF_ROLE_ID    staff can see the support channel
//   DISCORD_ONYX_ROLE_ID     onyx buyer role (gets access to gated channels)

import { makeApi, ensureCategory } from './discord-setup-api.mjs';

const TOKEN = process.env.DISCORD_BOT_TOKEN;
const GUILD = process.env.DISCORD_GUILD_ID;
const STAFF = process.env.DISCORD_STAFF_ROLE_ID;
const ONYX_ROLE = process.env.DISCORD_ONYX_ROLE_ID;

if (!TOKEN || !GUILD) { console.error('need DISCORD_BOT_TOKEN + DISCORD_GUILD_ID'); process.exit(1); }

const api = makeApi(TOKEN);

(async () => {
  console.log('creating ONYX category...');
  const cat = await ensureCategory(api, GUILD, 'ONYX');
  if (!cat) { console.error('failed to find or create the category'); process.exit(1); }
  const category = cat.category;
  console.log(`  category: ${category.id}${cat.reused ? ' (already there, reused)' : ''}`);

  const catId = category.id;

  const channels = [
    { name: 'onyx-announcements', type: 5, topic: 'Onyx updates, patch notes and detection status.' },
    { name: 'onyx-chat', type: 0, topic: 'General discussion about Onyx.' },
    { name: 'onyx-support', type: 0, topic: 'Help with Onyx. Open a ticket for private issues.' },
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

    if (ch.name === 'onyx-announcements') {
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

  console.log('\n--- onyx channels created ---');
  console.log('category id:', catId);

  if (ONYX_ROLE) {
    console.log('\nonyx buyer role configured: ' + ONYX_ROLE);
  } else {
    console.log('\ntip: create an "onyx" role in discord and set DISCORD_ONYX_ROLE_ID to gate channels later.');
  }

  console.log('done.');
})();
