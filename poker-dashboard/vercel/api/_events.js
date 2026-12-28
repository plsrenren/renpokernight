// Weekly events (Dec 2026, Renato's go on mockup https://claude.ai/artifact/VgjQsjvbd6m4hCsmdxuaMd): one casino event a week, drawn at the
// Monday 16:00 UTC reset, page /events, Discord /event. Players vs the House and Game of the Week keep running underneath.
//   - Events (EVENTS): Blue vs Red (_bluered.js), Survivor (off: out of the draw), Bracket, King of the Hill (all three on Board moves), Side Quest (side bet stamps),
//     Big Hit (best win as a multiple of the bet), Tag the Floor (own a table game with your best scoring run on it).
//   - The draw (eventOf): RANDOM, never one that ran in the last EV.cool (3) weeks, so each draw picks from 3; weighted by weeks waiting.
//     Worked out from a hash of the week + a server secret, chained from EV.start (like Side Hustle), so it needs no Redis and nobody can
//     work out next week's. The page only shows which events are in the draw.
//   - Prize pot (potOf): EV.cut (15%) of the house's table win that week, between EV.floor and EV.cap, + rollover from a week nobody won
//     + sponsors. Sponsors: $25 = $20 to the pot (the house keeps $5) + 1 shown luck (lk), up to 3 a week.
//   - Side pot: $10 to join until Wednesday's reset, the house keeps 10%, 60/30/10 to the best 3 entrants by the event's own ranking,
//     money back if fewer than 4 join.
//   - Daily checks (eventDaily, from sweepRides in the hour after each reset; rollEvents runs the Sunday one before settling): Survivor cuts,
//     King of the Hill crowns, Bracket rounds. Per hand (eventCmds, from feedCmds): Side Quest stamps + Big Hit bests, only on their weeks
//     and only on hands that can count.
//   - Monday (rollEvents: Monday cron, sweep fallback, page/Board look): last week's daily check, payouts, rollover, the new week's snapshot,
//     one #casino post. Prizes are new chips booked as 'events' in hs:wk / hs:all (not in the players vs the house score).
// Redis: ev:o:<week> (id -> log price at the week start, '~q' = quarter), ev:st:<week> (JSON state: Survivor/King/Bracket), ev:pot:<week>
//   (sp sponsor $, ro rollover $, 's:<id>' sponsors), ev:in:<week> (side pot entrants), ev:q:<week> ('<id>:<stamp>' -> 'points|ms'),
//   ev:big:<week> (zset id -> multiple) + ev:bg:<week> (id -> 'x|game|bet|ms'), ev:res:<week>, ev:hist (last 12 results), ev:d:<day>, ev:roll:<week>.
import { kv, money, takeChips, quarterOf, weekKey, weekStart, lastReset, expOnce, KEEP_WEEKS, FEED_KEEP, HOUSE_GAMES } from './_blackjack.js';
// _rewards / _dividend / _bluered load on first use: _blackjack.js imports this file (eventCmds), and those import back into it
const postCasino = async (...a) => (await import('./_rewards.js')).postCasino(...a);
const dayTop = async (...a) => (await import('./_dividend.js')).winners(...a);
const bvrRoll = async (...a) => (await import('./_bluered.js')).rollWeek(...a);
const teamView = async (...a) => (await import('./_bluered.js')).teamView(...a);
const teamSeries = async (...a) => (await import('./_bluered.js')).teamSeries(...a);
import { createHash } from 'node:crypto';
import { featuredGame } from './_featured.js';

export const EV = { start: '2026-12-28', prior: { '2026-12-21': 'bvr' }, cool: 3, cut: 0.15, floor: 50, cap: 300, roMax: 300,
  spon: { amt: 25, pot: 20, max: 3, luck: 1 }, side: { amt: 10, rake: 0.1, min: 4, split: [0.6, 0.3, 0.1] },
  surv: { hands: 5, enter: 5 },
  // Tag the Floor: points a $5+ hand (main win +main / loss -main, each side bet hit +side), times the bet bonus (mult: [min bet, x], biggest first), Game of the Week x gotw
  tag: { main: 10, side: 4, gotw: 2, min: 5, mult: [[500, 2.5], [100, 2], [25, 1.5]] }, king: { luck: 1 }, quest: { need: 6, split: 0.7 }, big: { min: 5, x: 3 }, keep: 60 * 86400 };
export const EVENTS = {
  bvr: { name: 'Blue vs Red', c: '#7fa2ff', kind: 'Teams', rules: 'Two teams drafted Monday. Better average Board move wins. Back your team on the Board.' },
  surv: { off: 1, name: 'Survivor', c: '#ff9f5a', kind: 'Last one standing', rules: 'Play 5 hands by Wednesday to get in. Then each day: under 5 hands is out, and the 2 worst Board moves are cut (1 once 6 are left). Monday, whoever is left splits the pot.' },
  bracket: { name: 'Bracket', c: '#e0507f', kind: 'Head to head', rules: "Last week's top 8 bettors, head to head on Board moves: Mon–Wed, Wed–Fri, Fri–Mon. Winner 60%, runner-up 25%, semis 7.5% each." },
  king: { name: 'King of the Hill', c: '#c9a2ff', kind: 'Daily crown', rules: "Each day's best Board gainer (10+ hands) takes the crown and +1 luck. Most crowns on Monday takes the pot." },
  quest: { name: 'Side Quest', c: '#6fd6e8', kind: 'Side bets', rules: "Win a side bet to stamp it, 12 to collect. Today's hot side counts double. 6+ stamps split 70% by points, first full card gets 30%." },
  tag: { name: 'Tag the Floor', c: '#ff9f5a', kind: 'Own the tables', rules: 'Every table game is a wall. Your best run on a game this week tags it: main bet win +10, loss −10, each side bet hit +4, bigger bets count up to ×2.5, Game of the Week ×2. Beat the wall\'s best run to spray over it. Monday, each wall pays its owner a share of the pot (Game of the Week counts double).' },
  big: { name: 'Big Hit', c: '#f1c75b', kind: 'One big win', rules: 'Your best win as a multiple of the bet ($5+, 3x or more). Top 3 take 50/30/20.' },
};
// off: out of the draw (Survivor, Dec 28 2026, Renato: too few daily players, it was down to 2 by Wednesday); its code stays for old weeks
export const KEYS = Object.keys(EVENTS).filter(k => !EVENTS[k].off);
// Side Quest stamps: [key, name]. Read from the hand's Side Hustle events (stats.hu, see _hustle.js / _craps.js).
export const STAMPS = [['bst', 'Buster'], ['tlx', 'Trilux'], ['p22', 'Push 22'], ['pog', 'Pot of Gold'], ['war', 'War'], ['match', 'Match'],
  ['trips', 'Trips'], ['pp', 'Pair Plus'], ['six', '6 Card'], ['tie', 'Tie'], ['hard', 'Hardway'], ['one', 'One-roll']];

