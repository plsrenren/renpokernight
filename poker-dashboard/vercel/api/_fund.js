// The House Fund (/fund, Dec 16 2026, Renato's "ship", mockup https://claude.ai/artifact/7zC3d9LzWt3Sik1FBifgx5): players put chips
// in the house's seat on the Board and split the week's result.
//   - Buy in FUND.min-FUND.max ($50-$1,000 in at a time, counting what you already have in). Chips are taken at once and join at the next
//     Monday close (16:00 UTC); cash outs are asked for any time and paid at the next Monday close at that week's fund price. Locked in between.
//   - The fund's week (hf:wk:<week>, + = the fund won), all written where things already happen, nothing per hand:
//       rides  = minus the rider's result of every finished Back them ride / fade (_ride.js finish) and Blue vs Red ride (_bluered.js), free ones left out
//       liq    = liquidations: a table ride (_tables.js) or pair (_pairs.js, not free ones) that falls to FUND.liq (20%) of its stake is closed with
//                nothing back; the fund takes the trade over (hf:pos:ix / hf:pos:pr) and gets what it pays when the sweep closes it, FUND.hold (7 days)
//                later, at $0, or at the quarter close. The house stays the other side of those trades, as before.
//       rake   = RAKE.fund (25%) of everyone's weekly rakeback from the week of RAKE.fundFrom on (_rakeback.js), booked when Wednesday pays it.
//   - Monday close (fundWeek, roles.js ?weekly=1 + sweep fallback): the house is always in as a partner with FUND.seed ($2,000), so members get
//     result x members / (members + seed). The floor: members never lose more than FUND.floor (10%) in a week (the house pays the rest); in a
//     winning week the house keeps FUND.cut (20%) of the members' part. The members' part moves the fund price (hf:p, starts 100) and is booked
//     as 'house fund' in hs:wk / hs:all (not part of the vs-house score). Then cash outs pay, new chips join, and one #casino post (fund amounts only).
//   - Members play with less luck: -1 per FUND.luckPer ($250) in, down to -FUND.luckMax (3). Written at the close into bf:hf (read by buffReads'
//     MGET, so it costs nothing), shown as a 🏦 House Fund buff.
//   - Fund chips count toward the chip leaders (rd:held), moved by each week's result.
// Redis: hf:m (id -> units), hf:p (price), hf:in (id -> chips waiting to join), hf:out (id -> $ or 'all'), hf:nm (names), hf:wk:<week>,
//   hf:pos:ix / hf:pos:pr (taken-over trades), hf:hist (last FUND.hist weeks), hf:done:<week> (close lock), bf:hf (member luck).
import { kv, money, takeChips, weekKey, weekStart, expOnce, KEEP_WEEKS } from './_blackjack.js';
import { postCasino } from './_rewards.js';

