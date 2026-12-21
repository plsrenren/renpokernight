// Trophy room (/trophy, Dec 2026, Renato's pick from the casino stats mockup https://claude.ai/artifact/BwnsPn26npH3vpdEonkWz5):
// one casino player's page. Shows how and what someone plays (game mix, play style), never win rates, plus latest unlocks,
// a showcase of 6 cosmetics and counts by type. Anyone can look at anyone; net, bets, rakeback, buffs and the next unlock are
// only sent to the player themselves (Renato: nobody sees anyone else's losses).
//
// GET  /api/trophy?u=<discord id>   (no u = you; vercel.json rewrite into discord.js?web=trophy)
// GET  /api/trophy?list=1           everyone with chips, for the player picker
// POST /api/trophy {a:'show', ids}  pick your showcase (up to 6 things you own), saved in sh:show (user id -> JSON list)
//
// Periods (this week / last week / this quarter) come from snapshots instead of a counter per hand, so playing costs nothing extra:
//   st:snap:<week>   user id -> JSON copy of their ac:n hand counts at the start of that week (Monday cron, snapshotWeek)
//   st:qs:<quarter>  user id -> the same at the start of the quarter (first snapshot seen in it)
//   st:ys:<year>     user id -> the same at the start of the year (Dec 4 2026, Renato: /trophy opens on the year)
// This week = ac:n now minus st:snap:<this week>, and so on. Someone with no snapshot yet gets one on their first page view,
// so their numbers count from then ("counting since ..."). Bets per week come from rb:vol:<week>, your own net from rb:wk:<week>.
import { kv, weekStart, weekKey, rakeFor } from './_blackjack.js';
import { loadout, ownersAll, champsFor } from './_shop.js';
import { duelStats, nextAccolade } from './_accolades.js';
import { buffReads, activeBuffs, buffView } from './_buffs.js';
import { ITEMS, ACC_ITEMS, itemFor } from '../loot.js';

const WEEK = 7 * 864e5;
/** the counting began the week of Nov 30 2026; weeks before it have no snapshot */
export const FROM = Date.UTC(2026, 10, 30, 16);
export const SHOW_MAX = 6;
const HOUSE = ['blackjack', 'free bet', 'madness', 'UTH', 'three card', 'baccarat', 'roulette', 'craps'];
const SNAP_F = [...HOUSE, 'duels', 'daily', 'naturals', 'sdbl', 'sside', 'rlsp'];
const SNAP_KEEP = 130 * 86400, QS_KEEP = 400 * 86400, YS_KEEP = 800 * 86400;
const pairs = a => { const o = {}; for (let k = 0; k < (a || []).length; k += 2) o[a[k]] = a[k + 1]; return o; };
const r2 = n => Math.round(n * 100) / 100;
export const yearOf = t => String(new Date(t).getUTCFullYear());
export const quarterOf = t => { const d = new Date(t); return `Q${Math.floor(d.getUTCMonth() / 3) + 1} ${d.getUTCFullYear()}`; };
const snapOf = (n, at) => ({ at, ...Object.fromEntries(SNAP_F.map(f => [f, +n[f] || 0])) });
const parse = s => { try { const o = JSON.parse(s); return o && typeof o === 'object' ? o : null; } catch (e) { return null; } };

/** counts between two snapshots (b - a): { hands: {game: n}, total, duels, daily, naturals, sdbl, sside, rlsp } */
function diff(b, a) {
  const d = f => Math.max(0, (+b[f] || 0) - (+a[f] || 0)), hands = Object.fromEntries(HOUSE.map(g => [g, d(g)]));
  return { hands, total: HOUSE.reduce((t, g) => t + hands[g], 0), duels: d('duels'), daily: d('daily'), naturals: d('naturals'), sdbl: d('sdbl'), sside: d('sside'), rlsp: d('rlsp') };
}

/** Monday cron (roles.js ?weekly=1): this week's starting counts for everyone with chips, + the quarter's on its first week.
 *  Also run by the first page view of a week that has no snapshot yet (Renato: everyone starts counting together), then at = now. */
