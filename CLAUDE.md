# Ren's Poker Night: project notes for Claude

Stats for a home poker game. Results live in a Google Sheet; a dashboard website reads the sheet live;
a phone entry page (Google Apps Script) writes each night's results into the sheet.

```
Google Sheet ("Poker Stats")  <──writes──  Entry page (Apps Script web app, poker-entry/)
        │
        └──read live (CSV)──>  Dashboard (static HTML on Vercel, poker-dashboard/)
                                https://www.thepoker.study (old https://renpokernight.vercel.app still works)
```

## Where things live

| Piece | Location |
|---|---|
| Data | Google Sheet ID `1YxoWSWgeTRrEiPlm1Ys85s4UsHKxSzpPHEssynXEytM`, shared "Anyone with the link can view" (required for the dashboard) |
| Live dashboard | Vercel project **renpokernight** (personal account `renjrsaturnino-5667`), production URL https://www.thepoker.study (domain bought Nov 25 2026 through Vercel; www is primary, thepoker.study 308s to www; renpokernight.vercel.app redirects every page to www via vercel.json but keeps serving /api/* so the Discord interactions URL, Apps Script calls, the QStash scheduler and old Discord embeds/buttons keep working). Code links use SITE = 'https://www.thepoker.study'; picture footers show the bare thepoker.study. Sign-in cookies + localStorage are per host. Root dir `poker-dashboard/vercel`, static pages + `api/` functions, no build step, framework none. Connected to GitHub repo plsrenren/renpokernight since Oct 20, 2026: merging to main deploys production, PRs get preview deploys. `vercel --prod` from the CLI also works |
| Dashboard snapshot copy | claude.ai artifact https://claude.ai/artifact/LoHQxkyWcDKsdTMdW78zpC (snapshot of the data built in; claude.ai blocks fetches to Google, so it never updates by itself) |
| Entry page | Apps Script bound to the sheet (Extensions → Apps Script). Deployed Oct 21, 2026 (access: Only myself): https://script.google.com/macros/s/AKfycbw0mcMTo7sT94TVOOKg5FHtPml5aVAIBUcRCGNGig-CPvJPpm5DiDLSxDmCdNVOUxWedg/exec . Install steps in `poker-entry/SETUP.md` |
| PKO mockup (review only) | claude.ai artifact https://claude.ai/artifact/PTZadaxo3kkgmx5wEmbr6a |

## Files

