// The Board (/board, Dec 2026, Renato's pick, mockup https://claude.ai/artifact/1fgkRzQx75seJ6MPrS1bZ6): every casino player as a
// stock. Prices come from STOCK in _blackjack.js (one EVAL per hand), rides from _ride.js.
// GET /api/board (vercel.json rewrite into discord.js?web=board, routed by _casino.js):
//   ?since=<at of your last answer>  the list + wire + your rides, plus recent hands only for players who played since then
//   &p=<id>                          that player's whole quarter (up to 3,000 hands) for the Week / Quarter charts
// Open trades are public (Renato, Dec 14 2026): every ride in players[].b/f and ix.on carries { id, n rider, a amount, s start, net now, h hands | lev }.
// Tables (_tables.js): the same answer carries ix = { lp, c (daily closes), h (index hands newer than ?since), on (money on each table) }
// and your table rides; the index history is kept in memory per warm instance and topped up with a short LRANGE (IX_TOP) after the first read.
// Cost: one pipeline of 13 reads (kept 10s per warm instance, shared by everyone), + one HGETALL rd:on per player someone rides,
// + one LRANGE per player who played since your last look (all listed players on the first load), + your rides (3 + your rides).
import { kv, quarterOf, lastReset, STOCK, INDEX, money, backButton } from './_blackjack.js';
import { myRides, RIDE, freeKey, PD_KEEP } from './_ride.js';
import { TABLE, tableMoney, myTables } from './_tables.js';
import { DIV } from './_dividend.js';
import { pairRows, pairCfg, startPair, stopPair, editPair, myPairs, PAIR } from './_pairs.js';
import { editOpts, editRow, editModal, editId, boxFields, applyBox } from './_edit.js';
import { nextFree } from './_coupons.js';
import { teamView } from './_bluered.js';
import { assignTickers } from './_tickers.js';

const LIST_MS = 30 * 86400e3, CACHE_MS = 60e3, SPARK = 60;
let cache = null, ixH = { q: '', list: [] };
const IX_TOP = 199;
const num = a => { const o = {}; for (let k = 0; k < (a || []).length; k += 2) o[a[k]] = +a[k + 1]; return o; };
/** A ride just started or stopped on this instance: the next look reads fresh. */
export const boardBust = () => { cache = null; };
const pairs = a => { const o = {}; for (let k = 0; k < (a || []).length; k += 2) o[a[k]] = a[k + 1]; return o; };
const clean = s => String(s || 'Someone').replace(/[<>@]/g, '').trim() || 'Someone';

async function base(now) {
  const q = quarterOf(now), day = new Date(lastReset(now)).toISOString().slice(0, 10);
  if (cache && cache.q === q && cache.day === day && now - cache.at < CACHE_MS) return cache;
  const top = ixH.q === q && ixH.list.length ? IX_TOP : INDEX.keep;
  const [tRaw, lpRaw, oRaw, names, wire, act, ixLp, ixC, ixNew, ixOn, dvRaw, prOn, tkRaw] = await kv(['HGETALL', 'sk:t'], ['HGETALL', 'sk:lp:' + q], ['HGETALL', 'sk:o:' + day], ['HGETALL', 'bj:name'],
    ['LRANGE', 'rd:wire', 0, 29], ['ZRANGE', 'rd:act', 0, -1], ['HGETALL', 'ix:lp:' + q], ['HGETALL', 'ix:c:' + q], ['LRANGE', 'ix:h:' + q, 0, top], ['HGETALL', 'ix:on'], ['GET', 'dv:last'], ['HGETALL', 'pr:on'], ['HGETALL', 'sk:tk']);
  // index hands, oldest first: [t, log price all, log price of its game, x, game, player id]
  const rows = (ixNew || []).map(s => { const [t, a, g, x, gm, id] = String(s).split('|'); return [+t, +a, +g, +x, gm, id]; }).reverse();
  if (ixH.q !== q || top === INDEX.keep) ixH = { q, list: rows };
  else { const lastT = ixH.list.length ? ixH.list[ixH.list.length - 1][0] : 0, seen = new Set(ixH.list.filter(r => r[0] === lastT).map(r => r[5] + r[3]));
    const add = rows.filter(r => r[0] > lastT || (r[0] === lastT && !seen.has(r[5] + r[3])));
    if (rows.length > IX_TOP && add.length === rows.length) ixH = { q: '', list: [] };   // fell behind: read it all next time
    else { ixH.list.push(...add); if (ixH.list.length > INDEX.keep + 1) ixH.list.splice(0, ixH.list.length - INDEX.keep - 1); } }
  const pids = act || [], on = pids.length ? await kv(...pids.map(p => ['HGETALL', 'rd:on:' + p])) : [];
  const T = pairs(tRaw), LP = pairs(lpRaw), O = pairs(oRaw), N = pairs(names), riders = {};
  pids.forEach((pid, k) => {
    const r = riders[pid] = { b: [], f: [] };
    const h = pairs(on[k]);
    for (const [rid, raw] of Object.entries(h)) { try { const x = JSON.parse(raw); (x.d ? r.f : r.b).push({ id: rid, n: clean(x.nm), a: +x.a || 0, s: +x.s || 0, h: +x.n || 0, fr: x.f ? 1 : 0, net: Math.round(((+x.l || 0) - (+x.a || 0)) * 100) / 100 }); } catch (e) {} }
  });
  const players = Object.keys(T).map(id => {
    const lp = +LP[id] || 0, o = O[id] !== undefined ? +O[id] : lp, r = riders[id] || { b: [], f: [] };
    return { id, n: clean(N[id]), t: +T[id] || 0, lp, o, q: LP[id] !== undefined ? 1 : 0, b: r.b, f: r.f };
  });
  // tickers (_tickers.js): saved once per player in sk:tk; new players get one here (HSETNX, so two instances can't give out two)
  const tk = assignTickers(pairs(tkRaw), players);
  if (tk.add.length) await kv(...tk.add).catch(e => console.error('tickers', e));
  players.forEach(p => { p.tk = tk.map[p.id]; });
  const feed = (wire || []).map(x => { try { return JSON.parse(x); } catch (e) { return null; } }).filter(Boolean);
  let dv = null; try { dv = dvRaw ? JSON.parse(dvRaw) : null; } catch (e) {}
  const bvr = await teamView(T, num(lpRaw), N, now).catch(e => { console.error('bvr', e); return null; });   // Blue vs Red (_bluered.js)
  cache = { at: now, q, day, players, dv, bvr, wire: feed, pairs: pairRows(prOn, num(lpRaw)), rode: new Set(pids), ix: { lp: num(ixLp), c: num(ixC), on: tableMoney(ixOn, num(ixLp)), h: ixH.list } };
  return cache;
}