export async function snapshotWeek(now = Date.now(), at = null) {
  const ws = weekStart(now), wk = weekKey(now), q = quarterOf(ws), y = yearOf(ws);
  const [ids] = await kv(['HKEYS', 'bj:bal']);
  if (!ids || !ids.length) return { players: 0 };
  const rows = await kv(...ids.map(id => ['HGETALL', 'ac:n:' + id]));
  const cmds = ids.flatMap((id, k) => { const s = JSON.stringify(snapOf(pairs(rows[k]), at || ws)); return [['HSETNX', 'st:snap:' + wk, id, s], ['HSETNX', 'st:qs:' + q, id, s], ['HSETNX', 'st:ys:' + y, id, s]]; });
  await kv(...cmds, ['EXPIRE', 'st:snap:' + wk, SNAP_KEEP], ['EXPIRE', 'st:qs:' + q, QS_KEEP], ['EXPIRE', 'st:ys:' + y, YS_KEEP]);
  return { players: ids.length, week: wk };
}

/** everything they own: pack cards (face up), earned accolades, champion borders. sh = sheet copy (null = no champions) */
const ownedIds = (L, uid, sh) => [...Object.keys(L.owned || {}), ...(L.earned || []), ...((sh && champsFor(uid, sh)) || [])].filter(id => itemFor(id));

