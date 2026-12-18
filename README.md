# Slate storefront

The site for useslate.net: static HTML pages served by Netlify, with Netlify Functions for checkout, payment webhooks, license keys, email and Discord.

## Run

1. Copy `.env.example` to `.env.local` and fill in the values. Never commit `.env.local`.
2. Start it locally with `npx netlify dev`.
3. Run the tests with `npm test`. GitHub runs them on every push (`.github/workflows/check.yml`).
4. Before a deploy that takes payments, run `node scripts/preflight.mjs --live`.
5. Deploy with `npx netlify deploy --prod --dir=.`

## Settings added in the audit fixes

- `PAYPAL_WEBHOOK_ID`: PayPal only counts as live when this is set, because without it no payment can be verified.
- `ADMIN_TOTP_SECRET` (optional): base32 secret from an authenticator app. When set, the admin console asks for a 6 digit code.
- `HEALTH_SECRET`: shared by the site and the status bot, so only the bot can record its heartbeat.
- `FLINT_ON_SALE=1`: puts Flint and the bundles back on sale. Leave unset while Flint is in development.
- `DISCORD_WEBHOOK_ERRORS`: where outage and failure alerts go.
- `LOG_MEMBERS=1` (status bot): logs joins and leaves. Needs the Server Members intent turned on for the bot.

## Layout

- Root `*.html` files are the public pages.
- `netlify/functions/` has the serverless functions, and `netlify/lib/` the shared code (`core.mjs`, `payments.mjs`, `discord.mjs`).
- `admin/` and `reseller/` are the seller and reseller consoles.
- `bot/` is the Discord status bot, deployed to Render.
- `scripts/` has the Discord setup scripts and the preflight check.

See `CLAUDE.md` for the payment flow and project rules.
