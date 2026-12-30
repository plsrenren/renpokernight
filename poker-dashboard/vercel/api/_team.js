// Players vs the house, as a team (Nov 27 2026, Renato's picks; mockup https://claude.ai/artifact/JnoJa7rYN4sh8ipxhhvA2U).
// The score for a casino week (Monday 16:00 UTC on) = what everyone together won or lost against the house:
//   the house games (blackjack, free bet, madness, UTH, baccarat, roulette) + what the house hands back through
//   rakeback and jackpot wins ('jackpot paid', counted the week someone wins it;
//   slices + seeds were counted until Dec 2 2026, Renato's pick: only chips a player actually got count). Poker free seats and /beg are left out (Renato's call).
// Rakeback lands in the books in two parts (Saturday: the bets part so far, Wednesday after the week: the rest), so whatever is owed
// but not paid yet is counted on top of what's paid (the score doesn't jump when it's paid, and Monday's settle counts it even though it isn't paid yet).
// Shown on the casino lobby (Vs the house card: everyone + you), on the public /house in #casino, and settled on
// Monday by teamWeek() (Vercel cron, roles.js ?weekly=1; rakeback is paid Wednesday by ?rakeback=1):
//   - everyone who bet TEAM.minBet+ that week gets TEAM.playing chips, win or lose. New chips, not in the house books.
//   - team pot (Nov 30 2026, Renato's pick, replaces the flat +$25 win bonus; mockup https://claude.ai/artifact/J4hAkxurRaGvhxbnmMMF6T):
//     starts at TEAM.pot.seedPer per player who bet TEAM.minBet+, grows TEAM.pot.rate (1%) of every bet, stops at TEAM.pot.capPer per such player.
//     Paid only if the players finish up TEAM.pot.minWin+, split by each player's share of the bets, max TEAM.pot.maxEach each (the rest goes
//     to the others; anything nobody can take stays with the house). House books line 'team bonus'. So playing more always grows it.
//   - if the players finished up at all: the Bust the House title, and the team streak goes up; at TEAM.streak weeks in a row everyone
//     who played that week gets the Bank Run overall bar.
//   - one #casino post with the result either way.
// Keys: tm (hash: streak, best, last = last settled week, lastNet), tm:done:<week> (settles once).
import { kv, money, weekKey, weekStart, rakeFor, FEED_KEEP, HOUSE_GAMES, lastReset, flowCmds } from './_blackjack.js';
import { postCasino } from './_rewards.js';

export const TEAM = { perks: ['rakeback', 'jackpot paid', 'punch card', 'side hustle', 'riding', 'live envy'], playing: 25, minBet: 50, streak: 3, cap: 1000, capYou: 250,
  pot: { seedPer: 10, rate: 0.01, capPer: 50, maxEach: 100, minWin: 50 } };
const WEEK = 7 * 864e5, KEEP = 120 * 86400;
const r2 = n => Math.round(n * 100) / 100;
const pairs = a => { const o = {}; for (let k = 0; k < (a || []).length; k += 2) o[a[k]] = a[k + 1]; return o; };

/** Rakeback owed so far from week wk's rb:wk (nets) and rb:vol (bets) (players' part, after the House Fund slice). */
export const owedFrom = (netRaw, volRaw, wk) => { const n = pairs(netRaw), v = pairs(volRaw);
  return r2([...new Set([...Object.keys(n), ...Object.keys(v)])].reduce((t, id) => t + rakeFor(n[id], v[id], wk), 0)); };

/** The players' result against the house for one week (+ = players up), from its hs:wk hash.
 *  owed = rakeback owed so far, used while the week's rakeback isn't in the books yet. */
export function teamNet(hsRaw, owed = 0) {
  const h = pairs(hsRaw);
  let house = 0;
  for (const k of [...HOUSE_GAMES, ...TEAM.perks]) house += +h[k] || 0;
  house -= Math.max(0, owed + (+h.rakeback || 0));   // owed but not paid yet (h.rakeback = paid so far, negative)
  return r2(-house);
}

