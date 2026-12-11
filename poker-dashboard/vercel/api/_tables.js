// Tables on the Board (Dec 2026, Renato's "ship", mockup = the Board artifact's TABLES tab, https://claude.ai/artifact/1fgkRzQx75seJ6MPrS1bZ6):
// index stocks $STUDY (players vs the house: every hand that moves a player stock) and $BJ $FREE $MAD $UTH $BAC (one game each).
// Prices: INDEX in _blackjack.js (one EVAL per hand). Rides on a table are PRICE BETS, not a slice per hand (player rides stay per hand):
//   - $5-$500, one ride per table per person. Back = you win when the price goes up, Fade = bet on the house (price goes down).
//   - Value = amount x (1 + TABLE.lev (5) x the price move since you got in), so $STUDY +1% = +5% for a backer, -5% for a fader.
//   - Close any time; profit pays TABLE.fee less (95%, like Banker). A ride worth $0 or less is gone (Rug Pulled), checked every
//     ~25 minutes by the 5-minute scheduler and on close. The quarter close settles every table ride at that quarter's last price.
//   - Results go to the house books as 'riding' + rakeback like Back them rides (bookCmds in _ride.js). Every start and close posts in #casino.
//   - Titles (Renato's picks, ac:n): Index Fund ixfund ($STUDY ride, back or fade, open 7 days), Team Player ixteam ($250 won backing $STUDY),
//     The House Always Wins ixhouse ($250 won fading $STUDY), Diamond Hands ixdiamond (close up 50%+), Paper Hands ixpaper (close within a
//     minute), Rug Pulled ixrug (lose a whole ride), Bull Run ixbull (backing $STUDY in a week it ends up 10%+, Monday cron tablesWeek).
// Redis: ix:on hash '<player id>|<key>' -> ride JSON { a amount, f 1 = fade, e log price in, q quarter, s start ms, nm name, k key };
//   rd:held (shared with Back them) counts the amount toward the chip leaders; rd:done:<id> gets finished table rides too (ix: 1);
//   ix:wk 'quarter|log price' of $STUDY at the last Monday cron (Bull Run); ix:sw the sweep's 25-minute gate.
import { kv, money, takeChips, quarterOf, INDEX, FEED_KEEP } from './_blackjack.js';
import { say, bookCmds } from './_ride.js';

export const TABLE = { lev: 5, fee: 0.05, lo: 5, hi: 500, amts: [10, 25, 50, 100], fund: 7 * 86400e3, paper: 60e3, diamond: 0.5, bull: 0.10,
  keys: Object.keys(INDEX.names), titles: { team: 250, house: 250 } };