/** GET /api/board. me = the signed-in player or null; out = the JSON helper from _casino.js. */
export async function boardWeb(req, me, out) {
  const u = new URL(req.url), now = Date.now(), since = +u.searchParams.get('since') || 0, pid = String(u.searchParams.get('p') || '').replace(/\D/g, '');
  const B = await base(now), mine = me ? await myRides(me.id).catch(() => null) : null, tables = me ? await myTables(me.id, B.ix.lp).catch(() => []) : null;
  const mineSet = new Set(mine ? mine.rides.map(r => r.pid) : []);
  const listed = B.players.filter(p => now - p.t < LIST_MS || mineSet.has(p.id));
  const hidden = B.players.length - listed.length;
  // recent hands: everyone on the first load, then only players who played since your last answer; the picked player gets the whole quarter
  // pairs (_pairs.js): p can be two ids, "a,b", to load both players' whole quarter
  const fulls = u.searchParams.get('full') ? String(u.searchParams.get('p') || '').split(',').map(x => x.replace(/\D/g, '')).filter(x => listed.some(p => p.id === x)).slice(0, 2) : [];
  const full = fulls[0] || null;
  const need = listed.filter(p => !since || p.t > since || fulls.includes(p.id)).map(p => p.id);
  const cmds = [...(me ? [['HGET', 'bj:bal', me.id], ['LRANGE', 'rd:pd:' + me.id, 0, PD_KEEP - 1]] : []), ...need.map(id => ['LRANGE', `sk:h:${B.q}:${id}`, 0, fulls.includes(id) ? STOCK.keep : SPARK - 1])];
  const res = cmds.length ? await kv(...cmds) : [], bal = me ? res[0] : null, lists = me ? res.slice(2) : res;
  const onMe = me ? (res[1] || []).map(x => { try { return JSON.parse(x); } catch (e) { return null; } }).filter(Boolean) : null;   // finished rides on you (your own chart)
  const hist = {};
  need.forEach((id, k) => { hist[id] = (lists[k] || []).map(s => { const [t, lp, x, g, j] = String(s).split('|'); return j ? [+t, +lp, +x, g, j === 'eb' ? 2 : 1] : [+t, +lp, +x, g]; }); });
  return out({ at: B.at, now, q: B.q, players: listed, hidden, hist, full, fulls, pairs: { on: B.pairs, mines: me ? B.pairs.filter(x => x.id === me.id) : [], ...pairCfg() }, bal: me ? Math.floor((+bal || 0) * 100) / 100 : null, wire: B.wire, me: me ? { id: me.id, name: me.name } : null,
    rides: mine, onMe, tables, bvr: B.bvr, dv: B.dv ? { day: B.dv.day, p: B.dv.p && { id: B.dv.p.id, n: B.dv.p.n, c: B.dv.p.c }, t: B.dv.t && { k: B.dv.t.k, tk: B.dv.t.tk, c: B.dv.t.c } } : null, div: { pct: DIV.pct, min: DIV.minHands, hold: DIV.late / 3600e3 }, ix: { lp: B.ix.lp, c: B.ix.c, on: B.ix.on, h: since ? B.ix.h.filter(r => r[0] > since - 15e3) : B.ix.h, names: INDEX.names, lev: TABLE.lev, levs: TABLE.levs, fee: TABLE.fee, amts: TABLE.amts, lo: TABLE.lo, hi: TABLE.hi, step: INDEX.step },
    ride: { lo: RIDE.lo, hi: RIDE.hi, pers: RIDE.pers, amts: RIDE.amts, fee: RIDE.fee, tip: RIDE.tip, max: RIDE.max }, step: STOCK.step });
}

