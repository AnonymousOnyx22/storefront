# Slate storefront

The site for useslate.net: static HTML pages served by Netlify, with Netlify Functions for checkout, payment webhooks, license keys, email and Discord.

## Run

1. Copy `.env.example` to `.env.local` and fill in the values. Never commit `.env.local`.
2. Start it locally with `npx netlify dev`.
3. Before a deploy that takes payments, run `node scripts/preflight.mjs --live`.
4. Deploy with `npx netlify deploy --prod --dir=.`

## Layout

- Root `*.html` files are the public pages.
- `netlify/functions/` has the serverless functions, and `netlify/lib/` the shared code (`core.mjs`, `payments.mjs`, `discord.mjs`).
- `admin/` and `reseller/` are the seller and reseller consoles.
- `bot/` is the Discord status bot, deployed to Render.
- `scripts/` has the Discord setup scripts and the preflight check.

See `CLAUDE.md` for the payment flow and project rules.
