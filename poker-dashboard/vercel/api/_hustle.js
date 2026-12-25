// Side Hustle (Dec 15 2026, Renato's pick, mockup https://claude.ai/artifact/KWUZLpLRKUtEXXTJ33bctB): every casino day (from the
// 16:00 UTC reset) one house game is picked at random, never this week's Game of the Week and never yesterday's game, with one
// mission for everyone (MISSIONS). Finish it with $5+ hands on that game and the prize is paid on the spot. When HUSTLE.round
// (3) people have finished, the house buys a round: every finisher gets the prize AGAIN (Dec 15 2026, Renato), and so does anyone
// who finishes after that. HIDDEN luck (Renato: never shown or named): +HUSTLE.solo (1) for finishing, +HUSTLE.luck (2) more from
// the round, in hash lk:h (used up by the next claim, like the dividend's). (No happy hour: Renato took it out.)
//   - The day's game + mission come from a hash of the date, chained from START (so "not yesterday's" holds), no Redis read.
//   - Counting: feedCmds sends ONE EVAL (HUSTLE_LUA) on a $5+ hand of the day's game that moves the mission (count missions skip
//     hands that add nothing). Every other hand costs nothing.
//   - Redis: hu:<day> hash = id -> progress, 'd:<id>' -> finish number, '#' -> finishers, 'f' -> finisher ids in order. 3 days.
//     hu:post:<day> = the daily #casino post went out (sweepRides, the hour after the reset).
//   - Books: 'side hustle' (hs:wk/hs:all, chips paid). Titles (ACC in loot.js): Gig Worker (ac:n hustle 10), Team Lead (hulead:
//     the finisher who set off the round), Overtime (huot: finished in the last hour before the reset).
//   - Shown: #casino post at the reset (yesterday's finishers + today's hustle), a #casino line when the round is bought, Discord
//     game replies get a progress footer + a private note on finishing, the site lobby card + a line under the table.
import { kv, kvHooks, money, lastReset, weekKey, expOnce, KEEP_WEEKS } from './_blackjack.js';
import { featuredGame } from './_featured.js';
import { postCasino } from './_rewards.js';
import { createHash } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';

export const HUSTLE = { minBet: 5, round: 3, luck: 2, solo: 1, keep: 3 * 86400, lastHour: 3600e3 };
const DAY = 864e5, START = '2026-12-15';
export const HUSTLE_GAMES = ['blackjack', 'free bet', 'madness', 'UTH', 'baccarat', 'roulette', 'three card', 'craps'];
// Three Card Poker joined the draw (Renato, Dec 15 2026) from the casino day ADDED['three card'] on; earlier days keep the old pool,
// so days already picked (and the "not yesterday's" chain) don't change when it ships.
const ADDED = { 'three card': '2026-12-16', craps: '2026-12-24' };   // craps: Renato, Dec 23 2026
export const GAME_NAME = { blackjack: 'Blackjack', 'free bet': 'Free Bet', madness: 'Madness', UTH: 'Ultimate Texas', baccarat: 'Baccarat', roulette: 'Roulette', 'three card': 'Three Card', craps: 'Craps' };
export const GAME_CMD = { blackjack: '/blackjack', 'free bet': '/freebet', madness: '/madness', UTH: '/uth', baccarat: '/baccarat', roulette: '/roulette', 'three card': '/threecard', craps: '/craps' };
export const GAME_ROUTE = { blackjack: 'blackjack', 'free bet': 'freebet', madness: 'madness', UTH: 'uth', baccarat: 'baccarat', roulette: 'roulette', 'three card': 'threecard', craps: 'craps' };

