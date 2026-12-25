// Blue vs Red (Dec 2026, Renato's ask, mockup https://claude.ai/artifact/Pjm7hJXY2QprMbU6m74g79): every casino week (Monday 16:00 UTC) the
// players on the Board are split into Team Blue and Team Red, and the team pair $BLUE/$RED trades on the Board's PAIRS tab.
//   - Draft (Renato: "do the shuffle on next week's reset", first one = the week of BVR.start): everyone with a $5+ ridden-game hand in the last
//     30 days, sorted by last week's bets (rb:vol, shuffled first so ties and new players land anywhere), dealt like a snake: B R R B B R R B...
//     so both teams get the same number of grinders. Someone who shows up on the Board mid-week joins the smaller team.
//   - Team price: both start at 100.00 every Monday. A team's move = the AVERAGE Board move this week (sk:lp now - sk:lp at the week start)
//     of its players who played BVR.min (10) $5+ hands this week ("counting"), so one big bettor can't carry a team alone.
//     $BLUE/$RED = Blue / Red x 100.
//   - Team rides: back your OWN team only (mockup pick), one a week, $5-$500 or the weekly free $25 coupon. A price bet like pairs:
//     value = amount x (1 + 5 x move of your side), wins pay 95%, worth $0 = rugged (checked at the ~25 minute sweep). Close any time
//     (a free one is locked), or it settles at the Monday close.
//   - Monday close (rollWeek: the Monday cron, or the first sweep after the reset): the team with the better price wins. Its counting players get
//     BVR.prize ($10) + the 'bvr' buff (+2 luck on /daily all week); the best mover on it is MVP and gets the 'mvp' buff too (+3 more luck)
//     (Renato, Dec 15 2026). Both teams need a counting player, else nobody wins.
//   - Team pot (Dec 16 2026, Renato's pick B: "volume, people who play should feel they contribute, but grinding isn't the way"): each team's
//     pot = BVR.pot 1% of its counting players' bets this week (rb:vol), each player's bets counted up to BVR.potCap $2,500, pot max BVR.potMax.
//     Only the WINNING team's pot pays, split by counted bets. Grinding past $2,500 adds nothing, the pot never decides who wins (the price
//     race does), and 1% back on a coin-flip week is less than the house edge on the bets, so it's a bonus, not a reason to grind. One #casino post with the result + the new teams.
// Redis: bvr:t:<week> hash id -> 'B' | 'R'. bvr:o:<week> hash id -> log price at the week start, field '~q' = that quarter (a week that crosses
//   a quarter adds the old quarter's last price, see moveOf). bvr:in:<week> hash id -> 1 once they've played BVR.min hands that week.
//   bvr:on hash rider id -> { k team, a, e pair log price in, wk, st, nm, f, fw|cp }. bvr:res:<week> + bvr:last = the result.
//   bf:bvr = the buff (see _buffs.js). No extra command per hand: the Board works team prices out of the sk:lp it already reads.
import { kv, money, takeChips, quarterOf, weekKey, weekStart, expOnce, KEEP_WEEKS, FEED_KEEP } from './_blackjack.js';
import { say, bookCmds, freeKey, RIDE } from './_ride.js';
import { takeCoupon, giveBack, nextFree } from './_coupons.js';
import { postCasino } from './_rewards.js';
import { fundCmds } from './_fund.js';
import { eventOf } from './_events.js';

