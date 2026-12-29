// Blackjack with chips: /daily, /blackjack, /chips, and the Hit / Stand / Double / Split buttons.
//   /daily          +$100 payday: your first claim from Thursday 16:00 UTC on each week (moved off Monday, Nov 28 2026), +$50 for the other days (resets at 16:00 UTC)
//   /blackjack bet  one hand against the dealer, $1 to $2,000 (default $20; was $500 until Dec 6 2026). Blackjack pays 3:2, dealer stands on all 17s,
//                   double on any first two cards, split any two cards of the same value up to 6 hands (split aces get one card each, no re-split)
//                   optional Buster side bet ($0 to $100, Dec 2 2026; side bets were max $25 until Dec 6 2026): pays when the dealer busts, by the cards in the busted hand (BUSTER); the dealer
//                   always plays out when it's down; loses to a dealer blackjack. ~3.7% house edge on our fresh single deck (300M simulated hands)
//                   optional Trilux side bet ($0 to $100, Dec 6 2026): your two cards + the dealer's up card, paid on the deal (TRILUX)
//   /freebet bet push22   Free Bet Blackjack, same chips and buttons: free double on a hard 9/10/11, free split on any pair except
//                   10-value cards (up to 6 hands), dealer hits soft 17, a dealer 22 pushes every hand still standing (blackjack still 3:2),
//                   optional Push 22 side bet ($0 to $25) pays 12:1. A free bet pays even money if its hand wins and costs nothing if it loses.
//                   Pot of Gold side bet ($0 to $25): pays by how many free doubles + free splits the hand got (POG). Six-deck shoe (Nov 26 2026).
//   /madness bet war match   Double Down Madness (mode 'mad', Nov 26 2026): you start with ONE card, the dealer with two (peeks on an ace or 10);
//                   hit or double for every card after: a double adds your whole bet again ($20 -> $40 -> $80), as often as you like.
//                   No splits. A first-card ace gets one more card only. Suited blackjack 2:1, other blackjacks 3:2 (on the whole bet).
//                   Dealer hits soft 17, dealer 22 pushes. Side bets settle on the deal (your first card vs the dealer's up card):
//                   War 1:1 (a tie gives half back), Match suited pair 12:1 / pair 4:1 / same suit 1:1. Six-deck shoe.
//   /chips          leaderboard of everyone's chips
// Balances live in Upstash Redis (Vercel: Storage > Upstash > connect to this project). It sets KV_REST_API_URL and
// KV_REST_API_TOKEN (or UPSTASH_REDIS_REST_URL / _TOKEN); either pair works. Keys: bj:bal, bj:last, bj:name (hashes
// keyed by Discord user ID) and bj:g:<id> (a hand in progress, expires after an hour).
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomInt, randomBytes } from 'node:crypto';

const SITE = 'https://www.thepoker.study';
import { jackpotCmds } from './_jackpot.js';
import { featuredCmds } from './_featured.js';
import { hustleCmds, HUSTLE_LUA, hustleSeen, hustleEvBj } from './_hustle.js';
import { eventCmds, claimEventLuck } from './_events.js';
import { buffReads, activeBuffs, buffView, AURA } from './_buffs.js';
import { oddsFor, luckReads, playedSince, netSince, badDayLuck, snapCmd, diceFor, diceSteps, rollDice, DIE_LUCK, shownLuck, LUCK_MIN, fundHeld, fundLuckRoll, FUND_LUCK } from './_luck.js';
export const MAX_BET = 2000;
/** Most hands one deal can be split into (both games). */
export const MAX_HANDS = 6;
/** Biggest Push 22 side bet on /freebet. */
export const MAX_PUSH22 = 100;
/** Biggest War / Match (Double Down Madness) and Pot of Gold (Free Bet) side bets. */
export const MAX_SIDE = 100;
/** Pot of Gold: payout odds by the number of free bets (free doubles + free splits) the hand got; 7 or more pays the last one. ~3.4% house edge on 6 decks. */
export const POG = [0, 3, 12, 30, 60, 100, 300, 1000];
/** Match: suited pair, pair, same suit (first card vs the dealer's up card). ~3.9% house edge on 6 decks. War: 1:1, a tie gives half back (~3.7%). */
export const MATCH = { sp: 12, p: 4, s: 1 };
/** Buster (classic /blackjack): odds by the number of cards in the dealer's busted hand, 8 or more pays the 8. ~3.7% house edge on a fresh single deck. */
export const BUSTER = { 3: 1, 4: 2, 5: 10, 6: 60, 7: 250, 8: 1000 };
export const busterOdds = n => BUSTER[Math.min(Math.max(n, 3), 8)];
/** Trilux (classic /blackjack, Dec 6 2026, Renato's pick): your first two cards + the dealer's up card. Straight flush 16:1, three of a kind /
 *  straight / flush 10:1 (A-2-3 and Q-K-A count). Paid on the deal, win or lose the hand. Exact over all 22,100 three-card hands from one deck: 3.33% house edge. */
export const TRILUX = { sf: 16, trips: 10, str: 10, fl: 10 };
const TRILUX_NAME = { sf: 'straight flush', trips: 'three of a kind', str: 'straight', fl: 'flush' };
/** { res, pay (incl. the bet back), x, kind } for a Trilux bet on these three cards. */
export function trilux(cards, bet) {
  const r = cards.map(c => RANKS.indexOf(c[0])).sort((a, b) => a - b), fl = cards.every(c => c[1] === cards[0][1]);
  const st = (r[1] === r[0] + 1 && r[2] === r[1] + 1) || (r[0] === 0 && r[1] === 11 && r[2] === 12);
  const k = r[0] === r[2] ? 'trips' : st && fl ? 'sf' : st ? 'str' : fl ? 'fl' : '';
  return k ? { res: 'win', pay: bet * (TRILUX[k] + 1), x: TRILUX[k], kind: TRILUX_NAME[k] } : { res: 'lose', pay: 0 };
}
const DEFAULT_BET = 20, DAY = 24 * 3600e3;
/** Payday: the first claim from Thursday 16:00 UTC on (PAYDAY, a getUTCDay number) pays WEEKLY_CLAIM instead of DAILY, once per
 *  Thursday-to-Thursday stretch. A brand-new player's first claim is that bigger one too. Renato moved it off Monday on Nov 28 2026, so
 *  Monday (team bonus) and Wednesday (rakeback) aren't all the free chips at once. The casino week itself still starts Monday. */
export const WEEKLY_CLAIM = 100, DAILY = 50, PAYDAY = 4;
/** Pay envelope (Dec 8 2026, Renato's pick, mockup https://claude.ai/artifact/SkN1JQMm7Kuyzw2mmuoojv): each claim opens a random
 *  envelope (ENVELOPES, chances add up to 1), then may hit time and a half, double or triple time (CRITS). Payday doubles the roll (in place of the old
 *  flat WEEKLY_CLAIM). Banked days stay a flat DAILY. Average $56.39 a claim (median $50) vs the old flat $50.
 *  Bonus envelope ($70-85) added between Pay and Fat on Dec 15 2026 (Renato: "boost envelopes to the upside"): Thin 50 -> 45%,
 *  Pay 44 -> 38%, Bonus 11%; average $59.73 a claim at luck 0, and every luck level pays at least what it did before.
 *  Luck (Dec 9 2026, _luck.js): the chances below are for luck 0; rollEnvelope(L) uses oddsFor(L) instead (buffs, beg events, tip karma
 *  and hidden bet luck move Thin into Bonus/Fat/Golden). Crits don't change with luck. */
export const ENVELOPES = [
  { k: 'thin', name: 'Thin envelope', icon: '✉️', p: 0.45, lo: 35, hi: 49 },
  { k: 'pay', name: 'Pay envelope', icon: '✉️', p: 0.38, lo: 50, hi: 60 },
  { k: 'bonus', name: 'Bonus envelope', icon: '📨', p: 0.11, lo: 70, hi: 85 },
  { k: 'fat', name: 'Fat envelope', icon: '💌', p: 0.05, lo: 100, hi: 100 },
  { k: 'gold', name: 'Golden envelope', icon: '🧧', p: 0.01, lo: 250, hi: 250 }];
// Time and a half x1.5 at 7.5% added Dec 15 2026 (Renato): average claim at luck 0 $59.73 -> $61.82.
export const CRITS = [{ x: 3, p: 0.01, name: 'TRIPLE TIME', icon: '🔥' }, { x: 2, p: 0.05, name: 'DOUBLE TIME', icon: '⏱️' }, { x: 1.5, p: 0.075, name: 'TIME AND A HALF', icon: '⏳' }];
/** One roll at luck L: { k, name, icon, v (envelope $), x (1/2/3), crit (name or ''), amt (v * x) }. crypto randomInt, in 1/10,000ths. */
export function rollEnvelope(L = 0) {
  const pick = list => { let u = randomInt(10000) / 10000; for (const e of list) { if (u < e.p) return e; u -= e.p; } return null; };
  const o = oddsFor(L), envs = ENVELOPES.map(e => ({ ...e, p: o[e.k] / 100 }));
  const e = pick(envs) || envs[envs.length - 1], c = pick(CRITS), v = e.lo + randomInt(e.hi - e.lo + 1), x = c ? c.x : 1;
  return { k: e.k, name: e.name, icon: e.icon, v, x, crit: c ? c.name : '', critIcon: c ? c.icon : '', amt: v * x };
}
/** Payroll trouble (Dec 11 2026, Renato's pick, mockup https://claude.ai/artifact/EAq3eR43DDJNGEJsbnAPjS): so players don't just sit on
 *  chips and claim, the bigger your balance when you open the envelope, the more likely something happens to it (TROUBLE.tiers, by
 *  balance; under $1,000 never). One event (TROUBLE_EVENTS by weight) takes a share of TODAY's envelope (after payday x2 and double/triple
 *  time), never more than half and never the back pay. The IRS only comes from TROUBLE.irsFrom up (anyone else gets pickpocketed) and
 *  adds back taxes: 1% of the balance, at most $50. Everything taken goes into the jackpot pot (jp), not the house books. */
export const TROUBLE = { tiers: [[10000, 0.20], [5000, 0.15], [2000, 0.10], [1000, 0.05]], irsFrom: 5000, irsPct: 0.01, irsMax: 50 };
export const TROUBLE_EVENTS = [
  { k: 'bar', name: 'Bar tab', icon: '🍺', w: 35, cut: 0.25, lines: ['🍺 {P} ordered bottle service and put it on your tab.', '🍺 Somebody opened a tab in your name. It was not a cheap night.', '🍺 You bought a round for the bar. You don\'t remember why.'] },
  { k: 'spill', name: 'Coffee spill', icon: '☕', w: 25, shrink: true, lines: ['☕ {P} spilled coffee on your envelope. A few bills are unreadable.', '☕ Someone spilled coffee on your envelope. A few bills are unreadable.'] },
  { k: 'pick', name: 'Pickpocketed', icon: '👛', w: 30, cut: 0.5, lines: ['👛 The envelope was opened before it got to you. Half of it is gone.', '👛 Someone lifted your envelope on the walk over. {P} swears it wasn\'t them.'] },
  { k: 'irs', name: 'IRS audit', icon: '🧾', w: 10, cut: 0.5, irs: true, lines: ['🧾 The IRS noticed how many chips you\'re sitting on and took their cut, plus back taxes.'] }];
/** % chance (0-1) of payroll trouble at this balance. */
export const troubleChance = bal => (TROUBLE.tiers.find(([m]) => +bal >= m) || [0, 0])[1];
/** Luck keeps payroll trouble away (Renato, Dec 12 2026): each luck point at the claim cuts the chance 10%, +10 = none. Only read, never used up here. */
export const luckGuard = L => Math.max(0, 1 - Math.max(0, +L || 0) / 10);
/** Maybe roll payroll trouble on an opened envelope (env from rollEnvelope, mult = 2 on payday): null, or
 *  { k, name, icon, lines, take (off today's envelope), tax (IRS back taxes off the balance) }. */
export function rollTrouble(bal, env, mult = 1, L = 0) {
  const p = troubleChance(bal) * luckGuard(L);
  if (!p || randomInt(10000) >= p * 10000) return null;
  let u = randomInt(TROUBLE_EVENTS.reduce((a, e) => a + e.w, 0)), e = TROUBLE_EVENTS[0];
  for (const x of TROUBLE_EVENTS) { if (u < x.w) { e = x; break; } u -= x.w; }
  if (e.irs && +bal < TROUBLE.irsFrom) e = TROUBLE_EVENTS.find(x => x.k === 'pick');
  return { k: e.k, name: e.name, icon: e.icon, lines: e.lines, ...troubleCost(e, env, mult, bal) };
}
/** What an event takes: { take, tax }. Coffee spill = the envelope one size smaller (same spot in the smaller range; a Thin one loses $10). */
export function troubleCost(e, env, mult, bal) {
  const x = env.x || 1, tot = env.v * x * mult, r2 = n => Math.round(n * 100) / 100;
  let take;
  if (e.shrink) {
    const i = ENVELOPES.findIndex(z => z.k === env.k), cur = ENVELOPES[i], down = ENVELOPES[i - 1];
    const nv = !down ? env.v - 10 : down.lo + Math.round((env.v - cur.lo) / Math.max(1, cur.hi - cur.lo) * (down.hi - down.lo));
    take = (env.v - nv) * x * mult;
  } else take = tot * e.cut;
  return { take: r2(Math.min(tot / 2, Math.max(0, take))), tax: e.irs ? r2(Math.min(TROUBLE.irsMax, +bal * TROUBLE.irsPct)) : 0 };
}
/** The daily claim resets once a day at this hour (UTC), instead of 24 hours after your last claim. */
export const DAILY_RESET_UTC = 16;
/** The most recent reset time (ms) at or before now. */
export const lastReset = (now = Date.now()) => { const d = new Date(now), r = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), DAILY_RESET_UTC); return r > now ? r - DAY : r; };
/** ms until the next claim (0 = can claim now). */
const dailyWait = (last, now = Date.now()) => !last || +last < lastReset(now) ? 0 : lastReset(now) + DAY - now;
/** Stacking (Nov 30 2026, Renato's pick, mockup https://claude.ai/artifact/8uVxudMt91i8a785YehcHF): days you skip wait for you, up to
 *  BANK_MAX of them on top of today's claim (so 3 claims at most). Each banked day pays a flat DAILY: buffs and payday only boost today's
 *  claim, so nobody saves days for a big buff. Only days from BANK_FROM (the launch reset) count. Worked out from bj:last, no new keys. */
