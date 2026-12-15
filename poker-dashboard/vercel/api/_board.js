// The Board (/board, Dec 2026, Renato's pick, mockup https://claude.ai/artifact/1fgkRzQx75seJ6MPrS1bZ6): every casino player as a
// stock. Prices come from STOCK in _blackjack.js (one EVAL per hand), rides from _ride.js.
// GET /api/board (vercel.json rewrite into discord.js?web=board, routed by _casino.js):
//   ?since=<at of your last answer>  the list + wire + your rides, plus recent hands only for players who played since then
//   &p=<id>                          that player's whole quarter (up to 3,000 hands) for the Week / Quarter charts
// Open trades are public (Renato, Dec 14 2026): every ride in players[].b/f and ix.on carries { id, n rider, a amount, s start, net now, h hands | lev }.
// Tables (_tables.js): the same answer carries ix = { lp, c (daily closes), h (index hands newer than ?since), on (money on each table) }
// and your table rides; the index history is kept in memory per warm instance and topped up with a short LRANGE (IX_TOP) after the first read.
// Cost: one pipeline of 10 reads (kept 10s per warm instance, shared by everyone), + one HGETALL rd:on per player someone rides,
// + one LRANGE per player who played since your last look (all listed players on the first load), + your rides (3 + your rides).
import { kv, quarterOf, lastReset, STOCK, INDEX, money, backButton } from './_blackjack.js';
import { myRides, RIDE } from './_ride.js';
import { TABLE, tableMoney, myTables } from './_tables.js';
import { DIV } from './_dividend.js';
import { pairRows, pairCfg } from './_pairs.js';

const LIST_MS = 30 * 86400e3, CACHE_MS = 30e3, SPARK = 60;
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
  const [tRaw, lpRaw, oRaw, names, wire, act, ixLp, ixC, ixNew, ixOn, dvRaw, prOn] = await kv(['HGETALL', 'sk:t'], ['HGETALL', 'sk:lp:' + q], ['HGETALL', 'sk:o:' + day], ['HGETALL', 'bj:name'],
    ['LRANGE', 'rd:wire', 0, 29], ['ZRANGE', 'rd:act', 0, -1], ['HGETALL', 'ix:lp:' + q], ['HGETALL', 'ix:c:' + q], ['LRANGE', 'ix:h:' + q, 0, top], ['HGETALL', 'ix:on'], ['GET', 'dv:last'], ['HGETALL', 'pr:on']);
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
  const feed = (wire || []).map(x => { try { return JSON.parse(x); } catch (e) { return null; } }).filter(Boolean);
  let dv = null; try { dv = dvRaw ? JSON.parse(dvRaw) : null; } catch (e) {}
  cache = { at: now, q, day, players, dv, wire: feed, pairs: pairRows(prOn, num(lpRaw)), rode: new Set(pids), ix: { lp: num(ixLp), c: num(ixC), on: tableMoney(ixOn, num(ixLp)), h: ixH.list } };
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
  const [bal, ...lists] = await kv(['HGET', 'bj:bal', me ? me.id : '-'], ...need.map(id => ['LRANGE', `sk:h:${B.q}:${id}`, 0, fulls.includes(id) ? STOCK.keep : SPARK - 1]));
  const hist = {};
  need.forEach((id, k) => { hist[id] = (lists[k] || []).map(s => { const [t, lp, x, g, j] = String(s).split('|'); return j ? [+t, +lp, +x, g, j === 'eb' ? 2 : 1] : [+t, +lp, +x, g]; }); });
  return out({ at: B.at, now, q: B.q, players: listed, hidden, hist, full, fulls, pairs: { on: B.pairs, mine: me ? B.pairs.find(x => x.id === me.id) || null : null, ...pairCfg() }, bal: me ? Math.floor((+bal || 0) * 100) / 100 : null, wire: B.wire, me: me ? { id: me.id, name: me.name } : null,
    rides: mine, tables, dv: B.dv ? { day: B.dv.day, p: B.dv.p && { id: B.dv.p.id, n: B.dv.p.n, c: B.dv.p.c }, t: B.dv.t && { k: B.dv.t.k, tk: B.dv.t.tk, c: B.dv.t.c } } : null, div: { pct: DIV.pct, min: DIV.minHands, hold: DIV.late / 3600e3 }, ix: { lp: B.ix.lp, c: B.ix.c, on: B.ix.on, h: since ? B.ix.h.filter(r => r[0] > since - 15e3) : B.ix.h, names: INDEX.names, lev: TABLE.lev, levs: TABLE.levs, fee: TABLE.fee, amts: TABLE.amts, lo: TABLE.lo, hi: TABLE.hi, step: INDEX.step },
    ride: { lo: RIDE.lo, hi: RIDE.hi, pers: RIDE.pers, amts: RIDE.amts, fee: RIDE.fee, tip: RIDE.tip, max: RIDE.max }, step: STOCK.step });
}

