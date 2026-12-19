// posts product info embeds into a discord channel.
// run once to populate a #products or #info channel with Onyx and Flint details.
//
// usage:
//   DISCORD_BOT_TOKEN=... DISCORD_GUILD_ID=... DISCORD_PRODUCTS_CHANNEL=<id> node scripts/discord-setup-products.mjs
//
// optional:
//   --update   deletes the bot's last messages in the channel first, then reposts

import { makeApi } from './discord-setup-api.mjs';
import { DEFAULT_VERSIONS } from '../netlify/lib/versions.mjs';
import { TIERS, onSale } from '../netlify/lib/core.mjs';

const TOKEN = process.env.DISCORD_BOT_TOKEN;
const GUILD = process.env.DISCORD_GUILD_ID;
const CHANNEL = process.env.DISCORD_PRODUCTS_CHANNEL;

if (!TOKEN || !GUILD || !CHANNEL) {
  console.error('need DISCORD_BOT_TOKEN + DISCORD_GUILD_ID + DISCORD_PRODUCTS_CHANNEL');
  process.exit(1);
}

const api = makeApi(TOKEN);

const args = process.argv.slice(2);
const update = args.includes('--update');

(async () => {
  // if --update, clear previous bot messages from the channel
  if (update) {
    console.log('clearing previous bot messages...');
    const me = await api('GET', '/users/@me');
    if (me) {
      const msgs = await api('GET', `/channels/${CHANNEL}/messages?limit=20`);
      if (msgs) {
        const mine = msgs.filter(m => m.author.id === me.id);
        for (const m of mine) {
          await api('DELETE', `/channels/${CHANNEL}/messages/${m.id}`);
        }
        if (mine.length) console.log(`  deleted ${mine.length} old message(s).`);
      }
    }
  }

  // header
  console.log('posting product embeds...');

  // onyx embed
  const onyx = await api('POST', `/channels/${CHANNEL}/messages`, {
    embeds: [{
      title: 'ONYX',
      description: [
        'Hardware identity spoofer for Windows 10 and 11.',
        '',
        'Changes the identifiers your PC broadcasts to games and anti-cheats. One click, stays across reboots.',
        '',
        '**Status:** live',
        `**Version:** ${DEFAULT_VERSIONS.onyx.version}`,
        '',
        '**Supported anti-cheats:**',
        'EAC, BattlEye, Vanguard, Ricochet, ACE, VAC, Warden, Xigncode, Byfron',
      ].join('\n'),
      color: 0xffffff,
      footer: { text: 'useslate.net' },
    }],
  });
  if (onyx) console.log(`  onyx info: ${onyx.id}`);

  // onyx pricing embed
  const pricing = await api('POST', `/channels/${CHANNEL}/messages`, {
    embeds: [{
      title: 'ONYX PRICING',
      description: [
        '```',
        // from the store's own tier table, so a price change cannot go stale here
        ...Object.values(TIERS).filter(t => onSale(t) && (t.product || 'onyx') === 'onyx')
          .map(t => `${t.label.padEnd(10)} $${t.price.toFixed(2).padStart(6)}`),
        '```',
        '',
        'All tiers include unlimited spoofs and keys by email as soon as the payment confirms.',
        '',
        '**[Buy a key](https://useslate.net/checkout)**',
      ].join('\n'),
      color: 0xffffff,
    }],
  });
  if (pricing) console.log(`  onyx pricing: ${pricing.id}`);

  // flint embed
  const flint = await api('POST', `/channels/${CHANNEL}/messages`, {
    embeds: [{
      title: 'FLINT',
      description: [
        'Kernel-level recoil scripts for Rust.',
        '',
        'Per-weapon profiles, attachment modifiers, humanization controls. Uses a kernel mouse driver so input looks native.',
        '',
        '**Status:** in development',
        '',
        'No fixed release date. It ships when testing is done. Watch the announcements channel for updates.',
      ].join('\n'),
      color: 0x8c8c8c,
      footer: { text: 'useslate.net' },
    }],
  });
  if (flint) console.log(`  flint info: ${flint.id}`);

  // links embed
  const links = await api('POST', `/channels/${CHANNEL}/messages`, {
    embeds: [{
      title: 'LINKS',
      description: [
        '**[Store](https://useslate.net)** -- buy a key, check pricing',
        '**[Status](https://useslate.net/status)** -- live detection status',
        '**[Install guide](https://useslate.net/guide)** -- set up Onyx',
        '**[Help](https://useslate.net/help)** -- FAQ and support',
        '**[My key](https://useslate.net/login)** -- manage your license',
      ].join('\n'),
      color: 0xffffff,
    }],
  });
  if (links) console.log(`  links: ${links.id}`);

  console.log('\nproduct info posted. run with --update to replace these later.');
  console.log('done.');
})();