export const BANK_MAX = 2, BANK_FROM = Date.UTC(2026, 11, 1, DAILY_RESET_UTC);
/** The start times (ms) of the days skipped since the last claim that a claim now also pays (oldest first, at most BANK_MAX). */
export const bankedDays = (last, now = Date.now()) => {
  if (!last) return [];
  const today = lastReset(now), out = [];
  for (let r = today - DAY; r >= lastReset(+last) + DAY && r >= BANK_FROM && out.length < BANK_MAX; r -= DAY) out.unshift(r);
  return out;
};

export const BLACKJACK_COMMANDS = [
  { name: 'daily', description: 'Open your pay envelope: random chips, doubled on payday (Thursday). Resets 16:00 UTC', type: 1 },
  { name: 'luck', description: 'Your luck for the next /daily envelope (buffs, /beg events, tips)', type: 1 },
  { name: 'blackjack', description: 'Play a hand of blackjack', type: 1,
    options: [{ type: 4, name: 'bet', description: `How much to bet ($1 to $${MAX_BET}, default $${DEFAULT_BET})`, min_value: 1, max_value: MAX_BET, required: false },
      { type: 4, name: 'buster', description: `Buster side bet: the dealer busts, pays 1:1 up to 1,000:1 by the dealer's cards ($0 to $${MAX_SIDE})`, min_value: 0, max_value: MAX_SIDE, required: false },
      { type: 4, name: 'trilux', description: `Trilux: your 2 cards + dealer's up card. Flush/straight/trips 10:1, straight flush 16:1 ($0-$${MAX_SIDE})`, min_value: 0, max_value: MAX_SIDE, required: false }] },
  { name: 'freebet', description: 'Free Bet Blackjack: free doubles on 9-11, free splits, dealer 22 pushes', type: 1,
    options: [{ type: 4, name: 'bet', description: `How much to bet ($1 to $${MAX_BET}, default $${DEFAULT_BET})`, min_value: 1, max_value: MAX_BET, required: false },
      { type: 4, name: 'push22', description: `Push 22 side bet, pays 12:1 if the dealer ends on 22 ($0 to $${MAX_PUSH22})`, min_value: 0, max_value: MAX_PUSH22, required: false },
      { type: 4, name: 'potofgold', description: `Pot of Gold side bet, pays 3:1 up to 1,000:1 for the free bets you get ($0 to $${MAX_SIDE})`, min_value: 0, max_value: MAX_SIDE, required: false }] },
  { name: 'madness', description: 'Double Down Madness: start with one card, double as often as you like, dealer 22 pushes', type: 1,
    options: [{ type: 4, name: 'bet', description: `How much to bet ($1 to $${MAX_BET}, default $${DEFAULT_BET})`, min_value: 1, max_value: MAX_BET, required: false },
      { type: 4, name: 'war', description: `War side bet: your first card beats the dealer's up card, 1:1 ($0 to $${MAX_SIDE})`, min_value: 0, max_value: MAX_SIDE, required: false },
      { type: 4, name: 'match', description: `Match side bet: your first card vs the dealer's up card, up to 12:1 ($0 to $${MAX_SIDE})`, min_value: 0, max_value: MAX_SIDE, required: false }] },
  { name: 'chips', description: 'Blackjack chip leaderboard', type: 1 },
];

// ---------- storage (Upstash REST: one HTTP call per batch of commands) ----------
export const kvUrl = () => process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
export const kvToken = () => process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
// counts writes that put someone in ac:dirty (accolade counters, which jackpot wins also bump), so discord.js can skip the
// after-answer title + jackpot checks on poker room / live table requests that counted nothing (Nov 25 2026, saves Redis commands).
// Shared by concurrent requests on one instance: a false "something changed" only means an extra check, never a missed one.
export const kvMarks = { n: 0 };
// Jackpot wins seen by kv() during one site request (Nov 26 2026, the gold card): the site wraps a game request in
// jpSink.run([], ...) and every jackpot EVAL (see jackpotCmds in _jackpot.js) that paid out lands in that list as
// { id, name, game, win }, so the page can play the win without any extra Redis reads. Discord requests have no list: nothing happens.
export const jpSink = new AsyncLocalStorage();
// kvHooks.onJackpot (Dec 3 2026, saves Redis commands): set by discord.js, called whenever kv() sees a jackpot EVAL pay out, on any
// route (Discord, site, live tables, roulette), so the #casino win post goes out right away instead of every request checking jp:news.
// Fresh pot round (Dec 14 2026, see JP.fresh in _jackpot.js): when the round after a jackpot hit ends, as this instance last heard it
// from a jackpot EVAL answer ('-<ms>') or saw a hit itself. While it's on, feedCmds counts $5+ house hands in jp:fr (freshCmd).
export const jpFresh = { until: 0 };
const FRESH = { every: 10, max: 3, minBet: 5 };   // keep in step with JP.fresh / JP.minBet in _jackpot.js
const freshCmd = (me, game, wager) => me && me.id && HOUSE_GAMES.has(game) && (+wager || 0) >= FRESH.minBet && Date.now() < jpFresh.until ? [['HINCRBY', 'jp:fr', me.id, 1]] : [];
export const kvHooks = { onJackpot: null, onRide: null, onIndex: null, onPunch: null, onHustle: null };
// Back them rides (Dec 2026, see _ride.js): feedCmds adds HGETALL rd:on:<player> to every ridden-game hand, with the hand's main-bet
// result kept here (rideInfo, keyed by that command); kv() hands a non-empty answer to kvHooks.onRide (set by _ride.js) before it
// returns, and remembers how many people ride each player (rideCount) so the Discord reply can show "🎯 N riding".
const rideInfo = new WeakMap();
export const rideCount = new Map();
export const RIDE_GAMES = new Set(['blackjack', 'free bet', 'madness', 'UTH', 'baccarat', 'three card', 'craps']);
/** The Back button under a finished hand (Discord; pressed = rideButton in _ride.js). */
export const backButton = (id, name) => ({ type: 2, style: 2, label: `Back ${String(name || 'them').slice(0, 30)}`, emoji: { name: '🎯' }, custom_id: `rd:pick:${id}` });
export const ridingTag = id => { const n = rideCount.get(id) || 0; return n ? ` · 🎯 ${n} riding` : ''; };
// EXPIRE on a weekly hash once per warm instance per key instead of on every hand (Dec 3 2026, saves ~3-7 Redis commands a hand).
// The Monday cron sets them again on last week's keys (weeklyExpires), in case an instance's first write failed.
const expSeen = new Set();
/** true the first time this instance sees `key` (then the caller sends the EXPIRE), false after */
export const expFirst = key => { if (expSeen.has(key)) return false; if (expSeen.size > 500) expSeen.clear(); expSeen.add(key); return true; };
export const expOnce = (key, ttl) => expFirst(key) ? [['EXPIRE', key, ttl]] : [];
// Punch card punches seen by kv() (Dec 2026, see PUNCH in _featured.js): Discord replies (discord.js) and site game requests (_casino.js)
// run inside punchSink.run([], ...) and every Game of the Week count EVAL that punched a hole lands here as { id, n, prize }.
export const punchSink = new AsyncLocalStorage();
// A null command (e.g. nameCmd when the name is already stored) is skipped and answers null in its place, so callers keep their positions.
export async function kv(...cmds) {
  if (cmds.some(c => c && c.includes('ac:dirty') && (c[0] === 'SADD' || c[0] === 'EVAL'))) kvMarks.n++;
  const send = cmds.filter(Boolean);
  let got = [];
  if (send.length) {
    const r = await fetch(kvUrl().replace(/\/$/, '') + '/pipeline', { method: 'POST', headers: { Authorization: `Bearer ${kvToken()}`, 'Content-Type': 'application/json' }, body: JSON.stringify(send) });
    if (!r.ok) throw new Error('storage said ' + r.status);
    got = await r.json();
  }
  let at = 0;
  const out = cmds.map(c => c ? got[at++] : { result: null });
  const sink = jpSink.getStore();
  // jackpot EVAL: KEYS start at [3] ('jp', 'bj:bal', ...), ARGV at [11]: id, ..., [17] name, [18] game. It returns the amount won or '0'.
  let paid = false;
  cmds.forEach((c, i) => { if (c && c[0] === 'EVAL' && c[3] === 'jp' && c[4] === 'bj:bal' && out[i] && +out[i].result > 0) { paid = true; if (sink) sink.push({ id: c[11], name: c[17], game: c[18], win: +out[i].result }); } });
  // fresh pot round + early bird (see the top of JACKPOT in _jackpot.js): '-<ms>' = a round is on until then, 'e<amt>' = an early bird paid
  let early = false;
  cmds.forEach((c, i) => { if (!(c && c[0] === 'EVAL' && c[3] === 'jp' && c[4] === 'bj:bal' && out[i])) return;
    const r = String(out[i].result || '');
    if (r[0] === '-') jpFresh.until = Math.max(jpFresh.until, +r.slice(1) || 0);
    else if (r[0] === 'e') early = true;
    else if (+r > 0) jpFresh.until = lastReset() + 2 * DAY; });
  // every FRESH.every hands counted during the round = +1 shown luck (lk, used by the next /daily), up to FRESH.max
  const luck = [];
  cmds.forEach((c, i) => { if (c && c[0] === 'HINCRBY' && c[1] === 'jp:fr' && out[i]) { const n = +out[i].result; if (n > 0 && n % FRESH.every === 0 && n <= FRESH.every * FRESH.max) luck.push(['HINCRBY', 'lk', c[2], 1]); } });
  if (luck.length) try { await kv(...luck); } catch (e) { console.error('fresh luck', e); }
  if ((paid || early) && kvHooks.onJackpot) try { kvHooks.onJackpot(); } catch (e) { console.error('jackpot hook', e); }
  // the move STOCK_LUA really applied (smaller than s[8] when the cushion under 100 kicked in)
  const applied = s => { const r = out[cmds.indexOf(s)], m = r && String(r.result || '').split('|')[1]; return m !== undefined && m !== '' && isFinite(+m) ? +m : +s[8]; };
  // The Board: a jackpot hand counts as a STOCK.cap (4x) win for the player's price (Renato, Dec 11 2026), so the STOCK EVAL sent with it is corrected here
  if (paid) for (const [i, c] of cmds.entries()) {
    if (!(c && c[0] === 'EVAL' && c[3] === 'jp' && c[4] === 'bj:bal' && out[i] && +out[i].result > 0)) continue;
    const s = cmds.find(x => x && x[0] === 'EVAL' && x[1] === STOCK_LUA && x[7] === c[11]);
    if (!s) continue;
    const delta = Math.log(1 + STOCK.step * STOCK.cap) - applied(s), game = String(s[10]).split('|')[1];
    const nm = String(c[17] || 'Someone').replace(/[*_~`|]/g, '');
    try { await kv(['EVAL', JACKPOT_STOCK, 2, s[3], s[6], s[7], delta.toFixed(6), s[9], STOCK.cap + '|' + game + '|jp',
      JSON.stringify({ t: Date.now(), s: `💥 **${nm}** hit the jackpot. Counts as a ${STOCK.cap}x win: stock up ${(STOCK.step * STOCK.cap * 100).toFixed(1)}%.` })]); } catch (e) { console.error('jackpot stock', e); }
  }
  // Early bird (Dec 14 2026, Renato: "add the early bird bump"): the hand that takes it counts as a STOCK.early (1x) win for the player's price,
  // history entry '|eb' (🐣 on the chart). Rides keep the hand's own result. Skipped when the same hand also hit the main jackpot (above).
  if (early) for (const [i, c] of cmds.entries()) {
    if (!(c && c[0] === 'EVAL' && c[3] === 'jp' && c[4] === 'bj:bal' && out[i] && String(out[i].result || '')[0] === 'e')) continue;
    const s = cmds.find(x => x && x[0] === 'EVAL' && x[1] === STOCK_LUA && x[7] === c[11]);
    if (!s) continue;
    const delta = Math.log(1 + STOCK.step * STOCK.early) - applied(s), game = String(s[10]).split('|')[1];
    const nm = String(c[17] || 'Someone').replace(/[*_~`|]/g, '');
    try { await kv(['EVAL', JACKPOT_STOCK, 2, s[3], s[6], s[7], delta.toFixed(6), s[9], STOCK.early + '|' + game + '|eb',
      JSON.stringify({ t: Date.now(), s: `🐣 **${nm}** grabbed the early bird. Counts as a ${STOCK.early}x win: stock up ${(STOCK.step * STOCK.early * 100).toFixed(1)}%.` })]); } catch (e) { console.error('early bird stock', e); }
  }
  // Back them: a ridden player's hand (see rideInfo above)
  for (let i = 0; i < cmds.length; i++) {
    const c = cmds[i], info = c && rideInfo.get(c), res = out[i] && out[i].result;
    if (info) {
      const id = String(c[1]).slice(6), n = Array.isArray(res) ? res.filter((v, k) => k % 2 && v !== 'pair' && !String(v).includes('"d":1')).length : 0;   // backers only (not the pair marker)
      if (n) rideCount.set(id, n); else rideCount.delete(id);
      if (Array.isArray(res) && res.length && kvHooks.onRide) {
        const jpAt = cmds.findIndex((x, k) => x && x[0] === 'EVAL' && x[3] === 'jp' && x[4] === 'bj:bal' && x[11] === id && out[k] && +out[k].result > 0);
        try { await kvHooks.onRide(id, res, { ...info, jp: jpAt >= 0 ? +out[jpAt].result : 0 }); } catch (e) { console.error('ride hook', e); }
      }
    } else if (c && c[0] === 'EVAL' && c[1] === INDEX_LUA && +res > 0 && kvHooks.onIndex) {   // Tables: a table ride may need closing (take profit, stop loss, $0, hands done)
      try { await kvHooks.onIndex([...(+res & 1 ? ['all'] : []), ...(+res & 2 ? [c[7]] : [])]); } catch (e) { console.error('table hook', e); }
    }
  }
  // Game of the Week count EVAL (featuredCmds): KEYS [3] gw:<week> .. [10], ARGV from [11]: id, net, keep, wager, prize (.. [23] big, [24] bigHole). Returns the punch number or 0.
  // kvHooks.onPunch (_featured.js) may re-roll the prize with luck (pays the difference) and answers the prize that stands.
  const ps = punchSink.getStore();
  for (const [i, c] of cmds.entries()) {
    if (!(c && c[0] === 'EVAL' && c[2] === 8 && String(c[3]).startsWith('gw:') && out[i] && +out[i].result > 0)) continue;
    const id = c[11], n = +out[i].result;
    let prize = c[24] != null && n === +c[24] ? +c[23] : +c[15];   // the secret big hole (ARGV[14]) pays ARGV[13] (PUNCH.big), else ARGV[5]
    if (kvHooks.onPunch) try { prize = await kvHooks.onPunch(id, n, prize); } catch (e) { console.error('punch hook', e); }
    if (ps) ps.push({ id, n, prize });
  }
  // Side Hustle (_hustle.js): every answered mission EVAL goes to the request's hustleSink (site line / Discord footer + note); the 3rd finish fires the round post
  for (const [i, c] of cmds.entries()) if (c && c[0] === 'EVAL' && c[1] === HUSTLE_LUA && out[i] && !out[i].error) hustleSeen(c, out[i].result);
  return out.map(x => { if (x.error) throw new Error(x.error); return x.result; });
}

