// Tables on the Board (Dec 2026, Renato's "ship", mockup = the Board artifact's TABLES tab, https://claude.ai/artifact/1fgkRzQx75seJ6MPrS1bZ6):
// index stocks $STUDY (players vs the house: every hand that moves a player stock) and $BJ $FREE $MAD $UTH $BAC (one game each).
// Prices: INDEX in _blackjack.js (one EVAL per hand). Rides on a table are PRICE BETS, not a slice per hand (player rides stay per hand):
//   - $5-$500, one ride per table per person. Back = you win when the price goes up, Fade = bet on the house (price goes down).
//   - Value = amount x (1 + TABLE.lev (5) x the price move since you got in), so $STUDY +1% = +5% for a backer, -5% for a fader.
//   - Close any time; profit pays TABLE.fee less (95%, like Banker). A ride worth $0 or less is gone (Rug Pulled), on the hand that does it
//     (ix:trg, see below) or by the 5-minute scheduler's check ~every 25 minutes. The quarter close settles every table ride at that quarter's last price.
//   - Results go to the house books as 'riding' + rakeback like Back them rides (bookCmds in _ride.js). Every start and close posts in #casino.
//   - Titles (Renato's picks, ac:n): Index Fund ixfund ($STUDY ride, back or fade, open 7 days), Team Player ixteam ($250 won backing $STUDY),
//     The House Always Wins ixhouse ($250 won fading $STUDY), Diamond Hands ixdiamond (close up 50%+), Paper Hands ixpaper (close within a
//     minute), Rug Pulled ixrug (lose a whole ride), Bull Run ixbull (backing $STUDY in a week it ends up 10%+, Monday cron tablesWeek).
// Redis: ix:on hash '<player id>|<key>' -> ride JSON { a amount, f 1 = fade, e log price in, q quarter, s start ms, nm name, k key };
//   rd:held (shared with Back them) counts the amount toward the chip leaders; rd:done:<id> gets finished table rides too (ix: 1);
//   ix:wk 'quarter|log price' of $STUDY at the last Monday cron (Bull Run); ix:sw (old 25-minute sweep gate, unused since Dec 12 2026: the sweep now goes by the clock).
import { kv, kvHooks, money, takeChips, quarterOf, INDEX, FEED_KEEP } from './_blackjack.js';
import { say, bookCmds } from './_ride.js';
import { FUND, fundCmds } from './_fund.js';
import { CAS, TAKE, priceEdit, noteAdd, editOpts, editRow, editModal, editId, boxFields, applyBox } from './_edit.js';

// Same ticket as player rides (Renato, Dec 11 2026): Quick = $10-100, 5x, no end; Advanced = any $5-500, how much it moves (TABLE.levs, in the spot
// player rides have "per hand"), ride for no end / session (closes after TABLE.idle with no hand at that table) / 10 / 20 / 40 of that table's hands,
// take profit / stop loss on the ride's net. Those close on the hand that crosses them: _tables.js keeps ix:trg '<key>' = 'lo|hi|f' (the nearest
// closing log prices of all rides on that table, f = 1 when one counts hands) and ix:trg 'ses' = 1 while a session ride is open; INDEX_LUA reads it
// each hand (one HMGET) and kv() calls checkTables through kvHooks.onIndex when one is crossed.
export const TABLE = { lev: 5, levs: [2, 5, 10, 20], durs: ['gtc', 's', 10, 20, 40], idle: 10 * 60e3, fee: 0.05, lo: 5, hi: 500, amts: [10, 25, 50, 100], fund: 7 * 86400e3, paper: 60e3, diamond: 0.5, bull: 0.10,
  keys: Object.keys(INDEX.names), titles: { team: 250, house: 250 } };