/** the page's data for one player. viewer = the signed-in id (or null), sh = sheet copy { ids, recs } (may be null) */
export async function trophyView(uid, viewer, sh, now = Date.now()) {
  const self = viewer === uid, ws = weekStart(now), wk = weekKey(now), lwk = weekKey(ws - WEEK), q = quarterOf(ws), y = yearOf(ws);
  // this year's weeks we count (newest first); the quarter's are the first nq of them (weeks belong to the quarter/year they start in)
  const weeks = []; let nq = 0;
  for (let t = ws; t >= FROM && yearOf(t) === y; t -= WEEK) { weeks.push(weekKey(t)); if (quarterOf(t) === q) nq++; }
  let q0 = ws; while (quarterOf(q0 - WEEK) === q) q0 -= WEEK;
  let y0 = ws; while (yearOf(y0 - WEEK) === y) y0 -= WEEK;
  const qFrom = Math.max(FROM, q0), yFrom = Math.max(FROM, y0);
  const base = [['HGETALL', 'ac:n:' + uid], ['HGETALL', 'du:rec'], ['HGET', 'bj:name', uid], ['HGET', 'sh:show', uid], ['LRANGE', 'sh:new:' + uid, 0, 19],
    ['HGETALL', 'ac:own:' + uid], ['HGET', 'st:snap:' + wk, uid], ['HGET', 'st:snap:' + lwk, uid], ['HGET', 'st:qs:' + q, uid],
    ['ZCOUNT', 'pk:hp:' + uid, ws, '+inf'], ['ZCOUNT', 'pk:hp:' + uid, ws - WEEK, ws - 1], ['ZCOUNT', 'pk:hp:' + uid, qFrom, '+inf'],
    ['HGET', 'rb:vol:' + lwk, uid], ['EXISTS', 'st:snap:' + wk], ['HGET', 'st:ys:' + y, uid], ['ZCOUNT', 'pk:hp:' + uid, yFrom, '+inf'], ...weeks.map(w => ['HGET', 'rb:vol:' + w, uid])];
  const mine = self ? [['HGET', 'rb:wk:' + lwk, uid], ['HGET', 'rb:paid:' + lwk, uid], ...weeks.map(w => ['HGET', 'rb:wk:' + w, uid]), ...buffReads(uid)] : [];
  const [res, L, O] = await Promise.all([kv(...base, ...mine), loadout(uid), ownersAll(sh).catch(() => null)]);
  const [nRaw, duRaw, bjName, showRaw, newsRaw, ownRaw, sW, sL, sQ, pkW, pkL, pkQ, volL, weekSnapped, sY, pkY, ...rest] = res;
  // nobody has a snapshot this week yet (first view after launch, or the cron missed): start everyone's count together now
  if (!+weekSnapped) await snapshotWeek(now, now).catch(e => console.error('trophy snapshot all', e));
  const volWeeks = rest.slice(0, weeks.length).map(v => +v || 0), my = rest.slice(weeks.length);
  const n = pairs(nRaw), numN = Object.fromEntries(Object.entries(n).map(([k, v]) => [k, +v || 0]));
  const ids = (sh && sh.ids) || {}, sheetName = Object.keys(ids).find(k => ids[k] === uid) || null;
  if (!sheetName && !bjName && !Object.keys(n).length && L.bal === null) return null;   // never played anything here

  // snapshots: make the missing ones now (counting starts from this view), then work out each period
  const cur = snapOf(n, now), fix = [];
  let snapW = parse(sW), snapQ = parse(sQ), snapY = parse(sY);
  const snapL = parse(sL);
  if (!snapW) { snapW = cur; fix.push(['HSETNX', 'st:snap:' + wk, uid, JSON.stringify(cur)], ['EXPIRE', 'st:snap:' + wk, SNAP_KEEP]); }
  if (!snapQ) { snapQ = snapW; fix.push(['HSETNX', 'st:qs:' + q, uid, JSON.stringify(snapW)], ['EXPIRE', 'st:qs:' + q, QS_KEEP]); }
  if (!snapY) { snapY = snapQ; fix.push(['HSETNX', 'st:ys:' + y, uid, JSON.stringify(snapQ)], ['EXPIRE', 'st:ys:' + y, YS_KEEP]); }
  if (fix.length) await kv(...fix).catch(e => console.error('trophy snapshot', e));
  const since = s => s && s.at > ws + 6e4 ? s.at : null;   // counting began after the period started
  const sum = a => a.reduce((t, v) => t + v, 0);
  const vol = { wk: volWeeks[0] || 0, lw: +volL || 0, q: sum(volWeeks.slice(0, nq)), y: sum(volWeeks) };
  const periods = {
    wk: { ...diff(cur, snapW), poker: +pkW || 0, vol: r2(vol.wk), since: since(snapW), from: ws, label: 'This week' },
    lw: snapL ? { ...diff(snapW, snapL), poker: +pkL || 0, vol: r2(vol.lw), since: snapL.at > ws - WEEK + 6e4 ? snapL.at : null, from: ws - WEEK, label: 'Last week' }
      : { none: true, poker: +pkL || 0, from: ws - WEEK, label: 'Last week' },
    q: { ...diff(cur, snapQ), poker: +pkQ || 0, vol: r2(vol.q), since: snapQ.at > qFrom + 6e4 ? snapQ.at : null, from: qFrom, label: q },
    y: { ...diff(cur, snapY), poker: +pkY || 0, vol: r2(vol.y), since: snapY.at > yFrom + 6e4 ? snapY.at : null, from: yFrom, label: y },
  };
  if (!self) for (const p of Object.values(periods)) delete p.vol;   // bet sizes stay private; the page gets a stakes word instead
  for (const [k, p] of Object.entries(periods)) if (!p.none) p.stakes = stakes(vol[k], p.total);

  // cosmetics: owned, owner counts, showcase, latest unlocks
  const owned = ownedIds(L, uid, sh), ownSet = new Set(owned);
  const count = id => O && O.own ? Math.max(1, (O.own[id] || []).length) : null;
  const TIER = { Champion: 0, Earned: 1, Legendary: 2, Epic: 3, Rare: 4, Uncommon: 5, Common: 6 };
  const rarest = [...owned].sort((a, b) => (count(a) || 99) - (count(b) || 99) || (TIER[itemFor(a).tier] ?? 9) - (TIER[itemFor(b).tier] ?? 9) || itemFor(a).name.localeCompare(itemFor(b).name));
  const pl = parse(showRaw), picked = (Array.isArray(pl) ? pl : []).filter(id => ownSet.has(id)).slice(0, SHOW_MAX);
  const showcase = (picked.length ? picked : rarest.slice(0, SHOW_MAX)).map(id => ({ id, n: count(id) }));
  const bySlot = {}; for (const id of owned) { const s = itemFor(id).slot; bySlot[s] = (bySlot[s] || 0) + 1; }
  const earnedN = owned.filter(id => id.startsWith('a:')).length;
  const acc = pairs(ownRaw), latest = [
    ...Object.entries(acc).map(([k, t]) => ({ id: 'a:' + k, at: +t || 0 })),
    ...(newsRaw || []).map(parse).filter(x => x && (L.owned || {})[x.id]).map(x => ({ id: x.id, at: +x.at || 0 })),
  ].filter(x => itemFor(x.id)).sort((a, b) => b.at - a.at).filter((x, i, a) => a.findIndex(y => y.id === x.id) === i).slice(0, 5);

  const firstNight = sheetName && sh && sh.recs ? sh.recs.filter(r => r.player === sheetName).map(r => r.key).sort()[0] : null;
  const out = {
    id: uid, name: sheetName || bjName || 'Player', self, eq: L.eq || {}, bal: L.bal || 0, rank: L.rank, of: L.of,
    firstNight, duelWins: (duelStats(duRaw)[uid] || {}).wins || 0, beg: numN.beg || 0, periods,
    showcase, picked: picked.length > 0, latest,
    counts: { all: owned.length, of: ITEMS.length + ACC_ITEMS.length, earned: earnedN, slots: bySlot, packs: L.packs || 0 },
  };
  if (self) {
    const netL = +my[0] || 0, paidL = my[1] === null ? null : +my[1], netWeeks = my.slice(2, 2 + weeks.length).map(v => +v || 0), netQ = netWeeks.slice(0, nq), bf = my.slice(2 + weeks.length);
    out.mine = {
      net: { wk: r2(netWeeks[0] || 0), lw: r2(netL), q: r2(sum(netQ)), y: r2(sum(netWeeks)) },
      rake: { wk: rakeFor(netWeeks[0] || 0, vol.wk, weeks[0]), lw: paidL !== null ? paidL : rakeFor(netL, vol.lw, lwk), q: r2(netQ.reduce((t, v, i) => t + rakeFor(v, volWeeks[i], weeks[i]), 0)), y: r2(netWeeks.reduce((t, v, i) => t + rakeFor(v, volWeeks[i], weeks[i]), 0)) },
      buffs: buffView(activeBuffs(bf[0], bf[1], uid)),
      next: (() => { try { return nextAccolade(numN, Object.keys(acc)); } catch (e) { return null; } })(),
      owned: owned.map(id => ({ id, n: count(id) })),   // for "Pick your 6"
    };
  }
  return out;
}

