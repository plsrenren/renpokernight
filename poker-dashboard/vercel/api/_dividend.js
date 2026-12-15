// Daily dividend (Dec 12 2026, Renato's "ship", mockup https://claude.ai/artifact/CtTwqJp64zEbboDtC9w62q): at each daily reset (16:00 UTC) the
// day that just ended pays out on the Board:
//   - Top player stock = biggest % gain that day among players with DIV.minHands+ hands that day, and it has to be up.
//   - Top table = biggest % gain of the 6 tables (_tables.js), also has to be up. No winner = nothing for that side.
//   - Everyone BACKING the top stock at the reset gets DIV.pct (2%) of their ride amount (free rides too; faders nothing).
//     Pair trades (Dec 15 2026, Renato) count too, but only a pair whose LONG leg is the top stock (same 2% of the pair amount, same 24h rule, free pairs too);
//     shorting the top stock in a pair gets nothing.
//     Table backers get NO chips (Dec 14 2026, Renato: low-margin table rides on every table farmed it), only the hidden luck below. A ride has to have been open
//     DIV.late (24 hours, Dec 14 2026, Renato: was 1 hour) before the reset, i.e. the whole day, so nobody can jump on the leader late and leave after. The top stock's player gets DIV.player ($5).
//   - Plus HIDDEN luck (Renato: never named anywhere): backers +1 per winner they back, the player +2, kept in hash lk:h (id -> points) and
//     added to the next pay envelope by claimDaily with the hidden bet luck. Players only see a vague 🍀 line in the post (HINTS).
// Paid as new chips, house books 'dividend' (not a TEAM perk, so it stays out of the players vs the house score), ride history gets DIVIDEND rows
// (rd:done, dv: 1), the Board's wire gets a line, dv:last keeps the last payout for the Board strip.
// Run by sweepRides (the 5-minute scheduler) during the first hour after the reset; one SET NX a check in that hour, nothing the rest of the day.
import { kv, money, quarterOf, lastReset, weekKey, expOnce, KEEP_WEEKS, INDEX } from './_blackjack.js';
import { postCasino } from './_rewards.js';

export const DIV = { pct: 0.02, player: 5, minHands: 10, late: 24 * 3600e3, luck: 1, playerLuck: 2, window: 3600e3 };
const DAY = 864e5, r2 = n => Math.round(n * 100) / 100;
const HINTS = ['🍀 Something tells me tomorrow\'s paycheck looks good for a few of you.', '🍀 A few of you might want to open your next envelope slowly.',
  '🍀 Word is the day job is feeling generous to some of you.', '🍀 Somebody\'s next payday is looking up.'];
