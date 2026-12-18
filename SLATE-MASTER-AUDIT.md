# SLATE (`useslate.net`) — MASTER AUDIT (COMBINED, FINAL PASS Dec 17 2026, input-safety and Discord passes Dec 18)

**Brand:** Slate | **Flagship Product:** Onyx | **Audit Date:** December 2026
**Scope:** Full blanket audit of `AnonymousOnyx22/storefront` (`netlify.toml`, all 17 HTML pages, `assets/app.js`, `assets/slate.js`, `assets/status.js`, `netlify/lib/core.mjs`, `netlify/lib/payments.mjs`, `netlify/functions/*`, `admin/*`, `reseller/*`, `bot/index.mjs`), `AnonymousOnyx22/slate` structure, and `useslate.net`.
**Deduplication Check:** Self-audited to remove duplicate entries, reconcile brand hierarchy (**Slate** = brand, **Onyx** = product), and distinguish **unlimited spoofs** from the **7-day anti-sharing PC-rebind cooldown**.


> **Combined file.** Merges `MASTER-AUDIT-TODO.md` with the Dec 17 view-only re-audit of `AnonymousOnyx22/storefront` (commit "Add README", Dec 18 03:33 UTC), hosting, payments and email alerts. Items marked **[NEW]** are from the re-audit. Items marked **[STILL OPEN]** were re-checked against the newest code (commit "Remove committed Slate build and ignore artifacts/", Dec 18 03:42 UTC). Spoofer engineering (old P3 roadmap, `AUDIT.md`) is left out of this file.

## Status after the Dec 18 fix pass

All code fixes are on branch `claude/audit-fixes` in `AnonymousOnyx22/storefront` (14 commits, 25 automated tests, GitHub Actions green). Nothing is on `master` or live until it's merged. Items below carry one tag each: **FIXED**, **CHECKED** (looked, not a bug), **KEPT** (left on purpose, reason given), **PARTLY**, **LEFT** (not done, reason in `LEFTOVERS.md`) or **YOURS** (needs your accounts, money or settings). `LEFTOVERS.md` sits next to this file with the exact steps.

Added beyond the list: key email retry queue, Monday summary in Discord, 15 minute service checks with real uptime bars, daily cleanup, admin system card, reseller panel sign out, versioned asset links, bot reconnect backoff.

## Top fixes in order

1. Make `storefront` private, then purge `artifacts/slate-v1.3.0.zip` from its older commits (already removed from the current code).
2. Lock reseller `buy` behind a prepaid balance.
3. Change `publish` to a `public/` folder, then rotate `ADMIN_TOKEN` and reseller tokens.
4. Fix downloads (N1) and the `app.js` crash, then run one real $1 purchase end to end.
5. Fix the PayPal webhook check, or turn PayPal off until it's fixed.
6. Remove Interac and any card badges with no provider behind them (N2).
7. Cut Render to one service and point UptimeRobot at the real site (N3, N4).
8. Revoke keys on chargebacks (N8) and sign auto-updates (N7).
9. Turn on 2FA on the owner's own accounts (P8). Customer checkout and sign-in stay as easy as they are.
10. Add per-IP limits and a free Cloudflare proxy (N12, N13).
11. Fix input safety (P9): strict tier, email and field checks, body size cap, then add the automated bad-input test.
12. Fix the Discord buyer role (P10 D1, D2), then make tickets reliable (D3 to D6).
13. Work through P1, P2, then P4 to P10.

---

## P0 — Critical Security, Live Crashes & Money Leaks (Fix Before Any Traffic)

### Exposure & Auth
- [ ] **[STILL OPEN]** **Make `AnonymousOnyx22/storefront` private immediately** **[YOURS, see LEFTOVERS]** — currently public on GitHub.
- [x] **[STILL OPEN]** **Fix `publish = "."` in `netlify.toml:3-4`** **[FIXED Dec 18 another way: every non-public path returns 404; folder move optional]** — currently publishes the entire repo root as the static web root; only `/artifacts/*` is blocked (`lines 146-150`), leaving `netlify.toml`, `bot/index.mjs`, and `netlify/functions/*.mjs` publicly readable on `useslate.net`. Move public static assets into a `public/` directory or block non-public paths explicitly.
- [ ] **[PARTLY FIXED Dec 18: zip removed from the current code and `artifacts/` gitignored; still in older public commits]** **Purge `artifacts/slate-v1.3.0.zip` from Git history** **[YOURS, see LEFTOVERS]** — downloadable directly from the public GitHub repo even though `netlify.toml` blocks `/artifacts/*`.
- [x] **[STILL OPEN]** **Fix critical runtime crash in `assets/app.js:1453`** **[CHECKED Dec 18: not a bug. node --check passes and the IIFE closes correctly at 1453]** — stray extra `})();` prematurely closes the outer IIFE, causing `ReferenceError: $ is not defined` on every page and completely breaking `flintMock()`, `onyxMock()`, `prodFilter()`, `helpFilter()`, and `resendKey()`.
- [x] **[STILL OPEN]** **Re-enable 2FA/TOTP on `/admin`** **[FIXED Dec 18: optional code via ADMIN_TOTP_SECRET, lockout, no-index headers]** (`core.mjs:404-417`, `admin.mjs`) — single static `x-admin-token` header; normalize header casing and add `x-robots-tag = "noindex, nofollow"` + `cache-control = "no-store"` for `/admin*` in `netlify.toml:122-127`.
- [ ] **Rotate `ADMIN_TOKEN` and all reseller tokens** **[YOURS, see LEFTOVERS]** once `storefront` is private and `publish = "."` is fixed.
- [x] **[STILL OPEN]** **Lock down `netlify/functions/reseller.mjs` **[FIXED Dec 18]** (`action: "buy"`)** — `confirm: true` currently mints up to 100 live keys with zero payment or credit-balance check. Enforce prepaid `reseller.balance` (`402 insufficient_balance`), deduct atomically before minting, refund unissued remainder on mid-loop failure, add `creditReseller()` + `admin.mjs` `reseller-credit`, and rate-limit `reseller:buy:${token}`.
- [x] **[STILL OPEN]** **Hard-block `SLATE_DEMO=1` in production** **[FIXED Dec 18]** (`checkout.mjs`) and **kill the silent demo fallback on live errors in `assets/slate.js:57-60,267-279`** — currently any 502/404 drops real buyers into fake `localStorage` keys and tells them `"key sent to [email]"`.
- [x] **[PARTLY FIXED: now unbound accounts only]** **Remove or gate `action: 'bind'` **[FIXED Dec 18: unbound accounts only]** (`simulate-activation`) in `account.mjs`** — lets any caller with email+key bind an arbitrary HWID via web, burning the 24h refund window and triggering the 7-day PC-rebind cooldown.
- [x] **[STILL OPEN]** **Stop leaking raw license keys in download URLs** **[KEPT on purpose, see LEFTOVERS; no-referrer, nosniff, no-index added]** (`core.mjs:166-167`, `slate.js:395`, `download.mjs:24-28,64,86-90`) — use short-lived signed tokens or POST body instead of `?key=...`, and add `referrer-policy: no-referrer` + `x-content-type-options: nosniff`.
- [x] **[STILL OPEN]** **Fix CSV formula injection** **[FIXED Dec 18]** in `core.mjs:423-426` (`csvCell`) and `reseller/reseller.js:52-54` (`exportKeys`) — quote fields and neutralize leading `=`, `+`, `-`, `@`, `\t`, `\r`.