// Takes chips in one step (check + take inside Redis), so two games started at once can't both spend the same chips.
// ARGV[1] = user, ARGV[2] = amount. Returns the new balance, or '-1' if they don't have that many.
export const DEBIT = "local b=tonumber(redis.call('HGET',KEYS[1],ARGV[1]) or '0') if b<tonumber(ARGV[2]) then return '-1' end return redis.call('HINCRBYFLOAT',KEYS[1],ARGV[1],-tonumber(ARGV[2]))";
/** Takes amt chips from id: { bal } (new balance) or { short: true, had } (had = their balance, null if they have none). */
export async function takeChips(id, amt) {
  const [left] = await kv(['EVAL', DEBIT, 1, 'bj:bal', id, amt]);
  if (String(left) !== '-1') return { bal: +left };
  const [b] = await kv(['HGET', 'bj:bal', id]);
  return { short: true, had: b === null ? null : +b };
}

// ---------- cards ----------
const RANKS = 'A23456789TJQK', SUITS = 'SHDC';
/** A shuffled deck; decks = 6 for the six-deck shoe (Free Bet + Double Down Madness, shuffled every hand). */
export const freshDeck = (decks = 1) => { const d = []; for (let n = 0; n < decks; n++) for (const r of RANKS) for (const s of SUITS) d.push(r + s);
  for (let k = d.length - 1; k > 0; k--) { const j = randomInt(k + 1); [d[k], d[j]] = [d[j], d[k]]; } return d; };
const cardVal = c => c[0] === 'A' ? 1 : 'TJQK'.includes(c[0]) ? 10 : +c[0];
export function total(cards) {
  let t = 0, aces = 0; for (const c of cards) { t += cardVal(c); if (c[0] === 'A') aces++; }
  const soft = aces > 0 && t + 10 <= 21; return { t: soft ? t + 10 : t, soft };
}
const natural = h => h.cards.length === 2 && !h.split && total(h.cards).t === 21;
/** Double Down Madness side bets, settled from the player's first card and the dealer's up card: { war, match } payouts (incl. the bet back). */
const hi = c => c[0] === 'A' ? 14 : 'TJQK'.indexOf(c[0]) >= 0 ? 10 + 'TJQK'.indexOf(c[0]) : +c[0];
export function madSides(me, up, war, match) {
  const w = !war ? null : hi(me) > hi(up) ? { res: 'win', pay: war * 2 } : hi(me) === hi(up) ? { res: 'tie', pay: war / 2 } : { res: 'lose', pay: 0 };
  const pair = me[0] === up[0], suit = me[1] === up[1], x = pair && suit ? MATCH.sp : pair ? MATCH.p : suit ? MATCH.s : 0;
  const m = !match ? null : x ? { res: 'win', pay: match * (x + 1), x, kind: pair && suit ? 'suited pair' : pair ? 'pair' : 'same suit' } : { res: 'lose', pay: 0 };
  return { war: w, match: m };
}

// commas + cents on every amount, same as the site ($12,480.50) (Renato, Nov 25 2026)
export const money = n => (n < 0 ? '−' : '') + '$' + Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const json = body => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
export const quiet = content => json({ type: 4, data: { content, flags: 64, allowed_mentions: { parse: [] } } });

// Names: a player linked on the Members tab (Discord ID column) always shows their sheet name; anyone else their server nickname,
// then Discord display name. Chip commands answer from the sheet copy in memory, which is empty on a cold start, so a name picked
// then is only a guess: nameCmd() lets a guess fill a blank bj:name but never overwrite one (it used to flip linked players back to
// their Discord name). Lists that have the sheet at hand also swap in sheet names as they're shown (sheetNames).
export function whoIs(i, s) {
  const u = (i.member && i.member.user) || i.user || {};
  const sheetName = s && s.ids ? Object.keys(s.ids).find(n => s.ids[n] === u.id) : null;
  return { id: u.id, name: sheetName || (i.member && i.member.nick) || u.global_name || u.username || 'Someone', ...(hasIds(s) ? {} : { guess: true }) };
}
/** True when a sheet copy has the Members tab's Discord IDs (a failed Members read leaves them empty: names from it are guesses). */
export const hasIds = s => !!(s && s.ids && Object.keys(s.ids).length);
/** { discordId: Members-tab name } from a sheet copy (its ids are { name: discordId }). */
export function sheetNames(s) {
  const o = {}; for (const [n, id] of Object.entries((s && s.ids) || {})) if (id) o[id] = n;
  return o;
}
/** The Redis command that saves a player's shown name (see whoIs). */
/** Shown names of every casino player but `meId`, from an HGETALL bj:name reply (sheet names win when a sheet copy is at hand).
 *  The funny /daily and /beg lines name these people as bold text. They used to be <@id> mentions, but with pings off Discord only
 *  shows the name when the reader's app already has that member loaded (never inside an embed), so people saw "@unknown-user". */
