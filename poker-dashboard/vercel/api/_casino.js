// The site's casino (/casino page): Discord sign-in plus the same games and chips as the Discord bot.
// Routed through api/discord.js (vercel.json rewrites /api/login and /api/casino there) so it needs no function slot of its own.
//
//   GET  /api/login              → sends you to Discord to sign in (scope "identify": name, pfp, ID only)
//   GET  /api/login?code=…       ← Discord sends you back here; sets the session cookie, then goes to /casino
//   GET  /api/casino             → who you are, your chips, daily, leaderboard, "just now" feed, any unfinished hand
//   GET  /api/casino?jp=1        → just the casino jackpot (pot, cap, last win) for the lobby banner's refresh
//   GET  /api/casino?ro=1        → the shared #casino roulette table (see rouletteWeb in _roulette.js)
//   GET  /api/casino?cr=1        → the shared #casino craps table (see crapsWeb in _craps.js); POST {a:'cr-bet'|'cr-roll'|'cr-down'}
//   POST /api/casino {a: …}      → daily | bj (mode 'free' = Free Bet, side = Push 22) | bj-act | uth | uth-act | tc | tc-act (Three Card Poker) | bac | ro-open | ro-bet | logout
//   GET/POST /api/shop           → the /shop page (Study Cards), handled by shopWeb in _shop.js
//
// Chips are the Discord bot's (bj:bal keyed by Discord user ID), so the site and Discord stay in sync both ways.
// The game rules are the bot's own code (_blackjack.js, _uth.js, _baccarat.js); nothing is duplicated here.
// Needs Vercel env var DISCORD_CLIENT_SECRET (Developer Portal > OAuth2) and the redirect
// https://www.thepoker.study/api/login (and the old https://renpokernight.vercel.app/api/login) added there. The app's client ID is looked up with DISCORD_BOT_TOKEN.
import { createHmac, createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { buffReads, buffView } from './_buffs.js';
import { kv, jpSink, punchSink, kvUrl, kvToken, MAX_BET, FEED_KEEP, claimDaily, dailyStatus, boardFrom, dailyFrom, withRisk, weekKey, weekStart, rakeFor, rakeSlice, EARLY_DAY, fundRead, fundLive, sheetNames, hasIds, newHand as bjStart, handAction, publicHand, MAX_PUSH22, MAX_SIDE } from './_blackjack.js';
import { teamView, jpBackfill } from './_team.js';
import { rakeUncap } from './_rakeback.js';
import { newHand as uthStart, uthAction, publicUth, MAX_ANTE, MAX_TRIPS, UTH_PAYTABLE } from './_uth.js';
import { newHand as tcStart, tcAction, publicTc, MAX_TC_ANTE, MAX_PP, MAX_SIX } from './_threecard.js';
import { playHand } from './_baccarat.js';
import { REWARD_LIST } from './_rewards.js';
import { lotteryView } from './_lottery.js';
import { jackpotView, readJackpot } from './_jackpot.js';
import { shopWeb } from './_shop.js';
import { sweepDuels } from './_duel.js';
import { pokerWeb, roomSummary } from './_poker.js';
import { liveWeb, liveSummary } from './_live.js';
import { meWeb } from './_me.js';
import { nextAccolade } from './_accolades.js';
import { trophyWeb } from './_trophy.js';
import { featuredView, raceReads, punchReads, punchView, scratchPunch } from './_featured.js';
import { hustleReads, hustleView, hustleSink } from './_hustle.js';
import { rouletteWeb } from './_roulette.js';
import { crapsWeb } from './_craps.js';
import { startRide, stopRide, myRides, editRide } from './_ride.js';
import { boardWeb, boardBust } from './_board.js';
import { deskWeb } from './_desk.js';   // the owner's desk (/desk)
import { moneyWeb } from './_money.js';
import { fundState, fundAction, fundMigrate, fundStartAll, fundUnits } from './_fund.js';   // the House Fund page (/fund)   // the owner's money flow page (/money)
import { startTable, stopTable, myTables, editTable } from './_tables.js';
import { startPair, stopPair, editPair } from './_pairs.js';
import { editOpts } from './_edit.js';
import { startTeam, stopTeam } from './_bluered.js';
import { eventsView, eventAction, lobbyEvent } from './_events.js';

const DAYS30 = 30 * 24 * 3600;
const out = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers } });
const go = (url, cookies = []) => { const h = new Headers({ Location: url, 'Cache-Control': 'no-store' }); cookies.forEach(c => h.append('Set-Cookie', c)); return new Response(null, { status: 302, headers: h }); };
// messages from the shared game code are written for Discord; tidy them for the page
const plain = m => String(m).replace(/\*\*/g, '').replace(/Use \/daily/g, 'Claim your daily chips').replace(/with \/(blackjack|freebet|madness|uth|threecard)/g, 'from the lobby');