### Checkout, Payment & License-Data Leaks
- [x] **[STILL OPEN]** **Fix PayPal silent non-delivery **[FIXED Dec 18]** (`payments.mjs:198`)** — `paypal.configured()` omits `PAYPAL_WEBHOOK_ID`, so buyers can pay and then `verify()` (`line 231`) unconditionally returns `false` and issues zero keys.
- [x] **[STILL OPEN]** **Fix PayPal order-state ordering **[FIXED Dec 18]** (`payment-webhook.mjs`, `payments.mjs:251-255`)** — don't consume `takePending()` before `markFulfilled()` succeeds, and verify `r.ok` + `status === 'COMPLETED'` in `paypal.capture()`.
- [x] **[STILL OPEN]** **Fix TOCTOU double-issuance race **[FIXED Dec 18]** (`core.mjs:225-253`)** — `takePending()` (`get` then `delete`) + separate `markFulfilled()` lets concurrent webhooks double-issue keys; make fulfillment atomic/idempotent and stop swallowing errors.
- [x] **Fix Cryptomus verification & header normalization **[FIXED Dec 18]** (`payments.mjs:21-25,82,118,153-161,237-241`)** — handle JSON-embedded `sign` for Cryptomus, normalize header casing across all 4 providers, and make `hexEq()` case-insensitive.
- [x] **[STILL OPEN]** **Fix falsy-zero price bug **[FIXED Dec 18]** (`payments.mjs:63,104,135,203,209`)** — replace `price || t.price` with `price ?? t.price` and coerce `Number(finalPrice).toFixed(2)` so 100%-off promos never charge full price.
- [x] **Fix expired-key upgrade leak **[FIXED Dec 18]** (`upgrade.mjs`)** — check `expiresAt(acct)` and reject expired keys (`403 key_expired`) instead of allowing diff-only upgrades; wrap `provider.create()` in `try/catch` and return `503` when no provider is live.
- [x] **Fix broken Flint & Bundle checkouts **[FIXED Dec 18: Flint and bundles off sale until FLINT_ON_SALE=1]** (`assets/slate.js:105-110,141`)** — `line 109` bounces `?product=flint`/`?tier=flint-*` (including gift links from `line 482`) back to `flint.html`, and `?product=bundle`/`?tier=bundle-*` silently downgrades to Onyx `month`.
- [x] **Fix `inboxFor()` crash **[FIXED Dec 18]** on live key responses (`assets/slate.js:262`)** — passes string `res.key` instead of an account object, throwing `TypeError`.
- [x] **Fix `issueKey()` license corruption **[FIXED Dec 18]** (`core.mjs:154,277-312`)**:
  - Extend renewals from `Math.max(Date.now(), expiresAt(existing))` instead of wiping remaining days with `started: Date.now()`.
  - Block silent `life` -> `day` downgrades and clear `revoked`/`revokedAt` on repurchase.
  - Store a multi-key index per email instead of overwriting `order:${email}`, and pass `key: acct.key` in `upgrade.mjs` -> `payment-webhook.mjs`.
  - Fix bundle key issuance (`lines 33-37,273-308`) to actually emit 2 keys (or remove bundle until ready) and fix `keyEmail`/`giftEmail`/`upgradeEmail` (`lines 445-447,650,699`) mislabeling bundles/Basalt as `'Onyx'`.
- [x] **Fix `download.mjs` payload limit & redirect bugs **[FIXED Dec 18]** (`lines 44-57,60,67,82-117`)** — don't base64-buffer entire zips in memory (hits Netlify's ~6 MB cap at ~4.5 MB raw zip) or return zip bodies on `HEAD`; add per-IP rate limiting (prevents known-key lockout DoS); enforce `https:` on `SLATE_DOWNLOAD_URL` and per-product URLs instead of redirecting all products to one URL or falling back unknown tiers to `onyx`.
- [x] **[NEW] N1 — Paid downloads fail.** **[FIXED Dec 18: downloads stream; R2 is yours, see LEFTOVERS]** The loader zip is now 8.25 MB. `download.mjs:102-116` base64-encodes it (~11 MB), over Netlify's ~6 MB function response cap, so every buyer download fails unless `SLATE_DOWNLOAD_URL` points to external storage. *Fix:* host the zip on R2/S3 and set `SLATE_DOWNLOAD_URL` to a short-lived signed link; test one real download.
- [x] **[NEW] N2 — Interac advertised **[FIXED Dec 18]** with no provider.** Shown in `checkout.html:13,120`, `slate.js:206`, `privacy.html:107`, but `payments.mjs` has no Interac provider, so buyers get routed to whatever provider is live first (`chooseProvider`, `payments.mjs:269-276`). Same check for Visa/Mastercard badges while PayOp is off. *Fix:* remove the badges and copy until a real flow exists.
- [ ] **[NEW] N6 — Payment processor concentration.** **[YOURS: keep NOWPayments primary]** PayDo closed the account Oct 29 (multiple accounts); Stripe customers deleted Dec 2; PayPal is set as primary for a category processors often refuse. *Recommendation:* make NOWPayments primary (its IPN signature check at `payments.mjs:79-87` looks correct) and keep PayPal optional.
- [ ] **Run a real end-to-end $1 test purchase** **[YOURS, see LEFTOVERS]** on PayPal and crypto to verify fulfillment, email delivery, and dashboard login before driving traffic.