// ---------- Discord /board (Dec 2026, Renato's pick, mockup https://claude.ai/artifact/Lo3C1N5UNDdPabMWHGrTXP) ----------
// /board = the market (playing now, up / down today, most backed, best / rough quarter); /board name|user = one stock with a Back button.
// Text-only embeds (Discord can't color text, so ▲ / ▼ carry the direction). Reads: the shared summary above (+ one LRANGE for a stock).
const SITE = 'https://www.thepoker.study';
// Tables on Discord (Dec 11 2026, mockup C + D): /board table:<key> = one table + a Back / Fade button (tableButton in _tables.js); the market gets a Tables field.
const TLABEL = { all: 'Players vs the House', bj: 'Blackjack', fb: 'Free Bet', mad: 'Double Down Madness', uth: 'Ultimate Texas Hold\'em', bac: 'Baccarat', tc: 'Three Card Poker', cr: 'Craps' };
const TCOLOR = { all: 0xece9ff, bj: 0xf1c75b, fb: 0x8ee0b0, mad: 0xff9f5a, uth: 0xe0507f, bac: 0x8f78f0, tc: 0x9fe870, cr: 0xf6f3ea };
/** A table's last close before day (its open for that day); 0 = the quarter's start. */
const ixOpen = (B, k, day) => { const ds = Object.keys(B.ix.c).filter(f => f.endsWith('|' + k)).map(f => f.split('|')[0]).filter(d => d < day).sort(); return ds.length ? B.ix.c[ds.pop() + '|' + k] : 0; };
export const BOARD_COMMAND = { name: 'board', description: 'The Board: casino players as stocks. Leave empty for the market, or pick a player', type: 1,
  options: [{ type: 3, name: 'name', description: 'Player name', autocomplete: true, required: false }, { type: 6, name: 'user', description: 'Or pick them by Discord account', required: false },
    { type: 3, name: 'table', description: 'Or a table: back or fade the players vs the house, or one game', required: false, choices: Object.keys(INDEX.names).map(k => ({ name: `${INDEX.names[k]} · ${TLABEL[k]}`, value: k })) },
    { type: 3, name: 'long', description: 'Pair trade: the player you think does better (with short:)', autocomplete: true, required: false },
    { type: 3, name: 'short', description: 'Pair trade: the player you think does worse (with long:)', autocomplete: true, required: false }] };
