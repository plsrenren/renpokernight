// The House Fund (/fund). First built Dec 16 2026 (mockup https://claude.ai/artifact/7zC3d9LzWt3Sik1FBifgx5) as a Monday-only pool; reworked
// Dec 17 2026 (Renato's "looks good, do $25", page preview https://claude.ai/artifact/C423CfrPgSYXPEWv8n99hx) so it works like a trade:
//   - LIVE PRICE. The fund sits on the other side of every paid player ride/fade and Blue vs Red ride, immediately books the leftover value
//     when table rides + pairs liquidate at FUND.liq (20%) of their stake, and gets fundCut(week) of everyone's rakeback (RAKE.fundCuts: 10%, 15% from the week of Dec 28 2026) while covering FUND.jpCut (5%) of jackpot payouts, and from FUND.tableFrom shares FUND.tableCut (5%) of the house's table result. The price moves with all of it as it happens: closed rides
//     (hf:wk 'rides'), liquidations ('liq'), the rakeback slice worked out live from rb:wk/rb:vol (rakeOf, from RAKE.fundFrom), jackpot share (jp, from hs:wk 'jackpot paid'), and paid player
//     rides still open at what they're worth now (openMark, read like the Board does).
//   - The house is always in with FUND.seed ($2,000): members get their share m/(m+seed) of each move, the house keeps FUND.cut (20%) of a win,
//     NO floor since Dec 17 2026 (Renato: members can lose); the price only stops at FUND.minPx (the house covers past wiping the members out).
//   - CHECKPOINTS (hf:ck): the price is worked out from the last checkpoint (price p, units u, the totals then). Every buy-in, cash out and the
//     Monday close folds what happened since into a new checkpoint, so a buy-in never changes what everyone else holds. The members' gain
//     since the last checkpoint is booked as 'house fund' in hs:wk/hs:all then (minus = the house paid; not part of the vs-house score).
//   - LOTS (hf:lots id -> [{t, u, c}]): every buy-in is its own lot, locked FUND.lock (7 days). Buy in or cash out any time at the live price,
//     paid at once. Unlocked lots go first; EARLY EXIT takes locked lots for a penalty of max(2%, 10% x time left / 7 days) that goes to the
//     members who stay (raises the price) - shown as two rows (Unlocked / Locked) on the page.
//   - Everyone with chips gets a FUND.start ($25) lot once from the house (hf:st; at the Monday close for everyone, or on their first /fund
//     visit). Normal lot: locked 7 days, then cash it out or keep it. Not mentioned on the page (Renato). Money flow line 'fund start'.
//   - Profit switch (hf:pay): at the Monday close, each lot's profit over what it cost goes to your chips.
//   - Luck (Renato's picks 1+3+4): HIDDEN. bf:hf {ids: {id: biggest $ held this week}, until} - written at the Monday close, raised on a buy-in.
//     (less the starting $25). Each daily claim rolls a 10% chance of -1 for every $25 of it (fundLuckRoll in _luck.js), down to -FUND.luckMax. Only Discord /luck names it.
//   - Monday close (fundWeek: roles.js ?weekly=1 + the sweep): checkpoint, new Monday price (hf:p), profit payouts, starting lots, luck, a history
//     row, rd:held brought up to what each member holds (hf:hd), one #casino post.
//   - THE HOUSE BANK (Dec 27 2026, Renato: "merge the house and the house fund"): from the week of BANK.from the slices above are gone. The
//     price moves with the WHOLE house result = minus the Players vs the House score (teamNet in _team.js: every house game, Board riding,
//     rakeback, jackpot paid, punch cards, side hustle), plus open rides at what they're worth now (free ones too). The house's seat is
//     BANK.seat ($20,000) so members own about a fifth. Players get all their rakeback back (RAKE.fundCuts 0 from that week). New chips the house
//     prints for players (day job, poker night rewards, lottery, staff gifts incl. poker free seats, /beg, the $25 starting lots) stay outside.
//     Casino costs it DOES pay (BANK.costs, Dec 28 2026, Renato: "the fund is a trade"): jackpot seeds, event prizes, Blue vs Red prizes, team pot + team $25, dividends; and it EARNS the Study Cards pack money (BANK.flow 'packs', Dec 29 2026).
//     Checkpoints carry v (1 = slices, 2 = bank); the first read after the switch rebases (rebase) so the price doesn't jump.
//     Lots locked before the switch can come out with no penalty until BANK.freeUntil.
//   - SHARES (Dec 31 2026, Renato's "50% float is good. let's ship", mockup /mnt/project-files/fund-shares/mock.html): from the week of
//     SHARES.from (switched on the first page load after the Jan 1 2027 deploy, Renato: "switch it immediately") the fund is a stock of SHARES.n (1,000) shares. The house owns every share nobody bought and keeps at least half locked
//     (SHARES.float = the most players can own together). Price = the whole fund's value / shares, moved ONLY by the house result above (no 20%
//     cut, the house earns by owning most of it): price = checkpoint price + result since / SHARES.n, so the house's shares win and lose with
//     everyone's. Buying takes shares from the house at the price PLUS a markup by how many you already own (markupOf: 0-20 none, 20-40 +5%,
//     40-60 +15%, 60-80 +35%, 80-100 +75%, then doubling every 20), worked out share by share; the markup and early exit fees go into the fund
//     (raise the price for every share). Selling back pays the plain price. Units in hf:m ARE shares ($HOUSE). The switch (rebase, v 3) turns
//     everyone's value into shares at (house seat + members) / SHARES.n and rescales the price history (hf:p, hf:hist, hf:px) like a split.
// Redis: hf:ck, hf:p (Monday close), hf:m (id -> units), hf:lots, hf:hd (fund chips counted in rd:held; also 'u:<id>' = a copy of hf:m and '~px' = the
//   latest price, so the badge, lobby and /chips show units x price in the read they already make: fundRead/fundLive in _blackjack.js), hf:nm, hf:pay, hf:st, hf:wk:<week>,
//   hf:pos:ix / hf:pos:pr (taken-over trades), hf:hist, hf:px (price points for the chart), hf:done:<week>, hf:lk (lock), bf:hf.
import { kv, money, takeChips, weekKey, weekStart, expOnce, KEEP_WEEKS, rakeSlice, fundCut, RAKE, flowCmds, HOUSE_GAMES } from './_blackjack.js';
import { postCasino } from './_rewards.js';
import { teamNet, teamLines, owedFrom } from './_team.js';