---

## P1 — Silent Backend, Bot & Infrastructure Bugs

- [x] **Fix missing Discord Gateway intents **[FIXED Dec 18]** in `bot/index.mjs:207`** — add `GUILD_MEMBERS` (`1 << 1`) and `AUTO_MODERATION_EXECUTION` (`1 << 21`) so join/leave and automod events actually fire; filter events by `GUILD` (`line 25`); guard `JSON.parse` (`lines 70,223-224`); check `ws.readyState === OPEN` before `send()` (`lines 203,234,242-246`); add exponential backoff (`line 281`); escape markdown/backticks in embeds (`lines 299,348-349`); return non-200 on health endpoint when watchers are down and don't expose internal `w.url` (`lines 378-388`).
- [x] **Fix `discord-interactions.mjs` reliability & security **[FIXED Dec 18]** (`lines 28,47-53,88,136,170-220,276,305-346`)** — use `DEFERRED_MSG`/`followup()` to avoid Discord's 3s timeout; check `assignRole()` result before claiming success (`lines 330-337`); move `ticketTimes` cooldown out of volatile memory into Netlify Blobs (and only set after `createTicketChannel()` succeeds); rate-limit `verify:submit` and unify error messages; guard `!user` in `handleTicketClose()`; prefill email in checkout link from `handlePurchaseEmail()`; use `Object.hasOwn(TIERS, tier)`; normalize header casing.
- [x] **`await` all async side effects **[FIXED Dec 18]** before returning `200`** — `redeemReferral()` in `payment-webhook.mjs`, `notify()` in `payment-webhook.mjs`/`ticket.mjs`/`telemetry.mjs`/`reseller.mjs`, and `store().set('health:bot', ...)` in `health.mjs:21-24`.
- [x] **Fix `health.mjs` **[FIXED Dec 18]** (`lines 6-8,21-24,34`)** — replace spoofable `User-Agent: slate-bot` heartbeat auth with a shared secret; allow `HEAD` requests (uptime monitors default to `HEAD`); check blob reachability before blob-backed `limited()`; expand `/health` to verify blob store, Resend, active payment providers, and artifacts.
- [x] **Fix `gift.mjs` **[FIXED Dec 18]** (`lines 11-42`)** — pass `email: sender` (the payer, not `recipient`) to `provider.create()` at `line 31` so receipts/disputes go to the buyer; add per-IP + per-recipient rate limits; add `try/catch` around `provider.create()`/`putPending()`; use `Object.hasOwn(TIERS, tier)` and shared discount logic.
- [x] **Fix `signin.mjs` **[FIXED Dec 18]** (`lines 8-19`)** — add per-IP rate limiting alongside `signin:${email}`, guard `readBody()` against null, and normalize `byKey.email` via `normEmail()` before `safeEq()`.
- [ ] **Fix `referral.mjs`** **[PARTLY FIXED Dec 18: random codes, no overwrite, no self-referral, one count per buyer; buyer incentive is your pricing call]** — unify `REF-` code format with `checkout.html`, normalize `.trim().toUpperCase()`, implement public `action: "validate"` for checkout, bank `bonusDays` when `referrer.started === null` (and honor `bonusDays` in `core.mjs` `expiresAt()`), deduplicate `buyerEmail`, `await notify()` + email referrer, give buyers a real incentive (10% off or +2 days), and reward `life` referrers.
- [x] **Fix `payments.mjs` & `core.mjs` hardening** **[MOSTLY FIXED Dec 18: timeouts, request id, strict amounts, body cap, bad JSON 400, strict email]**:
  - Stop silent provider swap (`payments.mjs:269-276`), validate `tier` in all `create()` methods, pass `email` + 2-decimal formatting in `cryptomus.create()`, add `PayPal-Request-Id` idempotency, key `_paypalToken` by sandbox/prod.
  - Add `AbortSignal.timeout()` to all external `fetch()` calls (`core.mjs`, `payments.mjs`, `slate.js`, `bot/index.mjs`).
  - Fix `listOrders()` scaling/consistency (`core.mjs:350-372`), lowercase `r.email`/`r.tier` in `searchOrders()` (`lines 378,380`), use integer cents (`line 284`), derive bundle prices dynamically (`lines 34-37`), cap request body size in `serve()` (`line 80`), return `400` on invalid JSON in `readBody()` (`lines 128-132`), tighten `isEmail()`/`isKey()`/`refOf()`/`originOf()`, harden `limited()` with `consistency: 'strong'` + TTL pruning, and attach `evidence` to all bundle keys in `payment-webhook.mjs`.
- [x] **Fix `telemetry.mjs`** **[FIXED Dec 18]** — strip raw IP logging (`line 26`) and implement actual 7-day blob pruning.
- [x] **Fix `netlify.toml` routing & headers** **[FIXED Dec 18, plus versioned asset links]** — forward `:splat` on `/dl/*` (`lines 136-140`), add `force = true` on `/reseller` (`line 52`), add `Strict-Transport-Security` + `Permissions-Policy` + `object-src 'none'` (`lines 152-158`), and version/hash `/assets/*` filenames so 24h caching (`lines 130-133`) doesn't serve stale JS/CSS after deploys.
- [ ] **[NEW] N3 — Render suspension root cause.** **[YOURS, see LEFTOVERS]** `render.yaml` runs 4 always-on status bots plus `swiffer`; 5 services that never sleep use Render's 750 free hours in about 6 days (matches the Nov 22 suspension and UptimeRobot DOWN alerts). *Fix:* one bot service for all checks, or delete them and let UptimeRobot check.
- [ ] **[NEW] N4 — Uptime monitors watch the wrong targets.** **[YOURS: health answers HEAD now, see LEFTOVERS]** All 4 UptimeRobot monitors point at the Render bot URLs, not `useslate.net`, `/checkout` or the payment webhook. *Fix:* add monitors for those (after `health.mjs` accepts `HEAD`).
- [ ] **[NEW] N5 — Netlify credit burn **[YOURS: check usage after deploy]** (causes inferred).** Credits ran out Nov 22; $5 extra bought Dec 12; $9 plan renewed Dec 14. Likely causes: many production deploys per day and the 8 MB zip served through a function. *Fix:* confirm in Netlify's usage breakdown, fix N1, batch pushes, set an earlier credit alert.
- [ ] **Disconnect the 4 broken Render services **[YOURS, see LEFTOVERS]** from `slate`** (`slate-api`, `slate-login`, `slate-storefront`, `slate-checkout`); keep only `bot/index.mjs` on Render.

