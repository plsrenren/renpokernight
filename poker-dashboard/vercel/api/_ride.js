// Back them (Dec 2026, Renato's pick, mockup https://claude.ai/artifact/Mwqdv3YPqiBTUKkMSdsZS7): tap Back on someone who's playing and
// ride a slice of each of their next house-game hands for the rest of their session.
//   - Pick $10 / $25 / $50 / $100 (RIDE.amts). Each hand rides a tenth of it (RIDE.part), never more than the player's own main bet.
//   - Each hand pays the rider the same as the player's MAIN bet: main net / main bet (a double = 2x, blackjack 3:2), capped at
//     ±RIDE.cap times the slice, plus RIDE.edge + STOCK.skew since Dec 15 2026 (the Board price's move). Side bets never count. Roulette isn't ridden (shared table). A hit on a hard 18+ in blackjack
//     (g.thr, an obvious throw) doesn't count for riders.
//   - A ride ends after RIDE.idle with no hand from the player (swept by the 5-minute scheduler, /api/invite?refresh=1), after
//     RIDE.hands hands, when its chips run out, or when the rider presses Stop. What's left comes back.
//   - The player gets RIDE.tip (5%) of a winning ride's profit, paid by the house ('ride tip' in the books).
//   - One free $25 ride at all times (Jan 1 2027, Renato; was one a week from Thursday payday): profit kept, a loss costs nothing.
//     It comes back as soon as the free ride (or free pair / team ride) closes (rd:free:open, freeBack in _coupons.js). LOCKED for RIDE.lock (7 days) once it has seen a hand (Renato, Dec 14 2026): no Stop,
//     no take profit / stop loss, so nobody closes a free ride the moment it's up. It still ends when its $25 runs out or the player skips 7 days.
//   - The house is the other side at the game's normal odds. Riders' results go to the house books as 'riding' (counts in the
//     Players vs the House score) and to rb:wk / rb:vol (rakeback), never to hand counts, titles, punch cards or the jackpot.
//   - Extras (Renato, Dec 11 2026): a jackpot hand counts as a RIDE.cap (4x) win for backers (4x loss for faders) and for the
//     player's Board price (the 10% split it replaced is gone) + the Glazer title; titles Rail Bird / Kingmaker / Coattails / Hype Man (ac:n rides,
//     ridewon, coattails, hype, glazer); every finished ride of RIDE.luckHands+ hands rolls RIDE.luck (15%) for +1 luck for
//     the rider and 15% for the player, max RIDE.luckDay (+3) a day each from rides (rd:lk:<reset day>).
//   - Fade (Renato, Dec 11 2026): the same picker can bet AGAINST the player instead (r.d = 1): each hand pays the opposite of their
//     main bet, and a winning fade hand pays RIDE.fee (5%) commission, like Banker at baccarat, so the house keeps an edge on every
//     game. A Tie bet at baccarat isn't faded (8:1 the other way would favor the fader). Starting a back or a fade is announced in #casino
//     (no pings, Renato Dec 11 2026), and every finished ride posts with its amount, won or lost (RIDE_LINES). A fade gives the player no tip or luck, loses
//     4x on a jackpot hand, and isn't counted in "N riding". No free fades. No DMs (Renato).
// Redis:
//   rd:on:<player>   hash rider id -> ride JSON { a amt, l chips left, p slice, n hands, f free, fw free week, s start, t last hand,
//                    w wagered, k win run, c coattails, nm rider name, pn player name, g last game, d 1 = fade }
//   rd:my:<rider>    set of players they ride (max RIDE.max)       rd:act   zset player -> last hand (the idle sweep)
//   rd:free:<payday> set of riders who used the week's free ride   rd:pd:<player> last 20 finished rides on them (their own Board chart)
//   rd:done:<rider>  last 5 finished rides (the lobby; st start + a amount since Dec 24 2026 = the Board's chart marks)
//   rd:bk:<day>      set 'rider:player' backed today (Snake)       rd:lk:<day>      hash id -> luck from rides today
// The Board (Dec 2026, /board, see STOCK in _blackjack.js): rides started there can pick any $5-$500, 5/10/20/50% a hand, and how long
// (r.v = 2: mx max hands, 0 = none; ses 1 = this session only (ends after RIDE.idle), else no end: closes by itself once the player skips
// RIDE.week (7 days); tp / sl = take profit / stop loss on the ride's net). Quick picks (Discord, lobby, /live, the Board's Quick tab) = no end.
// Older rides (no v) keep the session + RIDE.hands rules. rd:act = zset player -> when the next of their rides could time out (the sweep).
// rd:held hash rider -> chips sitting in open v2 rides (count toward the chip leaders). rd:wire = the Board's wire (last 30 ride posts).
// Tables (index stocks, price-bet rides) live in _tables.js; the sweep runs sweepTables ~every 25 minutes (by the clock), every 5 while a session table ride is open, and the quarter close closeTables.
// Quarter close: the first sweep after a new quarter's first 4 PM reset (sk:q) settles every ride quietly (why 'q') and posts a recap
// (stock of the quarter, rough quarter, top backer / fader from sk:qw:<q> / sk:qf:<q>, most backed from sk:qb:<q>).
// Cost: feedCmds adds one HGETALL rd:on:<player> to every ridden-game hand (the only per-hand cost); everything else runs only
// while someone is riding that player.
import { maybeHustlePost } from './_hustle.js';
import { randomInt } from 'node:crypto';
import { kv, kvHooks, money, takeChips, weekKey, weekStart, lastReset, expOnce, KEEP_WEEKS, FEED_KEEP, quarterOf, STOCK } from './_blackjack.js';
import { postCasino } from './_rewards.js';
import { maybeDividend } from './_dividend.js';
import { snapBets } from './_team.js';
import { snapFlow } from './_money.js';
import { sweepTables, closeTables } from './_tables.js';
import { sweepPairs, closePairs, checkPairs, MARK } from './_pairs.js';
import { sweepTeams } from './_bluered.js';
import { rollEvents, eventDaily, tagNews, eventLuck } from './_events.js';
import { takeCoupon, giveBack, nextFree, FREE_KEY, freeBack } from './_coupons.js';
import { fundCmds, fundWeek, fundTick } from './_fund.js';
import { CAS, EDIT, noteAdd, editOpts, editRow, editModal, editId, boxFields, applyBox } from './_edit.js';