export function otherNames(raw, meId, s) { return otherPlayers(raw, meId, s).map(p => p.name); }
/** Same as otherNames, with ids: [{ id, name }] (name already bold-safe). The /beg pickpocket hands the chips to one of these. */
export function otherPlayers(raw, meId, s) {
  const sn = sheetNames(s), out = [];
  for (let k = 0; k + 1 < (raw || []).length; k += 2) {
    const id = raw[k], n = String(sn[id] || raw[k + 1] || '').replace(/[<>@]/g, '').trim().replace(/[\\*_~`|]/g, '\\$&');
    if (id && id !== meId && n) out.push({ id, name: n });
  }
  return out;
}
// Dec 12 2026 (saves a Redis command on most hands): a name this instance already stored isn't written again. null = skipped by kv().
const namesSent = new Map();
export const nameCmd = me => { const k = (me.guess ? '?' : '') + me.name;
  if (namesSent.get(me.id) === k) return null;
  if (namesSent.size > 2000) namesSent.clear(); namesSent.set(me.id, k);
  return [me.guess ? 'HSETNX' : 'HSET', 'bj:name', me.id, me.name]; };
export const noStorage = () => quiet("Blackjack isn't set up yet: the site needs its chip storage (Upstash) connected in Vercel.");

// "Just now" feed on the site's /casino page: the last 300 finished hands, spins, duels and daily claims from Discord and the site.
// me.src is 'site' for the website; Discord players have no src.
// stats = extra counts for the casino accolades, e.g. { naturals: 1 } (see statCmds); stats.ride = Back them (rideCmd), stats.hu = the hand's Side Hustle events (_hustle.js).
export const feedCmds = (me, game, net, wager = 0, stats = {}) => { const { ride, hu, ...st } = stats || {}; return [
  ['LPUSH', 'cas:feed', JSON.stringify({ id: me.id, name: me.name, game, net: Math.round(net * 100) / 100, src: me.src || 'discord', at: Date.now() })],
  ...(Math.random() < 0.1 ? [['LTRIM', 'cas:feed', 0, FEED_KEEP - 1]] : []), ...houseCmds(me.id, game, net, wager), ...(HOUSE_GAMES.has(game) ? [...jackpotCmds(me, game, net, wager), ...featuredCmds(me.id, game, net, wager, me.src), ...freshCmd(me, game, wager), ...hustleCmds(me, game, wager, hu), ...eventCmds(me, game, net, wager, hu, ride)] : []), ...statCmds(me.id, game, net, st), ...rideCmd(me, game, ride)]; };
/** Back them (see _ride.js): one HGETALL of the player's riders on every ridden-game hand; ride = { m: main-bet net, b: main bet, t: 1 for an obvious throw, o: 1 = baccarat Tie (not faded) }. */
function rideCmd(me, game, ride) {
  if (!me || !me.id || !RIDE_GAMES.has(game) || !ride || !(+ride.b > 0)) return [];
  const c = ['HGETALL', 'rd:on:' + me.id];
  rideInfo.set(c, { game, m: Math.round((+ride.m || 0) * 100) / 100, b: +ride.b, t: ride.t ? 1 : 0, o: ride.o ? 1 : 0 });
  return [c, ...stockCmd(me, game, ride)];
}

// ---------- The Board (/board, Dec 2026, Renato's pick, mockup https://claude.ai/artifact/1fgkRzQx75seJ6MPrS1bZ6) ----------
// Every player is a "stock" that starts each quarter at 100.00. Each ridden-game hand with a $5+ main bet (not an obvious throw)
// multiplies it by 1 + STOCK.step x (main result / main bet, capped at +-STOCK.cap, + STOCK.edge[game]). The edge added back is the
// game's house edge (math, per main bet) plus step x variance / 2, so average luck leaves the price flat however much someone plays
// (checked by simulation). Bet size never matters. A baccarat Tie bet uses its own number (o = 1). UTH counts result / (ante + blind),
// like a blackjack double counts 2x, so a fold is -1 and a winning 4x bet about +2.5 (Dec 11 2026: dividing by ante + blind + play
// made every fold a full -1 against small wins, and UTH prices sank ~65% per 1,000 hands).
// Kept as the log of price / 100 so it adds up: sk:lp:<quarter> hash id -> log price; sk:o:<day> hash id -> log price at the day's
// first hand (today's change); sk:t hash id -> last hand ms (the Board lists players with a hand in the last 30 days);
// sk:h:<quarter>:<id> list "ms|logprice|x|game" newest first (charts, 3,000 kept). <quarter> = '2026-Q4' from the daily reset
// (quarterOf), so a new quarter starts at 100.00 by itself at its first 4 PM reset. One EVAL (~4 billed calls) a hand.
// skew (Renato, Dec 13 2026): a little extra on every hand, so good play creeps up (~+0.3% per 100 hands) instead of staying flat.
export const STOCK = { step: 0.006, cap: 4, early: 1, min: 5, keep: 2999, skew: 0.005, cushion: 0.15,
  // three card (Dec 15 2026): x = main result / ante (a fold = -1, Play counts like a blackjack double), edge solved exactly over every deal (Q-6-4 play)
  // craps (Dec 23 2026, Renato): only Pass / Don't Pass move the price, x = the line bet's result / the line bet (+1, -1, 0 on a Don't Pass 12),
  // Odds and every other bet left out; edge = the line's house edge (1.41% Pass, 1.36% Don't) + step x E[x^2] / 2
  edge: { blackjack: 0.0029, 'free bet': 0.0168, madness: 0.0175, UTH: 0.042, baccarat: 0.0141, 'three card': 0.0513, craps: 0.0168, tie: 0.531 } };
/** '2026-Q4': the quarter of the casino day (from the 4 PM reset) that `now` falls in. */
export const quarterOf = (now = Date.now()) => { const d = new Date(lastReset(now)); return d.getUTCFullYear() + '-Q' + (Math.floor(d.getUTCMonth() / 3) + 1); };
/** The price move (log) for one hand: x = main result / main bet. */
export const stockMove = (x, game, tie) => Math.log(1 + STOCK.step * (Math.max(-STOCK.cap, Math.min(STOCK.cap, x)) + (tie ? STOCK.edge.tie : STOCK.edge[game] || 0) + STOCK.skew));
// Cushion under 100 (Dec 25 2026, Renato: "create the cushion for under 100", then "need it very slight"): a LOSING hand on a stock already below
// 100.00 moves it only 1 / (1 + STOCK.cushion x |log price|) of the normal drop (0.15: 52 = 91%, 76 = 96%, 95 = 99%). Wins and stocks at 100+ move as before.
// Price only: rides still pay the hand's own result (x + edge + skew); pairs and Blue vs Red follow the price, so they feel it. Tables untouched.
// The second HINCRBYFLOAT runs only on a cushioned hand. Returns 'lp|move applied' (the jackpot / early bird fix-ups below read the move).
const STOCK_LUA = "local mv=tonumber(ARGV[2]) local lp=redis.call('HINCRBYFLOAT',KEYS[1],ARGV[1],ARGV[2]) local old=tonumber(lp)-mv "
  + "if mv<0 and old<0 then local cm=mv/(1+" + STOCK.cushion + "*(-old)) lp=redis.call('HINCRBYFLOAT',KEYS[1],ARGV[1],string.format('%.6f',cm-mv)) mv=cm end "
  + "if ARGV[7]~='0' then redis.call('HSETNX',KEYS[2],ARGV[1],tostring(old)) end "
  + "local nw=redis.call('HSET',KEYS[3],ARGV[1],ARGV[3]) redis.call('LPUSH',KEYS[4],ARGV[3]..'|'..lp..'|'..ARGV[4]) "
  + "if ARGV[5]=='1' then redis.call('LTRIM',KEYS[4],0," + 2999 + ") redis.call('EXPIRE',KEYS[2],172800) redis.call('EXPIRE',KEYS[4],10368000) end "
  + "if nw==1 then redis.call('LPUSH','rd:wire',ARGV[6]) redis.call('LTRIM','rd:wire',0,29) end return lp..'|'..string.format('%.6f',mv)";
// KEYS sk:lp:<q>, sk:h:<q>:<id>; ARGV id, log move to add, hand ms, "x|game|jp" (the newest history entry is rewritten if it's that hand), wire line
const JACKPOT_STOCK = "local lp=redis.call('HINCRBYFLOAT',KEYS[1],ARGV[1],ARGV[2]) local h=redis.call('LINDEX',KEYS[2],0) "
  + "if h and string.sub(h,1,string.len(ARGV[3])+1)==ARGV[3]..'|' then redis.call('LSET',KEYS[2],0,ARGV[3]..'|'..lp..'|'..ARGV[4]) end "
  + "redis.call('LPUSH','rd:wire',ARGV[5]) redis.call('LTRIM','rd:wire',0,29) return lp";
function stockCmd(me, game, ride) {
  if (ride.t || !(+ride.b >= STOCK.min)) return [];
  const now = Date.now(), x = (+ride.m || 0) / +ride.b, dl = stockMove(x, game, ride.o), q = quarterOf(now), day = new Date(lastReset(now)).toISOString().slice(0, 10);
  const hk = 'sk:h:' + q + ':' + me.id, tidy = expFirst(hk) || Math.random() < 0.04 ? '1' : '0';
  // ARGV[7]: '1' = write today's open (HSETNX sk:o), sent only on this instance's first hand of the day for this player (saves a call a hand)
  return [['EVAL', STOCK_LUA, 4, 'sk:lp:' + q, 'sk:o:' + day, 'sk:t', hk, me.id, dl.toFixed(6), now, Math.round(x * 100) / 100 + '|' + game, tidy,
    JSON.stringify({ t: now, s: `🔔 New listing: **${String(me.name || 'Someone').replace(/[*_~`|]/g, '')}** is on the board.` }), expFirst('sk:o:' + day + ':' + me.id) ? '1' : '0'], ...indexCmd(me, game, x, ride.o, now, q, day)];
}

// ---------- Tables: index stocks on the Board (Dec 2026, Renato's "ship", mockup = the Board artifact's TABLES tab) ----------
// $STUDY (players vs the house) moves with every hand that moves a player stock; $BJ $FREE $MAD $UTH $BAC only with their own game.
// Same idea as STOCK at a quarter of the step (INDEX.step 0.15% a hand): x capped at +-STOCK.cap, plus INDEX.edge = the game's house edge
// + step x variance / 2 (STOCK.edge with the variance part rescaled to this step), so average luck leaves them flat. Jackpot hands count as the
// hand's normal result here. Rides on tables are price bets (_tables.js), so a hand costs only this one EVAL (~4 billed calls) and nothing per rider.
// Keys: ix:lp:<q> hash key (all|bj|fb|mad|uth|bac|tc) -> log price; ix:c:<q> hash '<day>|<key>' -> log price at the day's last hand (week / quarter
// charts, today's open); ix:h:<q> list 't|lp all|lp game|x|game|player id' newest first (INDEX.keep kept: today's charts).
export const INDEX = { step: 0.0015, keep: 2999, names: { all: '$STUDY', bj: '$BJ', fb: '$FREE', mad: '$MAD', uth: '$UTH', bac: '$BAC', tc: '$3CP', cr: '$CRAPS' },
  key: { blackjack: 'bj', 'free bet': 'fb', madness: 'mad', UTH: 'uth', baccarat: 'bac', 'three card': 'tc', craps: 'cr' },
  edge: { blackjack: -0.0001, 'free bet': 0.0141, madness: 0.0115, UTH: 0.0335, baccarat: 0.0121, 'three card': 0.0455, craps: 0.0146, tie: 0.5261 },
  // skew (Renato, Dec 14 2026): the edges above assume perfect play, so real (looser) play sank every table. A little extra a hand per game,
  // sized to typical play: Q4 2026's first 855 table hands ran ~0.06 x a hand under flat, mostly UTH (passive play, few 4x bets; a sim of a
  // passive strategy loses ~0.09 x a hand more than a decent one). Baccarat has no choices, so none. $STUDY gets the skew of the hand's game.
  skew: { UTH: 0.06, blackjack: 0.015, 'free bet': 0.015, madness: 0.015, 'three card': 0.015 } };
export const indexMove = (x, game, tie) => Math.log(1 + INDEX.step * (Math.max(-STOCK.cap, Math.min(STOCK.cap, x)) + (tie ? INDEX.edge.tie : (INDEX.edge[game] || 0) + (INDEX.skew[game] || 0))));
const INDEX_LUA = "local a=redis.call('HINCRBYFLOAT',KEYS[1],'all',ARGV[1]) local g=redis.call('HINCRBYFLOAT',KEYS[1],ARGV[2],ARGV[1]) "
  + "redis.call('HSET',KEYS[2],ARGV[5]..'|all',a,ARGV[5]..'|'..ARGV[2],g) redis.call('LPUSH',KEYS[3],ARGV[3]..'|'..a..'|'..g..'|'..ARGV[4]) "
  + "if ARGV[6]=='1' then redis.call('LTRIM',KEYS[3],0," + 2999 + ") redis.call('EXPIRE',KEYS[1],10368000) redis.call('EXPIRE',KEYS[2],10368000) redis.call('EXPIRE',KEYS[3],10368000) end "
  // ix:trg '<key>' -> 'lo|hi|f' written by _tables.js: a table ride closes at or past these log prices, f = 1 checks every hand (hands-limited rides).
  // Returns 1 (all) + 2 (the game's table) when one crossed, so kv() runs the onIndex hook. One more call a hand.
  + "local t=redis.call('HMGET','ix:trg','all',ARGV[2]) local function chk(s,v) if not s then return 0 end local lo,hi,f=string.match(s,'([^|]*)|([^|]*)|([^|]*)') "
  + "lo=tonumber(lo) hi=tonumber(hi) if f=='1' or (lo and v<=lo) or (hi and v>=hi) then return 1 end return 0 end "
  + "return chk(t[1],tonumber(a))+2*chk(t[2],tonumber(g))";
function indexCmd(me, game, x, tie, now, q, day) {
  const k = INDEX.key[game];
  if (!k) return [];
  const hk = 'ix:h:' + q, tidy = expFirst(hk) || Math.random() < 0.02 ? '1' : '0';
  return [['EVAL', INDEX_LUA, 3, 'ix:lp:' + q, 'ix:c:' + q, hk, indexMove(x, game, tie).toFixed(6), k, now, Math.round(x * 100) / 100 + '|' + game + '|' + me.id, day, tidy]];
}

// ---------- counts for the casino accolades (see _accolades.js and ACC in loot.js) ----------
// Nobody sees these numbers; they only unlock titles and borders. One hash per player, ac:n:<id>:
//   blackjack / free bet / UTH / baccarat / roulette   hands (spins) finished at that game
//   daily      /daily claims          tips   chips received from tips minus chips tipped away (chip titles ignore these)
//   naturals   dealt blackjacks       royal  UTH royal flushes      believer  roulette spins won with every chip on one number
//   bjrun/bjbest, rlrun/rlbest, durun/dubest   current / best run of wins at blackjack + free bet, roulette, duels
//   heavy      house-game hands or spins won by $1,000+      sweep  blackjack splits of 3+ hands where every hand won
//   sdbl / sside / rlsp   Trophy room play style (Dec 2026): doubled or split, side bet on, roulette spots covered per spin
// Every change also drops the player in ac:dirty, so the next bot or site request checks them for new accolades.
// A win adds 1 to the run (ARGV[1]) and keeps the best run (ARGV[2]); a loss resets the run. One step, so the best can't be missed.
const STREAK = "if ARGV[3]=='1' then local r=redis.call('HINCRBY',KEYS[1],ARGV[1],1) if r>tonumber(redis.call('HGET',KEYS[1],ARGV[2]) or '0') then redis.call('HSET',KEYS[1],ARGV[2],r) end return r end redis.call('HSET',KEYS[1],ARGV[1],0) return 0";
function statCmds(id, game, net, stats) {
  if (!id) return [];
  const k = 'ac:n:' + id, out = [];
  if (HOUSE_GAMES.has(game)) out.push(['HINCRBY', k, game, 1]);
  else if (game === 'daily') out.push(['HINCRBY', k, 'daily', 1]);
  else if (/^tip (to|from) /.test(game)) out.push(['HINCRBYFLOAT', k, 'tips', Math.round(net * 100) / 100]);
  else if (/^duel vs /.test(game)) out.push(['HINCRBY', k, 'duels', 1]);   // duels played (Trophy room); wins stay in du:rec
  for (const [f, n] of Object.entries(stats || {})) if (+n) out.push(['HINCRBY', k, f, Math.round(+n)]);
  // earned bars: runs of wins (a loss resets, a push / break-even skips) and $1,000+ wins
  const run = game === 'blackjack' || game === 'free bet' ? 'bj' : game === 'roulette' ? 'rl' : /^duel vs /.test(game) ? 'du' : null;
  if (run && Math.abs(net) > 0.004) out.push(['EVAL', STREAK, 1, k, run + 'run', run + 'best', net > 0 ? 1 : 0]);
  if (HOUSE_GAMES.has(game) && net >= 1000) out.push(['HINCRBY', k, 'heavy', 1]);
  out.push(['SADD', 'ac:dirty', id]);
  return out;
}

// ---------- the house's books + weekly rakeback ----------
// Every finished hand at a house game goes through feedCmds, so it is counted here too:
//   hs:all            game -> what the house won all-time (from when this was added), plus 'rakeback' (paid back, negative)
//   hs:wk:<week>      the same for one week
//   rb:wk:<week>      Discord ID -> that player's net at the house games that week   } what rakeback pays from,
//   rb:vol:<week>     Discord ID -> everything they bet at the house games that week } see _rakeback.js
// Duels, tips, packs and dailies aren't house games, so they don't count.
// A week starts Monday at the daily reset (16:00 UTC); <week> is that Monday's date, e.g. 2026-11-16.
export const HOUSE_GAMES = new Set(['blackjack', 'free bet', 'UTH', 'baccarat', 'roulette', 'madness', 'three card', 'craps']);
export const weekStart = (now = Date.now()) => { const r = lastReset(now); return r - ((new Date(r).getUTCDay() + 6) % 7) * DAY; };
export const weekKey = (now = Date.now()) => new Date(weekStart(now)).toISOString().slice(0, 10);
/** The most recent payday reset (Thursday 16:00 UTC) at or before now: the $100 claim is the first one after it. */
export const paydayStart = (now = Date.now()) => { const r = lastReset(now); return r - ((new Date(r).getUTCDay() - PAYDAY + 7) % 7) * DAY; };
/** Rakeback pays RAKE_DAY days after the week's Monday start (2 = Wednesday 16:00 UTC), for the week that ended that Monday (Nov 28 2026). */
export const RAKE_DAY = 2;
/** Weekend rakeback (Dec 29 2026, Renato's yes): EARLY_DAY days into the week (5 = Saturday 16:00 UTC) the volume part of THIS week's
 *  rakeback so far is paid early (rakeEarly); Wednesday then pays the rest (rakeFor minus what Saturday paid, rb:early:<week>). Same total. */
export const EARLY_DAY = 5;
export const KEEP_WEEKS = 120 * 86400;   // seconds the weekly hashes are kept
function houseCmds(id, game, net, wager) {
  net = Math.round(net * 100) / 100; wager = Math.round((+wager || 0) * 100) / 100;
  if (!HOUSE_GAMES.has(game) || !id || (!net && !wager)) return [];
  const wk = weekKey();
  return [['HINCRBYFLOAT', 'rb:wk:' + wk, id, net], ...expOnce('rb:wk:' + wk, KEEP_WEEKS),
    ...(wager ? [['HINCRBYFLOAT', 'rb:vol:' + wk, id, wager], ...expOnce('rb:vol:' + wk, KEEP_WEEKS)] : []),
    ['HINCRBYFLOAT', 'hs:wk:' + wk, game, -net], ...expOnce('hs:wk:' + wk, KEEP_WEEKS), ...(wk < ROLL_FROM ? [['HINCRBYFLOAT', 'hs:all', game, -net]] : [])];
}
// Money flow (/money, Dec 16 2026, Renato): chips that come from OUTSIDE the house books, by week, players' side (+ = chips to players):
//   mf:wk:<week>  'day job' (+ 'day job #' claims), 'payroll trouble' (lost to the jackpot pot), 'night rewards', 'rsvp', 'lottery', 'team $25', 'packs' (price - refunds)
// The house's own lines stay in hs:wk (the Players vs the House score reads it, so nothing new goes there). Daily rows come from the
// snapshot at each reset (snapFlow in _money.js), so a hand costs nothing extra.
export const flowCmds = (field, amt, n = 0) => { amt = Math.round((+amt || 0) * 100) / 100; if (!amt && !n) return []; const k = 'mf:wk:' + weekKey();
  return [['HINCRBYFLOAT', k, field, amt], ...(n ? [['HINCRBY', k, field + ' #', n]] : []), ...expOnce(k, KEEP_WEEKS)]; };
// hs:all for the house games (Dec 12 2026, saves a Redis command a hand): from the week of ROLL_FROM on, hands only count in hs:wk:<week>
// and the Monday cron adds last week's game lines to hs:all once (rollHouse). Other lines (jackpot, beg, rakeback, ...) still write hs:all directly.
export const ROLL_FROM = '2026-12-14';
export async function rollHouse(now = Date.now()) {
  const lw = weekKey(now - 7 * DAY);
  if (lw < ROLL_FROM) return { skipped: lw };
  const [got, raw] = await kv(['SET', 'hs:roll:' + lw, '1', 'NX', 'EX', 60 * 86400], ['HGETALL', 'hs:wk:' + lw]);
  if (!got) return { done: lw };
  const add = [];
  for (let k = 0; k < (raw || []).length; k += 2) if (HOUSE_GAMES.has(raw[k]) && +raw[k + 1]) add.push(['HINCRBYFLOAT', 'hs:all', raw[k], raw[k + 1]]);
  if (add.length) await kv(...add);
  return { week: lw, games: add.length };
}
// Rakeback = a share of the week's net loss + a sliver of everything bet (kept under the house edge). No cap since Dec 3 2026
// (Renato's call; was $250 a week, weeks already paid were topped up once by rakeUncap() in _rakeback.js).
// House Fund slice (Dec 16 2026, Renato's "ship" of the fund mockup): from the week of RAKE.fundFrom on, a share of every rakeback goes
// into the House Fund (_fund.js) and players get the rest. rakeFor = the players' part, rakeSlice = the fund's part, both for week wk.
// The share is set PER WEEK in RAKE.fundCuts ([first week, share], oldest first) so a change never touches a week already being played:
// 10% (#243; 25% before it ever paid), 15% from the week of Dec 28 2026 (Renato, Dec 24 2026). RAKE.fund = the share for the newest entry.
const FUND_CUTS = [['2026-12-21', 0.10], ['2026-12-28', 0]];   // 0 from Dec 28 2026: the fund became the House Bank and pays its share of all rakeback (_fund.js BANK)
export const RAKE = { loss: 0.10, volume: 0.0025, fund: FUND_CUTS[FUND_CUTS.length - 1][1], fundFrom: FUND_CUTS[0][0], fundCuts: FUND_CUTS };
const rakeAll = (net, vol) => Math.max(0, -(+net || 0)) * RAKE.loss + (+vol || 0) * RAKE.volume;
/** The House Fund's share of rakeback for week wk (default this one): 0 before RAKE.fundFrom. */
export const fundCut = wk => { wk = wk || weekKey(); let c = 0; for (const [from, v] of FUND_CUTS) if (wk >= from) c = v; return c; };
/** What a week pays back (the Wednesday after it ends), from the player's net and total bet at the house games. wk = that week (default this one). */
export const rakeFor = (net, vol = 0, wk) => Math.round(rakeAll(net, vol) * (1 - fundCut(wk)) * 100) / 100;
/** The House Fund's slice of that same rakeback. */
export const rakeSlice = (net, vol = 0, wk) => Math.round(rakeAll(net, vol) * fundCut(wk) * 100) / 100;
/** Saturday's part: the volume part of rakeFor on what was bet so far, rounded down so Wednesday's rest is never below 0. */
export const rakeEarly = (vol = 0, wk) => Math.floor((+vol || 0) * RAKE.volume * (1 - fundCut(wk)) * 100 + 1e-6) / 100;
/** The /chips line: only the rakeback so far, never the loss. '' when they haven't played this week. */
export const weekLine = (net, vol) => { const r = rakeFor(net, vol); return r >= 0.01 ? `**${money(r)}** rakeback so far, paid Saturday + the Wednesday after the week ends` : ''; };
/** Total bet in a blackjack hand (all hands incl. paid doubles/splits, plus the side bet). */
/** 1 when a blackjack hand was split into 3+ hands and every one of them won (Clean Sweep) */
const sweep = g => g.hands.length >= 3 && g.hands.every(h => h.res === 'win' || h.res === 'bj') ? 1 : 0;
const staked = g => g.hands.reduce((a, h) => a + h.bet, 0) + (g.side || 0) + (g.pog || 0) + (g.war || 0) + (g.match || 0) + (g.bst || 0) + (g.tlx || 0);
/** Extra accolade counts at the end of a hand: Absolute Madlad = a Double Down Madness hand doubled 3+ times (8x) that won. */
/** Play-style counts for the Trophy room (/trophy, see _trophy.js): sdbl = a hand where they doubled or split, sside = a hand with a
 *  side bet on. Only non-zero fields are written, so most hands add nothing. The page compares them with the hands played in the
 *  same weeks (st:snap snapshots), so no denominator is stored. Shared with the live tables (_livegame.js). */
export const styleStats = g => ({ sdbl: g.hands.length > 1 || g.hands.some(h => h.doubled) ? 1 : 0, sside: (g.side || g.pog || g.war || g.match || g.bst || g.tlx) ? 1 : 0 });
const handStats = g => ({ ride: { m: betRows(g).main, b: g.bet, t: g.thr ? 1 : 0 }, hu: hustleEvBj(g, betRows(g).main), naturals: g.nat, sweep: sweep(g), ...styleStats(g), ...(g.mode === 'mad' && g.hands[0].doubles >= 3 && ['win', 'bj'].includes(g.hands[0].res) ? { madlad: 1 } : {}) });
/** How many raw feed entries are kept; the lobby rolls them into session lines (see groupFeed in _casino.js). */
export const FEED_KEEP = 300;

// ---------- /daily ----------
/** Shared by /daily and the site: { wait } (ms until the next claim) or { amt, bal, first }. */
export async function claimDaily(me, { names = false, s = null } = {}) {
  const now = Date.now();
  // a short lock so two taps (or Discord and the site at once) can't both claim; Discord also reads the player list for the @ lines.
  // Buffs (_buffs.js) come in the same trip: poker night attendance makes the claim pay more.
  // Luck (_luck.js) too: one-shot luck waiting, the bet snapshot from the last claim and the bets since (hidden luck).
  const wk = weekKey(now), prevWk = weekKey(now - 7 * DAY);
  // payroll trouble needs the balance before the claim (one more read in the same trip)
  // lk:h = hidden luck from the daily dividend (_dividend.js), never shown anywhere; used up by this claim like the one-shots
  const [last, got, bfRaw, rsRaw, oneShot, snap, volNow, volPrev, netNow, netPrev, balNow, divLuck, ids] = await kv(['HGET', 'bj:last', me.id], ['SET', 'bj:dlock:' + me.id, '1', 'NX', 'PX', 3000], ...buffReads(me.id),
    ...luckReads(me.id, wk, prevWk), ['HGET', 'bj:bal', me.id], ['HGET', 'lk:h', me.id], ...(names ? [['HGETALL', 'bj:name']] : []));
  const others = names ? otherNames(ids, me.id, s) : [];
  const wait = dailyWait(last, now);
  if (wait) return { wait, payday: claimAmt(last, now + wait) === WEEKLY_CLAIM, others };
  let buffs = activeBuffs(bfRaw, rsRaw, me.id, now);
  const bank = bankedDays(last, now), bankAmt = bank.length * DAILY;
  if (!got) return { wait: 0, busy: true };
  // Event player (+1 luck, _events.js): the sweep hands it out every ~25 min; a claim right after the 10th hand checks for itself
  if (!buffs.some(b => b.k === 'ev')) { const ev = await claimEventLuck(me.id, now).catch(e => { console.error('event luck', e); return null; });
    if (ev) { const rs = Array.isArray(rsRaw) ? [...rsRaw] : [rsRaw, null, null, null, null, null]; rs[6] = ev; buffs = activeBuffs(bfRaw, rs, me.id, now); } }
  // luck = buffs + one-shots (shown) + hidden dice from bets since the last claim (never shown or mentioned to players)
  const luck = shownLuck(buffs, oneShot), dice = rollDice(diceFor(playedSince(snap, volNow, volPrev, wk, prevWk), me.id, lastReset(now)));
  // bad day luck: down $100+ at the house games since the last claim = +1..+5, hidden too
  const rough = badDayLuck(netSince(snap, netNow, netPrev, wk, prevWk));
  // House Fund luck: a hidden roll from the most held in the fund this week (_luck.js)
  const fundL = fundLuckRoll(fundHeld(rsRaw, me.id, now));
  const hidden = dice.reduce((a, f) => a + DIE_LUCK[f], 0) + (+divLuck || 0) + rough + fundL, L = Math.max(LUCK_MIN, luck + hidden);
  const weekly = claimAmt(last, now) === WEEKLY_CLAIM, env = rollEnvelope(L);
  const base = env.amt * (weekly ? 2 : 1), trouble = rollTrouble(+balNow || 0, env, weekly ? 2 : 1, L);
  // trouble takes a share of today's envelope (never the back pay) and, for the IRS, back taxes off the balance; all of it goes into the jackpot pot
  const lost = trouble ? Math.round((trouble.take + trouble.tax) * 100) / 100 : 0, today = Math.round((base - (trouble ? trouble.take : 0)) * 100) / 100;
  const amt = Math.round((today + bankAmt) * 100) / 100, move = Math.round((amt - (trouble ? trouble.tax : 0)) * 100) / 100;
  const [bal] = await kv(['HINCRBYFLOAT', 'bj:bal', me.id, move], ['HSET', 'bj:last', me.id, now], nameCmd(me), ...feedCmds(me, 'daily', amt),
    ...(lost > 0 ? [['HINCRBYFLOAT', 'jp', 'pot', lost]] : []),
    ...(oneShot ? [['HDEL', 'lk', me.id]] : []), ...(divLuck ? [['HDEL', 'lk:h', me.id]] : []), snapCmd(me.id, wk, volNow, netNow),
    ...(bank.length ? [['HINCRBY', 'ac:n:' + me.id, 'daily', bank.length]] : []),   // each banked day counts toward Clocked In (feedCmds counted today's)
    ...(buffs.filter(b => b.luck > 0).length >= AURA ? [['HINCRBY', 'ac:n:' + me.id, 'aura', 1]] : []),   // Aura Farmer title: claimed with AURA (4)+ buffs running (feedCmds already marks ac:dirty)
    ...flowCmds('day job', amt + (trouble ? trouble.take : 0), 1), ...(lost > 0 ? flowCmds('payroll trouble', -lost) : []));   // money flow (/money)
  return { amt, today, base, env, trouble, buffs, luck, oneShot: +oneShot || 0, bank, bankAmt, bal: +bal, weekly, others };
}
/** What a claim at `at` pays: WEEKLY_CLAIM if it's the first since the last payday (Thursday) reset (or ever), else DAILY. */
export const claimAmt = (last, at = Date.now()) => !last || +last < paydayStart(at) ? WEEKLY_CLAIM : DAILY;
/** When the next daily is ready (ms from now, 0 = ready), whether it's payday and the back pay waiting. bf/rs/id = the buffReads() answers, to count buffs in;
 *  one = one-shot luck waiting (HGET lk). luck = what players see (buffs + one-shots), odds = envelope chances at that luck (hidden luck never included). */
export const dailyFrom = (last, now = Date.now(), bf = null, rs = null, id = null, one = 0) => {
  // the envelope is a surprise, so there's no amount for today any more: back = flat back pay waiting, payday = the roll will be doubled
  const wait = dailyWait(last, now), payday = claimAmt(last, now + wait) === WEEKLY_CLAIM;
  const bank = wait ? 0 : bankedDays(last, now).length;
  const list = activeBuffs(bf, rs, id, now), luck = shownLuck(list, one);
  return { wait, env: true, payday, back: bank * DAILY, bank, bankMax: BANK_MAX, buffs: buffView(list), one: +one || 0, luck, odds: oddsFor(luck) };
};
/** dailyFrom plus the payroll trouble chance at this balance (the lobby card's risk tag), after the luck players can see (hidden luck never counted). */
export const withRisk = (d, bal) => ({ ...d, risk: Math.round(troubleChance(+bal || 0) * luckGuard(d.luck) * 1000) / 1000 });
export async function dailyStatus(id) {
  const [last, bf, rs, one] = await kv(['HGET', 'bj:last', id], ...buffReads(id), ['HGET', 'lk', id || '-']);
  return dailyFrom(last, Date.now(), bf, rs, id, one);
}

// Funny lines for /daily (one picked at random per reply, like /beg). /daily is your pay from a day job, never the casino handing
// out chips. No amounts in the event lines (the pay envelope total sits at the bottom). {P} = a random other casino player's name in bold (see otherNames).
export const DAILY_LINES = [
  '💼 Clocked in. Clocked out.',
  '🧾 Your boss asked if you\'re "still doing the poker thing."',
  '☕ Eight hours of meetings that should have been emails.',
  '🚚 You delivered 40 packages and only lost one.',
  '🍔 Flipped burgers all shift. You smell like fries.',
  '📊 Made a spreadsheet nobody will read.',
  '🧹 Mopped the floors and took out the trash.',
  '🚗 Drove rideshare all day. Five stars, zero respect.',
  '🪑 You showed up to work, so you get paid. Wild concept.',
  '🧠 A full day of honest work, about to be lost in one hand.',
  '🔧 Fixed the printer. Became a legend.',
  '📞 Said "per my last email" three times today.',
  '🧾 {P} already asked to borrow some.',
  '🚗 You drove {P} to work all week. Gas money.',
  '💼 Covered {P}\'s shift again. They owe you one.',
  '📞 {P} called in sick, so you worked a double.',
  '🍔 Flipped burgers next to {P} all day. You both smell like fries.',
  '👀 {P} watched you clock in like it was a magic trick.',
  '☕ You fetched coffee for {P} all day. Zero thanks.',
  '🧑‍💼 {P} is somehow your manager now. Still got paid.',
  '🤝 {P} tried to split your paycheck "for the group." You kept it all.',
  '🪪 {P} borrowed your badge again. You still got paid.'];
export const WEEKLY_LINES = [
  '🗓️ Weekly paycheck cleared. Overtime counts.',
  '💸 Direct deposit hit. Thursday money hits different.',
  '🏆 Employee of the week bonus.',
  '📅 Payday Thursday, and the boss paid double.',
  '🧼 Payday, clean slate, a whole weekend to ruin it.',
  '🎉 Weekend is almost here. Payday.',
  '🏆 Employee of the week: you. {P} is demanding a recount.',
  '🗓️ Weekly paycheck. {P} has already planned how you\'ll lose it.',
  '🎉 Payday before the weekend. {P} is already making plans for your money.',
  '💸 Direct deposit hit. {P} is suddenly being very nice to you.'];
/** Extra line when a claim also pays banked (skipped) days. $N = '2 days' / '1 day'. */
export const BACKPAY_LINES = [
  '📂 HR found your missing timesheets. Back pay for $N.',
  '🧾 Payroll finally caught up. Back pay for $N.',
  '📬 Your old paychecks were stuck in the mail. $N of back pay.',
  '🤦 Your boss "forgot" to pay you. Back pay for $N.',
  '🏖️ Paid time off, apparently. $N of back pay.',
  '🧾 Accounting says you\'re owed $N. Nobody knows how.',
  '👀 {P} noticed you were gone. Payroll noticed too: $N of back pay.',
  '📂 {P} found your timesheets under the break room couch. $N of back pay.'];
/** Extra line when the balance after the claim is under DAILY_BROKE / over DAILY_RICH. */
export const DAILY_BROKE = 100, DAILY_RICH = 5000;
export const BROKE_LINES = ['🩹 This should stop the bleeding. For now.', '🕳️ Climbing out of the hole one shift at a time.', '📉 Your bankroll called. It said thanks.',
  '📉 {P} started a GoFundMe for you.', '🍜 {P} dropped off some ramen. Hang in there.'];
export const RICH_LINES = ['🤨 You have plenty of chips and you still clocked in.', '🐋 A whale still working the day job. Respect the grind.', '💎 Rich people stay rich by never skipping a shift.',
  '🐋 {P} wants to know if you\'re hiring.', '🙄 {P} says you don\'t need the money. You clocked in anyway.'];
export const CLAIMED_LINES = [
  "⏳ You already worked today's shift. Go home.",
  '🚫 Your boss says no double shifts.',
  `🙅 HR says your next shift starts after ${DAILY_RESET_UTC}:00 UTC.`,
  '👀 Clocking in twice is called time theft.',
  '🧾 Payroll already paid you today.',
  '🐢 Patience is a poker skill too.',
  '💤 The office is closed. Get some sleep.',
  '🪪 Your badge won\'t scan. You already clocked out.',
  '🙅 {P} saw you clock in this morning. Nice try.',
  '👀 {P} reported you to HR for clocking in twice.',
  '🧾 Payroll says no. {P} got the same answer yesterday.',
  '🕵️ {P} is timing your breaks now. Come back after reset.'];
const pickLine = a => a[randomInt(a.length)];
/** A random line from `pool` with {P} swapped for a random other player's name (bold); lines with {P} are skipped when there's nobody to name. */
const lineFor = (pool, others = []) => {
  const ok = others.length ? pool : pool.filter(l => !l.includes('{P}'));
  return pickLine(ok).replace('{P}', () => `**${pickLine(others)}**`);
};

async function daily(i, s) {
  const me = whoIs(i, s);
  const r = await claimDaily(me, { names: true, s });
  if (r.busy) return quiet('One moment, that claim is already going through.');
  if (r.wait !== undefined) {
    const left = Math.ceil(r.wait / 60e3), hrs = Math.floor(left / 60), mins = left % 60;
    return quiet(`${lineFor(CLAIMED_LINES, r.others)}\nNext ${r.payday ? 'payday ' : ''}envelope in ${hrs}h ${mins}m.`);
  }
  // Dec 8 2026 (Renato's order): event line, envelope (+ double/triple time, payday), buffs, back pay, total; balance in the footer
  const { amt, bal, env } = r;
  const nb = r.bank.length, nd = `${nb} day${nb === 1 ? '' : 's'}`;
  const extra = +bal < DAILY_BROKE ? lineFor(BROKE_LINES, r.others) : +bal > DAILY_RICH ? lineFor(RICH_LINES, r.others) : '';
  const ups = [env.crit ? `${env.critIcon} **${env.crit} ×${env.x}**` : '', r.weekly ? '🧾 **Payday ×2**' : ''].filter(Boolean);
  const rows = [`${env.icon} **${env.name}** ${money(env.v)}${ups.length ? ` · ${ups.join(' · ')} → **${money(r.base)}**` : ''}`];
  // payroll trouble (Dec 11 2026): its line replaces the opening joke, and a row shows what it took (all of it went into the jackpot)
  const tr = r.trouble;
  if (tr) rows.push(`${tr.icon} **${tr.name}** -${money(tr.take)}${tr.tax ? ` · back taxes -${money(tr.tax)}` : ''} → jackpot`);
  // luck players see (buffs + beg events + tip karma); the hidden bet luck is never mentioned
  const lparts = [...r.buffs.map(b => `${b.name} ${b.luck < 0 ? '' : '+'}${b.luck}`), ...(r.oneShot ? [`${r.oneShot > 0 ? 'good' : 'bad'} luck ${r.oneShot > 0 ? '+' : ''}${r.oneShot}`] : [])];
  if (r.luck || lparts.length) rows.push(`${r.luck < 0 ? '🐈‍⬛' : '🎲'} **Luck ${r.luck > 0 ? '+' : ''}${r.luck}**${lparts.length ? ` (${lparts.join(', ')})` : ''}`);
  if (nb) rows.push(`${lineFor(BACKPAY_LINES, r.others).replace('$N', nd)} **+${money(r.bankAmt)}**`);
  const color = tr ? 0xff6b6b : env.k === 'gold' || env.k === 'fat' ? 0xf1c75b : env.crit ? 0xff8a3d : 0x8ee0b0;
  return json({ type: 4, data: { allowed_mentions: { parse: [] }, embeds: [{ color,
    description: `${lineFor(tr ? tr.lines : r.weekly ? WEEKLY_LINES : DAILY_LINES, r.others)}${extra ? '\n' + extra : ''}\n\n${rows.join('\n')}\n\n### Total +${money(amt)}`,
    footer: { text: `${me.name} · Balance ${money(+bal)} · Next envelope after ${DAILY_RESET_UTC}:00 UTC · Miss a day and it waits (up to ${BANK_MAX + 1})` } }] } });
}

// ---------- /luck (Dec 9 2026, _luck.js) ----------
// Only you see it. Shows buffs + one-shots AND the hidden luck (Renato, Dec 15 2026: shown here and nowhere else): dividend luck (lk:h),
// bad day luck and the lucky dice your bets have earned since your last envelope (rolled when you open it, so shown as a count).
async function luckCmd(i, opts, s) {
  const me = whoIs(i, s), now = Date.now(), wk = weekKey(now), prevWk = weekKey(now - 7 * DAY), sg = n => (n > 0 ? '+' : '') + n;
  const [last, bf, rs, one, snap, volNow, volPrev, netNow, netPrev, divRaw] = await kv(['HGET', 'bj:last', me.id], ...buffReads(me.id),
    ...luckReads(me.id || '-', wk, prevWk), ['HGET', 'lk:h', me.id || '-']);
  const d = dailyFrom(last, now, bf, rs, me.id, one);
  const div = +divRaw || 0, rough = badDayLuck(netSince(snap, netNow, netPrev, wk, prevWk));
  const dice = diceSteps(playedSince(snap, volNow, volPrev, wk, prevWk), me.id, lastReset(now));
  const L = Math.max(LUCK_MIN, d.luck + div + rough), o = oddsFor(L);
  const rows = d.buffs.list.map(b => `${b.icon} **${b.name}** ${b.luck < 0 ? '' : '+'}${b.luck} · ${b.why}`);
  if (d.one) rows.push(d.one > 0 ? `🍀 **Good luck** +${d.one} · from /beg or tipping, used up by your next envelope` : `🐈‍⬛ **Bad luck** ${d.one} · from /beg, used up by your next envelope`);
  if (div) rows.push(`📈 **Dividend luck** +${div} · from the daily dividend, used up by your next envelope`);
  if (rough) rows.push(`🩹 **Rough day** +${rough} · down at the house games since your last envelope`);
  const hfHeld = fundHeld(rs, me.id, now);
  if (hfHeld >= FUND_LUCK.per) rows.push(`🏦 **House Fund** · ${money(hfHeld)} held this week: each envelope can lose up to ${Math.min(FUND_LUCK.max, Math.floor(hfHeld / FUND_LUCK.per))} luck (rolled when you open it)`);
  if (dice) rows.push(`🎲 **Lucky dice** ×${dice} · from your bets since your last envelope, rolled when you open it (each 0 to +2)`);
  const odds = ['thin', 'pay', 'bonus', 'fat', 'gold'].filter(k => o[k] > 0).map(k => `${{ thin: 'Thin', pay: 'Pay', bonus: 'Bonus', fat: 'Fat', gold: 'Golden' }[k]} ${Math.round(o[k] * 10) / 10}%`).join(' · ');
  return json({ type: 4, data: { flags: 64, allowed_mentions: { parse: [] }, embeds: [{ color: L > 0 ? 0xf1c75b : L < 0 ? 0x5a5390 : 0x8f78f0,
    title: `${L < 0 ? '🐈‍⬛' : '🎲'} Your luck: ${sg(L)}${dice ? ` · ${dice} ${dice === 1 ? 'die' : 'dice'} to roll` : ''}`,
    description: `${rows.length ? rows.join('\n') : 'No luck running right now. Poker night buffs, /beg, tipping and betting can change that.'}\n\n**Next envelope${dice ? ' (before the dice)' : ''}:** ${odds}`,
    footer: { text: L > 0 || dice ? 'Luck makes a Bonus, Fat or Golden envelope more likely' : 'Normal envelope odds' } }] } });
}

// ---------- /chips ----------
/** Everyone's chips, most first: [{ id, name, bal }]. Shared by /chips and the site. */
export async function chipBoard() {
  const [bal, names, held] = await kv(['HGETALL', 'bj:bal'], ['HGETALL', 'bj:name'], ['HGETALL', 'rd:held']);
  return boardFrom(bal, names, null, held);
}
/** The leaderboard from raw HGETALL bj:bal and bj:name replies. s = a sheet copy, when there is one: linked players get their sheet name.
 *  held = raw HGETALL rd:held (chips sitting in open Back them rides, see _ride.js): they count toward the board (Renato, Dec 2026). */
export function boardFrom(bal, names, s, held) {
  const pairs = a => { const o = {}; for (let k = 0; k < (a || []).length; k += 2) o[a[k]] = a[k + 1]; return o; };
  const b = pairs(bal), n = pairs(names), sn = sheetNames(s), h = pairs(held);
  return Object.entries(b).map(([id, v]) => ({ id, name: sn[id] || n[id] || 'Someone', bal: Math.round((+v + Math.max(0, +h[id] || 0)) * 100) / 100, held: Math.round(Math.max(0, +h[id] || 0) * 100) / 100 })).sort((x, y) => y.bal - x.bal);
}
/** House Fund chips for the badge, the lobby and /chips in ONE read (Dec 24 2026, Renato: keep it fresh without more Redis commands).
 *  hf:hd holds, next to each member's stored fund dollars (what rd:held counts), their units under 'u:<id>' and the latest price under '~px'
 *  (written by _fund.js at every checkpoint and by the 2-hour chart tick). fundLive(r) -> { stored, live }: live = units x latest price,
 *  stored = the hf:hd dollars, which is what rd:held carries, so "in trades" stays rd:held minus stored. */
export const fundRead = id => ['HMGET', 'hf:hd', id || '-', 'u:' + (id || '-'), '~px'];
export const fundLive = r => { const [hd, u, px] = Array.isArray(r) ? r : [r], stored = Math.max(0, Math.round((+hd || 0) * 100) / 100);
  return { stored, live: u != null && +px > 0 ? Math.max(0, Math.round(+u * +px * 100) / 100) : stored }; };
async function chips(i, opts, s) {
  const me = whoIs(i, s), wk = weekKey();
  // hf:hd whole (not fundRead): everyone's House Fund dollars, units and the latest price, so each row can show its split (Dec 27 2026, Renato's pick A)
  const [bal, names, net, vol, held, hfAll] = await kv(['HGETALL', 'bj:bal'], ['HGETALL', 'bj:name'], ['HGET', 'rb:wk:' + wk, me.id || '-'], ['HGET', 'rb:vol:' + wk, me.id || '-'], ['HGETALL', 'rd:held'], ['HGETALL', 'hf:hd']);
  const hf = {}; for (let k = 0; k < (hfAll || []).length; k += 2) hf[hfAll[k]] = hfAll[k + 1];
  const r2 = n => Math.round(n * 100) / 100;
  // each player: 🟩 on hand (bj:bal), 🟨 in trades (rd:held less their stored fund dollars), 🟪 House Fund at the latest price (fundLive), total = the three
  const all = boardFrom(bal, names, s, held).map(r => { const F = fundLive([hf[r.id], hf['u:' + r.id], hf['~px']]), t = r2(Math.max(0, r.held - Math.min(r.held, F.stored))), h = r2(r.bal - r.held);
    return { ...r, h, t, f: F.live, tot: r2(h + t + F.live) }; }).sort((x, y) => y.tot - x.tot);
  const rows = all.slice(0, 15), week = weekLine(net, vol), mine = all.find(r => r.id === me.id);
  const sum = k => all.reduce((a, r) => a + r[k], 0), S = { h: sum('h'), t: sum('t'), f: sum('f') };
  const whole = n => money(n).replace(/\.\d\d$/, '');                           // the small grey lines use whole dollars
  const parts = r => [`🟩 ${whole(r.h)}`, r.t >= 1 ? `🟨 ${whole(r.t)}` : '', r.f >= 1 ? `🟪 ${whole(r.f)}` : ''].filter(Boolean).join(' · ');
  const top = all.length ? `-# Everyone: 🟩 ${whole(S.h)} on hand · 🟨 ${whole(S.t)} in trades · 🟪 ${whole(S.f)} in the fund\n` : '';
  const medal = ['🥇', '🥈', '🥉'];
  const lines = rows.map((r, k) => `${medal[k] || `\`${k + 1}.\``} **${r.name}** · ${money(r.tot)}${r.tot < 1 ? ' · broke 💀' : ''}${r.t >= 1 || r.f >= 1 ? `\n-# ${parts(r)}` : ''}`);
  // your own split stays under the list only when you're not on it
  const split = mine && !rows.includes(mine) && (mine.t >= 1 || mine.f >= 1) ? `\n${parts(mine)}` : '';
  return json({ type: 4, data: { allowed_mentions: { parse: [] }, embeds: [{ color: 0xf1c75b, title: '🪙 Blackjack chip leaders',
    description: (lines.length ? top + lines.join('\n') : 'Nobody has chips yet. Use /daily to get started.') + (week || split ? `\n\n**${me.name}**${week ? `, this week: ${week}` : ''}${split}` : ''), footer: { text: '/daily for free chips' } }] } });
}

// ---------- a hand ----------
const draw = g => g.deck.pop();
const active = g => g.hands[g.active];
const isFree = g => g.mode === 'free';
const isMad = g => g.mode === 'mad';
const GAME = g => isFree(g) ? 'free bet' : isMad(g) ? 'madness' : 'blackjack';       // name in the "just now" feed
const TITLE = g => isFree(g) ? 'Free Bet Blackjack' : isMad(g) ? 'Double Down Madness' : 'Blackjack';
const CMD = g => isFree(g) ? 'freebet' : isMad(g) ? 'madness' : 'blackjack';
/** What the hand being played may do. A paid double or split costs g.bet (the original bet); a free one costs nothing.
 *  Free Bet: free double on a hard 9, 10 or 11 (two cards), free split on any pair except 10-value cards. */
export function moves(g, bal) {
  if (g.over) return { dbl: false, spl: false, dblFree: false, splFree: false, stand: false };
  const h = active(g), two = h.cards.length === 2, t = total(h.cards);
  // Double Down Madness: double any time (it costs the whole bet so far), stand once you have two cards, never split
  if (isMad(g)) return { dbl: bal >= h.bet, spl: false, dblFree: false, splFree: false, stand: h.cards.length >= 2, cost: h.bet };
  const dblFree = isFree(g) && two && !h.aces && !t.soft && t.t >= 9 && t.t <= 11;
  const dbl = two && !h.aces && (dblFree || bal >= g.bet);
  const pair = two && !h.aces && cardVal(h.cards[0]) === cardVal(h.cards[1]) && g.hands.length < MAX_HANDS;
  const splFree = isFree(g) && pair && cardVal(h.cards[0]) !== 10;
  const spl = pair && (splFree || bal >= g.bet);
  return { dbl, spl, dblFree, splFree, stand: true, cost: g.bet };
}

function advance(g) {
  while (g.active < g.hands.length && g.hands[g.active].done) g.active++;
  if (g.active >= g.hands.length) settle(g);
}
// a hand that reaches 21 or busts is finished on its own
const autoDone = h => { if (total(h.cards).t >= 21) h.done = true; };

// Classic: dealer stands on all 17s. Free Bet + Double Down Madness: dealer hits soft 17.
const dealerHits = g => { const t = total(g.dealer); return t.t < 17 || ((isFree(g) || isMad(g)) && t.t === 17 && t.soft); };
export function settle(g) {
  g.over = true; g.active = Math.max(0, g.hands.length - 1);
  const dealerNat = g.dealer.length === 2 && total(g.dealer).t === 21;
  const live = g.hands.some(h => total(h.cards).t <= 21 && !natural(h));
  // a Push 22 or Buster side bet needs the dealer's hand played out even when every hand is done
  if ((live || g.side || g.bst) && !dealerNat) while (dealerHits(g)) g.dealer.push(draw(g));
  const d = total(g.dealer).t;
  g.d22 = (isFree(g) || isMad(g)) && d === 22;
  g.payout = 0;
  for (const h of g.hands) {
    const p = total(h.cards).t, free = h.free || 0;
    let back = 0;
    if (p > 21) h.res = 'bust';
    else if (natural(h) && !dealerNat) { h.res = 'bj'; back = h.bet * (isMad(g) && h.cards[0][1] === h.cards[1][1] ? 3 : 2.5); } // Madness: suited blackjack pays 2:1
    else if (dealerNat && natural(h)) { h.res = 'push'; back = h.bet; }
    else if (dealerNat) h.res = 'lose';
    else if (g.d22) { h.res = 'push'; back = h.bet; }               // Free Bet + Madness: dealer 22 pushes
    else if (d > 21 || p > d) { h.res = 'win'; back = h.bet * 2 + free; } // a free bet is paid even money, never returned
    else if (p === d) { h.res = 'push'; back = h.bet; }
    else h.res = 'lose';
    h.won = back - h.bet; g.payout += back;
  }
  g.sideWin = g.side && d === 22 && !dealerNat ? g.side * 13 : 0;   // 12:1 plus the side bet back (was 11:1 until Nov 25 2026)
  g.payout += g.sideWin;
  // Pot of Gold: by the free bets this deal got (g.fb), win or lose; loses to a dealer blackjack
  if (g.pog) { const n = Math.min(g.fb || 0, POG.length - 1); g.pogWin = !dealerNat && n ? g.pog * (POG[n] + 1) : 0; g.payout += g.pogWin; }
  // Buster: the dealer busts; odds by the cards in the busted hand, loses to a dealer blackjack
  if (g.bst) { g.bstN = g.dealer.length; g.bstWin = !dealerNat && d > 21 ? g.bst * (busterOdds(g.bstN) + 1) : 0; g.payout += g.bstWin; }
  // War / Match were paid on the deal (g.sidePay); they count in the hand's net here
  g.net = g.payout + (g.sidePay || 0) - staked(g);
}

/** A finished deal's money, main bet apart from the side bets (Nov 28 2026, Renato's pick C): only the main bet says win / lose,
 *  the money goes on a small card under it. { main, rows: [[label, net]], sides: number of side bets, net } */
export function betRows(g) {
  const r2 = n => Math.round(n * 100) / 100, sd = g.sides || {};
  const hands = g.hands.map((h, k) => [g.hands.length > 1 ? `Hand ${k + 1}` : 'Hand', r2(h.won || 0)]), sides = [];
  if (g.side) sides.push(['Push 22', r2((g.sideWin || 0) - g.side)]);
  if (g.pog) sides.push(['Pot of Gold', r2((g.pogWin || 0) - g.pog)]);
  if (g.bst) sides.push(['Buster', r2((g.bstWin || 0) - g.bst)]);
  if (g.war && sd.war) sides.push(['War', r2(sd.war.pay - g.war)]);
  if (g.match && sd.match) sides.push(['Match', r2(sd.match.pay - g.match)]);
  if (g.tlx && sd.tlx) sides.push(['Trilux', r2(sd.tlx.pay - g.tlx)]);
  return { main: r2(hands.reduce((a, x) => a + x[1], 0)), rows: [...hands, ...sides], sides: sides.length, net: r2(g.net) };
}
/** Discord money card: a second embed under the result with each bet, the total and the balance. */
export function moneyEmbed(m, bal, extra = '') {
  const sg = n => n > 0 ? '+' + money(n) : n < 0 ? money(n) : '$0.00';
  const rows = m.rows.map(([k, v]) => `${k} · \`${sg(v)}\``);
  if (m.rows.length > 1) rows.push(`**Total · \`${sg(m.net)}\`**`);
  return { color: 0x6e52c8, description: `${extra ? extra + '\n' : ''}${rows.join('\n')}\n\nBalance **${money(bal)}**` };
}
export const mainWord = n => n > 0 ? 'wins!' : n < 0 ? 'loses' : 'pushes';

/** The side bets of a deal as lines for Discord + the picture: [{ name, amt, text, tag }] (tag = the picture's result tag, '' while open). */
function sideLines(g) {
  const out = [], sd = g.sides || {};
  if (g.war && sd.war) out.push({ name: 'War', amt: g.war, text: sd.war.res === 'win' ? `wins ${money(g.war)}` : sd.war.res === 'tie' ? `tie, ${money(g.war / 2)} back` : 'lost', tag: sd.war.res === 'win' ? 'WIN 1:1' : sd.war.res === 'tie' ? 'TIE HALF BACK' : 'LOSE' });
  if (g.tlx && sd.tlx) out.push({ name: 'Trilux', amt: g.tlx, text: sd.tlx.res === 'win' ? `${sd.tlx.kind} pays ${money(g.tlx * sd.tlx.x)} ✨` : 'lost', tag: sd.tlx.res === 'win' ? `WIN ${sd.tlx.x}:1` : 'LOSE' });
  if (g.match && sd.match) out.push({ name: 'Match', amt: g.match, text: sd.match.res === 'win' ? `${sd.match.kind} pays ${money(g.match * sd.match.x)}` : 'lost', tag: sd.match.res === 'win' ? `WIN ${sd.match.x}:1` : 'LOSE' });
  if (g.pog) { const n = Math.min(g.fb || 0, POG.length - 1);
    out.push({ name: 'Pot of Gold', amt: g.pog, text: !g.over ? `${g.fb || 0} free bet${g.fb === 1 ? '' : 's'} so far` : g.pogWin ? `${g.fb} free bet${g.fb === 1 ? '' : 's'} pays ${money(g.pog * POG[n])} 🪙` : 'lost',
      tag: !g.over ? `${g.fb || 0} FREE` : g.pogWin ? `WIN ${POG[n]}:1` : 'LOSE' }); }
  if (g.bst) { const n = g.bstN || 0, nm = n >= 8 ? '8+' : n;
    out.push({ name: 'Buster', amt: g.bst, text: !g.over ? 'dealer plays it out' : g.bstWin ? `dealer busted with ${nm} cards, pays ${money(g.bst * busterOdds(n))} 💥` : 'lost',
      tag: !g.over ? '' : g.bstWin ? `WIN ${busterOdds(n).toLocaleString('en-US')}:1` : 'LOSE' }); }
  return out;
}

function view(g, bal) {
  const code = cs => cs.join('.');
  const hide = !g.over;
  const q = new URLSearchParams({ d: hide ? g.dealer[0] + '.XX' : code(g.dealer), p: g.hands.map(h => code(h.cards)).join('-'),
    a: g.over ? '' : String(g.active), r: g.over ? g.hands.map(h => h.res).join('.') : '', b: g.hands.map(h => h.bet).join('.'), n: g.name, v: g.id + g.step });
  if (isFree(g)) { q.set('f', g.hands.map(h => h.free || 0).join('.')); if (g.side) q.set('s', g.side); if (g.over) q.set('x', [g.d22 ? 'd22' : '', g.side ? (g.sideWin ? 'sw' : 'sl') : ''].filter(Boolean).join('.')); }
  if (isMad(g)) { const x = g.hands[0].bet / g.bet; if (x > 1) q.set('mx', x); if (g.over && g.d22) q.set('x', 'd22'); }
  const sl = sideLines(g); if (sl.length) q.set('sb', sl.map(l => [l.name, l.amt, l.tag || ''].join('~')).join('|'));
  const onTable = g.hands.reduce((a, h) => a + h.bet, 0) + (g.side || 0) + (g.pog || 0) + (g.bst || 0) + (g.tlx || 0), freeOn = g.hands.reduce((a, h) => a + (h.free || 0), 0);
  const RES = { win: 'won', bj: 'hit blackjack 🔥', push: 'pushed', lose: 'lost', bust: 'busted' };
  let title, description = '', color, cash = null;
  const sideTxt = sideLines(g).map(l => `${l.name}: ${money(l.amt)} · ${l.text}`);
  if (!g.over) { title = `🃏 ${TITLE(g)} · ${g.name} bets ${money(g.bet)}${g.side ? ` + ${money(g.side)} Push 22` : ''}${g.pog ? ` + ${money(g.pog)} Pot of Gold` : ''}${g.bst ? ` + ${money(g.bst)} Buster` : ''}${g.tlx ? ` + ${money(g.tlx)} Trilux` : ''}`; color = 0x6e52c8;
    description = [g.bst ? 'Buster is on: the dealer plays the hand out.' : '', ...(g.tlx ? sideTxt.filter(t => t.startsWith('Trilux')) : [])].filter(Boolean).join('\n');
    if (g.hands.length > 1) description = `Playing hand ${g.active + 1} of ${g.hands.length}`;
    if (isMad(g)) { const h = g.hands[0], x = h.bet / g.bet;
      description = [h.cards.length < 2 ? (h.cards[0][0] === 'A' ? 'You started with an ace: your next card is your last. Hit, or double first.' : 'One card each. Hit or double for your second card.')
        : `Your bet: **${money(h.bet)}**${x > 1 ? ` (${x}x)` : ''}. Double adds ${money(h.bet)} and one more card, as often as you like.`, ...sideTxt].join('\n'); } }
  else {
    // the main bet alone says win / lose, with no amount; the money goes on the card under it (moneyEmbed)
    cash = betRows(g);
    title = `🃏 ${g.name} ${mainWord(cash.main)}`;
    color = cash.main > 0 ? 0x8ee0b0 : cash.main < 0 ? 0xf59bb0 : 0x9a94c4;
    const d = total(g.dealer).t;
    const lines = g.hands.map((h, k) => `${g.hands.length > 1 ? `Hand ${k + 1}: ` : ''}${total(h.cards).t}${h.freeDbl ? ' (free double)' : h.doubled ? ' (doubled)' : ''}${!h.bet && h.free ? ' (free hand)' : ''}, ${RES[h.res]}`);
    if (g.side) lines.push(g.sideWin ? 'Push 22: dealer hit 22, pays 12:1 🎯' : 'Push 22: lost');
    const sd = g.sides || {}; // no amounts up here: they're all on the money card
    if (g.pog) lines.push(`Pot of Gold: ${g.pogWin ? `${g.fb} free bet${g.fb === 1 ? '' : 's'}, pays ${POG[Math.min(g.fb, POG.length - 1)]}:1 🪙` : 'lost'}`);
    if (g.war && sd.war) lines.push(`War: ${sd.war.res === 'win' ? 'pays 1:1' : sd.war.res === 'tie' ? 'tie, half back' : 'lost'}`);
    if (g.match && sd.match) lines.push(`Match: ${sd.match.res === 'win' ? `${sd.match.kind} pays ${sd.match.x}:1` : 'lost'}`);
    if (g.tlx && sd.tlx) lines.push(`Trilux: ${sd.tlx.res === 'win' ? `${sd.tlx.kind} pays ${sd.tlx.x}:1 ✨` : 'lost'}`);
    if (g.bst) lines.push(`Buster: ${g.bstWin ? `dealer busted with ${g.bstN >= 8 ? '8+' : g.bstN} cards, pays ${busterOdds(g.bstN).toLocaleString('en-US')}:1 💥` : 'lost'}`);
    description = `${g.d22 ? 'Dealer hit 22, so standing hands push' : d > 21 ? 'Dealer busted with ' + d : 'Dealer has ' + d}\n${lines.join('\n')}`;
  }
  const footer = g.over ? (isFree(g) ? 'Free doubles on 9-11 · free splits (not 10s) · dealer 22 pushes · dealer hits soft 17'
      : isMad(g) ? 'Double as often as you like · suited blackjack 2:1 · dealer 22 pushes · dealer hits soft 17' : 'Blackjack pays 3:2 · dealer stands on 17 · split up to 6 hands') + ridingTag(g.uid)
    : `Balance ${money(bal)} (+${money(onTable)} on the table${freeOn ? `, ${money(freeOn)} free` : ''}) · only ${g.name} can press these`;
  const btn = (label, emoji, id, style, disabled = false) => ({ type: 2, style, label, emoji: { name: emoji }, custom_id: `bj:${id}:${g.id}:${g.step}`, disabled }); // the step makes a stale or repeated press harmless
  const m = moves(g, bal), sides = (g.side || 0) + (g.pog || 0) + (g.war || 0) + (g.match || 0) + (g.bst || 0) + (g.tlx || 0), again = g.bet + sides;
  const row = g.over ? [btn(`Play again (${money(g.bet)}${sides ? ` + ${money(sides)}` : ''})`, '🔁', 'again', 1, bal < again), backButton(g.uid, g.name)]
    : isMad(g) ? [btn('Hit', '👊', 'hit', 1), btn('Stand', '✋', 'stand', 2, !m.stand), btn(`Double +${money(m.cost)}`, '💰', 'double', 3, !m.dbl)]
    : [btn('Hit', '👊', 'hit', 1), btn('Stand', '✋', 'stand', 2),
       ...(m.dbl ? [m.dblFree ? btn('Free Double', '🎟️', 'double', 3) : btn('Double', '💰', 'double', 3)] : []),
       ...(m.spl ? [m.splFree ? btn('Free Split', '🎟️', 'split', 3) : btn('Split', '✂️', 'split', 3)] : [])];
  return { allowed_mentions: { parse: [] }, embeds: [{ color, title, description: description || undefined, image: { url: `${SITE}/api/bjcards?${q}` }, footer: { text: footer } },
    ...(cash ? [moneyEmbed(cash, bal)] : [])],
    components: [{ type: 1, components: row }] };
}

/** Deals a new hand and takes the bet (plus any Push 22 side bet) in one step. Shared by /blackjack, /freebet and the site.
 *  mode 'free' = Free Bet Blackjack. Returns { g, bal } or { err }. */
export async function newHand(me, bet, mode = '', side = 0, ex = {}) {
  const free = mode === 'free', mad = mode === 'mad', cap = (v, n) => Math.min(n, Math.max(0, Math.floor(+v || 0)));
  side = free ? cap(side, MAX_PUSH22) : 0;
  const pog = free ? cap(ex.pog, MAX_SIDE) : 0, war = mad ? cap(ex.war, MAX_SIDE) : 0, match = mad ? cap(ex.match, MAX_SIDE) : 0;
  const bst = !free && !mad ? cap(ex.bst, MAX_SIDE) : 0, tlx = !free && !mad ? cap(ex.tlx, MAX_SIDE) : 0;
  const took = await takeChips(me.id, bet + side + pog + war + match + bst + tlx);
  if (took.short) { const b = took.had;
    if (b === null) return { err: `You don't have any chips yet. Use **/daily** to get some free.` };
    return { err: b < 1 ? `You're out of chips 💀 Use **/daily** for more.` : `You only have ${money(b)}. Bet that or less${side ? ' (the side bet counts too)' : ''}.` }; }
  // Free Bet + Madness deal from a six-deck shoe, shuffled every hand (classic stays one deck)
  const g = { id: randomBytes(5).toString('hex'), uid: me.id, name: me.name, bet, step: 0, deck: freshDeck(free || mad ? 6 : 1), dealer: [], hands: [{ cards: [], bet, free: 0 }], active: 0, over: false,
    ...(free ? { mode: 'free', side, ...(pog ? { pog, fb: 0 } : {}) } : mad ? { mode: 'mad', war, match } : { ...(bst ? { bst } : {}), ...(tlx ? { tlx } : {}) }) };
  if (mad) { // one card to you, two to the dealer; War + Match settle right away from your card and the up card
    g.hands[0].cards.push(draw(g)); g.dealer.push(draw(g)); g.dealer.push(draw(g)); g.hands[0].doubles = 0;
    if (war || match) { g.sides = madSides(g.hands[0].cards[0], g.dealer[0], war, match); g.sidePay = (g.sides.war ? g.sides.war.pay : 0) + (g.sides.match ? g.sides.match.pay : 0); }
  } else { g.hands[0].cards.push(draw(g)); g.dealer.push(draw(g)); g.hands[0].cards.push(draw(g)); g.dealer.push(draw(g));
    // Trilux settles right away from your two cards and the up card, whatever happens to the hand
    if (tlx) { g.sides = { tlx: trilux([...g.hands[0].cards, g.dealer[0]], tlx) }; g.sidePay = g.sides.tlx.pay; } }
  g.nat = natural(g.hands[0]) ? 1 : 0; // a dealt blackjack, for the Natural accolade
  if (natural(g.hands[0]) || total(g.dealer).t === 21) settle(g); // the dealer peeks: a dealer blackjack ends it at once
  // the bet is already off (takeChips); this pays a hand that settled on the deal (and War / Match) and saves it
  const pay = (g.over ? g.payout : 0) + (g.sidePay || 0);
  const res = await kv(pay ? ['HINCRBYFLOAT', 'bj:bal', me.id, pay] : ['HGET', 'bj:bal', me.id], nameCmd(me), ['SET', 'bj:g:' + g.id, JSON.stringify(g), 'EX', 3600],
    ...(g.over ? feedCmds(me, GAME(g), g.net, staked(g), handStats(g)) : []));
  return { g, bal: +res[0] };
}

async function blackjack(i, opts, s, mode = '') {
  const bet = Math.min(MAX_BET, Math.max(1, Math.floor((opts.bet && opts.bet.value) || DEFAULT_BET)));
  const o = k => opts[k] ? opts[k].value : 0;
  const out = await newHand(whoIs(i, s), bet, mode, o('push22'), { pog: o('potofgold'), war: o('war'), match: o('match'), bst: o('buster'), tlx: o('trilux') });
  if (out.err) return quiet(out.err);
  return json({ type: 4, data: view(out.g, out.bal) });
}
const freebet = (i, opts, s) => blackjack(i, opts, s, 'free');
const madness = (i, opts, s) => blackjack(i, opts, s, 'mad');

/** Hit / Stand / Double / Split on a hand in progress. Shared by the Discord buttons and the site.
 *  Returns { g, bal }, { err } (a message for the player), { gone } (hand expired), { notYours }, or { busy } (a tap is already being handled). */
/** step = the hand step the button was drawn for (Discord): a press from an older step changes nothing and returns { stale, g, bal }. */
export async function handAction(me, gid, action, step) {
  // one trip to read the hand, take the lock and read the balance; one trip to write and unlock
  const [raw, lock, balRaw] = await kv(['GET', 'bj:g:' + gid], ['SET', 'bj:lock:' + gid, '1', 'NX', 'EX', 5], ['HGET', 'bj:bal', me.id]);
  let wrote = false;
  const unlock = () => kv(['DEL', 'bj:lock:' + gid]).catch(() => {});
  if (!raw) { if (lock) await unlock(); return { gone: true }; }
  const g = JSON.parse(raw);
  if (g.uid !== me.id) { if (lock) await unlock(); return { notYours: g.name, cmd: CMD(g) }; }
  if (!lock) return { busy: true };
  try {
    let bal = +balRaw || 0, spend = 0;
    if (step !== undefined && (+step !== g.step || g.over)) return { stale: true, g, bal };
    if (g.over) return { busy: true };
    const h = active(g), m = moves(g, bal);
    // Madness: 21 or a bust ends the hand, and a first-card ace gets just one more card
    const madDone = () => { autoDone(h); if (h.cards[0][0] === 'A' && h.cards.length >= 2) h.done = true; };
    if (action === 'hit') { const ht = total(h.cards); if (!isMad(g) && !ht.soft && ht.t >= 18) g.thr = 1;   // an obvious throw: riders skip this hand (_ride.js)
      h.cards.push(draw(g)); if (isMad(g)) madDone(); else autoDone(h); }
    else if (action === 'stand') { if (!m.stand) return { err: 'Take your second card first: hit or double.' }; h.done = true; }
    else if (action === 'double' && isMad(g)) {
      if (!m.dbl) return { err: `Doubling now costs ${money(m.cost)} (your whole bet so far), and you have ${money(bal)}.` };
      spend = m.cost; h.bet += m.cost; h.doubles = (h.doubles || 0) + 1; h.doubled = true; h.cards.push(draw(g)); madDone();
    } else if (action === 'double') {
      if (!m.dbl) return { err: "You can't double here (two cards only, and you need the chips to match your bet)." };
      if (m.dblFree) { h.free = (h.free || 0) + g.bet; h.freeDbl = true; if (g.pog) g.fb++; } else { spend = g.bet; h.bet += g.bet; }
      h.doubled = true; h.cards.push(draw(g)); h.done = true;
    } else if (action === 'split') {
      if (!m.spl) return { err: `You can only split two cards of the same value, up to ${MAX_HANDS} hands, with chips to match your bet.` };
      const [c1, c2] = h.cards, aces = c1[0] === 'A';
      const nh = { cards: [c2, draw(g)], bet: 0, free: 0, split: true, aces };
      if (m.splFree) { nh.free = g.bet; if (g.pog) g.fb++; } else { spend = g.bet; nh.bet = g.bet; }
      h.cards = [c1, draw(g)]; h.split = true; h.aces = aces;
      g.hands.splice(g.active + 1, 0, nh);
      for (const x of [h, nh]) { if (aces) x.done = true; autoDone(x); }
    } else return { busy: true };
    if (spend) { // doubles and splits: take the extra bet in one step (another game may have spent the chips since we read them)
      const took = await takeChips(me.id, spend);
      if (took.short) return { err: `You need ${money(spend)} more on the table and have ${money(took.had || 0)}.` };
    }
    advance(g); g.step++;
    const delta = g.over ? g.payout : 0;
    const res = await kv(...(delta ? [['HINCRBYFLOAT', 'bj:bal', me.id, delta]] : [['HGET', 'bj:bal', me.id]]), ['SET', 'bj:g:' + g.id, JSON.stringify(g), 'EX', 3600], ['DEL', 'bj:lock:' + gid],
      ...(g.over ? feedCmds(me, GAME(g), g.net, staked(g), handStats(g)) : []));
    wrote = true; bal = +res[0];
    return { g, bal };
  } finally { if (!wrote) await unlock(); }
}

/** What the site may see of a hand: no deck, and the dealer's second card stays face down until it's over. */
export function publicHand(g, bal) {
  const m = moves(g, bal);
  return { id: g.id, bet: g.bet, over: g.over, active: g.active, net: g.net, payout: g.payout, mode: g.mode || 'classic', side: g.side || 0, sideWin: g.sideWin || 0, d22: !!g.d22,
    pog: g.pog || 0, pogWin: g.pogWin || 0, fb: g.fb || 0, war: g.war || 0, match: g.match || 0, bst: g.bst || 0, bstWin: g.bstWin || 0, bstN: g.bst && g.over ? g.dealer.length : 0, tlx: g.tlx || 0, sides: g.sides || null, sidePay: g.sidePay || 0, canStand: m.stand, dblCost: m.cost || 0,
    money: g.over ? betRows(g) : null,
    dealer: g.over ? g.dealer : [g.dealer[0], 'XX'], dealerTotal: total(g.over ? g.dealer : [g.dealer[0]]).t,
    hands: g.hands.map(h => ({ cards: h.cards, bet: h.bet, free: h.free || 0, doubled: !!h.doubled, doubles: h.doubles || 0, freeDbl: !!h.freeDbl, res: h.res || null, total: total(h.cards).t, soft: total(h.cards).soft })),
    canDouble: m.dbl, canSplit: m.spl, freeDouble: m.dblFree, freeSplit: m.splFree };
}

/** The buttons under a hand (custom_id bj:<action>:<hand id>). */
export async function blackjackButton(i, s) {
  if (!kvUrl() || !kvToken()) return noStorage();
  const [, action, gid, step] = String(i.data.custom_id).split(':'); // step is missing on buttons drawn before it existed
  const me = whoIs(i, s);
  if (action === 'again') {
    const [raw, lock] = await kv(['GET', 'bj:g:' + gid], ['SET', 'bj:lock:' + gid, '1', 'NX', 'EX', 5]);
    const unlock = () => kv(['DEL', 'bj:lock:' + gid]).catch(() => {});
    if (!raw) { if (lock) await unlock(); return quiet('This hand has expired. Start a new one with **/blackjack**, **/freebet** or **/madness**.'); }
    const g = JSON.parse(raw);
    if (g.uid !== me.id) { if (lock) await unlock(); return quiet(`That's ${g.name}'s hand. Start your own with **/${CMD(g)}**.`); }
    if (!lock) return json({ type: 6 });
    try {
      if (!g.over) return json({ type: 6 });
      // a second Play again on the same message while the hand it dealt is still going (say, the first answer was too slow
      // and never showed) shows that hand again instead of dealing and charging another one
      if (g.next) {
        const [nRaw, nBal] = await kv(['GET', 'bj:g:' + g.next], ['HGET', 'bj:bal', me.id]);
        const n = nRaw && JSON.parse(nRaw);
        if (n && n.uid === me.id && !n.over) return json({ type: 4, data: view(n, +nBal || 0) });
      }
      const out = await newHand(me, g.bet, g.mode, g.side, { pog: g.pog, war: g.war, match: g.match, bst: g.bst, tlx: g.tlx });
      if (out.err) return quiet(out.err);
      g.next = out.g.id; await kv(['SET', 'bj:g:' + g.id, JSON.stringify(g), 'KEEPTTL']);
      return json({ type: 4, data: view(out.g, out.bal) });
    } finally { await unlock(); }
  }
  const r = await handAction(me, gid, action, step);
  if (r.gone) return quiet('This hand has expired. Start a new one with **/blackjack**, **/freebet** or **/madness**.');
  if (r.notYours) return quiet(`That's ${r.notYours}'s hand. Start your own with **/${r.cmd}**.`);
  if (r.stale) return json({ type: 7, data: view(r.g, r.bal) }); // the message was behind: show where the hand really is, play nothing
  if (r.busy) return quiet('Your last move is still going through. If the table looks behind, press any button to refresh it.');
  if (r.err) return quiet(r.err);
  return json({ type: 7, data: view(r.g, r.bal) });
}

/** Slash commands: returns a Response, or null when the command isn't a blackjack one. */
export async function blackjackCommand(i, opts, s) {
  const run = { daily, luck: luckCmd, blackjack, freebet, madness, chips }[i.data.name];
  if (!run) return null;
  if (!kvUrl() || !kvToken()) return noStorage();
  try { return await run(i, opts, s); }
  catch (e) { console.error('blackjack', e); return quiet("Couldn't reach the chip storage just now. Try again in a moment."); }
}