const DAY = 864e5, WEEK = 7 * DAY, SITE = 'https://www.thepoker.study';
const r2 = n => Math.round(n * 100) / 100;
const iso = t => new Date(t).toISOString().slice(0, 10);
const addW = (wk, n = 1) => iso(Date.parse(wk + 'T00:00:00Z') + n * WEEK);
const clean = s => String(s || 'Someone').replace(/[*_~`|<>@]/g, '').trim() || 'Someone';
const num = a => { const o = {}; for (let k = 0; k < (a || []).length; k += 2) o[a[k]] = +a[k + 1]; return o; };
const str = a => { const o = {}; for (let k = 0; k < (a || []).length; k += 2) o[a[k]] = String(a[k + 1]); return o; };
const json = s => { try { return s ? JSON.parse(s) : null; } catch (e) { return null; } };
const pct = lp => { const c = (Math.exp(+lp || 0) - 1) * 100; return (c >= 0 ? '+' : '') + c.toFixed(2) + '%'; };
const u01 = s => createHash('sha256').update(`${s}|event|${process.env.KV_REST_API_TOKEN || ''}`).digest().readUInt32BE(0) / 2 ** 32;
const wkStartMs = wk => Date.parse(wk + 'T16:00:00Z');

// ---------- the draw ----------
const memo = new Map(Object.entries(EV.prior));
/** The event of week wk ('YYYY-MM-DD' Monday), or null before EV.start. No Redis. */
export function eventOf(wk) {
  if (memo.has(wk)) return memo.get(wk);
  if (wk < EV.start) return null;
  for (let w = EV.start; w <= wk; w = addW(w)) if (!memo.has(w)) memo.set(w, pick(w));
  return memo.get(wk);
}
const histBefore = w => [...memo.entries()].filter(([k]) => k < w).sort((a, b) => a[0] < b[0] ? 1 : -1);   // newest first
/** Events that can come up in week w: none of the last EV.cool weeks', each weighted by weeks since it last ran (never = EV.cool + 1). */
export function poolFor(w) {
  const h = histBefore(w), recent = h.slice(0, EV.cool).map(x => x[1]);
  return KEYS.map(k => { const i = h.findIndex(x => x[1] === k), ago = i < 0 ? EV.cool + 1 : i + 1;
    return { k, ok: !recent.includes(k), wt: Math.min(6, ago), back: recent.includes(k) ? EV.cool + 1 - ago : 0 }; });
}
function pick(w) {
  const c = poolFor(w).filter(x => x.ok), tot = c.reduce((t, x) => t + x.wt, 0);
  let u = u01(w) * tot;
  for (const x of c) { if ((u -= x.wt) < 0) return x.k; }
  return c[c.length - 1].k;
}
/** Side Quest's hot side for a casino day (the date of the day's 16:00 UTC reset). */
export const hotOf = day => STAMPS[Math.floor(u01(day + '|hot') * STAMPS.length)][0];

// ---------- per hand (from feedCmds) ----------
const QUEST_LUA = "for i=1,#ARGV-1 do redis.call('HSETNX',KEYS[1],ARGV[i],ARGV[#ARGV]) end return 1";
const BIG_LUA = "local s=redis.call('ZSCORE',KEYS[1],ARGV[1]) if s and tonumber(s)>=tonumber(ARGV[2]) then return 0 end "
  + "redis.call('ZADD',KEYS[1],ARGV[2],ARGV[1]) redis.call('HSET',KEYS[2],ARGV[1],ARGV[3]) redis.call('EXPIRE',KEYS[1],ARGV[4]) redis.call('EXPIRE',KEYS[2],ARGV[4]) return 1";
/** Stamps a hand earned (Side Quest), from its Side Hustle events. bj sw = Buster/Trilux together, so bst/tlx come from hustleEvBj. */
export const stampsOf = hu => !hu ? [] : STAMPS.map(s => s[0]).filter(k => +hu[k] > 0);
/** Commands for one finished house-game hand: [] on most hands (only Side Quest weeks with a side bet win, Big Hit weeks with a 3x+ win). */
export function eventCmds(me, game, net, wager, hu, ride, now = Date.now()) {
  if (!me || !me.id || !HOUSE_GAMES.has(game)) return [];
  const wk = weekKey(now), k = eventOf(wk);
  if (k === 'quest') {
    const st = stampsOf(hu);
    if (!st.length) return [];
    const hot = hotOf(iso(lastReset(now)));
    // a hot stamp is saved worth 2 points; HSETNX keeps the first one, so a later hot hit doesn't upgrade a stamp you already have
    const cmds = st.filter(s => s !== hot).length ? [['EVAL', QUEST_LUA, 1, 'ev:q:' + wk, ...st.filter(s => s !== hot).map(s => me.id + ':' + s), '1|' + now]] : [];
    if (st.includes(hot)) cmds.push(['EVAL', QUEST_LUA, 1, 'ev:q:' + wk, me.id + ':' + hot, '2|' + now]);
    return [...cmds, ...expOnce('ev:q:' + wk, EV.keep)];
  }
  if (k === 'tag') {
    const d = tagPoints(game, net, wager, hu, ride, now);
    if (!d) return [];
    return [['EVAL', TAG_LUA, 2, 'ev:tg:' + wk, 'ev:tgs:' + wk, game, me.id, d, now], ...expOnce('ev:tg:' + wk, EV.keep), ...expOnce('ev:tgs:' + wk, EV.keep)];
  }
  if (k === 'big') {
    if (!(+wager >= EV.big.min) || !(net > 0)) return [];
    const x = Math.floor(net / wager * 100) / 100;
    if (x < EV.big.x) return [];
    return [['EVAL', BIG_LUA, 2, 'ev:big:' + wk, 'ev:bg:' + wk, me.id, x + 0.009 * (1 - (now - weekStart(now)) / WEEK),   // ties: the earlier hit ranks higher
      `${x}|${game}|${r2(wager)}|${now}`, EV.keep]];
  }
  return [];
}

// ---------- Tag the Floor (Dec 28 2026, Renato's go on mockup https://claude.ai/artifact/3oLnhLVLpauo1FypCtAzLh) ----------
// Hash ev:tg:<week>: 'n|<game>|<id>' = running score, 'p|<game>|<id>' = best run (peak), 'o|<game>' = the wall's owner '<id>|<peak>|<ms>'.
// A wall changes hands only on a strictly higher peak (a tie stays with whoever got there first). List ev:tgs:<week> = '<game>|<id>|<old owner>|<peak>'
// on each change, posted in #casino by tagNews (sweep, ~25 min, batched). One EVAL a scoring hand, only on Tag weeks.
export const TAG_GAMES = { blackjack: 'Blackjack', 'free bet': 'Free Bet', madness: 'Madness', UTH: "Ultimate Hold'em", baccarat: 'Baccarat', roulette: 'Roulette', 'three card': 'Three Card', craps: 'Craps' };
const TAG_LUA = "local h,g,id,d=KEYS[1],ARGV[1],ARGV[2],tonumber(ARGV[3]) local n=redis.call('HINCRBY',h,'n|'..g..'|'..id,d) "
  + "local pk=tonumber(redis.call('HGET',h,'p|'..g..'|'..id) or '0') if n<=pk then return 0 end redis.call('HSET',h,'p|'..g..'|'..id,n) "
  + "local o=redis.call('HGET',h,'o|'..g) local oid,opk='',0 if o then local a,b=string.match(o,'^([^|]*)|([^|]*)') oid=a opk=tonumber(b) or 0 end "
  + "if oid~=id and n<=opk then return 0 end redis.call('HSET',h,'o|'..g,id..'|'..n..'|'..ARGV[4]) "
  + "if oid~=id then redis.call('RPUSH',KEYS[2],g..'|'..id..'|'..oid..'|'..n) return 1 end return 0";
/** Points for one hand on a Tag week (0 = nothing to count). ride = { m main result, b main bet } where the game has one, else net/wager. */
export function tagPoints(game, net, wager, hu, ride, now = Date.now()) {
  if (!TAG_GAMES[game]) return 0;
  const bet = ride && +ride.b > 0 ? +ride.b : +wager || 0;
  if (!(bet >= EV.tag.min)) return 0;
  const m = ride && ride.m !== undefined ? +ride.m : +net || 0;
  const sides = stampsOf(hu).filter(st => !(game === 'baccarat' && st === 'tie')).length;   // a baccarat Tie pick is the main bet
  const x = (EV.tag.mult.find(([b]) => bet >= b) || [0, 1])[1];
  const d = Math.round(((m > 0.001 ? EV.tag.main : m < -0.001 ? -EV.tag.main : 0) + sides * EV.tag.side) * x);
  return featuredGame(now) === game ? d * EV.tag.gotw : d;
}
const tagGotw = wk => featuredGame(wkStartMs(wk) + 3600e3);
const tagShare = (wk, g) => g === tagGotw(wk) ? 2 : 1;
/** Week wk's walls: { walls: { game: { id, pk, at } }, sc: { game: { id: [now, peak] } } }. */
async function tagBoard(wk) {
  const [raw] = await kv(['HGETALL', 'ev:tg:' + wk]), walls = {}, sc = {};
  for (const [f, v] of Object.entries(str(raw))) {
    const [t, g, id] = f.split('|');
    if (t === 'o') { const [oid, pk, at] = String(v).split('|'); walls[g] = { id: oid, pk: +pk, at: +at }; }
    else if (t === 'n' || t === 'p') { const x = ((sc[g] = sc[g] || {})[id] = sc[g][id] || [0, 0]); x[t === 'n' ? 0 : 1] = +v; }
  }
  return { walls, sc };
}
/** #casino lines for walls that changed hands since the last sweep (one post, the latest change per wall). From sweepRides. */
export async function tagNews(now = Date.now()) {
  const wk = weekKey(now);
  if (eventOf(wk) !== 'tag') return null;
  const [L] = await kv(['LPOP', 'ev:tgs:' + wk, 50]);
  const list = Array.isArray(L) ? L : L ? [L] : [];
  if (!list.length) return null;
  const first = {}, last = {};
  for (const x of list) { const [g, id, from, pk] = String(x).split('|'); if (!first[g]) first[g] = from; last[g] = { id, pk }; }
  const [names] = await kv(['HGETALL', 'bj:name']), N = str(names);
  const lines = Object.entries(last).filter(([g, x]) => x.id !== first[g]).map(([g, x]) => `**${clean(N[x.id])}** tagged **${TAG_GAMES[g] || g}**${first[g] ? ` over ${clean(N[first[g]])}` : ''} (best run ${x.pk})`);
  if (!lines.length) return null;
  await postCasino({ content: `🎨 **Tag the Floor**\n${lines.join('\n')}\n<${SITE}/events>`, allowed_mentions: { parse: [] } }).catch(e => console.error('tag post', e));
  return lines.length;
}

// ---------- Board prices ----------
/** Log moves since snapshot S = { q, p: { id: lp } } for ids (all of S.p if none), as of now. */
async function movesSince(S, ids, now = Date.now()) {
  const q = quarterOf(now);
  const [lpRaw, oldRaw] = await kv(['HGETALL', 'sk:lp:' + q], ...(S.q && S.q !== q ? [['HGETALL', 'sk:lp:' + S.q]] : []));
  const LP = num(lpRaw), OLD = S.q && S.q !== q ? num(oldRaw) : null, out = {};
  for (const id of ids || Object.keys(S.p)) out[id] = (OLD ? (+OLD[id] || 0) : 0) + (+LP[id] || 0) - (+S.p[id] || 0);
  return { mv: out, LP, q };
}
const snapOf = (LP, q, ids) => ({ q, p: Object.fromEntries(ids.map(id => [id, +LP[id] || 0])) });
async function weekSnap(wk) { const [raw] = await kv(['HGETALL', 'ev:o:' + wk]); const s = str(raw), q = s['~q']; delete s['~q']; return { q, p: Object.fromEntries(Object.entries(s).map(([k, v]) => [k, +v])) }; }
/** Each player's move and $5+ ridden hands in the day [start, end) (end may be now). ids = whose hands to count. */
async function dayStats(start, end, ids) {
  const q = quarterOf(start), day = iso(start), nq = quarterOf(end) === q;
  const [oRaw, nRaw, lpRaw] = await kv(['HGETALL', 'sk:o:' + day], ['HGETALL', 'sk:o:' + iso(end)], ['HGETALL', 'sk:lp:' + q]);
  const O = num(oRaw), N = num(nRaw), LP = num(lpRaw), out = {};
  const play = ids.filter(id => O[id] !== undefined);
  const lists = play.length ? await kv(...play.map(id => ['LRANGE', `sk:h:${q}:${id}`, 0, 299])) : [];
  for (const id of ids) out[id] = { c: 0, h: 0 };
  play.forEach((id, i) => {
    const close = nq && N[id] !== undefined ? N[id] : (+LP[id] || 0);
    out[id] = { c: close - O[id], h: (lists[i] || []).filter(s => { const t = +String(s).split('|')[0]; return t >= start && t < end; }).length };
  });
  return out;
}
/** $5+ ridden hands since `from` for ids (from their Board history). */
async function handsSince(ids, from, now = Date.now()) {
  if (!ids.length) return {};
  const qs = [...new Set([quarterOf(from), quarterOf(now)])];
  const got = await kv(...ids.flatMap(id => qs.map(q => ['LRANGE', `sk:h:${q}:${id}`, 0, 199])));
  const out = {};
  ids.forEach((id, i) => { let n = 0; for (let j = 0; j < qs.length; j++) for (const s of got[i * qs.length + j] || []) { const t = +String(s).split('|')[0]; if (t >= from && t < now) n++; } out[id] = n; });
  return out;
}

// ---------- pot ----------
/** Week wk's prize pot: { base (15% of the table win, floor/cap), sp sponsors, ro rollover, total, mine sponsors by you }. */
export async function potOf(wk, meId) {
  const [hsRaw, pRaw] = await kv(['HGETALL', 'hs:wk:' + wk], ['HGETALL', 'ev:pot:' + wk]);
  const H = num(hsRaw), P = num(pRaw), tw = [...HOUSE_GAMES].reduce((t, g) => t + (+H[g] || 0), 0);
  const base = r2(Math.min(EV.cap, Math.max(EV.floor, tw * EV.cut))), sp = r2(+P.sp || 0), ro = r2(+P.ro || 0);
  return { base, sp, ro, total: r2(base + sp + ro), mine: meId ? (+P['s:' + meId] || 0) : 0, n: Object.keys(P).filter(k => k.startsWith('s:')).length };
}
const book = (amt, now = Date.now()) => { const wk = weekKey(now); return [['HINCRBYFLOAT', 'hs:wk:' + wk, 'events', -amt], ...expOnce('hs:wk:' + wk, KEEP_WEEKS), ['HINCRBYFLOAT', 'hs:all', 'events', -amt]]; };
/** Pays rows [{ id, amt, why }] as new chips + feed lines + books. */
function payCmds(rows, N, now = Date.now()) {
  const out = [];
  let tot = 0;
  for (const r of rows) if (r.amt > 0) { tot += r.amt;
    out.push(['HINCRBYFLOAT', 'bj:bal', r.id, r.amt], ['LPUSH', 'cas:feed', JSON.stringify({ id: r.id, name: clean(N[r.id]), game: 'event', why: r.why, net: r.amt, src: 'site', at: now })]); }
  if (tot > 0) out.push(['LTRIM', 'cas:feed', 0, FEED_KEEP - 1], ...book(r2(tot), now));
  return out;
}
const split = (amt, n) => n > 0 ? Math.floor(amt / n * 100) / 100 : 0;

// ---------- state + standings ----------
async function stateOf(wk) { const [raw] = await kv(['GET', 'ev:st:' + wk]); return json(raw) || {}; }
const saveState = (wk, s) => ['SET', 'ev:st:' + wk, JSON.stringify(s), 'EX', EV.keep];

/** Bracket: the round's matches with moves. R = state rounds entry, mv = moves since its start. */
const matchWin = (a, b, mv, seeds) => (mv[a] || 0) > (mv[b] || 0) + 1e-9 ? a : (mv[b] || 0) > (mv[a] || 0) + 1e-9 ? b : (seeds.indexOf(a) <= seeds.indexOf(b) ? a : b);
const pairUp = ids => { const o = []; for (let i = 0; i + 1 < ids.length; i += 2) o.push([ids[i], ids[i + 1]]); return o; };
const bracketEnds = (size, from) => size === 8 ? [from + 2 * DAY, from + 4 * DAY, from + WEEK] : [from + 3 * DAY, from + WEEK];

/** Survivor: who's still in. */
const survAlive = s => (s.in || []).filter(id => !(s.out || {})[id]);

/** The event's full ranking (best first) of player ids, for prizes + the side pot. live = numbers for the page. */
async function ranking(wk, k, now = Date.now()) {
  const s = await stateOf(wk), from = wkStartMs(wk);
  if (k === 'surv') {
    const alive = survAlive(s), out = Object.entries(s.out || {}).sort((a, b) => b[1].d < a[1].d ? -1 : 1).map(x => x[0]);
    return { ids: [...alive, ...out], alive, s };
  }
  if (k === 'king') {
    const cnt = {}; for (const c of Object.values(s.crowns || {})) cnt[c.id] = (cnt[c.id] || 0) + 1;
    const W = await movesSince(await weekSnap(wk), null, now);
    const ids = Object.keys(cnt).sort((a, b) => cnt[b] - cnt[a] || (W.mv[b] || 0) - (W.mv[a] || 0));
    return { ids, cnt, s };
  }
  if (k === 'bracket') {
    if (!s.seeds) return { ids: [], s };
    const R = s.rounds || [], last = R[R.length - 1];
    const order = [];
    if (last && last.win) { const f = last.pairs[0]; order.push(last.win[0], f[0] === last.win[0] ? f[1] : f[0]); }
    for (let i = R.length - 2; i >= 0; i--) for (const [a, b] of R[i].pairs) { const w = R[i].win && R[i].win.includes(a) ? a : b, l = w === a ? b : a; if (!order.includes(l)) order.push(l); }
    for (const id of s.seeds) if (!order.includes(id)) order.push(id);
    return { ids: order, s, done: !!(last && last.win && last.pairs.length === 1) };
  }
  if (k === 'quest') {
    const [raw] = await kv(['HGETALL', 'ev:q:' + wk]), P = {};
    for (const [f, v] of Object.entries(str(raw))) { const [id, st] = f.split(':'), [pt, ms] = v.split('|');
      (P[id] = P[id] || { id, st: [], p: 0, last: 0 }); P[id].st.push(st); P[id].p += +pt || 1; P[id].last = Math.max(P[id].last, +ms || 0); }
    const rows = Object.values(P).sort((a, b) => b.p - a.p || a.last - b.last);
    return { ids: rows.map(r => r.id), rows };
  }
  if (k === 'tag') {
    const B = await tagBoard(wk), sh = {}, pk = {};
    for (const [g, w] of Object.entries(B.walls)) { sh[w.id] = (sh[w.id] || 0) + tagShare(wk, g); pk[w.id] = (pk[w.id] || 0) + w.pk; }
    return { ids: Object.keys(sh).sort((a, b) => sh[b] - sh[a] || pk[b] - pk[a]), sh, B };
  }
  if (k === 'big') {
    const [z] = await kv(['ZREVRANGE', 'ev:big:' + wk, 0, 49, 'WITHSCORES']);
    const ids = []; for (let i = 0; i < (z || []).length; i += 2) ids.push(z[i]);
    const [det] = ids.length ? await kv(['HMGET', 'ev:bg:' + wk, ...ids]) : [[]];
    const rows = ids.map((id, i) => { const [x, g, b, at] = String((det || [])[i] || '').split('|'); return { id, x: +x || 0, g: g || '', b: +b || 0, at: +at || 0 }; });
    return { ids, rows };
  }
  if (k === 'bvr') {
    const W = await movesSince(await weekSnap(wk), null, now), [inRaw] = await kv(['HGETALL', 'bvr:in:' + wk]), IN = num(inRaw);
    return { ids: Object.keys(IN).sort((a, b) => (W.mv[b] || 0) - (W.mv[a] || 0)) };
  }
  return { ids: [] };
}

// ---------- daily checks ----------
let dSeen = '';
/** From sweepRides: the daily check for the day that just ended, in the first hour after the reset. force = rollEvents (any time). */
export async function eventDaily(now = Date.now(), force = false) {
  const end = lastReset(now), start = end - DAY, day = iso(start);
  if ((!force && now - end > 3600e3) || dSeen === day) return null;
  const wk = weekKey(start), k = eventOf(wk);
  dSeen = day;
  if (!['surv', 'king', 'bracket'].includes(k)) return null;
  const [got] = await kv(['SET', 'ev:d:' + day, '1', 'NX', 'EX', 14 * 86400]);
  if (!got) return null;
  return tick(wk, k, start, end).catch(e => { console.error('event daily', e); return null; });
}
async function tick(wk, k, start, end) {
  const s = await stateOf(wk), from = wkStartMs(wk), day = iso(start), cmds = [];
  if (k === 'surv') {
    if (end === from + 2 * DAY) {   // Wednesday's reset: entries close
      const [tRaw] = await kv(['HGETALL', 'sk:t']), T = num(tRaw);
      const cand = Object.keys(T).filter(id => T[id] >= from), h = await handsSince(cand, from, end);
      s.in = cand.filter(id => h[id] >= EV.surv.enter); s.out = {}; s.cuts = [];
    } else if (end > from + 2 * DAY && s.in) {
      const alive = survAlive(s), st = await dayStats(start, end, alive), cut = [];
      for (const id of alive) if (st[id].h < EV.surv.hands) { s.out[id] = { d: day, w: 'hands' }; cut.push(id); }
      const left = alive.filter(id => !s.out[id]).sort((a, b) => st[a].c - st[b].c);
      const n = left.length > 6 ? 2 : left.length > 2 ? 1 : 0;
      for (const id of left.slice(0, n)) { s.out[id] = { d: day, w: 'cut', c: st[id].c }; cut.push(id); }
      s.cuts.push({ d: day, ids: cut });
    }
  }
  if (k === 'king') {
    const t = await dayTop(start, end);
    s.crowns = s.crowns || {};
    if (t.p) { s.crowns[day] = { id: t.p.id, c: t.p.c }; cmds.push(['HINCRBY', 'lk', t.p.id, EV.king.luck]); }
  }
  if (k === 'bracket' && s.seeds) {
    const R = s.rounds, cur = R[R.length - 1], ends = bracketEnds(s.size, from), ri = R.length - 1;
    if (!cur.win && end === ends[ri] && ri < ends.length - 1) {
      const ids = cur.pairs.flat(), { mv, LP, q } = await movesSince(cur.start, ids, end);
      cur.win = cur.pairs.map(([a, b]) => matchWin(a, b, mv, s.seeds)); cur.mv = mv;
      R.push({ pairs: pairUp(cur.win), start: snapOf(LP, q, cur.win) });
    }
  }
  cmds.push(saveState(wk, s));
  await kv(...cmds);
  return s;
}

// ---------- Monday ----------
let rolled = '';
/** Settles last week's event and opens this week's, once. Returns what it did. */
export async function rollEvents(now = Date.now()) {
  const wk = weekKey(now);
  if (wk < EV.start || rolled === wk) return { skip: 1 };
  const [has] = await kv(['EXISTS', 'ev:o:' + wk]);
  if (+has) { rolled = wk; return { skip: 1 }; }
  const [lock] = await kv(['SET', 'ev:roll:' + wk, '1', 'NX', 'EX', 300]);
  if (!lock) return { busy: 1 };
  const prev = addW(wk, -1), k = eventOf(wk), q = quarterOf(now);
  await eventDaily(now, true).catch(e => console.error('event daily', e));   // Sunday's check belongs to last week
  await bvrRoll(now).catch(e => console.error('bvr roll', e));   // Blue vs Red first: settles its week (its winners get the event pot) + drafts on its own weeks
  let res = null;
  try { res = prev >= EV.start ? await settle(prev, now) : null; } catch (e) { console.error('event settle', e); }
  const [lpRaw, tRaw, volRaw, names] = await kv(['HGETALL', 'sk:lp:' + q], ['HGETALL', 'sk:t'], ['HGETALL', 'rb:vol:' + prev], ['HGETALL', 'bj:name']);
  const LP = num(lpRaw), T = num(tRaw), V = num(volRaw), N = str(names), ids = Object.keys(LP);
  const cmds = [['HSET', 'ev:o:' + wk, '~q', q, ...ids.flatMap(id => [id, String(LP[id])])], ['EXPIRE', 'ev:o:' + wk, EV.keep]];
  if (res && res.ro > 0) cmds.push(['HSET', 'ev:pot:' + wk, 'ro', String(Math.min(EV.roMax, res.ro))], ['EXPIRE', 'ev:pot:' + wk, EV.keep]);
  let extra = '';
  if (k === 'bracket') {   // last week's top bettors on the Board, seeded 1v8, 4v5, 2v7, 3v6
    const top = Object.keys(T).filter(id => now - T[id] < 30 * DAY && (V[id] || 0) > 0).sort((a, b) => V[b] - V[a]);
    const size = top.length >= 8 ? 8 : top.length >= 4 ? 4 : 0, seeds = top.slice(0, size);
    const order = size === 8 ? [0, 7, 3, 4, 1, 6, 2, 5] : [0, 3, 1, 2];
    const first = size ? order.map(i => seeds[i]) : [];
    cmds.push(saveState(wk, size ? { seeds, size, rounds: [{ pairs: pairUp(first), start: snapOf(LP, q, seeds) }] } : { seeds: null }));
    extra = size ? pairUp(first).map(([a, b]) => `${clean(N[a])} vs ${clean(N[b])}`).join(' · ') : 'Not enough players: the pot rolls over.';
  }
  if (k === 'bvr') {
    const [tm] = await kv(['HGETALL', 'bvr:t:' + wk]), Tm = str(tm);
    const who = t => Object.keys(Tm).filter(id => Tm[id] === t).map(id => clean(N[id])).join(', ') || 'nobody yet';
    extra = `🔵 ${who('B')}\n🔴 ${who('R')}`;
  }
  await kv(...cmds);
  rolled = wk;
  const E = EVENTS[k], lines = [`🎪 **This week: ${E.name}**`, E.rules];
  if (extra) lines.push(extra);
  lines.push(`<${SITE}/events>`);
  if (res && res.text) lines.unshift(res.text);
  else if (prev < EV.start && eventOf(prev) === 'bvr') {   // the last Blue vs Red week before events: its own result line
    const [bRaw] = await kv(['GET', 'bvr:res:' + prev]), b = json(bRaw);
    if (b) lines.unshift(`🏁 **Last week, Blue vs Red:** ${b.w ? `${b.w === 'B' ? '🔵 Blue' : '🔴 Red'} won${b.n ? `, ${b.n} player${b.n === 1 ? '' : 's'} paid` : ''}${b.mvpName ? `, MVP **${clean(b.mvpName)}**` : ''}.` : 'no winner.'}`);
  }
  await postCasino({ content: lines.join('\n'), allowed_mentions: { parse: [] } }).catch(e => console.error('event post', e));
  return { wk, k, last: res };
}

/** Pays week wk's event + side pot. Returns { text, ro } (ro = pot left for next week). Once (ev:res). */
async function settle(wk, now) {
  const [done] = await kv(['EXISTS', 'ev:res:' + wk]);
  if (+done) return null;
  const k = eventOf(wk), E = EVENTS[k], pot = await potOf(wk), [names] = await kv(['HGETALL', 'bj:name']), N = str(names);
  const R = await ranking(wk, k, now), rows = [];
  let paid = 0, text = '';
  const give = (id, amt, why) => { amt = r2(amt); if (amt > 0) { rows.push({ id, amt, why }); paid += amt; } };
  const nm = id => `**${clean(N[id])}**`;
  if (k === 'surv') {
    const a = R.alive, each = split(pot.total, a.length);
    a.forEach(id => give(id, each, 'Survivor'));
    text = a.length ? `${a.map(nm).join(', ')} survived and split ${money(each * a.length)}.` : 'Nobody survived.';
  }
  if (k === 'king') {
    const best = R.ids.length ? R.cnt[R.ids[0]] : 0, top = R.ids.filter(id => R.cnt[id] === best), each = split(pot.total, top.length);
    top.forEach(id => give(id, each, 'King of the Hill'));
    text = top.length ? `${top.map(nm).join(', ')} held the hill ${best} day${best === 1 ? '' : 's'}: ${money(each)}${top.length > 1 ? ' each' : ''}.` : 'Nobody took the crown.';
  }
  if (k === 'bracket' && R.s && R.s.seeds) {
    const s = R.s, Rd = s.rounds, cur = Rd[Rd.length - 1];
    if (!cur.win) { const { mv } = await movesSince(cur.start, cur.pairs.flat(), now); cur.win = cur.pairs.map(([a, b]) => matchWin(a, b, mv, s.seeds)); cur.mv = mv; await kv(saveState(wk, s)); }
    const R2 = await ranking(wk, k, now), [w, ru, s1, s2] = R2.ids;
    give(w, pot.total * 0.6, 'Bracket champ'); give(ru, pot.total * 0.25, 'Bracket final');
    if (s1) give(s1, pot.total * 0.075, 'Bracket semis'); if (s2) give(s2, pot.total * 0.075, 'Bracket semis');
    R.ids = R2.ids;
    text = `${nm(w)} won the Bracket over ${nm(ru)}: ${money(r2(pot.total * 0.6))}.`;
  }
  if (k === 'quest') {
    const el = R.rows.filter(r => r.st.length >= EV.quest.need), pts = el.reduce((t, r) => t + r.p, 0), part = pot.total * EV.quest.split;
    el.forEach(r => give(r.id, Math.floor(part * r.p / pts * 100) / 100, 'Side Quest'));
    const full = R.rows.filter(r => r.st.length >= STAMPS.length).sort((a, b) => a.last - b.last)[0];
    if (full) give(full.id, pot.total * (1 - EV.quest.split), 'Side Quest full card');
    text = el.length ? `${el.length} player${el.length === 1 ? '' : 's'} with ${EV.quest.need}+ stamps split ${money(r2(part))}.${full ? ` First full card: ${nm(full.id)}.` : ''}` : `Nobody got ${EV.quest.need} stamps.`;
  }
  if (k === 'tag') {
    const tot = Object.values(R.sh).reduce((t, x) => t + x, 0);
    R.ids.forEach(id => give(id, Math.floor(pot.total * R.sh[id] / tot * 100) / 100, 'Tag the Floor'));
    const held = id => Object.keys(R.B.walls).filter(g => R.B.walls[g].id === id).map(g => TAG_GAMES[g] || g).join(', ');
    text = R.ids.length ? R.ids.slice(0, 5).map(id => `${nm(id)} (${held(id)})`).join(', ') + '.' : 'Nobody tagged a wall.';
  }
  if (k === 'big') {
    const top = R.rows.slice(0, 3), cut = [0.5, 0.3, 0.2];
    top.forEach((r, i) => give(r.id, pot.total * cut[i], `Big Hit #${i + 1}`));
    text = top.length ? `${top.map((r, i) => `${i + 1}. ${nm(r.id)} ${r.x}x`).join(', ')}.` : 'No 3x+ wins.';
  }
  if (k === 'bvr') {   // the event pot goes to the winning team's counting players, on top of Blue vs Red's own prizes
    const [bRaw] = await kv(['GET', 'bvr:res:' + wk]), b = json(bRaw) || {}, ids = b.ids || [], each = split(pot.total, ids.length);
    ids.forEach(id => give(id, each, 'Blue vs Red pot'));
    text = b.w ? `${b.w === 'B' ? '🔵 Blue' : '🔴 Red'} won. ${ids.length} player${ids.length === 1 ? '' : 's'} split ${money(r2(each * ids.length))} more.` : 'Blue vs Red: no winner.';
  }
  // side pot
  const [inRaw] = await kv(['HGETALL', 'ev:in:' + wk]), ent = Object.keys(str(inRaw)), side = [];
  if (ent.length && ent.length < EV.side.min) ent.forEach(id => side.push({ id, amt: EV.side.amt, why: 'Side pot back' }));
  else if (ent.length) {
    const pool = ent.length * EV.side.amt * (1 - EV.side.rake), order = [...R.ids.filter(id => ent.includes(id)), ...ent.filter(id => !R.ids.includes(id))];
    order.slice(0, 3).forEach((id, i) => side.push({ id, amt: r2(pool * EV.side.split[i]), why: `Side pot #${i + 1}` }));
    text += ` Side pot: ${order.slice(0, 3).map(nm).join(', ')}.`;
  }
  const ro = r2(Math.max(0, pot.total - paid));
  const res = { wk, k, pot: pot.total, paid: r2(paid), ro, top: rows.slice(0, 5).map(r => ({ id: r.id, n: clean(N[r.id]), amt: r.amt })), side: ent.length, at: now };
  await kv(...payCmds([...rows, ...side], N, now), ['SET', 'ev:res:' + wk, JSON.stringify(res), 'EX', EV.keep], ['LPUSH', 'ev:hist', JSON.stringify(res)], ['LTRIM', 'ev:hist', 0, 11]);
  return { ...res, text: `🏁 **Last week, ${E.name}:** ${text}${ro >= 1 ? ` ${money(Math.min(EV.roMax, ro))} rolls over.` : ''}` };
}