export const RIDE = { amts: [10, 25, 50, 100], free: 25, part: 10, hands: 40, idle: 10 * 60e3, max: 3, tip: 0.05, cap: 4,
  fee: 0.05, luck: 15, luckDay: 3, luckHands: 5,
  // The Board's ticket (Dec 2026): custom $5-$500, a share per hand, how long, take profit / stop loss. Quick picks = no end.
  lo: 5, hi: 500, pers: [5, 10, 20, 50], durs: ['gtc', 's', 10, 20, 40], week: 7 * 86400e3, minPer: 0.5, lock: 7 * 86400e3,
  games: new Set(['blackjack', 'free bet', 'madness', 'UTH', 'baccarat', 'three card', 'craps']),
  // Rides pay the price move (Renato, Dec 15 2026): each hand pays x + the game's house edge + STOCK.skew, so a back earns what the Board
  // shows (perfect play = slightly +EV) and a fade pays the opposite (95% on wins). edge = the pure house edge per main bet, x capped at
  // +-cap first; = (4 x INDEX.edge - STOCK.edge) / 3, i.e. STOCK.edge without its variance part (rides add up, they don't compound).
  // A baccarat Tie bet uses 'tie'. Hands the price skips (main bet under STOCK.min, obvious throws) don't count for rides either.
  edge: { blackjack: -0.0011, 'free bet': 0.0132, madness: 0.0095, UTH: 0.0307, baccarat: 0.0114, 'three card': 0.0436, craps: 0.0139, tie: 0.5245 } };
const r2 = n => Math.round(n * 100) / 100;
const isSes = r => r.v ? !!r.ses : true;                  // older rides = this session only
const maxOf = r => r.v ? +r.mx || 0 : RIDE.hands;         // 0 = no hand limit
const limitOf = r => isSes(r) ? RIDE.idle : RIDE.week;    // how long the player can skip before it closes
/** When a ride closes by itself: the player skipped too long, or (free rides) 7 days after it started (Renato, Dec 15 2026: free rides auto-close at RIDE.lock). */
const endAt = r => Math.min((+r.t || 0) + limitOf(r), r.f ? (+r.s || 0) + RIDE.lock : Infinity);
const endWhy = (r, now) => r.f && now >= (+r.s || 0) + RIDE.lock ? 'free7' : isSes(r) ? 'idle' : 'idle7';
const QKEEP = 120 * 86400;
/** #casino post + the Board's wire. */
export function say(content, extra = {}) {
  kv(['LPUSH', 'rd:wire', JSON.stringify({ t: Date.now(), s: content })], ['LTRIM', 'rd:wire', 0, 29]).catch(() => {});
  return postCasino({ content, allowed_mentions: { parse: [] }, ...extra }).catch(e => console.error('ride post', e));
}

// #casino lines (Renato's picks, Dec 11 2026): {R} rider, {P} player, {A} amount, {N} hands. Bold names, never pings.
// Losing rides post too, WITH the amount lost (Renato, Dec 11 2026: an exception to the usual no-losses rule, rides only).
export const RIDE_LINES = {
  back: ['🎯 {R} is riding {P}\'s coattails ({A})', '🐎 {R} put {A} on {P} like a racehorse.', '📈 {R} bought {A} of {P} stock. Analysts are nervous.',
    '🙏 {R} is backing {P} with {A} and a prayer.', '🪑 {R} pulled up a chair behind {P} ({A}). No pressure.', '💸 {R} trusts {P} with {A}. Bold.'],
  free: ['🎟 {R} is riding {P} on a free ride. Nothing to lose but dignity.'],
  fade: ['🔻 {R} is fading {P} ({A}). Cold.', '🐍 {R} bet {A} against {P}. Snake behavior.', '🍿 {R} has {A} on {P} choking.',
    '🙃 {R} put {A} on {P} losing. Friendship is a construct.', '🧊 {R} is shorting {P} ({A}). Ice in the veins.', '📉 {R} sold {P} stock short ({A}). Thinks the top is in.'],
  backWon: [['💰 {R} rode {P} for {N}: **+{A}**.', ' {P} gets a {T} thank-you.'], ['🏇 {P} carried {R} to **+{A}**.', ' Tip: {T}.'], ['🤝 {R} cashed **+{A}** off {P}\'s hands.', ' {P} gets {T} for the trouble.']],
  fadeWon: ['🔻 {R} faded {P} for {N}: **+{A}**.', '🐍 {R} made **+{A}** off {P}\'s misery.', '📉 {P} went cold. {R} went **+{A}**.', '😬 {R} called it. {P} crumbled, {R} took **+{A}**.'],
  backLost: ['📉 {R} rode {P} for {N}: **-{A}**. It did not go well.', '🫠 {P} took {R} down with the ship: **-{A}**.', '🐎 {R} bet on the wrong horse. {P} limped home: **-{A}**.', '🙈 {R} backed {P} for {N} (**-{A}**) and would like to stop talking about it.'],
  fadeLost: ['🔥 {R} faded {P} and got cooked: **-{A}**.', '🐍 {R} bet against {P}. {P} had other plans: **-{A}**.', '😤 {P} made {R} regret that fade: **-{A}**.', '🧊 {R}\'s fade on {P} melted: **-{A}**.'],
  even: ['🤷 {R} {V} {P} for {N} and broke even.']
};
const pickOne = a => a[randomInt(0, a.length)];
const fillLine = (t, v) => t.replaceAll('{R}', `**${v.r}**`).replaceAll('{P}', `**${v.p}**`).replaceAll('{A}', v.a || '').replaceAll('{N}', v.n ? `${v.n} hand${v.n === 1 ? '' : 's'}` : '').replaceAll('{T}', v.t || '').replaceAll('{V}', v.v || 'rode');
/** The #casino line for a finished ride (r = ride, profit, tip). */
export function endLine(r, profit, tip) {
  const v = { r: r.nm, p: r.pn, n: r.n, a: money(Math.abs(profit)), t: money(tip), v: r.d ? 'faded' : 'rode' };
  if (profit > 0 && !r.d) { const [m, tp] = pickOne(RIDE_LINES.backWon); return fillLine(m + (tip >= 0.01 ? tp : ''), v); }
  return fillLine(pickOne(profit > 0 ? RIDE_LINES.fadeWon : profit < 0 ? RIDE_LINES[r.d ? 'fadeLost' : 'backLost'] : RIDE_LINES.even), v) + (r.f && profit < 0 ? ' 🎟 Free ride, so it cost nothing.' : '');
}
const pairs = a => { const o = []; for (let k = 0; k < (a || []).length; k += 2) { try { o.push([a[k], JSON.parse(a[k + 1])]); } catch (e) {} } return o; };
export const freeKey = () => FREE_KEY;   // Jan 1 2027 (Renato): one standing free ride, not one a week. rd:free:open = who has theirs out right now
const luckKey = (now = Date.now()) => 'rd:lk:' + new Date(lastReset(now)).toISOString().slice(0, 10);
const DONE_KEEP = 30 * 86400;
export const PD_KEEP = 20;   // rd:pd:<player> = the last 20 finished rides ON that player (who, back/fade, amount, start, end, profit), for their own Board chart