// Missions per game. s = 1: a run (a win adds 1, a loss starts over, anything else skips); else each hand adds f(e).
// e = the hand's events (hustleEv* below): w main result sign, nat, dbl paid doubles won, fdbl free doubles won, sw side bets won,
// p22, pog, war, match, mad2, cat (UTH hand rank 0-9), trips, bk (banker bet: 1 won, -1 lost), tie, num (straight-up hit),
// three card: pp (Pair Plus won), six (6 Card Bonus won), c3 (your three cards: 0 high card .. 5 straight flush).
const win = e => e.w > 0 ? 1 : 0, run = e => e.w > 0 ? 1 : e.w < 0 ? -1 : 0;
export const MISSIONS = {
  blackjack: [
    { k: 'w5', t: 'Win 5 hands', d: '$5+ hands', n: 5, v: 10, f: win },
    { k: 'nat2', t: 'Hit 2 blackjacks', d: 'Naturals only', n: 2, v: 15, f: e => e.nat || 0 },
    { k: 'dbl3', t: 'Win 3 doubles', d: 'Double down and win', n: 3, v: 10, f: e => e.dbl || 0 },
    { k: 'side', t: 'Win a side bet', d: 'Buster or Trilux', n: 1, v: 10, f: e => e.sw || 0 },
    { k: 'run3', t: 'Win 3 hands in a row', d: 'Pushes skip, a loss starts over', n: 3, v: 15, s: 1, f: run }],
  'free bet': [
    { k: 'w5', t: 'Win 5 hands', d: '$5+ hands', n: 5, v: 10, f: win },
    { k: 'fdbl3', t: 'Win 3 free doubles', d: 'Free doubles only', n: 3, v: 10, f: e => e.fdbl || 0 },
    { k: 'p22', t: 'Hit Push 22', d: 'Push 22 side bet', n: 1, v: 15, f: e => e.p22 || 0 },
    { k: 'pog', t: 'Win the Pot of Gold', d: 'Pot of Gold side bet', n: 1, v: 10, f: e => e.pog || 0 }],
  madness: [
    { k: 'mad2', t: 'Win a hand doubled twice', d: 'Double, double, win', n: 1, v: 10, f: e => e.mad2 || 0 },
    { k: 'w5', t: 'Win 5 hands', d: '$5+ hands', n: 5, v: 10, f: win },
    { k: 'war3', t: 'Win War 3 times', d: 'War side bet', n: 3, v: 10, f: e => e.war || 0 },
    { k: 'match', t: 'Hit a pair on Match', d: 'Match side bet, pair or suited pair', n: 1, v: 15, f: e => e.match || 0 }],
  UTH: [
    { k: 'w5', t: 'Win 5 hands', d: '$5+ ante', n: 5, v: 10, f: win },
    { k: 'flush', t: 'Make a flush or better', d: 'Your best five cards', n: 1, v: 15, f: e => (e.cat || 0) >= 5 ? 1 : 0 },
    { k: 'trips', t: 'Hit Trips', d: 'Trips side bet', n: 1, v: 10, f: e => e.trips || 0 },
    { k: 'run3', t: 'Win 3 hands in a row', d: 'Pushes skip, a loss starts over', n: 3, v: 15, s: 1, f: run }],
  baccarat: [
    { k: 'w5', t: 'Win 5 coups', d: 'Player, Banker or Tie', n: 5, v: 10, f: win },
    { k: 'bk3', t: 'Win Banker 3 in a row', d: 'Banker bets only', n: 3, v: 15, s: 1, f: e => e.bk || 0 },
    { k: 'tie', t: 'Hit a Tie', d: 'Tie bet pays', n: 1, v: 20, f: e => e.tie || 0 },
    { k: 'p15', t: 'Play 15 coups', d: 'Any side, $5+', n: 15, v: 5, f: () => 1 }],
  roulette: [
    { k: 'num', t: 'Hit a number', d: 'Straight-up bet', n: 1, v: 20, f: e => e.num || 0 },
    { k: 'w5', t: 'Win 5 spins', d: 'Come out ahead on a spin', n: 5, v: 5, f: win },
    { k: 'run3', t: 'Win 3 spins in a row', d: 'A losing spin starts over', n: 3, v: 15, s: 1, f: run }],
  'three card': [
    { k: 'w5', t: 'Win 5 hands', d: '$5+ ante', n: 5, v: 10, f: win },
    { k: 'pp3', t: 'Win Pair Plus 3 times', d: 'Pair Plus side bet', n: 3, v: 10, f: e => e.pp || 0 },
    { k: 'str', t: 'Get dealt a straight or better', d: 'Your three cards', n: 1, v: 15, f: e => (e.c3 || 0) >= 3 ? 1 : 0 },
    { k: 'six', t: 'Hit the 6 Card Bonus', d: 'Trips or better in all six cards', n: 1, v: 15, f: e => e.six || 0 },
    { k: 'run3', t: 'Win 3 hands in a row', d: 'Pushes skip, a fold or loss starts over', n: 3, v: 15, s: 1, f: run }],
  // craps: one "hand" = one roll that decides $5+ of your bets (events built in settle() in _craps.js)
  craps: [
    { k: 'w5', t: 'Win 5 rolls', d: 'Come out ahead on a roll, $5+ decided', n: 5, v: 10, f: win },
    { k: 'made2', t: 'Make 2 points as the shooter', d: 'Your roll hits the point', n: 2, v: 15, f: e => e.made || 0 },
    { k: 'hard', t: 'Hit a Hardway', d: 'Hard 4, 6, 8 or 10', n: 1, v: 15, f: e => e.hard || 0 },
    { k: 'one', t: 'Win a one-roll bet', d: 'Any 7, Any Craps, Yo, Snake Eyes or Boxcars', n: 1, v: 10, f: e => e.one || 0 },
    { k: 'run3', t: 'Win 3 rolls in a row', d: 'Pushes skip, a losing roll starts over', n: 3, v: 15, s: 1, f: run }],
};