/** table stakes from a period's total bet and hands: a word everyone sees, the amount only for you */
function stakes(vol, hands) {
  if (!hands || !vol) return null;
  const avg = vol / hands;
  return { avg: r2(avg), word: avg < 12 ? 'Low stakes' : avg < 35 ? 'Mid stakes' : avg < 100 ? 'High stakes' : 'High roller' };
}

/** Entry from _casino.js casinoWeb. me = signed-in player (or null), sheet() = cached sheet loader (peek = no wait) */
export async function trophyWeb(req, me, sheet, out) {
  const url = new URL(req.url), sh = sheet && sheet.peek ? sheet.peek() : null;
  const s = sh && sh.recs ? sh : await (sheet ? sheet().catch(() => null) : null);
  if (req.method === 'POST') {
    if (!me) return out({ err: 'Sign in first.', signedOut: true }, 401);
    const body = await req.json().catch(() => ({}));
    if (body.a !== 'show') return out({ err: 'Unknown action.' }, 400);
    const L = await loadout(me.id), own = new Set(ownedIds(L, me.id, s));
    const ids = [...new Set((Array.isArray(body.ids) ? body.ids : []).map(String))].filter(id => own.has(id)).slice(0, SHOW_MAX);
    await kv(ids.length ? ['HSET', 'sh:show', me.id, JSON.stringify(ids)] : ['HDEL', 'sh:show', me.id]);
    return out({ ok: true, ids });
  }
  if (url.searchParams.get('list')) {   // the player picker: everyone with chips, biggest stack first, with the sheet names
    const [bal, names] = await kv(['HGETALL', 'bj:bal'], ['HGETALL', 'bj:name']);
    const b = pairs(bal), nm = pairs(names), ids = (s && s.ids) || {}, real = Object.fromEntries(Object.entries(ids).map(([n, id]) => [id, n]));
    return out({ players: Object.keys(b).map(id => ({ id, name: real[id] || nm[id] || 'Player', bal: r2(+b[id] || 0) })).sort((x, y) => y.bal - x.bal) });
  }
  const uid = url.searchParams.get('u') || (me && me.id);
  if (!uid) return out({ signedOut: true });
  if (!/^\d{5,25}$/.test(uid)) return out({ err: 'No such player.' }, 404);
  const v = await trophyView(uid, me ? me.id : null, s);
  if (!v) return out({ err: 'No casino stats for that player yet.' }, 404);
  return out({ player: v, me: me ? { id: me.id } : null });
}