export const BVR = { start: '2026-12-21', min: 10, prize: 10, pot: 0.01, potCap: 2500, potMax: 300, lev: 5, fee: 0.05, lo: 5, hi: 500, amts: [10, 25, 50, 100], list: 30 * 86400e3, keep: 60 * 86400 };
const WEEK = 7 * 864e5;
const NAME = { B: 'Blue', R: 'Red' }, DOT = { B: '🔵', R: '🔴' };
const SITE = 'https://www.thepoker.study';
const r2 = n => Math.round(n * 100) / 100;
const clean = s => String(s || 'Someone').replace(/[*_~`|<>@]/g, '').trim() || 'Someone';
const num = a => { const o = {}; for (let k = 0; k < (a || []).length; k += 2) o[a[k]] = +a[k + 1]; return o; };
const str = a => { const o = {}; for (let k = 0; k < (a || []).length; k += 2) o[a[k]] = String(a[k + 1]); return o; };
const list = raw => { const o = []; for (let i = 0; i < (raw || []).length; i += 2) { try { o.push([String(raw[i]), JSON.parse(raw[i + 1])]); } catch (e) {} } return o; };
const pct = lp => { const c = (Math.exp(+lp || 0) - 1) * 100; return (c >= 0 ? '+' : '') + c.toFixed(2) + '%'; };
// Since weekly events (Dec 2026, _events.js) Blue vs Red runs only on the weeks the draw picks it (on); rollWeek still settles a finished week.
const bvrOn = (now = Date.now()) => weekKey(now) >= BVR.start && eventOf(weekKey(now)) === 'bvr';
const live = bvrOn;

/** A player's Board move this week (log). O = bvr:o:<week>, LP = this quarter's prices, OLD = the week-start quarter's prices when it changed. */
const moveOf = (id, O, LP, OLD) => (OLD ? (+OLD[id] || 0) : 0) + (+LP[id] || 0) - (+O[id] || 0);
/** Both teams' log prices from the moves of the counting players. */
function teamLps(Tm, O, LP, OLD, IN) {
  const s = { B: 0, R: 0 }, n = { B: 0, R: 0 };
  for (const [id, k] of Object.entries(Tm)) if (IN[id] && s[k] !== undefined) { s[k] += moveOf(id, O, LP, OLD); n[k]++; }
  return { B: n.B ? s.B / n.B : 0, R: n.R ? s.R / n.R : 0, nB: n.B, nR: n.R };
}
/** Team pots from week bets V (rb:vol): only counting players, each up to BVR.potCap. { B, R, sB, sR, c: id -> counted bets } */
function potsOf(Tm, IN, V) {
  const c = {}, sum = { B: 0, R: 0 };
  for (const [id, k] of Object.entries(Tm)) if (IN[id] && sum[k] !== undefined) { c[id] = Math.min(BVR.potCap, Math.max(0, +V[id] || 0)); sum[k] += c[id]; }
  const pot = k => r2(Math.min(BVR.potMax, sum[k] * BVR.pot));
  return { B: pot('B'), R: pot('R'), sB: r2(sum.B), sR: r2(sum.R), c };
}
const pairLpOf = t => t.B - t.R;
const dirOf = k => k === 'R' ? -1 : 1;
/** What a team ride is worth at pair log price lp, and what closing it pays (wins 95%, a free ride never loses). */
function payout(r, lp, bust = false) {
  const v = bust ? 0 : Math.max(0, r2(r.a * (1 + BVR.lev * (Math.exp(dirOf(r.k) * ((+lp || 0) - r.e)) - 1))));
  const g = r2(v - r.a), win = g > 0 ? r2(g * (1 - BVR.fee)) : 0;
  if (r.f) return { pay: win, net: win, v };
  const pay = g > 0 ? r2(r.a + win) : v;
  return { pay, net: r2(pay - r.a), v };
}

/** Everything about one week from Redis: teams, opens, who counts, and the prices (old quarter too when the week crossed one). */
async function weekData(wk, now = Date.now()) {
  const q = quarterOf(now);
  const [tRaw, oRaw, inRaw, lpRaw] = await kv(['HGETALL', 'bvr:t:' + wk], ['HGETALL', 'bvr:o:' + wk], ['HGETALL', 'bvr:in:' + wk], ['HGETALL', 'sk:lp:' + q]);
  const Tm = str(tRaw), oS = str(oRaw), q0 = oS['~q'] || q, O = num(oRaw);
  delete O['~q'];
  let OLD = null;
  if (q0 !== q) { const [old] = await kv(['HGETALL', 'sk:lp:' + q0]); OLD = num(old); }
  return { wk, q, q0, Tm, O, IN: num(inRaw), LP: num(lpRaw), OLD };
}

// ---------- team price line (events page chart) ----------
/** Both teams' log price every hour this week, rebuilt from the counting players' price histories (sk:h, "ms|logprice|...").
 *  One LRANGE per counting player (two when the week crossed a quarter), cached 5 minutes per instance. { t: [ms], B: [lp], R: [lp] } */
let serCache = { at: 0, wk: '', v: null };
export async function teamSeries(now = Date.now()) {
  const wk = weekKey(now);
  if (serCache.v && serCache.wk === wk && now - serCache.at < 300e3) return serCache.v;
  const W = await weekData(wk, now), from = weekStart(now), ids = Object.keys(W.Tm).filter(id => W.IN[id] && (W.Tm[id] === 'B' || W.Tm[id] === 'R'));
  const qs = W.OLD ? [W.q0, W.q] : [W.q];
  const got = ids.length ? await kv(...ids.flatMap(id => qs.map(q => ['LRANGE', `sk:h:${q}:${id}`, 0, 999]))) : [];
  const pts = {};   // id -> [[ms, move]] oldest first
  ids.forEach((id, i) => {
    const L = [];
    qs.forEach((q, j) => { for (const s of got[i * qs.length + j] || []) { const [t, lp] = String(s).split('|'), ms = +t; if (!(ms >= from)) continue;
      const mv = W.OLD && q === W.q ? (+W.OLD[id] || 0) + (+lp || 0) - (+W.O[id] || 0) : (+lp || 0) - (+W.O[id] || 0); L.push([ms, mv]); } });
    pts[id] = L.sort((a, b) => a[0] - b[0]);
  });
  const t = [], B = [], R = [], idx = {};
  const end = Math.min(now, from + WEEK);
  for (let x = from; ; x = Math.min(end, x + 3600e3)) {
    const s = { B: 0, R: 0 }, n = { B: 0, R: 0 };
    for (const id of ids) { const L = pts[id]; let k = idx[id] || 0; while (k < L.length && L[k][0] <= x) k++; idx[id] = k; s[W.Tm[id]] += k ? L[k - 1][1] : 0; n[W.Tm[id]]++; }
    t.push(x); B.push(n.B ? Math.round(s.B / n.B * 1e5) / 1e5 : 0); R.push(n.R ? Math.round(s.R / n.R * 1e5) / 1e5 : 0);
    if (x >= end) break;
  }
  serCache = { at: now, wk, v: { t, B, R } };
  return serCache.v;
}

// ---------- hands this week (who counts) ----------
// A player counts once they have BVR.min $5+ hands this week. Read from their price history (sk:h, newest first), only for players who played
// since we last looked; once someone counts it's saved in bvr:in:<week>, so it's never read again that week.
const seen = new Map();   // '<week>:<id>' -> { n hands counted (max BVR.min), at = their sk:t when counted }
async function countHands(ids, from, to, qs, take = BVR.min) {
  if (!ids.length) return {};
  const got = await kv(...ids.flatMap(id => qs.map(q => ['LRANGE', `sk:h:${q}:${id}`, 0, take - 1])));
  const out = {};
  ids.forEach((id, i) => { let n = 0; for (let j = 0; j < qs.length; j++) for (const s of got[i * qs.length + j] || []) { const t = +String(s).split('|')[0]; if (t >= from && t < to) n++; } out[id] = n; });
  return out;
}

// ---------- the draft ----------
/** Snake draft: ids sorted best first -> { id: 'B' | 'R' }. Who picks first flips with the week. */
export function snake(ids, first = 'B') {
  const other = first === 'B' ? 'R' : 'B', o = {};
  ids.forEach((id, i) => { const r = i % 4; o[id] = r === 0 || r === 3 ? first : other; });
  return o;
}
const shuffle = a => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };

let rolled = '';
/** The Monday close + draft, once per week (Monday cron, or the first sweep / Board look after the reset). Returns what it did. */
export async function rollWeek(now = Date.now()) {
  const wk = weekKey(now);
  if (wk < BVR.start || rolled === wk) return { skip: 1 };
  if (!bvrOn(now)) {   // not a Blue vs Red week: only settle last week's, if it was one
    const [lock] = await kv(['SET', 'bvr:lock:' + wk, '1', 'NX', 'EX', 300]);
    if (!lock) return { busy: 1 };
    rolled = wk;
    return { last: await settleWeek(weekKey(now - WEEK), now).catch(e => { console.error('bvr settle', e); return null; }) };
  }
  const [has] = await kv(['EXISTS', 'bvr:t:' + wk]);
  if (+has) { rolled = wk; return { skip: 1 }; }
  const [lock] = await kv(['SET', 'bvr:lock:' + wk, '1', 'NX', 'EX', 300]);
  if (!lock) return { busy: 1 };
  const prev = weekKey(now - WEEK), q = quarterOf(now);
  let res = null;
  try { res = await settleWeek(prev, now); } catch (e) { console.error('bvr settle', e); }
  // the draft: everyone on the Board, by last week's bets, snake
  const [tRaw, lpRaw, volRaw, names] = await kv(['HGETALL', 'sk:t'], ['HGETALL', 'sk:lp:' + q], ['HGETALL', 'rb:vol:' + prev], ['HGETALL', 'bj:name']);
  const T = num(tRaw), LP = num(lpRaw), V = num(volRaw), N = str(names);
  const ids = shuffle(Object.keys(T).filter(id => now - T[id] < BVR.list)).sort((a, b) => (V[b] || 0) - (V[a] || 0));
  const Tm = snake(ids, Math.random() < 0.5 ? 'B' : 'R');
  const cmds = [['HSET', 'bvr:o:' + wk, '~q', q, ...ids.flatMap(id => [id, String(+LP[id] || 0)])], ['EXPIRE', 'bvr:o:' + wk, BVR.keep]];
  if (ids.length) cmds.push(['HSET', 'bvr:t:' + wk, ...ids.flatMap(id => [id, Tm[id]])], ['EXPIRE', 'bvr:t:' + wk, BVR.keep]);
  else cmds.push(['HSET', 'bvr:t:' + wk, '~', '-'], ['EXPIRE', 'bvr:t:' + wk, BVR.keep]);   // nobody on the Board: still mark the week drafted
  await kv(...cmds);
  rolled = wk;
  // the #casino post (result + teams) is rollEvents' weekly one (_events.js)
  return { wk, players: ids.length, last: res };
}

/** Settles week `wk`: winner, prizes, buff, every team ride. Prices = right now (the new week's start). Returns { text } or null. */
async function settleWeek(wk, now) {
  if (wk < BVR.start) return null;
  const [done, had] = await kv(['EXISTS', 'bvr:res:' + wk], ['EXISTS', 'bvr:t:' + wk]);
  if (+done || !+had) return null;   // already settled, or not a Blue vs Red week
  const W = await weekData(wk, now);
  const ids = Object.keys(W.Tm).filter(id => W.Tm[id] === 'B' || W.Tm[id] === 'R');
  // last look at who counts: anyone not saved yet, from their hands inside the week
  const from = Date.parse(wk + 'T00:00:00Z') + 16 * 36e5, to = from + WEEK;
  const qs = [...new Set([W.q0, W.q])], left = ids.filter(id => !W.IN[id]);
  const c = await countHands(left, from, to, qs, 40);
  for (const id of left) if (c[id] >= BVR.min) W.IN[id] = 1;
  const t = teamLps(W.Tm, W.O, W.LP, W.OLD, W.IN), plp = pairLpOf(t);
  const w = t.nB && t.nR && Math.abs(t.B - t.R) > 1e-9 ? (t.B > t.R ? 'B' : 'R') : null;
  const winners = w ? ids.filter(id => W.Tm[id] === w && W.IN[id]) : [];
  const mvp = winners.slice().sort((a, b) => moveOf(b, W.O, W.LP, W.OLD) - moveOf(a, W.O, W.LP, W.OLD))[0] || null;
  const [names, volRaw] = await kv(['HGETALL', 'bj:name'], ['HGETALL', 'rb:vol:' + wk]); const N = str(names);
  const P = potsOf(W.Tm, W.IN, num(volRaw)), potW = w ? P[w] : 0, sumW = w ? P['s' + w] : 0;
  const share = id => potW > 0 && sumW > 0 ? Math.floor(potW * P.c[id] / sumW * 100) / 100 : 0;
  const until = weekStart(now) + WEEK;   // the buff runs until next Monday's reset
  const cmds = [];
  if (winners.length) {
    const cwk = weekKey(now);
    let cost = 0;
    for (const id of winners) { const amt = r2(BVR.prize + share(id)); cost += amt;
      cmds.push(['HINCRBYFLOAT', 'bj:bal', id, amt], ['LPUSH', 'cas:feed', JSON.stringify({ id, name: clean(N[id]), game: 'blue vs red', why: `Team ${NAME[w]} won`, net: amt, src: 'site', at: now })]); }
    cost = r2(cost);
    cmds.push(['LTRIM', 'cas:feed', 0, FEED_KEEP - 1], ['HINCRBYFLOAT', 'hs:wk:' + cwk, 'blue vs red', -cost], ...expOnce('hs:wk:' + cwk, KEEP_WEEKS), ['HINCRBYFLOAT', 'hs:all', 'blue vs red', -cost]);
    if (until > now) cmds.push(['SET', 'bf:bvr', JSON.stringify({ ids: winners, team: w, mvp, mvpName: mvp ? clean(N[mvp]) : '', until, week: wk }), 'PXAT', until]);
  }
  const res = { wk, B: t.B, R: t.R, nB: t.nB, nR: t.nR, w, n: winners.length, ids: winners, pot: potW, mvp, mvpName: mvp ? clean(N[mvp]) : '', mvpMv: mvp ? moveOf(mvp, W.O, W.LP, W.OLD) : 0, at: now };
  cmds.push(['SET', 'bvr:res:' + wk, JSON.stringify(res), 'EX', BVR.keep], ['SET', 'bvr:last', JSON.stringify(res)]);
  await kv(...cmds);
  // team rides from this week (or older, if one got stuck) settle at the closing price
  const [onRaw] = await kv(['HGETALL', 'bvr:on']);
  let paid = 0;
  for (const [id, r] of list(onRaw)) if (r.wk <= wk) { const s = await settleRide(id, r, r.wk === wk ? plp : r.e, 'week', true).catch(e => { console.error('bvr ride', e); return null; }); if (s && s.profit > 0) paid += s.profit; }
  let text;
  if (w) text = `Last week: ${DOT[w]} **${NAME[w]}** won (${pct(t[w])} vs ${pct(t[w === 'B' ? 'R' : 'B'])}). ${winners.length} player${winners.length === 1 ? '' : 's'} get ${money(BVR.prize)} + ${DOT[w]} Team ${NAME[w]} won (+2 luck on \`/daily\` all week)`
    + (potW > 0 ? `, and they split the ${money(potW)} team pot by what they bet.` : '.')
    + (mvp ? ` MVP: **${clean(N[mvp])}** (${pct(res.mvpMv)}), +3 more luck.` : '');
  else text = 'Last week: no winner (both teams need a player with ' + BVR.min + '+ hands).';
  if (paid > 0) text += ` Team rides paid out ${money(paid)}.`;
  return { ...res, text };
}

/** Pays one team ride out at pair log price lp. why = stop | bust | week. HDEL first, so it pays once. */
async function settleRide(id, r, lp, why, quiet = false) {
  const [gone] = await kv(['HDEL', 'bvr:on', id]);
  if (!+gone) return null;
  const now = Date.now(), { pay, net } = payout(r, lp, why === 'bust'), moved = Math.abs((+lp || 0) - r.e) > 1e-9;
  const cmds = [...bookCmds(id, net, r.f ? 0 : r.a)];
  if (!r.f) cmds.push(['HINCRBYFLOAT', 'rd:held', id, -r.a], ...fundCmds('rides', -net, 1));   // the House Fund is the other side of paid team rides
  if (pay > 0) cmds.push(['HINCRBYFLOAT', 'bj:bal', id, pay]);
  if (r.f && !moved && !r.cp) cmds.push(['SREM', r.fw || freeKey(), id]);   // a free ride that never moved: the coupon comes back
  if (net > 0) cmds.push(['LPUSH', 'cas:feed', JSON.stringify({ id, name: r.nm, game: 'riding', why: `backed Team ${NAME[r.k]}`, net, src: 'site', at: now })], ['LTRIM', 'cas:feed', 0, FEED_KEEP - 1]);
  const px = l => (100 * Math.exp(+l || 0)).toFixed(2);
  const done = { pr: 1, pn: `Team ${NAME[r.k]}`, lev: BVR.lev, d: 0, n: 0, f: r.f ? 1 : 0, profit: net, back: pay, why, in: px(r.e), out: px(lp), at: now };
  cmds.push(['LPUSH', 'rd:done:' + id, JSON.stringify(done)], ['LTRIM', 'rd:done:' + id, 0, 4], ['EXPIRE', 'rd:done:' + id, 30 * 86400]);
  await kv(...cmds);
  if (r.f && !moved && r.cp) await giveBack(id, r).catch(e => console.error('coupon back', e));
  if (!quiet) say(why === 'bust' ? `🪦 **${clean(r.nm)}**'s Team ${NAME[r.k]} ride got rugged: **-${money(r.a)}**.`
    : net > 0 ? `${DOT[r.k]} **${clean(r.nm)}** cashed out Team ${NAME[r.k]}: **+${money(net)}**.` : net < 0 && !r.f ? `${DOT[r.k]} **${clean(r.nm)}** closed Team ${NAME[r.k]}: **-${money(-net)}**.` : `${DOT[r.k]} **${clean(r.nm)}** closed Team ${NAME[r.k]}.`);
  return done;
}

/** Live team prices for week data W. */
const nowLp = W => pairLpOf(teamLps(W.Tm, W.O, W.LP, W.OLD, W.IN));

/** Opens a team ride on your own team. amt $5-$500 or 'free'. { ok, k, at, amt, free } or { err }. */
export async function startTeam(me, amt) {
  const now = Date.now();
  if (!bvrOn(now)) return { err: "Blue vs Red isn't this week's event." };
  await rollWeek(now).catch(e => console.error('bvr roll', e));
  const wk = weekKey(now), W = await weekData(wk, now), k = W.Tm[me.id];
  if (k !== 'B' && k !== 'R') return { err: "You're not on a team this week. Play a $5+ hand at a table game and you'll join one." };
  const free = amt === 'free';
  amt = free ? RIDE.free : r2(+amt);
  if (!free && !(amt >= BVR.lo && amt <= BVR.hi)) return { err: `Pick ${money(BVR.lo)} to ${money(BVR.hi)}.` };
  const [have] = await kv(['HEXISTS', 'bvr:on', me.id]);
  if (+have) return { err: 'You already have a team ride this week.' };
  const fw = freeKey();
  let cp = null;
  if (free) { cp = await takeCoupon(me.id, fw, RIDE.free); if (!cp) return { err: "You already used this week's free ride. Next one comes at Thursday's payday." }; amt = cp.a; }
  else { const took = await takeChips(me.id, amt); if (took.short) return { err: took.had === null ? "You don't have any chips yet. Use /daily to get some free." : `You only have ${money(took.had)}.` }; }
  const e = nowLp(W);
  const r = { k, a: amt, e, wk, st: now, nm: clean(me.name), ...(free ? (cp.cp ? { f: 1, cp: cp.cp } : { f: 1, fw }) : {}) };
  const [got] = await kv(['HSETNX', 'bvr:on', me.id, JSON.stringify(r)], ...(free ? [] : [['HINCRBYFLOAT', 'rd:held', me.id, amt]]));
  if (!+got) {
    if (free) await giveBack(me.id, r, fw); else await kv(['HINCRBYFLOAT', 'bj:bal', me.id, amt], ['HINCRBYFLOAT', 'rd:held', me.id, -amt]);
    return { err: 'You already have a team ride this week.' };
  }
  say(`${DOT[k]} **${clean(me.name)}** is backing Team ${NAME[k]}${free ? ' on a free ride' : ` (${money(amt)})`}.`);
  return { ok: true, k, at: (100 * Math.exp(e)).toFixed(2), amt, free };
}

/** Closes your team ride now (a free one is locked until the Monday close). */
export async function stopTeam(me) {
  const [raw] = await kv(['HGET', 'bvr:on', me.id]);
  if (!raw) return { err: 'That ride already ended.' };
  const r = JSON.parse(raw), now = Date.now();
  if (r.wk !== weekKey(now)) { await rollWeek(now).catch(() => {}); return { err: 'The week closed. Your ride was settled.' }; }
  if (r.f) return { err: '🔒 Free rides stay in until the Monday close.', lock: 1 };
  const W = await weekData(r.wk, now);
  const done = await settleRide(me.id, r, nowLp(W), 'stop');
  return done ? { done } : { err: 'That ride already ended.' };
}

/** From sweepRides (~every 25 minutes): the Monday roll, then rugs. */
export async function sweepTeams(now = Date.now()) {
  await rollWeek(now).catch(e => console.error('bvr roll', e));
  if (!bvrOn(now)) return 0;
  const [raw] = await kv(['HGETALL', 'bvr:on']), all = list(raw), wk = weekKey(now);
  if (!all.length) return 0;
  const W = await weekData(wk, now), lp = nowLp(W);
  let n = 0;
  for (const [id, r] of all) if (r.wk === wk && payout(r, lp).v <= 0) { await settleRide(id, r, lp, 'bust').catch(e => console.error('bvr sweep', e)); n++; }
  return n;
}

/** For the Board (from base() in _board.js, cached with it). T = sk:t, LP = this quarter's prices, N = names. Joins newcomers to the smaller
 *  team and saves who counts. { soon } before the first week, else { wk, end, B, R, nB, nR, lp, m: [{ id, n, k, mv, h, c }], on: [rides], last }. */
export async function teamView(T, LP, N, now = Date.now()) {
  if (weekKey(now) < BVR.start) return { soon: Date.parse(BVR.start + 'T16:00:00Z') };
  if (!bvrOn(now)) { await rollWeek(now).catch(e => console.error('bvr roll', e)); return null; }   // not its week: no card on the Board
  await rollWeek(now).catch(e => console.error('bvr roll', e));
  const wk = weekKey(now), from = weekStart(now), q = quarterOf(now);
  const [tRaw, oRaw, inRaw, onRaw, lastRaw, volRaw] = await kv(['HGETALL', 'bvr:t:' + wk], ['HGETALL', 'bvr:o:' + wk], ['HGETALL', 'bvr:in:' + wk], ['HGETALL', 'bvr:on'], ['GET', 'bvr:last'], ['HGETALL', 'rb:vol:' + wk]);
  const Tm = str(tRaw), oS = str(oRaw), q0 = oS['~q'] || q, O = num(oRaw), IN = num(inRaw);
  delete O['~q']; delete Tm['~'];
  let OLD = null;
  if (q0 !== q) { const [old] = await kv(['HGETALL', 'sk:lp:' + q0]); OLD = num(old); }
  // newcomers on the Board join the smaller team (their week starts now)
  const cnt = { B: 0, R: 0 }; Object.values(Tm).forEach(k => { if (cnt[k] !== undefined) cnt[k]++; });
  const add = [];
  for (const id of Object.keys(T)) if (!Tm[id] && now - T[id] < BVR.list && T[id] >= from) {
    const k = cnt.B < cnt.R ? 'B' : cnt.R < cnt.B ? 'R' : (Math.random() < 0.5 ? 'B' : 'R');
    Tm[id] = k; cnt[k]++; O[id] = (OLD ? (+OLD[id] || 0) : 0) + (+LP[id] || 0); add.push(id);
  }
  if (add.length) await kv(...add.flatMap(id => [['HSETNX', 'bvr:t:' + wk, id, Tm[id]], ['HSETNX', 'bvr:o:' + wk, id, String(O[id])]])).catch(e => console.error('bvr join', e));
  // who counts: only players who played since we last looked, and only until they reach BVR.min
  const ids = Object.keys(Tm).filter(id => Tm[id] === 'B' || Tm[id] === 'R');
  const look = ids.filter(id => !IN[id] && (+T[id] || 0) >= from && (seen.get(wk + ':' + id) || { at: -1 }).at !== +T[id]);
  if (look.length) {
    const c = await countHands(look, from, Infinity, [...new Set([q0, q])]);
    const fresh = [];
    for (const id of look) { seen.set(wk + ':' + id, { n: c[id], at: +T[id] }); if (c[id] >= BVR.min) { IN[id] = 1; fresh.push(id); } }
    if (fresh.length) await kv(['HSET', 'bvr:in:' + wk, ...fresh.flatMap(id => [id, 1])], ['EXPIRE', 'bvr:in:' + wk, BVR.keep]).catch(e => console.error('bvr in', e));
  }
  const t = teamLps(Tm, O, LP, OLD, IN), lp = pairLpOf(t), V = num(volRaw), P = potsOf(Tm, IN, V);
  const m = ids.map(id => ({ id, n: clean(N[id]), k: Tm[id], mv: Math.round(moveOf(id, O, LP, OLD) * 1e6) / 1e6, c: IN[id] ? 1 : 0,
    b: r2(Math.min(BVR.potCap, +V[id] || 0)),
    h: IN[id] ? BVR.min : (+T[id] || 0) >= from ? ((seen.get(wk + ':' + id) || {}).n || 0) : 0 }));
  const on = list(onRaw).filter(([, r]) => r.wk === wk).map(([id, r]) => { const { net, v } = payout(r, lp); return { id, n: clean(r.nm), k: r.k, a: +r.a || 0, e: r.e, st: +r.st || 0, f: r.f ? 1 : 0, net, v }; });
  let last = null; try { last = lastRaw ? JSON.parse(lastRaw) : null; } catch (e) {}
  return { wk, end: from + WEEK, B: t.B, R: t.R, nB: t.nB, nR: t.nR, lp, m, on, last, pot: { B: P.B, R: P.R, sB: P.sB, sR: P.sR },
    cfg: { pot: BVR.pot, potCap: BVR.potCap, potMax: BVR.potMax, min: BVR.min, prize: BVR.prize, lev: BVR.lev, fee: BVR.fee, amts: BVR.amts, lo: BVR.lo, hi: BVR.hi, free: RIDE.free } };
}

// ---------- Discord /bluered (Dec 21 2026, Renato: "create a /command for red vs blue team") ----------
// Public card: both team prices, who leads, time left, the pots, both rosters (✅ = counts, else hands so far), team rides, last week's result,
// and a "Back your team" button. The button opens a private picker = the Board's ticket ($10-$100 or the free coupon, 5x), then the same
// private message shows your ride with Close + Refresh (a free ride is 🔒 until the Monday close). Ids: bv:pick, bv:go:<amt|free>, bv:stop, bv:ref.
// Reads only when someone runs it or taps: sk:t + sk:lp + bj:name + teamView's reads (the Board's own). Needs ?setup=1.
export const BVR_COMMAND = { name: 'bluered', description: "Blue vs Red: this week's teams, the score, and back your team", type: 1 };
const COLOR = { B: 0x4c8dff, R: 0xff4f5e };
const px = lp => (100 * Math.exp(+lp || 0)).toFixed(2);
const bnm = n => `**${String(n).replace(/[*_~`|\\]/g, '')}**`;
const eph = (content, components = []) => ({ type: 4, data: { content, flags: 64, components, allowed_mentions: { parse: [] } } });
const upd = (content, components = []) => ({ type: 7, data: { content, components, allowed_mentions: { parse: [] } } });
const bbtn = (id, label, style = 2, extra = {}) => ({ type: 2, style, label, custom_id: id, ...extra });
/** A roster field value: counting players first (best move first), then the rest by hands. Kept under Discord's 1024 characters. */
function roster(m, k) {
  const team = m.filter(x => x.k === k).sort((a, b) => b.c - a.c || (b.c ? b.mv - a.mv : b.h - a.h) || a.n.localeCompare(b.n));
  const rows = team.map(x => x.c ? `✅ ${bnm(x.n)} ${pct(x.mv)}` : `▫️ ${x.n.replace(/[*_~`|\\]/g, '')} · ${x.h}/${BVR.min} hands`);
  let out = '', i = 0;
  for (; i < rows.length; i++) { if ((out + rows[i]).length > 950) break; out += (out ? '\n' : '') + rows[i]; }
  if (i < rows.length) out += `\n…and ${rows.length - i} more`;
  return out || 'Nobody yet';
}
async function viewNow(now = Date.now()) {
  const [tRaw, lpRaw, names] = await kv(['HGETALL', 'sk:t'], ['HGETALL', 'sk:lp:' + quarterOf(now)], ['HGETALL', 'bj:name']);
  return teamView(num(tRaw), num(lpRaw), str(names), now);
}
/** Interaction data for /bluered. me = the Discord id of who asked. */
export async function bvrCommand(me) {
  const now = Date.now(), V = await viewNow(now);
  if (!V) return { allowed_mentions: { parse: [] }, content: "Blue vs Red isn't this week's event. See /event." };
  if (V.soon) return { allowed_mentions: { parse: [] }, embeds: [{ color: 0x8f78f0, title: '🔵🔴 Blue vs Red', description: `The first teams get drafted <t:${Math.floor(V.soon / 1000)}:R>. Play a $5+ hand at a table game to be on one.` }] };
  const lead = Math.abs(V.B - V.R) < 1e-9 ? null : V.B > V.R ? 'B' : 'R';
  const mine = (V.m.find(x => x.id === me) || {}).k;
  const side = k => `${DOT[k]} **${NAME[k]}** \`${px(V[k])}\` ${pct(V[k])} · ${V['n' + k]} counting`;
  const desc = [side('B'), side('R'),
    lead ? `${DOT[lead]} **${NAME[lead]} leads** · ends <t:${Math.floor(V.end / 1000)}:R>` : `Dead even · ends <t:${Math.floor(V.end / 1000)}:R>`];
  if (mine) { const me1 = V.m.find(x => x.id === me); desc.push(`You're on ${DOT[mine]} **Team ${NAME[mine]}**${me1.c ? ` and you count (${pct(me1.mv)})` : ` · ${me1.h}/${BVR.min} hands to count`}.`); }
  const fields = [
    { name: `🔵 Blue (${V.m.filter(x => x.k === 'B').length})`, value: roster(V.m, 'B'), inline: true },
    { name: `🔴 Red (${V.m.filter(x => x.k === 'R').length})`, value: roster(V.m, 'R'), inline: true },
    { name: '💰 Team pots', value: `🔵 ${money(V.pot.B)} · 🔴 ${money(V.pot.R)}\nOnly the winning team's pot pays, split by bets.`, inline: false }];
  if (V.on.length) fields.push({ name: '🎯 Team rides', value: V.on.slice(0, 15).map(r => `${DOT[r.k]} ${bnm(r.n)} ${r.f ? 'free' : money(r.a)} · ${r.net > 0 ? '+' : r.net < 0 ? '-' : ''}${money(Math.abs(r.net))}`).join('\n'), inline: false });
  const L = V.last;
  if (L) fields.push({ name: '🏁 Last week', value: L.w ? `${DOT[L.w]} **${NAME[L.w]}** won (${pct(L[L.w])} vs ${pct(L[L.w === 'B' ? 'R' : 'B'])})${L.mvpName ? ` · MVP ${bnm(L.mvpName)}` : ''}` : 'No winner', inline: false });
  const back = bbtn('bv:pick', mine ? `Back Team ${NAME[mine]}` : 'Back your team', mine === 'R' ? 4 : 1, { emoji: { name: mine ? DOT[mine] : '🎯' } });
  return { allowed_mentions: { parse: [] },
    embeds: [{ color: lead ? COLOR[lead] : 0x8f78f0, url: `${SITE}/board#bvr`, title: `🔵🔴 Blue vs Red · week of ${new Date(V.wk + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })}`, description: desc.join('\n'), fields,
      footer: { text: `Play ${BVR.min}+ hands of $5+ to count · winners get ${money(BVR.prize)} + the pot + luck on /daily · team rides move ${BVR.lev}x, wins pay ${Math.round((1 - BVR.fee) * 100)}%` } }],
    components: [{ type: 1, components: [back, { type: 2, style: 5, label: 'Open on the Board', url: `${SITE}/board#bvr` }] }] };
}
/** Your team ride, private: worth now + Close / Refresh (🔒 for a free one). null = none this week. */
async function rideView(me) {
  const now = Date.now(), wk = weekKey(now), [raw] = await kv(['HGET', 'bvr:on', me.id]);
  if (!raw) return null;
  let r; try { r = JSON.parse(raw); } catch (e) { return null; }
  if (r.wk !== wk) return null;
  const lp = nowLp(await weekData(wk, now)), { net, pay: back } = payout(r, lp);
  const sign = net > 0 ? '+' : net < 0 ? '-' : '';
  const end = `<t:${Math.floor((weekStart(now) + WEEK) / 1000)}:R>`;
  return { content: `${r.f ? '🎟 Free · ' : ''}${DOT[r.k]} **Team ${NAME[r.k]}** · ${sign}${money(Math.abs(net))}\n${money(r.a)}${r.f ? ' free' : ''} at ${BVR.lev}x · in at ${px(r.e)} · now ${px(lp)}\n${r.f ? `🔒 Locked · settles at the Monday close ${end} · you keep the profit` : `Settles at the Monday close ${end} if you don't close it.`}`,
    components: [{ type: 1, components: [...(r.f ? [] : [bbtn('bv:stop', `Close · ${money(back)} back`)]), bbtn('bv:ref', 'Refresh')] }] };
}
/** /bluered buttons. me = { id, name } of whoever pressed. */
export async function bvrButton(me, customId) {
  const [, act, amt] = String(customId).split(':');
  if (act === 'pick') {
    const v = await rideView(me);
    if (v) return eph(v.content, v.components);
    const now = Date.now();
    if (!live(now)) return eph("Blue vs Red isn't this week's event.");
    await rollWeek(now).catch(e => console.error('bvr roll', e));
    const wk = weekKey(now);
    let W = await weekData(wk, now), k = W.Tm[me.id];
    if (k !== 'B' && k !== 'R') { await viewNow(now); W = await weekData(wk, now); k = W.Tm[me.id]; }   // a newcomer joins the smaller team on a look
    if (k !== 'B' && k !== 'R') return eph("You're not on a team this week. Play a $5+ hand at a table game and you'll join one.");
    const [used, cpRaw] = await kv(['SISMEMBER', freeKey(), me.id], ['HGET', 'cp', me.id]);
    const fr = nextFree(used, cpRaw, RIDE.free), lp = nowLp(W), o = k === 'R' ? 'Blue' : 'Red';
    const amts = BVR.amts.map(a => bbtn(`bv:go:${a}`, money(a).replace('.00', ''), 3));
    return eph(`${DOT[k]} **Back Team ${NAME[k]}** (pair at ${px(lp)})\nWins if ${NAME[k]} gains on ${o} from here. Every 1% = ${BVR.lev}% of your ride. One ride a week, close any time, wins pay ${Math.round((1 - BVR.fee) * 100)}%, settles at the Monday close. Any amount on the Board: <${SITE}/board#bvr>`,
      [{ type: 1, components: [bbtn('bv:x', `${DOT[k]} Back`, 2, { disabled: true }), ...amts] },
       ...(fr.amt ? [{ type: 1, components: [bbtn('bv:go:free', `🎟 Free ${money(fr.amt).replace('.00', '')}${fr.n > 1 ? ` · ${fr.n} waiting` : ''} (locked until Monday)`, 1)] }] : [])]);
  }
  if (act === 'go') {
    if (amt !== 'free' && !BVR.amts.includes(+amt)) return upd('Pick an amount.');
    const r = await startTeam(me, amt === 'free' ? 'free' : +amt);
    const v = await rideView(me);
    if (r.err) return v ? upd(`${r.err}\n\n${v.content}`, v.components) : upd(r.err);
    return v ? upd(v.content, v.components) : upd(`${DOT[r.k]} Backing **Team ${NAME[r.k]}** at ${r.at} (${money(r.amt)}).`);
  }
  if (act === 'ref') { const v = await rideView(me); return v ? upd(v.content, v.components) : upd('Your team ride already ended.'); }
  if (act === 'stop') {
    const r = await stopTeam(me);
    if (r.err) return r.lock ? eph(r.err) : upd(r.err);
    const d = r.done;
    return upd(`${d.pn} closed (${d.in} → ${d.out}): ${d.profit > 0 ? `won **+${money(d.profit)}**` : d.profit < 0 ? `down ${money(-d.profit)}` : 'even'}. ${money(d.back)} back in your chips.`);
  }
  return eph('Unknown button.');
}