```
CLAUDE.md
poker-dashboard/
  template.html        SOURCE of the dashboard. Edit this, never the built files.
  build.ps1            Builds index.html (artifact copy, data snapshot inlined) and vercel/index.html (live-only site)
  index.html           Built: for the claude.ai artifact (old snapshot)
  src/                 Sources for the other pages: recap-src.html, hall-src.html, h2h-src.html (built into vercel/*.html
                       by inlining the logo where __LOGO__ appears) and the parts of recap-core.js:
                       cat core.part.js stories.part.js members.part.js hof.part.js card.part.js > ../vercel/recap-core.js
  vercel/              What Vercel deploys (project root dir). cleanUrls on, so /recap serves recap.html.
    index.html recap.html hall.html h2h.html casino.html shop.html poker.html entry.html (entry = redirect to the Apps Script page; casino.html = copy of src/casino-src.html;
                       shop.html = copy of src/shop-src.html, which is built from the shop mockup CSS and does NOT link lateshow.css)
    trophy.html        Trophy room (Dec 2026, Renato's pick from mockup https://claude.ai/artifact/BwnsPn26npH3vpdEonkWz5, src /mnt/project-files/casino-stats/mock.html):
                       one casino player's page, /trophy = you, /trophy?u=<discord id> = anyone (chip leader names in the lobby link here; Cards menu
                       + badge card link). How and what they play (game mix bar + 6 play-style cards: stakes, doubles/splits, side bets, roulette spread,
                       day job, table talk), NO win rates and NO gendered words (Renato), latest 5 unlocks, showcase of 6 (player picks via POST
                       {a:'show'} -> sh:show, else rarest by owner count) + counts by type, private line only you see (net, bet, rakeback, buffs,
                       next unlock as "a secret <slot>"). Periods This week / Last week / quarter. API api/_trophy.js (GET/POST /api/trophy =
                       vercel.json rewrite into discord.js?web=trophy; ?list=1 = player picker). Periods use SNAPSHOTS, not per-hand counters:
                       st:snap:<week> (uid -> JSON of ac:n counts at the week start, Monday cron snapshotWeek in roles.js ?weekly=1) and
                       st:qs:<quarter>; the first page view of a week with no snapshot at all snapshots EVERYONE (Renato: all start together), a player still missing gets one on their view ("counting since"). New ac:n fields written only when
                       non-zero: sdbl (doubled/split), sside (side bet on), rlsp (roulette spots per spin), duels. Pack pulls logged in sh:new:<id>
                       (last 20, for Latest unlocks; ac:own already has earned dates). Bets from rb:vol:<week>, your net from rb:wk:<week>.
                       Discord /trophy [name|user] [period y|q|wk|lw, default y = this year from st:ys:<year> snapshots; the page also opens on the year] (Dec 4 2026, #casino): embed + 'Open trophy room' link button, picture = /api/trophycard?u=&p=
                       (vercel.json rewrite into img.js fn=trophy, _trophycard.js + trophyCardTree in _late.js) = the PUBLIC view only (no net/bets/stakes amount);
                       traitsOf() in _trophy.js = the page's traits() wording, keep both in step. Needs ?setup=1.
    board.html         The Board (Dec 2026, Renato's pick, mockup https://claude.ai/artifact/1fgkRzQx75seJ6MPrS1bZ6): every casino player as a stock (100.00 each
                       quarter, STOCK in _blackjack.js: one EVAL a $5+ ridden-game hand, fair price = game edge added back + STOCK.skew 0.005 a hand so good play creeps up (Dec 13 2026, Renato; tables got their own per-game INDEX.skew Dec 14 2026: UTH 0.06, BJ/Free/Madness 0.015, baccarat 0, sized to real play); player rides PAY THE PRICE MOVE since Dec 15 2026 (Renato): each hand = slice x (x + RIDE.edge[game] + STOCK.skew), fades the opposite at 95%, RIDE.edge = pure house edge in _ride.js, only $5+ non-throw hands, open rides untouched, no post; keys sk:lp:<q> sk:o:<day> sk:t sk:h:<q>:<id>),
                       Layout B "wide chart" (Dec 15 2026, Renato's pick, mockup https://claude.ai/artifact/M8ZaWCxWDnYG5AWzRGNBN3; replaced layout A): banners beside the title, the list is a row of
                       tiles across the top (#strip, 104px on every tab; desktop fitStrip() fits them to the row + a "+N / ALL n" tile that opens them all over the chart, the picked stock always shown;
                       phones swipe, swipeHint(): fade + gold arrow, "SWIPE FOR N MORE" + dots, one nudge), then chart 540px (480 tablet, 420 phone; fixed, never resizes) + Movers | Wire under it,
                       ticket + rides on the right. Chart opens on WEEK; the week line squeezes quiet hours (gaps > 45 min) like TODAY, one label + divider a day.
                       charts, movers, wire (rd:wire), public Open trades (Dec 14 2026, Renato: rides card tab EVERYONE = every open back/fade with rider, amount, net now, opened; signed out sees only that; from players[].b/f + ix.on, no extra reads), Quick/Advanced Back-Fade ticket ($5-500, 5-50% a hand, no end/session/10/20/40, TP/SL; Quick = no end,
                       7 days without play closes it), quarter close in sweepRides (_ride.js). API GET /api/board = _board.js (rewrite into discord.js?web=board).
                       Free $25 ride (one a week from Thursday payday, backs only, profit kept) is LOCKED 7 days once it sees a hand (Dec 14 2026, Renato: RIDE.lock, lockedUntil() in _ride.js; no Stop, no TP/SL; myRides .lk; pages show 🔒 instead of Stop/Close). Free rides + free pairs also AUTO-CLOSE 7 days after they start (Dec 15 2026, Renato: endAt() in _ride.js = min(last hand + limit, start + RIDE.lock), why 'free7'; free pairs in sweepPairs/checkPairs).
                       Chips in rides (rd:held) count toward chip leaders. Jackpot hand (Renato, Dec 11 2026) = a 4x win: kv() corrects that hand's STOCK move to +2.4% (JACKPOT_STOCK, history entry gets |jp = 💥 on the chart), backers win 4x their slice and faders lose 4x (onHand in _ride.js; replaced the 10% split). Early bird hand (Dec 14 2026, Renato) = a STOCK.early 1x win for the price only (+0.6%, history '|eb', 🐣 on the chart + Discord last-ten; _board.js hist jp 2 = early bird); rides keep the hand's own result. Casino menu in badge.js.
                       Tables (Dec 11 2026, Renato's "ship", mockup = the Board artifact's TABLES tab): index stocks $STUDY (players vs the house, every $5+ ridden-game hand)
                       + $BJ $FREE $MAD $UTH $BAC (own game only), INDEX in _blackjack.js (0.15% a hand + INDEX.edge = house edge + step x variance / 2, simmed flat; one more EVAL
                       a hand; keys ix:lp:<q>, ix:c:<q> daily closes, ix:h:<q> last 3,000 hands). Table rides = PRICE BETS (_tables.js): $5-500, one per table, value = amount x
                       (1 + 5 x price move, fade inverted), wins pay 95%, worth $0 = rugged (sweep ~every 25 min via ix:sw), quarter close settles them; ix:on hash '<id>|<key>'.
                       Titles Index Fund, Team Player, The House Always Wins, Diamond Hands, Paper Hands, Rug Pulled, Bull Run (Monday cron tablesWeek, ix:wk). TABLES|PLAYERS
                       toggle on the page (PLAYERS first + default, localStorage bd:view2); POST /api/casino {a:'ix-ride'|'ix-stop'}; Discord /board market shows $STUDY.
                       Same Quick/Advanced ticket as players (Renato): Advanced = amount, MOVES 2x/5x/10x/20x (in place of per hand; 20x added Dec 13 2026, Renato: pink button, wipe-out price in the summary + on open rides, warning line; wipe-outs ride the existing ix:trg bounds, no extra Redis), no end/session/10/20/40 table hands,
                       TP/SL; those close on the crossing hand via ix:trg (INDEX_LUA HMGETs it, kvHooks.onIndex -> checkTables). Table symbols = the lobby's game rows (VS ♠ ♦ 2× ♣ ♥).
                       Pair trades (Dec 15 2026, Renato's "finish pairs, ship", mockup https://claude.ai/artifact/AvHY9os5WYN5hDJXqpaKDX): PAIRS tab (PLAYERS|TABLES|PAIRS, bd:view2 'r'),
                       back one player + fade another as ONE price bet (_pairs.js): pair price = long price / short price x 100, value = amount x (1 + lev x move), lev 5 Quick / 2-20x Advanced,
                       TP/SL, wins pay 95%, $0 = rugged; one pair a person, never yourself, both on the Board + one of them played in 7 days; closes on Close/TP/SL/$0/7 days neither plays/quarter close.
                       Redis pr:on (rider id -> JSON). No extra Redis a hand: an open pair puts marker field '~pr' = 'pair' in rd:on:<player>, which feedCmds already reads, so onHand -> checkPairs.
                       The weekly free $25 (rd:free:<payday>) works on a player back OR a pair (never tables), locked 7 days, profit only, coupon back if the price never moved.
                       Left list = your pair, home-game rivals (sheet h2h, 3+ nights), hot vs cold, most traded; #pr-<long>-<short> opens one. POST /api/casino {a:'pr-open'|'pr-stop'}.
                       Titles Arbitrage ($250 won, ac:n prwon) + Market Neutral (won while both fell, prneutral).
                       Blue vs Red (Dec 15 2026, Renato's ask, mockup https://claude.ai/artifact/Pjm7hJXY2QprMbU6m74g79): api/_bluered.js. Every casino week (from BVR.start 2026-12-21) the Board's
                       players are snake-drafted by last week's bets (rb:vol) into Team Blue / Team Red (newcomers join the smaller team); team price = average week move of players with
                       10+ $5+ hands (bvr:in), from sk:lp vs the week-start copy bvr:o:<week> ('~q' = its quarter; a week that crosses a quarter adds the old quarter's last price).
                       Card on the PAIRS tab (#bvr, bvr() in board.html): scores, rosters, back YOUR team only, one ride a week ($5-500 or the free coupon, 5x, 95%, rugged at the sweep),
                       settles at the Monday close. Team pot (Dec 16 2026, Renato's pick B, volume without rewarding grinding): BVR.pot 1% of each counting player's week bets (rb:vol, counted up to BVR.potCap $2,500), pot max BVR.potMax $300; only the winning team's pot pays, split by counted bets (potsOf; +1 HGETALL rb:vol per Board read, nothing per hand). rollWeek (Monday cron + sweep fallback, bvr:lock) settles last week: winners' counting players $10 + their pot share (books 'blue vs red') + buff 'bvr' +2 luck,
                       MVP (best mover) buff 'mvp' +3 more (bf:bvr, 5th key of buffReads' MGET), then drafts + one #casino post. POST /api/casino {a:'bvr-open'|'bvr-stop'}. No extra Redis per hand.
                       Discord pairs (Dec 15 2026, mockup E + F): /board long:<name> short:<name> = pair card (pairCard in _board.js: price, both legs, poker night head to head from the sheet copy
                       in memory (homeH2H), who's in it) + Trade / Flip buttons; Trade = private picker (pairButton, ids pr:pick|go|flip|stop|ref) $10-$100 at 5x + the free coupon, then your
                       pair with Close + Refresh (free = 🔒, no Close). The market embed adds '🔀 Most traded pair'. Needs ?setup=1 (new options).
                       Discord /board (Dec 2026, mockup https://claude.ai/artifact/Lo3C1N5UNDdPabMWHGrTXP, #casino, public): empty = market embed, name|user = one stock + Back button (boardCommand in _board.js). Needs ?setup=1.
                       Discord tables (Dec 11 2026, mockup C + D): /board table:<all|bj|fb|mad|uth|bac> = one table (tableCard in _board.js) + 'Back / Fade $X' button -> private picker (tableButton in _tables.js,
                       ids ix:pick|go|stop|ref:<key>): Back / Fade x $10-100 = the site's Quick ticket (5x, no end), then the same private message shows the ride with Close + Refresh.
                       The market embed lists every table under '🏦 Tables'. Needs ?setup=1 (new option).
                       Daily dividend (Dec 12 2026, Renato's "ship", mockup https://claude.ai/artifact/CtTwqJp64zEbboDtC9w62q): _dividend.js, run by sweepRides in the hour after each 16:00 UTC reset
                       (dv:done:<day> SET NX). Top player stock (biggest % up that day, 10+ hands that day) + top table (biggest % up): top stock BACKERS at the reset get 2% of the ride amount (table backers: hidden luck only, no chips, Dec 14 2026 Renato)
                       (free rides too; faders nothing; pair trades LONG the top stock get the same 2% (Dec 15 2026, Renato; shorting it gets nothing); a ride must be open 24h+ before the reset, DIV.late, Dec 14 2026 (was 1h; stopped jump-in sniping)), the player $5; books 'dividend' (not a TEAM perk). HIDDEN luck (Renato: never named
                       anywhere): backers +1 per winner, the player +2, in hash lk:h, used up by the next claimDaily with the hidden dice. No hint line any more: the dividend is ONE line in the daily '☀ Today @ The Study' #casino post (Dec 15 2026, Renato; maybeHustlePost/dailyText in _hustle.js, line from payDividend).
                       rd:done rows {dv:1} (Board history DIVIDEND, lobby Riding note), wire lines, dv:last (Board strip: countdown + today's leaders worked out in the page + yesterday).
    desk.html          The Desk (Dec 15 2026, Renato's pick, mockup https://claude.ai/artifact/K92RZEwykqgxWziAxEnXf2, cosmetics part cut by him): OWNER-ONLY, unlisted, noindex.
                       api/_desk.js (GET/POST /api/desk = vercel.json rewrite into discord.js?web=desk) refuses anyone but OWNER (Renato's Discord id). Who = players or groups
                       (everyone / played this week (sk:t) / away 7+ days / under $250 / last poker night from the sheet); What = extra free ride coupons ($25/50/100, x1-3, use within
                       3/7/14 days; hash cp, api/_coupons.js: a free ride uses the weekly rd:free one first, then the extra coupon ending soonest; one that never moved comes back;
                       myRides .free = next free amount (0 = none) + .freeN), chips (new chips, books 'staff gift', not in the vs-house score/rakeback/titles), luck (one-shot lk).
                       Optional no-ping #casino post, log dk:log (last 50) with Undo (unused coupons, chips up to what they still have, unused luck).
    fund.html          House Fund (Dec 16 2026, mockup https://claude.ai/artifact/7zC3d9LzWt3Sik1FBifgx5; REWORKED Dec 17 2026 to work like a trade, Renato's "looks good, do $25"
                       of the page preview https://claude.ai/artifact/C423CfrPgSYXPEWv8n99hx): players own the house's seat on the Board. api/_fund.js (GET /api/fund = vercel.json rewrite
                       into discord.js?web=fund; POST /api/fund {a:'hf-in'|'hf-out' (amt 'all', early)|'hf-pay' (on)}). LIVE PRICE from the last checkpoint hf:ck {p,u,wk,b,mk,mon}: fund result since
                       then = closed paid player rides/fades + Blue vs Red rides (hf:wk 'rides', booked when they close), liquidations ('liq': table rides (_tables.js) / paid pairs (_pairs.js)
                       at FUND.liq 20% close with $0, the fund keeps them in hf:pos:ix / hf:pos:pr and books what they pay at the sweep), the rakeback slice worked out LIVE (rakeOf: RAKE.fund 25% of
                       rakeSlice over rb:wk/rb:vol, from RAKE.fundFrom 2026-12-21; payRakeback no longer books it, players get rakeFor = 75%) and paid player rides still OPEN at what they're
                       worth now (openMark: rd:act + rd:on, cached 20s). Members get m/(m+FUND.seed $2,000) of it, the house keeps FUND.cut 20% of a win, NO floor since Dec 17 2026 (Renato: members can lose; was 90% of
                       Monday's close), price only stops at FUND.minPx 0.01; hf:p = Monday's close (chart line). Every buy-in / cash out / Monday close makes a new checkpoint (so a buy-in never moves anyone else's value) and books the members'
                       gain since the last one as 'house fund' in hs:wk/hs:all (not in the vs-house score). Global lock hf:lk. LOTS hf:lots id -> [{t,u,c}], hf:m = units: buy in $25+ (no cap since Dec 17 2026, Renato) any
                       time, each lot locked FUND.lock 7 days; cash out any time (unlocked first), early exit = locked lots at max(2%, 10% x time left / 7d) penalty, which raises the price for the
                       members who stay. Page shows lots merged as two rows (Unlocked / Locked). Everyone with chips gets a FUND.start $25 lot once (hf:st; at the Monday close for all bj:bal, or
                       on the first /fund visit), a normal lot, NOT mentioned on the page (Renato); money flow 'fund start'. Profit switch hf:pay: the Monday close pays each lot's profit over
                       cost into chips. rd:held follows fund chips via hf:hd (set on buy/cash out, brought up to value at the close). LUCK is HIDDEN (Renato's picks): bf:hf {ids: {id: most $ held
                       this week less the $25 start}, until}, written at the close and raised on a buy-in; claimDaily rolls fundLuckRoll (_luck.js: 10% chance of -1 per $25, down to -3); only
                       Discord /luck shows a 🏦 line; the old shown 'fund' buff is gone. Page: never shows luck numbers ("a bit less"). Chart points hf:px (fundTick from the sweep every 2h + each
                       close). Monday close fundWeek (roles.js ?weekly=1 + sweepRides fallback, hf:done:<week>): checkpoint, new hf:p, profit payouts, starting lots, luck, hf:hist row, #casino post.
                       fundMigrate (once, hf:v2) moved the old Monday-only hf:in chips into unlocked lots. Board view strip 🏦 FUND link, Casino menu 'House Fund'. No ?setup=1.
    money.html         Money flow (Dec 16 2026, Renato's "ship", mockup https://claude.ai/artifact/VQUjMrMnBNnUBEhjpnD2hb): OWNER-ONLY, unlisted, noindex. Three separate sources
                       (Renato): Day job (/daily), Poker night (night rewards, RSVP, lottery) and the House (tables, Board, rakeback, jackpot paid, perks, staff gifts, /beg,
                       poker free seats, team $25, packs); periods Today / This week / 14 days / All weeks; pies, house-by-day stacked chart, wallets, casino by game,
                       Board open book (from the public GET /api/board), week by week. api/_money.js (GET /api/money = vercel.json rewrite into discord.js?web=money, OWNER only, 60s cache).
                       Data: hs:wk:<week> (house books, unchanged) + mf:wk:<week> (flowCmds in _blackjack.js, players' side: 'day job' + 'day job #', 'payroll trouble',
                       'night rewards', 'rsvp', 'lottery', 'team $25', 'packs' + 'packs #'; NOT in hs:wk so the vs-house score is untouched) + mf:snap (snapFlow from sweepRides in
                       the hour after each reset: the ended day's week-so-far hs + mf + wallet/trade totals, ~6 cmds a day; a day = its row minus the day before). Nothing extra per hand.
    collection.html    Public cosmetics collection (Nov 24 2026, Renato's ask): every cosmetic like the vault, but ones the signed-in player
                       doesn't own are blurred with no name (titles drawn as dots; locked tiles only say WHERE it comes from, never how, by request:
                       From packs / Hall of Fame / Earned in the casino|shop|poker room / at poker night / with /beg, lists in where()); signed out = all blurred. Owned/earned/champs from GET /api/shop; sign-in = /api/login?to=collection. Owner count tag on every tile (Nov 25 2026, same as the /shop loadout tag: count, ONLY YOU, 0 = nobody yet; tap = who has it + who's wearing it) from the owners list /api/shop already returns (sh:cnt cache, no extra reads); blurred tiles show it too, the popup keeps the name hidden. Linked
                       from the /shop loadout ("See your whole collection"). Blur is a look only (loot.js is public). vault-r7q2.html stays
                       unblurred + unlinked for Renato.
    poker.html         Poker room (Nov 2026) = copy of src/poker-src.html. Host-run no-limit Hold'em, one table, 8 seats, casino chips (bj:bal).
                       Server: api/_poker.js (web/IO, /api/poker = vercel.json rewrite into discord.js?web=poker) + api/_pokergame.js (pure rules:
                       betting, side pots, timers via deadline/nextAt + client "tick", host open/pause/close). Table = one JSON in pk:t + version pk:v,
                       saved with a Lua compare-and-set (2 Redis commands per move). Live: Ably (env ABLY_API_KEY, server-side; browser gets token
                       requests limited to poker:table subscribe + poker:chat; capability must be in Ably's sorted form or the mac fails);
                       ably.min.js is self-hosted: @ably/pubsub-device 3.1.0 CDN build (global AblyPubSub.createClient). Nov 25 2026: the account is on MAU pricing, which REFUSES the old `ably` v2 SDK (error 40168), so every page sat on SYNCING and polled Redis; server REST publishes must send X-Ably-ClientId or they get 40161. Without Ably the page polls (never while the tab is hidden; same on /live, Nov 25 2026). Poker/live POSTs run the after-answer title + jackpot checks only when the request put someone in ac:dirty (kvMarks in _blackjack.js), to save Redis commands. Hosts = Renato, admins, pitboss role. Nov 25 2026: ANY Discord server member (isMember) can open the room and host it (T.host = opener {id,name,staff}); if a non-staff opener isn't seated, any member can take the host controls (like /live); a room staff opened stays staff-run. Free seats (cfg.gift / gift action) = staff only (Renato, admins, pitbosses via isHost): server drops cfg.gift from a member's open, the page hides the fields (me.staff). Private games (Nov 30 2026, Renato's ask, mockup https://claude.ai/artifact/5p4f92mcsa3vVepbLYgrzt): for real-money nights settled OFF the site (never wire money in).
                       Staff only (isHost; server refuses cfg.priv from others), Open room form "Private game" card: typed blinds in cents (privBlinds: SB $0.01-500, BB >= SB up to 1,000; Renato's game is usually $0.25/$0.50, the default; private games bet in cents, every amount kept on whole cents by cents() in pokergame.js, pots split to the cent with the odd cent to the first winner; the casino room stays whole dollars) + typed starting stack (privStack $10-$10,000) = cfg.priv (min=max=it, no free seats), quick picks PRIV_BLINDS/PRIV_STACKS; Host panel changes both mid-game (blinds from next hand; stack = new seats + rebuys, action 'pstack').
                       Sit + Rebuy are free (no takeChips), rebuy = the starting stack again, any time, no asking, no limit; leaving/closing pays nothing (s.priv, cashOut skips T._out),
                       no feed/house books/titles/Keyboard Warrior (rec.priv, roomStats skip). Ledger T.led {id:{name,n,in,out}} -> publicView.led (ledgerRows; Ledger button for hosts,
                       your own In/net in the table bar); close = T._ledger posted in #the-table (ledgerText, if Post was ticked) + T.lastLed shown on the closed lobby 12h (Copy ledger). Cash-outs pay after
                       the save and add a "poker room" feed line (NOT feedCmds: no house books/rakeback). Monday cron closes a room idle 3h+.
                       Seat look = mockup style B (nameplate + angled cards; table animations Nov 21: bigger board, cards slide from the dealer seat and flip, dealt cards fly out, bets slide to the pot, pot slides to the winner with count-up, winner spotlight, bets = option D (tight casino-color chip stacks + slanted tag with the move and amount; the seat label hides while its bet is on the felt), pot = gold tag, all-in run out shown slowly via holdView (publicView.runout); all in fxAfter(), timed from a start so re-renders continue them), border/bar wash/sticker from plates.js (sticker .st-stk sits on the cards' corner just above the nameplate's right end, never over the stack); seats never move (Nov 24: a seat without cards holds two invisible .cd.gh stand-ins, its move label sits on that empty card spot, the timer bar is out of the flow); bets drawn in two layers (bl-c chips, then bl-t tags at z 3) so Call/Bet tags sit over any chips or nameplate they hit; title (Nov 24, "lower third") = slanted tab in the title's rarity color, left-aligned under the nameplate (titleOf, .st-ttl), always shown. Action bar (Nov 24): desktop = compact dock, 720px centered, fixed 136px tall in every state. Layout (Nov 20): no table talk; the open room is full browser width Hand log, Rules and Host (hosts only) are buttons at the top right of the table bar, each dropping down a panel (one at a time, stays open through updates, tap outside closes); once seated the table rotates so your seat is at the bottom (seatPos); no phone tab bar on this page (by request), phones fit one screen. Table shape (Nov 23): .felt keeps its aspect ratio at every size (width capped from the window height, centered); above 640px seats/bets/board/dealer button scale with --k = table width / 1000 (fitTable, clamp .6-1.25). Four-color deck (h red, d blue, c green, s black; class su-<suit>), hover a card to zoom it (mouse only). Signed-out visitors watch only (listen-only Ably token via GET /api/poker?token=1). Host extras (Host panel): bomb pot next hand (2/5/10 BB each, skips pre-flop), straddle on/off (mandatory 2x BB by the seat after the BB, 3+ players, acts last pre-flop), nit game (2/5/10 BB, starts with the next hand: last player without a pot win pays everyone, then it ends; new arrivals start as nits; NIT tag on seats). All three can also be set in the Open room form (cfg.straddle/bomb/nit). Free seat (Nov 23, host's gift, no strings): Open room form field + Host panel row set cfg.gift ($10 to max buy-in, 0/blank = off); each person gets one per room opening (T.gifted, cleared on open/close), never at a test table, only Discord server members (isMember in _poker.js: bot checks the guild, a yes cached a day in pk:mem:<id>; site sign-in alone does NOT check membership). Sit {gift:1} skips takeChips, seat s.gift shows a FREE tag, leaving pays the whole stack like any seat. Cost goes to the house books as 'free seat' (hs:all/hs:wk, /house 'Poker free seats'), feed line game 'free seat', open post gets a 🎟️ line. Bots = practice tables only (Nov 24 2026, by request: hosts can no longer add bots to the main room; its Host panel only offers Remove for leftovers): /poker?bots=1 (PRACTICE in the page) = anyone's own table vs 1-7 bots, any time, open room or not, NO sign-in. Runs ENTIRELY IN THE BROWSER (LOCAL in poker.html; Renato: only real games may use Redis): no game /api calls (the only call is the read-only GET /api/shop for loadouts: signed in with Discord, your seat shows your own cosmetics + pfp and your name, via realId(); the local seat id stays "guest"), table + last 300 hands in localStorage pk:guest / pk:guesth, signed out you play as "Hero". Bots wear random pack cosmetics (botLook in poker.html: each slot filled 3 in 4, tier by loot.js ODDS 60/30/8/2, any pack item of that slot+tier; kept per bot id+name in localStorage pk:botlook). PLAY MONEY, free rebuys, nothing counts for anything. The rules live in vercel/pokergame.js (served to the browser; api/_pokergame.js just re-exports it; discord.js + roles.js includeFiles list it; shuffles use crypto.getRandomValues). You run your table (Table panel: add/remove one bot, new-bot level, blinds, bomb, straddle, nit; End practice = close). Hands only run while you're dealt in. openPractice/addBot/botMove/STYLES/LEVELS in pokergame.js: bots play their cards (equity by quick simulation vs pot odds, ~10ms a move), styles Fish/Station/Maniac/Rock/Reg/Shark (name = style + rank, e.g. "Shark Ace"), levels easy/mixed/tough. Beta Tester title (Nov 24 2026, by request): 5 bot games; a game = one practice table opening with 10+ hands, then the page (countGame, signed in only) POSTs /api/poker {a:'practice'} once; _poker.js checks isMember, max one count per 15 min (pk:pc:<id>), HINCRBY ac:n:<id> practice + ac:dirty, checkAccolades stamps a:betatester (note in #casino). The only server call practice makes. Poker room titles (Nov 24 2026, Renato's picks, ACC in loot.js): Keyboard Warrior (first sit at the hosted table: ac:n joined via HSETNX in the sit case), Bomb Squad (win a bomb pot), Straddle Daddy (win a hand you straddled), Nit Tax (the last nit who pays), Run It Back (win run1 + run2), Rabbit Season (25 rabbit hunts), AFK (10 timer folds; engine writes T.rec.afk), Showboat (10 shows after a fold win). roomStats(h) in _poker.js reads each saved hand (not test/practice) and HINCRBYs only on those rare moments + ac:dirty; checkAccolades stamps them (note in #casino). Practice hands in My hands come from localStorage (row tag "bots", tracker table 'The Study Practice'). Preview: https://claude.ai/artifact/JkKhCMuqHYiaqBmLBb2W52 (rebuild: python3 /mnt/project-files/poker-room/practice-bots/build.py). The older test-table code (s.test/s.back/s.free, testTable) stays in the engine for practice seats. Table picks (Nov 23): pre-action boxes while waiting (preAct/runPre: Check/Fold, Check or Call $X (clears if the bet changes), Call any; clear on a new street/hand); $/BB switch in the table bar (chip()/chipText(), localStorage pk:unit, on-table amounts + hand log only); when everyone folds, the winner can Show cards (showCards, muck = do nothing) and anyone dealt in can Rabbit hunt once (rabbitHunt; T.rabbit = the real next board cards, kept secret until asked; publicView canRabbit/rabbit/rabbitBy). Run it twice (7C): when nobody can bet any more, T.rit asks everyone still in (bots answer at once, 70% yes); all yes = runOut(twice) deals a second board (board2) and showdown2 splits every pot in half (odd chip to run 1); shown as option A (ritHTML: shared cards once, the two run-outs stacked beside them, marked 1/2; table + hand replayer); any no or 9s (RIT_MS) = once; vote = POST {a:'rit', yes}. Phone (5B tall table): seats from TALL (one top, three down each side, you at the bottom), bets placed by betPos/PBET so low side seats bet above themselves, pot under the board during a hand, move buttons in a full-width thumb row. Under your cards: hand shorthand (handCode: AKo, AKs, QQ; T = ten) + your position (posOf: BTN SB BB UTG UTG+1 MP HJ CO, counted from the button over players dealt in; heads-up BTN/BB), made hand on a 2nd line after the flop. Sounds: Web Audio only (SND, sounds() diffs each shown table; chips = "clay clack", option B of the sound mockup https://claude.ai/artifact/BB7ou47oEuxNto1XVnLiU3, 2 chips a bet, 5 for 10 BB+, 7 all in, 10 to the pot), on by default, speaker button next to $/BB, localStorage pk:snd.
    (result word, Nov 28 2026, Renato's pick C, mockup https://claude.ai/artifact/KRQ7M2kBbaSqb5q9iaiwgE): on every table game (/casino, /live, Discord blackjack/free bet/madness/UTH/baccarat)
                       only the MAIN bet decides YOU WIN / YOU LOSE / PUSH (word, color, sound); side bets (Push 22, Pot of Gold, War, Match, Trips) never flip it. The word has no amount:
                       the money sits on a card under it (site .result .mc; Discord = a 2nd embed via moneyEmbed() in _blackjack.js; /live .status .mc). Rows come from betRows(g) in
                       _blackjack.js / _uth.js ({ main, rows, net }; publicHand/publicView .money, live s.res.money). Feed, house books, rakeback, GOTW, accolades keep using g.net.
    live.html          Live tables (Nov 2026, shipped PR #97): one shared blackjack / Free Bet / Double Down Madness / UTH / baccarat table at /live (Madness + baccarat Dec 2 2026: Madness = one card each, Hit/Stand/Double +$X like /casino, War = s.side + Match = s.side2 settle on the deal (madSides), a clock with one card hits; baccarat = one coup per round, no decisions, bet -> done at once, s.pick player|banker|tie moved by tapping a spot, coup()/payout() from _baccarat.js; colors mad #ff9f5a, bac #6fd6e8), opened by ANY Discord
                       server member (isMember); host controls = the opener + Renato/admins/pitbosses, or any member once the opener leaves.
                       Pacing = Renato's pick B "everyone at once": bet clock starts with the first bet (deal early when all seated are in), then all
                       players act together on their own clocks against the same dealer; UTH goes street by street. Server: api/_live.js (web/IO,
                       /api/live = vercel.json rewrite into discord.js?web=live, Ably channel live:table) + api/_livegame.js (pure rules; hands are settled
                       by the solo games' own settle() from _blackjack.js/_uth.js). Table = lt:t + lt:v, same Lua compare-and-set as the poker room.
                       Chips never sit on the table: bets/paid doubles/splits/UTH play bets are takeChips'd first (refunded if refused), payouts after
                       the save, each hand through feedCmds (feed, house books, rakeback, jackpot, accolades). 5 seats, 5 idle rounds stands you up.
                       Game picked with cards, not a dropdown (gameCards(): open form = big cards with the rule line; Host panel = small cards, only clickable between rounds). Game switch made obvious (Nov 26 2026, Renato's ask): each game has a color (--gc: bj gold, fb pink, uth lilac) on the bar tag, the game's name printed on the felt above the rule line, and the Host picker (PLAYING tag on the game on now, stays bright mid-round; SWITCHING… while the change is sent); every viewer gets a 3.2s "Now playing X / was Y" banner over the felt (switchHTML, timed from swAt so redraws carry it) + the turn chime; setGame in _livegame.js clears the finished round's cards (and unlocks seats so a close/leave can't refund a paid bet). Seats = poker room look (pfp in border, bar wash, sticker, title tab via plates.js). Game of the Week (Nov 30 2026): publicView.fg = this week's featured game if it's a live one (date math); page shows a ★ GAME OF THE WEEK tag in the bar and on its game card; the open form preselects it. Casino lobby has a Live Tables line. Discord /live (Nov 25 2026, by request: info only, no playing in Discord) = liveCommand() in _live.js: one GET of lt:t, never saves; embed with game, state, bets, who's seated, open seats, host + link button (Take a seat / Watch / Open a table); a table due to auto-close shows as closed; #casino only (_channels.js). Needs ?setup=1.
                       Preview build: /mnt/project-files/live-tables/preview/ (node plugin.mjs && python3 build.py).
    badge.js/.css      Site bar + sign-in badge (Nov 25 2026, Renato's picks: badge B "seat plate", header B "slim site bar", links "1 Menus").
                       badge.js (script tag on index/recap/hall/h2h/casino/shop/poker/live/collection) injects <header class="sbar"> at the very top of
                       every page: logo + THE STUDY (links home), three dropdown menus from MENU (Stats: Dashboard/Recap/Hall of Fame/Head to head;
                       Casino: Lobby/Poker room/Live tables; Cards: Shop & loadout/Collection/Trophy room (moved from Casino Dec 5 2026, Renato); the menu name links to the first page (Stats = /, Casino = /casino, Cards = /shop; Nov 26 2026), hover or tap the caret for the list, current group gold), then the badge
                       (<div id="sb">). Pages no longer carry their own logo/back links/"me" corners. Phones: menus become a caret sheet listing every
                       page; no bottom tab bar on any page (removed Nov 25 2026, Renato's call). Dashboard h1 breaks as
                       "Poker Club / @ The Study" (span.nb nowrap). Add a page = add it to MENU. No flash on load (Nov 25 2026): every page links badge.css + lateshow/cosmetics/plates/table-kit CSS in <head> (they used to sit at the end of <body>, so pages painted unstyled first), and badge.css holds the bar's 54px spot (html:not(.has-sbar) body::before) until badge.js draws it. New pages: put stylesheets in <head>. Badge: signed out = Discord SIGN IN tag
                       (/api/login?to=<page>, login returns to any page); signed in = poker-room nameplate (pfp + border, bar wash, name + chips,
                       sticker; phones = face + chips) + hover/tap card (chips + stack rank, quarter net/nights/place, title, cosmetics X/Y like
                       /collection, links, sign out). GET /api/me (vercel.json rewrite into discord.js?web=me, api/_me.js, one loadout() pipeline +
                       cached sheet). Readable cookie cas_in=1 (set at login and by /api/me, cleared on logout) means signed-out visitors make NO call
                       (no marker = ask once a week); answer cached 2 min in localStorage sb:me. Casino/shop/poker/live push balances via window.SB.bal(n). Chips in open Board trades (Dec 16 2026, Renato's pick "two-tone bar", mockup https://claude.ai/artifact/NkEWfpAvf44WxEST8bfqNL): rd:held (rides, table rides, pairs, Blue vs Red; paid amounts, free ones left out) is added to the shown chips on the badge plate + card and the lobby 'Your chips' card, with a bar green = to play / gold = in trades (lobby: tap for the list, player rides by name, the rest as 'Table rides, pairs + team'); /api/me held = one more HGET in its buff pipeline, lobby me.held from boardFrom (rows now carry held); /chips adds a 🟩🟨 bar + split line for you. Game table bars still show only chips to play.
    table-kit.js/.css  Shared table kit (Nov 24 2026, Renato's pick: every table looks + sounds the same). Plain script -> window.TK, loaded by
                       poker.html, casino.html and live.html before their own script: Web Audio sounds (SND card/flip/chips "clay clack"/check knock/
                       fold/turn/win/pot/lose/push), ONE mute setting for all tables (localStorage tk:snd, falls back to the old pk:snd; on by default;
                       sounds before the first tap are skipped), sndButton(), chips(amount) stacks ($1 white, $5 red, $25 green, $100 black, $500 purple),
                       chipColor(v) (casino bet pickers), card()/deal()/flipTo(). CSS: --tk-felt1/2 green felt, four-color deck colors, card back, .tk-stk.
                       Casino tables now use the four-color deck, a chip stack + amount tag for the bet, full sounds; live tables the same green felt,
                       cards slide from a shoe face down and turn over (CSS deal/turn keyframes, --fx/--fy aimed by aimCards()), sounds via animationstart. Jackpot (Nov 26 2026): SND.jackpot/jpOther/tick + jpCard/jpBanner/chipBurst/flyChips (.tk-jp* CSS).
                       Side bet symbols (Dec 4 2026, Renato's pick A gold line, mockup https://claude.ai/artifact/9iawxHg1JybPx57eStCRyK): K.sideIcon(bst|p22|pog|war|match|trips) = inline SVG;
                       /casino + /live show it instead of the side bet's name on bet spots (+ corner badge once chips are on), result rows, seat tags, Full rules headings; name kept in title/aria-label. Baccarat picks stay words.
                       Change a sound/color here, not in a page. Discord table pictures (_bjcards.js) match it by hand: SUITC four-color deck, flat felt
                       #1f4433 + purple rail (FELT; a gradient made PNGs ~4x bigger), chip stacks + $ tag on bets (chipStacks/betTag). Keep both in step.
    pokerhands.js      Poker room hand histories in the browser (Nov 23 2026, picked options A + B): My hands button (table bar + closed-room lobby) opens an
                       overlay with your sessions (runs of hands < 2h apart), hand list, a replayer on a small felt and Download for trackers
                       (PokerStars-style text: PokerTracker/HM3/GTO Wizard/Hand2Note) or easy read. Engine writes T.rec per hand (events listed at the top of
                       _pokergame.js), flushed to T._hands at the next hand/close; _poker.js saves pk:h:<hid> + pk:hp:<id> zset, 90 days, bots skipped.
                       GET /api/poker?hands=1[&from=ms] returns only your own hole cards + cards shown to the table. Playable preview: https://claude.ai/artifact/R6KfShPGXqfF6wd7keCj9Y
                       (rebuild: python3 /mnt/project-files/poker-room/hand-history/try/build.py)
    ably.min.js        Ably browser library @ably/pubsub-device 3.1.0 (Apache 2.0), served for /poker and /live (loaded as /ably.min.js?v=3)
    loot.js            Study Cards items (202 in play; 34 pack stickers after Gemini set 1 (Sunglasses, The Nuts, Diamond, Cocktail, Donkey, Slow Roll, Chop Pot) was added Nov 24 2026 (sticker = name in SLOTS.Sticker + SVG in STICKERS, nothing else; brief in /mnt/project-files/stickers-brief/); 36 pfp borders after the 9 Gemini frames were added Nov 20 2026 (overlay art = FX/UNDER svgs in loot.js, drawn on Discord with resvg in borderBox); 27 stickers after Rivered, Tilted, Last Call, Snowed In were added Nov 19 2026; t:bubble-boy retired Nov 2026 for the earned poker title: titles, pfp borders, overall bars, stickers; RETIRED ids stay in BY_ID but leave packs/loadout/cards, owners get the dupe refund once via loadout()), odds 60/30/8/2 (55/30/11/4 before Nov 26 2026), duplicate refunds, pack designs,
                       Champion borders (CHAMP, champItem, championsFrom: ids c:<ovr|cash|tour>:<Q4-2026|2026>, earned from the sheet for every finished quarter/year,
                       never stored or sold; equip checks champsFor() in _shop.js; slanted date tab + icon, year versions get a foil sheen on the site),
                       border decorations (DECO), sticker SVGs, and LOOK (simplified looks for the Discord images). ES module used by the
                       browser (/shop, dashboard card) and the API. Item ids are slot letter + key, e.g. t:coin-flip-merchant, b:btn, o:sunset, s:shark
    cosmetics.css      Border/bar/sticker/title CSS for the dashboard player card and /shop (champion borders .cb-champ-*) (.cbw.cb-<key>, .cbar-<key>, .cos-stk, .cos-ttl); every selector starts with html
    lateshow.css       "Late Show" look (Nov 2026), linked last on every page; every selector is prefixed with html so it beats
                       the page's own <style> (which sits in <body>)
                       Page frame (Nov 25 2026): html body:not(.room) .wrap = 1240px max, 24px sides (16 on phones), title h1.pg-h1 / .brand h1
                       56px, so every page's title sits in the same spot (shop.html copies the rule; collection now links lateshow.css).
                       Money: cents on every amount, site + Discord ($12,480.50); only chart axes stay whole dollars.
    recap-core.js      Shared logic (browser + API): parsing, recap stories, Hall of Fame, player cards, h2h, quarter wrap
    api/               Serverless functions: recap/card/hall/h2h/wrap (PNG cards via satori + resvg, all drawn by _late.js = Late Show design),
                       h2h card wears both players' Study Cards loadouts (Nov 24 2026, Renato's pick D = the /poker seat look: border + outer-corner sticker, dark nameplate with the overall bar washing in, title as a slanted tab; every piece in a fixed-size slot so nothing moves; _h2h.js HMGETs sh:eq) and a one-line blurb under the header (h2hBlurb in _late.js: "X has the edge here, but Y wins the cash games (6–3)", rules use cash vs tournament splits, fixed 2-line band),
                       ALL picture endpoints (recap/card/hall/h2h/wrap/bjcards/seats/roulette) are ONE function, api/img.js, reached by vercel.json rewrites
                       (/api/recap -> /api/img?fn=recap); the code sits in _recap.js _card.js _hall.js _h2h.js _wrap.js _bjcards.js _seatsimg.js _wheel.js.
                       Why (Nov 20 2026): every deployment stores each function with its own satori+resvg copy; 203 deployments hit 75% of Hobby's
                       10 GB Function Storage. Don't add new picture functions: add a case to img.js. vercel.json ignoreCommand skips deploys when
                       nothing under poker-dashboard/vercel changed (entry-page-only PRs don't deploy). avatar (Discord pfps/banners; &anim=1 = animated GIF pfp, used only on player cards),
                       discord (slash commands endpoint; ?setup=1 registers commands), invite (who reacted to the latest /game invite; ?why=1 = the last Discord rate limit the bot hit + Discord's reason (scope/retry/bucket/cloudflare, Redis dc:limit 7 days, saved by noteLimit in _tourney.js; dc() gives up instead of waiting >3s so the reason gets saved; readReacts() pauses when Discord's 5-reads reaction batch is used up and retries 429s, since an invite with 6+ emoji types failed every check, Dec 4 2026; invite.js maxDuration 40); ?refresh=1 = the 5-minute scheduler's headcount redraw, the ONLY caller since Nov 25 2026 (not on every command any more); tv:last expires at the end of game day (gameDayEnd), so no invite out = 1 Redis command per check; /game type:Tournament|Cash replaced /tourney + /cash on Nov 21 2026, old names still answered),
                       roles (results roles + chip rewards; trusts a POSTed sheet only with header X-Roles-Key = env ROLES_KEY, which Invite.gs reads from
                       Script Properties; otherwise reads Google's copy), _tourney.js/_roles.js/_discord.js helpers, _assets/ fonts + logo
                       blackjack: _blackjack.js (/daily /blackjack /freebet /chips; splits up to 6 hands (MAX_HANDS) in both games; Buster side bet on classic /blackjack (Dec 2 2026, Renato's ship, mockup https://claude.ai/artifact/ShiUF61817784EFHJAe8t4): g.bst max 25 (MAX_SIDE), pays when the dealer busts by the cards in the busted hand BUSTER 3:1 4:2 5:10 6:60 7:250 8+:1000 (busterOdds), loses to a dealer blackjack, the dealer always plays out when it's down; ~3.7% edge on the fresh single deck (300M sim, play doesn't move it); site spot 'bst', Discord option buster:; Trilux side bet on classic /blackjack (Dec 6 2026, Renato's pick): g.tlx, your 2 cards + dealer up card, straight flush 16:1, trips/straight/flush 10:1 (TRILUX, trilux()), paid on the deal like Madness sides (g.sides.tlx + g.sidePay), 3.33% edge exact on one deck; site spot 'tlx' (side, Buster = side2), Discord option trilux:; LIMITS since Dec 6 2026 (Renato): main bets $1-$2,000 (MAX_BET, live tables too), every blackjack side bet $0-$100 (MAX_SIDE, MAX_PUSH22); UTH ante/Trips stay $100, roulette $1,000 a spin; /freebet = mode 'free' on the same hand code:
                       free double hard 9-11, free split any pair but 10s, dealer hits soft 17, dealer 22 pushes, Push 22 side bet 12:1 (11:1 before Nov 25 2026) (g.side, max 25), hand.free = house money;
                       Pot of Gold side bet on /freebet (Nov 26 2026, g.pog max 25 = MAX_SIDE): pays by free doubles/splits taken (g.fb) 3/12/30/60/100/300/1000 (POG), loses on a dealer blackjack, ~3.4% edge;
                       /madness = Double Down Madness (mode 'mad', site #madness, cas:cur mad, feed/house game 'madness'): ONE player card, dealer peeks, hit or double the WHOLE bet any number of times
                       (h.doubles), first-card ace gets one card, no splits, suited BJ 2:1 else 3:2, dealer hits soft 17, dealer 22 pushes, ~0.8% edge. Side bets paid at the deal (g.sidePay, madSides):
                       War (your card beats the up card 1:1, tie gives back half, ~3.7%) + Match (12/4/1 suited pair/pair/suit, ~3.9%). Free Bet + Madness deal from a 6-deck shoe (freshDeck(6); single deck
                       favors players at Madness). Titles Certified Madman (250 madness hands) + Absolute Madlad (win a hand doubled 3+ times, ac:n madlad from handStats). Mockup https://claude.ai/artifact/QYkyUou8gUAz8EFrpvgzzu;
                       site table #freebet (cas:cur fb), feed game name "free bet"; play chips in Upstash Redis via KV_REST_API_URL/TOKEN; daily resets once a day at 16:00 UTC, not 24h after the last claim; first claim from Thursday 16:00 UTC on ("payday", PAYDAY/paydayStart, moved off Monday Nov 28 2026) pays WEEKLY_CLAIM $100, the rest DAILY $50, no separate welcome bonus; PAY ENVELOPE since Dec 8 2026 (Renato's pick, mockup https://claude.ai/artifact/SkN1JQMm7Kuyzw2mmuoojv): every claim rolls rollEnvelope() (ENVELOPES thin $35-49 45% / pay $50-60 38% / bonus $70-85 11% (added Dec 15 2026, Renato: boost to the upside; oddsFor in _luck.js pays at least the old average at every luck) / fat $100 5% / golden $250 1%, then CRITS time and a half x1.5 7.5% (Dec 15 2026, Renato) / double time x2 5% / triple time x3 1%; avg $61.82, was $59.73 before time and a half), payday = roll x2 (WEEKLY_CLAIM now only marks payday), buffs multiply that, banked days stay flat DAILY; reply order event line, envelope, buffs, back pay, ### Total (no amounts in DAILY_LINES/WEEKLY_LINES); the site shows no amount before opening (dailyFrom: payday/back, no amt); lobby Day job card (Dec 8 2026, Renato's pick) = envStack() in casino.html: dark purple + gold envelope with a chip seal, one envelope per day waiting + pink count, gold 'Tap to open' tag, PAYDAY/BACK PAY tags, buffs folded into one tap-to-open bar (hidden on the countdown); replies pick a random funny line (DAILY_LINES/WEEKLY_LINES, extra BROKE_LINES/RICH_LINES by balance, CLAIMED_LINES when already claimed; {P} = random other bj:name player as a non-pinging @, read by HKEYS in the claim's first pipeline, Discord only): /daily = pay from your day job, never the casino giving you chips (Renato, Nov 25 2026)); stacking (Nov 30 2026, mockup https://claude.ai/artifact/8uVxudMt91i8a785YehcHF): skipped days wait, up to BANK_MAX 2 on top of today (bankedDays() from bj:last, days from BANK_FROM Dec 1 2026 only), each banked day a flat DAILY (no buffs/payday), counts toward Clocked In; reply adds a BACKPAY_LINES line + "Back pay Sat + Sun" row, lobby day job shows pips),
                       names (Nov 26 2026): bj:name = shown name. Linked players (Members Discord ID) = sheet name, others = server nick > display name.
                       Chip commands on a cold start have no sheet copy, so whoIs marks the name a guess and nameCmd() saves it with HSETNX (never
                       overwrites); site sessions get the sheet name from sheet.peek() (memory only). Lobby board/feed + /chips + owner lists swap in
                       sheet names as shown; the lobby's fixNames() HSETs any stored Discord name of a linked player back (only when one is off).
                       bjcards (table picture under each hand)
                       pictures: _attach.js draws the bjcards/roulette picture inside the discord.js reply and uploads it as attachment://table.png
                       (multipart), so Discord doesn't fetch it afterwards; falls back to the /api/bjcards link if drawing runs past ~1.8s.
                       Late replies (Nov 22 2026): if a casino reply isn't ready ~2.4s after Discord sent the tap (timed from the interaction id, so cold
                       starts count), discord.js inTime() defers (6/5) and finishLate() edits/follows up through the webhook. Blackjack + UTH buttons
                       carry the hand step (bj|uth:<act>:<id>:<step>): an older step changes nothing and redraws the table; Play again twice re-shows
                       the hand it already dealt (g.next) instead of charging another. Same idea in /duel (stale taps redraw, one rematch
                       per duel via d.next) and packs (Open another = sh:a:<pack id>, p.next; repeat flips redraw). Baccarat + roulette taps are bets
                       by design (each tap = a new hand/chip), covered only by the late-reply defer. Game code keeps
                       building the link URLs as before; discord.js POST wraps casino replies with withPicture(), roulette's spin edit uses attachPicture()
                       duel: _duel.js (/duel rock paper scissors or high card for the same chips; high card picture = bjcards?m=duel; both stakes taken in one Lua step;
                       RPS: "Call it off" refunds both after 3 min, sweepDuels refunds duels stuck 30+ min (run on /duel and /daily, du:live hash))
                       uth: _uth.js (/uth Ultimate Texas Hold'em vs the dealer for the same chips; no 3x pre-flop bet (only 4x or check), by request; table picture = bjcards?m=uth)
                       threecard: _threecard.js (Dec 15 2026, Renato's ship, mockup https://claude.ai/artifact/SwFCGAXgC4DZFGysGNMzn3): /threecard ante pairplus + site /casino#threecard (cas:cur tc,
                       POST {a:'tc'|'tc-act'}), feed/house game 'three card'. Ante $1-100, Play = ante again or Fold; you can only deal with Ante x2 + Pair Plus (Renato): the Play bet is
                       held at the deal (g.held), a fold gives it back. Dealer qualifies Q-high (else Ante 1:1, Play push), Ante bonus straight 1 / trips 4 / SF 5 (paid whenever you Play),
                       Pair Plus $0-100 Vegas table 1/4/6/30/40 (2.32%), paid even on a fold; Ante+Play 3.37% of the ante with Q-6-4 play (exact). One fresh deck a hand. Picture bjcards?m=tcp
                       (uth() with no board). 6 Card Bonus (same day, Renato's ask): g.six $0-100 (MAX_SIX, Discord option sixcard:, site spot side2 key 'six', K.sideIcon('six')), your 3 + the
                       dealer's 3 best five (six() in _threecard.js), royal 1000 / SF 200 / quads 100 / FH 25 / flush 15 / straight 10 / trips 7 = 4.48% exact (Vegas FH 20 = 8.56%), paid even on a fold.
                       Side bets (Pair Plus, 6 Card Bonus) are never part of the main win/lose word. Titles Three's Company (250 hands) + Mini Royal (dealt A-K-Q suited, ac:n miniroyal). NOT on /live (Renato).
                       Ridden game on the Board (Dec 15 2026, Renato): stock x = main result / ante (fold -1), STOCK.edge 0.0513 + table $3CP (INDEX key tc, edge 0.0455, skew 0.015), both solved
                       exactly over every deal; Discord Back button + riding tag. In the GOTW rotation (after roulette, from the week of Jan 4 2027) and the Side Hustle draw (from the 2026-12-16 day,
                       hustleEvTc, missions w5/pp3/str/six/run3). Needs ?setup=1.
                       Game of the Week: _featured.js (Nov 26 2026, Renato's pick, mockup https://claude.ai/artifact/WzSVBFfwQPHRjNk2CA4aov): one house game featured per casino week
                       (Mon 16:00 UTC), rotation blackjack > UTH > free bet > baccarat > roulette (week of Nov 23 2026 = roulette); from the week of Dec 21 2026 (NEW_ANCHOR) the six-game list adds three card after roulette (first Jan 4 2027), older weeks keep the five-game math. Featured losing hands put GOTW.cut 4% in the jackpot
                       (jackpotCmds; double drop odds come with it). gw:<week>/gw:n:<week> = net/hands per player (featuredCmds via feedCmds, 1 EVAL). Monday cron (roles.js ?weekly=1)
                       awardWeek(): Headliner (top PEAK net of the week = gw:pk:<week>, Nov 28 2026; 20+ hands by week end; ac:n gwwin) + VIP runs (gwrun/gwbest, gw:run) + one #casino kickoff post. Punch card (Dec 2026, Renato's pick, mockup https://claude.ai/artifact/9Na4SeGankZDn5EYHZPHpH): 7 holes, ONE A casino DAY (Dec 14 2026, Renato: the 4-hole card ran out too fast): the day's hole lands on a secret random $5+ featured hand 1-25 (punchAt = sha256 of id + day + KV token; gw:p:<week> field '<id>:<MM-DD>', punchDay), one secret random hole a week (bigHole = sha256 of id + week + KV token) always pays PUNCH.big $25, the rest a random prize $2-$25 (PUNCH.prizes, avg $4.75) inside the same count EVAL (gw:p:<week> hands, gw:pc:<week> "8s,3" prizes, s = scratched; books 'punch card' = a team perk); every punch arrives SCRATCHED the moment it's earned (Renato, Dec 1 2026: no tap-to-scratch): site = the line under the table says 'Punch N! +$X' (game answers carry {punch}), Discord = a private (ephemeral, flags 64) follow-up only the player sees, prize behind a spoiler (punchNote in _featured.js, punchSink in discord.js; retries while Discord registers the reply); lobby banner punch row shows won holes (silver tap = POST {a:'scratch'} only for old unscratched ones). Thursday 16:05 UTC cron (/api/roles?midweek=1, Nov 28 2026) = midweekPost(): one #casino race post (top 3 peaks above $0, who has 5-19 hands, jackpot), once via gw:mid:<week>, refused before Thursday. Titles: VIP (20+ featured hands 4 weeks running),
                       Comped (jackpot on a featured hand, gwjack in the jackpot Lua), Headliner (win a week), Floor Favorite (win 3 weeks); 'Player of the Week' was renamed before anyone won it. Lobby banner + race (state() reads gw), FEATURED tags,
                       table line; Discord featured replies get a '⭐ Game of the Week' footer (featuredTag in discord.js), no jackpot talk in replies.
                       roulette: _roulette.js (/roulette shared 30s table; the opening call stays awake to spin, so discord.js maxDuration is 60; a table that never spun
                       is spun by the next tap, New round or /roulette for up to a day) + roulette.js (wheel picture)
                       site roulette (Nov 26 2026): /casino#roulette plays the SAME #casino table (rouletteWeb): GET /api/casino?ro=1&ch= = one GET of ro:cur:<channel>
                       (copy of the newest table) + balance. Live (Nov 28 2026, to save Redis): every open/bet/spin is pushed through Ably channel roulette:table (announce() in _roulette.js, api/_ably.js helpers; token = GET ?ro=1&token=1, signed in only, listen-only); the page polls only on open, once after a spin, 6s after a round's end with no spin (rescue), every 2 min, or 2.5s/9s while Ably is down; never hidden; POST ro-open (bot posts the table in #casino, site request waits 30s and spins)
                       / ro-bet (any amount, Discord message redrawn with '(site)'); t.msg = interaction webhook token or bot message id; a watcher spins a table whose opener died
                       baccarat: _baccarat.js (/baccarat Player/Banker/Tie; picture = bjcards?m=bac)
                       seats: _seats.js (/seats random seat order from the latest invite's reactions) + seats.js (table picture)
                       info: _info.js (/info posts the 4-card welcome post (links, Start here, Get chips, Play) as a normal bot message in that channel, for #info + pin; running it again in that channel edits the same post (id in Redis info:msg:<channel>), so wording changes = edit _info.js, deploy, /info; pitbosses/Renato/admins only)
                       channels: _channels.js (casino commands only in #casino, poker commands only in #the-table, matched by channel name; wrong channel = ephemeral "lives in #x" hint; /fish /donkey anywhere; no such channel = allowed anywhere)
                       casino: _casino.js (site /casino page: Discord sign-in + blackjack/UTH/baccarat/daily with the same bj:bal chips;
                       /api/login and /api/casino are vercel.json rewrites into discord.js?web=, so no extra function. Env DISCORD_CLIENT_SECRET,
                       redirect https://renpokernight.vercel.app/api/login in the Developer Portal. Game rules stay in the _game.js files, shared)
                       lobby (Nov 26 2026, Renato's pick "Players Club", mockup https://claude.ai/artifact/VmLVzYfsNxrQ5Eqvtg7mbs): signed in = you card on the left (chips + rank, day job,
                       rakeback, lottery tickets (opens the full lottery panel), Cosmetics X/Y -> /collection (count from badge.js's sb:me event, no call),
                       next casino title from ac:n via nextAccolade() in _accolades.js) + right: Deal again (last table + bet, localStorage cas.lastg), open now
                       (jackpot / poker room / live table: lt:t + pk:t read in the same lobby pipeline via liveSummary()/roomSummary(), no /api/live call),
                       your own table rows (who played each game in the last 10 min = from the feed), leaders, feed, earn. No graph, no coming-soon or Discord-only rows (by request)
                       betting on /casino AND /live = chip rack (Nov 25 2026, Renato's pick A, mockup https://claude.ai/artifact/QqDkkQ1LHVgNUYHy6Cs8xC): tap a spot on the felt (Bet / Push 22 / Ante / Trips; baccarat Player/Tie/Banker), tap $1-$500 chips to ADD, Undo / Clear / 2x, Deal (solo) or Bet (live) on the RIGHT; the bet stays for the next hand. Bet/raise buttons sit on the right everywhere (UTH Check|Fold left, Bet right), like the poker room. Keep both pages in step. /live dock buttons = the /casino buttons (Nov 26 2026, Renato's ask): same slanted .cbtn + btn() helper, Hit gold / Stand pink / Double + Split dark (green .free when free), no amount lines under them; UTH = two wide buttons Check|Fold + 'Bet 4x $X' gold; rack Undo/Clear/2x dark + gold main button; tapped button stays lit (pressed) while the server answers. Only difference: live's main rack button says 'Bet $X' (locks you in; the clock deals), solo says 'Deal $X'
                       rewards: _rewards.js (casino chips for real nights: RSVP/showed up/places/bad beat (on top of consolation)/consolation/PKO/Heater/cold streak/comeback/giant killer/rebuy grit/bring a friend ("brought by X" note on a first-timer)/quarter champ/most improved; listed in the casino lobby (folded bar, 3 groups) via REWARD_LIST; cas:feed (300 kept) gets bj/uth/baccarat hands, roulette spins, duels, daily claims, rewards, and the lobby rolls a player's run of hands in one game (gaps under 10 min) into one "session line" (groupFeed in _casino.js); amounts in R, only nights from REWARDS_START; run by api/roles.js after each entry-page save, then posts a plain-text "who got what" note in the #casino Discord channel (channel id cached in rw:chan; bot needs Send Messages there);
                       recomputed from the sheet and diffed against rw:paid, so re-saves pay only the difference; a night missing from the sheet entirely is never clawed back. Not in the recap post, by request)
                       shop: _shop.js (Study Cards: /pack $100 for 3 cosmetics, tear + flip buttons, third card Uncommon+, duplicates refund chips;
                       /loadout (ephemeral menus) and /tip user amount note (moves bj:bal chips, atomic Lua script). Every game takes bets with takeChips() (DEBIT Lua in _blackjack.js: check + take in one step);
                       never read the balance and then HINCRBYFLOAT a bet separately. Chip slash commands use the in-memory sheet copy, never wait on Google (3s limit). Keys sh:own:<id>, sh:eq, sh:packs, sh:pk:<pack> (7 days), sh:open:<id> (packs with face-down cards). Cards land in sh:own at purchase but stay out of loadout/menus/equip until flipped (hiddenCards); /shop resumes a half-open pack (POST {a:reveal}).
                       Owner counts (Nov 23 2026, option A): each /shop loadout tile has a corner tag with how many people own it (gold ONLY YOU when just you); tap = who has it + who's wearing it; Sort Rarity/Fewest owners (localStorage study-own-sort). ownersAll() in _shop.js scans sh:own + ac:own of everyone in bj:bal/sh:packs + champions from the sheet, cached in sh:cnt 5 min, cleared on pack buy; GET /api/shop returns it as owners (signed in only).
                       Site /shop talks to /api/shop = vercel.json rewrite into discord.js?web=shop (shopWeb); /api/login?to=shop returns to /shop.
                       Pack + card images = bjcards?m=pack|cards (_shopimg.js); equipped items drawn on /player (_late.js) and the dashboard card)
                       house books + rakeback: every house-game hand (blackjack, free bet, UTH, baccarat, roulette) goes through feedCmds(me, game, net, wager), which also
                       counts hs:all / hs:wk:<week> (house win per game) and rb:wk:<week> (player net) + rb:vol:<week> (player total bet). Weekly-key EXPIREs go out once per warm instance (expOnce/expFirst in _blackjack.js; GOTW count EVAL gets keep 0 after that) and the Monday cron re-sets last week's (Dec 3 2026: Upstash bills every redis.call inside a script too, so bundling into Lua saves nothing). <week> = Monday's date, weeks start Monday 16:00 UTC.
                       _rakeback.js pays last week once (rb:done:<week>): 10% of net loss + 0.25% of all bets, NO cap since Dec 3 2026 (was $250; paid weeks topped up once by rakeUncap, key rb:uncap) (RAKE in _blackjack.js), then posts amounts only in #casino
                       (never show anyone's losses, by request). Run by the Vercel cron Wednesdays 16:05 UTC -> /api/roles?rakeback=1 (moved off Monday Nov 28 2026; payRakeback refuses before Wednesday's reset; Monday's teamWeek counts the unpaid rakeback via owedFrom). Monday 16:00 UTC cron = /api/roles?weekly=1 (team, GOTW, weekly accolades, poker sweep). Lobby + /chips show "rakeback so far". /earn = public "how to earn chips" (amounts from REWARD_LIST, FIRST_CLAIM/DAILY, TICKET). /house = public
                       "Players vs the House" (Nov 27 2026, was staff-only books): anyone, #casino only, see team below. New house games must pass the wager to feedCmds
                       team vs the house: _team.js (Nov 27 2026, Renato's picks, mockup https://claude.ai/artifact/JnoJa7rYN4sh8ipxhhvA2U): week score = players' net at the
                       house games + rakeback (owed so far until it's paid Wednesday) + jackpot wins ('jackpot paid', counted the week someone wins it; slices/seeds stopped counting Dec 2 2026, Renato's pick); poker free seats and /beg are left out. Lobby left rail (pick A "fill the rail":
                       your card, Vs the house card, top 5 chip leaders + All N toggle, poker night chips; feed full width in the main column; phones reorder via display:contents)
                       shows two split bars: Everyone (animation "Pressure": a shine runs from the leading side into the seam, which flares; off for reduced motion; + goal line "$X to get it back" / "Hold the lead" + time left) and You (your rb:wk net, only you see it). More drawer (Nov 30 2026, Renato's pick A + tally, mockup https://claude.ai/artifact/ANN1j1Jt1L8CwrmboqqHRx): a More/Less bar under the card opens per-game bars (GOTW tagged) + a running tally table games + rakeback + jackpot = Everyone, from teamView().games (= teamLines, no extra reads); open state in localStorage cas.vsOpen. The lobby reads
                       the whole rb:wk/rb:vol hashes + hs:wk + tm in its one trip (teamView). Monday cron teamWeek() (counts last week's unpaid rakeback via owedFrom, once via tm:done:<week>): everyone who bet
                       TEAM.minBet $50+ gets $25 (new chips, not in the books); players up $50+ = the TEAM POT (Nov 30 2026, Renato's pick, replaced a flat +$25; mockup https://claude.ai/artifact/J4hAkxurRaGvhxbnmMMF6T): $10 per $50+ player + 1% of all bets, max $50 per $50+ player, split by bets, max $100 each (potFrom/potShares in _team.js; shown on the lobby card under Everyone with your share, /house, Monday post; books line 'team bonus', not part of the score), Bust the House
                       title (ac:n bust), streak in tm hash, 3+ weeks in a row = Bank Run overall bar (ac:n bust3); one #casino post either way. /house embed = this week by game.
                       jackpot: _jackpot.js (Nov 22 2026, Renato picked the "mystery drop" only, no rare-hand triggers): JP = 2% of every hand the house wins
                       (jackpotCmds, appended by feedCmds for HOUSE_GAMES, one Lua EVAL per losing hand) goes into Redis hash jp; a secret drop point (leaning late: dropRandom, "gentle lean" Dec 2 2026, avg ~$1,375) between the
                       $500 seed and the $2,000 cap (jp.drop, never sent anywhere) is picked after each win; the losing hand ($5+ bet) that pushes the pot past it
                       wins it all, pot restarts at the seed. Seeds are NEW chips (Renato's call). books get 'jackpot' (slices), 'jackpot seed' and 'jackpot paid' (wins, the only one the vs-house score uses; the winner's week total also in jpw:<week> for their You bar) lines; wins don't
                       touch rakeback or accolade counts. Wins go to jp:news; afterJackpot() (fired by kvHooks.onJackpot the moment kv() sees a jackpot EVAL pay, + after roulette spins + the once-a-minute title check; Dec 3 2026) posts them in
                       #casino. Game replies do NOT mention the jackpot (removed Nov 22 by request). /jackpot command, /earn line, site lobby banner
                       (GET /api/casino?jp=1 once a minute, Vs the house every 5 min; back to the lobby within 30s of a load reuses it, Nov 28 2026), feed game 'jackpot'
                       jackpot win on the site (Nov 26 2026, Renato's pick "Gold Card" + banner, mockup https://claude.ai/artifact/B4DAA1nAaMCZ3ER4aoJvof): kv() in _blackjack.js
                       pushes every paying jackpot EVAL into jpSink (AsyncLocalStorage list) when the request runs inside jpSink.run. _casino.js gameAct wraps game
                       actions (bj/bj-act/uth/uth-act/bac/ro-open/ro-bet): your win -> {jackpot:{win,game}} + real bal (1 extra read, wins only); plus one HMGET of
                       jp's last hit in parallel -> {jp:{wins,last}} (1 read per game action). Page: the hand plays on the losing balance, then TK.jpCard (gold
                       card drops on the felt, flips, counts up, rail glows, chips fly to the balance); someone else's hit = TK.jpBanner (gold strip, 6s),
                       deduped by id:win. Lobby jackpot card shows JUST HIT (winner + amount) for 10 min after a hit. /live: payOut runs feedCmds inside
                       jpSink, the update that paid it carries table.jp (Ably + the answer): winner gets the card, others the banner + seat spotlight (.jpspot).
                       fresh pot hooks (Dec 14 2026, Renato's "ship all", mockup https://claude.ai/artifact/UouresEWD1wny4Xzg7voLh): EARLY BIRD (JP.early) = a 2nd secret point
                       between the seed and min($1,000, drop point), picked with the drop point (jp field eb; -2 none, 0 taken; ebId/ebName/ebWin/ebAt/ebPot/ebGame); the losing $5+ hand
                       crossing it gets $100 NEW chips on top (pot untouched, once per pot), books 'jackpot paid' + 'jackpot early bird', jpw, feed + jp:news entry {eb:1} -> ebEmbed post.
                       FRESH ROUND (JP.fresh) = from a hit until roundEnds (same as <winner>'s round, jp field fr): losing hands put 2x the slice in; every 10 $5+ house hands = +1 shown
                       luck (lk) up to +3, counted in hash jp:fr (DEL'd at each hit) by freshCmd in feedCmds ONLY while jpFresh.until (instance memory, learned from the JACKPOT answer
                       '-<fr>' or a hit) is in the future; kv() adds the lk point when HINCRBY jp:fr hits 10/20/30. JACKPOT answers: win amount | 'e<amt>' | '-<fr>' | '0'; reads pot/drop/eb/fr
                       in ONE HMGET (a command cheaper than before). Lobby card rows (jpExtras/ebTick in casino.html, J.fresh.mine = HGET jp:fr in the lobby trip), /jackpot fields, win post lines.
                       Side Hustle (Dec 15 2026, Renato's pick, mockup https://claude.ai/artifact/KWUZLpLRKUtEXXTJ33bctB): _hustle.js. Each casino day one random house game (never this week's
                       GOTW, never yesterday's; hash of the date chained from START 2026-12-15, no Redis) gets one mission for everyone (MISSIONS: win N hands, naturals, doubles, side bet hits,
                       UTH flush+, Banker/win runs, Tie, straight-up number...; $5-$20 (cut from $15-$60 Dec 15 2026, Renato), $5+ hands only). Hands pass their events as stats.hu (hustleEvBj/Uth/Bac/Ro) and feedCmds adds ONE
                       EVAL (HUSTLE_LUA) only on a hand of the day's game that can move it (hu:<day> hash: id -> progress, d:<id>, '#', 'f' finishers). Prize paid on the spot (books 'side hustle',
                       a TEAM perk). 3rd finisher = round on the house: every finisher (and later ones) gets the prize AGAIN (Dec 15 2026, Renato). HIDDEN luck (never shown or named): +1 for finishing, +2 more from the round, in lk:h; kvHooks.onHustle -> roundPost (#casino line). Daily #casino post
                       ('☀ Today @ The Study' = dividend line + one side hustle line, no last call, Dec 15 2026) from sweepRides (maybeHustlePost, hu:post:<day>). Discord: progress footer (hustleTag) + private note on finishing (hustleNote, hustleSink);
                       site: lobby card under the GOTW banner (hustleCard, GET reads one HMGET) + line under the table (hustleLine, answers carry {hustle}). Titles Gig Worker (10, ac:n hustle),
                       Team Lead (hulead), Overtime (huot, last hour). No happy hour (Renato removed it). No ?setup=1.
                       Bets by day (same day): snapBets in _team.js (from sweepRides, hour after the reset) copies the ended day's week total from rb:vol into hash bv (field = day start
                       date, {wk, cum, n}); betDays() diffs them; /house shows a '🎲 Bets' field with the last 8 days. ~3 Redis commands a day.
                       luck: _luck.js (Dec 9 2026, Renato's pick, mockup https://claude.ai/artifact/MsCkwsgLN7iPzkKVhr6hfu): buffs now give LUCK points instead of a % (BUFFS[k].luck:
                       RSVP 3, Showed Up 3, Regular 1, Comeback 5, Plus One 4, Full House 2, Team Spirit 3, round 3, Headliner 4; the % lines below are history). Luck moves the
                       envelope odds (oddsFor: each point to +10 turns 5% Thin into Pay+1/Fat+3/Golden+1; then Pay into Fat/Golden; then Fat into Golden), NO cap, floor -3; crits
                       and payday unchanged, no more multiplying. Shown luck = buffs + one-shots in hash lk (house /beg events ~18%: BEG_EVENTS +1..+3 / -1..-2; tip karma: /tip or
                       /beg Give $10+ = 20/35/50% chance +1, one roll a day lk:k:<id>, none for a tip-back within 24h lk:t:<from>:<to>; Nah = 10% -1), used up (HDEL) by the claim.
                       HIDDEN luck, never shown anywhere EXCEPT the private Discord /luck reply (Dec 15 2026, Renato: dividend luck, rough day, lucky dice count; site, /daily reply and posts stay silent): bets since the last claim (rb:vol diff vs snapshot lk:v "week|vol|net", written at each claim) earn up to
                       6 dice at ~$100/250/500/1k/2k/3.5k (each ±25% per player per day, sha256 of id+day) + a rare bonus die, rolled silently at the claim (1-2 = 0, 3-5 = +1, 6 = +2).
                       Bad day luck (Dec 13 2026, Renato's ask, also HIDDEN): down $100/250/500/1k/2k+ at the house games since the last claim (rb:wk net diff vs lk:v) = +1..+5 (badDayLuck).
                       /beg odds read shown luck up to 10 (begOdds). /luck (ephemeral, #casino) = shown luck + odds. Lobby day job card: one folded "Luck +N" bar with buff chips
                       + odds bar. Karma notes are private follow-ups (karmaNote).
                       Luck is also READ (never used up) by (Dec 12 2026, Renato's picks): payroll trouble (rollTrouble x luckGuard: each point of total claim luck -10%, +10 = none;
                       the lobby TROUBLE tag uses shown luck only) and punch card prizes (luckyPunch in _featured.js via kvHooks.onPunch, set in discord.js: shown luck + lk:h, each point
                       = 10% chance the prize is rolled twice and the bigger kept, difference paid + gw:pc rewritten; avg $4.75 -> $5.65 at +5 -> $6.55 at +10). Never mentioned to players.
                       buffs: _buffs.js (Nov 26 2026, Renato's picks, mockup https://claude.ai/artifact/H6hXqg54zscUZxDUzXFJ6K): poker night attendance boosts /daily
                       (Discord + site). RSVP +25% (reacted to the newest invite, until game day ends; stops once a Showed Up from that night lands),
                       Showed Up +25% (14 days), Regular +10% (last 3 game nights; 21 days), Comeback Kid +75% (back after missing 3+; 3 days), Plus One +50% (brought a first-timer; 28 days), Full House +15% (played a night with FULL=8+ players; 14 days) (Nov 27 2026: lower % for longer since nights are ~20 days apart), Team Spirit +25% (bet $50+ in a week the players beat the house; bf:team written by teamWeek, lasts to the next Monday settle; buffReads' 2nd read is MGET bf:rsvp bf:team bf:jp), <Winner>'s round +25% (Dec 3 2026, Renato's pick "flat splash": a casino jackpot win writes bf:jp {id,name,until} in the jackpot Lua; everyone EXCEPT the winner gets it until the daily reset after next (roundEnds in _jackpot.js), a new win replaces it, win post in #casino has a 🍻 line). ⭐ Headliner +50% (Dec 8 2026, Renato's pick): last week's Game of the Week Headliner, every claim until next Monday 16:00 UTC (bf:head {id,name,until,week,game}, written by awardWeek; 4th value of buffReads' MGET; the Monday post says so). Aura Farmer title = claim /daily with AURA=4+ buffs running (ac:n aura in claimDaily).
                       All add up, no cap, multiply the claim incl. the weekly $100; N days (BUFFS[k].days, default 7) = until 16:00 UTC N+1 days after the night's date. Redis bf hash
                       (roles.js rewrites it from the sheet after every save; Members Discord ID needed) + bf:rsvp (refreshInvite, when reactions change).
                       claimDaily reads both in its first pipeline. Shown: /daily embed lines, badge card BUFFS row (/api/me buffs), lobby day job + chips.
                       Listed (Nov 27 2026, Renato's ask) as a 4th "Daily buffs" group in REWARD_LIST (lobby earn box + /earn); still no nudge lines elsewhere. RSVP $25 chips are paid at the same 5-minute check (payRsvpNow in
                       _rewards.js, from refreshInvite): once per invite (rw:rsvpnow:<msg id>, kept on unreact), ONE #casino line per check;
                       payRewards counts them as paid for the night, so the night note no longer lists RSVP. None after the night was saved.
                       beg: _beg.js (Nov 24 2026, mockup https://claude.ai/artifact/RmvzYgAXX5C7Wx8FooM8Uf): /beg alone = beg the house (50% nothing, 33% $1-5,
                       12% $6-12, 3% $20, 1% $50 whale, 1% pickpocket -$1-5 (half of those = a random other bj:name player gets the chips, feed 'pickpocket', no house books), ~$3 avg; 1h apart, 3 a day from the daily reset, only under $250; house books 'beg',
                       no rakeback/jackpot; "nothing" lines can @ random bj:name players with allowed_mentions parse [] = no ping). /beg who amount note =
                       ask a player ($10 default, $100 max): buttons bg:<give|gamble|toss|no>:<ask id>, only the target presses; Give/Toss $1 = MOVE like /tip
                       (feed 'tip to/from'); Gamble = one single-zero roulette spin on random red/black for the ask (giver's chips taken first; hit = refunded +
                       house pays the beggar, miss/0 = house keeps them; house books 'beg flip'); 10 min to answer (checked on press, no timer), one open ask,
                       3 a day per pair. Keys bg:last, bg:n:<reset>, bg:p:<reset>, bg:a:<id>, bg:open:<id>, bg:done:<id>, bg:lock:<id>
                       beg accolades (11, Renato's picks, mockup https://claude.ai/artifact/15mPL1rQxAigWGsqFohgBy): 8 titles (Professional Beggar 50 house begs, Whale Watcher, Pickpocketed,
                       Sugar Daddy 10 gives, Cold Hearted 10 nahs, Gambled Your Rent, Charity Case $250 got, Left on Read 5 unanswered), Penny sticker (25 begs got nothing; STICKERS.Penny),
                       Patchwork border (100 house begs; site = conic patches in cosmetics.css, Discord = UNDER['acc-patch'] via accLook under:1), Rags to Riches bar (beg the house, then
                       $1,000 within 7 days). Counters in ac:n: beg begzero begwhale begpick begave begnah beglost begin begread beglast (stat() in _beg.js)
                       tip titles (Dec 2026, Renato's ask, cut to 3): Big Tipper ($1,000 net given) from ac:n tips (received minus given, /tip + /beg gives,
                       so passing chips back and forth earns nothing), Make It Rain (one /tip $500+, ac:n tipbig), Freeloader (tipped by 5 people,
                       tipfans; Renato wanted it mean); counted by tipCmds in _shop.js (set ac:tipfrom:<id>), /tip only.
                       CASINO_SET in _accolades.js: a new name = next check goes through everyone once and hands out what they already have QUIETLY (ac:cinit:<set>).
                       Old tips: one-time backfill /api/roles?tipfill=1 (_tipfill.js) reads the bot's "💸 X tipped @Y $Z" replies in every text channel since Nov 14 2026,
                       resumable (~20s a visit, page reloads itself), only raises counts, stamps quietly, then shows top net tippers + biggest single tips (tf:done)
                       lottery: _lottery.js (quarter lottery: 1 ticket per $10 of Cash_In in the quarter, jackpot = all buy-ins 1:1 in chips;
                       drawn by hand with /lottery draw (host only, live ticket roll in Discord, draws the last finished quarter once), Lucky Ticket role (_roles.js);
                       /lottery odds|draw [early] (early:True, Dec 7 2026 Renato's ask: once last quarter is drawn, draws THIS quarter before it ends; the draw record keeps holders so the wheel/card stay frozen (frozen()), later nights in that quarter count for nothing, shownQuarter then shows the next quarter), lobby prize wheel with pfps (spins to the winner once per viewer), lobby panel, card at /api/wrap?lottery=<quarter>, spinning wheel GIF at /api/wrap?lottery=<quarter>&spin=1 (_wheelgif.js; no spare function slot). Some names are shown
                       with tickets but never drawn (SKIP in _lottery.js), by request: don't mention it anywhere user-facing)
                       accolades: _accolades.js + ACC in loot.js (72 earned items (incl. 6 poker upgrades Dec 2 2026: Bloodbath, Moonshot, Phoenix, Angel Investor, Untouchable titles + Podium Regular bar; Beta Tester + 8 poker room titles + 11 /beg ones), ids a:<k>, tier 'Earned', never in packs, all kept forever): 28 casino (5 borders, 20 titles incl. jackpot titles Mystery Machine / Struck Twice (ac:n jackpots, bumped in the jackpot Lua) and lottery titles Retired Early / Double Dipper (latest draw winner or ac:n lotto, bumped at the draw), 3 stickers: Whale, Natural, Lucky Ticket)
                       + 24 home poker (poker: 1; 4 borders, 18 titles, 1 sticker (Monster Night), 1 bar (Podium Regular); Got the Milk only counts nights from MILK_FROM 2026-09-19, not retroactive) worked out from the sheet by pokerFrom(), checkPoker() in roles.js after each night + Monday cron, notes in #the-table.
                       First run of each set (ac:init / ac:pinit) hands out already-earned ones SILENTLY, by request; only later unlocks post.
                       Hand counter (invisible to players): feedCmds() also bumps ac:n:<id> (hands per game, daily, tips received, naturals, royal, believer)
                       and adds the player to ac:dirty; discord.js runs checkAccolades() after answers (waitUntil) but at most once a minute site-wide (ac:gate, GATE_MS; Dec 3 2026, saves Redis), roles.js after each night and
                       the Monday cron (plus weeklyAccolades() for High Roller/Beat the House/Whale/Regular, each week once via ac:wk:<week>).
                       Stamped in ac:own:<id> (kept forever). Chip Leader (live #1 border) was REMOVED by request: accolades are only things people keep forever.
                       Earned overall bars (Nov 2026, 10, ids a:<k>, slot 'Overall bar', key acc-<k>, CSS .cbar-acc-<k> in cosmetics.css, Discord look = ACC .look copied into LOOK.bar): poker Hot Streak, Podium, Highlight Reel, Ironman, Glow Up (pokerFrom; new poker sets are handed out quietly once via ac:pinit:<POKER_SET>) + casino Hot Shoe, Heavy Hitter, Unbeaten, Hot Table, Clean Sweep (ac:n bjbest/rlbest/dubest via the STREAK Lua in statCmds, heavy, sweep). Only the 4 hardest shimmer (shine: 1), by request.
                       Unlocks post a short note in #casino. No accolades page, by request: the note (why, 24 chars max) replaces the rarity line in /loadout + /shop tiles
    vercel.json        Function durations + included files. Env vars on Vercel: DISCORD_BOT_TOKEN, DISCORD_PUBLIC_KEY
poker-entry/
  Code.gs              Apps Script server: doGet, getSetup(), saveNight(payload), Discord recap post. The live copy has the
                       private webhook URL filled in: never commit it, and never ask Renato to replace his Code.gs wholesale.
  Invite.gs            Load-from-invite, quarter wrap auto-post, roles refresh (calls the site's /api/invite, /api/wrap, /api/roles)
  Index.html           Apps Script page (phone UI). Talks to Code.gs via google.script.run
  SETUP.md             Install + usage guide for the entry page
  mockups/             pko-mockup.html (+ -artifact copy), Index.before-pko.html (rollback copy)
.claude/
  launch.json          Local preview servers (node): poker-dashboard 8765, poker-entry 8766, poker-site 8767, pko-mockup 8768
  serve*.js            Tiny node servers. serve-entry.js injects a FAKE google.script.run with sample players for testing
```