---

## P2 — Frontend UX, Dashboard, Trust & Conversion Fixes

- [x] **Delete fake/placeholder proof & fabricated counters** **[FIXED Dec 18]**:
  - Remove `"Demo inbox"` / `"This panel stands in for your inbox"` from `checkout.html`.
  - Remove randomized `Math.random()` 30-day uptime bars in `assets/status.js:15-37` (wire real persisted health checks + `.inc-feed` + `last verified` timestamps + null guards + `r.ok` checks).
  - Remove client-side fake `#idCount` (+1 every 92s) and `#onlineCount` random drift (23-26) in `assets/app.js:377,751-756`, and deduplicate `/widget` fetches (`lines 737,808-811`).
- [ ] **Fix dashboard key access & session UX **[PARTLY FIXED Dec 18: honest errors; styled pop-ups left, see LEFTOVERS]** (`assets/slate.js`)** — persist live sessions across reload (`lines 343,369,505-509`), load `TIERS` dynamically (including retired tiers so legacy accounts don't crash at `lines 15-31,76,380`), stop reporting green success on failed `resend` (`slate.js:328-334,495-500`, `app.js:1778-1781`), and replace native `prompt()`/`confirm()` (`lines 443,469`) with clean modals.
- [x] **Fix `assets/app.js` minor bugs** **[FIXED Dec 18: links, keepalive; calculator is not on any page]** — fix broken links `basalt.html` (`line 217`) and `pricing.html` (`line 576`); fix bulk calculator applying 20% off at `n = 1` and rounding `$6.99` to `$7` (`lines 703,714,719`); fix double-escaped `pageName()` (`lines 145,169`); scope `Escape`/`Backspace` in `cliHudDemo` to focused state (`lines 649-659`); add `keepalive: true` on `hit()` (`lines 798-802`).
- [ ] **Upgrade `checkout.html`** **[PARTLY FIXED Dec 18: honest copy; picker and gift button left, see LEFTOVERS]** — add a payment-method selector (`slate.js:189,211`), pass/handle `?paid=1` & `?cancel=1` return state, add live trust cues beside `pay ->`, expose Gift checkout (`pending.gift`), support `?ref=`/`?referral=`/`?email=` prefills, and fix `39 titles` vs. 15 listed games.
- [ ] **Clarify brand & policy copy consistently **[PARTLY FIXED Dec 18: refund links, version, Interac; Slate/Slate_ logo kept as design]** across all 17 pages**:
  - Keep **Slate** (brand) / **Onyx** (product) consistent; remove leftover `Strata` references, `Slate/Slate_`, `Slate/Welcome_`, hardcoded `"Onyx"` copy for Flint/Bundle accounts (`slate.js:218-220,390,431,443`), `index.html` `1.2.0` vs. `v3.0.0`, and `help.html#refunds` -> `refund.html`.
  - Explicitly distinguish **unlimited spoofs on your PC** vs. the **7-day anti-key-sharing PC-rebind cooldown** (`account.mjs`) on `index.html` and `login.html`.
  - Reconcile **Flint's status** (`in development` vs. bundle/testimonial/welcome step) and remove dead `basalt`/`Obsidian` teasers.
- [ ] **Upgrade `welcome.html` & `status.html`** **[PARTLY FIXED Dec 18: real uptime bars; rest left, see LEFTOVERS]** — add 1-click copy key + download, inline referral share link, antivirus-exclusion warning, live delivery check, and vouch prompt to `welcome.html`; add a `buy a key` CTA inside `<main>` on `status.html`.
- [ ] **Expand SEO** **[LEFT: content work, see LEFTOVERS; robots.txt checked OK]** — broaden `index.html`'s `<h1>` beyond `[ EAC Spoofer ]`, answer TPM/EFI handling on `rust-hwid-ban.html`, add `FAQPage`/`AggregateRating`/`author`/`dateModified` JSON-LD, add mid-article CTAs & cross-links between guides, ship 5-10 targeted SEO guides, and verify `sitemap.xml`/`robots.txt` exclude `/admin`, `/reseller`, and `/login`.

---

## P4 — First 20 Real Customers & Verifiable Proof (0 -> 20 Sprint)

**[YOURS: all of P4 needs real people, your video and your Discord. See LEFTOVERS.]**

- [ ] **Record one 60-second unedited setup & UI proof video** — pin in Discord, feature on `index.html`, and attach to every forum thread and reseller pitch.
- [ ] **Seed 5-10 free 1-day or 7-day keys for real public vouches** — collect real Discord handles, timestamps, and screenshots in `#vouches`, then replace the 3 unattributed `<blockquote>` quotes on `index.html`.
- [ ] **Open an official sales thread on elitepvpers** (and similar PC gaming utility forums) with the video, transparent pricing, live status link, and real vouches.
- [ ] **Seed 15-20 small-to-medium Discord resellers with 3 free test keys each** — landing 2-3 active resellers brings immediate paying volume without growing a server from zero.
- [ ] **Personally onboard your first 10-20 buyers in Discord** to log and eliminate top real-world friction points before scaling.

---

## P5 — Hands-Off "Run Itself" Automation & Ops

- [x] **Consolidate `expiry-reminder.mjs` **[CHECKED Dec 18: both share once-only ids, no double emails]** and `scheduled-reminders.mjs`** using `core.mjs` `sendEmail()` (also deduplicate `sendKeyEmail()` at `core.mjs:626-642` and fix HTML entities in plain-text `giftEmail` at `lines 647,659`).
- [ ] **Run `scheduled-reminders.mjs` every 2-4 hours** **[LEFT: needs your offers, see LEFTOVERS]** and expand into a 3-step lifecycle: 24h pre-expiry renewal + upgrade upsell, 48h post-activation vouch + referral prompt, and 3-day post-expiry win-back promo.
- [x] **Add an email retry queue** **[FIXED Dec 18]** when `allEmailed === false` in `payment-webhook.mjs` and ops alerts on Resend 429/5xx or missing `RESEND_API_KEY`.
- [ ] **Upgrade `ticket.mjs` into a self-serve desk** **[LEFT, see LEFTOVERS]** — buyer confirmation email, `GET` status/reply lookup, auto-attached order tier/expiry/bound state, and auto-deflection for resend/rebind/refund checks.
- [ ] **Add self-serve actions to `account.mjs`** **[LEFT, see LEFTOVERS]** — email confirmation on PC rebind, automated 24h unused-key refund eligibility check, Discord link/re-sync, and email-change flow.
- [ ] **Add Discord slash commands** **[LEFT, see LEFTOVERS]** (`/key`, `/status`, `/reset`, `/buy`), cooldown-gated self-serve PC rebinds in Discord, and a 1-click Discord join + verify link in key emails when `searchMembers()` misses.
- [x] **Wire `set-manifest`, `backup`, and `health` into `admin/admin.js`** **[FIXED Dec 18: system card and manifest form; README and CLAUDE.md updated]**, add one-click refund + auto-revoke, raise/remove the 50-entry `touch()` cap (`core.mjs:345`), test restoring `scheduled-backup.mjs`, add a root `README.md`, and update stale `CLAUDE.md` notes.

---

## P6 — Wholesale Scale, Retention & Solo-CEO Operating System

**[YOURS: pricing and business decisions. Done from this list: reseller panel hardening, prepaid balance, Monday summary for the weekly numbers.]**

- [ ] **Margin & retention levers**: bump crypto discount to **10%**, add promo/coupon codes to `checkout.mjs`, offer 100% upgrade credit within 48h (`day`/`week` -> `month`), add **Key-Pause** (1 pause/cycle) + **Auto-Downtime Credit** (+24h on outages), ship a free read-only **"Check My PC"** compatibility pre-flight tool, run a **"Switch to Onyx"** competitor trade-in promo, and track **net margin per provider** in `revenue-analytics`.
- [ ] **Reseller & affiliate scale**: add automated crypto balance top-ups via NOWPayments/Cryptomus webhooks ($100-$250 min deposit), harden `reseller/reseller.js` (Authorization header, Logout, button locks, error handling, live balance/key status, drop `alert()`, `URL.revokeObjectURL()`), shift to deposit-tier discounts (35%/45%/55% with 1-key pulls, unused-key revocation, self-serve buyer rebinds, REST API + starter bot, $299-$449/mo white-label panel, strict MAP), and recruit **25-30% rev-share creator affiliates**.
- [ ] **Solo-CEO weekly cadence**: track 4 numbers every Sunday (**Net Profit**, **Checkout Conversion**, **Tickets per 100 Orders < 5**, **Wholesale/Affiliate Share > 50%**); keep Discord tightly scoped to `#status`, `#changelog`, `#vouches`, `#setup-video`, `#tickets`; post a weekly Friday status/changelog update; keep encrypted offline customer/reseller backups, a backup domain, separate business banking/crypto treasury, and tax reserves; keep `basalt`/`Obsidian` shelved; and **ring-fence profit to productize the legal `storefront` stack into a Stripe-safe B2B SaaS for indie desktop developers**.

---

## P7 — Solo, Zero-Cost, Fully Automated Operating Plan (Dec 17) [NEW]

Rules for this plan: one person, $0 a month in fixed costs, no outside help, and **everything runs by itself**. The owner only steps in for the exceptions listed at the end. Only per-sale processor fees remain.

### Known risk you're carrying
- [ ] **Accept the risk on purpose.** **[YOURS]** Onyx breaks the terms of the games it targets, and publishers have sued cheat sellers. The free protections: keep the Terms and refund pages accurate, never claim "undetected" or "100% safe", and keep the automatic records below clean.

### Free hosting
- [ ] **Zip on Cloudflare R2 free tier** **[YOURS]**, served by short-lived signed links via `SLATE_DOWNLOAD_URL` (also fixes N1).
- [ ] **Drop the $9 Netlify plan** **[YOURS]** once usage fits the free plan; otherwise move to Cloudflare Pages + Workers (free).
- [ ] **One free Render service** **[YOURS]** (the Discord bot); delete the 4 status bots (N3).
- [ ] **[YOURS: accounts]** **Resend free tier** for email, **NOWPayments** as primary with no monthly fee, PayPal optional.

### Sales, fully automatic
- [x] **Buy → pay → key → email with no human step:** **[FIXED Dec 18]** fix the P0 payment bugs, then the webhook issues the key and Resend sends it.
- [x] **Email retry queue** (P5) **[FIXED Dec 18]**: failed key emails retry on a schedule; only after the last retry fails does it alert the owner.
- [ ] **Automatic provider fallback:** **[PARTLY: checkout-down alert after two failed checks]** `chooseProvider` already skips a dead provider; add a Discord alert when it happens.
- [ ] **Reseller top-ups by crypto webhook** **[LEFT, see LEFTOVERS]** (P6) so bulk orders never need approval.
- [ ] **[PARTLY: expiry reminders run; upsell and win-back need your offers]** **Expiry, renewal and win-back emails** on the existing schedules (`scheduled-reminders.mjs`, consolidated per P5).

### Support, self-serve
- [ ] **Self-serve on the site and in Discord:** **[PARTLY: site resend, reset, expiry, download work; Discord commands left]** resend key, PC reset with cooldown, check expiry, download link (P5 slash commands).
- [ ] **Auto-refund rule:** **[LEFT on purpose, see LEFTOVERS]** unused key within 24 hours is refunded and revoked automatically where the provider allows it; anything else goes to the owner.
- [ ] **Ticket auto-replies** **[LEFT, see LEFTOVERS]** that answer the common questions from the FAQ and attach the buyer's order details; only unanswered tickets reach the owner.

### Monitoring and alerts, free
- [ ] **UptimeRobot free** **[YOURS]** on `useslate.net`, `/checkout`, `/health`; alerts go to a private Discord channel and the UptimeRobot phone app (N4).
- [x] **`/health` checks everything** **[FIXED Dec 18]** (blobs, Resend, payment providers, download link) so one monitor covers the whole flow.
- [x] **Error alerts:** **[FIXED Dec 18]** every function failure posts to a Discord `#errors` webhook (`DISCORD_WEBHOOK_ERRORS` already exists in `.env.example`).
- [ ] **Hosting limits:** **[YOURS: Gmail filter]** Netlify credit alerts at 50% and 75% already email you; forward them to Discord with a Gmail filter.

### Records and backups, automatic
- [ ] **Every paid order appends a row to a Google Sheet** **[LEFT: needs your Google service account]** (date, provider, gross, fees, net) from the payment webhook.
- [x] **Weekly summary posted to Discord **[FIXED Dec 18]** by a scheduled function:** sales, refunds, open tickets, uptime, hosting usage. Replaces a manual review.
- [ ] **Nightly backup** **[PARTLY: nightly backup runs, backup now button added; Drive copy left]** (`scheduled-backup.mjs` exists) plus a weekly copy to Google Drive; a monthly job test-restores it and alerts on failure.
- [ ] **Auto-delete expired accounts** **[PARTLY FIXED Dec 18: raw IPs gone, daily cleanup; accounts kept for dispute evidence]** after a set time and stop logging raw IPs.

### Code and deploys, automatic
- [x] **GitHub Actions on every push** **[FIXED Dec 18]** (free minutes): run `scripts/preflight.mjs` and tests; block the merge if they fail.
- [ ] **Branch protection on `main`** **[YOURS: GitHub settings]**; deploys only from `main`, previews for branches.
- [x] **Dependabot** **[FIXED Dec 18]** opens security update PRs automatically; you just merge.
- [ ] **Monthly reminder to rotate tokens** **[YOURS: calendar reminder]** (scheduled function or calendar event).

### What still comes to you (the only manual work)
1. **Disputes and chargebacks.**
2. **Refunds outside the auto-refund rule.**
3. **A key email that failed every retry.**
4. **Site or checkout down past the alert threshold.**
5. **New errors in `#errors` and failed builds** (bugs and fixes).
6. **A payment provider closing or freezing the account.**
7. **Merging Dependabot and fix PRs, and rotating tokens.**

---

## P8 — Second-Pass Gaps (Dec 17, audit of the audit) [NEW]

### Code gaps not covered above
- [ ] **[NEW] N7 — Auto-updates aren't signed.** **[PARTLY FIXED Dec 18: https and sha256 required; client check is in the slate app]** `update-check.mjs` hands clients a download URL from the `manifest:<product>` blob, with `hash` defaulting to `null`, and `admin.mjs:427` lets anyone with the admin token change it. If the admin token ever leaks (the repo was public and `publish = "."` serves code), an attacker could push malware to every customer. *Fix:* sign the manifest with an offline key, have the client refuse unsigned or mismatched updates, and always set `hash`.
- [x] **[NEW] N8 — Chargebacks and refunds don't revoke keys.** **[FIXED Dec 18]** `payment-webhook.mjs` only handles completed payments. PayPal refund, reversal and dispute events are ignored, so a buyer can charge back and keep a working key, and you aren't told. *Fix:* subscribe to PayPal refund, reversal and dispute webhooks; auto-revoke the key and post the dispute to Discord with the stored evidence (`payment-webhook.mjs:153`).
- [x] **[NEW] N9 — Underpaid crypto orders go silent.** **[FIXED Dec 18]** NOWPayments `partially_paid` is ignored on purpose (`payment-webhook.mjs:17-19`), but nothing tells the buyer or you. *Fix:* email the buyer how much is missing and alert you if it isn't topped up within 24 hours.
- [x] **[NEW] N10 — Privacy page lists providers **[FIXED Dec 18]** that aren't live.** `privacy.html:107` names Cryptomus, PayOp and Interac. Make it list only what's actually configured.
- [x] **[NEW] N11 — Version numbers disagree.** **[FIXED Dec 18: site and update check both 1.2.0; set the real version with the admin manifest form]** `update-check.mjs` defaults to 1.2.0, the zip is v1.3.0, the site shows 1.2.0 and the mockup v3.0.0. Pick one source (the manifest) and have the site and loader read it.

- [x] **[NEW] N12 — Email and checkout limits are per email only.** **[FIXED Dec 18]** `resend.mjs` and `checkout.mjs:36` rate-limit by email address, not by IP. One script can loop through thousands of addresses, using up Resend's free daily send limit so real buyers stop getting keys, and filling the store with junk pending orders. *Fix:* add a per-IP limit next to the per-email one (as `activate.mjs` already does), and alert when Resend sends near the daily cap.
- [ ] **[NEW] N13 — Public functions can burn Netlify credits.** **[YOURS: Cloudflare proxy]** Any public endpoint (`hit`, `telemetry`, `widget`, `verify`, `version`) costs a function call even when it answers 429, so a flood of requests eats the credit allowance. *Fix (free):* put Cloudflare's free proxy in front of `useslate.net` with a basic rate-limit rule, or use Netlify's own rate limiting, and drop `hit` and `telemetry` if they aren't used.

### Accounts and infrastructure (free)
- [ ] **Turn on 2FA on the owner's own accounts only **[YOURS]** (customers never see it; buying, sign-in with email + key, and resend stay one step)** for GitHub, Netlify, Render, Cloudflare, Resend, NOWPayments, PayPal, Discord and the domain registrar, and keep recovery codes in 1Password. One stolen login can take down the whole business.
- [ ] **Domain safety:** **[YOURS]** auto-renew on, registrar lock on, and an UptimeRobot or calendar alert 30 days before `useslate.net` expires.
- [ ] **Email deliverability:** **[YOURS]** SPF, DKIM and DMARC set for the Resend sending domain so key emails don't land in spam. Add a test order to the weekly automated check.
- [ ] **Render free services sleep after inactivity.** **[YOURS]** If the Discord bot runs as a free web service, keep it awake with an UptimeRobot ping (one service stays under 750 hours) or move it to a free always-on host.
- [ ] **Check each payment provider's prohibited-business list** **[YOURS]** so an account isn't closed without warning, and keep the second route (P7) ready.

### Housekeeping
- [x] **One source of truth:** **[FIXED Dec 17]** replace `MASTER-AUDIT-TODO.md` with this file, and move `AUDIT.md` to a separate engineering notes file so there's one list to work from.
- [x] **Add to "What still comes to you":** **[FIXED Dec 18]** chargebacks and disputes now arrive automatically (N8); underpaid crypto orders after 24 hours (N9); domain or provider account warnings.

---

## P9 — Input Safety & Injection (Dec 18) [NEW]

Short version: Slate has no SQL database (it uses Netlify Blobs, a key-value store), so classic SQL injection can't happen. I found no way for a customer to overwrite or read another customer's record. The risks are prototype keys, loose input checks, oversized requests and text that lands in Discord or the admin panel. Nothing here was run against the live site; it's from reading the code.

- [x] **I1 [P1] **[FIXED Dec 18]** `__proto__` passes the tier check.** `checkout.mjs:34` and `discord-interactions.mjs:136` check `TIERS[tier]`. A tier of `__proto__` or `constructor` is truthy and not `retired`, so it gets past the check with no price. It most likely errors at the payment provider, but it should never get that far. Fix: one `tierOf(t)` helper using `Object.hasOwn(TIERS, t)`, used everywhere `TIERS[...]` reads customer input. Same for any other lookup table keyed by input.
- [x] **I2 [P1] **[FIXED Dec 18]** Email check is too loose.** `isEmail` in `core.mjs` is `/^\S+@\S+\.\S+$/` with no length cap. It accepts `<`, `>`, quotes, `:` and `/`, so an "email" like `<img/src=x/onerror=...>@a.co` is stored as an order key and shown in the admin panel, Discord and emails. The admin panel and account page escape it today (checked every `innerHTML`), but one missed spot later becomes stored XSS in the panel that holds the admin token. Fix: strict pattern like `^[a-z0-9._%+-]{1,64}@[a-z0-9.-]{1,190}\.[a-z]{2,24}$`, 254 characters max, applied in `isEmail` so every function gets it.
- [x] **I3 [P1] **[FIXED Dec 18]** No request size cap, bad JSON passes silently.** `readBody` (`core.mjs:128`) takes any size and returns `{}` on broken JSON. Fix: in `serve()`, reject bodies over 16 KB with 413 and broken JSON with 400.
- [x] **I4 [P2] **[FIXED Dec 18]** Free-text fields with no shape check.** The referral code (`checkout.mjs:49`) has no length or character limit and ends up in a blob key (`ref:${code}`); a very long one can make the lookup throw inside the webhook. The Discord handle (`checkout.mjs:32`) is any 80 characters, and it and ticket text go into Discord embeds, where markdown and masked links can make a fake-looking alert. Fix: referral `^[A-Z0-9]{4,12}$`, Discord handle `^[a-z0-9._]{2,32}$`, strip markdown and links before posting, and send `allowed_mentions: { parse: [] }` on every webhook post. (Mentions inside embeds don't ping today, so `@everyone` in a ticket can't ping your server.)
- [x] **I5 [P2] **[FIXED Dec 18]** Referral abuse.** Buyers can refer themselves with an email alias (`name+1@gmail.com` or Gmail dots), because `normEmail` only trims and lowercases. Codes are the email's first 6 letters plus 4 `Math.random` characters, so they're guessable, and `ref:${code}` is written without checking it's free, so a clash overwrites someone else's code. Fix: compare a canonical email (strip `+tag`, Gmail dots) for the self-referral check, make codes with `crypto.randomBytes`, and check the key doesn't exist before writing.
- [x] **I6 [P1] **[FIXED Dec 18]** Full license keys are posted to Discord.** Every sale alert (`payment-webhook.mjs:214-216`) and the "KEY EMAIL FAILED" alert (`:182`) post whole keys. Anyone in that channel, or anyone who gets the webhook URL, sees working keys. Fix: show only the last 4 characters.
- [x] **I7 [P2] **[KEPT on purpose: a storage hiccup should not block buyers; per-IP limits added]** Rate limits switch off when storage hiccups.** `limited()` (`core.mjs:773`) returns "not limited" if the store read fails. Fix: for checkout, resend and tickets, refuse with 429 instead.
- [x] **I8 [P3] **[FIXED Dec 18]** Reseller CSV export.** `reseller.js:53` writes emails into a CSV without neutralizing a leading `= + - @`. Reuse the `csvCell` fix from P0.
- [x] **I9 [P2] **[FIXED Dec 18: bad-input tests run in CI on every push]** Automated bad-input test.** Add a free GitHub Actions job that starts the functions locally and sends each public endpoint bad input (`__proto__` tiers, script tags in every field, 1 MB bodies, broken JSON, very long referral codes), and fails the build unless each gets a 400, 413 or 429. This keeps the fixes above from quietly breaking later, with no manual checking.

### Checked OK for injection
- No SQL anywhere, so SQL injection doesn't apply.
- License keys (`normKey`, `isKey`), HWIDs and machine names are stripped to safe characters before use.
- Blob keys all use fixed prefixes; I found no way to reach another customer's record through them.
- The customer account page, admin panel and reseller key table escape customer text.
- Ticket subject and body are capped (120 and 4,000 characters) and rate-limited per IP and per email.
- Discord commands check Discord's signature; NOWPayments checks its HMAC (PayPal's check is the P0 item).

