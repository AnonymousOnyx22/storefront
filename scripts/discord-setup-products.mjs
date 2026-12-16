// posts product info embeds into a discord channel.
// run once to populate a #products or #info channel with Onyx and Flint details.
//
// usage:
//   DISCORD_BOT_TOKEN=... DISCORD_GUILD_ID=... DISCORD_PRODUCTS_CHANNEL=<id> node scripts/discord-setup-products.mjs
//
// optional:
//   --update   deletes the bot's last messages in the channel first, then reposts

const TOKEN = process.env.DISCORD_BOT_TOKEN;
const GUILD = process.env.DISCORD_GUILD_ID;
const CHANNEL = process.env.DISCORD_PRODUCTS_CHANNEL;

if (!TOKEN || !GUILD || !CHANNEL) {
  console.error('need DISCORD_BOT_TOKEN + DISCORD_GUILD_ID + DISCORD_PRODUCTS_CHANNEL');
  process.exit(1);
}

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
        '**Version:** 1.2.0',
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
        '1 day        $6.99',
        '7 days      $14.99',
        '30 days     $29.99',
        'permanent   $69.99',
        '```',
        '',
        'All tiers include unlimited spoofs and instant key delivery by email.',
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