## Sheet structure

**Input** tab (one row per player per night), header row 1:
`Event_Date | Game_Type | Player_Name | Cash_In | Buy_In | Cash_Out | Notes | PnL | Win | Quarter`
- Event_Date `M/D/YYYY`; Game_Type `Cash` or `Tournament` (PKO nights are still `Tournament`)
- Cash_In = total dollars in (buy-ins + rebuys + top-ups); Buy_In = count of buy-ins incl. rebuys; Cash_Out dollars
- PnL = Cash_Out − Cash_In; Win = TRUE for the night's top net; Quarter like `Q4 2026`
- Rows colored by game type (tournament blue, cash green). H2, I2, J2 hold ARRAYFORMULAs that fill H:J for every row;
  Code.gs must never write into H:J below them (that breaks the column with #REF!; happened Oct 21, 2026).
**Members** tab: col A name, col B games played, col C status (Member / Sometimes / Guest), col D first join date.
Other tabs (Dashboard, Comparison, Hall of Fame, Blinds Schedule, Calc_Data) are not used by our code.

Reading the sheet: `https://docs.google.com/spreadsheets/d/<ID>/gviz/tq?tqx=out:csv&sheet=Input` (CORS allowed;
works from any website). Updates appear within a minute or two.

Data quirks: some cash nights don't balance exactly (e.g. Oct 2, 2026: $560 in, $555 out). Buy-in amounts vary
(e.g. Dong $149 for 4). Some Win=TRUE winners had negative-ish nights; Win is simply the top net of the night.

## Dashboard (poker-dashboard/template.html)

Plain HTML + Chart.js 4.4.1 (cdnjs). Fonts: Bricolage Grotesque (display), IBM Plex Sans (body), IBM Plex Mono (numbers).
Felt-green accent, light + dark themes via CSS tokens. Mobile-friendly.
- Homepage: Year + Quarter dropdowns (separate), **defaults to the current quarter** (latest quarter in the data).
  Tiles (total buy-ins, top winner, recent winner, cash/tournament count), buy-ins vs cash-outs bar chart,
  last-game cash in/out donuts, standings table.
  The buy-ins vs cash-outs chart has an **All / Reg Only** toggle (Reg Only = Members-tab status "Member"; remembered per browser). Mirrors the sheet's old "Dashboard" tab.
- Player page (`#player-Name` hash): playing-card style **player card** (corner = period rank as A/2..10/J/Q/K + suit,
  initials, status from Members, badges, net, 6 stats), profit-over-time line with **All / Cash / Tournament** toggle
  (toggle sits in a fixed spot on the title row), Net by night (quarter view) / Net by quarter (year/all),
  cash vs tournament table, streaks, game log with finish place. Own Year + Quarter dropdowns, **opens on current quarter**.
- Every player name, bar, and legend entry is clickable.
- Watch out: element IDs must be unique (a duplicate `pQuarter` ID once blanked the Net-by-night chart;
  the player quarter dropdown is `pQuarterSel`, the chart canvas is `pQuarter`).

**Build:** `powershell -ExecutionPolicy Bypass -File poker-dashboard\build.ps1` (Windows; it fetches Input + Members CSV
for the artifact snapshot). On another OS, the build is just string replacement of `/*__SNAPSHOT__*/`, `/*__MEMBERS__*/`,
`/*__SNAPSHOT_DATE__*/` in template.html; the Vercel copy wraps the result in `<!doctype html><html><head>…</head><body>…</body></html>`
with empty snapshots.

**Deploy to Vercel:** deploy `poker-dashboard/vercel/index.html` as `index.html` to project `renpokernight`, target production.
Options: Vercel connector `create_deployment` (inline utf-8 file, `projectSettings.framework: null`), or the CLI:
`npm i -g vercel`, then in `poker-dashboard/vercel`: `vercel link --project renpokernight` and `vercel --prod`.
After deploying, verify by downloading https://renpokernight.vercel.app and comparing bytes/SHA1 with the local file,
then open it and confirm "Live from Google Sheets" and the row count.

## Entry page (poker-entry/)

Apps Script web app, execute as owner, access "Only myself". Settings at top of Code.gs: `SPREADSHEET_ID`, `DISCORD_WEBHOOK_URL` (empty),
`ENTRY_PIN` (empty), `DASHBOARD_URL` (https://renpokernight.vercel.app).
- Late Show look (Nov 20 2026, same tokens as the site). Pick date, buy-in amount, Cash/Tournament; tick players on a CHECKLIST
  (Members-tab people only, grouped Regulars/Sometimes/Guests by status, guests folded, most recent first, search box; tap again
  to remove; no pictures, by request) or add a first-timer by name. Load from invite ticks reactors ("reacted").
  A first-timer's row asks "Who brought X?" (name buttons) and saving adds "brought by X" to their note (bring-a-friend chips).
  GOTCHA: Google's page server strips "//" comments naively, INCLUDING inside `template strings` (it knows '' and "" only).
  A URL in a template string killed the whole page on Nov 20 2026 ("missing ) after argument list"). Never put "//" inside a
  template string in Index.html; build URLs with +. A hidden red "Problem:" line under the title shows page errors.
  memberFaces() in Invite.gs (Discord IDs) is unused since the checklist replaced the faces.
  Typed names match existing players case-insensitively; typos become new players (no "did you mean" yet).
- Per player: buy-ins − / + (cash in auto = buys × amount, overridable), cash out (blank = $0), note.
- **Tournament top-up** field per player: added to Cash_In, not counted as a buy-in, note "top-up $X".
- **Payouts card** (tournaments): split like `70/30` or presets; optional **buy-in back** to the next place
  (taken off the pool first); pick players per place; cash outs auto-fill, odd cents to 1st. Remembers split.
  Verified against the real Oct 10, 2026 night: $789 pool → $552.30 / $236.70.
- **PKO** (tournaments, optional): bounty share % of each buy-in (default 50%). Every entry incl. rebuys adds the
  starting bounty; bounty money is excluded from the prize pool. Log knockouts **in order** (victim, knocker):
  knocker gets floor(half) of victim's bounty as cash, the rest is added to the knocker's bounty; a victim with
  rebuys left restarts at the starting bounty. Last player standing keeps their own bounty. "Fill places from
  knockout order". Save is blocked until all knockouts are logged. Notes get "PKO bounties $X".
- Balance bar: total in / out / difference; unbalanced nights need "Save anyway". Duplicate dates need confirmation.
- Draft auto-saved in localStorage; PKO on/off + share remembered; knockouts cleared each night.
- Saved rows are sorted by net; formatting copied from the last row of the same game type.
- Updating after install: paste new code → Save → Deploy → Manage deployments → edit → New version → Deploy (URL unchanged).

## Testing locally

Start a server from `.claude/launch.json` (Claude's preview tools, or `node .claude/serve-entry.js`).
`poker-entry` (port 8766) uses fake data: players Renato, Kurt, Dong, Carlos, Mike, Shawn, Iverson, JP, Christian,
Kyler, Tommy, Ryan, Jerry; date 2026-10-10 simulates a duplicate; saved payloads land in `window.__saved`.
Check money logic by scripting the page (click chips, set selects, read `state` and `#tDiff`) and comparing with hand math.

## User preferences

- Wants mockups/previews **before shipping** bigger features.
- Prefers seeing results at the current quarter by default; likes the playing-card look.
- Talks casually and briefly; explain what changed and what was/wasn't verified.

## Open ideas (not done)

- Add a Discord webhook to the entry page.
- Player photos: add a "Photo" column to Members (Drive share links or direct image URLs), show on card/standings,
  fall back to initials. Photos would be public on the site.
- Per-player variable buy-ins as a list of amounts (e.g. $40 + $40 + $27) instead of count × amount.
- "Did you mean Carlos?" for near-miss names.
- Put the project in a private GitHub repo and connect it to Vercel for auto-deploys.