const r2 = n => Math.round(n * 100) / 100;
const clean = s => String(s || 'Someone').replace(/[*_~`|]/g, '');
const px = lp => { const v = 100 * Math.exp(+lp || 0); return v.toFixed(v < 10 ? 3 : 2); };
/** What a table ride is worth at log price lp (never below 0). */
const levOf = r => +r.lev || TABLE.lev;
export const worth = (r, lp) => Math.max(0, r2(r.a * (1 + levOf(r) * (r.f ? -1 : 1) * (Math.exp((+lp || 0) - r.e) - 1))));
/** The log prices where a ride closes by itself: [lo, hi] (null = never on that side). Gain g = a x lev x side x (e^(lp - e) - 1);
 *  take profit = g after the fee >= tp, stop loss = g <= -sl, and g <= -a is $0 (rugged). */
function bounds(r) {
  const aL = r.a * levOf(r), up = G => Math.log(1 + G / aL), dn = G => G >= aL ? null : Math.log(1 - G / aL);
  const L = r.a * (1 - FUND.liq), loss = Math.min(+r.sl || L, L), win = +r.tp ? r.tp / (1 - TABLE.fee) : 0;
  const [lo, hi] = r.f ? [win ? dn(win) : null, up(loss)] : [dn(loss), win ? up(win) : null];
  return [lo === null ? null : r.e + lo, hi === null ? null : r.e + hi];
}
/** Rewrites ix:trg from every open table ride (after a start or a close). */
async function refreshTrg(raw = null) {
  if (!raw) [raw] = await kv(['HGETALL', 'ix:on']);
  const t = {}, q = quarterOf(); let ses = 0;
  for (const [, r] of rides(raw)) {
    if (r.q !== q) continue;
    const x = t[r.k] = t[r.k] || { lo: null, hi: null, f: 0 }, [lo, hi] = bounds(r);
    if (lo !== null) x.lo = x.lo === null ? lo : Math.max(x.lo, lo);
    if (hi !== null) x.hi = x.hi === null ? hi : Math.min(x.hi, hi);
    if (+r.mx) x.f = 1;
    if (r.ses) ses = 1;
  }
  const f = v => v === null ? '' : v.toFixed(6);
  await kv(['DEL', 'ix:trg'], ['HSET', 'ix:trg', 'ses', ses, ...Object.entries(t).flatMap(([k, x]) => [k, `${f(x.lo)}|${f(x.hi)}|${x.f}`])]);
}
const DONE_KEEP = 30 * 86400;
const pick = a => a[Math.floor(Math.random() * a.length)];
const LINES = {
  back: ['📈 {R} bought {A} of {T} at {P}.', '📈 {R} is long {T} ({A} at {P}). Believes in the people.', '🐂 {R} put {A} on {T} at {P}. Bullish.'],
  fade: ['🏦 {R} is betting on the house: faded {T} ({A} at {P}).', '📉 {R} shorted {T} ({A} at {P}). The house thanks you.', '🧊 {R} faded {T} at {P} ({A}). Cold.'],
  won: ['💰 {R} closed {T}: **+{A}** ({I} → {P}).', '📈 {R} cashed out of {T} for **+{A}**.'],
  lost: ['📉 {R} closed {T}: **-{A}** ({I} → {P}).', '🫠 {R} gave up on {T}: **-{A}**.'],
  even: ['🤷 {R} closed {T} and broke even.'],
  bust: ['🪦 {R}\'s {T} ride got rugged: **-{A}**.'],
  liq: ['🪦 {R}\'s {T} ride got liquidated: **-{A}**. 🏦 The House Fund takes it from here.']
};
const fill = (t, v) => t.replaceAll('{R}', `**${clean(v.r)}**`).replaceAll('{T}', `**${v.t}**`).replaceAll('{A}', v.a || '').replaceAll('{P}', v.p || '').replaceAll('{I}', v.i || '');

/** Opens a table ride: me = { id, name }, k = all|bj|fb|mad|uth|bac|tc, amt $5-$500, fade = bet on the house,
 *  opt (Advanced) = { lev 2|5|10|20, dur 'gtc'|'s'|10|20|40, tp, sl }; left out = Quick (5x, no end). { ok, k, t, at } or { err }. */
export async function startTable(me, k, amt, fade = false, opt = {}) {
  if (!TABLE.keys.includes(k)) return { err: 'Pick a table.' };
  amt = r2(+amt);
  if (!(amt >= TABLE.lo && amt <= TABLE.hi)) return { err: `Pick ${money(TABLE.lo)} to ${money(TABLE.hi)}.` };
  const f = me.id + '|' + k, q = quarterOf(), t = INDEX.names[k];
  const [have, lp] = await kv(['HEXISTS', 'ix:on', f], ['HGET', 'ix:lp:' + q, k]);
  if (+have) return { err: `You already have a ride on ${t}. Close it first.` };
  const took = await takeChips(me.id, amt);
  if (took.short) return { err: took.had === null ? "You don't have any chips yet. Use /daily to get some free." : `You only have ${money(took.had)}.` };
  const lev = TABLE.levs.includes(+opt.lev) ? +opt.lev : TABLE.lev, dur = TABLE.durs.includes(opt.dur) ? opt.dur : TABLE.durs.includes(+opt.dur) ? +opt.dur : 'gtc';
  const tp = Math.min(100000, Math.max(0, r2(+opt.tp || 0))), sl = Math.min(100000, Math.max(0, r2(+opt.sl || 0)));
  const now = Date.now(), r = { a: amt, e: +lp || 0, q, s: now, nm: me.name, k, ...(fade ? { f: 1 } : {}), ...(lev !== TABLE.lev ? { lev } : {}),
    ...(typeof dur === 'number' ? { mx: dur } : {}), ...(dur === 's' ? { ses: 1 } : {}), ...(tp ? { tp } : {}), ...(sl ? { sl } : {}) };
  const [got] = await kv(['HSETNX', 'ix:on', f, JSON.stringify(r)], ['HINCRBYFLOAT', 'rd:held', me.id, amt]);
  if (!+got) { await kv(['HINCRBYFLOAT', 'bj:bal', me.id, amt], ['HINCRBYFLOAT', 'rd:held', me.id, -amt]); return { err: `You already have a ride on ${t}.` }; }
  await refreshTrg().catch(e => console.error('table trg', e));
  say(fill(pick(LINES[fade ? 'fade' : 'back']), { r: me.name, t, a: money(amt), p: px(r.e) }));
  return { ok: true, k, t, at: px(r.e), amt, fade: !!fade, lev };
}

/** Settles one table ride at log price lp. why = 'stop' | 'bust' | 'q' (quarter close) | 'tp' | 'sl' | 'hands' | 'idle'. HDEL first, so a ride pays once.
 *  Returns what the player sees (also kept in rd:done) or null when it was already settled. */
async function settle(id, r0, lp, why, quiet = false) {
  const [got] = await kv(['EVAL', TAKE, 1, 'ix:on', id + '|' + r0.k]);   // get + delete: pays once, on the latest version (after any edit, _edit.js)
  if (!got) return null;
  let r = r0; try { r = JSON.parse(got); } catch (e) {}
  const rawV = worth(r, lp);
  if ((why === 'bust' || why === 'liq') && rawV > r.a * FUND.liq) why = 'stop';
  const now = Date.now(), v = why === 'bust' || why === 'liq' ? 0 : rawV, gain = r2(v - r.a);
  const pay = gain > 0 ? r2(r.a + gain * (1 - TABLE.fee)) : v, net = r2(pay - r.a), t = INDEX.names[r.k];
  const cmds = [['HINCRBYFLOAT', 'rd:held', id, -r.a], ...bookCmds(id, net, r.a)];
  if (pay > 0) cmds.push(['HINCRBYFLOAT', 'bj:bal', id, pay]);
  if (why === 'liq') cmds.push(...fundCmds('liq', rawV, 1));   // House Fund books the leftover <=20% value immediately
  const n = [];
  if (r.k === 'all' && net > 0) n.push(['HINCRBYFLOAT', 'ac:n:' + id, r.f ? 'ixhouse' : 'ixteam', net]);
  if (why !== 'bust' && why !== 'liq' && net >= r.a * TABLE.diamond) n.push(['HSET', 'ac:n:' + id, 'ixdiamond', 1]);
  if (why === 'stop' && now - r.s < TABLE.paper) n.push(['HSET', 'ac:n:' + id, 'ixpaper', 1]);
  if (v <= 0) n.push(['HSET', 'ac:n:' + id, 'ixrug', 1]);
  if (r.k === 'all' && now - r.s >= TABLE.fund) n.push(['HSET', 'ac:n:' + id, 'ixfund', 1]);
  if (n.length) cmds.push(...n, ['SADD', 'ac:dirty', id]);
  if (net > 0) cmds.push(['LPUSH', 'cas:feed', JSON.stringify({ id, name: r.nm, game: 'riding', why: `${r.f ? 'faded' : 'backed'} ${t}`, net, src: 'site', at: now })], ['LTRIM', 'cas:feed', 0, FEED_KEEP - 1]);
  const seen = { ix: 1, lev: levOf(r), k: r.k, a: r.a, st: r.s, pn: t, d: r.f ? 1 : 0, n: 0, profit: net, back: pay, why, in: px(r.e), out: px(lp), at: now };
  cmds.push(['LPUSH', 'rd:done:' + id, JSON.stringify(seen)], ['LTRIM', 'rd:done:' + id, 0, 4], ['EXPIRE', 'rd:done:' + id, DONE_KEEP]);
  await kv(...cmds);
  if (!quiet) say(fill(pick(LINES[why === 'bust' || why === 'liq' ? why : net > 0 ? 'won' : net < 0 ? 'lost' : 'even']), { r: r.nm, t, a: money(Math.abs(net)), i: px(r.e), p: px(lp) }));
  if (why !== 'q') await refreshTrg().catch(e => console.error('table trg', e));
  return seen;
}

/** The player closes a table ride. { done } or { err }. */
export async function stopTable(me, k) {
  const [raw] = await kv(['HGET', 'ix:on', me.id + '|' + k]);
  if (!raw) return { err: 'That ride already ended.' };
  const r = JSON.parse(raw), [lp] = await kv(['HGET', 'ix:lp:' + r.q, r.k]);
  const done = await settle(me.id, r, +lp || 0, r.q !== quarterOf() ? 'q' : 'stop');
  return done ? { done } : { err: 'That ride already ended.' };
}

/** Edits your ride on table k: o = editOpts() from _edit.js (add / take / lev / stop). { ok, msg } or { err }. Compare-and-set like pairs. */
export async function editTable(me, k, o) {
  const f = me.id + '|' + k, [raw] = await kv(['HGET', 'ix:on', f]);
  if (!raw) return { err: 'That ride already ended.' };
  const r = JSON.parse(raw);
  if (r.q !== quarterOf()) return { err: 'That ride is closing with the quarter.' };
  const [lpRaw] = await kv(['HGET', 'ix:lp:' + r.q, r.k]), lp = +lpRaw || 0;
  const ed = priceEdit(r, lp, r.f ? -1 : 1, o, { L: TABLE.lev, levs: TABLE.levs, fee: TABLE.fee, hi: TABLE.hi, liq: FUND.liq });
  if (ed.err) return { err: ed.err };
  if (ed.cost) { const took = await takeChips(me.id, ed.cost); if (took.short) return { err: took.had === null ? "You don't have any chips yet." : `You only have ${money(took.had)}.` }; }
  const n = { ...ed.r, ...(ed.add ? { ad: noteAdd(r, ed.add) } : {}) };
  const [ok] = await kv(['EVAL', CAS, 1, 'ix:on', f, raw, JSON.stringify(n)]);
  if (!+ok) { if (ed.cost) await kv(['HINCRBYFLOAT', 'bj:bal', me.id, ed.cost]); return { err: 'That ride just changed. Try again.' }; }
  const cmds = [];
  if (ed.cost) cmds.push(['HINCRBYFLOAT', 'rd:held', me.id, ed.cost]);
  if (ed.pay || ed.wager) cmds.push(['HINCRBYFLOAT', 'rd:held', me.id, -ed.wager], ['HINCRBYFLOAT', 'bj:bal', me.id, ed.pay], ...bookCmds(me.id, ed.net, ed.wager));
  if (ed.net > 0 && r.k === 'all') cmds.push(['HINCRBYFLOAT', 'ac:n:' + me.id, r.f ? 'ixhouse' : 'ixteam', ed.net], ['SADD', 'ac:dirty', me.id]);
  if (cmds.length) await kv(...cmds);
  await refreshTrg().catch(e => console.error('table trg', e));   // the closing prices moved
  const t = INDEX.names[k];
  const msg = o.op === 'add' ? `Added ${money(ed.cost)} to ${t}: now ${money(n.a)} in at ${px(n.e)}.` : o.op === 'take' ? `${money(ed.pay)} back in your chips (${ed.net >= 0 ? '+' : '-'}${money(Math.abs(ed.net))}). ${money(n.a)} still in.`
    : o.op === 'lev' ? `${t} now moves ${levOf(n)}x, in at ${px(n.e)}.` : `Auto-stop ${n.tp || n.sl ? [n.tp ? `+${money(n.tp)}` : '', n.sl ? `-${money(n.sl)}` : ''].filter(Boolean).join(' / ') : 'off'}.`;
  return { ok: true, msg };
}

/** kv() hook: a hand at these tables crossed a ride's closing price (or a table has hands-limited rides). Closes what's due. */
export async function checkTables(keys) {
  const q = quarterOf(), [raw, lpRaw] = await kv(['HGETALL', 'ix:on'], ['HGETALL', 'ix:lp:' + q]);
  const LP = {}; for (let j = 0; j < (lpRaw || []).length; j += 2) LP[lpRaw[j]] = +lpRaw[j + 1];
  const mine = rides(raw).filter(([, r]) => keys.includes(r.k) && r.q === q);
  let H = null;
  for (const [id, r] of mine) {
    const lp = LP[r.k] || 0, v = worth(r, lp), g = r2(v - r.a), net = g > 0 ? r2(g * (1 - TABLE.fee)) : g;
    let why = v <= 0 ? 'bust' : v <= r.a * FUND.liq ? 'liq' : r.tp && net >= r.tp ? 'tp' : r.sl && net <= -r.sl ? 'sl' : null;
    if (!why && +r.mx) {
      if (!H) { const [h] = await kv(['LRANGE', 'ix:h:' + q, 0, 999]); H = (h || []).map(x => String(x).split('|')); }
      const n = H.filter(e => +e[0] > r.s && (r.k === 'all' || INDEX.key[e[4]] === r.k)).length;
      if (n >= +r.mx) why = 'hands';
    }
    if (why) await settle(id, r, lp, why).catch(e => console.error('table check', e));
  }
}
kvHooks.onIndex = checkTables;

const rides = raw => { const o = []; for (let i = 0; i < (raw || []).length; i += 2) { try { o.push([String(raw[i]).split('|')[0], JSON.parse(raw[i + 1])]); } catch (e) {} } return o; };

/** From sweepRides (every 5 minutes, gated to ~25): rugs rides worth $0, settles leftovers from an old quarter, gives Index Fund. */
export async function sweepTables(now = Date.now()) {
  const [raw, fpos] = await kv(['HGETALL', 'ix:on'], ['HLEN', 'hf:pos:ix']);
  if (+fpos) await sweepFundIx(now).catch(e => console.error('fund ix', e));
  const all = rides(raw);
  if (!all.length) return 0;
  const q = quarterOf(now), qs = [...new Set(all.map(([, r]) => r.q))], lps = await kv(...qs.map(x => ['HGETALL', 'ix:lp:' + x]));
  const LP = {}; qs.forEach((x, i) => { const o = LP[x] = {}; const a = lps[i] || []; for (let j = 0; j < a.length; j += 2) o[a[j]] = +a[j + 1]; });
  let n = 0;
  let H = null;
  for (const [id, r] of all) {
    const lp = LP[r.q][r.k] || 0;
    if (r.ses && r.q === q) {   // session rides close after TABLE.idle with no hand at that table
      if (!H) { const [h] = await kv(['LRANGE', 'ix:h:' + q, 0, 999]); H = (h || []).map(x => String(x).split('|')); }
      const lastAt = Math.max(r.s, ...H.filter(e => r.k === 'all' || INDEX.key[e[4]] === r.k).slice(0, 1).map(e => +e[0]));
      if (now - lastAt > TABLE.idle) { await settle(id, r, lp, 'idle').catch(e => console.error('table sweep', e)); n++; continue; }
    }
    if (r.q !== q) { await settle(id, r, lp, 'q', true).catch(e => console.error('table sweep', e)); n++; continue; }
    const w = worth(r, lp);
    if (w <= r.a * FUND.liq) { await settle(id, r, lp, w <= 0 ? 'bust' : 'liq').catch(e => console.error('table sweep', e)); n++; continue; }
    // never rewrite the ride here (a close in between would bring it back): the title count only
    if (r.k === 'all' && now - r.s >= TABLE.fund) { const [nw] = await kv(['HSETNX', 'ac:n:' + id, 'ixfund', 1]); if (+nw) await kv(['SADD', 'ac:dirty', id]); }
  }
  if (n) await refreshTrg().catch(e => console.error('table trg', e));
  return n;
}

/** House Fund positions (liquidated table rides, hf:pos:ix '<id>|<key>|<start>'): closed by the sweep FUND.hold after the take-over, at $0,
 *  at the quarter change, or all of them when force (quarter close). What the ride pays then (wins less TABLE.fee) goes to the fund's week as 'liq'. */
export async function sweepFundIx(now = Date.now(), force = false) {
  const [raw] = await kv(['HGETALL', 'hf:pos:ix']);
  const all = []; for (let i = 0; i < (raw || []).length; i += 2) { try { all.push([raw[i], JSON.parse(raw[i + 1])]); } catch (e) {} }
  if (!all.length) return 0;
  const q = quarterOf(now), qs = [...new Set(all.map(([, r]) => r.q))], lps = await kv(...qs.map(x => ['HGETALL', 'ix:lp:' + x]));
  const LP = {}; qs.forEach((x, i) => { const o = LP[x] = {}; const a = lps[i] || []; for (let j = 0; j < a.length; j += 2) o[a[j]] = +a[j + 1]; });
  let n = 0;
  for (const [f, r] of all) {
    const v = worth(r, LP[r.q][r.k] || 0);
    // drain any pre-existing held positions immediately on the next sweep
    if (!(force || r.q !== q || v <= 0 || true)) continue;
    const [gone] = await kv(['HDEL', 'hf:pos:ix', f]);
    if (!+gone) continue;
    const pay = v > r.a ? r2(r.a + (v - r.a) * (1 - TABLE.fee)) : v;
    if (pay > 0) await kv(...fundCmds('liq', pay));
    n++;
  }
  return n;
}

/** Quarter close (from closeQuarter in _ride.js): settles every table ride at its quarter's last price, quietly. Returns the recap line. */
export async function closeTables(old) {
  const [raw, lpRaw] = await kv(['HGETALL', 'ix:on'], ['HGETALL', 'ix:lp:' + old]);
  const LP = {}; for (let j = 0; j < (lpRaw || []).length; j += 2) LP[lpRaw[j]] = +lpRaw[j + 1];
  for (const [id, r] of rides(raw)) {
    const lp = r.q === old ? LP[r.k] || 0 : +(await kv(['HGET', 'ix:lp:' + r.q, r.k]))[0] || 0;
    await settle(id, r, lp, 'q', true).catch(e => console.error('table close', e));
  }
  await sweepFundIx(Date.now(), true).catch(e => console.error('fund ix close', e));
  await refreshTrg().catch(e => console.error('table trg', e));
  if (LP.all === undefined) return '';
  const c = (Math.exp(LP.all) - 1) * 100;
  return `🏦 Players vs the House: **$STUDY** closed at ${px(LP.all)} (${c >= 0 ? '+' : ''}${c.toFixed(1)}%)`;
}

/** Monday cron (roles.js ?weekly=1): Bull Run for everyone backing $STUDY in a week it finished up TABLE.bull (10%+). Returns { change, bulls }. */
export async function tablesWeek(now = Date.now()) {
  const q = quarterOf(now), [wk, lp, raw] = await kv(['GET', 'ix:wk'], ['HGET', 'ix:lp:' + q, 'all'], ['HGETALL', 'ix:on']);
  const cur = +lp || 0, [wq, wlp] = String(wk || '').split('|'), start = !wk ? null : wq === q ? +wlp || 0 : 0;
  await kv(['SET', 'ix:wk', q + '|' + cur, 'EX', 30 * 86400]);
  if (start === null) return { change: null, bulls: 0 };
  const change = Math.exp(cur - start) - 1, bulls = change >= TABLE.bull ? rides(raw).filter(([, r]) => r.k === 'all' && !r.f && r.q === q).map(([id]) => id) : [];
  if (bulls.length) await kv(...bulls.map(id => ['HSET', 'ac:n:' + id, 'ixbull', 1]), ['SADD', 'ac:dirty', ...bulls]);
  return { change: Math.round(change * 10000) / 100, bulls: bulls.length };
}

/** Your table rides for the Board: [{ k, t, a, f, e, s, lev, mx, ses, tp, sl, v (worth now), net (after the fee if it's a win) }]. lp = { key: log price } this quarter. */
export async function myTables(id, lp = null) {
  const [raw, lpRaw] = await kv(['HGETALL', 'ix:on'], ...(lp ? [] : [['HGETALL', 'ix:lp:' + quarterOf()]]));
  if (!lp) { lp = {}; for (let j = 0; j < (lpRaw || []).length; j += 2) lp[lpRaw[j]] = +lpRaw[j + 1]; }
  return rides(raw).filter(([who]) => who === id).map(([, r]) => {
    const v = worth(r, lp[r.k] || 0), g = r2(v - r.a), net = g > 0 ? r2(g * (1 - TABLE.fee)) : g;
    return { k: r.k, t: INDEX.names[r.k], a: r.a, f: r.f ? 1 : 0, e: r.e, s: r.s, lev: levOf(r), mx: +r.mx || 0, ses: r.ses ? 1 : 0, tp: +r.tp || 0, sl: +r.sl || 0, v, net };
  });
}
/** Everyone's table rides (the Board's "money on $X" + public open trades): { key: { b: [{ id, n, a, s, lev, net }], f: [...] } }.
 *  raw = HGETALL ix:on, lp = this quarter's prices (net = what closing now would pay, after the fee). */
export function tableMoney(raw, lp = {}) {
  const out = {}; for (const k of TABLE.keys) out[k] = { b: [], f: [] };
  for (const [id, r] of rides(raw)) if (out[r.k]) {
    const g = r2(worth(r, lp[r.k] || 0) - r.a), net = g > 0 ? r2(g * (1 - TABLE.fee)) : g;
    (r.f ? out[r.k].f : out[r.k].b).push({ id, n: clean(r.nm), a: +r.a || 0, s: +r.s || 0, lev: levOf(r), net });
  }
  return out;
}

// ---------- Discord (Dec 11 2026, Renato's "ship", mockup https://claude.ai/artifact/Lo3C1N5UNDdPabMWHGrTXP C + D) ----------
// /board table:<key> posts the table with a "Back / Fade" button (tableButton below, ids ix:pick:<k>). The tap opens a private picker like the
// player one: Back / Fade x TABLE.amts = the site's Quick ticket (5x, no end; custom amounts, 2x/10x, TP/SL stay on the site). After a tap the
// same private message shows the ride with Close + Refresh. Ids: ix:pick:<k>, ix:go:<k>:<amt>[:f], ix:stop:<k>, ix:ref:<k>.
const eph = (content, components = []) => ({ type: 4, data: { content, flags: 64, components, allowed_mentions: { parse: [] } } });
const upd = (content, components = []) => ({ type: 7, data: { content, components, allowed_mentions: { parse: [] } } });
const ix = (id, label, style = 2, disabled = false) => ({ type: 2, style, label, custom_id: id, ...(disabled ? { disabled: true } : {}) });
/** The private ride view: what it's worth now + Close / Refresh. */
async function rideView(me, k) {
  const mine = (await myTables(me.id)).find(x => x.k === k);
  if (!mine) return null;
  const t = INDEX.names[k], [lp] = await kv(['HGET', 'ix:lp:' + quarterOf(), k]);
  const end = mine.mx ? `Ends after ${mine.mx} table hands.` : mine.ses ? 'Ends after 10 quiet minutes at the table.' : 'Until you close it.';
  const extra = [mine.tp ? `take profit +${money(mine.tp)}` : '', mine.sl ? `stop loss -${money(mine.sl)}` : ''].filter(Boolean).join(' · ');
  return { content: `${mine.f ? '🔻 Fading' : '🎯 Backing'} **${t}** · ${mine.net > 0 ? '+' : mine.net < 0 ? '-' : ''}${money(Math.abs(mine.net))}\n${money(mine.a)} at ${mine.lev}x · in at ${px(mine.e)} · now ${px(+lp || 0)}${extra ? ' · ' + extra : ''}\n${end}`,
    mine, components: [{ type: 1, components: [ix(`ix:stop:${k}`, `Close · ${money(Math.max(0, mine.a + mine.net))} back`), ix(`ix:ref:${k}`, 'Refresh')] }, editRow('ix', k)] };
}
/** me = { id, name } of whoever pressed. Returns the interaction response body. */
export async function tableButton(me, customId, box = null) {
  const [, act, k, amt, side] = String(customId).split(':');
  if (!TABLE.keys.includes(k)) return eph('Unknown table.');
  const t = INDEX.names[k];
  if (act === 'ed' || act === 'edm' || act === 'eds') {   // edit your ride (_edit.js)
    const e = editId(customId), v0 = await rideView(me, k);
    if (!v0) return upd(`Your ${t} ride already ended.`);
    if (act === 'edm') return editModal('ix', k, v0.mine, 'price', `${v0.mine.f ? 'Fading' : 'Backing'} ${t}`);
    const fn = o => editTable(me, k, o);
    const r = act === 'ed' ? await fn(editOpts({ op: e.op, x: e.x })) : await applyBox(boxFields(box), v0.mine, fn);
    const v = await rideView(me, k);
    return v ? upd(`${r.err ? '⚠️ ' + r.err : '✅ ' + r.msg}\n\n${v.content}`, v.components) : upd(r.err || r.msg);
  }
  if (act === 'pick') {
    const v = await rideView(me, k);
    if (v) return eph(v.content, v.components);
    const [lp] = await kv(['HGET', 'ix:lp:' + quarterOf(), k]);
    const amts = f => TABLE.amts.map(a => ix(`ix:go:${k}:${a}${f}`, money(a).replace('.00', ''), f ? 4 : 3));
    const who = k === 'all' ? 'the players' : 'its players';
    return eph(`**${t} at ${px(+lp || 0)}**\n**Back** = bet ${who} run hot. **Fade** = bet on the house.\nEvery 1% it moves = ${TABLE.lev}% of your ride. Close any time, wins pay ${Math.round((1 - TABLE.fee) * 100)}%. More options on the Board: <https://www.thepoker.study/board>`,
      [{ type: 1, components: [ix(`ix:x:${k}:b`, '🎯 Back', 2, true), ...amts('')] }, { type: 1, components: [ix(`ix:x:${k}:f`, '🔻 Fade', 2, true), ...amts(':f')] }]);
  }
  if (act === 'go') {
    if (!TABLE.amts.includes(+amt)) return upd('Pick an amount.');
    const r = await startTable(me, k, +amt, side === 'f');
    if (r.err) { const v = await rideView(me, k); return v ? upd(`${r.err}\n\n${v.content}`, v.components) : upd(r.err); }
    const v = await rideView(me, k);
    return v ? upd(v.content, v.components) : upd(`${r.fade ? '🔻 Fading' : '🎯 Backing'} **${t}** at ${r.at} (${money(r.amt)}).`);
  }
  if (act === 'ref') { const v = await rideView(me, k); return v ? upd(v.content, v.components) : upd(`Your ${t} ride already ended.`); }
  if (act === 'stop') {
    const r = await stopTable(me, k);
    if (r.err) return upd(r.err);
    const d = r.done;
    return upd(`${d.d ? '🔻 Closed your fade on' : '🎯 Closed your ride on'} **${t}** (${d.in} → ${d.out}): ${d.profit > 0 ? `won **+${money(d.profit)}**` : d.profit < 0 ? `down ${money(-d.profit)}` : 'even'}. ${money(d.back)} back in your chips.`);
  }
  return eph('Unknown button.');
}