const px = lp => { const v = 100 * Math.exp(+lp || 0); return v.toFixed(v < 10 ? 3 : 2); };
const pct = (a, b) => { const c = (Math.exp(a - b) - 1) * 100; return `${c > 0 ? '▲ +' : c < 0 ? '▼ -' : ''}${Math.abs(c).toFixed(2)}%`; };
const bn = n => `**${String(n).replace(/[*_~`|\\]/g, '')}**`;
const qLabel = q => { const [y, n] = String(q).split('-'); return n + ' ' + y; };
const qEnd = q => { const [y, n] = String(q).split('-Q'); return +n === 4 ? Date.UTC(+y + 1, 0, 1, 16) : Date.UTC(+y, +n * 3, 1, 16); };
const sum = a => a.reduce((t, x) => t + x.a, 0);
const linkRow = (label, url, extra = []) => [{ type: 1, components: [...extra, { type: 2, style: 5, label, url }] }];

/** Interaction response data for /board. who = { id } of a player to show, or { name } to look up, or null for the market. me = who asked. */
export async function boardCommand(who, me, table = null, pair = null, recs = null) {
  const now = Date.now(), B = await base(now);
  if (table && INDEX.names[table]) return tableCard(B, table, now);
  if (pair && (pair.l || pair.s)) {
    if (!pair.l || !pair.s) return { flags: 64, content: 'A pair needs both: **long:** (who you think does better) and **short:** (who does worse).', allowed_mentions: { parse: [] } };
    const l = findP(B, pair.l), s = findP(B, pair.s);
    if (!l || !s) return { flags: 64, content: `${!l ? bn(pair.l) : bn(pair.s)} isn't on the Board yet: no $5+ hand at a ridden game.`, allowed_mentions: { parse: [] } };
    if (l.id === s.id) return { flags: 64, content: 'Pick two different players.', allowed_mentions: { parse: [] } };
    return pairCard(B, l, s, me, recs, now);
  }
  const L = B.players.filter(p => now - p.t < LIST_MS);
  if (who) {
    const want = who.name ? String(who.name).trim().toLowerCase() : null;
    const p = B.players.find(x => want ? x.n.toLowerCase() === want : x.id === who.id) || (want && B.players.find(x => x.n.toLowerCase().startsWith(want)));
    if (!p) return { flags: 64, content: who.id === me ? "You're not on the Board yet. Play a $5+ hand at blackjack, Free Bet, Madness, UTH, Three Card or baccarat, or a $5+ Pass or Don't Pass at craps, and you'll list." : "They're not on the Board yet: no $5+ hand at a ridden game.", allowed_mentions: { parse: [] } };
    const [raw] = await kv(['LRANGE', `sk:h:${B.q}:${p.id}`, 0, 999]);
    const H = (raw || []).map(s => { const [t, lp, x, g, j] = String(s).split('|'); return { t: +t, lp: +lp, x: +x, g, jp: !!j && j !== 'eb', eb: j === 'eb' }; });   // newest first
    const day = Math.max(lastReset(now), qStartOf(B.q)), today = H.filter(h => h.t >= day), wkS = Math.max(qStartOf(B.q), now - 7 * 864e5);
    const wkOpen = (() => { const before = H.find(h => h.t < wkS); return wkS <= qStartOf(B.q) || !before ? 0 : before.lp; })();
    let run = 0, rk = 0; for (const h of H) { const sg = Math.sign(h.x); if (!sg) continue; if (!rk) rk = sg; if (sg !== rk) break; run++; }
    const lps = today.map(h => h.lp), hi = lps.length ? Math.max(p.o, ...lps) : null, lo = lps.length ? Math.min(p.o, ...lps) : null;
    const rank = [...L].sort((a, b) => b.lp - a.lp).findIndex(x => x.id === p.id) + 1;
    const live = now - p.t < 10 * 60e3, last = H[0];
    const lastTen = H.slice(0, 10).reverse().map(h => h.jp ? '💥' : h.eb ? '🐣' : h.x > 0 ? '🟩' : h.x < 0 ? '🟥' : '⬜').join('');
    const fields = [
      { name: 'Today high / low', value: hi === null ? '—' : `\`${px(hi)} / ${px(lo)}\``, inline: true },
      { name: 'Hands today', value: String(today.length), inline: true },
      { name: 'Streak', value: run ? `${run} ${rk > 0 ? 'won' : 'lost'}${rk > 0 && run >= 5 ? ' 🔥' : ''}` : '—', inline: true },
      { name: 'This week', value: pct(p.lp, wkOpen), inline: true },
      { name: 'This quarter', value: pct(p.lp, 0), inline: true },
      { name: 'Rank', value: rank ? `#${rank} of ${L.length}` : '—', inline: true }];
    if (p.b.length || p.f.length) fields.push(
      { name: `🎯 Backing · ${money(sum(p.b))}`, value: p.b.map(x => bn(x.n)).join(', ') || 'Nobody', inline: true },
      { name: `🔻 Fading · ${money(sum(p.f))}`, value: p.f.map(x => bn(x.n)).join(', ') || 'Nobody', inline: true });
    const tk = '$' + (p.tk || p.n.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 5));
    const desc = [live ? `🟢 Playing now${last ? ` · ${last.g === 'madness' ? 'double down madness' : last.g}` : ''}` : `Last hand <t:${Math.floor(p.t / 1000)}:R>`, lastTen ? `Last ${Math.min(10, H.length)}: ${lastTen}` : 'No hands this quarter yet.'].join('\n');
    return { allowed_mentions: { parse: [] }, embeds: [{ color: 0xf1c75b, url: `${SITE}/board`, title: `${tk} · ${px(p.lp)} ${pct(p.lp, p.o)} today`, description: desc, fields,
      footer: { text: 'Price moves with each $5+ hand, never shows chips won or lost' } }],
      components: linkRow('Open on the Board', `${SITE}/board`, p.id === me ? [] : [{ ...backButton(p.id, p.n), style: 1 }]) };
  }
  const rows = (a, f) => a.length ? a.map(f).join('\n') : 'Nobody yet';
  const moved = L.filter(p => p.lp !== p.o), chg = p => Math.exp(p.lp - p.o) - 1;
  const up = moved.filter(p => chg(p) > 0).sort((a, b) => chg(b) - chg(a)).slice(0, 3), dn = moved.filter(p => chg(p) < 0).sort((a, b) => chg(a) - chg(b)).slice(0, 3);
  const backed = L.filter(p => p.b.length || p.f.length).sort((a, b) => sum(b.b) - sum(a.b) || sum(b.f) - sum(a.f)).slice(0, 3);
  const live = L.filter(p => now - p.t < 10 * 60e3), qd = L.filter(p => p.q).sort((a, b) => b.lp - a.lp);
  const fields = [
    { name: '▲ Up today', value: rows(up, p => `${bn(p.n)} ${pct(p.lp, p.o)}`), inline: true },
    { name: '▼ Down today', value: rows(dn, p => `${bn(p.n)} ${pct(p.lp, p.o)}`), inline: true },
    { name: '🎯 Most backed', value: rows(backed, p => `${bn(p.n)} ${money(sum(p.b))}${p.f.length ? ` 🔻 ${money(sum(p.f))}` : ''}`), inline: true }];
  if (qd.length) fields.push({ name: '🏆 Best this quarter', value: `${bn(qd[0].n)} \`${px(qd[0].lp)}\``, inline: true });
  if (qd.length > 1) fields.push({ name: '📉 Rough quarter', value: `${bn(qd[qd.length - 1].n)} \`${px(qd[qd.length - 1].lp)}\``, inline: true });
  const tk = Object.keys(INDEX.names).filter(k => B.ix.lp[k] !== undefined);
  const pt = topPair(B);
  if (pt) fields.push({ name: '🔀 Most traded pair', value: `${bn(pt.ln)} over ${bn(pt.sn)} \`${px(pt.lp)}\` · ${money(pt.a)}`, inline: false });
  if (tk.length) fields.push({ name: '🏦 Tables', value: tk.map(k => `**${INDEX.names[k]}** \`${px(B.ix.lp[k])}\` ${pct(B.ix.lp[k], ixOpen(B, k, B.day))}`).join('\n'), inline: false });
  const desc = !L.length ? 'Nobody has played a $5+ hand yet. A stock lists with its first hand.' : live.length ? `🟢 Playing now: ${live.map(p => `${bn(p.n)} \`${px(p.lp)}\``).join(', ')}` : 'Nobody is playing right now.';
  return { allowed_mentions: { parse: [] }, embeds: [{ color: 0xf1c75b, url: `${SITE}/board`, title: `📈 The Board · ${qLabel(B.q)}`, description: desc, fields: L.length ? fields : [],
    footer: { text: `Quarter close ${new Date(qEnd(B.q)).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })} · every ride settles, prices back to 100.00 · /board name, table: or long: + short: for one` } }],
    components: linkRow('Open the Board', `${SITE}/board`) };
}
/** /board table:<key>: one table, public, with the Back / Fade button (private picker in _tables.js). */
function tableCard(B, k, now) {
  const t = INDEX.names[k], lp = B.ix.lp[k] || 0, day = Math.max(lastReset(now), qStartOf(B.q));
  const H = B.ix.h.filter(r => k === 'all' || INDEX.key[r[4]] === k);   // oldest first: [t, lp all, lp game, x, game, id]
  const today = H.filter(r => r[0] >= day), wkS = Math.max(qStartOf(B.q), now - 7 * 864e5), wkDay = new Date(lastReset(wkS)).toISOString().slice(0, 10);
  const lastTen = H.slice(-10).map(r => r[3] > 0 ? '🟩' : r[3] < 0 ? '🟥' : '⬜').join('');
  const M = B.ix.on[k] || { b: [], f: [] }, live = H.length && now - H[H.length - 1][0] < 10 * 60e3;
  const fields = [
    { name: 'Hands today', value: String(today.length), inline: true },
    { name: 'Players today', value: String(new Set(today.map(r => r[5])).size), inline: true },
    { name: 'This week', value: pct(lp, wkS <= qStartOf(B.q) ? 0 : ixOpen(B, k, wkDay)) || '—', inline: true }];
  if (M.b.length || M.f.length) fields.push(
    { name: `🎯 Backing · ${money(sum(M.b))}`, value: M.b.map(x => bn(x.n)).join(', ') || 'Nobody', inline: true },
    { name: `🔻 Fading · ${money(sum(M.f))}`, value: M.f.map(x => bn(x.n)).join(', ') || 'Nobody', inline: true });
  const what = k === 'all' ? 'Every $5+ hand in the casino. Up = players running hot.' : `Every $5+ ${TLABEL[k]} hand. Up = players running hot.`;
  const desc = [live ? `🟢 Hands right now · ${what}` : what, lastTen ? `Last ${Math.min(10, H.length)}: ${lastTen}` : 'No hands this quarter yet.'].join('\n');
  return { allowed_mentions: { parse: [] }, embeds: [{ color: TCOLOR[k], url: `${SITE}/board`, title: `${t} · ${px(lp)} ${pct(lp, ixOpen(B, k, B.day))} today`, description: desc, fields,
    footer: { text: `Rides move ${TABLE.lev}x the price · wins pay ${Math.round((1 - TABLE.fee) * 100)}%` } }],
    components: linkRow('Open on the Board', `${SITE}/board`, [{ type: 2, style: 1, label: `Back / Fade ${t}`, emoji: { name: '🎯' }, custom_id: `ix:pick:${k}` }]) };
}
const qStartOf = q => { const [y, n] = String(q).split('-Q'); return Date.UTC(+y, (+n - 1) * 3, 1, 16); };

// ---------- Discord pair trades (Dec 15 2026, Renato's "ship", mockup https://claude.ai/artifact/Lo3C1N5UNDdPabMWHGrTXP E + F) ----------
// /board long:<name> short:<name> = the pair card (public): pair price, both legs, poker night head to head (sheet), who's in it, Trade / Flip.
// Trade opens a private picker = the site's Quick pair ticket: $10-$100 at 5x + the free coupon (weekly or desk). After a tap the same private
// message shows your pair with Close + Refresh (a free pair shows 🔒 and pays out by itself). Custom amounts, 2x-20x, TP/SL stay on the site.
// Ids: pr:pick:<l>:<s>, pr:go:<l>:<s>:<amt|free>, pr:flip:<l>:<s>, pr:stop, pr:ref. No extra Redis per hand (reads only when someone taps).
const findP = (B, x) => { const w = String(x).trim().toLowerCase().replace(/^<@!?(\d+)>$/, '$1'); return B.players.find(p => p.id === w || p.n.toLowerCase() === w) || B.players.find(p => p.n.toLowerCase().startsWith(w)) || null; };
const tick = n => '$' + String(n).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10);
/** The open pair with the most money on it (summed over riders on the same long / short). */
function topPair(B) {
  const g = {};
  for (const r of B.pairs || []) { const k = r.l + '|' + r.s; (g[k] = g[k] || { ln: r.ln, sn: r.sn, l: r.l, s: r.s, a: 0, n: 0 }).a += r.a; g[k].n++; }
  const top = Object.values(g).sort((a, b) => b.a - a.a || b.n - a.n)[0];
  if (!top) return null;
  const P = Object.fromEntries(B.players.map(p => [p.id, p]));
  return { ...top, lp: (P[top.l] ? P[top.l].lp : 0) - (P[top.s] ? P[top.s].lp : 0) };
}
/** Home game nights both played (sheet records): how often the long one finished with the better net. null when none. */
export function homeH2H(recs, ln, sn) {
  if (!recs || !recs.length) return null;
  const a = String(ln).toLowerCase(), b = String(sn).toLowerCase(), N = {};
  for (const r of recs) { const k = r.key + '|' + r.type, n = String(r.player).toLowerCase(); if (n === a || n === b) (N[k] = N[k] || {})[n] = (N[k][n] || 0) + r.net; }
  let w = 0, t = 0;
  for (const n of Object.values(N)) if (a in n && b in n) { t++; if (n[a] > n[b]) w++; }
  return t ? { w, t } : null;
}
function pairCard(B, l, s, me, recs, now) {
  const lp = l.lp - s.lp, o = l.o - s.o, live = x => now - x.t < 10 * 60e3;
  const when = x => live(x) ? `🟢 ${x.n.replace(/[*_~`|]/g, '')} playing now` : `${x.n.replace(/[*_~`|]/g, '')} last played <t:${Math.floor(x.t / 1000)}:R>`;
  const fields = [
    { name: '🎯 Long', value: `${bn(l.n)} \`${px(l.lp)}\`\n${pct(l.lp, 0)} quarter`, inline: true },
    { name: '🔻 Short', value: `${bn(s.n)} \`${px(s.lp)}\`\n${pct(s.lp, 0)} quarter`, inline: true },
    { name: 'This quarter', value: pct(lp, 0) || '—', inline: true }];
  const h = homeH2H(recs, l.n, s.n);
  if (h) fields.push({ name: '🃏 At poker night', value: `${bn(l.n)} finished higher ${h.w} of ${h.t} night${h.t === 1 ? '' : 's'} together`, inline: true });
  const inIt = (B.pairs || []).filter(r => r.l === l.id && r.s === s.id);
  if (inIt.length) fields.push({ name: '🔀 In this pair', value: inIt.map(r => `${bn(r.n)} ${money(r.a)}`).join('\n'), inline: true });
  const flip = { type: 2, style: 2, label: 'Flip', emoji: { name: '⇄' }, custom_id: `pr:flip:${s.id}:${l.id}` };
  const trade = { type: 2, style: 1, label: `Trade ${l.n.slice(0, 20)} over ${s.n.slice(0, 20)}`, emoji: { name: '🔀' }, custom_id: `pr:pick:${l.id}:${s.id}` };
  const mine = l.id === me || s.id === me;
  return { allowed_mentions: { parse: [] }, embeds: [{ color: 0x5fd0a8, url: `${SITE}/board`, title: `🔀 ${tick(l.n)} / ${tick(s.n)} · ${px(lp)} ${pct(lp, o)} today`,
    description: `Up = ${bn(l.n)} beats ${bn(s.n)} at the casino. Down = ${bn(s.n)} catches up.\n${[l, s].sort((a, b) => b.t - a.t).map(when).join(' · ')}`, fields,
    footer: { text: `Pair price = ${l.n} ÷ ${s.n} × 100 · rides move ${PAIR.lev}x · wins pay ${Math.round((1 - PAIR.fee) * 100)}%` } }],
    components: linkRow('Open on the Board', `${SITE}/board#pr-${l.id}-${s.id}`, mine ? [flip] : [trade, flip]) };
}
const peph = (content, components = []) => ({ type: 4, data: { content, flags: 64, components, allowed_mentions: { parse: [] } } });
const pupd = (content, components = []) => ({ type: 7, data: { content, components, allowed_mentions: { parse: [] } } });
const pbtn = (id, label, style = 2) => ({ type: 2, style, label, custom_id: id });
/** One of your open pairs (k = '<long>:<short>', left out = your only one), private: worth now + Close / Refresh + edit buttons
 *  (🔒 for a free pair, no edits). null = none. */