// ---------- Discord /board (Dec 2026, Renato's pick, mockup https://claude.ai/artifact/Lo3C1N5UNDdPabMWHGrTXP) ----------
// /board = the market (playing now, up / down today, most backed, best / rough quarter); /board name|user = one stock with a Back button.
// Text-only embeds (Discord can't color text, so ▲ / ▼ carry the direction). Reads: the shared summary above (+ one LRANGE for a stock).
const SITE = 'https://www.thepoker.study';
// Tables on Discord (Dec 11 2026, mockup C + D): /board table:<key> = one table + a Back / Fade button (tableButton in _tables.js); the market gets a Tables field.
const TLABEL = { all: 'Players vs the House', bj: 'Blackjack', fb: 'Free Bet', mad: 'Double Down Madness', uth: 'Ultimate Texas Hold\'em', bac: 'Baccarat' };
const TCOLOR = { all: 0xece9ff, bj: 0xf1c75b, fb: 0x8ee0b0, mad: 0xff9f5a, uth: 0xe0507f, bac: 0x8f78f0 };
/** A table's last close before day (its open for that day); 0 = the quarter's start. */
const ixOpen = (B, k, day) => { const ds = Object.keys(B.ix.c).filter(f => f.endsWith('|' + k)).map(f => f.split('|')[0]).filter(d => d < day).sort(); return ds.length ? B.ix.c[ds.pop() + '|' + k] : 0; };
export const BOARD_COMMAND = { name: 'board', description: 'The Board: casino players as stocks. Leave empty for the market, or pick a player', type: 1,
  options: [{ type: 3, name: 'name', description: 'Player name', autocomplete: true, required: false }, { type: 6, name: 'user', description: 'Or pick them by Discord account', required: false },
    { type: 3, name: 'table', description: 'Or a table: back or fade the players vs the house, or one game', required: false, choices: Object.keys(INDEX.names).map(k => ({ name: `${INDEX.names[k]} · ${TLABEL[k]}`, value: k })) }] };
const px = lp => { const v = 100 * Math.exp(+lp || 0); return v.toFixed(v < 10 ? 3 : 2); };
const pct = (a, b) => { const c = (Math.exp(a - b) - 1) * 100; return `${c > 0 ? '▲ +' : c < 0 ? '▼ -' : ''}${Math.abs(c).toFixed(2)}%`; };
const bn = n => `**${String(n).replace(/[*_~`|\\]/g, '')}**`;
const qLabel = q => { const [y, n] = String(q).split('-'); return n + ' ' + y; };
const qEnd = q => { const [y, n] = String(q).split('-Q'); return +n === 4 ? Date.UTC(+y + 1, 0, 1, 16) : Date.UTC(+y, +n * 3, 1, 16); };
const sum = a => a.reduce((t, x) => t + x.a, 0);
const linkRow = (label, url, extra = []) => [{ type: 1, components: [...extra, { type: 2, style: 5, label, url }] }];

/** Interaction response data for /board. who = { id } of a player to show, or { name } to look up, or null for the market. me = who asked. */
export async function boardCommand(who, me, table = null) {
  const now = Date.now(), B = await base(now);
  if (table && INDEX.names[table]) return tableCard(B, table, now);
  const L = B.players.filter(p => now - p.t < LIST_MS);
  if (who) {
    const want = who.name ? String(who.name).trim().toLowerCase() : null;
    const p = B.players.find(x => want ? x.n.toLowerCase() === want : x.id === who.id) || (want && B.players.find(x => x.n.toLowerCase().startsWith(want)));
    if (!p) return { flags: 64, content: who.id === me ? "You're not on the Board yet. Play a $5+ hand at blackjack, Free Bet, Madness, UTH or baccarat and you'll list." : "They're not on the Board yet: no $5+ hand at a ridden game.", allowed_mentions: { parse: [] } };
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
    const tk = '$' + p.n.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10);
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
  if (tk.length) fields.push({ name: '🏦 Tables', value: tk.map(k => `**${INDEX.names[k]}** \`${px(B.ix.lp[k])}\` ${pct(B.ix.lp[k], ixOpen(B, k, B.day))}`).join('\n'), inline: false });
  const desc = !L.length ? 'Nobody has played a $5+ hand yet. A stock lists with its first hand.' : live.length ? `🟢 Playing now: ${live.map(p => `${bn(p.n)} \`${px(p.lp)}\``).join(', ')}` : 'Nobody is playing right now.';
  return { allowed_mentions: { parse: [] }, embeds: [{ color: 0xf1c75b, url: `${SITE}/board`, title: `📈 The Board · ${qLabel(B.q)}`, description: desc, fields: L.length ? fields : [],
    footer: { text: `Quarter close ${new Date(qEnd(B.q)).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })} · every ride settles, prices back to 100.00 · /board name or table: for one` } }],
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