// ---------- page + Discord ----------
let vCache = { at: 0, wk: '', v: null };
/** Everything the page needs. me = signed-in player or null. */
export async function eventsView(me, now = Date.now()) {
  await rollEvents(now).catch(e => console.error('event roll', e));
  const wk = weekKey(now), k = eventOf(wk), from = weekStart(now);
  if (!k) return { soon: wkStartMs(EV.start), events: EVENTS, pool: poolFor(EV.start) };
  if (!vCache.v || vCache.wk !== wk || now - vCache.at > 30e3) vCache = { at: now, wk, v: await shared(wk, k, now) };
  const v = vCache.v, mine = me ? me.id : null;
  const [pot, inRaw] = await Promise.all([potOf(wk, mine), kv(['HGETALL', 'ev:in:' + wk]).then(r => str(r[0]))]);
  const ent = Object.keys(inRaw);
  if (v.st && v.st._sc) {   // Tag the Floor: only your own running scores go out
    const { _sc, ...st } = v.st, my = {};
    if (mine) for (const g of Object.keys(_sc)) if (_sc[g][mine]) my[g] = _sc[g][mine];
    return { ...v, st: { ...st, my }, pot, side: { n: ent.length, pool: r2(ent.length * EV.side.amt * (1 - EV.side.rake)), in: !!(mine && inRaw[mine]), open: now < from + 2 * DAY, closes: from + 2 * DAY, ...EV.side },
      spon: { ...EV.spon, mine: pot.mine }, me: mine ? { id: mine } : null, now, tag: EV.tag };
  }
  return { ...v, pot, side: { n: ent.length, pool: r2(ent.length * EV.side.amt * (1 - EV.side.rake)), in: !!(mine && inRaw[mine]), open: now < from + 2 * DAY, closes: from + 2 * DAY, ...EV.side },
    spon: { ...EV.spon, mine: pot.mine }, me: mine ? { id: mine } : null, now };
}
async function shared(wk, k, now) {
  const from = weekStart(now), [names] = await kv(['HGETALL', 'bj:name']), N = str(names), n = id => clean(N[id]);
  const R = await ranking(wk, k, now);
  let st = {};
  if (k === 'surv') {
    const s = R.s || {};
    if (!s.in) {   // entries open: everyone who played this week, with hands so far
      const [tRaw] = await kv(['HGETALL', 'sk:t']), T = num(tRaw), cand = Object.keys(T).filter(id => T[id] >= from), h = await handsSince(cand, from, now);
      st = { phase: 'entry', rows: cand.map(id => ({ id, n: n(id), h: h[id], ok: h[id] >= EV.surv.enter })).sort((a, b) => b.h - a.h) };
    } else {
      const alive = survAlive(s), today = await dayStats(lastReset(now), now + 1, alive);
      st = { phase: 'cut', rows: alive.map(id => ({ id, n: n(id), c: today[id].c, h: today[id].h })).sort((a, b) => b.c - a.c),
        out: Object.entries(s.out || {}).map(([id, o]) => ({ id, n: n(id), d: o.d, w: o.w })).sort((a, b) => a.d < b.d ? 1 : -1), cutN: alive.length > 6 ? 2 : alive.length > 2 ? 1 : 0 };
    }
  }
  if (k === 'king') {
    const t = await dayTop(lastReset(now), now + 1).catch(() => ({}));
    st = { rows: R.ids.map(id => ({ id, n: n(id), d: R.cnt[id] })), days: Object.entries((R.s || {}).crowns || {}).map(([d, c]) => ({ d, id: c.id, n: n(c.id), c: c.c })).sort((a, b) => a.d < b.d ? 1 : -1),
      today: t && t.p ? { id: t.p.id, n: n(t.p.id), c: t.p.c } : null };
  }
  if (k === 'bracket') {
    const s = R.s || {};
    if (s.seeds) {
      const Rd = s.rounds, cur = Rd[Rd.length - 1], live = cur.win ? cur.mv || {} : (await movesSince(cur.start, cur.pairs.flat(), now)).mv;
      st = { size: s.size, ends: bracketEnds(s.size, from), seeds: s.seeds.map(id => ({ id, n: n(id) })),
        rounds: Rd.map((r, i) => ({ pairs: r.pairs.map(([a, b]) => { const m = i === Rd.length - 1 && !r.win ? live : r.mv || {}; return { a: { id: a, n: n(a), mv: m[a] || 0 }, b: { id: b, n: n(b), mv: m[b] || 0 } }; }), win: r.win || null })) };
    } else st = { size: 0 };
  }
  if (k === 'quest') {
    const day = iso(lastReset(now));
    st = { hot: hotOf(day), stamps: STAMPS, rows: (R.rows || []).slice(0, 20).map(r => ({ id: r.id, n: n(r.id), s: r.st, p: r.p, full: r.st.length >= STAMPS.length })), need: EV.quest.need };
  }
  if (k === 'tag') {
    const B = R.B, gw = tagGotw(wk), P = id => ({ id, n: n(id) });
    st = { gotw: gw, sh: R.ids.map(id => ({ ...P(id), s: R.sh[id] })), _sc: B.sc,
      walls: Object.keys(TAG_GAMES).map(g => { const w = B.walls[g], run = Object.entries(B.sc[g] || {}).filter(([id, x]) => x[1] > 0 && (!w || id !== w.id)).sort((a, b) => b[1][1] - a[1][1])[0];
        return { g, n: TAG_GAMES[g], x2: g === gw, own: w ? { ...P(w.id), pk: w.pk } : null, next: run ? { ...P(run[0]), pk: run[1][1] } : null }; }) };
  }
  if (k === 'big') st = { rows: (R.rows || []).slice(0, 10).map(r => ({ ...r, n: n(r.id) })), min: EV.big.min, x: EV.big.x };
  if (k === 'bvr') {
    const [tRaw, lpRaw] = await kv(['HGETALL', 'sk:t'], ['HGETALL', 'sk:lp:' + quarterOf(now)]);
    const V = await teamView(num(tRaw), num(lpRaw), N, now).catch(() => null);
    const ser = V && !V.soon ? await teamSeries(now).catch(() => null) : null;
    st = V && !V.soon ? { ser, B: V.B, R: V.R, nB: V.nB, nR: V.nR, pot: V.pot, m: V.m.map(x => ({ id: x.id, n: x.n, k: x.k, c: x.c, mv: x.mv, h: x.h })) } : {};
  }
  const [histRaw] = await kv(['LRANGE', 'ev:hist', 0, 5]);
  const hist = (histRaw || []).map(json).filter(Boolean).map(h => ({ wk: h.wk, k: h.k, pot: h.pot, top: (h.top || []).slice(0, 3) }));
  return { wk, k, ev: EVENTS[k], events: EVENTS, start: from, end: from + WEEK, next: lastReset(now) + DAY, st, hist, pool: poolFor(addW(wk)) };
}

