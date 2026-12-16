// Money flow (/money, Dec 16 2026, Renato's "ship" from mockup https://claude.ai/artifact/VQUjMrMnBNnUBEhjpnD2hb): OWNER-ONLY page that shows
// every chip handed out and taken back, in three separate sources (Renato): Day job (/daily), Poker night (rewards, RSVP, lottery) and the House
// (table games, Board, rakeback, jackpot, perks, staff gifts, /beg, poker free seats, team $25, packs).
//   GET /api/money -> owner only (vercel.json rewrite into discord.js?web=money).
// Where the numbers come from:
//   hs:wk:<week>  the house books (players' result = minus the value). Already there for every house line.
//   mf:wk:<week>  chips from outside the house books (flowCmds in _blackjack.js): day job, payroll trouble, night rewards, rsvp, lottery, team $25, packs.
//   mf:snap       one row per casino day, written by snapFlow in the hour after each 16:00 UTC reset (sweepRides, 5-minute scheduler):
//                 field = the day that just ended ('2026-12-15'), value = JSON { wk, hs, mf, bal, held, n } = that week's books SO FAR + chips in wallets
//                 and in trades at the reset. A day's flow = its row minus the day before (same week). ~6 Redis commands a day, nothing per hand.
import { kv, weekKey, weekStart, lastReset, HOUSE_GAMES, sheetNames } from './_blackjack.js';
import { owedFrom } from './_team.js';
import { OWNER } from './_desk.js';