/** Per game, for /house: [{ k, players }] (+ = players up), games first then the perks. */
export function teamLines(hsRaw, owed = 0) {
  const h = pairs(hsRaw), out = [];
  for (const k of HOUSE_GAMES) if (+h[k]) out.push({ k, players: r2(-h[k]) });
  const paid = -(+h.rakeback || 0), rake = Math.max(paid, owed);
  if (rake) out.push({ k: 'rakeback', players: r2(rake), owed: owed > paid + 0.004 });
  const jp = -(+h['jackpot paid'] || 0);
  if (jp) out.push({ k: 'jackpot', players: r2(jp) });
  if (+h['punch card']) out.push({ k: 'punch card', players: r2(-h['punch card']) });
  if (+h['side hustle']) out.push({ k: 'side hustle', players: r2(-h['side hustle']) });   // Side Hustle prizes (_hustle.js)
  if (+h.riding) out.push({ k: 'riding', players: r2(-h.riding) });   // Back them rides (_ride.js)
  if (+h['live envy']) out.push({ k: 'live envy', players: r2(-h['live envy']) });   // live table envy bonus (_live.js)
  return out;
}

// One-time backfill (Dec 2 2026): jackpot wins from the week of Nov 30 that landed before 'jackpot paid' existed (PR #155,
// merged Dec 2 23:49:14 UTC) are read from the casino feed and booked once (books + each winner's jpw:<week>) (tm:jpfix:<week> = "wins,total"). Safe to delete after Dec 7 2026.
const FIX_WEEK = '2026-11-30', FIX_CUT = Date.parse('2026-12-02T23:49:14Z');
const JPFIX = `
if redis.call('SET', KEYS[4], 'running', 'NX', 'EX', 2592000) == false then return 0 end
local n, sum = 0, 0
for _, x in ipairs(redis.call('LRANGE', KEYS[1], 0, -1)) do
  local ok, e = pcall(cjson.decode, x)
  if ok and e.game == 'jackpot' and e.id and tonumber(e.at or 0) >= tonumber(ARGV[1]) and tonumber(e.at or 0) < tonumber(ARGV[2]) then n = n + 1 sum = sum + tonumber(e.net or 0) redis.call('HINCRBYFLOAT', KEYS[5], e.id, tonumber(e.net or 0)) end
end
if sum > 0 then redis.call('HINCRBYFLOAT', KEYS[2], 'jackpot paid', -sum) redis.call('HINCRBYFLOAT', KEYS[3], 'jackpot paid', -sum) end
redis.call('EXPIRE', KEYS[5], 10368000) redis.call('SET', KEYS[4], n .. ',' .. sum, 'EX', 2592000)
return n`;
let fixed = false;
export async function jpBackfill(now = Date.now()) {
  if (fixed || weekKey(now) !== FIX_WEEK) return;
  try { await kv(['EVAL', JPFIX, 5, 'cas:feed', 'hs:wk:' + FIX_WEEK, 'hs:all', 'tm:jpfix:' + FIX_WEEK, 'jpw:' + FIX_WEEK, weekStart(now), FIX_CUT]); fixed = true; }
  catch (e) { console.error('jp backfill', e); }
}

/** Splits the pot by bets, nobody over TEAM.pot.maxEach (their extra goes to the others). rows = [[id, bet]]. Cents, rounded down. */
export function potShares(pot, rows, maxEach = TEAM.pot.maxEach) {
  const out = {}; let left = pot, open = rows.filter(r => r[1] > 0);
  while (open.length && left > 0.004) {
    const tot = open.reduce((t, r) => t + r[1], 0), over = open.filter(r => left * r[1] / tot > maxEach);
    if (!over.length) { for (const [id, b] of open) out[id] = left * b / tot; break; }
    for (const [id] of over) { out[id] = maxEach; left -= maxEach; }
    open = open.filter(r => !over.includes(r));
  }
  for (const id in out) out[id] = Math.floor(out[id] * 100 + 1e-6) / 100;
  return out;
}

/** The team pot for a week from its rb:vol hash: { pot, cap, q (players in), bet (everyone's bets), shares {id: chips} }. */
export function potFrom(volRaw) {
  const v = pairs(volRaw), P = TEAM.pot, ids = Object.keys(v).filter(id => +v[id] >= TEAM.minBet);
  const bet = Object.values(v).reduce((t, x) => t + (+x || 0), 0), q = ids.length, cap = P.capPer * q;
  const pot = r2(Math.min(cap, q ? P.seedPer * q + P.rate * bet : 0));
  return { pot, cap, q, bet: r2(bet), shares: potShares(pot, ids.map(id => [id, +v[id]])) };
}

