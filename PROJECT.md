# Poker Club @ The Study: project overview

Read this first. It explains what the project is, how the code is laid out, how it ships, and the
pieces that live **outside this repo** (so you won't find them by reading the code alone).
`CLAUDE.md` is the detailed, file-by-file reference; this page is the map.

## What it is

A home poker group ("Poker Club @ The Study", short "The Study") with a website and a Discord bot:

- **Stats site**: https://www.thepoker.study . Dashboard, nightly recap, Hall of Fame, head-to-head,
  player cards. Reads real poker night results live from a Google Sheet.
- **Discord bot**: slash commands for stats (/player, /recap, /h2h ...), game invites (/game),
  results roles, and a play-money **casino**.
- **Casino** (Discord + site /casino): blackjack, Free Bet, Double Down Madness, Ultimate Texas
  Hold'em, baccarat, roulette, duels, /daily, /beg, jackpot, rakeback, Game of the Week,
  "Players vs the House". Chips are **play money only**, never cashable (real money via a bot breaks Discord ToS).
- **Poker room** (/poker): online no-limit Hold'em for casino chips, host-run, live via Ably.
  Practice tables vs bots (/poker?bots=1) run entirely in the browser with play money.
- **Live tables** (/live): shared blackjack / Free Bet / Double Down Madness / UTH / baccarat table, everyone acts at once.
- **Study Cards** (/shop, /collection): $100 chip packs of cosmetics (titles, pfp borders,
  overall bars, stickers) plus earned "accolades" that can't be bought.
- **Entry page**: a phone page (Google Apps Script) where the host types in each night's results.

```
Google Sheet "Poker Stats"  <──writes──  Entry page (Apps Script, poker-entry/)
        │
        └──read live (public CSV)──>  Site + API on Vercel (poker-dashboard/vercel/)
                                          │        │
                       Upstash Redis <────┘        └────> Discord bot (interactions endpoint)
                     (chips, games, shop)                  Ably (live poker/live/roulette updates)
```

## Code layout

```
CLAUDE.md                 Detailed notes for every file and feature (long; search it)
PROJECT.md                This page
poker-dashboard/
  template.html           SOURCE of the dashboard (built into vercel/index.html)
  build.ps1               Dashboard build (Windows); elsewhere it's plain string replacement, see CLAUDE.md
  src/                    Sources for other pages (recap/hall/h2h/casino/shop/poker) and parts of recap-core.js
  vercel/                 What Vercel deploys. Static pages + api/ functions, no build step
    *.html                Pages (cleanUrls: /recap serves recap.html)
    badge.js/.css         Site bar + sign-in badge injected on every page (add new pages to MENU)
    lateshow.css          The site look ("Late Show"); cosmetics.css, plates.js = cosmetic rendering
    table-kit.js/.css     Shared sounds, cards, chips, felt for every table game
    loot.js               Every cosmetic item, pack odds, accolade list (ES module, browser + API)
    pokergame.js          Poker rules engine (served to the browser; api/_pokergame.js re-exports it)
    recap-core.js         Sheet parsing, stories, Hall of Fame, h2h (browser + API)
    vercel.json           Rewrites, crons, function settings
    api/
      discord.js          Discord interactions + ALL site APIs (/api/casino, /api/shop, /api/poker,
                          /api/live, /api/me, /api/login are rewrites into discord.js?web=...)
      img.js              ALL picture endpoints (recap/card/hall/h2h/wrap/bjcards/...) via rewrites
      roles.js            Results roles, chip rewards, accolades, weekly crons
      invite.js           Game invite headcount (5-minute scheduler)
      avatar.js           Discord pfps
      _*.js               Helpers, one per feature (_blackjack.js, _poker.js, _shop.js, _jackpot.js ...)
poker-entry/              Apps Script entry page (Code.gs, Invite.gs, Index.html, SETUP.md)
```

Two rules that keep the Vercel Hobby plan happy: **don't add new serverless functions** (add a
`web=` case to discord.js or an `fn=` case to img.js instead), and keep picture code inside img.js
(every function stores its own copy of satori + resvg per deployment).

## Build and deploy

- Vercel project **renpokernight**, root directory `poker-dashboard/vercel`, framework none, no build step.
- Connected to this GitHub repo: **merging to `main` deploys production**; every PR gets a preview deploy.
  `ignoreCommand` skips deploys when nothing under `poker-dashboard/vercel` changed.
- Renato merges PRs himself. Keep PRs tidy and code-only.
- Dashboard edits: change `template.html`, then rebuild `vercel/index.html`. Other pages: edit `src/`
  and copy/build into `vercel/` as described in CLAUDE.md. Never hand-edit built files only.
