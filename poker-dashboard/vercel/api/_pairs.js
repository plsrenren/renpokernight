// Pair trades on the Board (Dec 2026, Renato's "finish pairs, ship", mockup https://claude.ai/artifact/AvHY9os5WYN5hDJXqpaKDX):
// back one player and fade another in one ride. You win when the long player runs better than the short one, even if both lose.
//   - Pair price = long price / short price x 100 (log: lp long - lp short from sk:lp:<q>). Both start the quarter at 100, so every pair does.
//     It only moves when one of the two plays a $5+ hand (their STOCK moves). The STOCK skew cancels out, so it's purely who runs better.
//   - A PRICE BET like table rides: value = amount x (1 + lev x (pair move since you got in)), Quick = 5x, Advanced = PAIR.levs + take profit /
//     stop loss. Profit pays PAIR.fee less (95%). Worth $0 = rugged. No end: closes when you close it, on TP / SL / $0, after PAIR.idle (7 days)
//     with neither player playing, or at the quarter close (settled at the old quarter's last prices).
//   - One pair at a time per person, never with yourself in it, two different players, both on the Board (a hand in 30 days) and at least one
//     with a hand in the last PAIR.recent (7 days) so nobody opens a dead pair.
//   - Free ride (Renato, Dec 14 2026): the week's ONE free $25 coupon (rd:free:<payday>, shared with player backs, never tables) can go on a pair.
//     Profit kept, a loss costs nothing, LOCKED for RIDE.lock (7 days): no Close, no TP / SL. A free pair whose price never moved gives the
//     coupon back when it closes.
//   - Books / rakeback like other rides (bookCmds 'riding'). Not counted for dividends, the 5% player tip, or ride luck.
//   - Titles: Arbitrage (ac:n prwon, $250 won on pairs), Market Neutral (prneutral: win a pair where both players' prices fell).
// Redis: pr:on hash rider id -> { l long id, s short id, ln, sn names, a amount, e pair log price in, la / sa their log prices in, q quarter,
//   st start ms, nm rider name, lev, tp, sl, f 1 = free, fw coupon key }. rd:held counts paid amounts toward the chip leaders. rd:done gets
//   finished pairs (pr: 1). Per-hand cost: a player in an open pair gets a '~pr' field in rd:on:<player> (value 'pair', not JSON, so every rd:on
//   reader skips it). feedCmds already HGETALLs rd:on on every ridden-game hand, so the marker costs nothing extra; when it's there the ride hook
//   calls checkPairs, which reads pr:on + the two prices (only for players in a pair).
import { kv, money, takeChips, quarterOf, FEED_KEEP } from './_blackjack.js';
import { say, bookCmds, freeKey, RIDE } from './_ride.js';
import { takeCoupon, giveBack } from './_coupons.js';
import { FUND, fundCmds, takeOverCmds } from './_fund.js';

export const PAIR = { lev: 5, levs: [2, 5, 10, 20], fee: 0.05, lo: 5, hi: 500, amts: [10, 25, 50, 100], idle: 7 * 86400e3, recent: 7 * 86400e3, list: 30 * 86400e3,
  titles: { arbitrage: 250 } };