const pick = a => a[Math.floor(Math.random() * a.length)];
const pairs = a => { const o = {}; for (let k = 0; k < (a || []).length; k += 2) o[a[k]] = a[k + 1]; return o; };
const json = s => { try { return JSON.parse(s); } catch (e) { return null; } };
const iso = t => new Date(t).toISOString().slice(0, 10);
const clean = s => String(s || 'Someone').replace(/[*_~`|<>@]/g, '').trim() || 'Someone';
const pctTxt = c => (c >= 0 ? '+' : '') + (c * 100).toFixed(2) + '%';
const book = cost => { const wk = weekKey(); return [['HINCRBYFLOAT', 'hs:wk:' + wk, 'dividend', -cost], ...expOnce('hs:wk:' + wk, KEEP_WEEKS), ['HINCRBYFLOAT', 'hs:all', 'dividend', -cost]]; };

let seen = '';
/** From sweepRides: pays yesterday's dividend once, in the first DIV.window after the reset. Returns the result or null. */
export async function maybeDividend(now = Date.now()) {
  const end = lastReset(now), day = iso(end - DAY);
  if (now - end > DIV.window || seen === day) return null;
  const [got] = await kv(['SET', 'dv:done:' + day, '1', 'NX', 'EX', 7 * 86400]);
  seen = day;
  if (!got) return null;
  return payDividend(end - DAY, end).catch(e => { console.error('dividend', e); return null; });
}

/** The day's winners (no payout): { p: { id, n, c, hands } | null, t: { k, c } | null }. start/end = that day's reset times. */
export async function winners(start, end) {
  const q = quarterOf(start), day = iso(start), nq = quarterOf(end) === q;
  const [oRaw, nRaw, lpRaw, cRaw, names] = await kv(['HGETALL', 'sk:o:' + day], ['HGETALL', 'sk:o:' + iso(end)], ['HGETALL', 'sk:lp:' + q], ['HGETALL', 'ix:c:' + q], ['HGETALL', 'bj:name']);
  const O = pairs(oRaw), N = pairs(nRaw), LP = pairs(lpRaw), C = pairs(cRaw), NM = pairs(names);
  // players: open = their first-hand price that day; close = their open the next day (they've played since) or the price now
  const cand = Object.keys(O).map(id => { const close = nq && N[id] !== undefined ? +N[id] : +LP[id] || 0; return { id, n: clean(NM[id]), c: Math.exp(close - +O[id]) - 1 }; })
    .filter(x => x.c > 0).sort((a, b) => b.c - a.c).slice(0, 6);
  let p = null;
  if (cand.length) {
    const lists = await kv(...cand.map(x => ['LRANGE', `sk:h:${q}:${x.id}`, 0, 999]));
    for (const [i, x] of cand.entries()) {
      const hands = (lists[i] || []).filter(s => { const t = +String(s).split('|')[0]; return t >= start && t < end; }).length;
      if (hands >= DIV.minHands) { p = { ...x, hands }; break; }
    }
  }
  // tables: close = the day's last-hand price (ix:c), open = the latest close before it (0 = the quarter's start)
  let t = null;
  for (const k of Object.keys(INDEX.names)) {
    if (C[day + '|' + k] === undefined) continue;
    const ds = Object.keys(C).filter(f => f.endsWith('|' + k)).map(f => f.split('|')[0]).filter(d => d < day).sort(), o = ds.length ? +C[ds.pop() + '|' + k] : 0;
    const c = Math.exp(+C[day + '|' + k] - o) - 1;
    if (c > 0 && (!t || c > t.c)) t = { k, tk: INDEX.names[k], c };
  }
  return { p, t };
}

/** Pays the day [start, end): see the top of the file. Returns { p, t } with what each paid. */
export async function payDividend(start, end) {
  const { p, t } = await winners(start, end);
  if (!p && !t) return { p, t };
  const got = await kv(...(p ? [['HGETALL', 'rd:on:' + p.id], ['HGETALL', 'pr:on']] : []), ...(t ? [['HGETALL', 'ix:on']] : []));
  const pRaw = p ? got[0] : null, prRaw = p ? got[1] : null, ixRaw = t ? got[p ? 2 : 0] : null;
  const cut = end - DIV.late, cmds = [], wire = [], lines = ['💰 **Daily dividend**'];
  const pay = (rid, amt, pn, a) => {
    cmds.push(['HINCRBYFLOAT', 'bj:bal', rid, amt], ['HINCRBY', 'lk:h', rid, DIV.luck],
      ['LPUSH', 'rd:done:' + rid, JSON.stringify({ dv: 1, pn, a, d: 0, n: 0, profit: amt, back: amt, why: 'dividend', at: end })],
      ['LTRIM', 'rd:done:' + rid, 0, 4], ['EXPIRE', 'rd:done:' + rid, 30 * 86400]);
  };
  let total = 0;
  if (p) {
    const back = Object.entries(pairs(pRaw)).map(([rid, raw]) => [rid, json(raw)]).filter(([, r]) => r && !r.d && (+r.s || 0) <= cut);
    // pairs long the top stock (pr:on, rider id -> { l long, s short, a, st start, q }), open the whole day
    const prs = Object.entries(pairs(prRaw)).map(([rid, raw]) => [rid, json(raw)]).filter(([, r]) => r && r.l === p.id && r.q === quarterOf(start) && (+r.st || 0) <= cut);
    let sum = 0;
    for (const [rid, r] of back) { const amt = Math.max(0.01, r2(r.a * DIV.pct)); sum += amt; pay(rid, amt, p.n, r.a); }
    for (const [rid, r] of prs) { const amt = Math.max(0.01, r2(r.a * DIV.pct)); sum += amt; pay(rid, amt, `${clean(r.ln)} / ${clean(r.sn)}`, r.a); }
    back.push(...prs);
    cmds.push(['HINCRBYFLOAT', 'bj:bal', p.id, DIV.player], ['HINCRBY', 'lk:h', p.id, DIV.playerLuck]);
    p.backers = back.length; p.paid = r2(sum); total += sum + DIV.player;
    lines.push(`📈 Top stock: **${p.n}** ${pctTxt(p.c)} · ${back.length ? `${back.length === 1 ? '1 backer gets' : `${back.length} backers split`} **${money(p.paid)}**, ` : ''}${p.n} gets **${money(DIV.player)}**`);
    wire.push(`💰 Dividend: **${p.n}** was the top stock (${pctTxt(p.c)}). ${back.length ? `Backers got ${money(p.paid)}, ` : ''}${p.n} got ${money(DIV.player)}.`);
  }
  if (t) {
    const back = Object.entries(pairs(ixRaw)).map(([f, raw]) => [f.split('|')[0], json(raw)]).filter(([, r]) => r && r.k === t.k && !r.f && r.q === quarterOf(start) && (+r.s || 0) <= cut);
    let sum = 0;
    for (const [rid] of back) cmds.push(['HINCRBY', 'lk:h', rid, DIV.luck]);   // hidden luck only, no chips, no history row
    t.backers = back.length; t.paid = 0;
    lines.push(`🏦 Top table: **${t.tk}** ${pctTxt(t.c)}`);
    wire.push(`💰 **${t.tk}** was the top table (${pctTxt(t.c)}).`);
  }
  total = r2(total);
  const last = { day: iso(start), at: end, p: p ? { id: p.id, n: p.n, c: p.c, paid: p.paid, b: p.backers } : null, t: t ? { k: t.k, tk: t.tk, c: t.c, paid: t.paid, b: t.backers } : null };
  cmds.push(...(total > 0 ? book(total) : []), ['SET', 'dv:last', JSON.stringify(last), 'EX', 3 * 86400],
    ...wire.map(s => ['LPUSH', 'rd:wire', JSON.stringify({ t: end, s })]), ['LTRIM', 'rd:wire', 0, 29]);
  await kv(...cmds);
  if (p || (t && t.backers)) lines.push(pick(HINTS));
  await postCasino({ content: lines.join('\n'), allowed_mentions: { parse: [] } }).catch(e => console.error('dividend post', e));
  return { p, t, total };
}