// +1 luck for ARGV[1] unless they already got ARGV[2] from rides today (KEYS[1] = rd:lk:<day>). Returns 1 when it landed.
const LUCK = "local c=redis.call('HINCRBY',KEYS[1],ARGV[1],1) redis.call('EXPIRE',KEYS[1],172800) if c>tonumber(ARGV[2]) then redis.call('HINCRBY',KEYS[1],ARGV[1],-1) return 0 end redis.call('HINCRBY','lk',ARGV[1],1) return 1";
const luckCmd = id => ['EVAL', LUCK, 1, luckKey(), id, RIDE.luckDay];

/** House books + rakeback for a finished ride: the rider's net and what they had riding. */
export function bookCmds(rid, net, wager) {
  const wk = weekKey(), out = [];
  if (net) out.push(['HINCRBYFLOAT', 'rb:wk:' + wk, rid, net], ...expOnce('rb:wk:' + wk, KEEP_WEEKS));
  if (wager) out.push(['HINCRBYFLOAT', 'rb:vol:' + wk, rid, wager], ...expOnce('rb:vol:' + wk, KEEP_WEEKS));
  if (net) out.push(['HINCRBYFLOAT', 'hs:wk:' + wk, 'riding', -net], ...expOnce('hs:wk:' + wk, KEEP_WEEKS), ['HINCRBYFLOAT', 'hs:all', 'riding', -net]);
  return out;
}
const houseLine = (f, cost) => { const wk = weekKey(); return [['HINCRBYFLOAT', 'hs:wk:' + wk, f, -cost], ...expOnce('hs:wk:' + wk, KEEP_WEEKS), ['HINCRBYFLOAT', 'hs:all', f, -cost]]; };

/** Ends one ride: chips back, tip, books, titles, luck rolls, the lobby's finished list, and a #casino line if it won.
 *  why = 'idle' | 'hands' | 'out' | 'stop'. Returns what the rider sees: { pn, n, profit, back, tip, luck, why }. */
async function finish(pid, rid, r, why, quiet = false) {
  const profit = r2(r.l - r.a), back = r.f ? Math.max(0, profit) : r2(Math.max(0, r.l)), tip = profit > 0 && !r.d ? r2(profit * RIDE.tip) : 0;
  const rolls = r.n >= RIDE.luckHands ? [randomInt(0, 100) < RIDE.luck, randomInt(0, 100) < RIDE.luck] : [false, false];
  const cmds = [['HDEL', 'rd:on:' + pid, rid], ['SREM', 'rd:my:' + rid, pid]];
  if (back > 0) cmds.push(['HINCRBYFLOAT', 'bj:bal', rid, back]);
  if (r.v && !r.f) cmds.push(['HINCRBYFLOAT', 'rd:held', rid, -r2(Math.max(0, r.l))]);
  if (r.n > 0 && profit > 0) { const qk = (r.d ? 'sk:qf:' : 'sk:qw:') + quarterOf(); cmds.push(['HINCRBYFLOAT', qk, rid, profit], ['EXPIRE', qk, QKEEP]); }   // top backer / fader of the quarter
  if (tip > 0) cmds.push(['HINCRBYFLOAT', 'bj:bal', pid, tip], ...houseLine('ride tip', tip));
  if (r.n > 0) {
    cmds.push(...bookCmds(rid, r.f ? Math.max(0, profit) : profit, r.f ? 0 : r2(r.w)), ['HINCRBY', 'ac:n:' + rid, r.d ? 'fades' : 'rides', 1]);
    if (!r.f) cmds.push(...fundCmds('rides', -profit, 1));   // the House Fund sits on the other side of paid rides (_fund.js)
    if (profit > 0) cmds.push(['HINCRBYFLOAT', 'ac:n:' + rid, r.d ? 'fadewon' : 'ridewon', profit]);
    if (r.c) cmds.push(['HSET', 'ac:n:' + rid, r.d ? 'jinx' : 'coattails', 1]);   // a 10-hand win run: backer = they won 10 straight, fader = they lost 10 straight
    cmds.push(['SADD', 'ac:dirty', rid]);
  }
  cmds.push(...freeBack(rid, r));   // the standing free ride comes back the moment this one ends
  if (profit > 0) cmds.push(['LPUSH', 'cas:feed', JSON.stringify({ id: rid, name: r.nm, game: 'riding', why: `${r.d ? 'faded' : 'rode'} ${r.pn} · ${r.n} hand${r.n === 1 ? '' : 's'}`, net: profit, src: 'site', at: Date.now() })], ['LTRIM', 'cas:feed', 0, FEED_KEEP - 1]);
  const luckAt = cmds.length;
  if (rolls[0]) cmds.push(luckCmd(rid));
  if (rolls[1] && !r.d) cmds.push(luckCmd(pid));
  const out = await kv(...cmds);
  const luck = rolls[0] ? +out[luckAt] || 0 : 0;
  if (r.f && r.cp && !(r.n > 0)) await giveBack(rid, r).catch(e => console.error('coupon back', e));   // a desk coupon that never saw a hand comes back
  const seen = { pid, pn: r.pn, d: r.d ? 1 : 0, a: r.a, st: r.s, n: r.n, profit: r.n ? profit : 0, back, tip, luck, why, f: r.f ? 1 : 0, at: Date.now() };
  const onMe = r.n > 0 ? [['LPUSH', 'rd:pd:' + pid, JSON.stringify({ id: rid, n: r.nm, d: r.d ? 1 : 0, a: r.a, st: r.s, at: seen.at, profit: seen.profit })], ['LTRIM', 'rd:pd:' + pid, 0, PD_KEEP - 1], ['EXPIRE', 'rd:pd:' + pid, DONE_KEEP]] : [];   // the player's own chart shows who rode them (Board)
  await kv(['LPUSH', 'rd:done:' + rid, JSON.stringify(seen)], ['LTRIM', 'rd:done:' + rid, 0, 4], ['EXPIRE', 'rd:done:' + rid, DONE_KEEP], ...onMe).catch(() => {});
  if (r.n > 0 && !quiet) say(endLine(r, profit, tip));
  return seen;
}