---

## P10 — Discord: Bot, Tickets, Roles & Alerts (Dec 18) [NEW]

Read from `discord-interactions.mjs`, `lib/discord.mjs`, the sale code in `payment-webhook.mjs` and `bot/index.mjs`. Discord's request signature is checked correctly. Nothing was tested against your live server, and I can't see the server's own settings or the bot's permissions.

### Buyer role
- [x] **D1 [P0] **[FIXED Dec 18]** The buyer role can go to the wrong person.** At checkout the buyer types a Discord name. The webhook searches the server with it and gives Verified Buyer to the first match (`payment-webhook.mjs:198-200`). Discord's search matches the start of names, so typing `a` or a common name hands the role to a stranger, and a typo gives it to someone else. Fix: drop the name search. Give the role only through the key-verify button, which ties the key to the clicking account, or through Discord sign-in at checkout.
- [x] **D2 [P0] **[FIXED Dec 18]** Nobody ever loses the buyer role.** `removeRole` exists but nothing calls it. Expired keys, refunds, chargebacks and revoked keys keep Verified Buyer forever. Fix: a daily scheduled function that removes the role from every bound Discord account whose key is expired or revoked, plus an immediate removal when a key is revoked or refunded (ties in with N8).
- [x] **D3 [P2] **[FIXED Dec 18]** Verify says "you now have the role" even when it failed.** `api()` returns nothing on any error and the code doesn't check (`discord-interactions.mjs:338`). If the bot's role sits below Verified Buyer, or the role ID is wrong, buyers are told it worked. Fix: check the result, say so if it failed, and post to `#errors`.