async function pairView(me, k = '') {
  const q = quarterOf(), [all, lpRaw] = await kv(['HGETALL', 'pr:on'], ['HGETALL', 'sk:lp:' + q]);
  const mine = await myPairs(me.id, all), [l0, s0] = String(k).split(':');
  const hit = k ? mine.find(([, x]) => x.l === l0 && x.s === s0) : mine.length === 1 ? mine[0] : null;
  if (!hit) return null;
  const LP = num(lpRaw), r = pairRows([hit[0], JSON.stringify(hit[1])], LP)[0];
  if (!r) return null;
  const now = px((+LP[r.l] || 0) - (+LP[r.s] || 0)), net = r.net, sign = net > 0 ? '+' : net < 0 ? '-' : '';
  const locked = r.f && r.lk > Date.now();
  const extra = [r.tp ? `take profit +${money(r.tp)}` : '', r.sl ? `stop loss -${money(r.sl)}` : ''].filter(Boolean).join(' · ');
  const head = `${r.f ? '🎟 Free · ' : '🔀 '}**${r.ln}** over **${r.sn}** · ${sign}${money(Math.abs(net))}`;
  const line = `${money(r.a)}${r.f ? ' free' : ''} at ${r.lev}x · in at ${px(r.e)} · now ${now}${extra ? ' · ' + extra : ''}`;
  const end = locked ? `🔒 Locked · pays out by itself <t:${Math.floor(r.lk / 1000)}:D> · you keep the profit` : 'Closes if neither plays for 7 days.';
  const back = r.f ? Math.max(0, net) : Math.max(0, r.a + net);
  const key = r.l + ':' + r.s;
  return { r, content: `${head}\n${line}\n${end}`, components: [{ type: 1, components: [...(locked ? [] : [pbtn(`pr:stop:${key}`, `Close · ${money(back)} back`)]), pbtn(`pr:ref:${key}`, 'Refresh')] }, ...(r.f ? [] : [editRow('pr', key)])] };
}
/** Your open pairs as one line each (the picker when you're at the limit). */
async function pairList(me) {
  const mine = await myPairs(me.id);
  return mine.map(([, x]) => `🔀 **${x.ln}** over **${x.sn}** · ${money(x.a)}${x.f ? ' free' : ''}`).join('\n');
}
/** Pair buttons. me = { id, name } of whoever pressed; recs = the sheet records (Flip redraws the card). */
export async function pairButton(me, customId, recs = null, box = null) {
  const [, act, l, s, amt] = String(customId).split(':');
  if (act === 'ed' || act === 'edm' || act === 'eds') {   // edit an open pair (_edit.js)
    const e = editId(customId), v0 = await pairView(me, e.key);
    if (!v0) return pupd('That pair already ended.');
    if (act === 'edm') return editModal('pr', e.key, v0.r, 'price', `${v0.r.ln} over ${v0.r.sn}`);
    const fn = o => editPair(me, e.key, o);
    const r = act === 'ed' ? await fn(editOpts({ op: e.op, x: e.x })) : await applyBox(boxFields(box), v0.r, fn);
    if (!r.err) boardBust();
    const v = await pairView(me, e.key);
    return v ? pupd(`${r.err ? '⚠️ ' + r.err : '✅ ' + r.msg}\n\n${v.content}`, v.components) : pupd(r.err || r.msg);
  }
  if (act === 'flip') {
    const B = await base(Date.now()), L = B.players.find(p => p.id === l), S = B.players.find(p => p.id === s);
    if (!L || !S) return peph("One of them isn't on the Board any more.");
    return { type: 4, data: { ...pairCard(B, L, S, me.id, recs, Date.now()), flags: 64 } };
  }
  if (act === 'ref') { const v = await pairView(me, l && s ? l + ':' + s : ''); return v ? pupd(v.content, v.components) : pupd('Your pair already ended.'); }
  if (act === 'stop') {
    const r = await stopPair(me, l && s ? l + ':' + s : '');
    if (r.err) return r.lock ? peph(r.err) : pupd(r.err);
    boardBust();
    const d = r.done;
    return pupd(`🔀 Closed **${d.pn.replace(' / ', '** over **')}** (${d.in} → ${d.out}): ${d.profit > 0 ? `won **+${money(d.profit)}**` : d.profit < 0 ? `down ${money(-d.profit)}` : 'even'}. ${money(d.back)} back in your chips.`);
  }
  if (act === 'pick') {
    const v = await pairView(me, l + ':' + s);
    if (v) return peph(v.content, v.components);   // you're already in this one
    if (l === me.id || s === me.id) return peph("You can't be in your own pair.");
    const open = await myPairs(me.id);
    if (open.some(([, x]) => x.l === s && x.s === l)) return peph('You already have the other side of this pair. Flip it to see that one.');
    if (open.length >= PAIR.max) return peph(`You have ${PAIR.max} pairs open, the most at once. Close one on the Board first: <${SITE}/board>\n${await pairList(me)}`);
    const [ln, sn, lpl, lps, freeUsed, cpRaw] = await kv(['HGET', 'bj:name', l], ['HGET', 'bj:name', s], ['HGET', 'sk:lp:' + quarterOf(), l], ['HGET', 'sk:lp:' + quarterOf(), s], ['SISMEMBER', freeKey(), me.id], ['HGET', 'cp', me.id]);
    const fr = nextFree(freeUsed, cpRaw, RIDE.free);
    const a = String(ln || 'them').replace(/[*_~`|]/g, ''), b = String(sn || 'them').replace(/[*_~`|]/g, '');
    const amts = PAIR.amts.map(x => pbtn(`pr:go:${l}:${s}:${x}`, money(x).replace('.00', ''), 3));
    return peph(`🔀 **${a} over ${b} at ${px((+lpl || 0) - (+lps || 0))}**\nWins if ${a} does better than ${b} from here.\nEvery 1% the pair moves = ${PAIR.lev}% of your trade. Close any time, wins pay ${Math.round((1 - PAIR.fee) * 100)}%. More options on the Board: <${SITE}/board>`,
      [{ type: 1, components: [{ ...pbtn(`pr:x:${l}:${s}`, '🔀 Trade'), disabled: true }, ...amts] },
       ...(fr.amt ? [{ type: 1, components: [pbtn(`pr:go:${l}:${s}:free`, `🎟 Free ${money(fr.amt).replace('.00', '')}${fr.n > 1 ? ` · ${fr.n} waiting` : ''} (pays out in 7 days)`, 1)] }] : [])]);
  }
  if (act === 'go') {
    if (amt !== 'free' && !PAIR.amts.includes(+amt)) return pupd('Pick an amount.');
    const r = await startPair(me, l, s, amt === 'free' ? 'free' : +amt);
    if (r.err) { const v = await pairView(me, l + ':' + s); return v ? pupd(`${r.err}\n\n${v.content}`, v.components) : pupd(r.err); }
    boardBust();
    const v = await pairView(me, l + ':' + s);
    return v ? pupd(v.content, v.components) : pupd(`🔀 **${r.ln}** over **${r.sn}** at ${r.at} (${money(r.amt)}).`);
  }
  return peph('Unknown button.');
}