/** kv() hook: a ridden player's hand just finished. raw = HGETALL rd:on:<pid>; info = { game, m (main net), b (main bet), t (throw), o (baccarat Tie: no fades), jp (jackpot won this hand) }. */
async function onHand(pid, raw, info) {
  const now = Date.now(), riders = pairs(raw), cmds = [], ends = [], posts = [];
  if ((raw || []).some((v, k) => !(k % 2) && v === MARK)) await checkPairs(pid).catch(e => console.error('pair hook', e));   // in a pair (_pairs.js)
  if (!riders.length) return;
  let due = Infinity;
  for (const [rid, r] of riders) {
    if (now >= endAt(r)) { ends.push([rid, r, endWhy(r, now)]); continue; }   // their session had already ended / they skipped a week
    const counts = RIDE.games.has(info.game) && !info.t && info.b >= STOCK.min && !(r.d && info.o);
    if (counts) {
      const per = Math.min(+r.p, info.b, r.f ? +r.p : +r.l);
      // a jackpot hand counts as a RIDE.cap (4x) win for backers and a 4x loss for faders (Renato, Dec 11 2026; replaced the 10% split)
      const x = info.jp > 0 ? (r.d ? -RIDE.cap : RIDE.cap) : (r.d ? -1 : 1) * (Math.max(-RIDE.cap, Math.min(RIDE.cap, info.m / info.b)) + (info.o ? RIDE.edge.tie : RIDE.edge[info.game] || 0) + STOCK.skew);
      let net = r2(per * x * (r.d && x > 0 ? 1 - RIDE.fee : 1));
      if (net < -r.l) net = -r2(r.l);
      if (r.v && !r.f && net) cmds.push(['HINCRBYFLOAT', 'rd:held', rid, net]);
      if (info.jp > 0 && !r.d) { r.jp = r2((+r.jp || 0) + net); cmds.push(['HSET', 'ac:n:' + rid, 'glazer', 1], ['SADD', 'ac:dirty', rid]); posts.push(`**${r.nm}** +${money(net)}`); }
      r.l = r2(r.l + net); r.n = (+r.n || 0) + 1; r.w = r2((+r.w || 0) + per); r.g = info.game;
      const raw = info.jp > 0 ? 1 : Math.sign(info.m) * (r.d ? -1 : 1);   // win runs go by the real result (a push isn't a win)
      r.k = raw > 0 ? (+r.k || 0) + 1 : raw < 0 ? 0 : +r.k || 0;
      if (r.k >= 10) r.c = 1;
    }
    r.t = now;
    const net = r2(r.l - r.a), mx = maxOf(r);
    if (r.tp && net >= r.tp) ends.push([rid, r, 'tp']);
    else if (r.sl && net <= -r.sl) ends.push([rid, r, 'sl']);
    else if (mx && r.n >= mx) ends.push([rid, r, 'hands']);
    else if (r.l <= 0.004) ends.push([rid, r, 'out']);
    else { cmds.push(['HSET', 'rd:on:' + pid, rid, JSON.stringify(r)]); due = Math.min(due, endAt(r)); }
  }
  cmds.push(due < Infinity ? ['ZADD', 'rd:act', due, pid] : ['ZREM', 'rd:act', pid]);
  await kv(...cmds);
  for (const [rid, r, why] of ends) await finish(pid, rid, r, why).catch(e => console.error('ride finish', e));
  if (posts.length) say(`💥 **${riders[0][1].pn}** hit the jackpot: a ${RIDE.cap}x win for everyone backing them. ${posts.join(', ')}`);
}
kvHooks.onRide = onHand;

/** Starts a ride: me = { id, name }, pid = the player, amt = $5-$500 or 'free', fade = bet against them.
 *  opt (the Board's Advanced ticket) = { per: 5|10|20|50 (% a hand), dur: 'gtc' (no end) | 's' (this session) | 10|20|40 hands, tp, sl };
 *  left out = a Quick pick: 10% a hand, no end. { ok, per, riders, free, fade } or { err }. */