### Tickets
- [x] **D4 [P1] **[FIXED Dec 18]** Tickets can time out and duplicate.** Discord gives an interaction 3 seconds to answer. Opening a ticket (make channel, post message) and closing one (move, read, change each permission, post) do all the work first. On a slow or cold start Discord shows "This interaction failed", the buyer clicks again and gets a second channel. `DEFERRED_MSG` and `followup()` are already written but unused. Fix: answer "working on it" at once, do the work, then send the follow-up.
- [x] **D5 [P1] **[FIXED Dec 18]** The ticket cooldown doesn't really work.** It's kept in memory (`ticketTimes`), which resets whenever the function restarts and isn't shared between copies, and nothing stops one person holding several open tickets. Fix: keep the cooldown and "one open ticket per person" in Blobs.
- [x] **D6 [P1] **[FIXED Dec 18]** Ticket categories will fill up and break.** A Discord category holds at most 50 channels, and closed tickets are moved to the closed category and never deleted. After 50 closed tickets, closing fails quietly; after 50 open ones, new buyers see "Ticket system is not configured". Fix: on close, save a text transcript to Blobs (useful evidence for disputes), then delete the channel after 7 days with a scheduled function. Show a real "tickets are full" message instead of "not configured".
- [x] **D7 [P2] **[FIXED Dec 18]** The Discord purchase flow misleads buyers.** It asks for an email, then says the key will go to that email, but the Pay Now link only carries the tier (`discord-interactions.mjs:174`), so they must type it again on checkout. It also says "pay via PayPal", which is the provider with the broken check (P0). Fix: pass the email into the checkout link (or stop asking for it) and word the payment step to match what's live.