export const FUND = { seed: 2000, min: 25, start: 25, liq: 0.2, hold: 7 * 864e5, lock: 7 * 864e5, minPx: 0.01, cut: 0.20, jpCut: 0.05, tableCut: 0.05, tableFrom: '2026-12-28',
  pen: 0.10, penMin: 0.02, luckPer: 25, luckOdds: 0.10, luckMax: 3, hist: 26, keep: 120 * 86400, pxKeep: 200, pxEvery: 2 * 3600 };
// House buyback (Jan 1 2027, Renato's pick A of a steady boost): the house adds BOOST.cut (0.1%) of every bet into the fund, so $HOUSE drifts up with play.
// Counted from the week's rb:vol (no Redis per hand, no extra read). New value from the house, like the markup; shown as 'House buyback' on the page.
export const BOOST = { from: '2026-12-28', cut: 0.001 };
// Jan 1 2027, Renato: "do $100000" (the $20k house was too small for $2k bets): the house's stake topped up to BANK.seat $100,000 at the price,
// so SHARES.n grew 1,000 -> 10,000, float 500 -> 5,000 and the markup bands x10 (SHARES.band). Members' values didn't change (split, toShares).
// The checkpoint carries n (missing = 1,000, the first conversion).
export const SHARES = { from: '2026-12-28', n: 10000, float: 5000, band: 10, min: 0.01 };   // buys in hundredths of a share (Renato, Jan 1 2027)
const nOf = ck => +(ck && ck.n) || 1000;
/** Markup on the next share for someone who already owns o shares (Renato, Dec 30 2026: cheaper for small holders, scales steeply). */
export const markupOf = (o, s = SHARES.band) => (o = o / s, o < 20 ? 0 : o < 40 ? 0.05 : o < 60 ? 0.15 : o < 80 ? 0.35 : o < 100 ? 0.75 : 0.75 * 2 ** Math.floor((o - 80) / 20));
/** What q shares cost someone who owns o, at price px: share by share across the markup bands. */
export function costOf(o, q, px, s = SHARES.band) {
  let c = 0, x = o; const end = o + q;
  while (x < end - 1e-9) { const y = x / s, edge = s * (y < 100 ? [20, 40, 60, 80, 100].find(e => e > y + 1e-9) : 100 + (Math.floor((y - 100 + 1e-9) / 20) + 1) * 20), seg = Math.min(end, edge) - x; c += seg * px * (1 + markupOf(x, s)); x += seg; }
  return r2(c);
}
export const BANK = { from: '2026-12-28', seat: 100000, freeUntil: Date.parse('2027-01-04T16:00:00Z'),
  // Casino costs the bank also pays (Dec 28 2026, Renato: "the fund is a trade", it should lose sometimes): house books lines outside the
  // Players vs the House score (hs:wk, - = paid out) + the team $25s (money flow mf:wk, + = paid out). Not poker free seats (staff gifts) or /beg.
  // 'packs' (Dec 29 2026, Renato): Study Cards packs bought ($100 less dupe refunds, mf:wk is - when the house gains) count as house income.
  costs: ['jackpot seed', 'events', 'blue vs red', 'team bonus', 'dividend'], flow: ['team $25', 'packs'] };
  // Monday payouts (events, Blue vs Red, team) land in the new week's books: before the close they're in its price (totNow counts the new week), after it they move the new week's.