export async function startRide(me, pid, amt, fade = false, opt = {}) {
  pid = String(pid || '').replace(/\D/g, '');
  if (!pid) return { err: 'Who do you want to back?' };
  if (pid === me.id) return { err: "You can't back yourself. Get someone else to ride you." };
  fade = !!fade;
  if (fade && amt === 'free') return { err: 'The free ride is for backing. Pick an amount to fade.' };
  const free = amt === 'free';
  amt = free ? RIDE.free : +amt;   // a free ride's real amount comes from its coupon (below)
  if (!free && !(amt >= RIDE.lo && amt <= RIDE.hi)) return { err: `Pick ${money(RIDE.lo)} to ${money(RIDE.hi)}.` };
  amt = free ? amt : r2(amt);
  if (free) opt = {};   // a free ride is a Quick ride: no end, no take profit / stop loss (it's locked, see RIDE.lock)
  const pct = RIDE.pers.includes(+opt.per) ? +opt.per : RIDE.part * 1, dur = RIDE.durs.includes(opt.dur) ? opt.dur : RIDE.durs.includes(+opt.dur) ? +opt.dur : 'gtc';
  const tp = Math.min(100000, Math.max(0, r2(+opt.tp || 0))), sl = Math.min(100000, Math.max(0, r2(+opt.sl || 0)));
  const [mine, already, name] = await kv(['SCARD', 'rd:my:' + me.id], ['HEXISTS', 'rd:on:' + pid, me.id], ['HGET', 'bj:name', pid]);
  if (!name) return { err: "That player hasn't played at the casino yet." };
  if (+already) return { err: `You already have a ride on ${name}.` };
  if (+mine >= RIDE.max) return { err: `You can ride ${RIDE.max} people at once. Stop one first.` };
  const fw = freeKey();
  let cp = null;
  if (free) { cp = await takeCoupon(me.id, fw, RIDE.free); if (!cp) return { err: "Your free ride is already out. You get it back as soon as that one closes." }; amt = cp.a; }   // weekly first, then desk coupons (_coupons.js)
  else { const took = await takeChips(me.id, amt); if (took.short) return { err: took.had === null ? "You don't have any chips yet. Use /daily to get some free." : `You only have ${money(took.had)}.` }; }
  const now = Date.now(), r = { v: 2, a: amt, l: amt, p: free ? r2(amt / RIDE.part) : Math.max(RIDE.minPer, r2(amt * pct / 100)), n: 0, f: free ? 1 : 0, ...(free ? (cp.cp ? { cp: cp.cp } : { fw }) : {}), s: now, t: now, w: 0, k: 0, nm: me.name, pn: name, ...(fade ? { d: 1 } : {}),
    mx: typeof dur === 'number' ? dur : 0, ses: dur === 's' ? 1 : 0, ...(tp ? { tp } : {}), ...(sl ? { sl } : {}) };
  const bk = 'rd:bk:' + luckKey(now).slice(6), pair = me.id + ':' + pid;   // who backed whom today (Snake)
  const qb = 'sk:qb:' + quarterOf(now);   // most backed this quarter (backs only)
  const [, , , raw, snake] = await kv(['HSET', 'rd:on:' + pid, me.id, JSON.stringify(r)], ['SADD', 'rd:my:' + me.id, pid], ['ZADD', 'rd:act', 'LT', endAt(r), pid], ['HGETALL', 'rd:on:' + pid],
    fade ? ['SISMEMBER', bk, pair] : ['SADD', bk, pair], ...(fade ? [] : [['EXPIRE', bk, 2 * 86400], ['HINCRBYFLOAT', qb, pid, amt], ['EXPIRE', qb, QKEEP]]), ...(free ? [] : [['HINCRBYFLOAT', 'rd:held', me.id, amt]]));
  const all = pairs(raw), n = all.filter(([, x]) => !x.d).length, faders = all.filter(([, x]) => x.d).map(([id]) => id);
  const acc = [];
  if (!fade && n >= 5) acc.push(['HSET', 'ac:n:' + pid, 'hype', 1], ['SADD', 'ac:dirty', pid]);   // Hype Man: 5 riding you at once
  if (fade && +snake) acc.push(['HSET', 'ac:n:' + me.id, 'snake', 1], ['SADD', 'ac:dirty', me.id]);   // Snake: fade someone you backed today
  if (fade && faders.length >= 3) for (const f of faders) acc.push(['HSET', 'ac:n:' + f, 'bear', 1], ['SADD', 'ac:dirty', f]);   // Bear Market: 3 fading one player
  if (acc.length) await kv(...acc).catch(() => {});
  say(fillLine(pickOne(RIDE_LINES[fade ? 'fade' : free ? 'free' : 'back']), { r: me.name, p: name, a: money(amt) }) + (!fade && n > 1 ? ` · ${n} backing now` : ''));
  return { ok: true, per: r.p, riders: n, free, fade, name, amt };
}

/** A free ride that has seen a hand can't be stopped until RIDE.lock after it started (0 = not locked). */
export const lockedUntil = r => r.f && r.n > 0 ? (+r.s || 0) + RIDE.lock : 0;
const untilText = ms => { const h = Math.ceil(ms / 3600e3); return h > 48 ? Math.ceil(h / 24) + ' days' : h > 1 ? h + ' hours' : 'under an hour'; };
/** The rider stops a ride now. { done } or { err }. */
export async function stopRide(me, pid) {
  pid = String(pid || '').replace(/\D/g, '');
  const [raw] = await kv(['HGET', 'rd:on:' + pid, me.id]);
  if (!raw) { await kv(['SREM', 'rd:my:' + me.id, pid]).catch(() => {}); return { err: "That ride already ended." }; }
  const r = JSON.parse(raw), lk = lockedUntil(r);
  if (lk > Date.now()) return { err: `🔒 Free rides run 7 days and close by themselves. This one pays out in ${untilText(lk - Date.now())}.`, lock: 1 };
  return { done: await finish(pid, me.id, r, 'stop') };
}

/** Edits your ride on pid (Dec 17 2026, see _edit.js): o.op add (chips, keeps the % per hand) | take (chips back now, the rest keeps riding) |
 *  per (5/10/20/50% a hand) | stop (tp / sl). { ok, msg } or { err }. Compare-and-set on rd:on:<pid>; onHand writes the whole ride JSON each hand
 *  from what it read at the start of the hand, so when the player is mid-session we look again a moment later and put the edit back on top if a
 *  hand wrote over it (a, p, tp, sl are the edit's; chips left move by the same amount). */