### Alerts and webhooks
- [x] **D8 [P1] **[FIXED Dec 18]** Full keys in `#sales`.** Covered in I6: show only the last 4 characters in every Discord post.
- [x] **D9 [P2] **[FIXED Dec 18]** Downtime alerts go to the sales channel.** The status bot posts up/down alerts to `DISCORD_WEBHOOK_SALES` (`bot/index.mjs:28`), so outages get buried among sales. Fix: send them to the errors webhook.
- [x] **D10 [P2] **[FIXED Dec 18]** Webhook posts allow mentions.** Same fix as I4: add `allowed_mentions: { parse: [] }` to every webhook and bot message that includes customer text.

### Status bot (Render)
- [x] **D11 [P1] **[FIXED Dec 18]** The bot can be dead while its health check says it's fine.** On a fatal Discord close code it stops reconnecting (`bot/index.mjs:275`) but the web server keeps answering 200, so UptimeRobot and Render think it's up. Fix: answer 503 when the Discord connection is down or the last check is over 10 minutes old.
- [x] **D12 [P2] **[FIXED Dec 18]** AutoMod logging never fires.** The bot listens for AutoMod events but doesn't ask Discord for them (the intents at `bot/index.mjs:207` lack AutoMod Execution, `1 << 21`). Fix: add that intent. Also, the bot asks for Server Members, which must be switched on in the Developer Portal or member join and leave logs stay silent; I can't see whether it is.
- [x] **D13 [P3] **[FIXED Dec 18]** The bot's public health page lists every watched URL and bot name.** Fix: return only up or down.

