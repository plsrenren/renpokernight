// The Board (/board, Dec 2026, Renato's pick, mockup https://claude.ai/artifact/1fgkRzQx75seJ6MPrS1bZ6): every casino player as a
// stock. Prices come from STOCK in _blackjack.js (one EVAL per hand), rides from _ride.js.
// GET /api/board (vercel.json rewrite into discord.js?web=board, routed by _casino.js):
//   ?since=<at of your last answer>  the list + wire + your rides, plus recent hands only for players who played since then
//   &p=<id>                          that player's whole quarter (up to 3,000 hands) for the Week / Quarter charts
// Cost: one pipeline of 6 reads (kept 10s per warm instance, shared by everyone), + one HGETALL rd:on per player someone rides,
// + one LRANGE per player who played since your last look (all listed players on the first load), + your rides (3 + your rides).
import { kv, quarterOf, lastReset, STOCK } from './_blackjack.js';
import { myRides, RIDE } from './_ride.js';

const LIST_MS = 30 * 86400e3, CACHE_MS = 10e3, SPARK = 60;
let cache = null;
/** A ride just started or stopped on this instance: the next look reads fresh. */
export const boardBust = () => { cache = null; };
const pairs = a => { const o = {}; for (let k = 0; k < (a || []).length; k += 2) o[a[k]] = a[k + 1]; return o; };
const clean = s => String(s || 'Someone').replace(/[<>@]/g, '').trim() || 'Someone';

async function base(now) {
  const q = quarterOf(now), day = new Date(lastReset(now)).toISOString().slice(0, 10);
  if (cache && cache.q === q && cache.day === day && now - cache.at < CACHE_MS) return cache;
  const [tRaw, lpRaw, oRaw, names, wire, act] = await kv(['HGETALL', 'sk:t'], ['HGETALL', 'sk:lp:' + q], ['HGETALL', 'sk:o:' + day], ['HGETALL', 'bj:name'],
    ['LRANGE', 'rd:wire', 0, 29], ['ZRANGE', 'rd:act', 0, -1]);
  const pids = act || [], on = pids.length ? await kv(...pids.map(p => ['HGETALL', 'rd:on:' + p])) : [];
  const T = pairs(tRaw), LP = pairs(lpRaw), O = pairs(oRaw), N = pairs(names), riders = {};
  pids.forEach((pid, k) => {
    const r = riders[pid] = { b: [], f: [] };
    const h = pairs(on[k]);
    for (const [rid, raw] of Object.entries(h)) { try { const x = JSON.parse(raw); (x.d ? r.f : r.b).push({ id: rid, n: clean(x.nm), a: +x.a || 0 }); } catch (e) {} }
  });
  const players = Object.keys(T).map(id => {
    const lp = +LP[id] || 0, o = O[id] !== undefined ? +O[id] : lp, r = riders[id] || { b: [], f: [] };
    return { id, n: clean(N[id]), t: +T[id] || 0, lp, o, q: LP[id] !== undefined ? 1 : 0, b: r.b, f: r.f };
  });
  const feed = (wire || []).map(x => { try { return JSON.parse(x); } catch (e) { return null; } }).filter(Boolean);
  cache = { at: now, q, day, players, wire: feed, rode: new Set(pids) };
  return cache;
}

/** GET /api/board. me = the signed-in player or null; out = the JSON helper from _casino.js. */
export async function boardWeb(req, me, out) {
  const u = new URL(req.url), now = Date.now(), since = +u.searchParams.get('since') || 0, pid = String(u.searchParams.get('p') || '').replace(/\D/g, '');
  const B = await base(now), mine = me ? await myRides(me.id).catch(() => null) : null;
  const mineSet = new Set(mine ? mine.rides.map(r => r.pid) : []);
  const listed = B.players.filter(p => now - p.t < LIST_MS || mineSet.has(p.id));
  const hidden = B.players.length - listed.length;
  // recent hands: everyone on the first load, then only players who played since your last answer; the picked player gets the whole quarter
  const full = pid && u.searchParams.get('full') && listed.some(p => p.id === pid) ? pid : null;
  const need = listed.filter(p => !since || p.t > since || p.id === full).map(p => p.id);
  const [bal, ...lists] = await kv(['HGET', 'bj:bal', me ? me.id : '-'], ...need.map(id => ['LRANGE', `sk:h:${B.q}:${id}`, 0, id === full ? STOCK.keep : SPARK - 1]));
  const hist = {};
  need.forEach((id, k) => { hist[id] = (lists[k] || []).map(s => { const [t, lp, x, g] = String(s).split('|'); return [+t, +lp, +x, g]; }); });
  return out({ at: B.at, now, q: B.q, players: listed, hidden, hist, full, bal: me ? Math.floor((+bal || 0) * 100) / 100 : null, wire: B.wire, me: me ? { id: me.id, name: me.name } : null,
    rides: mine, ride: { lo: RIDE.lo, hi: RIDE.hi, pers: RIDE.pers, amts: RIDE.amts, fee: RIDE.fee, tip: RIDE.tip, max: RIDE.max }, step: STOCK.step });
}