export async function editRide(me, pid, o) {
  pid = String(pid || '').replace(/\D/g, '');
  const key = 'rd:on:' + pid, [raw] = await kv(['HGET', key, me.id]);
  if (!raw) return { err: 'That ride already ended.' };
  const r = JSON.parse(raw);
  if (r.f) return { err: "Free rides are locked for 7 days and can't be changed." };
  if (!r.v) return { err: 'This older ride can only be closed.' };
  const pct = r.p / (r.a || 1), n = { ...r };
  let cost = 0, pay = 0, net = 0, msg = '';
  if (o.op === 'add') {
    const x = o.x;
    if (!(x >= EDIT.min)) return { err: `Add at least ${money(EDIT.min)}.` };
    if (r.l + x > RIDE.hi + 0.001) return { err: `A ride holds ${money(RIDE.hi)} at most: you can add ${money(Math.max(0, RIDE.hi - r.l))}.` };
    Object.assign(n, { a: r2(r.a + x), l: r2(r.l + x), ad: noteAdd(r, x) }); n.p = Math.max(RIDE.minPer, r2(n.a * pct)); cost = x;
    msg = `Added ${money(x)} to your ${r.d ? 'fade' : 'ride'} on ${r.pn}: ${money(n.p)} a hand now.`;
  } else if (o.op === 'take') {
    const y = o.half ? r2(r.l / 2) : Math.min(o.x, r.l);
    if (!(y > 0)) return { err: 'Pick how much to take off.' };
    if (y >= r.l - 0.001) return { err: 'That is all of it: use Close.' };
    if (r.l - y < EDIT.min) return { err: `Keep at least ${money(EDIT.min)} in, or close it.` };
    const part = r2(r.a * y / r.l);
    Object.assign(n, { a: r2(r.a - part), l: r2(r.l - y) }); n.p = Math.max(RIDE.minPer, r2(n.a * pct)); pay = y; net = r2(y - part);
    msg = `${money(y)} back in your chips. ${money(n.l)} still riding on ${r.pn}.`;
  } else if (o.op === 'per') {
    if (!RIDE.pers.includes(o.per)) return { err: 'Pick a share per hand.' };
    n.p = Math.max(RIDE.minPer, r2(r.a * o.per / 100));
    if (n.p === r.p) return { err: `It already rides ${money(r.p)} a hand.` };
    msg = `Now ${money(n.p)} a hand on ${r.pn}.`;
  } else if (o.op === 'stop') {
    if (o.tp) n.tp = o.tp; else delete n.tp; if (o.sl) n.sl = o.sl; else delete n.sl;
    msg = `Auto-stop ${n.tp || n.sl ? [n.tp ? `+${money(n.tp)}` : '', n.sl ? `-${money(n.sl)}` : ''].filter(Boolean).join(' / ') : 'off'}.`;
  } else return { err: 'Nothing to change.' };
  if (cost) { const took = await takeChips(me.id, cost); if (took.short) return { err: took.had === null ? "You don't have any chips yet." : `You only have ${money(took.had)}.` }; }
  const [ok] = await kv(['EVAL', CAS, 1, key, me.id, raw, JSON.stringify(n)]);
  if (!+ok) { if (cost) await kv(['HINCRBYFLOAT', 'bj:bal', me.id, cost]); return { err: `${r.pn} just played a hand. Try again.` }; }
  const cmds = [];
  if (cost) cmds.push(['HINCRBYFLOAT', 'rd:held', me.id, cost]);
  if (pay) cmds.push(['HINCRBYFLOAT', 'rd:held', me.id, -pay], ['HINCRBYFLOAT', 'bj:bal', me.id, pay], ...bookCmds(me.id, net, 0), ...fundCmds('rides', -net));
  if (cmds.length) await kv(...cmds);
  if (Date.now() - (+r.t || 0) < 2 * 60e3) await reapply(key, me.id, r, n).catch(e => console.error('ride edit recheck', e));
  return { ok: true, msg };
}
/** A hand that started before the edit may have written its own copy of the ride over it: put the edit back on top (up to 3 tries). */
async function reapply(key, rid, was, n) {
  const dl = r2(n.l - was.l), mine = ['a', 'p', 'tp', 'sl', 'ad'];
  for (let i = 0; i < 3; i++) {
    await new Promise(res => setTimeout(res, 700));
    const [raw] = await kv(['HGET', key, rid]);
    if (!raw) return;   // closed meanwhile
    const cur = JSON.parse(raw);
    if (mine.every(k => JSON.stringify(cur[k]) === JSON.stringify(n[k]))) return;   // the edit is there
    const fix = { ...cur, l: r2((+cur.l || 0) + dl) };
    for (const k of mine) { if (n[k] === undefined) delete fix[k]; else fix[k] = n[k]; }
    const [ok] = await kv(['EVAL', CAS, 1, key, rid, raw, JSON.stringify(fix)]);
    if (+ok) return;
  }
}

/** The 5-minute scheduler: ends rides whose player stopped playing (RIDE.idle for session rides, RIDE.week for no-end ones), and runs the
 *  quarter close once a new quarter starts. One pipeline (2 commands) when nothing is waiting. */
// Dec 12 2026 (halves this check's Redis commands): sk:q is read only until this instance has seen it match the current quarter, and the
// table sweep runs in every fifth 5-minute slot by the clock (~every 25 minutes) instead of a SET NX lock each time.
let qSeen = '';
let freeSeeded = false;
/** One time (Jan 1 2027, the standing free ride): anyone with a free ride, pair or team ride still open from the old weekly coupon
 *  goes into rd:free:open, so they can't open a second one before it closes. rd:free:v2 = done. */
async function seedFree() {
  freeSeeded = true;
  const [got] = await kv(['SET', 'rd:free:v2', '1', 'NX']);
  if (!got) return;
  const [act, pr, bvr] = await kv(['ZRANGE', 'rd:act', 0, -1], ['HGETALL', 'pr:on'], ['HGETALL', 'bvr:on']);
  const ids = new Set();
  const raws = act && act.length ? await kv(...act.map(pid => ['HGETALL', 'rd:on:' + pid])) : [];
  for (const raw of raws) for (const [rid, r] of pairs(raw)) if (r && r.f && !r.cp) ids.add(rid);
  for (const [field, r] of pairs(pr)) if (r && r.f && !r.cp) ids.add(String(field).split('|')[0]);
  for (const [id, r] of pairs(bvr)) if (r && r.f && !r.cp) ids.add(id);
  if (ids.size) await kv(['SADD', FREE_KEY, ...ids], ['EXPIRE', FREE_KEY, 60 * 86400]);
}
export async function sweepRides(now = Date.now()) {
  const dv = await maybeDividend(now).catch(e => { console.error('dividend', e); return null; });   // daily dividend (_dividend.js): only in the hour after the reset
  await snapBets(now).catch(e => console.error('bets by day', e));      // bets by day for /house (_team.js): same hour, once
  await snapFlow(now).catch(e => console.error('money flow', e));      // money flow by day for /money (_money.js): same hour, once
  // ONE "☀ Today @ The Study" post in #casino (_hustle.js): the dividend line + today's Side Hustle, same hour, once (Dec 15 2026, Renato)
  const sent = await maybeHustlePost(now, dv && dv.line).catch(e => { console.error('daily post', e); return true; });
  if (dv && dv.line && !sent) await postCasino({ content: '☀ **Today @ The Study**\n' + dv.line, allowed_mentions: { parse: [] } }).catch(e => console.error('dividend post', e));
  const q = quarterOf(now), askQ = qSeen !== q;
  const [due, ses, cur] = await kv(['ZRANGEBYSCORE', 'rd:act', '-inf', now, 'LIMIT', 0, 20], ['HGET', 'ix:trg', 'ses'], ...(askQ ? [['GET', 'sk:q']] : []));
  const tbl = Math.floor(now / 300e3) % 5 === 0;
  if (askQ) {
    if (!cur) await kv(['SET', 'sk:q', q]);
    else if (cur !== q) { const [got] = await kv(['SET', 'sk:qlock:' + q, '1', 'NX', 'EX', 3600]); if (got) return closeQuarter(cur, q); }
    else qSeen = q;
  }
  if (tbl || +ses) await sweepTables(now).catch(e => console.error('table sweep', e));   // Tables (_tables.js): ~every 25 minutes
  if (tbl) await sweepPairs(now).catch(e => console.error('pair sweep', e));             // Pairs (_pairs.js): same ~25 minutes
  await eventDaily(now).catch(e => console.error('event daily', e));                      // weekly events (_events.js): the daily check, hour after the reset
  if (tbl) await rollEvents(now).catch(e => console.error('event roll', e));             // weekly events: Monday payout + draw (fallback for the cron)
  if (tbl) await tagNews(now).catch(e => console.error('tag news', e));                 // Tag the Floor: walls that changed hands, one batched #casino post
  if (tbl) await eventLuck(now).catch(e => console.error('event luck', e));             // Event player +1 luck: 10+ $5+ hands in this week's event
  if (tbl) await sweepTeams(now).catch(e => console.error('team sweep', e));             // Blue vs Red (_bluered.js): rugs
  if (tbl && now - weekStart(now) < 2 * 864e5) await fundWeek(now).catch(e => console.error('fund week', e));   // House Fund (_fund.js): fallback for the Monday close
  if (tbl) await fundTick(now).catch(e => console.error('fund tick', e));   // House Fund price point for the chart, every 2 hours
  if (tbl && !freeSeeded) await seedFree().catch(e => console.error('free seed', e));   // once: who already has the old weekly free ride out
  let ended = 0;
  for (const pid of due || []) {
    const [raw] = await kv(['HGETALL', 'rd:on:' + pid]);
    let next = Infinity;
    for (const [rid, r] of pairs(raw)) {
      if (now >= endAt(r)) { await finish(pid, rid, r, endWhy(r, now)).catch(e => console.error('ride sweep', e)); ended++; }
      else next = Math.min(next, endAt(r));
    }
    await kv(next < Infinity ? ['ZADD', 'rd:act', next, pid] : ['ZREM', 'rd:act', pid]);
  }
  return ended;
}