/** Site buttons: { a: 'ev-sp' } sponsor, { a: 'ev-in' } join the side pot. */
export async function eventAction(me, b, now = Date.now()) {
  const wk = weekKey(now), k = eventOf(wk);
  if (!k) return { err: 'Events start soon.' };
  if (b.a === 'ev-sp') {
    const [n] = await kv(['HINCRBY', 'ev:pot:' + wk, 's:' + me.id, 1]);
    if (+n > EV.spon.max) { await kv(['HINCRBY', 'ev:pot:' + wk, 's:' + me.id, -1]); return { err: `Max ${EV.spon.max} a week.` }; }
    const took = await takeChips(me.id, EV.spon.amt);
    if (took.short) { await kv(['HINCRBY', 'ev:pot:' + wk, 's:' + me.id, -1]); return { err: `You need ${money(EV.spon.amt)}.` }; }
    await kv(['HINCRBYFLOAT', 'ev:pot:' + wk, 'sp', EV.spon.pot], ['EXPIRE', 'ev:pot:' + wk, EV.keep], ['HINCRBY', 'lk', me.id, EV.spon.luck], ...book(-EV.spon.amt, now),
      ['LPUSH', 'cas:feed', JSON.stringify({ id: me.id, name: clean(me.name), game: 'event', why: 'sponsored the pot', net: -EV.spon.amt, src: 'site', at: now })]);
    vCache.at = 0;
    return { ok: 1, bal: took.bal };
  }
  if (b.a === 'ev-in') {
    if (now >= weekStart(now) + 2 * DAY) return { err: 'The side pot closed Wednesday.' };
    const took = await takeChips(me.id, EV.side.amt);
    if (took.short) return { err: `You need ${money(EV.side.amt)}.` };
    const [got] = await kv(['HSETNX', 'ev:in:' + wk, me.id, String(now)], ['EXPIRE', 'ev:in:' + wk, EV.keep]);
    if (!+got) { await kv(['HINCRBYFLOAT', 'bj:bal', me.id, EV.side.amt]); return { err: "You're already in." }; }
    await kv(...book(-EV.side.amt, now));
    return { ok: 1, bal: took.bal };
  }
  return { err: 'Unknown action.' };
}