const r2 = n => Math.round(n * 100) / 100;
const clean = s => String(s || 'Someone').replace(/[*_~`|]/g, '');
const px = lp => { const v = 100 * Math.exp(+lp || 0); return v.toFixed(v < 10 ? 3 : 2); };
/** What a table ride is worth at log price lp (never below 0). */
export const worth = (r, lp) => Math.max(0, r2(r.a * (1 + TABLE.lev * (r.f ? -1 : 1) * (Math.exp((+lp || 0) - r.e) - 1))));
const DONE_KEEP = 30 * 86400;
const pick = a => a[Math.floor(Math.random() * a.length)];
const LINES = {
  back: ['📈 {R} bought {A} of {T} at {P}.', '📈 {R} is long {T} ({A} at {P}). Believes in the people.', '🐂 {R} put {A} on {T} at {P}. Bullish.'],
  fade: ['🏦 {R} is betting on the house: faded {T} ({A} at {P}).', '📉 {R} shorted {T} ({A} at {P}). The house thanks you.', '🧊 {R} faded {T} at {P} ({A}). Cold.'],
  won: ['💰 {R} closed {T}: **+{A}** ({I} → {P}).', '📈 {R} cashed out of {T} for **+{A}**.'],
  lost: ['📉 {R} closed {T}: **-{A}** ({I} → {P}).', '🫠 {R} gave up on {T}: **-{A}**.'],
  even: ['🤷 {R} closed {T} and broke even.'],
  bust: ['🪦 {R}\'s {T} ride got rugged: **-{A}**.']
};
const fill = (t, v) => t.replaceAll('{R}', `**${clean(v.r)}**`).replaceAll('{T}', `**${v.t}**`).replaceAll('{A}', v.a || '').replaceAll('{P}', v.p || '').replaceAll('{I}', v.i || '');

/** Opens a table ride: me = { id, name }, k = all|bj|fb|mad|uth|bac, amt $5-$500, fade = bet on the house. { ok, k, t, at } or { err }. */
export async function startTable(me, k, amt, fade = false) {
  if (!TABLE.keys.includes(k)) return { err: 'Pick a table.' };
  amt = r2(+amt);
  if (!(amt >= TABLE.lo && amt <= TABLE.hi)) return { err: `Pick ${money(TABLE.lo)} to ${money(TABLE.hi)}.` };
  const f = me.id + '|' + k, q = quarterOf(), t = INDEX.names[k];
  const [have, lp] = await kv(['HEXISTS', 'ix:on', f], ['HGET', 'ix:lp:' + q, k]);
  if (+have) return { err: `You already have a ride on ${t}. Close it first.` };
  const took = await takeChips(me.id, amt);
  if (took.short) return { err: took.had === null ? "You don't have any chips yet. Use /daily to get some free." : `You only have ${money(took.had)}.` };
  const r = { a: amt, e: +lp || 0, q, s: Date.now(), nm: me.name, k, ...(fade ? { f: 1 } : {}) };
  const [got] = await kv(['HSETNX', 'ix:on', f, JSON.stringify(r)], ['HINCRBYFLOAT', 'rd:held', me.id, amt]);
  if (!+got) { await kv(['HINCRBYFLOAT', 'bj:bal', me.id, amt], ['HINCRBYFLOAT', 'rd:held', me.id, -amt]); return { err: `You already have a ride on ${t}.` }; }
  say(fill(pick(LINES[fade ? 'fade' : 'back']), { r: me.name, t, a: money(amt), p: px(r.e) }));
  return { ok: true, k, t, at: px(r.e), amt, fade: !!fade };
}

/** Settles one table ride at log price lp. why = 'stop' | 'bust' | 'q' (quarter close). HDEL first, so a ride pays once.
 *  Returns what the player sees (also kept in rd:done) or null when it was already settled. */
async function settle(id, r, lp, why, quiet = false) {
  const [gone] = await kv(['HDEL', 'ix:on', id + '|' + r.k]);
  if (!+gone) return null;
  const now = Date.now(), v = why === 'bust' ? 0 : worth(r, lp), gain = r2(v - r.a);
  const pay = gain > 0 ? r2(r.a + gain * (1 - TABLE.fee)) : v, net = r2(pay - r.a), t = INDEX.names[r.k];
  const cmds = [['HINCRBYFLOAT', 'rd:held', id, -r.a], ...bookCmds(id, net, r.a)];
  if (pay > 0) cmds.push(['HINCRBYFLOAT', 'bj:bal', id, pay]);
  const n = [];
  if (r.k === 'all' && net > 0) n.push(['HINCRBYFLOAT', 'ac:n:' + id, r.f ? 'ixhouse' : 'ixteam', net]);
  if (why !== 'bust' && net >= r.a * TABLE.diamond) n.push(['HSET', 'ac:n:' + id, 'ixdiamond', 1]);
  if (why === 'stop' && now - r.s < TABLE.paper) n.push(['HSET', 'ac:n:' + id, 'ixpaper', 1]);
  if (v <= 0) n.push(['HSET', 'ac:n:' + id, 'ixrug', 1]);
  if (r.k === 'all' && now - r.s >= TABLE.fund) n.push(['HSET', 'ac:n:' + id, 'ixfund', 1]);
  if (n.length) cmds.push(...n, ['SADD', 'ac:dirty', id]);
  if (net > 0) cmds.push(['LPUSH', 'cas:feed', JSON.stringify({ id, name: r.nm, game: 'riding', why: `${r.f ? 'faded' : 'backed'} ${t}`, net, src: 'site', at: now })], ['LTRIM', 'cas:feed', 0, FEED_KEEP - 1]);
  const seen = { ix: 1, k: r.k, pn: t, d: r.f ? 1 : 0, n: 0, profit: net, back: pay, why, in: px(r.e), out: px(lp), at: now };
  cmds.push(['LPUSH', 'rd:done:' + id, JSON.stringify(seen)], ['LTRIM', 'rd:done:' + id, 0, 4], ['EXPIRE', 'rd:done:' + id, DONE_KEEP]);
  await kv(...cmds);
  if (!quiet) say(fill(pick(LINES[why === 'bust' ? 'bust' : net > 0 ? 'won' : net < 0 ? 'lost' : 'even']), { r: r.nm, t, a: money(Math.abs(net)), i: px(r.e), p: px(lp) }));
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

const rides = raw => { const o = []; for (let i = 0; i < (raw || []).length; i += 2) { try { o.push([String(raw[i]).split('|')[0], JSON.parse(raw[i + 1])]); } catch (e) {} } return o; };

/** From sweepRides (every 5 minutes, gated to ~25): rugs rides worth $0, settles leftovers from an old quarter, gives Index Fund. */
export async function sweepTables(now = Date.now()) {
  const [raw] = await kv(['HGETALL', 'ix:on']);
  const all = rides(raw);
  if (!all.length) return 0;
  const q = quarterOf(now), qs = [...new Set(all.map(([, r]) => r.q))], lps = await kv(...qs.map(x => ['HGETALL', 'ix:lp:' + x]));
  const LP = {}; qs.forEach((x, i) => { const o = LP[x] = {}; const a = lps[i] || []; for (let j = 0; j < a.length; j += 2) o[a[j]] = +a[j + 1]; });
  let n = 0;
  for (const [id, r] of all) {
    const lp = LP[r.q][r.k] || 0;
    if (r.q !== q) { await settle(id, r, lp, 'q', true).catch(e => console.error('table sweep', e)); n++; continue; }
    if (worth(r, lp) <= 0) { await settle(id, r, lp, 'bust').catch(e => console.error('table sweep', e)); n++; continue; }
    // never rewrite the ride here (a close in between would bring it back): the title count only
    if (r.k === 'all' && now - r.s >= TABLE.fund) { const [nw] = await kv(['HSETNX', 'ac:n:' + id, 'ixfund', 1]); if (+nw) await kv(['SADD', 'ac:dirty', id]); }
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

/** Your table rides for the Board: [{ k, t, a, f, e, s, v (worth now), net (after the fee if it's a win) }]. lp = { key: log price } this quarter. */
export async function myTables(id, lp = null) {
  const [raw, lpRaw] = await kv(['HGETALL', 'ix:on'], ...(lp ? [] : [['HGETALL', 'ix:lp:' + quarterOf()]]));
  if (!lp) { lp = {}; for (let j = 0; j < (lpRaw || []).length; j += 2) lp[lpRaw[j]] = +lpRaw[j + 1]; }
  return rides(raw).filter(([who]) => who === id).map(([, r]) => {
    const v = worth(r, lp[r.k] || 0), g = r2(v - r.a), net = g > 0 ? r2(g * (1 - TABLE.fee)) : g;
    return { k: r.k, t: INDEX.names[r.k], a: r.a, f: r.f ? 1 : 0, e: r.e, s: r.s, v, net };
  });
}
/** Everyone's table rides (the Board's "money on $X"): { key: { b: [{ id, n, a }], f: [...] } }. raw = HGETALL ix:on. */
export function tableMoney(raw) {
  const out = {}; for (const k of TABLE.keys) out[k] = { b: [], f: [] };
  for (const [id, r] of rides(raw)) if (out[r.k]) (r.f ? out[r.k].f : out[r.k].b).push({ id, n: clean(r.nm), a: +r.a || 0 });
  return out;
}