const DAY = 864e5, WEEK = 7 * DAY, FIRST_WEEK = '2026-11-16', MAX_WEEKS = 16, CACHE_MS = 60e3;
const iso = t => new Date(t).toISOString().slice(0, 10);
const r2 = n => Math.round(n * 100) / 100;
const pairs = a => { const o = {}; for (let k = 0; k + 1 < (a || []).length; k += 2) o[a[k]] = a[k + 1]; return o; };
const nums = a => { const o = {}; for (const [k, v] of Object.entries(pairs(a))) if (+v) o[k] = r2(+v); return o; };
const total = o => r2(Object.values(o).reduce((t, v) => t + (+v || 0), 0));
const clean = s => String(s || 'Someone').replace(/[<>@*_~`|\\]/g, '').trim().slice(0, 40) || 'Someone';

let snapSeen = '';
/** Once, in the hour after a reset: saves the ended day's running week totals + chips out there (see above). */
export async function snapFlow(now = Date.now()) {
  const end = lastReset(now), day = iso(end - DAY);
  if (now - end > 3600e3 || snapSeen === day) return null;
  snapSeen = day;
  const [had] = await kv(['HEXISTS', 'mf:snap', day]);
  if (+had) return null;
  const wk = weekKey(end - 1);
  const [hs, mf, bal, held] = await kv(['HGETALL', 'hs:wk:' + wk], ['HGETALL', 'mf:wk:' + wk], ['HGETALL', 'bj:bal'], ['HGETALL', 'rd:held']);
  const B = nums(bal);
  const row = { wk, hs: nums(hs), mf: nums(mf), bal: total(B), held: total(nums(held)), n: Object.values(B).filter(v => v > 0).length, at: now };
  await kv(['HSETNX', 'mf:snap', day, JSON.stringify(row)]);
  return { day, ...row };
}

/** Field-by-field a - b (only what moved). */
const diff = (a, b) => { const o = {}; for (const k of new Set([...Object.keys(a || {}), ...Object.keys(b || {})])) { const v = r2((+(a || {})[k] || 0) - (+(b || {})[k] || 0)); if (v) o[k] = v; } return o; };

/** Days oldest first: [{ day, wk, hs, mf, bal, held, gap }] where hs/mf are that day's own movement. gap = days since the row before (2+ = a missed snapshot). */
export function flowDays(snapRaw, cur = null, now = Date.now()) {
  const rows = Object.entries(pairs(snapRaw)).map(([day, j]) => { try { return { day, ...JSON.parse(j) }; } catch (e) { return null; } }).filter(Boolean).sort((a, b) => a.day < b.day ? -1 : 1);
  const out = rows.map((r, i) => { const p = rows[i - 1], same = p && p.wk === r.wk;
    return { day: r.day, wk: r.wk, hs: diff(r.hs, same ? p.hs : {}), mf: diff(r.mf, same ? p.mf : {}), bal: r.bal, held: r.held, n: r.n,
      gap: p ? Math.round((Date.parse(r.day) - Date.parse(p.day)) / DAY) : Math.round((Date.parse(r.day) - Date.parse(r.wk)) / DAY) + 1 }; });   // the first row holds its week so far
  if (cur) {   // today so far: this week's books minus the last snapshot of the same week
    const wk = weekKey(now), p = rows[rows.length - 1], same = p && p.wk === wk;
    out.push({ day: iso(lastReset(now)), wk, hs: diff(cur.hs, same ? p.hs : {}), mf: diff(cur.mf, same ? p.mf : {}), bal: cur.bal, held: cur.held, n: cur.n, today: true });
  }
  return out;
}

let cache = null;
async function build(now, sh) {
  const wk = weekKey(now), weeks = [];
  for (let t = weekStart(now); weeks.length < MAX_WEEKS; t -= WEEK) { const w = iso(t); if (w < FIRST_WEEK) break; weeks.push(w); }
  const [snap, net, bal, held, names, jp, ...wr] = await kv(['HGETALL', 'mf:snap'], ['HGETALL', 'rb:wk:' + wk], ['HGETALL', 'bj:bal'], ['HGETALL', 'rd:held'], ['HGETALL', 'bj:name'],
    ['HMGET', 'jp', 'pot', 'wins'], ...weeks.flatMap(w => [['HGETALL', 'hs:wk:' + w], ['HGETALL', 'mf:wk:' + w], ['HGETALL', 'rb:vol:' + w]]));
  const W = weeks.map((w, k) => ({ wk: w, hs: nums(wr[k * 3]), mf: nums(wr[k * 3 + 1]), bets: total(nums(wr[k * 3 + 2])), players: Object.keys(pairs(wr[k * 3 + 2])).length })).reverse();
  const B = nums(bal), H = nums(held), N = pairs(names), sn = sheetNames(sh);
  const wallets = [...new Set([...Object.keys(B), ...Object.keys(H)])].map(id => ({ n: clean(sn[id] || N[id]), b: B[id] || 0, h: H[id] || 0 }))
    .filter(x => x.b > 0 || x.h > 0).sort((a, b) => (b.b + b.h) - (a.b + a.h));
  const curW = W[W.length - 1] || { hs: {}, mf: {} };
  const cur = { hs: curW.hs, mf: curW.mf, bal: total(B), held: total(H), n: Object.values(B).filter(v => v > 0).length };
  return { at: now, wk, days: flowDays(snap, cur, now).slice(-60), weeks: W, owed: owedFrom(net, wr[2]), wallets, jp: { pot: r2(+(jp || [])[0] || 0), wins: +(jp || [])[1] || 0 },
    games: [...HOUSE_GAMES] };
}

/** Entry from _casino.js casinoWeb (what === 'money'). Owner only, read-only. */
export async function moneyWeb(req, me, sheet, out) {
  if (!me) return out({ err: 'Sign in first.', signedOut: true }, 401);
  if (me.id !== OWNER) return out({ err: 'This page is only for the owner.' }, 403);
  if (req.method !== 'GET') return out({ err: 'Method not allowed.' }, 405);
  const now = Date.now();
  if (!cache || now - cache.at > CACHE_MS || new URL(req.url).searchParams.get('fresh')) {
    const sh = sheet ? await sheet().catch(() => null) : null;
    cache = await build(now, sh);
  }
  return out(cache);
}