export const MARK = '~pr';
const r2 = n => Math.round(n * 100) / 100;
const clean = s => String(s || 'Someone').replace(/[*_~`|]/g, '');
const px = lp => { const v = 100 * Math.exp(+lp || 0); return v.toFixed(v < 10 ? 3 : 2); };
const levOf = r => +r.lev || PAIR.lev;
const num = a => { const o = {}; for (let k = 0; k < (a || []).length; k += 2) o[a[k]] = +a[k + 1]; return o; };
const list = raw => { const o = []; for (let i = 0; i < (raw || []).length; i += 2) { try { o.push([String(raw[i]), JSON.parse(raw[i + 1])]); } catch (e) {} } return o; };
/** The pair's log price from a { id: log price } map. */
export const pairLp = (r, LP) => (+LP[r.l] || 0) - (+LP[r.s] || 0);
/** What a pair is worth at pair log price lp (never below 0, before the fee). */
export const worth = (r, lp) => Math.max(0, r2(r.a * (1 + levOf(r) * (Math.exp((+lp || 0) - r.e) - 1))));
/** What closing now would pay back, and the net: wins pay 95%, a free pair never loses. */
function payout(r, lp, bust = false) {
  const v = bust ? 0 : worth(r, lp), g = r2(v - r.a), win = g > 0 ? r2(g * (1 - PAIR.fee)) : 0;
  if (r.f) return { pay: win, net: win, v };
  const pay = g > 0 ? r2(r.a + win) : v;
  return { pay, net: r2(pay - r.a), v };
}
export const lockedUntil = r => r.f ? (+r.st || 0) + RIDE.lock : 0;
const tag = r => `**${clean(r.ln)}** over **${clean(r.sn)}**`;
const pick = a => a[Math.floor(Math.random() * a.length)];
const LINES = {
  open: ['🥊 {R} paired {P} for {A}. {L} better keep up.', '🥊 {R} thinks {L} beats {S}: {A} on it.', '⚖️ {R} went long {L}, short {S} ({A}).'],
  free: ['🎟 {R} paired {P} on a free ride.'],
  won: ['💰 {R} closed {P}: **+{A}**.', '🥊 {L} beat {S} and {R} took **+{A}**.'],
  lost: ['📉 {R} closed {P}: **-{A}**.', '🫠 {S} outran {L}. {R} is down **{A}**.'],
  even: ['🤷 {R} closed {P} and broke even.'],
  bust: ['🪦 {R}\'s {P} pair got rugged: **-{A}**.'],
  liq: ['🪦 {R}\'s {P} pair got liquidated: **-{A}**. 🏦 The House Fund takes it from here.'],
  freeLost: ['🎟 {R}\'s free {P} pair ended. It cost nothing.']
};
const fill = (t, v) => t.replaceAll('{R}', `**${clean(v.r)}**`).replaceAll('{P}', v.p).replaceAll('{L}', `**${clean(v.l)}**`).replaceAll('{S}', `**${clean(v.s)}**`).replaceAll('{A}', v.a || '');
const DONE_KEEP = 30 * 86400;

/** Recomputes the '~pr' markers for these players from the open pairs (after a start or a close). */
async function marks(ids, raw = null) {
  if (!raw) [raw] = await kv(['HGETALL', 'pr:on']);
  const inPair = new Set(); for (const [, r] of list(raw)) { inPair.add(r.l); inPair.add(r.s); }
  const cmds = [...new Set(ids)].filter(Boolean).map(id => inPair.has(id) ? ['HSET', 'rd:on:' + id, MARK, 'pair'] : ['HDEL', 'rd:on:' + id, MARK]);
  if (cmds.length) await kv(...cmds);
}

/** Opens a pair: me = { id, name }, l = long (backed) player id, s = short (faded) player id, amt $5-$500 or 'free',
 *  opt (Advanced) = { lev, tp, sl }. { ok, ln, sn, at, amt, lev, free } or { err }. */
export async function startPair(me, l, s, amt, opt = {}) {
  l = String(l || '').replace(/\D/g, ''); s = String(s || '').replace(/\D/g, '');
  if (!l || !s) return { err: 'Pick two players.' };
  if (l === s) return { err: 'Pick two different players.' };
  if (l === me.id || s === me.id) return { err: "You can't be in your own pair." };
  const free = amt === 'free';
  amt = free ? RIDE.free : r2(+amt);
  if (!free && !(amt >= PAIR.lo && amt <= PAIR.hi)) return { err: `Pick ${money(PAIR.lo)} to ${money(PAIR.hi)}.` };
  if (free) opt = {};   // a free pair is a Quick pair: 5x, no take profit / stop loss (it's locked)
  const q = quarterOf(), now = Date.now();
  const [have, ln, sn, tl, ts, la, sa] = await kv(['HEXISTS', 'pr:on', me.id], ['HGET', 'bj:name', l], ['HGET', 'bj:name', s], ['HGET', 'sk:t', l], ['HGET', 'sk:t', s], ['HGET', 'sk:lp:' + q, l], ['HGET', 'sk:lp:' + q, s]);
  if (+have) return { err: 'You already have a pair open. Close it first.' };
  if (!ln || !sn || !(now - (+tl || 0) < PAIR.list) || !(now - (+ts || 0) < PAIR.list)) return { err: 'Both players need to be on the Board.' };
  if (!(now - Math.max(+tl || 0, +ts || 0) < PAIR.recent)) return { err: `Neither ${clean(ln)} nor ${clean(sn)} has played in the last 7 days. Pick someone active.` };
  const fw = freeKey();
  let cp = null;
  if (free) { cp = await takeCoupon(me.id, fw, RIDE.free); if (!cp) return { err: "You already used this week's free ride. Next one comes at Thursday's payday." }; amt = cp.a; }   // weekly first, then desk coupons (_coupons.js)
  else { const took = await takeChips(me.id, amt); if (took.short) return { err: took.had === null ? "You don't have any chips yet. Use /daily to get some free." : `You only have ${money(took.had)}.` }; }
  const lev = PAIR.levs.includes(+opt.lev) ? +opt.lev : PAIR.lev;
  const tp = Math.min(100000, Math.max(0, r2(+opt.tp || 0))), sl = Math.min(100000, Math.max(0, r2(+opt.sl || 0)));
  const r = { l, s, ln: clean(ln), sn: clean(sn), a: amt, la: +la || 0, sa: +sa || 0, e: (+la || 0) - (+sa || 0), q, st: now, nm: me.name,
    ...(lev !== PAIR.lev ? { lev } : {}), ...(tp ? { tp } : {}), ...(sl ? { sl } : {}), ...(free ? (cp.cp ? { f: 1, cp: cp.cp } : { f: 1, fw }) : {}) };
  const [got] = await kv(['HSETNX', 'pr:on', me.id, JSON.stringify(r)], ...(free ? [] : [['HINCRBYFLOAT', 'rd:held', me.id, amt]]));
  if (!+got) {
    if (free) await giveBack(me.id, r, fw); else await kv(['HINCRBYFLOAT', 'bj:bal', me.id, amt], ['HINCRBYFLOAT', 'rd:held', me.id, -amt]);
    return { err: 'You already have a pair open. Close it first.' };
  }
  await marks([l, s]).catch(e => console.error('pair marks', e));
  say(fill(pick(LINES[free ? 'free' : 'open']), { r: me.name, p: tag(r), l: r.ln, s: r.sn, a: money(amt) }));
  return { ok: true, ln: r.ln, sn: r.sn, at: px(r.e), amt, lev, free };
}

/** Settles one pair at pair log price lp (LP = { id: log price } for Market Neutral). why = stop | bust | tp | sl | idle7 | q.
 *  HDEL first, so a pair pays once. Returns what the rider sees (also kept in rd:done) or null when it was already settled. */
async function settle(id, r, LP, why, quiet = false) {
  const [gone] = await kv(['HDEL', 'pr:on', id]);
  if (!+gone) return null;
  const now = Date.now(), lp = pairLp(r, LP), { pay, net, v } = payout(r, lp, why === 'bust' || why === 'liq');
  const moved = Math.abs(lp - r.e) > 1e-9;
  const cmds = [...bookCmds(id, net, r.f ? 0 : r.a)];
  if (!r.f) cmds.push(['HINCRBYFLOAT', 'rd:held', id, -r.a]);
  if (pay > 0) cmds.push(['HINCRBYFLOAT', 'bj:bal', id, pay]);
  if (why === 'liq') cmds.push(...takeOverCmds('pr', id + '|' + r.st, r, now));   // the House Fund keeps the pair (sweepFundPr)
  if (r.f && !moved && !r.cp) cmds.push(['SREM', r.fw || freeKey(), id]);   // a free pair that never moved: the coupon comes back
  const n = [];
  if (net > 0) n.push(['HINCRBYFLOAT', 'ac:n:' + id, 'prwon', net]);
  if (net > 0 && (+LP[r.l] || 0) < (+r.la || 0) && (+LP[r.s] || 0) < (+r.sa || 0)) n.push(['HSET', 'ac:n:' + id, 'prneutral', 1]);   // both fell, you still won
  if (n.length) cmds.push(...n, ['SADD', 'ac:dirty', id]);
  if (net > 0) cmds.push(['LPUSH', 'cas:feed', JSON.stringify({ id, name: r.nm, game: 'riding', why: `paired ${r.ln} over ${r.sn}`, net, src: 'site', at: now })], ['LTRIM', 'cas:feed', 0, FEED_KEEP - 1]);
  const seen = { pr: 1, pn: `${r.ln} / ${r.sn}`, l: r.l, s: r.s, lev: levOf(r), d: 0, n: 0, f: r.f ? 1 : 0, profit: net, back: pay, why, in: px(r.e), out: px(lp), at: now };
  cmds.push(['LPUSH', 'rd:done:' + id, JSON.stringify(seen)], ['LTRIM', 'rd:done:' + id, 0, 4], ['EXPIRE', 'rd:done:' + id, DONE_KEEP]);
  await kv(...cmds);
  if (r.f && !moved && r.cp) await giveBack(id, r).catch(e => console.error('coupon back', e));   // a desk coupon that never moved comes back
  if (!quiet) {
    const k = r.f && net <= 0 ? 'freeLost' : why === 'bust' || why === 'liq' ? why : net > 0 ? 'won' : net < 0 ? 'lost' : 'even';
    say(fill(pick(LINES[k]), { r: r.nm, p: tag(r), l: r.ln, s: r.sn, a: money(Math.abs(why === 'bust' || why === 'liq' ? r.a : net)) }));
  }
  if (why !== 'q') await marks([r.l, r.s]).catch(e => console.error('pair marks', e));
  return seen;
}
const prices = async q => { const [lp] = await kv(['HGETALL', 'sk:lp:' + q]); return num(lp); };

/** The rider closes their pair. { done } or { err }. */
export async function stopPair(me) {
  const [raw] = await kv(['HGET', 'pr:on', me.id]);
  if (!raw) return { err: 'That pair already ended.' };
  const r = JSON.parse(raw), LP = await prices(r.q);
  const lk = lockedUntil(r), moved = Math.abs(pairLp(r, LP) - r.e) > 1e-9;
  if (lk > Date.now() && moved && r.q === quarterOf()) { const h = Math.ceil((lk - Date.now()) / 3600e3); return { err: `🔒 Free rides run 7 days and close by themselves. This one pays out in ${h > 48 ? Math.ceil(h / 24) + ' days' : h + ' hours'}.`, lock: 1 }; }
  const done = await settle(me.id, r, LP, r.q !== quarterOf() ? 'q' : 'stop');
  return done ? { done } : { err: 'That pair already ended.' };
}

/** Ride hook (from onHand in _ride.js): pid just played a hand and is in at least one pair. Closes what's due (TP, SL, $0). */
export async function checkPairs(pid) {
  const q = quarterOf(), [raw, lpRaw] = await kv(['HGETALL', 'pr:on'], ['HGETALL', 'sk:lp:' + q]);
  const LP = num(lpRaw), mine = list(raw).filter(([, r]) => (r.l === pid || r.s === pid) && r.q === q);
  if (!mine.length) { await marks([pid], raw); return; }
  for (const [id, r] of mine) {
    const lp = pairLp(r, LP), { net, v } = payout(r, lp);
    const why = v <= 0 ? 'bust' : !r.f && v <= r.a * FUND.liq ? 'liq' : r.f ? (Date.now() >= lockedUntil(r) ? 'free7' : null) : r.tp && net >= r.tp ? 'tp' : r.sl && net <= -r.sl ? 'sl' : null;
    if (why) await settle(id, r, LP, why).catch(e => console.error('pair check', e));
  }
}

/** From sweepRides (~every 25 minutes, with the table sweep): 7 days with neither playing, $0 leftovers, old quarters. */
export async function sweepPairs(now = Date.now()) {
  const [raw, fpos] = await kv(['HGETALL', 'pr:on'], ['HLEN', 'hf:pos:pr']);
  if (+fpos) await sweepFundPr(now).catch(e => console.error('fund pr', e));
  const all = list(raw);
  if (!all.length) return 0;
  const q = quarterOf(now), qs = [...new Set(all.map(([, r]) => r.q))];
  const got = await kv(['HGETALL', 'sk:t'], ...qs.map(x => ['HGETALL', 'sk:lp:' + x]));
  const T = num(got[0]), LPq = {}; qs.forEach((x, i) => { LPq[x] = num(got[i + 1]); });
  let n = 0;
  for (const [id, r] of all) {
    const LP = LPq[r.q];
    if (r.q !== q) { await settle(id, r, LP, 'q', true).catch(e => console.error('pair sweep', e)); n++; continue; }
    const w = worth(r, pairLp(r, LP));
    if (w <= 0 || (!r.f && w <= r.a * FUND.liq)) { await settle(id, r, LP, w <= 0 ? 'bust' : 'liq').catch(e => console.error('pair sweep', e)); n++; continue; }
    if (r.f && now >= lockedUntil(r)) { await settle(id, r, LP, 'free7').catch(e => console.error('pair sweep', e)); n++; continue; }   // free pairs end after 7 days (Renato, Dec 15 2026)
    if (now - Math.max(+r.st || 0, T[r.l] || 0, T[r.s] || 0) > PAIR.idle) { await settle(id, r, LP, 'idle7').catch(e => console.error('pair sweep', e)); n++; }
  }
  return n;
}

/** House Fund pairs (liquidated pairs, hf:pos:pr '<rider>|<start>'): closed FUND.hold after the take-over, at $0, at the quarter change,
 *  or all of them when force (quarter close). What the pair pays then (wins less PAIR.fee) goes to the fund's week as 'liq'. */
export async function sweepFundPr(now = Date.now(), force = false) {
  const [raw] = await kv(['HGETALL', 'hf:pos:pr']), all = list(raw);
  if (!all.length) return 0;
  const q = quarterOf(now), LPq = {};
  let n = 0;
  for (const [f, r] of all) {
    if (!LPq[r.q]) LPq[r.q] = await prices(r.q);
    const v = worth(r, pairLp(r, LPq[r.q]));
    if (!(force || r.q !== q || v <= 0 || now - (+r.hfAt || 0) >= FUND.hold)) continue;
    const [gone] = await kv(['HDEL', 'hf:pos:pr', f]);
    if (!+gone) continue;
    const pay = v > r.a ? r2(r.a + (v - r.a) * (1 - PAIR.fee)) : v;
    if (pay > 0) await kv(...fundCmds('liq', pay));
    n++;
  }
  return n;
}

/** Quarter close (from closeQuarter in _ride.js): every pair settles quietly at its quarter's last prices. Returns how many. */
export async function closePairs(old) {
  await sweepFundPr(Date.now(), true).catch(e => console.error('fund pr close', e));
  const [raw] = await kv(['HGETALL', 'pr:on']), all = list(raw);
  if (!all.length) return 0;
  const LPq = {};
  for (const [id, r] of all) {
    if (!LPq[r.q]) LPq[r.q] = await prices(r.q);
    await settle(id, r, LPq[r.q], 'q', true).catch(e => console.error('pair close', e));
  }
  await marks(all.flatMap(([, r]) => [r.l, r.s]), []).catch(e => console.error('pair marks', e));
  return all.length;
}

/** For the Board: every open pair (public open trades) + yours. raw = HGETALL pr:on, LP = this quarter's prices.
 *  [{ id, n, l, s, ln, sn, a, lev, e, st, f, net, v, tp, sl, lk }] */
export function pairRows(raw, LP) {
  return list(raw).map(([id, r]) => { const { net, v } = payout(r, pairLp(r, LP));
    return { id, n: clean(r.nm), l: r.l, s: r.s, ln: r.ln, sn: r.sn, a: +r.a || 0, lev: levOf(r), e: +r.e || 0, st: +r.st || 0, f: r.f ? 1 : 0, net, v, tp: +r.tp || 0, sl: +r.sl || 0, lk: lockedUntil(r) }; });
}
// a function, not a constant: _ride.js imports this file, so RIDE isn't ready while this module loads
export const pairCfg = () => ({ lev: PAIR.lev, levs: PAIR.levs, fee: PAIR.fee, lo: PAIR.lo, hi: PAIR.hi, amts: PAIR.amts, recent: PAIR.recent, free: RIDE.free });