/** For the casino lobby: no Redis. */
export function lobbyEvent(now = Date.now()) {
  const wk = weekKey(now), k = eventOf(wk);
  return k ? { k, name: EVENTS[k].name, c: EVENTS[k].c, kind: EVENTS[k].kind, end: weekStart(now) + WEEK } : null;
}

// ---------- Discord /event (Dec 24 2026, Renato: "change /bluered to /event so it works for all events") ----------
export const EVENT_COMMAND = { name: 'event', description: "This week's casino event: standings, prize pot and how to win", type: 1 };
const bold = s => `**${String(s).replace(/[*_~`|\\]/g, '')}**`;
/** Interaction data for /event (Blue vs Red weeks use the Blue vs Red card). */
export async function eventCommand(meId, bvrCard) {
  const now = Date.now(), wk = weekKey(now), k = eventOf(wk);
  if (!k) return { allowed_mentions: { parse: [] }, embeds: [{ color: 0x8f78f0, title: '🎪 Weekly events', description: `The first event starts <t:${Math.floor(wkStartMs(EV.start) / 1000)}:R>.` }] };
  if (k === 'bvr' && bvrCard) return bvrCard(meId);
  const v = await eventsView(meId ? { id: meId } : null, now), E = v.ev, st = v.st, lines = [];
  if (k === 'surv') {
    if (st.phase === 'entry') lines.push(...st.rows.slice(0, 10).map(r => `${r.ok ? '✅' : '▫️'} ${bold(r.n)} ${r.h}/${EV.surv.enter}`));
    else lines.push(...st.rows.slice(0, 10).map((r, i) => `${i >= st.rows.length - st.cutN ? '⚠️' : '✅'} ${bold(r.n)} ${pct(r.c)} · ${r.h} hands today`), st.out.length ? `Out: ${st.out.map(o => o.n).join(', ')}` : '');
  }
  if (k === 'king') lines.push(st.today ? `👑 Today: ${bold(st.today.n)} ${pct(Math.log(1 + st.today.c))}` : '👑 Today: nobody yet', ...st.rows.slice(0, 6).map(r => `${bold(r.n)} · ${r.d} crown${r.d === 1 ? '' : 's'}`));
  if (k === 'bracket') {
    if (!st.size) lines.push('Not enough players this week.');
    else { const cur = st.rounds[st.rounds.length - 1]; lines.push(...cur.pairs.map(p => `${bold(p.a.n)} ${pct(p.a.mv)} vs ${bold(p.b.n)} ${pct(p.b.mv)}`)); }
  }
  if (k === 'quest') { const hot = STAMPS.find(s => s[0] === st.hot); lines.push(`🔥 Hot side today: ${bold(hot[1])}`, ...st.rows.slice(0, 8).map(r => `${bold(r.n)} · ${r.s.length}/${STAMPS.length} stamps · ${r.p} pts`)); }
  if (k === 'tag') lines.push(...st.walls.map(w => `${w.x2 ? '⭐ ' : ''}**${w.n}**: ${w.own ? `${bold(w.own.n)} ${w.own.pk}${w.next ? ` · ${w.next.n} ${w.next.pk}` : ''}` : 'untagged'}`));
  if (k === 'big') lines.push(...(st.rows.length ? st.rows.slice(0, 5).map((r, i) => `${i + 1}. ${bold(r.n)} ${r.x}x on ${r.g}`) : ['No 3x wins yet.']));
  return { allowed_mentions: { parse: [] },
    embeds: [{ color: parseInt(E.c.slice(1), 16), url: `${SITE}/events`, title: `🎪 ${E.name}`,
      description: `${E.rules}\nEnds <t:${Math.floor(v.end / 1000)}:R>.\n\n${lines.filter(Boolean).join('\n') || 'Nobody yet.'}`,
      fields: [{ name: '💰 Pot', value: money(v.pot.total), inline: true }, { name: '🎟 Side pot', value: `${v.side.n} in · ${money(v.side.pool)}`, inline: true }] }],
    components: [{ type: 1, components: [{ type: 2, style: 5, label: 'Open events', url: `${SITE}/events` }] }] };
}

// ---------- Event player luck (Dec 28 2026, Renato: "add event luck") ----------
// Anyone with EV_LUCK.hands $5+ hands in an event week gets the 'ev' buff (_buffs.js, +1 luck on /daily) until the Monday reset. Hands are
// read from the Board price history (sk:h, newest first: the same $5+ hands Blue vs Red and King of the Hill count), never per hand.
// The sweep (~25 min) looks only at players whose last hand (sk:t) moved since this instance last looked; the claim checks too, so a
// claim right after the 10th hand still gets it. Marker bf:ev:<id> (read by buffReads' MGET, expires at the Monday reset).
export const EV_LUCK = { hands: 10 };
const evSeen = new Map();   // '<week>:<id>' -> 'in' or the sk:t value last counted
const evMark = (id, wk, now) => { const until = weekStart(now) + WEEK, k = eventOf(wk);
  return ['SET', 'bf:ev:' + id, JSON.stringify({ until, wk, name: (EVENTS[k] || {}).name || 'event' }), 'PXAT', until]; };
/** $5+ hands since `from` for each id (counts up to EV_LUCK.hands). */
async function evHands(ids, from, now) {
  const qs = [...new Set([quarterOf(from), quarterOf(now)])];
  const got = await kv(...ids.flatMap(id => qs.map(q => ['LRANGE', `sk:h:${q}:${id}`, 0, EV_LUCK.hands - 1])));
  const out = {};
  ids.forEach((id, i) => { let n = 0; for (let j = 0; j < qs.length; j++) for (const s of got[i * qs.length + j] || []) if (+String(s).split('|')[0] >= from) n++; out[id] = n; });
  return out;
}
/** Is there an event this week? (weeks before EV.start have none) */
const evWeek = now => { const wk = weekKey(now); return wk >= EV.start && EVENTS[eventOf(wk)] ? wk : null; };
/** From sweepRides (~every 25 min): hands out the buff to players who reached EV_LUCK.hands. Returns how many got it. */
export async function eventLuck(now = Date.now()) {
  const wk = evWeek(now); if (!wk) return 0;
  const from = weekStart(now), [tRaw] = await kv(['HGETALL', 'sk:t']), T = num(tRaw);
  const look = Object.keys(T).filter(id => T[id] >= from && !['in', T[id]].includes(evSeen.get(wk + ':' + id)));
  if (!look.length) return 0;
  const [have] = await kv(['MGET', ...look.map(id => 'bf:ev:' + id)]);
  const todo = look.filter((id, i) => { if (have && have[i]) { evSeen.set(wk + ':' + id, 'in'); return false; } return true; });
  if (!todo.length) return 0;
  const n = await evHands(todo, from, now), fresh = todo.filter(id => n[id] >= EV_LUCK.hands);
  todo.forEach(id => evSeen.set(wk + ':' + id, n[id] >= EV_LUCK.hands ? 'in' : T[id]));
  if (fresh.length) await kv(...fresh.map(id => evMark(id, wk, now)));
  return fresh.length;
}
/** At the claim, for someone without the buff yet: the marker's JSON if they've reached EV_LUCK.hands (saved too), else null. 1 Redis trip (2 when it lands). */
export async function claimEventLuck(id, now = Date.now()) {
  const wk = evWeek(now); if (!wk || !id) return null;
  const n = await evHands([id], weekStart(now), now);
  if (n[id] < EV_LUCK.hands) return null;
  const cmd = evMark(id, wk, now);
  await kv(cmd); evSeen.set(wk + ':' + id, 'in');
  return cmd[2];
}