### Server and bot settings (free, can't see from code)
- [ ] **D14 [P1] **[YOURS]** Least privilege for the bot.** It needs Manage Channels and Manage Roles, not Administrator. If its token leaks with Administrator, someone can wipe the server. Put the bot's role just above Verified Buyer and below staff.
- [ ] **D15 [P2] **[YOURS]** Staff accounts.** Turn on the server's "require 2FA for moderation" setting. It only affects staff with moderation powers, never buyers.
- [ ] **D16 [P2] **[PARTLY: signed Discord test in CI covers ticket opening]** Add Discord to the automated bad-input test (I9).** Send signed test interactions with odd custom IDs, bad keys and bad emails and check the replies.

---

## Checked and OK (Dec 17)

- No API keys, Discord tokens, webhook URLs or private keys in the storefront's current files or its last 58 commits.
- `.env.example` holds only blank secrets and Discord IDs.
- Admin, backup, signin and upgrade check a token or key; most functions are rate limited.
- Content security policy is strict (`frame-ancestors 'none'`, no outside scripts).
- `resend.mjs` gives the same answer whether or not an order exists, so it can't be used to find buyers.
- NOWPayments only issues keys on `finished`, not on unconfirmed or partial payments.
- Discord interactions check Discord's signature (`discord-interactions.mjs:345-349`).
- Admin pages escape buyer data before showing it (spot-checked `admin.js`).
- Customer flow stays simple: buy with email, sign in with email + key, self-serve resend and PC reset.

## Stays with the owner

Payment and payout accounts, rotating tokens and passwords, making the repo private, merging code changes, and anything legal or tax related.