const iso = ms => new Date(ms).toISOString().slice(0, 10);
const hash = s => createHash('sha256').update(s).digest().readUInt32BE(0);
/** The casino day holding `now` as 'YYYY-MM-DD' (the date of its 16:00 UTC reset). */
export const hustleDay = (now = Date.now()) => iso(lastReset(now));
const memo = new Map();
/** { day, game, m (mission), ends } for the casino day holding now. */
export function hustleFor(now = Date.now()) {
  const day = hustleDay(now);
  if (memo.has(day)) return memo.get(day);
  let t = Date.parse(START + 'T16:00:00Z'), prev = null, out = null;
  const end = lastReset(now);
  if (end < t) t = end;   // before the start: just that day
  for (; t <= end; t += DAY) {
    const d = iso(t), gotw = featuredGame(t + 60e3), pool = HUSTLE_GAMES.filter(g => g !== gotw && g !== prev && !(ADDED[g] && d < ADDED[g]));
    const game = pool[hash(d + '|hustle') % pool.length], list = MISSIONS[game];
    out = { day: d, game, m: list[hash(d + '|mission|' + game) % list.length], ends: t + DAY };
    prev = game;
  }
  if (memo.size > 20) memo.clear();
  memo.set(day, out);
  return out;
}

// ---------- hand events (built where each game settles; passed to feedCmds as stats.hu) ----------
const sign = n => n > 0.004 ? 1 : n < -0.004 ? -1 : 0;
/** Blackjack / Free Bet / Madness hand (solo or live). main = the main bet's net (betRows(g).main). */
export function hustleEvBj(g, main) {
  const won = h => (h.won || 0) > 0, sd = g.sides || {};
  return { w: sign(main), nat: g.nat || 0,
    dbl: g.hands.filter(h => h.doubled && !h.freeDbl && won(h)).length, fdbl: g.hands.filter(h => h.freeDbl && won(h)).length,
    sw: ((g.bstWin || 0) > 0 ? 1 : 0) + (sd.tlx && sd.tlx.res === 'win' ? 1 : 0), bst: (g.bstWin || 0) > 0 ? 1 : 0, tlx: sd.tlx && sd.tlx.res === 'win' ? 1 : 0,   // bst/tlx apart for Side Quest (_events.js)
    p22: (g.sideWin || 0) > 0 ? 1 : 0, pog: (g.pogWin || 0) > 0 ? 1 : 0,
    war: sd.war && sd.war.res === 'win' ? 1 : 0, match: sd.match && sd.match.res === 'win' && /pair/.test(sd.match.kind || '') ? 1 : 0,
    mad2: g.mode === 'mad' && (g.hands[0].doubles || 0) >= 2 && won(g.hands[0]) ? 1 : 0 };
}
/** UTH hand: main = the hand's net without Trips (betRows(g).main). A fold is a loss. */
export function hustleEvUth(g, main) {
  const tr = (g.lines || []).find(l => l[0] === 'Trips');
  return { w: g.res === 'fold' ? -1 : sign(main), cat: g.cat || 0, trips: tr && tr[2] > 0 ? 1 : 0 };
}
/** Baccarat coup: side = 'player' | 'banker' | 'tie', winner = the coup's winner. */
export function hustleEvBac(side, winner, net) {
  return { w: sign(net), bk: side === 'banker' ? (winner === 'banker' ? 1 : winner === 'tie' ? 0 : -1) : 0, tie: side === 'tie' && winner === 'tie' ? 1 : 0 };
}
/** Three Card Poker hand: main = Ante + Play + Ante bonus (betRows(g).main). A fold is a loss. */
export function hustleEvTc(g, main) {
  const won = k => (g.lines || []).some(l => l[0] === k && l[2] > 0) ? 1 : 0;
  const suits = new Set(g.me.map(c => c[1])).size;
  const V = c => 'TJQKA'.indexOf(c) >= 0 ? 10 + 'TJQKA'.indexOf(c) : +c, v = g.me.map(c => V(c[0])).sort((a, b) => b - a);
  const st = (v[0] - v[1] === 1 && v[1] - v[2] === 1) || (v[0] === 14 && v[1] === 3 && v[2] === 2);
  const c3 = st && suits === 1 ? 5 : v[0] === v[2] ? 4 : st ? 3 : suits === 1 ? 2 : v[0] === v[1] || v[1] === v[2] ? 1 : 0;
  return { w: g.res === 'fold' ? -1 : sign(main), pp: won('Pair Plus'), six: won('6 Card Bonus'), c3 };
}
/** Roulette spin for one player: their bets, the number, their net. */
export const hustleEvRo = (bets, n, net) => ({ w: sign(net), num: bets.some(b => b.type === 'num' && b.num === n) ? 1 : 0 });