const vOf = wk => wk >= SHARES.from ? 3 : wk >= BANK.from ? 2 : 1, seatOf = v => v >= 2 ? BANK.seat : FUND.seed;
const DAY = 864e5, r2 = n => Math.round((+n || 0) * 100) / 100, r6 = n => Math.round((+n || 0) * 1e6) / 1e6;
const num = a => { const o = {}; for (let k = 0; k < (a || []).length; k += 2) o[a[k]] = +a[k + 1]; return o; };
const str = a => { const o = {}; for (let k = 0; k < (a || []).length; k += 2) o[a[k]] = a[k + 1]; return o; };
const js = (s, d) => { try { return s ? JSON.parse(s) : d; } catch (e) { return d; } };
const clean = s => String(s || 'Someone').replace(/[*_~`|<>@]/g, '').trim() || 'Someone';
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const day = ms => { const d = new Date(ms); return `${MON[d.getUTCMonth()]} ${d.getUTCDate()}`; };

/** Commands that add to this week's fund (field rides | liq, + = the fund won); n bumps '<field> #'. */
export const fundCmds = (field, amt, n = 0) => { amt = r2(amt); if (!amt && !n) return []; const k = 'hf:wk:' + weekKey();
  return [...(amt ? [['HINCRBYFLOAT', k, field, amt]] : []), ...(n ? [['HINCRBY', k, field + ' #', n]] : []), ...expOnce(k, KEEP_WEEKS)]; };
/** Early exit penalty for a lot right now (0 once unlocked). */
export const penOf = (lot, now = Date.now()) => { if (now < BANK.freeUntil && +lot.t < Date.parse(BANK.from + 'T16:00:00Z')) return 0; const left = (+lot.t || 0) + FUND.lock - now; return left <= 0 ? 0 : Math.max(FUND.penMin, FUND.pen * left / FUND.lock); };

// ---------- what moves the price ----------
let markC = { at: 0, v: 0, va: 0, n: 0 }, rakeC = {};
/** Player rides still open, from the fund's side (minus what riders are up), cached 20s. { v (paid rides), va (free ones too, at their profit), n }. */
async function openMark(now) {
  if (now - markC.at < 20e3) return markC;
  const [act] = await kv(['ZRANGE', 'rd:act', 0, -1]);
  const on = (act || []).length ? await kv(...act.map(p => ['HGETALL', 'rd:on:' + p])) : [];
  let v = 0, va = 0, n = 0;
  for (const h of on) { const o = str(h); for (const raw of Object.values(o)) { const x = js(raw, null); if (!x || typeof x !== 'object') continue;
    const up = (+x.l || 0) - (+x.a || 0); if (x.f) { va -= Math.max(0, up); continue; } v -= up; va -= up; n++; } }
  markC = { at: now, v: r2(v), va: r2(va), n };
  return markC;
}
/** Week wk's rakeback, worked out live from that week's nets and bets, cached 20s: { v = the fund's slice (0 before RAKE.fundFrom),
 *  owed = the players' part (what the bank pays) }. */
async function rakeOf(wk, now) {
  if (wk < RAKE.fundFrom) return { v: 0, owed: 0 };
  const c = rakeC[wk]; if (c && now - c.at < 20e3) return c;
  const [netRaw, volRaw] = await kv(['HGETALL', 'rb:wk:' + wk], ['HGETALL', 'rb:vol:' + wk]);
  const net = num(netRaw), vol = num(volRaw);
  const v = r2([...new Set([...Object.keys(net), ...Object.keys(vol)])].reduce((t, id) => t + rakeSlice(net[id], vol[id], wk), 0));
  rakeC = { ...rakeC, [wk]: { at: now, v, owed: owedFrom(netRaw, volRaw, wk), vol: r2(Object.values(vol).reduce((t, x) => t + (+x || 0), 0)) } };
  for (const k of Object.keys(rakeC)) if (now - rakeC[k].at > 60e3) delete rakeC[k];
  return rakeC[wk];
}
/** Week wk's totals: { rides, liq, rake, jp, tbl, n, l }. jp is negative (the fund's jpCut share of jackpot payouts from RAKE.fundFrom on).
 *  tbl = the fund's FUND.tableCut share of the house's result at the house games (hs:wk per game, + = the house won), from FUND.tableFrom on
 *  (Dec 21 2026, Renato: the fund is a share of the house, so it shares the table result as well as the jackpot). One HGETALL, no Redis per hand. */
async function weekTot(wk, now) {
  const active = wk >= RAKE.fundFrom;
  const bank = wk >= BANK.from;
  const [raw, hsRaw, mfRaw] = await kv(['HGETALL', 'hf:wk:' + wk], ...(active ? [['HGETALL', 'hs:wk:' + wk]] : []), ...(bank ? [['HMGET', 'mf:wk:' + wk, ...BANK.flow]] : []));
  const W = num(raw), H = active ? num(hsRaw) : {};
  // the bank's casino costs: [{ k, v }] (v = what it did to the house, - = paid out)
  const jp = active ? r2((+H['jackpot paid'] || 0) * FUND.jpCut) : 0;
  const tbl = wk >= FUND.tableFrom ? r2([...HOUSE_GAMES].reduce((t, g) => t + (+H[g] || 0), 0) * FUND.tableCut) : 0;
  const R = await rakeOf(wk, now);
  // + the house buyback (BOOST): BOOST.cut of everything bet this week (rb:vol, already read for the rakeback above), added to the price as the bets come in
  const costs = bank ? [...BANK.costs.map(k => ({ k, v: r2(+H[k] || 0) })), ...BANK.flow.map((k, i) => ({ k, v: r2(-(+(mfRaw || [])[i] || 0)) })),
    ...(wk >= BOOST.from ? [{ k: 'buyback', v: r2((R.vol || 0) * BOOST.cut) }] : [])].filter(x => x.v) : [];
  return { rides: r2(W.rides), liq: r2(W.liq), rake: R.v, jp, tbl, n: +W['rides #'] || 0, l: +W['liq #'] || 0,
    bank: bank ? r2(-teamNet(hsRaw, R.owed) + costs.reduce((t, x) => t + x.v, 0)) : 0, lines: bank ? [...teamLines(hsRaw, R.owed).map(x => ({ k: x.k, v: r2(-x.players) })), ...costs] : [] };
}
/** What moved the fund in week totals t: the slices (v 1) or the whole house result (v 2, the bank). */
const sumT = (t, v = 1) => v >= 2 ? r2(t.bank) : r2(t.rides + t.liq + t.rake + (t.jp || 0) + (t.tbl || 0));
const mkOf = (mk, v) => v >= 2 ? mk.va : mk.v;

/** Reads everything the price needs. ck = the last checkpoint. */
async function load(now = Date.now()) {
  const wk = weekKey(now);
  const [ckRaw, monRaw] = await kv(['GET', 'hf:ck'], ['GET', 'hf:p']);
  const mon = +monRaw || 100;
  const ck = js(ckRaw, null) || { p: mon, u: 0, wk, b: 0, mk: 0, mon, at: now };
  const cur = await weekTot(wk, now), old = ck.wk !== wk ? await weekTot(ck.wk, now) : null, mk = await openMark(now);
  return { now, wk, ck, mon: +ck.mon || mon, cur, old, mk };
}
/** The live price from a load(): { px, dR, m, raw, got, house }. */
function price(L) {
  const { ck } = L, m = (+ck.u || 0) * (+ck.p || 100), v = +ck.v || 1;
  const totNow = (L.old ? sumT(L.old, v) : sumT(L.cur, v)) + (L.old ? sumT(L.cur, v) : 0);   // everything since the checkpoint's week began
  const dR = r2(totNow + mkOf(L.mk, v) - (+ck.b || 0) - (+ck.mk || 0));
  if (v === 3) {   // shares: the result is spread over every share, the house's included (no cut)
    const px = Math.max(FUND.minPx, +ck.p + dR / nOf(ck)), got = (px - ck.p) * (+ck.u || 0);
    return { px: r6(px), dR, m: r2(m), raw: r2(got), got: r2(got), house: 0 };
  }
  if (!(m > 0)) return { px: +ck.p || 100, dR, m: 0, raw: 0, got: 0, house: 0 };
  const raw = dR * m / (m + seatOf(v)), cut = raw > 0 ? raw * (1 - FUND.cut) : raw;
  let px = ck.p * (1 + cut / m);
  if (px < FUND.minPx) px = Math.min(FUND.minPx, +ck.p);   // no weekly floor: only a wipe-out stops it
  const got = (px - ck.p) * ck.u;
  return { px: r6(px), dR, m: r2(m), raw: r2(raw), got: r2(got), house: r2(got - raw) };
}
/** A new checkpoint at the live price: books the members' gain since the last one (into week bookWk) and returns { px, cmds, ck }. du = units added (+) or
 *  removed (-) right now, extra = chips given to the members who stay (early exit penalties). */
function checkpoint(L, P, du = 0, extra = 0, bookWk = L.wk) {
  let v = vOf(L.wk); if (v === 3 && +L.ck.v !== 3) v = 2;   // only rebase() switches to shares (it converts everyone's units)
  const u = Math.max(0, (+L.ck.u || 0) + du), p = v === 3 ? P.px + extra / nOf(L.ck) : u > 1e-9 && extra ? P.px + extra / u : P.px;   // shares: fees + markups go to every share
  const ck = { p: r6(p), u: r6(u), wk: L.wk, b: sumT(L.cur, v), mk: mkOf(L.mk, v), mon: L.mon, at: L.now, v, ...(v === 3 ? { n: nOf(L.ck) } : {}) };
  const cmds = [['SET', 'hf:ck', JSON.stringify(ck)], ['HSET', 'hf:hd', '~px', String(ck.p)]];   // ~px: the badge's fund price (fundLive)
  if (P.got) cmds.push(['HINCRBYFLOAT', 'hs:wk:' + bookWk, 'house fund', -P.got], ['HINCRBYFLOAT', 'hs:all', 'house fund', -P.got]);
  return { px: P.px, cmds, ck };
}
const lockOn = async () => { for (let k = 0; k < 15; k++) { const [g] = await kv(['SET', 'hf:lk', '1', 'NX', 'PX', 8000]); if (g) return true; await new Promise(r => setTimeout(r, 200)); } return false; };
const lockOff = () => kv(['DEL', 'hf:lk']).catch(() => {});
/** The switch to the bank: once the week of BANK.from is on, the first read folds the old (slices) price into a v 2 checkpoint, so nothing jumps. */
async function rebase(now) {
  const [ckRaw] = await kv(['GET', 'hf:ck']), ck = js(ckRaw, null), want = vOf(weekKey(now));
  const due = c => c && ((+c.v || 1) < want || (want === 3 && nOf(c) !== SHARES.n));   // (or the house top-up to SHARES.n shares)
  if (!due(ck) || !(await lockOn())) return;
  try {
    const L = await load(now);
    if (!due(L.ck)) return;
    if (want === 3) return await toShares(L, now);
    await kv(...checkpoint(L, price(L)).cmds);
  } finally { await lockOff(); }
}
/** The switch to shares (under the lock): everyone's value now -> shares at (house seat + members) / SHARES.n. Units, lots, the badge copies and
 *  the price history are rescaled like a stock split, so nobody's chips change and the chart doesn't jump. */
async function toShares(L, now) {
  const top = +L.ck.v === 3;   // already shares: the house top-up (Jan 1 2027) re-splits to SHARES.n at (BANK.seat + members) / SHARES.n
  if (+L.ck.v < 2) { await kv(...checkpoint(L, price(L)).cmds); L = await load(now); }   // (from the old slices: go through the bank first)
  const P = price(L), pxOld = P.px, M = (+L.ck.u || 0) * pxOld, p3 = (BANK.seat + M) / SHARES.n, k = pxOld / p3, f = p3 / pxOld;
  const [mRaw, lotsRaw, histRaw, pxRaw, monRaw] = await kv(['HGETALL', 'hf:m'], ['HGETALL', 'hf:lots'], ['LRANGE', 'hf:hist', 0, -1], ['LRANGE', 'hf:px', 0, -1], ['GET', 'hf:p']);
  const U = num(mRaw), LOTS = str(lotsRaw), cmds = [];
  // The top-up also rounds every member worth under FUND.start ($25) up to $25 (Renato, Jan 1 2027), paid in the house's own shares (price unchanged):
  // an extra unlocked lot costing what it adds, so it's not profit.
  let gu = 0; const gave = {};
  for (const [id, u] of Object.entries(U)) { const v = u * k * p3; if (top && u > 1e-9 && v < FUND.start - 0.005) { gave[id] = (FUND.start - v) / p3; gu += gave[id]; } }
  for (const [id, u] of Object.entries(U)) { const nu = r6(u * k + (gave[id] || 0)); cmds.push(['HSET', 'hf:m', id, String(nu)], ['HSET', 'hf:hd', 'u:' + id, String(Math.max(0, nu))]); }
  for (const [id, raw] of Object.entries(LOTS)) {
    const lots = js(raw, []).map(l => ({ ...l, u: r6(l.u * k) }));
    if (gave[id]) { const add = r2(gave[id] * p3); lots.push({ t: now - FUND.lock, u: r6(gave[id]), c: add }); cmds.push(['HINCRBYFLOAT', 'hf:hd', id, add], ['HINCRBYFLOAT', 'rd:held', id, add]); }
    cmds.push(['HSET', 'hf:lots', id, JSON.stringify(lots)]);
  }
  const hist = (histRaw || []).map(x => js(x, null)).filter(Boolean).map(h => JSON.stringify({ ...h, p: Math.round(h.p * f * 1e4) / 1e4 }));
  const pts = (pxRaw || []).map(x => { const [t, p] = x.split('|'); return `${t}|${r6(+p * f)}`; });
  if (hist.length) cmds.push(['DEL', 'hf:hist'], ['RPUSH', 'hf:hist', ...hist]);
  if (pts.length) cmds.push(['DEL', 'hf:px'], ['RPUSH', 'hf:px', ...pts]);
  const ck = { p: r6(p3), u: r6((+L.ck.u || 0) * k + gu), wk: L.wk, b: sumT(L.cur, 3), mk: mkOf(L.mk, 3), mon: r6((+L.mon || 100) * f), at: now, v: 3, n: SHARES.n };
  cmds.push(['SET', 'hf:ck', JSON.stringify(ck)], ['HSET', 'hf:hd', '~px', String(ck.p)], ['SET', 'hf:p', String(r6((+monRaw || L.mon) * f))], ['SET', top ? 'hf:v5' : 'hf:v4', JSON.stringify({ at: now, pxOld, p3, k, n: SHARES.n, gave })]);
  if (P.got) cmds.push(['HINCRBYFLOAT', 'hs:wk:' + L.wk, 'house fund', -P.got], ['HINCRBYFLOAT', 'hs:all', 'house fund', -P.got]);
  await kv(...cmds);
}

/** Adds a lot of `amt` chips (already taken) for id at price px: commands. */
function addLot(id, lots, u, amt, now) {
  lots.push({ t: now, u: r6(u), c: r2(amt) });
  return [['HINCRBYFLOAT', 'hf:m', id, u], ['HINCRBYFLOAT', 'hf:hd', 'u:' + id, u], ['HSET', 'hf:lots', id, JSON.stringify(lots)], ['HINCRBYFLOAT', 'rd:held', id, amt], ['HINCRBYFLOAT', 'hf:hd', id, amt]];
}
/** The FUND.start lot for players who never had one (called under the lock). ids = candidates. Returns { cmds, du, n }. */
async function grantStart(ids, px, now) {
  if (!ids.length) return { cmds: [], du: 0, n: 0 };
  const got = await kv(...ids.map(id => ['HSETNX', 'hf:st', id, String(now)]));
  const fresh = ids.filter((id, k) => +got[k]);
  if (!fresh.length) return { cmds: [], du: 0, n: 0 };
  const lotsRaw = await kv(...fresh.map(id => ['HGET', 'hf:lots', id]));
  const names = await kv(['HMGET', 'bj:name', ...fresh]).then(r => r[0] || []).catch(() => []);
  const cmds = [], u = FUND.start / px;
  fresh.forEach((id, k) => {
    cmds.push(...addLot(id, js(lotsRaw[k], []), u, FUND.start, now));
    if (names[k]) cmds.push(['HSETNX', 'hf:nm', id, clean(names[k])]);   // so the Who's in list has a name before they visit
  });
  cmds.push(...flowCmds('fund start', FUND.start * fresh.length, fresh.length));   // new chips from the house (money flow, not the house books)
  return { cmds, du: u * fresh.length, n: fresh.length };
}

// ---------- the Monday close ----------
let doneWk = '';
/** Settles last week once (Monday cron, then the sweep as a fallback). Returns a short report. */
export async function fundWeek(now = Date.now()) {
  const lw = weekKey(now - 7 * DAY);
  if (doneWk === lw) return { week: lw, skipped: 'done here' };
  const [first] = await kv(['SET', 'hf:done:' + lw, String(now), 'NX', 'EX', FUND.keep]);
  doneWk = lw;
  if (!first) return { week: lw, skipped: 'already settled' };
  await rebase(now);   // the switch to shares happens at a Monday close: convert first, then close the week
  if (!(await lockOn())) { await kv(['DEL', 'hf:done:' + lw]); doneWk = ''; return { week: lw, skipped: 'busy' }; }
  try {
    const L = await load(now), P = price(L), monOld = L.mon;
    const lwTot = L.ck.wk === lw ? L.old || L.cur : await weekTot(lw, now);
    const [mRaw, lotsRaw, hdRaw, payRaw, nmRaw, balRaw] = await kv(['HGETALL', 'hf:m'], ['HGETALL', 'hf:lots'], ['HGETALL', 'hf:hd'], ['HGETALL', 'hf:pay'], ['HGETALL', 'hf:nm'], ['HKEYS', 'bj:bal']);
    const U = num(mRaw), LOTS = str(lotsRaw), HD = num(hdRaw), pay = str(payRaw), nm = str(nmRaw), px = P.px;
    const cmds = [];
    // profit switch: each lot's profit over its cost goes to your chips at the new price
    let du = 0; const paid = [];
    for (const id of Object.keys(pay)) {
      const lots = js(LOTS[id], []); let take = 0;
      for (const lot of lots) { const v = lot.u * px; if (v > lot.c + 0.01) { const cu = (v - lot.c) / px; lot.u = r6(lot.u - cu); take += cu; } }
      if (!(take > 0)) continue;
      const amt = r2(take * px), dh = (HD[id] || 0) * take / (U[id] || take);
      cmds.push(['HINCRBYFLOAT', 'bj:bal', id, amt], ['HINCRBYFLOAT', 'hf:m', id, -take], ['HSET', 'hf:lots', id, JSON.stringify(lots)], ['HINCRBYFLOAT', 'rd:held', id, -dh], ['HINCRBYFLOAT', 'hf:hd', id, -dh]);
      U[id] = (U[id] || 0) - take; HD[id] = (HD[id] || 0) - dh; LOTS[id] = JSON.stringify(lots); du -= take; paid.push({ id, amt });
    }
    // starting lots for everyone with chips who never had one
    const g = await grantStart((balRaw || []).filter(id => !U[id]), px, now);
    cmds.push(...g.cmds); du += g.du;
    const cp = checkpoint({ ...L, mon: px }, P, du, 0, lw);
    cmds.push(...cp.cmds, ['SET', 'hf:p', String(px)]);
    // rd:held: bring every member's fund chips up to what they hold now
    for (const [id, u] of Object.entries(U)) { if (!(u > 1e-9)) continue; const d = r2(u * px - (HD[id] || 0)); if (d) cmds.push(['HINCRBYFLOAT', 'rd:held', id, d], ['HINCRBYFLOAT', 'hf:hd', id, d]); }
    // the badge's unit copies (hf:hd u:<id>), set fresh from hf:m every close so they can't drift (new starting lots were added by addLot above)
    const uc = Object.entries(U).flatMap(([id, u]) => ['u:' + id, String(r6(Math.max(0, u)))]); if (uc.length) cmds.push(['HSET', 'hf:hd', ...uc]);
    // hidden luck for the coming week: what each member holds now (a buy-in raises it, see fundAction)
    const ids = {}; for (const [id, u] of Object.entries(U)) { const b = r2(u * px - FUND.start); if (b >= FUND.luckPer) ids[id] = b; }   // the starting $25 costs no luck
    cmds.push(['SET', 'bf:hf', JSON.stringify({ ids, until: weekStart(now) + 8 * DAY })]);
    const members = Object.values(U).filter(u => u > 1e-9).length + g.n, size = r2((L.ck.u + du) * px);
    const pct = monOld > 0 ? Math.round((px / monOld - 1) * 1e4) / 100 : 0;
    const rec = { wk: lw, rides: lwTot.rides, liq: lwTot.liq, rake: lwTot.rake, jp: lwTot.jp, tbl: lwTot.tbl, n: lwTot.n, l: lwTot.l, ...(lw >= BANK.from ? { bank: lwTot.bank } : {}), p: Math.round(px * 1e4) / 1e4, pct, size, members, at: now };
    cmds.push(['HSET', 'hf:wk:' + lw, 'rake', lwTot.rake, 'jp', lwTot.jp, 'tbl', lwTot.tbl], ['LPUSH', 'hf:hist', JSON.stringify(rec)], ['LTRIM', 'hf:hist', 0, FUND.hist - 1], ['LPUSH', 'hf:px', `${now}|${r6(px)}`], ['LTRIM', 'hf:px', 0, FUND.pxKeep - 1]);
    await kv(...cmds);
    let posted = null;
    if (members) { try { posted = await postCasino({ content: weekText(rec, lw), allowed_mentions: { parse: [] } }); } catch (e) { console.error('fund post', e); posted = 'failed: ' + e.message; } }
    return { ...rec, profitPaid: paid.map(p => ({ name: nm[p.id] || p.id, amt: p.amt })), started: g.n, posted };
  } finally { await lockOff(); }
}
/** The Monday #casino post: the fund's numbers only, never anyone's own result. */
function weekText(x, lw) {
  const from = Date.parse(lw + 'T16:00:00Z'), pct = (x.pct > 0 ? '+' : '') + x.pct.toFixed(1) + '%';
  if (x.bank != null) return [`🏦 **House Fund** · week of ${day(from)}`, `The house finished **${x.bank < 0 ? '-' : '+'}${money(Math.abs(x.bank))}** for the week, the fund **${pct}**.`,
    `Price **${x.p.toFixed(2)}** · ${x.members} member${x.members === 1 ? '' : 's'} · ${money(x.size).replace('.00', '')} in the fund`,
    `-# Own a piece of the house: thepoker.study/fund`].join('\n');
  const what = [x.n ? `the other side of **${x.n} ride${x.n === 1 ? '' : 's'}**` : '', x.l ? `**${x.l} liquidation${x.l === 1 ? '' : 's'}**` : ''].filter(Boolean).join(' and ');
  return [`🏦 **House Fund** · week of ${day(from)}`, `${what ? 'Took ' + what + ', ' : ''}finished **${pct}**.`,
    `Price **${x.p.toFixed(2)}** · ${x.members} member${x.members === 1 ? '' : 's'} · ${money(x.size).replace('.00', '')} in the fund`,
    `-# Buy in or cash out any time at thepoker.study/fund`].join('\n');
}
/** From the sweep: one price point for the chart every FUND.pxEvery. */
export async function fundTick(now = Date.now()) {
  const [g] = await kv(['SET', 'hf:tk', '1', 'NX', 'EX', FUND.pxEvery]);
  if (!g) return;
  await rebase(now);
  const L = await load(now);
  if (!(+L.ck.u > 0)) return;
  const px = price(L).px;
  await kv(['LPUSH', 'hf:px', `${now}|${px}`], ['LTRIM', 'hf:px', 0, FUND.pxKeep - 1], ['HSET', 'hf:hd', '~px', String(px)]);   // ~px = the badge's fund price
}

// ---------- the page: GET /api/fund + POST /api/fund { a: 'hf-in' | 'hf-out' | 'hf-pay' } ----------
/** Everything /fund shows. me = the signed-in player or null. */
export async function fundState(me, now = Date.now()) {
  await rebase(now);
  if (me) {   // first visit: the starting lot (once; HEXISTS first so a normal view costs one read)
    const [has, bal] = await kv(['HEXISTS', 'hf:st', me.id], ['HEXISTS', 'bj:bal', me.id]);
    if (!+has && +bal && await lockOn()) {
      try { const L = await load(now), P = price(L), g = await grantStart([me.id], P.px, now);
        if (g.n) await kv(...g.cmds, ...checkpoint(L, P, g.du).cmds, ['HSET', 'hf:nm', me.id, clean(me.name)]); } finally { await lockOff(); }
    }
  }
  const id = me ? me.id : '-', L = await load(now), P = price(L);
  const [mRaw, nmRaw, hist, lotsRaw, payRaw, bal, pxRaw] = await kv(['HGETALL', 'hf:m'], ['HGETALL', 'hf:nm'], ['LRANGE', 'hf:hist', 0, 11],
    ['HGET', 'hf:lots', id], ['HGET', 'hf:pay', id], ['HGET', 'bj:bal', id], ['LRANGE', 'hf:px', 0, 120]);
  const px = P.px, U = num(mRaw), nm = str(nmRaw);
  const list = Object.entries(U).filter(([, u]) => u > 1e-9).map(([mid, u]) => ({ id: mid, n: clean(nm[mid]), v: r2(u * px) })).sort((a, b) => b.v - a.v);
  const M = r2(list.reduce((t, x) => t + x.v, 0));
  let mine = null;
  if (me) {
    const lots = js(lotsRaw, []).filter(l => l.u > 1e-9).map(l => ({ t: l.t, c: l.c, v: r2(l.u * px), ends: l.t + FUND.lock, pen: Math.round(penOf(l, now) * 1e4) / 1e4 }));
    mine = { id: me.id, lots, v: r2(lots.reduce((t, l) => t + l.v, 0)), c: r2(lots.reduce((t, l) => t + l.c, 0)), pay: !!payRaw, bal: r2(bal) };
  }
  const pts = (pxRaw || []).map(s => s.split('|').map(Number)).filter(x => x[0] >= weekStart(now) - 1).reverse();
  return {
    price: Math.round(px * 1e4) / 1e4, mon: Math.round(L.mon * 1e4) / 1e4, size: M, members: list,
    week: { wk: L.wk, start: weekStart(now), end: weekStart(now) + 7 * DAY, rides: L.cur.rides, n: L.cur.n, liq: L.cur.liq, l: L.cur.l, rake: L.cur.rake, jp: L.cur.jp, tbl: L.cur.tbl, open: mkOf(L.mk, +L.ck.v || 1), on: L.mk.n, bank: L.cur.bank, lines: L.cur.lines },
    est: { R: r2(P.dR), raw: P.raw, got: P.got, house: P.house, since: L.ck.at }, pts, held: 0,
    hist: (hist || []).map(s => js(s, null)).filter(Boolean), me: mine,
    shares: +L.ck.v === 3 ? { n: nOf(L.ck), float: SHARES.float, band: SHARES.band, sold: r6(+L.ck.u || 0), min: SHARES.min, mine: me ? r6(js(lotsRaw, []).reduce((t, l) => t + (+l.u || 0), 0)) : 0 } : null,
    cfg: { bank: +L.ck.v >= 2, sharesFrom: SHARES.from, freeUntil: BANK.freeUntil, seed: seatOf(+L.ck.v || 1), min: FUND.min, lock: FUND.lock, cut: FUND.cut, pen: FUND.pen, penMin: FUND.penMin, liq: FUND.liq, rakeCut: fundCut(L.wk), jpCut: FUND.jpCut, tableCut: FUND.tableCut, tableFrom: FUND.tableFrom }
  };
}
/** The /fund buttons. b = the POST body. Returns { ok, msg } or { err }. */
export async function fundAction(me, b, now = Date.now()) {
  if (b.a === 'hf-pay') { await kv(b.on ? ['HSET', 'hf:pay', me.id, '1'] : ['HDEL', 'hf:pay', me.id]); return { ok: true, msg: b.on ? 'Your profit gets paid out every Monday.' : 'Profit stays in the fund.' }; }
  if (b.a !== 'hf-in' && b.a !== 'hf-out') return { err: 'Unknown action.' };
  await rebase(now);
  if (!(await lockOn())) return { err: 'The fund is busy, try again in a moment.' };
  try {
    const L = await load(now), P = price(L), px = P.px;
    const [lotsRaw, uRaw, hdRaw, hfRaw] = await kv(['HGET', 'hf:lots', me.id], ['HGET', 'hf:m', me.id], ['HGET', 'hf:hd', me.id], ['GET', 'bf:hf']);
    const lots = js(lotsRaw, []).filter(l => l.u > 1e-9), have = r2(lots.reduce((t, l) => t + l.u, 0) * px);
    const sh = +L.ck.v === 3, mineU = lots.reduce((t, l) => t + l.u, 0);
    if (b.a === 'hf-in' && sh) {   // shares: b.sh shares (to hundredths) from the house, at the price + your markup (it goes into the fund)
      const q = Math.floor((+b.sh || 0) * 100 + 1e-6) / 100, left = SHARES.float - (+L.ck.u || 0);
      if (!(q >= SHARES.min)) return { err: `Buy at least ${SHARES.min} $HOUSE.` };
      if (q > left + 1e-9) return { err: left >= 0.01 ? `Only ${(Math.floor(left * 100 + 1e-6) / 100).toFixed(2)} $HOUSE left for sale.` : 'Sold out: every share for sale is taken. Try again when someone sells.' };
      const amt = costOf(mineU, q, px), extra = r2(amt - q * px);
      const took = await takeChips(me.id, amt);
      if (took.short) return { err: took.had === null ? "You don't have any chips yet. Use /daily to get some free." : `That costs ${money(amt)} and you have ${money(took.had)}.` };
      const hf = js(hfRaw, null) || { ids: {}, until: weekStart(now) + 8 * DAY };
      hf.ids = hf.ids || {}; hf.ids[me.id] = Math.max(+hf.ids[me.id] || 0, r2(have + q * px - FUND.start));   // hidden luck counts the most you held this week
      await kv(...addLot(me.id, lots, q, amt, now), ...checkpoint(L, P, q, extra).cmds, ['HSET', 'hf:nm', me.id, clean(me.name)], ['SET', 'bf:hf', JSON.stringify(hf)],
        ['HSETNX', 'hf:st', me.id, String(now)]);
      say(`🏦 **${clean(me.name)}** bought into the House Fund.`);
      return { ok: true, bal: took.bal, msg: `Bought ${q.toFixed(2)} $HOUSE for ${money(amt)}${extra > 0 ? ` (${money(extra)} markup went into the fund)` : ''}. Locked until ${day(now + FUND.lock)}.` };
    }
    if (b.a === 'hf-in') {
      const amt = r2(+b.amt);
      if (!(amt >= FUND.min)) return { err: `Buy in at least ${money(FUND.min)}.` };
      const took = await takeChips(me.id, amt);
      if (took.short) return { err: took.had === null ? "You don't have any chips yet. Use /daily to get some free." : `You only have ${money(took.had)}.` };
      const u = amt / px, hf = js(hfRaw, null) || { ids: {}, until: weekStart(now) + 8 * DAY };
      hf.ids = hf.ids || {}; hf.ids[me.id] = Math.max(+hf.ids[me.id] || 0, r2(have + amt - FUND.start));   // hidden luck counts the most you held this week
      await kv(...addLot(me.id, lots, u, amt, now), ...checkpoint(L, P, u).cmds, ['HSET', 'hf:nm', me.id, clean(me.name)], ['SET', 'bf:hf', JSON.stringify(hf)],
        ['HSETNX', 'hf:st', me.id, String(now)]);
      say(`🏦 **${clean(me.name)}** bought into the House Fund.`);
      return { ok: true, bal: took.bal, msg: `You're in at ${px.toFixed(2)}. Locked until ${day(now + FUND.lock)}.` };
    }
    // cash out: unlocked lots first (oldest first), then locked ones if early, each with its own penalty
    const early = !!b.early, want = b.amt === 'all' || b.sh === 'all' ? Infinity : b.sh != null ? r2(Math.min(+b.sh, mineU) * px) : r2(+b.amt);   // shares: b.sh = how many to sell
    if (!(want > 0)) return { err: 'Pick how much to cash out.' };
    const order = lots.map((l, k) => ({ l, k, pen: penOf(l, now) })).filter(x => early || !x.pen).sort((a, b2) => a.pen - b2.pen || a.l.t - b2.l.t);
    if (!order.length) return { err: early ? "You're not in the fund." : 'Nothing unlocked yet. Tick early exit to take locked chips out.' };
    let gross = 0, pen = 0, cu = 0;
    for (const x of order) {
      if (gross >= want - 0.004) break;
      const v = x.l.u * px, take = Math.min(v, want - gross), f = take / v, du = x.l.u * f;
      gross += take; pen += take * x.pen; cu += du; x.l.c = r2(x.l.c * (1 - f)); x.l.u = r6(x.l.u - du);
    }
    gross = r2(gross); pen = r2(pen);
    const pay = r2(gross - pen), Utot = +uRaw || cu, dh = r2((+hdRaw || 0) * Math.min(1, cu / Utot)), left = lots.filter(l => l.u > 1e-9);
    const cmds = [['HINCRBYFLOAT', 'bj:bal', me.id, pay], ['HINCRBYFLOAT', 'rd:held', me.id, -dh], ['HINCRBYFLOAT', 'hf:hd', me.id, -dh],
      left.length ? ['HSET', 'hf:lots', me.id, JSON.stringify(left)] : ['HDEL', 'hf:lots', me.id], ...(cu >= Utot - 1e-7 ? [['HDEL', 'hf:m', me.id], ['HDEL', 'hf:hd', 'u:' + me.id]] : [['HINCRBYFLOAT', 'hf:m', me.id, -cu], ['HINCRBYFLOAT', 'hf:hd', 'u:' + me.id, -cu]]),
      ...checkpoint(L, P, -cu, pen).cmds];
    const [bal] = await kv(...cmds);
    return { ok: true, bal: +bal, msg: `${sh ? `Sold ${r2(cu).toFixed(2)} $HOUSE. ` : ''}${money(pay)} back in your chips${pen > 0 ? ` (${money(pen)} early exit penalty went ${sh ? 'into the fund' : 'to the members who stay'})` : ''}.` };
  } finally { await lockOff(); }
}
const say = text => postCasino({ content: text, allowed_mentions: { parse: [] } }).catch(e => console.error('fund say', e));

/** One-time move from the Monday-only fund (chips waiting in hf:in, units in hf:m without lots). Run by GET /api/fund once (hf:v2). */
/** One time (hf:sa): everyone with chips gets their starting lot now, not at the first Monday close (Renato, Dec 17 2026). */
export async function fundStartAll(now = Date.now()) {
  const [first] = await kv(['SET', 'hf:sa', String(now), 'NX']);
  if (!first) return null;
  if (!(await lockOn())) { await kv(['DEL', 'hf:sa']); return null; }
  try {
    const [ids] = await kv(['HKEYS', 'bj:bal']);
    const L = await load(now), P = price(L), g = await grantStart(ids || [], P.px, now);
    if (g.n) await kv(...g.cmds, ...checkpoint(L, P, g.du).cmds);
    return { granted: g.n };
  } finally { await lockOff(); }
}

/** One time (hf:v3, Dec 24 2026): copy everyone's units into hf:hd 'u:<id>' + the last checkpoint price into '~px', for fundLive. Run by GET /api/fund. */
export async function fundUnits(now = Date.now()) {
  const [first] = await kv(['SET', 'hf:v3', String(now), 'NX']);
  if (!first) return null;
  if (!(await lockOn())) { await kv(['DEL', 'hf:v3']); return null; }
  try {
    const [mRaw, ckRaw] = await kv(['HGETALL', 'hf:m'], ['GET', 'hf:ck']);
    const uc = Object.entries(num(mRaw)).flatMap(([id, u]) => ['u:' + id, String(r6(Math.max(0, u)))]), ck = js(ckRaw, null);
    if (ck && +ck.p > 0) uc.push('~px', String(ck.p));
    if (uc.length) await kv(['HSET', 'hf:hd', ...uc]);
    return { members: uc.length / 2 };
  } finally { await lockOff(); }
}

export async function fundMigrate(now = Date.now()) {
  const [first] = await kv(['SET', 'hf:v2', String(now), 'NX']);
  if (!first) return null;
  if (!(await lockOn())) { await kv(['DEL', 'hf:v2']); return null; }
  try {
    const [inRaw, mRaw, lotsRaw] = await kv(['HGETALL', 'hf:in'], ['HGETALL', 'hf:m'], ['HGETALL', 'hf:lots']);
    const ins = num(inRaw), U = num(mRaw), LOTS = str(lotsRaw), L = await load(now), P = price(L), cmds = [];
    let du = 0;
    for (const [id, u] of Object.entries(U)) if (!LOTS[id] && u > 0) { cmds.push(['HSET', 'hf:lots', id, JSON.stringify([{ t: 0, u, c: r2(u * L.mon) }])], ['HSET', 'hf:hd', id, r2(u * L.mon)]); if (!(+L.ck.u > 0)) du += u; }
    for (const [id, amt] of Object.entries(ins)) {   // already in rd:held when they were taken
      if (!(amt > 0)) continue; const u = amt / P.px, lots = js(LOTS[id], []); lots.push({ t: now - FUND.lock, u: r6(u), c: r2(amt) });
      cmds.push(['HINCRBYFLOAT', 'hf:m', id, u], ['HSET', 'hf:lots', id, JSON.stringify(lots)], ['HINCRBYFLOAT', 'hf:hd', id, amt]); du += u;
    }
    cmds.push(['DEL', 'hf:in', 'hf:out'], ...checkpoint(L, P, du).cmds);
    await kv(...cmds);
    return { moved: Object.keys(ins).length };
  } finally { await lockOff(); }
}