// ---------- session cookie: base64url(JSON).hmac ----------
const secret = () => process.env.SESSION_SECRET || process.env.DISCORD_CLIENT_SECRET || process.env.DISCORD_BOT_TOKEN || '';
const keyOf = () => createHash('sha256').update('casino-session|' + secret()).digest();
const sign = data => createHmac('sha256', keyOf()).update(data).digest('base64url');
const cookie = (name, value, maxAge) => `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
// "cas_in=1": a readable marker (no secrets, just "someone signed in on this browser") so the sign-in badge on every page knows
// whether to ask the server at all. Signed-out visitors then cost no function call. The real session stays in the HttpOnly "cas".
export const marker = on => `cas_in=${on ? 1 : ''}; Path=/; Secure; SameSite=Lax; Max-Age=${on ? DAYS30 : 0}`;
function readCookie(req, name) {
  const m = (req.headers.get('cookie') || '').split(/;\s*/).find(c => c.startsWith(name + '='));
  return m ? m.slice(name.length + 1) : '';
}
export function makeSession(user) {
  const data = Buffer.from(JSON.stringify({ ...user, exp: Date.now() + DAYS30 * 1000 })).toString('base64url');
  return data + '.' + sign(data);
}
export function readSession(req) {
  const [data, sig] = readCookie(req, 'cas').split('.');
  if (!data || !sig || !secret()) return null;
  const want = Buffer.from(sign(data)), got = Buffer.from(sig);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  try { const s = JSON.parse(Buffer.from(data, 'base64url').toString()); return s.exp > Date.now() && /^\d{17,20}$/.test(s.id) ? s : null; } catch (e) { return null; }
}

// ---------- Discord sign-in ----------
let APP_ID = process.env.DISCORD_CLIENT_ID || '';
async function appId() {
  if (APP_ID) return APP_ID;
  const app = await fetch('https://discord.com/api/v10/oauth2/applications/@me', { headers: { Authorization: `Bot ${process.env.DISCORD_BOT_TOKEN}` } }).then(r => r.ok ? r.json() : null).catch(() => null);
  return (APP_ID = app ? app.id : '');
}
const originOf = req => { const u = new URL(req.url); return `https://${req.headers.get('x-forwarded-host') || u.host}`; };