// ---------- counting ----------
// KEYS: hu:<day>, bj:bal, lk:h (hidden luck), hs:wk:<week>, hs:all, ac:n:<id>, ac:dirty. ARGV: id, run (1 = a run mission), x, need, prize, keep, round, luck, lastHour (1/0), solo luck.
// Returns '' (nothing changed / already done), 'p<progress>' or 'f<finish number>'.
export const HUSTLE_LUA = "local id=ARGV[1] if redis.call('HEXISTS',KEYS[1],'d:'..id)==1 then return '' end "
  + "local x=tonumber(ARGV[3]) local p "
  + "if ARGV[2]=='1' then if x>0 then p=redis.call('HINCRBY',KEYS[1],id,1) elseif x<0 then if tonumber(redis.call('HGET',KEYS[1],id) or '0')==0 then return '' end redis.call('HSET',KEYS[1],id,0) p=0 else return '' end "
  + "else p=redis.call('HINCRBY',KEYS[1],id,x) end "
  + "if tonumber(ARGV[6])>0 then redis.call('EXPIRE',KEYS[1],ARGV[6]) end "
  + "if p<tonumber(ARGV[4]) then return 'p'..p end "
  + "local n=redis.call('HINCRBY',KEYS[1],'#',1) redis.call('HSET',KEYS[1],'d:'..id,n) "
  + "local z=tonumber(ARGV[5]) redis.call('HINCRBYFLOAT',KEYS[2],id,z) redis.call('HINCRBYFLOAT',KEYS[4],'side hustle',-z) redis.call('HINCRBYFLOAT',KEYS[5],'side hustle',-z) "
  + "local f=redis.call('HGET',KEYS[1],'f') f=f and (f..','..id) or id redis.call('HSET',KEYS[1],'f',f) "
  + "local r=tonumber(ARGV[7]) local L=tonumber(ARGV[8]) "
  + "redis.call('HINCRBY',KEYS[3],id,tonumber(ARGV[10])) "
  + "if n>=r then local k=0 for who in string.gmatch(n==r and f or id,'[^,]+') do redis.call('HINCRBYFLOAT',KEYS[2],who,z) redis.call('HINCRBY',KEYS[3],who,L) k=k+1 end "
  + "redis.call('HINCRBYFLOAT',KEYS[4],'side hustle',-z*k) redis.call('HINCRBYFLOAT',KEYS[5],'side hustle',-z*k) if n==r then redis.call('HINCRBY',KEYS[6],'hulead',1) end end "
  + "redis.call('HINCRBY',KEYS[6],'hustle',1) if ARGV[9]=='1' then redis.call('HINCRBY',KEYS[6],'huot',1) end redis.call('SADD',KEYS[7],id) "
  + "return 'f'..n";