/** The lobby card: { team, games (teamLines, for the card's More drawer), you, ends, streak, players } (you = your own net at the house games
 *  + your jackpot wins this week (jpWon = HGET jpw:<week> id, Dec 2 2026, Renato's ask), null if you haven't played). */
export function teamView(hsRaw, netRaw, volRaw, tmRaw, meId, now = Date.now(), jpWon = 0) {
  const n = pairs(netRaw), v = pairs(volRaw), t = pairs(tmRaw), owed = owedFrom(netRaw, volRaw), P = potFrom(volRaw);
  const pot = { pot: P.pot, cap: P.cap, q: P.q, minWin: TEAM.pot.minWin, minBet: TEAM.minBet, bet: meId ? r2(+v[meId] || 0) : null, share: meId && P.shares[meId] !== undefined ? P.shares[meId] : null };
  return { team: teamNet(hsRaw, owed), games: teamLines(hsRaw, owed), pot, you: meId && (n[meId] !== undefined || v[meId] !== undefined || +jpWon > 0) ? r2((+n[meId] || 0) + (+jpWon || 0)) : null,
    ends: weekStart(now) + WEEK, streak: +t.streak || 0, players: Object.keys(v).filter(id => +v[id] > 0).length, cap: TEAM.cap, capYou: TEAM.capYou };
}

/** The line under the bar: what it takes this week. */
export function goalLine(team, ends, now = Date.now()) {
  const ms = Math.max(0, ends - now), d = Math.floor(ms / 864e5), h = Math.floor(ms / 36e5) % 24;
  const left = d > 0 ? `${d}d ${h}h left` : `${h}h ${Math.floor(ms / 6e4) % 60}m left`;
  return team > 0 ? `Hold the lead · ${left}` : `${money(Math.max(0.01, -team))} to get it back · ${left}`;
}

const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const day = ms => { const d = new Date(ms); return `${MON[d.getUTCMonth()]} ${d.getUTCDate()}`; };

/** Monday: settles last week once. Its rakeback isn't paid until Wednesday, so the rakeback owed is counted (owedFrom). Returns a short report. */
export async function teamWeek(now = Date.now()) {
  const to = weekStart(now), from = to - WEEK, last = weekKey(from), cur = weekKey(now);
  const [first] = await kv(['SET', 'tm:done:' + last, String(now), 'NX', 'EX', KEEP]);
  if (!first) return { week: last, skipped: 'already done' };
  const [hs, vol, names, tm, net] = await kv(['HGETALL', 'hs:wk:' + last], ['HGETALL', 'rb:vol:' + last], ['HGETALL', 'bj:name'], ['HGETALL', 'tm'], ['HGETALL', 'rb:wk:' + last]);
  const team = teamNet(hs, owedFrom(net, vol, last)), won = team > 0.004, t = pairs(tm), nm = pairs(names), v = pairs(vol);
  const streak = won ? (+t.streak || 0) + 1 : 0, best = Math.max(+t.best || 0, streak);
  const who = Object.keys(v).filter(id => +v[id] >= TEAM.minBet);
  const P = potFrom(vol), potPaid = team >= TEAM.pot.minWin - 0.004 && P.pot > 0;
  const share = id => potPaid ? P.shares[id] || 0 : 0, potCost = r2(who.reduce((t, id) => t + share(id), 0));
  const cmds = [['HSET', 'tm', 'streak', streak, 'best', best, 'last', last, 'lastNet', team]];
  for (const id of who) {
    const each = r2(TEAM.playing + share(id));
    cmds.push(['HINCRBYFLOAT', 'bj:bal', id, each],
      ['LPUSH', 'cas:feed', JSON.stringify({ id, name: nm[id] || 'Someone', game: 'team bonus', why: share(id) ? `team pot ${money(share(id))} + ${money(TEAM.playing)} for playing` : won ? 'players beat the house' : 'thanks for playing', net: each, src: 'night', at: now })]);
    if (won) cmds.push(['HINCRBY', 'ac:n:' + id, 'bust', 1], ...(streak >= TEAM.streak ? [['HINCRBY', 'ac:n:' + id, 'bust3', 1]] : []), ['SADD', 'ac:dirty', id]);
  }
  if (who.length) cmds.push(['LTRIM', 'cas:feed', 0, FEED_KEEP - 1]);
  // the team pot comes from the house (its own books line, not part of the score); the $25 for playing is new chips
  // Team Spirit buff (_buffs.js): +25% on /daily for the same players until next Monday's settle
  if (won && who.length) cmds.push(['SET', 'bf:team', JSON.stringify({ ids: who, until: to + WEEK, net: team }), 'PXAT', to + WEEK]);
  cmds.push(...flowCmds('team $25', TEAM.playing * who.length));   // money flow (/money): the $25s are new chips, outside the house books
  if (potCost > 0) cmds.push(['HINCRBYFLOAT', 'hs:wk:' + cur, 'team bonus', -potCost], ['EXPIRE', 'hs:wk:' + cur, KEEP], ['HINCRBYFLOAT', 'hs:all', 'team bonus', -potCost]);
  await kv(...cmds);
  let posted;
  const top = potPaid ? Math.max(0, ...who.map(share)) : 0;
  try { posted = await postCasino({ content: teamText({ team, won, streak, n: who.length, pot: potPaid ? potCost : 0, top, from, to }), allowed_mentions: { parse: [] } }); }
  catch (e) { console.error('team post', e); posted = 'failed: ' + e.message; }
  return { week: last, team, won, streak, paid: who.length, pot: potPaid ? potCost : 0, potWas: P.pot, posted };
}