let fundMoved = false;   // the House Fund's one-time move to lots (fundMigrate), checked once per warm instance
let jpCache = { at: 0, v: null }, vsCache = { at: 0, wk: '', raw: null };   // 30s warm cache for lobby ?jp=1 / ?jp=1&vs=1 polls
const JP_CACHE_MS = 30e3;
const BACK = ['shop', 'poker', 'live', 'collection', 'recap', 'hall', 'h2h', 'trophy', 'board', 'desk', 'money', 'fund', 'events'];
async function login(req, sheet) {
  const u = new URL(req.url), origin = originOf(req), redirect = origin + '/api/login', code = u.searchParams.get('code');
  // ?to=shop (or any page: home, recap, hall, h2h, poker, live, collection) brings you back there instead of /casino
  // (kept next to the state in the same short cookie). The sign-in badge sends the page you were on.
  const [wantState, to] = String(readCookie(req, 'cas_state') || '').split('.');
  const want = code || u.searchParams.get('error') ? to : u.searchParams.get('to');
  const back = want === 'home' ? '/' : BACK.includes(want) ? '/' + want : '/casino';
  const fail = why => go(`${back}?err=${encodeURIComponent(why)}`, [cookie('cas_state', '', 0)]);
  if (u.searchParams.get('error')) return fail('cancelled');
  if (!code) { // step 1: off to Discord
    const id = await appId();
    if (!id || !process.env.DISCORD_CLIENT_SECRET) return fail('setup');
    const state = randomBytes(12).toString('hex');
    const q = new URLSearchParams({ client_id: id, response_type: 'code', redirect_uri: redirect, scope: 'identify', state, prompt: 'none' });
    return go('https://discord.com/oauth2/authorize?' + q, [cookie('cas_state', state + (back === '/casino' ? '' : '.' + (back === '/' ? 'home' : back.slice(1))), 600)]);
  }
  // step 2: Discord sent us back
  if (!u.searchParams.get('state') || u.searchParams.get('state') !== wantState) return fail('expired');
  const tok = await fetch('https://discord.com/api/v10/oauth2/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: await appId(), client_secret: process.env.DISCORD_CLIENT_SECRET || '', grant_type: 'authorization_code', code, redirect_uri: redirect }) })
    .then(r => r.ok ? r.json() : null).catch(() => null);
  if (!tok || !tok.access_token) return fail('discord');
  const user = await fetch('https://discord.com/api/v10/users/@me', { headers: { Authorization: `Bearer ${tok.access_token}` } }).then(r => r.ok ? r.json() : null).catch(() => null);
  if (!user || !user.id) return fail('discord');
  // only people the club knows: anyone the bot has seen play (bj:name), or anyone with their Discord ID on the Members tab
  const [known] = await kv(['HGET', 'bj:name', user.id]);
  const s = await sheet().catch(() => null), ids = (s && s.ids) || {};
  const sheetName = Object.keys(ids).find(n => ids[n] === user.id);
  if (!known && !sheetName) return fail('stranger');
  const name = sheetName || known || user.global_name || user.username;
  return go(back, [cookie('cas', makeSession({ id: user.id, name }), DAYS30), cookie('cas_state', '', 0), marker(true)]);
}

// ---------- the page's data ----------
const SESSION_GAP = 10 * 60e3, SOLO = new Set(['daily', 'poker night', 'rakeback', 'jackpot', 'free seat', 'beg', 'beg flip', 'pickpocket', 'riding']), solo = g => SOLO.has(g) || /^tip /.test(g);
/** "Just now" session lines: the same person playing the same game (same place), with no gap over 10 minutes, becomes one
 *  line with the total, hand count, wins/losses and when it started. Dailies and rewards stay single. Newest first, 10 lines. */
export function groupFeed(feed, lines = 10) {
  const out = [];
  for (const f of feed) {
    const g = !solo(f.game) && out.find(x => x.n && x.id === f.id && x.game === f.game && x.src === f.src && x.first - f.at <= SESSION_GAP);
    if (g) { g.n++; g.net = Math.round((g.net + f.net) * 100) / 100; g.first = f.at; if (f.net > 0) g.w++; else if (f.net < 0) g.l++; continue; }
    if (out.length >= lines) continue; // keep folding older hands into the lines already shown
    out.push(solo(f.game) ? { ...f } : { ...f, n: 1, w: f.net > 0 ? 1 : 0, l: f.net < 0 ? 1 : 0, first: f.at });
  }
  return out;
}

/** Writes Members-tab names over any stored Discord names for linked players (one command, only when something is off),
 *  so Discord /chips, rakeback and reward notes read the right name too. */
async function fixNames(names, sn) {
  const n = {}; for (let k = 0; k < (names || []).length; k += 2) n[names[k]] = names[k + 1];
  const off = Object.keys(n).filter(id => sn[id] && sn[id] !== n[id]);
  if (off.length) await kv(['HSET', 'bj:name', ...off.flatMap(id => [id, sn[id]])]).catch(() => {});
}

async function state(me, sheet) {
  // two storage trips: everything for the lobby at once, then any unfinished hands (+ your Back them rides alongside, see _ride.js)
  const ridesP = me ? myRides(me.id).catch(e => { console.error('rides', e); return null; }) : null;
  const [bal, names, feedRaw, last, cur, wkNetAll, wkVolAll, jp, ltRaw, pkRaw, hsWk, tmRaw, jpwMe, gwNet, gwN, gwPk, held, huRaw, bfRaw, rsRaw, lkOne, acN, acOwn, pcN, pcRaw, frN, hfHd] = await kv(['HGETALL', 'bj:bal'], ['HGETALL', 'bj:name'], ['LRANGE', 'cas:feed', 0, FEED_KEEP - 1],
    ['HGET', 'bj:last', me ? me.id : '-'], ['HGETALL', 'cas:cur:' + (me ? me.id : '-')],
    // the whole week's nets + bets: your rakeback, and the Vs the house card (rakeback owed so far, see _team.js)
    ['HGETALL', 'rb:wk:' + weekKey()], ['HGETALL', 'rb:vol:' + weekKey()], ['HGETALL', 'jp'],
    // what's open right now (live table, poker room) + your counters for the "next unlock" line, in the same trip
    ['GET', 'lt:t'], ['GET', 'pk:t'], ['HGETALL', 'hs:wk:' + weekKey()], ['HGETALL', 'tm'], ['HGET', 'jpw:' + weekKey(), me ? me.id : '-'], ...raceReads(), ['HGETALL', 'rd:held'], ...hustleReads(me ? me.id : null), ...(me ? [...buffReads(me.id), ['HGET', 'lk', me.id], ['HGETALL', 'ac:n:' + me.id], ['HKEYS', 'ac:own:' + me.id], ...punchReads(me.id), ['HGET', 'jp:fr', me.id], fundRead(me.id)] : []));
  const sh = sheet ? await sheet().catch(() => null) : null, sn = sheetNames(sh);
  const board = boardFrom(bal, names, sh, held);   // chip leaders count chips in open rides (see _ride.js)
  // linked players show their Members-tab name everywhere, even on older feed lines and stored names saved as their Discord name
  const feed = groupFeed((feedRaw || []).map(x => { try { const f = JSON.parse(x); if (sn[f.id]) f.name = sn[f.id]; return f; } catch (e) { return null; } }).filter(Boolean));
  await fixNames(names, sn);
  const body = { me: null, board: board.slice(0, 15), players: board.length, feed, maxBet: MAX_BET, maxPush22: MAX_PUSH22, maxSide: MAX_SIDE, maxAnte: MAX_ANTE, maxTrips: MAX_TRIPS, maxTcAnte: MAX_TC_ANTE, maxPP: MAX_PP, maxSix: MAX_SIX, uthPaytable: plain(UTH_PAYTABLE), rewards: REWARD_LIST, jackpot: jackpotView(jp, me ? me.id : null),
    open: { live: liveSummary(ltRaw), poker: roomSummary(pkRaw) }, vs: teamView(hsWk, wkNetAll, wkVolAll, tmRaw, me ? me.id : null, Date.now(), jpwMe), ev: lobbyEvent() };
  // Game of the Week (see _featured.js): this week's game, the Headliner race, your own line
  { const nm = {}; for (let k = 0; k < (names || []).length; k += 2) nm[names[k]] = names[k + 1];
    body.featured = featuredView(gwNet, gwN, gwPk, id => sn[id] || nm[id] || 'Someone', me ? me.id : null);
    if (me) body.featured.punch = punchView(pcN, pcRaw, me.id); // your punch card (see PUNCH in _featured.js)
    body.hustle = hustleView(huRaw, { ...nm, ...sn }, me ? me.id : null); } // today's Side Hustle (_hustle.js)
  // the quarter lottery panel (needs the sheet; left out if it can't be read)
  try { if (sh && sh.csv) { const v = await lotteryView(sh.csv, null, sh.ids || {}); v.holders = v.holders.map(x => ({ ...x, id: (sh.ids || {})[x.name] || null })); if (v.lastBoard) v.lastBoard = v.lastBoard.map(x => ({ ...x, id: (sh.ids || {})[x.name] || null })); body.lottery = v; } } catch (e) { console.error('lottery view', e); }
  if (!me) return body;
  if (body.jackpot.fresh.until) body.jackpot.fresh.mine = +frN || 0;   // your hands this fresh pot round (see JP.fresh in _jackpot.js)
  body.rides = await ridesP;
  const mine0 = board.find(r => r.id === me.id), mine = mine0 && { ...mine0, bal: (() => { for (let k = 0; k < (bal || []).length; k += 2) if (bal[k] === me.id) return Math.round(+bal[k + 1] * 100) / 100; return 0; })() }, wkOf = raw => { for (let k = 0; k < (raw || []).length; k += 2) if (raw[k] === me.id) return raw[k + 1]; return null; };
  const wkNet = wkOf(wkNetAll), wkVol = wkOf(wkVolAll);
  body.me = { id: me.id, name: me.name, bal: mine ? mine.bal : null, ...(() => { const F = fundLive(hfHd); return { held: Math.max(0, Math.round(((mine0 ? mine0.held : 0) - F.stored) * 100) / 100), fund: F.live }; })(), rank: mine ? board.indexOf(mine0) + 1 : null, daily: withRisk(dailyFrom(last, Date.now(), bfRaw, rsRaw, me.id, lkOne), mine ? mine.bal : 0), rake: rakeFor(wkNet, wkVol), rkf: rakeSlice(wkNet, wkVol), vol: Math.round((+wkVol || 0) * 100) / 100,   // rakeback so far this week + what you've bet (the rakeback hover; never the loss itself)
    next: (() => { const n = {}; for (let k = 0; k < (acN || []).length; k += 2) n[acN[k]] = +acN[k + 1] || 0; try { return nextAccolade(n, acOwn || []); } catch (e) { return null; } })() };   // the casino title you're closest to
  // last week's rakeback still waiting for Wednesday's payout (Dec 21 2026, Renato's ask): 4 reads, only Monday to Wednesday (the week's first 3 days),
  // less what Saturday already paid; from Saturday on, what Saturday paid of this week's (me.rkEarly, 1 read; Dec 29 2026, weekend rakeback)
  { const ws = weekStart(Date.now());
    if (Date.now() < ws + 3 * 864e5) { const lw = weekKey(ws - 1), [done, n, v, e] = await kv(['GET', 'rb:done:' + lw], ['HGET', 'rb:wk:' + lw, me.id], ['HGET', 'rb:vol:' + lw, me.id], ['HGET', 'rb:early:' + lw, me.id]);
      const p = done ? 0 : Math.round((rakeFor(n, v, lw) - (+e || 0)) * 100) / 100; if (p >= 0.01) body.me.rkPend = p; }
    if (Date.now() >= ws + EARLY_DAY * 864e5) { const [e] = await kv(['HGET', 'rb:early:' + weekKey(), me.id]); if (+e > 0) body.me.rkEarly = +e; } }
  // an unfinished hand started on the site comes back after a reload
  const c = {}; for (let k = 0; k < (cur || []).length; k += 2) c[cur[k]] = cur[k + 1];
  if (!c.bj && !c.fb && !c.uth && !c.mad && !c.tc) return body;
  const [bjRaw, fbRaw, uthRaw, madRaw, tcRaw] = await kv(['GET', 'bj:g:' + (c.bj || 'none')], ['GET', 'bj:g:' + (c.fb || 'none')], ['GET', 'uth:g:' + (c.uth || 'none')], ['GET', 'bj:g:' + (c.mad || 'none')], ['GET', 'tc:g:' + (c.tc || 'none')]);
  const b = body.me.bal || 0;
  if (bjRaw) { const g = JSON.parse(bjRaw); if (!g.over && g.uid === me.id) body.bj = publicHand(g, b); }
  if (fbRaw) { const g = JSON.parse(fbRaw); if (!g.over && g.uid === me.id) body.fb = publicHand(g, b); }
  if (madRaw) { const g = JSON.parse(madRaw); if (!g.over && g.uid === me.id) body.mad = publicHand(g, b); }
  if (uthRaw) { const g = JSON.parse(uthRaw); if (g.stage !== 'done' && g.uid === me.id) body.uth = publicUth(g, b); }
  if (tcRaw) { const g = JSON.parse(tcRaw); if (g.stage !== 'done' && g.uid === me.id) body.tc = publicTc(g, b); }
  return body;
}

const int = (v, lo, hi, dflt) => { const n = Math.floor(+v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt; };
// the EXPIRE goes out at most every 30 minutes per player on this instance (Dec 12 2026, saves a Redis command a hand); the hash still
// expires 30-60 minutes after the last hand
const curExp = new Map();
const remember = (me, game, gid) => { const now = Date.now(), fresh = now - (curExp.get(me.id) || 0) > 1800e3;
  if (fresh) { if (curExp.size > 2000) curExp.clear(); curExp.set(me.id, now); }
  return kv(['HSET', 'cas:cur:' + me.id, game, gid], ...(fresh ? [['EXPIRE', 'cas:cur:' + me.id, 3600]] : [])).catch(() => {}); };
const actResult = (r, view) => r.gone ? out({ err: 'That hand expired. Deal a new one.' }) : r.notYours ? out({ err: "That's not your hand." })
  : r.busy ? out({ busy: true }) : r.err ? out({ err: plain(r.err) }) : out({ bal: r.bal, hand: view(r.g, r.bal) });

// ---------- jackpot win on the site (Nov 26 2026, Renato's pick: the gold card + a banner for everyone else) ----------
// A game request runs inside jpSink (see kv in _blackjack.js), so a jackpot this hand paid comes back as { jackpot: { win, game } }
// and the page turns the gold card over. Alongside the hand, one HMGET of the pot's last hit ({ jp: { wins, last } }) lets every
// casino table show "X hit the jackpot" when someone else wins. That read runs at the same time as the hand, so it adds no wait.
const GAME_ACTS = new Set(['bj', 'bj-act', 'uth', 'uth-act', 'tc', 'tc-act', 'bac', 'ro-open', 'ro-bet', 'cr-bet', 'cr-roll']);
// The jackpot's last hit, kept JP_MS on this instance (Dec 12 2026, saves a Redis command a game request): someone else's hit shows up to
// 30 seconds later on the other tables. A hit this instance pays is read from the hand itself (wins), so the winner never waits.
const JP_MS = 30e3;
let jpMemo = { at: 0, p: null };
const jpLast = () => {
  if (Date.now() - jpMemo.at < JP_MS && jpMemo.p) return jpMemo.p;
  const p = kv(['HMGET', 'jp', 'wins', 'lastId', 'lastName', 'lastWin', 'lastAt', 'lastGame']).catch(() => { jpMemo = { at: 0, p: null }; return null; });
  jpMemo = { at: Date.now(), p }; return p;
};
async function gameAct(req, me) {
  let a = ''; try { a = (await req.clone().json()).a; } catch (e) {}
  if (!GAME_ACTS.has(a)) return act(req, me);
  const wins = [], punches = [], hus = [], jpRead = jpLast();
  const res = await hustleSink.run(hus, () => punchSink.run(punches, () => jpSink.run(wins, () => act(req, me))));
  const h = ((await jpRead) || [])[0], mine = wins.find(w => w.id === me.id);
  if (res.status !== 200) return res;
  let body; try { body = await res.clone().json(); } catch (e) { return res; }
  // punch card (see PUNCH in _featured.js): a hole this hand punched comes back as { punch: [{ n, prize }] }; the chips are already paid
  const myPunch = punches.filter(p => p.id === me.id).map(p => ({ n: p.n, prize: p.prize }));
  // Side Hustle (_hustle.js): this hand moved today's mission -> { hustle: { p, need, done, n, prize, round } } for the line under the table
  const myHu = hus.filter(x => x.id === me.id).pop();
  if (myHu) { body.hustle = { p: myHu.p, need: myHu.need, done: myHu.done, n: myHu.n || 0, prize: myHu.prize, round: myHu.round }; if (myHu.done && !myPunch.length && !mine) { const [bal] = await kv(['HGET', 'bj:bal', me.id]); body.bal = Math.floor(+bal * 100) / 100; } }
  if (myPunch.length && !mine) { body.punch = myPunch; const [bal] = await kv(['HGET', 'bj:bal', me.id]); body.bal = Math.floor(+bal * 100) / 100; } // rare: 7 a week at most
  else if (myPunch.length) body.punch = myPunch;
  if (!h && !wins.length) return myPunch.length || myHu ? out(body) : res;
  const w = wins[wins.length - 1];
  body.jp = w ? { wins: (h ? +h[0] || 0 : 0) + 1, last: { id: w.id, name: w.name, win: w.win, at: Date.now(), game: w.game } }
    : { wins: +h[0] || 0, last: h[1] ? { id: h[1], name: h[2], win: +h[3], at: +h[4], game: h[5] } : null };
  if (wins.length) jpMemo = { at: 0, p: null };   // this hand paid a jackpot: the next request reads the new last hit
  if (mine) {
    body.jackpot = { win: mine.win, game: mine.game };
    // the hand's own balance may have been read before the pot paid: send the real one (rare, so one extra read is fine)
    const [bal] = await kv(['HGET', 'bj:bal', me.id]);
    body.bal = Math.floor(+bal * 100) / 100;
  }
  return out(body);
}

async function act(req, me) {
  let b; try { b = await req.json(); } catch (e) { return out({ err: 'Bad request.' }, 400); }
  const who = { id: me.id, name: me.name, src: 'site' };
  switch (b.a) {
    case 'logout': { const h = new Headers({ 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); h.append('Set-Cookie', cookie('cas', '', 0)); h.append('Set-Cookie', marker(false));
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: h }); }
    case 'ride': { boardBust(); const r = await startRide(who, b.p, b.amt === 'free' ? 'free' : +b.amt, !!b.fade, b.adv ? { per: +b.per, dur: b.dur, tp: +b.tp, sl: +b.sl } : {}); if (r.err) return out({ err: r.err }); const [bal] = await kv(['HGET', 'bj:bal', me.id]); return out({ ok: true, bal: Math.floor(+bal * 100) / 100, rides: await myRides(me.id) }); } // Back them (see _ride.js)
    case 'ix-ride': case 'ix-stop': { boardBust(); const r = b.a === 'ix-ride' ? await startTable(who, String(b.k || ''), +b.amt, !!b.fade, b.adv ? { lev: +b.lev, dur: b.dur, tp: +b.tp, sl: +b.sl } : {}) : await stopTable(who, String(b.k || ''));   // Tables on the Board (_tables.js)
      const [bal] = await kv(['HGET', 'bj:bal', me.id]); return out({ ...r, bal: Math.floor(+bal * 100) / 100, rides: await myRides(me.id), tables: await myTables(me.id) }); }
    case 'pr-open': case 'pr-stop': { boardBust(); const r = b.a === 'pr-open' ? await startPair(who, b.l, b.s, b.amt === 'free' ? 'free' : +b.amt, b.adv ? { lev: +b.lev, tp: +b.tp, sl: +b.sl } : {}) : await stopPair(who, String(b.k || ''));   // Pairs on the Board (_pairs.js)
      const [bal] = await kv(['HGET', 'bj:bal', me.id]); return out({ ...r, bal: Math.floor(+bal * 100) / 100, rides: await myRides(me.id) }); }
    case 'bvr-open': case 'bvr-stop': { boardBust(); const r = b.a === 'bvr-open' ? await startTeam(who, b.amt === 'free' ? 'free' : +b.amt) : await stopTeam(who);   // Blue vs Red team rides (_bluered.js)
      const [bal] = await kv(['HGET', 'bj:bal', me.id]); return out({ ...r, bal: Math.floor(+bal * 100) / 100, rides: await myRides(me.id) }); }
    case 'ride-stop': { boardBust(); const r = await stopRide(who, b.p); if (r.err) return out({ err: r.err, rides: await myRides(me.id) }); const [bal] = await kv(['HGET', 'bj:bal', me.id]); return out({ done: r.done, bal: Math.floor(+bal * 100) / 100, rides: await myRides(me.id) }); }
    case 'edit': { boardBust(); const [kind, key] = String(b.k || '').split('|'), o = editOpts(b);   // edit an open trade (_edit.js): k = 'pr|<long>:<short>' | 'ix|<table>' | 'rd|<player>'
      const r = kind === 'pr' ? await editPair(who, key, o) : kind === 'ix' ? await editTable(who, key, o) : kind === 'rd' ? await editRide(who, key, o) : { err: 'Pick a trade.' };
      const [bal] = await kv(['HGET', 'bj:bal', me.id]); return out({ ...r, bal: Math.floor(+bal * 100) / 100, rides: await myRides(me.id), tables: await myTables(me.id) }); }
    case 'scratch': { const v = await scratchPunch(me.id, b.n); return v ? out({ punch: v }) : out({ err: 'No such punch.' }); } // punch card hole tapped in the lobby
    case 'daily': {
      await sweepDuels().catch(e => console.error('duel sweep', e)); // refunds rock paper scissors duels stuck for 30+ min
      const r = await claimDaily(who);
      if (r.busy) return out({ busy: true });
      if (r.wait !== undefined) return out({ err: 'Already claimed today.', daily: { wait: r.wait, env: true, payday: r.payday, back: 0, bank: 0 } });
      return out({ bal: r.bal, got: r.amt, env: r.env, trouble: r.trouble ? { name: r.trouble.name, icon: r.trouble.icon, take: r.trouble.take, tax: r.trouble.tax } : null, bank: r.bank.length, base: r.base, buffs: buffView(r.buffs), luck: r.luck, weekly: r.weekly, daily: await dailyStatus(me.id) });
    }
    case 'bj': {
      const free = b.mode === 'free', mad = b.mode === 'mad'; // mad = Double Down Madness
      const r = await bjStart(who, int(b.bet, 1, MAX_BET, 20), free ? 'free' : mad ? 'mad' : '', free ? int(b.side, 0, MAX_PUSH22, 0) : 0,
        { pog: free ? int(b.pog, 0, MAX_SIDE, 0) : 0, war: mad ? int(b.war, 0, MAX_SIDE, 0) : 0, match: mad ? int(b.match, 0, MAX_SIDE, 0) : 0, bst: !free && !mad ? int(b.bst, 0, MAX_SIDE, 0) : 0, tlx: !free && !mad ? int(b.tlx, 0, MAX_SIDE, 0) : 0 });
      if (r.err) return out({ err: plain(r.err) });
      if (!r.g.over) await remember(me, free ? 'fb' : mad ? 'mad' : 'bj', r.g.id);
      return out({ bal: r.bal, hand: publicHand(r.g, r.bal) });
    }
    case 'bj-act': return actResult(await handAction(who, String(b.id || '').replace(/[^0-9a-f]/g, ''), String(b.do)), publicHand);
    case 'uth': {
      const r = await uthStart(who, int(b.ante, 1, MAX_ANTE, 10), int(b.trips, 0, MAX_TRIPS, 0));
      if (r.err) return out({ err: plain(r.err) });
      await remember(me, 'uth', r.g.id);
      return out({ bal: r.bal, hand: publicUth(r.g, r.bal) });
    }
    case 'uth-act': return actResult(await uthAction(who, String(b.id || '').replace(/[^0-9a-f]/g, ''), String(b.do)), publicUth);
    case 'tc': {   // Three Card Poker (_threecard.js): deals only when Ante x2 + Pair Plus + 6 Card Bonus is there (the Play bet is held)
      const r = await tcStart(who, int(b.ante, 1, MAX_TC_ANTE, 10), int(b.pp, 0, MAX_PP, 0), int(b.six, 0, MAX_SIX, 0));
      if (r.err) return out({ err: plain(r.err) });
      await remember(me, 'tc', r.g.id);
      return out({ bal: r.bal, hand: publicTc(r.g, r.bal) });
    }
    case 'tc-act': return actResult(await tcAction(who, String(b.id || '').replace(/[^0-9a-f]/g, ''), String(b.do)), publicTc);
    case 'ro-open': case 'ro-bet': return rouletteWeb(req, me, out, b); // the shared #casino roulette table (see _roulette.js)
    case 'cr-bet': case 'cr-roll': case 'cr-down': return crapsWeb(req, me, out, b); // the shared #casino craps table (see _craps.js)
    case 'bac': {
      const side = ['player', 'banker', 'tie'].includes(b.side) ? b.side : 'banker';
      // a short lock per person so a double tap doesn't deal two hands
      const [got] = await kv(['SET', 'ba:lock:' + me.id, '1', 'NX', 'PX', 1500]);
      if (!got) return out({ busy: true });
      const r = await playHand(who, side, int(b.bet, 1, MAX_BET, 20));
      if (r.err) return out({ err: plain(r.err) });
      return out({ bal: r.bal, net: r.net, side, coup: { p: r.c.p, b: r.c.b, ps: r.c.ps, bs: r.c.bs, natural: r.c.natural, winner: r.c.winner } });
    }
  }
  return out({ err: 'Unknown action.' }, 400);
}

/** Entry point from api/discord.js. what = 'login' | 'casino' | 'shop' (Study Cards, see _shop.js) | 'poker' (the poker room, see _poker.js) | 'live' (live tables, see _live.js). sheet() = the cached sheet loader (for Members tab IDs). */
export async function casinoWeb(req, what, sheet) {
  if (!kvUrl() || !kvToken()) return out({ err: "The chip storage isn't connected." }, 503);
  try {
    if (what === 'login') return await login(req, sheet);
    const me = readSession(req);
    if (me) { // the cookie keeps the name from sign-in: use the Members-tab name if the sheet copy in memory has one (no wait on Google)
      const sh = sheet && sheet.peek ? sheet.peek() : null, real = sheetNames(sh)[me.id];
      if (real) me.name = real; else if (!hasIds(sh)) me.guess = true; // a guess never overwrites a stored name (see nameCmd)
    }
    if (what === 'desk') return await deskWeb(req, me, sheet, out); // owner-only gifts (/desk), see _desk.js
    if (what === 'money') return await moneyWeb(req, me, sheet, out); // owner-only money flow (/money), see _money.js
    if (what === 'me') return await meWeb(me, sheet, out); // the sign-in badge (badge.js), see _me.js
    if (what === 'trophy' && req.method === 'GET') return await trophyWeb(req, me, sheet, out);
    if (what === 'fund' && req.method === 'GET') { if (!fundMoved) { fundMoved = true; await fundMigrate().catch(e => console.error('fund move', e)); await fundUnits().catch(e => console.error('fund units', e)); await fundStartAll().catch(e => console.error('fund start', e)); } return out(await fundState(me)); } // the House Fund (/fund), see _fund.js
    if (what === 'events' && req.method === 'GET') return out(await eventsView(me));   // weekly events (/events), see _events.js
    if (what === 'board' && req.method === 'GET') return await boardWeb(req, me, out); // the Board (/board), see _board.js // a player's Trophy room (/trophy), see _trophy.js
    if (what === 'shop' && req.method === 'GET') return await shopWeb(req, me, sheet, out);
    if (what === 'poker' && req.method === 'GET') return await pokerWeb(req, me, sheet, out);
    if (what === 'live' && req.method === 'GET') return await liveWeb(req, me, out);
    if (req.method === 'GET') await Promise.all([jpBackfill(), rakeUncap()]); // one-time catch-ups (see _team.js, _rakeback.js) // one-time: this week's jackpot wins from before 'jackpot paid' (see _team.js)
    if (req.method === 'GET' && new URL(req.url).searchParams.get('jp')) { // the lobby banner's live refresh (once a minute); &vs=1 (every 5th) also redraws Vs the house
      const now = Date.now();
      if (!new URL(req.url).searchParams.get('vs')) {
        if (!jpCache.v || now - jpCache.at >= JP_CACHE_MS) jpCache = { at: now, v: await readJackpot() };
        return out({ jackpot: jpCache.v }, 200, { 'Cache-Control': 'public, max-age=15, s-maxage=30' });
      }
      const wk = weekKey();
      let raw = vsCache.raw && vsCache.wk === wk && now - vsCache.at < JP_CACHE_MS ? vsCache.raw : null;
      let jpw = null;
      if (raw) {
        if (me) [jpw] = await kv(['HGET', 'jpw:' + wk, me.id]);
      } else {
        const res = await kv(['HGETALL', 'jp'], ['HGETALL', 'hs:wk:' + wk], ['HGETALL', 'rb:wk:' + wk], ['HGETALL', 'rb:vol:' + wk], ['HGETALL', 'tm'], ...(me ? [['HGET', 'jpw:' + wk, me.id]] : []));
        raw = res.slice(0, 5);
        vsCache = { at: now, wk, raw };
        jpCache = { at: now, v: jackpotView(raw[0]) };
        jpw = me ? res[5] : null;
      }
      const [jp, hs, net, vol, tm] = raw;
      return out({ jackpot: jackpotView(jp, me ? me.id : null), vs: teamView(hs, net, vol, tm, me ? me.id : null, now, jpw) });
    }
    if (req.method === 'GET' && new URL(req.url).searchParams.get('ro')) return await rouletteWeb(req, me, out); // the roulette table (polled while open)
    if (req.method === 'GET' && new URL(req.url).searchParams.get('cr')) return await crapsWeb(req, me, out); // the craps table (Ably pushes, rare polls)
    if (req.method === 'GET' && new URL(req.url).searchParams.get('rides')) return out(me ? { rides: await myRides(me.id) } : { rides: null }); // the lobby's Riding card (polled while you ride)
    if (req.method === 'GET') return out(await state(me, sheet));
    if (req.method !== 'POST') return out({ err: 'Method not allowed.' }, 405);
    // same-site only: the cookie is SameSite=Lax already; this also refuses posts from other sites
    const o = req.headers.get('origin');
    if (o && new URL(o).host !== (req.headers.get('x-forwarded-host') || new URL(req.url).host)) return out({ err: 'Wrong site.' }, 403);
    if (!me) return out({ err: 'Sign in first.', signedOut: true }, 401);
    if (what === 'shop') return await shopWeb(req, me, sheet, out);
    if (what === 'poker') return await pokerWeb(req, me, sheet, out);
    if (what === 'live') return await liveWeb(req, me, out);
    if (what === 'trophy') return await trophyWeb(req, me, sheet, out);
    if (what === 'events') { // sponsor the pot / join the side pot
      const b = await req.json().catch(() => ({}));
      const [got] = await kv(['SET', 'ev:lock:' + me.id, '1', 'NX', 'PX', 1500]);
      if (!got) return out({ err: 'One moment…' });
      const r = await eventAction(me, b);
      return out(r.err ? r : { ...r, ev: await eventsView(me) });
    }
    if (what === 'fund') { // House Fund buttons (hf-in / hf-out / hf-pay); a short lock so a double tap can't buy in twice
      const b = await req.json().catch(() => ({}));
      const [got] = b.a === 'hf-pay' ? [1] : await kv(['SET', 'hf:lock:' + me.id, '1', 'NX', 'PX', 1500]);   // the profit switch needs no lock
      if (!got) return out({ err: 'One moment…' });
      const r = await fundAction(me, b);
      return out(r.err ? r : { ...r, fund: await fundState(me) });
    }
    return await gameAct(req, me);
  } catch (e) {
    console.error('casino', e);
    return out({ err: "Couldn't reach the chip storage just now. Try again in a moment." }, 500);
  }
}