const keepSeen = new Set();
/** The mission EVAL for one finished house hand ([] unless it's the day's game, $5+, and it can move the mission). Appended by feedCmds. */
export function hustleCmds(me, game, wager, ev, now = Date.now()) {
  if (!me || !me.id || !ev || (+wager || 0) < HUSTLE.minBet) return [];
  const h = hustleFor(now);
  if (!h || game !== h.game) return [];
  const x = Math.round(+h.m.f(ev) || 0);
  if (!h.m.s && x <= 0) return [];
  const key = 'hu:' + h.day, keep = keepSeen.has(key) ? 0 : (keepSeen.add(key), HUSTLE.keep);
  if (keepSeen.size > 50) keepSeen.clear();
  const wk = weekKey(now);
  return [['EVAL', HUSTLE_LUA, 7, key, 'bj:bal', 'lk:h', 'hs:wk:' + wk, 'hs:all', 'ac:n:' + me.id, 'ac:dirty',
    me.id, h.m.s ? 1 : 0, x, h.m.n, h.m.v, keep, HUSTLE.round, HUSTLE.luck, h.ends - now <= HUSTLE.lastHour ? 1 : 0, HUSTLE.solo], ...expOnce('hs:wk:' + wk, KEEP_WEEKS)];
}
// Discord replies and site game requests run inside hustleSink.run([], ...): kv() hands every answered hustle EVAL to hustleSeen,
// which lands here as { id, p, need, done, n, prize, round }.
export const hustleSink = new AsyncLocalStorage();
/** Called by kv() for each HUSTLE_LUA answer. */
export function hustleSeen(c, res) {
  const r = String(res || ''); if (!r) return;
  const id = c[10], need = +c[13], prize = +c[14], round = +c[16];
  const it = r[0] === 'f' ? { id, done: true, n: +r.slice(1), need, p: need, prize, round } : { id, done: false, p: +r.slice(1), need, prize, round };
  const s = hustleSink.getStore(); if (s) s.push(it);
  if (it.done && it.n === round && kvHooks.onHustle) try { kvHooks.onHustle(c[3]); } catch (e) { console.error('hustle hook', e); }
}

