# Slate leftovers (Dec 18, 2026)

Everything here is either something only you can do (your accounts, your money, your server settings), or something I held back on purpose with the reason given. All code fixes are on the `claude/audit-fixes` branch of `AnonymousOnyx22/storefront`, 14 commits, 25 automated tests, CI green. Nothing is on `master` or live yet.

## 1. Before you merge (do these first, in this order)

1. **Make `AnonymousOnyx22/storefront` private.** GitHub > repo > Settings > General > Danger Zone > Change visibility. Only the owner can. The repo still shows the store's code and old commits to anyone.
2. **Purge `artifacts/slate-v1.3.0.zip` from old commits.** It is gone from the current code but anyone can still download it from history. After the repo is private, run `git filter-repo --path artifacts/ --invert-paths` on a fresh clone and force-push, or ask me to do it once you say force-pushing `master` is fine. I did not, because a history rewrite on `master` can't be undone and you said nothing about it.
3. **Rotate `ADMIN_TOKEN` and every reseller token.** The old ones may have been seen while the repo and site served code. Set the new admin token in Netlify > Site settings > Environment variables. Reseller tokens: issue new ones from the admin console and send them to each reseller.
4. **Set new Netlify environment variables** (Site settings > Environment variables):
   - `PAYPAL_WEBHOOK_ID`: the id from PayPal Developer > your app > Webhooks. Without it PayPal now counts as off (on purpose: before, buyers paid and got no key).
   - `HEALTH_SECRET`: any long random string. Set the same value on the Render bot service.
   - `ADMIN_TOTP_SECRET` (optional): a base32 secret added to your authenticator app. The admin console then asks for a 6 digit code and keeps you signed in 12 hours.
   - `FLINT_ON_SALE=1` only when Flint is ready. Until then Flint and bundles can't be bought.
   - `DISCORD_WEBHOOK_ERRORS`: a webhook for a private `#errors` channel, so outages and failures don't land in `#sales`.
5. **PayPal webhook events:** in the same PayPal webhook, tick `CHECKOUT.ORDER.APPROVED` (this is the one that delivers keys), `PAYMENT.CAPTURE.REFUNDED`, `PAYMENT.CAPTURE.REVERSED` and `CUSTOMER.DISPUTE.CREATED`. Refunds and chargebacks now revoke keys and post the dispute, but only if PayPal sends them.
6. **Merge `claude/audit-fixes` into `master`.** Netlify deploys `master` live. Tell me "merge it" and I will, or click Merge on GitHub.
7. **Do one real $1 test purchase** on PayPal and one on crypto right after the deploy. Check: key email arrives, sign-in works, download works, sale shows in Discord with a masked key. I can't pay real money, so this one is yours.

## 2. Hosting and accounts (only you can log in)

- **Downloads (N1):** the zip is 8.25 MB. Downloads now stream, so they work up to Netlify's limits, but each download still uses function time and credits. The free fix: put the zip on Cloudflare R2 (free tier) and set `SLATE_DOWNLOAD_URL` to it. Needs your Cloudflare account.
- **Render (N3):** delete the 4 extra services (`slate-api`, `slate-login`, `slate-storefront`, `slate-checkout`) and keep only the Discord bot. Five always-on services use the 750 free hours in about 6 days.
- **UptimeRobot (N4):** point a monitor at `https://useslate.net/.netlify/functions/health` (it answers HEAD now) and one at `https://useslate.net/checkout.html`. Send alerts to the UptimeRobot phone app.
- **Netlify credits (N5):** check Netlify > Usage once after the deploy. Fewer function calls should show within a week. Drop to the free plan if it fits.
- **Cloudflare in front of the site (N13):** free proxy plus one rate-limit rule stops floods from eating Netlify credits. Needs DNS changes at your registrar.
- **2FA on your own accounts:** GitHub, Netlify, Render, Cloudflare, Resend, NOWPayments, PayPal, Discord, domain registrar. Recovery codes in 1Password. Customers never see this.
- **Domain:** auto-renew and registrar lock on.
- **Email deliverability:** check SPF, DKIM and DMARC show as verified in Resend > Domains.
- **Payment provider rules:** read NOWPayments' and PayPal's prohibited-business lists. Keep NOWPayments as the main route (N6).

## 3. Discord server settings (I can't see these from code)

- Bot role: give it Manage Channels and Manage Roles, not Administrator. Drag its role just above Verified Buyer and below staff, or role changes fail (it now says so instead of claiming success).
- Server Settings > Safety Setup: turn on "require 2FA for moderator actions" (staff only).
- Developer Portal > Bot: switch on Server Members Intent, then set `LOG_MEMBERS=1` on Render if you want join and leave logs.

## 4. Held back on purpose (with why)

- **`publish = "."` not moved to a `public/` folder.** Moving it would change every path and break your deploy command (`npx netlify deploy --prod --dir=.`). Instead every non-public folder and file now returns 404 (`bot/`, `scripts/`, `netlify/`, `node_modules/`, `.github/`, docs, config). Same protection, nothing breaks. A move is optional later.
- **Key still in the download link.** The same key is already in the buyer's email, so the link adds no new exposure. Added no-referrer, no-index and no-store so it doesn't leak through other sites or caches.
- **Update manifest signing (N7).** The admin form now refuses a non-https link or a missing sha256, and admin needs the optional 2FA code. Real signing must be checked inside the Onyx app, which is in the `slate` repo's client code. I didn't touch the client.
- **Auto-refund within 24 hours.** Refunds move money, and NOWPayments has no refund API. Refunds stay with you; once you refund in PayPal, the key is revoked automatically.
- **Reseller top-ups by crypto.** Needs your minimum deposit, discount tiers and one live test payment. Resellers already can't buy without a prepaid balance; you top them up from the admin console.
- **Google Sheet row per order and Google Drive backup copy.** Needs a Google service account you create and share a sheet with. The nightly backup and the new weekly Discord summary cover records until then.
- **Lifecycle emails (renewal upsell, vouch prompt, win-back promo).** These speak to buyers in your name and need your offer amounts. The existing expiry reminders still run, once per key.
- **Ticket self-serve desk and Discord slash commands (`/key`, `/reset`).** New features that need testing in your live server. Tickets now open and close reliably, keep transcripts, and clean up after 7 days.
- **Styled pop-ups instead of the browser's own confirm and prompt on the account page.** They work today. A styled version needs a look in a real browser after the deploy.
- **Checkout payment-method picker, gift checkout button, `welcome.html` extras, SEO guides and JSON-LD.** Conversion and content work that needs your product knowledge and a look at the live pages.

## 5. Business work only you can do (P4, P6)

- 60 second setup video, real vouches from free trial keys, forum sales thread, reseller outreach, onboarding the first buyers.
- Pricing moves: crypto discount size, promo codes, key pause, downtime credit, affiliate rev-share.
- Weekly review: the new Monday summary in Discord gives sales, renewals, revokes, disputes, active keys, uptime and stuck emails, so this is a 2 minute read.

## 6. Left out by choice

- Spoofer engineering (`AUDIT.md` detection work, the P3 roadmap, the status page detection section). Not something I'll work on.