/** The Monday #casino post. */
export function teamText({ team, won, streak, n, pot = 0, top = 0, from, to }) {
  const head = won ? `🏦 **Players beat the house by ${money(team)}** · ${day(from)} to ${day(to)} 🎉` : `🏦 **The house took ${money(-team)}** · ${day(from)} to ${day(to)}. Run it back.`;
  const lines = [head];
  if (won) lines.push(`${streak >= 2 ? `🔥 ${streak} weeks in a row. ` : ''}Everyone who played gets the **Bust the House** title${streak >= TEAM.streak ? ' and the **Bank Run** bar' : ''}.`);
  if (pot > 0) lines.push(`🏆 **Team pot ${money(pot)}** split by bets${top ? `, biggest share ${money(top)}` : ''}.`);
  else if (won && n) lines.push(`Players won by less than ${money(TEAM.pot.minWin)}, so the team pot stays with the house.`);
  if (n) lines.push(`💰 **+${money(TEAM.playing)}** to all ${n} player${n === 1 ? '' : 's'} who bet ${money(TEAM.minBet)}+, for playing.`);
  lines.push('-# New week starts now · /house shows the score');
  return lines.join('\n');
}

// Bets by day (Dec 14 2026, Renato: "can we store bet volume?"). rb:vol:<week> already holds each player's bets for the week; once a day,
// in the hour after the 16:00 UTC reset, sweepRides (every 5 min via invite.js) copies that week's running total into hash bv
// (field = the day that just ended, as its start date; value = { wk, cum, n players, at }). A day's bets = its cum minus the day before's
// (same week) or its whole cum (first day of a week). ~3 commands a day, nothing per hand. /house shows the last 7 days.
const DAY = 864e5, iso = t => new Date(t).toISOString().slice(0, 10);
let bvSeen = '';
export async function snapBets(now = Date.now()) {
  const end = lastReset(now), day = iso(end - DAY);
  if (now - end > 3600e3 || bvSeen === day) return null;
  bvSeen = day;
  const [had] = await kv(['HEXISTS', 'bv', day]);
  if (+had) return null;
  const wk = weekKey(end - 1), [vol] = await kv(['HGETALL', 'rb:vol:' + wk]), v = pairs(vol);
  const row = { wk, cum: r2(Object.values(v).reduce((t, x) => t + (+x || 0), 0)), n: Object.keys(v).length, at: now };
  await kv(['HSETNX', 'bv', day, JSON.stringify(row)]);
  return { day, ...row };
}
/** [{ day, bets, n }] oldest first, from HGETALL bv, plus today so far from this week's rb:vol (curVol) when given. */
export function betDays(bvRaw, curVol = null, now = Date.now()) {
  const rows = Object.entries(pairs(bvRaw)).map(([day, j]) => { try { return { day, ...JSON.parse(j) }; } catch (e) { return null; } }).filter(Boolean).sort((a, b) => a.day < b.day ? -1 : 1);
  const out = rows.map((r, i) => { const p = rows[i - 1], same = p && p.wk === r.wk;
    return { day: r.day, bets: r2(r.cum - (same ? p.cum : 0)), n: same ? null : r.n }; });
  if (curVol) {
    const v = pairs(curVol), cum = Object.values(v).reduce((t, x) => t + (+x || 0), 0), wk = weekKey(now), p = rows[rows.length - 1];
    out.push({ day: iso(lastReset(now)), bets: r2(cum - (p && p.wk === wk ? p.cum : 0)), today: true });
  }
  return out;
}
const WD = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
function betDaysBlock(days) {
  const last = days.slice(-8), top = Math.max(1, ...last.map(d => d.bets));
  return '```\n' + last.map(d => (d.today ? 'Today' : WD[new Date(d.day + 'T12:00:00Z').getUTCDay()] + ' ' + d.day.slice(5).replace('-', '/')).padEnd(10)
    + money(d.bets).padStart(11) + ' ' + '█'.repeat(Math.round(d.bets / top * 12))).join('\n') + '\n```';
}