// ---------- reads + views ----------
/** One read for the lobby: your progress, your finish number, how many finished, the finishers in order. */
export const hustleReads = (id, now = Date.now()) => [['HMGET', 'hu:' + hustleFor(now).day, id || '-', 'd:' + (id || '-'), '#', 'f']];
const clean = s => String(s || 'Someone').replace(/[*_~`|\\]/g, '');
/** The lobby card: { day, game, name, cmd, route, t, d, need, prize, ends, mine: { p, done } | null, fins: [names], round } */
export function hustleView(raw, names = {}, id = null, now = Date.now()) {
  const h = hustleFor(now), [p, d, cnt, f] = raw || [];
  const ids = String(f || '').split(',').filter(Boolean);
  return { day: h.day, game: h.game, name: GAME_NAME[h.game], cmd: GAME_CMD[h.game], route: GAME_ROUTE[h.game], t: h.m.t, d: h.m.d, need: h.m.n, prize: h.m.v,
    ends: h.ends, run: h.m.s ? 1 : 0, fins: ids.map(x => clean(names[x])), count: +cnt || ids.length, round: HUSTLE.round, minBet: HUSTLE.minBet,
    gotw: featuredGame(now), mine: id ? { p: Math.min(+p || 0, h.m.n), done: !!d } : null };
}

// ---------- Discord ----------
/** Discord game reply: adds a "💼 Side hustle 2/5" footer when this tap moved the mission (no extra message). */
export async function hustleTag(res, i, items = []) {
  try {
    if (i.data && /^cr:/.test(i.data.custom_id || '')) return res;   // the craps table is one shared message: no personal footer on it
    const uid = (i.member && i.member.user && i.member.user.id) || (i.user && i.user.id), it = items.filter(x => x.id === uid).pop();
    if (!it || it.done || !res || !(res.headers.get('content-type') || '').includes('application/json')) return res;
    const j = JSON.parse(await res.clone().text()), dd = j && j.data, e = dd && dd.embeds && dd.embeds[0];
    if (!e || (dd.flags & 64)) return res;
    const was = (e.footer && e.footer.text) || '', h = hustleFor();
    e.footer = { ...(e.footer || {}), text: (was + (was ? ' · ' : '') + `💼 Side hustle ${it.p}/${it.need}${h.m.s && it.p === 0 ? ' (run reset)' : ''}`).slice(0, 2000) };
    return new Response(JSON.stringify(j), { status: res.status, headers: { 'Content-Type': 'application/json' } });
  } catch (err) { return res; }
}
/** Private follow-up (only the player sees it) when this tap finished the side hustle. Retries while Discord registers the reply. */
export async function hustleNote(i, items = []) {
  const uid = (i.member && i.member.user && i.member.user.id) || (i.user && i.user.id);
  const it = items.find(x => x.id === uid && x.done);
  if (!it || !i.token || !i.application_id) return;
  const h = hustleFor();
  const round = it.n >= it.round ? `\n🍺 Round on the house: another ||+${money(it.prize)}||${it.n === it.round ? ". You're the one who set it off" : ''}.` : `\n🍺 ${it.round - it.n} more finisher${it.round - it.n > 1 ? 's' : ''} and the house buys a round: everyone who finished gets the prize again.`;
  const content = `💼 **Side hustle done!** ${h.m.t} on ${GAME_NAME[h.game]}. Paid ||+${money(it.prize)}|| (already in your chips).${round}`;
  const url = `https://discord.com/api/v10/webhooks/${i.application_id}/${i.token}`;
  for (let k = 0; k < 4; k++) {
    await new Promise(ok => setTimeout(ok, k ? 1500 * k : 1200));
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content, flags: 64, allowed_mentions: { parse: [] } }) }).catch(() => null);
    if (r && r.ok) return;
  }
}
const nameList = ns => ns.length <= 1 ? ns.join('') : ns.slice(0, -1).join(', ') + ' and ' + ns[ns.length - 1];
/** #casino line the moment the round is bought (kvHooks.onHustle, set in discord.js). key = hu:<day>. */
export async function roundPost(key) {
  const [f] = await kv(['HGET', key, 'f']);
  const ids = String(f || '').split(',').filter(Boolean).slice(0, HUSTLE.round);
  if (ids.length < HUSTLE.round) return null;
  const [got, ...names] = await kv(['SET', key + ':round', '1', 'NX', 'EX', HUSTLE.keep], ...ids.map(x => ['HGET', 'bj:name', x]));
  if (!got) return null;
  const h = hustleFor();
  return postCasino({ content: `🍺 **Round on the house!** ${nameList(names.map(n => '**' + clean(n) + '**'))} finished today's side hustle, so they each get the **${money(h.m.v)}** prize again, and so does anyone else who finishes ${h.m.t.toLowerCase()} on ${GAME_NAME[h.game]} before the reset.`, allowed_mentions: { parse: [] } });
}
/** The daily #casino post (Dec 15 2026, Renato: dividend + side hustle merged into one short post, no explainer or luck hint lines).
 *  divLine = the dividend's one line from payDividend (or ''). Text only, so it can be checked without Discord. */
export function dailyText(today, divLine = '') {
  const t = today.m.t.charAt(0).toLowerCase() + today.m.t.slice(1);
  return ['☀ **Today @ The Study**', divLine,
    `💼 Side hustle (${GAME_NAME[today.game]}): ${t} for **${money(today.m.v)}** · ${HUSTLE.round} finishers = 🍺 double prize`].filter(Boolean).join('\n');
}
let posted = '';
/** From sweepRides: the daily post, once, in the hour after the reset. divLine = today's dividend line (sweepRides runs the dividend first).
 *  Returns true when this call sent the post. */
export async function maybeHustlePost(now = Date.now(), divLine = '') {
  const today = hustleFor(now);
  if (now - lastReset(now) > 3600e3 || posted === today.day) return false;
  const [got] = await kv(['SET', 'hu:post:' + today.day, '1', 'NX', 'EX', 7 * 86400]);
  posted = today.day;
  if (!got) return false;
  await postCasino({ content: dailyText(today, divLine), allowed_mentions: { parse: [] } });
  return true;
}

