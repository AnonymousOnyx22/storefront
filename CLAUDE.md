# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

Storefront for Slate products (useslate.net). Static HTML pages served by Netlify, with serverless functions for payments, licensing, and Discord integration. Sells Onyx (HWID spoofer) and Flint (Rust recoil scripts, in development). Basalt and Obsidian tiers are retired in core.mjs but kept for historical record resolution.

## Run

- Local dev: `npx netlify dev`
- Tests: `npm test` (node's test runner, local blob server, no network). CI runs them on every push.
- Preflight (validate API keys): `node scripts/preflight.mjs --live`
- Deploy: from git. A manual `npx netlify deploy --prod` publishes `public/` only.

## Folder map

- `public/` -- the published site: HTML pages, `assets/` (CSS, JS, SVG), `admin/` seller console and `reseller/` console (noindex, unlinked)
- `netlify/functions/` -- Netlify serverless functions (ESM)
- `netlify/lib/` -- shared backend: core.mjs (key issuance, tiers, blobs, email, rate limiting), discord.mjs (REST helpers), payments.mjs (provider adapters)
- `bot/` -- Discord admin bot for Render deployment
- `scripts/` -- Discord setup scripts, preflight checker
- `dl/` -- installer payload (gitignored, never committed)

## Architecture

All backend logic is in Netlify Functions (ESM). Shared core in `netlify/lib/core.mjs` handles: key issuance, tier definitions, Netlify Blobs persistence, email via Resend, Discord webhook notifications, rate limiting, TOTP admin auth.

Payment flow: `checkout.mjs` creates an invoice with the first configured provider (paypal > payop > nowpayments > cryptomus > hosted) -> provider callback hits `payment-webhook.mjs` (or `stripe-webhook.mjs`) -> signature verified -> key issued -> email sent -> Discord sale notification.

Admin console: `public/admin/index.html` (noindex, unlinked) unlocks `admin.mjs` once with `x-admin-token` (plus a one-time 6 digit code when `ADMIN_TOTP_SECRET` is set) and then sends only the returned 12 hour `x-admin-session`, which settings can list and revoke. Nothing operational (runbooks, internal notes) goes in `public/`.

Scheduled functions: `scheduled-uptime` (every 15 min, feeds the status page), `scheduled-discord` (daily role and ticket cleanup), `scheduled-cleanup` (daily pruning), `scheduled-mailq` (every 30 min, retries failed key emails up to 6 times, then alerts), `scheduled-weekly` (Monday 8 AM Toronto summary to Discord), `scheduled-backup`, `scheduled-reminders`.

Netlify publishes `public/` only, so `bot/`, `scripts/`, `netlify/`, docs and config are never served. The 404 rules in `netlify.toml` for those paths stay as a second guard.

Discord interactions (`discord-interactions.mjs`): ticket panel buttons, key verification modal, guided purchase flow. Private ticket channels in OPEN/CLOSED TICKETS categories. REST helpers in `netlify/lib/discord.mjs`.

Status bot (`bot/`): Node.js app using `ws` for Discord gateway. Health-checks useslate.net every 5 min, logs moderation events, posts audit entries. Deployed to Render.

## Rules

- **Secrets** live only in `.env.local` or the Netlify dashboard. Run `node scripts/preflight.mjs` before any deploy that should take payments.
- **Never commit:** `node_modules/`, `.env.local`, `dl/` contents.
- **No AI slop in prose or UI copy.** No emojis, no em dashes. Keep text minimal and direct.

Assets are cached for a day. After changing anything in `assets/`, bump the `?v=` date on its links in every page (one sed across `public/*.html`), or buyers keep the old file.