export const FUND = { seed: 2000, min: 50, max: 1000, liq: 0.2, hold: 7 * 864e5, floor: 0.10, cut: 0.20, luckPer: 250, luckMax: 3, hist: 26, keep: 120 * 86400 };
const DAY = 864e5, r2 = n => Math.round((+n || 0) * 100) / 100;
const num = a => { const o = {}; for (let k = 0; k < (a || []).length; k += 2) o[a[k]] = +a[k + 1]; return o; };
const str = a => { const o = {}; for (let k = 0; k < (a || []).length; k += 2) o[a[k]] = a[k + 1]; return o; };
const clean = s => String(s || 'Someone').replace(/[*_~`|<>@]/g, '').trim() || 'Someone';
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const day = ms => { const d = new Date(ms); return `${MON[d.getUTCMonth()]} ${d.getUTCDate()}`; };

/** Commands that add to this week's fund (field rides | liq | rake, + = the fund won); n bumps '<field> #'. */
export const fundCmds = (field, amt, n = 0) => { amt = r2(amt); if (!amt && !n) return []; const k = 'hf:wk:' + weekKey();
  return [...(amt ? [['HINCRBYFLOAT', k, field, amt]] : []), ...(n ? [['HINCRBY', k, field + ' #', n]] : []), ...expOnce(k, KEEP_WEEKS)]; };
/** A liquidated trade the fund takes over: kind 'ix' (table ride) or 'pr' (pair). key = unique id, r = the ride JSON. */
export const takeOverCmds = (kind, key, r, now = Date.now()) => [['HSET', 'hf:pos:' + kind, key, JSON.stringify({ ...r, hfAt: now })], ...fundCmds('liq', 0, 1)];
/** Luck while you're in: -1 per FUND.luckPer, down to -FUND.luckMax. */
export const fundLuck = v => -Math.min(FUND.luckMax, Math.floor((+v || 0) / FUND.luckPer));
/** Members' part of a week's result R with M in the fund: { raw, got, house } (house = what the floor paid (+) or the cut kept (-)). */
export function membersPart(R, M) {
  if (!(M > 0)) return { raw: 0, got: 0, house: 0 };
  const raw = r2(R * M / (M + FUND.seed));
  if (raw < -FUND.floor * M) { const got = r2(-FUND.floor * M); return { raw, got, house: r2(got - raw) }; }
  if (raw > 0) { const got = r2(raw * (1 - FUND.cut)); return { raw, got, house: r2(got - raw) }; }
  return { raw, got: raw, house: 0 };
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
  const [wkRaw, mRaw, pRaw, inRaw, outRaw, nmRaw] = await kv(['HGETALL', 'hf:wk:' + lw], ['HGETALL', 'hf:m'], ['GET', 'hf:p'], ['HGETALL', 'hf:in'], ['HGETALL', 'hf:out'], ['HGETALL', 'hf:nm']);
  const W = num(wkRaw), U = num(mRaw), ins = num(inRaw), outs = str(outRaw), nm = str(nmRaw), price = +pRaw || 100;
  const parts = { rides: r2(W.rides), liq: r2(W.liq), rake: r2(W.rake) }, R = r2(parts.rides + parts.liq + parts.rake);
  const M = r2(Object.values(U).reduce((t, u) => t + u * price, 0)), mp = membersPart(R, M);
  const np = M > 0 ? Math.max(0.01, price * (1 + mp.got / M)) : price;
  const cmds = [['SET', 'hf:p', String(np)]];
  if (mp.got) cmds.push(['HINCRBYFLOAT', 'hs:wk:' + lw, 'house fund', -mp.got], ['HINCRBYFLOAT', 'hs:all', 'house fund', -mp.got]);
  for (const [id, u] of Object.entries(U)) { const d = r2(u * (np - price)); if (d) cmds.push(['HINCRBYFLOAT', 'rd:held', id, d]); }
  // cash outs at the new price, then new chips join at it
  const paid = [];
  for (const [id, want] of Object.entries(outs)) {
    const u = U[id] || 0, val = r2(u * np);
    cmds.push(['HDEL', 'hf:out', id]);
    if (!(val > 0)) continue;
    const amt = want === 'all' ? val : r2(Math.min(+want || 0, val)), cut = amt >= val - 0.01 ? u : amt / np;
    if (!(amt > 0)) continue;
    cmds.push(['HINCRBYFLOAT', 'bj:bal', id, amt], ['HINCRBYFLOAT', 'rd:held', id, -amt], cut >= u ? ['HDEL', 'hf:m', id] : ['HINCRBYFLOAT', 'hf:m', id, -cut]);
    U[id] = u - cut; if (U[id] <= 1e-9) delete U[id];
    paid.push({ id, amt });
  }
  for (const [id, amt] of Object.entries(ins)) {
    if (!(amt > 0)) continue;
    cmds.push(['HINCRBYFLOAT', 'hf:m', id, amt / np], ['HDEL', 'hf:in', id]);
    U[id] = (U[id] || 0) + amt / np;
  }
  // member luck for the coming week (until a day after the next close, so a late cron leaves no gap)
  const ids = {}; for (const [id, u] of Object.entries(U)) { const l = fundLuck(u * np); if (l) ids[id] = l; }
  cmds.push(['SET', 'bf:hf', JSON.stringify({ ids, until: weekStart(now) + 8 * DAY })]);
  const size = r2(Object.values(U).reduce((t, u) => t + u * np, 0)), members = Object.keys(U).length;
  const rec = { wk: lw, ...parts, n: +W['rides #'] || 0, l: +W['liq #'] || 0, R, M, got: mp.got, raw: mp.raw, house: mp.house, p: Math.round(np * 1e4) / 1e4, pct: M > 0 ? Math.round(mp.got / M * 1e4) / 100 : 0, size, members, at: now };
  cmds.push(['LPUSH', 'hf:hist', JSON.stringify(rec)], ['LTRIM', 'hf:hist', 0, FUND.hist - 1]);
  await kv(...cmds);
  let posted = null;
  if (M > 0 || members) {
    try { posted = await postCasino({ content: weekText(rec, lw), allowed_mentions: { parse: [] } }); } catch (e) { console.error('fund post', e); posted = 'failed: ' + e.message; }
  }
  return { ...rec, paid: paid.map(p => ({ name: nm[p.id] || p.id, amt: p.amt })), joined: Object.keys(ins).length, posted };
}
/** The Monday #casino post: the fund's numbers only, never anyone's own result. */
function weekText(x, lw) {
  const from = Date.parse(lw + 'T16:00:00Z'), pct = (x.pct > 0 ? '+' : '') + x.pct.toFixed(1) + '%';
  const what = [x.n ? `the other side of **${x.n} ride${x.n === 1 ? '' : 's'}**` : '', x.l ? `**${x.l} liquidation${x.l === 1 ? '' : 's'}**` : ''].filter(Boolean).join(' and ');
  return [`🏦 **House Fund** · week of ${day(from)}`,
    x.M > 0 ? `${what ? 'Took ' + what + ', ' : ''}finished **${pct}**${x.house > 0 ? ' (the house floor covered the rest)' : ''}.` : 'First members are in.',
    `Price **${x.p.toFixed(2)}** · ${x.members} member${x.members === 1 ? '' : 's'} · ${money(x.size).replace('.00', '')} in the fund`,
    `-# Buy in or cash out at thepoker.study/fund · settles every Monday`].join('\n');
}

// ---------- the page: GET /api/fund + POST /api/casino { a: 'hf-in' | 'hf-undo' | 'hf-out' | 'hf-stay' } ----------
/** Everything /fund shows. me = the signed-in player or null. */
export async function fundState(me) {
  const id = me ? me.id : '-', wk = weekKey();
  const [p, mRaw, nmRaw, wkRaw, hist, nIx, nPr, inRaw, out, bal] = await kv(['GET', 'hf:p'], ['HGETALL', 'hf:m'], ['HGETALL', 'hf:nm'], ['HGETALL', 'hf:wk:' + wk], ['LRANGE', 'hf:hist', 0, 11],
    ['HLEN', 'hf:pos:ix'], ['HLEN', 'hf:pos:pr'], ['HGETALL', 'hf:in'], ['HGET', 'hf:out', id], ['HGET', 'bj:bal', id]);
  const price = +p || 100, U = num(mRaw), nm = str(nmRaw), W = num(wkRaw), ins = num(inRaw);
  const list = Object.entries(U).map(([mid, u]) => ({ id: mid, n: clean(nm[mid]), v: r2(u * price), lk: fundLuck(u * price) })).sort((a, b) => b.v - a.v);
  const M = r2(list.reduce((t, x) => t + x.v, 0)), wkR = r2((W.rides || 0) + (W.liq || 0) + (W.rake || 0));
  const mine = me ? { v: r2((U[me.id] || 0) * price), in: r2(ins[me.id] || 0), out: out || null, bal: r2(bal), lk: fundLuck((U[me.id] || 0) * price) } : null;
  return {
    price: Math.round(price * 100) / 100, size: M, members: list, pending: r2(Object.values(ins).reduce((t, x) => t + x, 0)), joining: Object.keys(ins).length,
    week: { wk, end: weekStart() + 7 * DAY, rides: r2(W.rides), n: +W['rides #'] || 0, liq: r2(W.liq), l: +W['liq #'] || 0, rake: r2(W.rake), R: wkR, est: membersPart(wkR, M) },
    held: (+nIx || 0) + (+nPr || 0), hist: (hist || []).map(s => { try { return JSON.parse(s); } catch (e) { return null; } }).filter(Boolean),
    me: mine, cfg: { seed: FUND.seed, min: FUND.min, max: FUND.max, liq: FUND.liq, floor: FUND.floor, cut: FUND.cut, luckPer: FUND.luckPer, luckMax: FUND.luckMax }
  };
}
const GIVE_BACK = "local v=redis.call('HGET',KEYS[1],ARGV[1]) if v then redis.call('HDEL',KEYS[1],ARGV[1]) end return v";
/** The /fund buttons. b = the POST body. Returns { ok, ... } or { err }. */
export async function fundAction(me, b) {
  if (b.a === 'hf-in') {
    const amt = r2(+b.amt);
    if (!(amt >= FUND.min)) return { err: `Buy in at least ${money(FUND.min)}.` };
    const [p, u, pend, out] = await kv(['GET', 'hf:p'], ['HGET', 'hf:m', me.id], ['HGET', 'hf:in', me.id], ['HGET', 'hf:out', me.id]);
    if (out) return { err: "You're cashing out at the next close. Stay in first, then add more." };
    const have = r2((+u || 0) * (+p || 100) + (+pend || 0));
    if (have + amt > FUND.max + 0.001) return { err: have >= FUND.max ? `You're at the ${money(FUND.max).replace('.00', '')} limit.` : `You can add up to ${money(FUND.max - have)} more.` };
    const took = await takeChips(me.id, amt);
    if (took.short) return { err: took.had === null ? "You don't have any chips yet. Use /daily to get some free." : `You only have ${money(took.had)}.` };
    await kv(['HINCRBYFLOAT', 'hf:in', me.id, amt], ['HINCRBYFLOAT', 'rd:held', me.id, amt], ['HSET', 'hf:nm', me.id, clean(me.name)]);
    say(`🏦 **${clean(me.name)}** bought into the House Fund.`);
    return { ok: true, bal: took.bal };
  }
  if (b.a === 'hf-undo') {
    const [v] = await kv(['EVAL', GIVE_BACK, 1, 'hf:in', me.id]);
    if (!(+v > 0)) return { err: 'Nothing waiting to join.' };
    const [bal] = await kv(['HINCRBYFLOAT', 'bj:bal', me.id, +v], ['HINCRBYFLOAT', 'rd:held', me.id, -v]);
    return { ok: true, bal: +bal };
  }
  if (b.a === 'hf-out') {
    const [u] = await kv(['HGET', 'hf:m', me.id]);
    if (!(+u > 0)) return { err: "You're not in the fund yet." };
    const all = b.amt === 'all';
    if (!all && !(+b.amt > 0)) return { err: 'Pick how much to cash out.' };
    const amt = all || +b.amt >= (+u) * (+(await kv(['GET', 'hf:p']))[0] || 100) - 0.01 ? 'all' : String(r2(+b.amt));
    await kv(['HSET', 'hf:out', me.id, amt]);
    return { ok: true };
  }
  if (b.a === 'hf-stay') { await kv(['HDEL', 'hf:out', me.id]); return { ok: true }; }
  return { err: 'Unknown action.' };
}
const say = text => postCasino({ content: text, allowed_mentions: { parse: [] } }).catch(e => console.error('fund say', e));