// ---------- the /trophy Discord command's picture (/api/trophycard, drawn by trophyCardTree in _late.js) ----------
/** the house games in the order the page shows them: [ac:n key, name, suit, colour] (same as trophy.html GAMES) */
export const GAMES = [['blackjack', 'Blackjack', '♠', '#f1c75b'], ['free bet', 'Free Bet', '♥', '#ff7aa8'], ['madness', 'Madness', '♦', '#ff9f5a'],
  ['UTH', 'UTH', '♣', '#c58cff'], ['three card', 'Three Card', '3', '#9fe870'], ['baccarat', 'Baccarat', '♦', '#8ee0b0'], ['roulette', 'Roulette', '●', '#ff9a6a'], ['craps', 'Craps', '⚄', '#f6f3ea']];
const PER_WORD = { 'This week': 'this week', 'Last week': 'last week' };

/** the 6 play-style cards for a period, PUBLIC wording only (no bet amounts): [label, word, line, meter 0-1].
 *  Same rules as traits() in trophy.html; keep the two in step. */
export function traitsOf(P, now = Date.now()) {
  if (!P || P.none) return [];
  const h = P.hands, bjh = (h.blackjack || 0) + (h['free bet'] || 0) + (h.madness || 0), sideh = bjh + (h.UTH || 0), spins = h.roulette || 0;
  const pct = (a, b) => b ? a / b : 0, days = P.label === 'Last week' ? 7 : Math.max(1, Math.ceil((now - (P.since || P.from)) / 864e5));
  const ln = PER_WORD[P.label] || (/^\d{4}$/.test(P.label) ? 'this year' : 'this quarter'), st = P.stakes, T = [];
  T.push(['Table stakes', st ? st.word : 'No bets yet', st ? 'at the house games' : `none ${ln}`, st ? Math.min(1, st.avg / 100) : 0]);
  const dr = pct(P.sdbl, bjh);
  T.push(['Doubles and splits', bjh < 10 ? 'Not enough hands yet' : dr >= .2 ? 'Plays aggressive' : dr >= .08 ? 'Picks spots' : 'Plays it safe',
    bjh < 10 ? `${bjh} blackjack hands ${ln}` : P.sdbl ? `doubles or splits 1 in ${Math.max(1, Math.round(1 / dr))} hands` : 'never doubled or split', Math.min(1, dr * 3)]);
  const sr = pct(P.sside, sideh);
  T.push(['Side bets', sideh < 10 ? 'Not enough hands yet' : sr >= .4 ? 'Loves a side bet' : sr >= .1 ? 'Side bet now and then' : 'Skips the side bets',
    sideh < 10 ? `${sideh} hands with a side bet spot ${ln}` : P.sside ? `a side bet on 1 in ${Math.max(1, Math.round(1 / sr))} hands` : 'no side bets', Math.min(1, sr * 1.5)]);
  const sp = pct(P.rlsp, spins);
  T.push(['Roulette style', spins < 5 ? 'Not enough spins yet' : sp >= 4 ? 'Spreads it around' : sp >= 2 ? 'A few spots a spin' : 'One bet a spin',
    spins < 5 ? `${spins} spins ${ln}` : `covers about ${sp.toFixed(1).replace(/\.0$/, '')} spots a spin`, Math.min(1, sp / 8)]);
  const dj = pct(P.daily, days);
  T.push(['Day job', dj >= .85 ? 'Clocks in every day' : dj >= .4 ? 'Most days' : P.daily ? 'Now and then' : 'Not clocked in', `${P.daily} claim${P.daily === 1 ? '' : 's'} ${ln}`, Math.min(1, dj)]);
  const so = P.duels + P.poker;
  T.push(['Table talk', so >= 20 ? 'Social player' : so ? 'Mixes in' : 'Keeps to the tables', `${P.duels} duel${P.duels === 1 ? '' : 's'}, ${P.poker} poker room hand${P.poker === 1 ? '' : 's'}`, Math.min(1, so / 40)]);
  return T;
}