const LABEL = { blackjack: 'blackjack', 'free bet': 'free bet', madness: 'madness', UTH: 'UTH', 'three card': 'three card poker', baccarat: 'baccarat', roulette: 'roulette', craps: 'craps', rakeback: 'rakeback', jackpot: 'jackpot', riding: 'riding' };
const sg = n => (n < 0 ? '−' : '+') + money(Math.abs(n));
/** The public /house embed (D1): players vs the house this week. */
export async function houseEmbed(now = Date.now()) {
  await jpBackfill(now);
  const wk = weekKey(now);
  const [hs, net, vol, tm, bv] = await kv(['HGETALL', 'hs:wk:' + wk], ['HGETALL', 'rb:wk:' + wk], ['HGETALL', 'rb:vol:' + wk], ['HGETALL', 'tm'], ['HGETALL', 'bv']);
  const days = betDays(bv, vol, now), weekBets = Object.values(pairs(vol)).reduce((t, x) => t + (+x || 0), 0);
  const owed = owedFrom(net, vol), team = teamNet(hs, owed), up = team > 0, t = pairs(tm), P = potFrom(vol);
  const pos = Math.round(5 - Math.max(-1, Math.min(1, team / TEAM.cap)) * 5);
  const meter = 'Players ' + '▬'.repeat(pos) + '🔘' + '▬'.repeat(10 - pos) + ' House';
  const rows = teamLines(hs, owed).map(l => (LABEL[l.k] || l.k).padEnd(10) + sg(l.players).padStart(12) + '  ' + (l.players >= 0 ? '🟢' : '🔴'));
  const players = Object.keys(pairs(vol)).length;
  return { color: up ? 0x5fd38d : 0xff6b7d, title: '🏦 Players vs the House',
    description: [`**${up ? `🟢 Players are up ${money(team)}` : `🔴 The house is up ${money(-team || 0)}`} this week**`, meter, goalLine(team, weekStart(now) + WEEK, now)].join('\n'),
    fields: [
      { name: `This week · ${players} player${players === 1 ? '' : 's'}`, value: rows.length ? '```\n' + rows.join('\n') + '\n```' : 'Nobody has played yet.' },
      { name: `🎲 Bets · ${money(weekBets)} this week`, value: days.length > 1 ? betDaysBlock(days) : 'By-day totals start after the next daily reset.' },
      { name: `🏆 Team pot ${money(P.pot)}`, value: `Grows 1% of every bet${P.cap ? `, up to ${money(P.cap)}` : ''}. Paid Monday if players finish up ${money(TEAM.pot.minWin)}+, split by how much each player bet (max ${money(TEAM.pot.maxEach)} each).` },
      { name: 'Monday', value: `Bet ${money(TEAM.minBet)}+ → **${money(TEAM.playing)}**. Players win → team pot + **Bust the House** title${+t.streak ? ` · 🔥 ${t.streak} week${+t.streak === 1 ? '' : 's'} in a row` : ''}` },
    ],
    footer: { text: '+ = players won · thepoker.study/casino' } };
}