const qName = q => { const [y, n] = String(q).split('-'); return n + ' ' + y; };
const px = lp => { const v = 100 * Math.exp(+lp || 0); return v.toFixed(v < 10 ? 3 : 2); };
const chg = lp => { const c = (Math.exp(+lp || 0) - 1) * 100; return (c >= 0 ? '+' : '') + c.toFixed(1) + '%'; };
/** Quarter close (once, from sweepRides): every open ride settles quietly, then one #casino recap. Prices start over by themselves
 *  (the price keys carry the quarter). Returns how many rides it settled. */
export async function closeQuarter(old, q) {
  const [pids] = await kv(['ZRANGE', 'rd:act', 0, -1]);
  let ended = 0;
  for (const pid of pids || []) {
    const [raw] = await kv(['HGETALL', 'rd:on:' + pid]);
    for (const [rid, r] of pairs(raw)) { await finish(pid, rid, r, 'q', true).catch(e => console.error('quarter close', e)); ended++; }
    await kv(['ZREM', 'rd:act', pid]);
  }
  const [lpRaw, wRaw, fRaw, bRaw, names] = await kv(['HGETALL', 'sk:lp:' + old], ['HGETALL', 'sk:qw:' + old], ['HGETALL', 'sk:qf:' + old], ['HGETALL', 'sk:qb:' + old], ['HGETALL', 'bj:name']);
  const obj = a => { const o = []; for (let k = 0; k < (a || []).length; k += 2) o.push([a[k], +a[k + 1] || 0]); return o.sort((x, y) => y[1] - x[1]); };
  const nm = {}; for (let k = 0; k < (names || []).length; k += 2) nm[names[k]] = names[k + 1];
  const who = id => `**${String(nm[id] || 'Someone').replace(/[*_~`|]/g, '')}**`;
  const lp = obj(lpRaw), w = obj(wRaw), f = obj(fRaw), b = obj(bRaw), lines = [];
  const tline = await closeTables(old).catch(e => { console.error('table close', e); return ''; });   // table rides settle at the old quarter's last price
  ended += await closePairs(old).catch(e => { console.error('pair close', e); return 0; });   // pairs too (_pairs.js)
  if (lp.length) lines.push(`🏆 Stock of the quarter: ${who(lp[0][0])} ${px(lp[0][1])} (${chg(lp[0][1])})`);
  if (lp.length > 1) lines.push(`📉 Rough quarter: ${who(lp[lp.length - 1][0])} ${px(lp[lp.length - 1][1])} (${chg(lp[lp.length - 1][1])})`);
  if (w.length) lines.push(`🎯 Top backer: ${who(w[0][0])} +${money(w[0][1])}`);
  if (f.length) lines.push(`🔻 Top fader: ${who(f[0][0])} +${money(f[0][1])}`);
  if (b.length) lines.push(`💸 Most backed: ${who(b[0][0])} (${money(b[0][1])} ridden this quarter)`);
  if (tline) lines.push(tline);
  await kv(['SET', 'sk:q', q]);
  if (lines.length || ended) await say(`📈 **${qName(old)} quarter close**\n${lines.join('\n')}${lines.length ? '\n' : ''}Every ride has been settled. All stocks are back to 100.00. Good luck in ${qName(q)}.`);
  return ended;
}

/** The lobby's Riding card: { rides: [{ pid, pn, a, l, p, n, f, jp, net }], free (free ride ready), done (no luck counter or cap: Renato), max, amts }. */
export async function myRides(id) {
  const [my, freeUsed, doneRaw, cpRaw] = await kv(['SMEMBERS', 'rd:my:' + id], ['SISMEMBER', freeKey(), id], ['LRANGE', 'rd:done:' + id, 0, 4], ['HGET', 'cp', id]);
  const fr = nextFree(freeUsed, cpRaw, RIDE.free);
  const pids = my || [], raws = pids.length ? await kv(...pids.map(p => ['HGET', 'rd:on:' + p, id])) : [];
  const rides = [];
  pids.forEach((pid, k) => { if (!raws[k]) return; try { const r = JSON.parse(raws[k]); rides.push({ pid, pn: r.pn, d: r.d ? 1 : 0, a: r.a, l: r.l, p: r.p, n: r.n, f: r.f, jp: r.jp || 0, net: r2(r.l - r.a), t: r.t, s: r.s,
    mx: maxOf(r), ses: isSes(r) ? 1 : 0, tp: r.tp || 0, sl: r.sl || 0, closes: endAt(r), lk: lockedUntil(r) }); } catch (e) {} });
  const done = (doneRaw || []).map(x => { try { return JSON.parse(x); } catch (e) { return null; } }).filter(Boolean);
  const held = r2(rides.filter(x => !x.f).reduce((t, x) => t + Math.max(0, +x.l || 0), 0));   // "in rides": counts toward the chip leaders
  return { rides, free: fr.amt, freeN: fr.n, done, held, max: RIDE.max, amts: RIDE.amts, hands: RIDE.hands, fee: RIDE.fee, lo: RIDE.lo, hi: RIDE.hi, pers: RIDE.pers };
}

// ---------- Discord buttons: rd:pick:<player> (the picker, private), rd:go:<player>:<amt|free>[:f], rd:stop:<player> ----------
const eph = (content, components = []) => ({ type: 4, data: { content, flags: 64, components, allowed_mentions: { parse: [] } } });
const upd = (content, components = []) => ({ type: 7, data: { content, components, allowed_mentions: { parse: [] } } });
const stopRow = (pid, free = false) => [{ type: 1, components: [{ type: 2, style: 4, label: 'Stop', custom_id: `rd:stop:${pid}` }, { type: 2, style: 2, label: 'Refresh', custom_id: `rd:ref:${pid}` }] }, ...(free ? [] : [editRow('rd', pid)])];
/** Your ride on pid, private: chips left, per hand, net + Stop / Refresh / edit buttons. null = none. */
async function rideView(me, pid) {
  const [raw] = await kv(['HGET', 'rd:on:' + pid, me.id]);
  if (!raw) return null;
  const r = JSON.parse(raw), net = r2(r.l - r.a), lk = lockedUntil(r);
  const extra = [r.tp ? `take profit +${money(r.tp)}` : '', r.sl ? `stop loss -${money(r.sl)}` : ''].filter(Boolean).join(' · ');
  return { r, content: `${r.d ? '🔻 Fading' : '🎯 Backing'} **${r.pn}**${r.f ? ' (free ride)' : ''} · ${net > 0 ? '+' : net < 0 ? '-' : ''}${money(Math.abs(net))}\n${money(r.l)} left · ${money(r.p)} a hand · ${r.n || 0} hand${r.n === 1 ? '' : 's'}${extra ? ' · ' + extra : ''}${lk > Date.now() ? `\n🔒 Locked · pays out by itself <t:${Math.floor(lk / 1000)}:D>` : ''}`,
    components: stopRow(pid, !!r.f) };
}
/** me = { id, name } of whoever pressed. Returns the interaction response body. */
export async function rideButton(me, customId, box = null) {
  const [, act, pid, amt, side] = String(customId).split(':');
  if (act === 'ed' || act === 'edm' || act === 'eds') {   // edit your ride (_edit.js)
    const e = editId(customId), v0 = await rideView(me, e.key);
    if (!v0) return upd('That ride already ended.');
    if (act === 'edm') return editModal('rd', e.key, v0.r, 'ride', `${v0.r.d ? 'Fading' : 'Backing'} ${v0.r.pn}`);
    const fn = o => editRide(me, e.key, o);
    const r = act === 'ed' ? await fn(editOpts({ op: e.op, x: e.x })) : await applyBox(boxFields(box), v0.r, fn);
    const v = await rideView(me, e.key);
    return v ? upd(`${r.err ? '⚠️ ' + r.err : '✅ ' + r.msg}\n\n${v.content}`, v.components) : upd(r.err || r.msg);
  }
  if (act === 'ref') { const v = await rideView(me, pid); return v ? upd(v.content, v.components) : upd('That ride already ended.'); }
  if (act === 'pick') {
    if (pid === me.id) return eph("That's you. Someone else has to tap Back to ride your hands.");
    const [name, freeUsed, already, cpRaw] = await kv(['HGET', 'bj:name', pid], ['SISMEMBER', freeKey(), me.id], ['HEXISTS', 'rd:on:' + pid, me.id], ['HGET', 'cp', me.id]);
    const fr = nextFree(freeUsed, cpRaw, RIDE.free);
    const nm = name || 'them';
    if (+already) { const v = await rideView(me, pid); if (v) return eph(v.content, v.components); }
    const btn = (label, v, style = 2, f = '') => ({ type: 2, style, label, custom_id: `rd:go:${pid}:${v}${f}` });
    const amts = f => RIDE.amts.map(a => btn(money(a).replace('.00', ''), a, f ? 4 : a === 25 ? 1 : 2, f));
    return eph(`🎯 **Ride ${nm}?** A tenth of your pick goes on each of ${nm}'s hands until you press Stop (it closes by itself if ${nm} skips 7 days). More options on the Board: <https://www.thepoker.study/board>\n**Back** = same result as their main bet, ${nm} gets 5% of what you win.\n**Fade** = the opposite result, winning hands pay ${Math.round((1 - RIDE.fee) * 100)}%.`,
      [{ type: 1, components: [{ type: 2, style: 2, label: 'Back', custom_id: `rd:x:${pid}:b`, disabled: true }, ...amts('')] },
       { type: 1, components: [{ type: 2, style: 2, label: 'Fade', custom_id: `rd:x:${pid}:f`, disabled: true }, ...amts(':f')] },
       ...(fr.amt ? [{ type: 1, components: [btn(`🎟 Free ${money(fr.amt).replace('.00', '')} back (pays out in 7 days)`, 'free', 3)] }] : [])]);
  }
  if (act === 'go') {
    const fade = side === 'f', r = await startRide(me, pid, amt === 'free' ? 'free' : +amt, fade);
    if (r.err) return upd(r.err);
    return upd(fade ? `🔻 You're fading **${r.name}**: ${money(r.per)} against each of their hands, up to ${money(r.amt)}. \nIt runs until you press Stop, or closes by itself if ${r.name} skips 7 days.`
      : `🎯 You're backing **${r.name}**${r.free ? ' on the house (free ride)' : ''}: ${money(r.per)} on each of their hands, up to ${money(r.amt)}. ${r.riders > 1 ? `${r.riders} people backing ${r.name} now.` : ''}\n${r.free ? `Free rides are locked: it runs 7 days and pays out by itself (sooner if the ${money(r.amt).replace('.00', '')} is used up).` : `It runs until you press Stop, or closes by itself if ${r.name} skips 7 days.`} Follow it on the Board: <https://www.thepoker.study/board>`, stopRow(pid, r.free));
  }
  if (act === 'stop') {
    const r = await stopRide(me, pid);
    if (r.err) return r.lock ? eph(r.err) : upd(r.err);   // a locked free ride keeps its message + Stop button
    const d = r.done;
    return upd(`${d.d ? '🔻 Stopped fading' : '🎯 Stopped backing'} **${d.pn}** after ${d.n} hand${d.n === 1 ? '' : 's'}: ${d.profit > 0 ? `won **+${money(d.profit)}**` : d.profit < 0 ? `down ${money(-d.profit)}${d.f ? ' (on the house)' : ''}` : 'even'}. ${money(d.back)} back in your chips.${d.luck ? '\n🎲 +1 luck from riding: it goes on your next pay envelope.' : ''}`);
  }
  return eph('Unknown button.');
}