- `thepoker.study` 308s to `www`. The old `renpokernight.vercel.app` redirects pages to www but still
  serves `/api/*` (Discord interactions URL, Apps Script calls, scheduler, old embeds use it).
- Crons (vercel.json, UTC): Monday 16:00 weekly settle (team, Game of the Week, accolades), Wednesday
  16:05 rakeback, Thursday 16:05 midweek post. The casino "day" resets at 16:00 UTC.
- **New or changed Discord slash command**: deploy, then open `/api/discord?setup=1` once to register it.

## Outside pieces (not in this repo)

### Google Sheet "Poker Stats"
- Source of truth for real poker nights. Must stay "Anyone with the link can view" (the site reads
  the public CSV: `.../gviz/tq?tqx=out:csv&sheet=Input`). Sheet ID is in CLAUDE.md.
- **Input** tab, one row per player per night:
  `Event_Date | Game_Type | Player_Name | Cash_In | Buy_In | Cash_Out | Notes | PnL | Win | Quarter`.
  Game_Type is `Cash` or `Tournament`.
- **Never write into columns H:J** (PnL / Win / Quarter). H2, I2, J2 are ARRAYFORMULAs that fill the
  whole column; writing a value below them breaks it with #REF!.
- **Members** tab: name, games played, status (Member / Sometimes / Guest), first join date, Discord ID.
- The sheet is only for home games. Casino chips and the poker room never read or write it for chips.

### Apps Script entry page (`poker-entry/`)
- Bound to the sheet, deployed as a web app (execute as owner, access "Only myself").
  `/entry` on the site redirects to it.
- The live Code.gs holds a private Discord webhook URL: never commit it, and never ask for Code.gs to be
  replaced wholesale. Updating = paste code, Save, Deploy > Manage deployments > New version.
- Gotcha: Google's page server strips `//` even inside template strings. Never put `//` in a template
  string in Index.html; build URLs with `+`.
- After a save it calls the site's `/api/roles` (rewards, roles, accolades) with the `X-Roles-Key` header.

### Vercel environment variables (names only)
`DISCORD_BOT_TOKEN`, `DISCORD_PUBLIC_KEY`, `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET`,
`SESSION_SECRET`, `ROLES_KEY` (shared with Apps Script Script Properties), `KV_REST_API_URL` /
`KV_REST_API_TOKEN` (or `UPSTASH_REDIS_REST_URL` / `_TOKEN`), `ABLY_API_KEY`.
New env vars need a redeploy to take effect. Discord OAuth redirect: `/api/login`.

### Upstash Redis (free tier)
- Holds all chip balances, game state, shop items, poker tables, feed, house books.
- Free tier = 500k commands/month; real use has been ~4k-20k/day, so it's the limit most likely to fill.
  Write lean code: pipeline reads, avoid polling, don't add per-request overhead.
- **Only real games use Redis.** Practice/bot tables run in the browser (localStorage) and make no game API calls.
- Trophy room periods (/trophy) come from weekly snapshots of the ac:n counters (st:snap:<week>, st:qs:<quarter>), so playing a hand costs no extra commands for it.
- Every bet goes through `takeChips()` (atomic Lua check-and-take). Never read a balance and then subtract separately.

### Ably (realtime)
- Pushes updates for the poker room, live tables and site roulette; without it, pages fall back to polling Redis.
- The account is on MAU pricing, which refuses the old `ably` v2 SDK. Use the self-hosted
  `ably.min.js` (`@ably/pubsub-device` 3.1.0). Server REST publishes must send `X-Ably-ClientId`.
- The browser gets limited token requests from the server; the API key never leaves Vercel.

### Discord
- Bot needs Manage Roles (with its role on top) and Send Messages in #casino / #the-table.
- Casino commands work only in #casino, poker commands only in #the-table (`_channels.js`).
- Replies have a 3-second limit: chip commands never wait on Google; slow replies defer automatically.
- QStash schedule hits `/api/invite?refresh=1` every 5 minutes for the invite headcount.

### Limits (all free plans)
Vercel Hobby (60s max function time, 10 GB function storage across kept deployments, Active CPU),
Upstash free (500k commands/month), QStash free. Deployment retention is set short to keep storage down.

## How the owner likes to work

- **Mockups before shipping** bigger features (playable/interactive ones preferred): show options, the owner picks one, then build it.
- Default every view to the **current quarter**. Avoid all-time numbers on player-facing cards.
- Plain, casual, brief wording. No small-caps "eyebrow" labels. `$` and cents on every amount.
- Never show anyone's casino losses publicly (rakeback posts show amounts only).
- Say what was and wasn't verified after a change.
- Decided against: in-app payment settle-up (Venmo is handled by hand). Don't re-suggest it.
