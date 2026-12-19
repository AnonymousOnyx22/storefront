# Slate storefront

The site for useslate.net: static HTML pages served by Netlify, with Netlify Functions for checkout, payment webhooks, license keys, email and Discord.

## Run

1. Copy `.env.example` to `.env.local` and fill in the values. Never commit `.env.local`.
2. Start it locally with `npx netlify dev`.
3. Run the tests with `npm test`. GitHub runs them on every push (`.github/workflows/check.yml`).
4. Before a deploy that takes payments, run `node scripts/preflight.mjs --live`. To check the live site's own env: `npx netlify dev:exec --context production node scripts/preflight.mjs --env-only --live` (with `NETLIFY_SITE_ID` and `NETLIFY_AUTH_TOKEN` set).
5. Deploy from git (push to master and let Netlify build). The build runs the tests with a clean env, and a failing test stops the deploy. A manual deploy, for emergencies only, is `npm ci && npm test && npx netlify deploy --prod` from a clean checkout of master; it publishes `public/` and the local function sources.
6. The status bot (`bot/`) runs on Render as one web service described in `render.yaml`. Never run a second copy with the same bot token.

## Settings added in the audit fixes

- `PAYPAL_WEBHOOK_ID`: PayPal only counts as live when this is set, because without it no payment can be verified.
- `ADMIN_TOTP_SECRET` (optional): base32 secret from an authenticator app. When set, the admin console asks for a 6 digit code.
- `HEALTH_SECRET`: shared by the site and the status bot, so only the bot can record its heartbeat.
- `FLINT_ON_SALE=1`: puts Flint and the bundles back on sale. Leave unset while Flint is in development.
- `DISCORD_WEBHOOK_ERRORS`: where outage and failure alerts go.
- `LOG_MEMBERS` (status bot): member logging is on when `DISCORD_LOG_CHANNEL` is set. Turn on the Server Members intent for the bot, or set `LOG_MEMBERS=0`.
- `DISCORD_WEBHOOK_SALES`: sale alerts. Sale and error alerts no longer fall back to the public `DISCORD_WEBHOOK_URL`, which is only for release notes.
- `IP_HASH_SALT`: random string used to hash IPs, emails and keys in rate-limit counters and terms records. Set it once and never change it. Without it the hashes use a public constant.
- `BACKUP_S3_ENDPOINT`, `BACKUP_S3_BUCKET`, `BACKUP_S3_KEY_ID`, `BACKUP_S3_SECRET`, `BACKUP_S3_REGION` (optional): off-site copy of every backup to an S3-compatible bucket (`auto` region for Cloudflare R2). Leave unset to skip.
- `BACKUP_ENC_KEY` (optional, recommended with the off-site bucket): 32 bytes as 64 hex characters or base64 (`openssl rand -hex 32`). Off-site copies are encrypted with it (AES-256-GCM). Keep a copy outside Netlify: an encrypted backup cannot be restored without it.
- `BACKUP_KEEP` (default 30): in-store backups to keep.
- `UPDATE_URL_HOSTS` (default `useslate.net`): hosts allowed in the auto-update manifest.
- `scripts/restore.mjs` and `scripts/upload-artifact.mjs` need `NETLIFY_SITE_ID` and `NETLIFY_AUTH_TOKEN`.

## Layout

- `public/` is everything Netlify serves: the `*.html` pages, `assets/`, and the `admin/` and `reseller/` consoles. Nothing outside it is published.
- `netlify/functions/` has the serverless functions, and `netlify/lib/` the shared code (`core.mjs`, `payments.mjs`, `discord.mjs`).
- `bot/` is the Discord status bot, deployed to Render (`render.yaml`).
- `scripts/` has the Discord setup scripts, the preflight check, the artifact upload and the backup restore.

See `CLAUDE.md` for the payment flow and project rules.
