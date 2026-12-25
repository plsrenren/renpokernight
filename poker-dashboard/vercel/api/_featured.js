// Game of the Week (Nov 26 2026, Renato's pick, mockup https://claude.ai/artifact/WzSVBFfwQPHRjNk2CA4aov).
// One house game is featured each casino week (weeks start Monday 16:00 UTC, same as the rakeback week), in a fixed rotation:
// blackjack -> UTH -> free bet -> baccarat -> roulette -> around again (the week of Nov 23 2026 is roulette, the site roulette launch).
//   - Losing hands on the featured game put GOTW.cut (3% since Dec 24 2026, was 4%) into the mystery jackpot instead of JP.cut (2%), see jackpotCmds.
//     A bigger slice also makes those hands twice as likely to be the one that crosses the secret drop point, so the
//     "double odds" need no rule of their own.
//   - Headliner: highest PEAK net on the featured game that week (best running total at any point, Renato's call Nov 28 2026,
//     so cashing out on top isn't punished by playing on), GOTW.minHands hands or more by the end of the week (ties: more hands).
//     Monday's cron (roles.js ?weekly=1) bumps ac:n:<id> gwwin, checkAccolades stamps the title, and one
//     #casino post names the winner and kicks off the new week's game.
//   - Titles (ACC in loot.js): Headliner (gwwin 1), Floor Favorite (gwwin 3), VIP (gwbest 4 = minHands+ featured hands 4 weeks
//     running; gwrun/gwbest kept by awardWeek, gw:run = who has a run going), Comped (gwjack, bumped by the jackpot Lua on a featured hand).
//   - Punch card (Dec 2026, Renato's pick "mystery punches", mockup https://claude.ai/artifact/9Na4SeGankZDn5EYHZPHpH): 7 holes, one a casino
//     DAY (Dec 14 2026, Renato: the 4-hole card got used up too fast at one hole per 25 hands). Each player's hole for the day lands on a
//     secret random featured hand with a PUNCH.minBet+ bet, 1 to PUNCH.every (punchAt: hash of id + day + a server secret, so nobody can work it out).
//     One secret random hole of the 7 (bigHole: hash of id + week + a server secret) always pays PUNCH.big $25 (Renato, Dec 14 2026); the others roll PUNCH.prizes. Each hole pays a random prize (PUNCH.prizes) on the spot,
//     inside the same count EVAL (books line 'punch card', a Game of the Week perk in players vs the house). Every punch is scratched the
//     moment it's earned: site = note under the table; Discord = a private follow-up only the player sees, prize behind a spoiler.
//     gw:p:<week> ('<id>:<MM-DD>' -> that day's $5+ featured hands; plain '<id>' fields are week totals from before Dec 14 2026), gw:pc:<week> (id -> "8s,3": prizes in order, s = scratched).
// Live table hands count too: they go through feedCmds like every other house hand.
// Redis: gw:<week> (id -> net on the featured game), gw:n:<week> (id -> hands), gw:pk:<week> (id -> peak net), 30 days; gw:done:<week> (award paid once).
import { kv, kvHooks, money, weekKey, weekStart, paydayStart, expFirst, lastReset } from './_blackjack.js';
import { createHash } from 'node:crypto';
import { postCasino } from './_rewards.js';
import { BUFFS, buffReads, activeBuffs } from './_buffs.js';
import { shownLuck } from './_luck.js';

export const GOTW = { cut: 0.03, minHands: 20, near: 5 };
export const PUNCH = { every: 25, max: 7, big: 25, minBet: 5, prizes: [[2, 35], [3, 24], [5, 18], [8, 11], [10, 7], [15, 4], [25, 1]] }; // [prize, % chance], avg $4.75
/** A random hole prize (picked in JS, used by the Lua only when the hand punches). */
export function punchPrize(r = Math.random()) { let x = r * 100; for (const [v, w] of PUNCH.prizes) if ((x -= w) < 0) return v; return PUNCH.prizes[0][0]; }
// Three Card Poker joined after roulette (Renato, Dec 15 2026). The rotation before NEW_ANCHOR (the week of Dec 21 2026) stays the old
// five-game one, so past weeks (awards, headliner posts) and the next two weeks are unchanged: Dec 21 baccarat, Dec 28 roulette, Jan 4 three card.
// Craps joined after three card (Renato, Dec 23 2026) from CRAPS_ANCHOR (the week of Jan 11 2027) on; weeks before it keep the six-game list.
export const FEATURED = ['blackjack', 'UTH', 'free bet', 'baccarat', 'roulette', 'three card', 'craps'];
const OLD_FEATURED = FEATURED.slice(0, 5), SIX_FEATURED = FEATURED.slice(0, 6);
export const GAME_INFO = {
  blackjack: { name: 'Blackjack', short: 'Blackjack', cmd: '/blackjack', route: 'blackjack', color: 0xf1c75b, css: '#f1c75b' },
  UTH: { name: "Ultimate Texas Hold'em", short: 'UTH', cmd: '/uth', route: 'uth', color: 0x8f78f0, css: '#8f78f0' },
  'free bet': { name: 'Free Bet Blackjack', short: 'Free Bet', cmd: '/freebet', route: 'freebet', color: 0xe0507f, css: '#e0507f' },
  baccarat: { name: 'Baccarat', short: 'Baccarat', cmd: '/baccarat', route: 'baccarat', color: 0x7fb6ff, css: '#7fb6ff' },
  roulette: { name: 'Roulette', short: 'Roulette', cmd: '/roulette', route: 'roulette', color: 0x8ee0b0, css: '#8ee0b0' },
  'three card': { name: 'Three Card Poker', short: 'Three Card', cmd: '/threecard', route: 'threecard', color: 0x9fe870, css: '#9fe870' },
  craps: { name: 'Craps', short: 'Craps', cmd: '/craps', route: 'craps', color: 0xf6f3ea, css: '#f6f3ea' },
};
const WEEK = 7 * 864e5, ANCHOR = Date.UTC(2026, 10, 23), ANCHOR_IDX = 4, NEW_ANCHOR = Date.UTC(2026, 11, 21), NEW_IDX = 3, CRAPS_ANCHOR = Date.UTC(2027, 0, 11), CRAPS_IDX = 6;
export const KEEP = 30 * 86400;
const SITE = 'https://www.thepoker.study';
// one more week in a row for VIP: gwrun + 1, keep the best in gwbest
const RUN = "local r=redis.call('HINCRBY',KEYS[1],'gwrun',1) if r>tonumber(redis.call('HGET',KEYS[1],'gwbest') or '0') then redis.call('HSET',KEYS[1],'gwbest',r) end return r";

/** The featured game ('blackjack' | 'UTH' | 'free bet' | 'baccarat' | 'roulette' | 'three card' | 'craps') for the casino week holding `now`. */
export function featuredGame(now = Date.now()) {
  const wk = Date.parse(weekKey(now));
  const [L, from, idx] = wk < NEW_ANCHOR ? [OLD_FEATURED, ANCHOR, ANCHOR_IDX] : wk < CRAPS_ANCHOR ? [SIX_FEATURED, NEW_ANCHOR, NEW_IDX] : [FEATURED, CRAPS_ANCHOR, CRAPS_IDX];
  const n = Math.round((wk - from) / WEEK) + idx;
  return L[((n % L.length) + L.length) % L.length];
}
/** When this week's game switches (ms). */
export const featuredEnds = (now = Date.now()) => weekStart(now) + WEEK;

/** The casino day (from the 16:00 UTC reset) as 'MM-DD': the punch card counts hands per day. */
export const punchDay = (now = Date.now()) => new Date(lastReset(now)).toISOString().slice(5, 10);
/** Which of the week's PUNCH.max holes pays PUNCH.big: 1..max, fixed per player per week, secret. */
export const bigHole = (id, wk = weekKey()) => 1 + createHash('sha256').update(`${id}|${wk}|bighole|${process.env.KV_REST_API_TOKEN || ''}`).digest().readUInt32BE(0) % PUNCH.max;
/** Which $5+ featured hand of the day punches this player's hole: 1..PUNCH.every, fixed per player per day, secret (salted with a server env value). */
export const punchAt = (id, day = punchDay()) => 1 + createHash('sha256').update(`${id}|${day}|punch|${process.env.KV_REST_API_TOKEN || ''}`).digest().readUInt32BE(0) % PUNCH.every;
// one command per featured hand: net + hand count + peak net for the week, kept 30 days; plus the punch card (returns the punch number or 0)
// KEYS: gw, gw:n, gw:pk, gw:p, gw:pc, bj:bal, hs:wk, hs:all. ARGV: id, net, keep, wager, prize, seen ('s' or ''), punchAt, max, minBet, keepP, keepFull, '<id>:<day>', big, bigHole (the hole that pays big)
// Punch = the day's count reaching exactly ARGV[7] = punchAt (so one a day) while the card has fewer than `max` holes; reads gw:pc only on that hand.
// keep / keepP = 0 skips the EXPIREs on gw/gw:n/gw:pk and gw:p once this instance has set them this week (expFirst; Dec 3 2026, saves Redis
// commands: every redis.call inside a script is billed); the Monday cron sets them again on last week's keys (weeklyExpires).
const COUNT = "local t=redis.call('HINCRBYFLOAT',KEYS[1],ARGV[1],ARGV[2]) local n=tonumber(t) redis.call('HINCRBY',KEYS[2],ARGV[1],1) "
  + "local p=redis.call('HGET',KEYS[3],ARGV[1]) if (not p) or n>tonumber(p) then redis.call('HSET',KEYS[3],ARGV[1],t) end "
  + "if tonumber(ARGV[3])>0 then for i=1,3 do redis.call('EXPIRE',KEYS[i],ARGV[3]) end end "
  + "if tonumber(ARGV[4])<tonumber(ARGV[9]) then return 0 end "
  + "local c=redis.call('HINCRBY',KEYS[4],ARGV[12],1) if tonumber(ARGV[10])>0 then redis.call('EXPIRE',KEYS[4],ARGV[10]) end "
  + "if c~=tonumber(ARGV[7]) then return 0 end "
  + "local o=redis.call('HGET',KEYS[5],ARGV[1]) local h=0 if o then h=select(2,string.gsub(o,',',','))+1 end "
  + "if h>=tonumber(ARGV[8]) then return 0 end "
  + "local z=tonumber(ARGV[5]) if h+1==tonumber(ARGV[14]) then z=tonumber(ARGV[13]) end redis.call('HINCRBYFLOAT',KEYS[6],ARGV[1],z) "
  + "redis.call('HINCRBYFLOAT',KEYS[7],'punch card',-z) redis.call('HINCRBYFLOAT',KEYS[8],'punch card',-z) "
  + "local v=z..ARGV[6] redis.call('HSET',KEYS[5],ARGV[1],o and (o..','..v) or v) redis.call('EXPIRE',KEYS[5],ARGV[11]) "
  + "return h+1";
/** Headliner race + punch card counters for one finished house hand ([] unless it was the featured game). Appended by feedCmds.
 *  Every punch arrives already scratched, the moment it's earned (Renato, Dec 2026); src is kept for callers. */
export function featuredCmds(id, game, net, wager = 0, src = 'discord') {
  if (!id || game !== featuredGame()) return [];
  const wk = weekKey(), bet = Math.round((+wager || 0) * 100) / 100;
  const keep = expFirst('gw:' + wk) ? KEEP : 0, keepP = bet >= PUNCH.minBet && expFirst('gw:p:' + wk) ? KEEP : 0;
  return [['EVAL', COUNT, 8, 'gw:' + wk, 'gw:n:' + wk, 'gw:pk:' + wk, 'gw:p:' + wk, 'gw:pc:' + wk, 'bj:bal', 'hs:wk:' + wk, 'hs:all',
    id, Math.round((+net || 0) * 100) / 100, keep, bet, punchPrize(), 's', punchAt(id), PUNCH.max, PUNCH.minBet, keepP, KEEP, id + ':' + punchDay(), PUNCH.big, bigHole(id, wk)]];
}
/** Lobby reads for your punch card this week. */
export const punchReads = (id, now = Date.now()) => [['HGET', 'gw:p:' + weekKey(now), id + ':' + punchDay(now)], ['HGET', 'gw:pc:' + weekKey(now), id]];
/** { hands (today's), today (today's hole is punched), holes: [{ prize, seen }], every, max } from the two punchReads answers. The hand it lands on stays secret. */
export function punchView(nRaw, pcRaw, id = '', now = Date.now()) {
  const holes = String(pcRaw || '').split(',').filter(Boolean).map(x => ({ prize: parseFloat(x), seen: x.endsWith('s') })), hands = +nRaw || 0;
  return { hands, today: !!id && hands >= punchAt(id, punchDay(now)), holes, every: PUNCH.every, max: PUNCH.max, big: PUNCH.big, minBet: PUNCH.minBet, perDay: 1 };
}
// marks hole ARGV[2] (1-based) scratched; returns how many holes there are
const SCRATCH = "local s=redis.call('HGET',KEYS[1],ARGV[1]) if not s then return 0 end local out={} local i=0 "
  + "for part in string.gmatch(s,'[^,]+') do i=i+1 if i==tonumber(ARGV[2]) and not string.find(part,'s') then part=part..'s' end out[#out+1]=part end "
  + "redis.call('HSET',KEYS[1],ARGV[1],table.concat(out,',')) return i";
// Luck tilts punch prizes (Renato, Dec 12 2026): each luck point (buffs + one-shots + the hidden dividend luck in lk:h) = PUNCH_LUCK chance
// the prize is rolled twice and the bigger one kept (avg $4.75 -> ~$5.65 at +5 -> ~$6.55 at +10). Luck is only read here, the next /daily uses it up.
// Runs only when a hole was punched (kvHooks.onPunch from kv(), set in discord.js: _blackjack.js imports this file, so it can't be set here), so it costs nothing on normal hands. Never mentioned to players.
export const PUNCH_LUCK = 0.1;
// sets hole ARGV[2] (1-based) to prize ARGV[3], keeping its scratched mark
const REPRIZE = "local s=redis.call('HGET',KEYS[1],ARGV[1]) if not s then return 0 end local out={} local i=0 "
  + "for part in string.gmatch(s,'[^,]+') do i=i+1 if i==tonumber(ARGV[2]) then part=ARGV[3]..(string.find(part,'s') and 's' or '') end out[#out+1]=part end "
  + "redis.call('HSET',KEYS[1],ARGV[1],table.concat(out,',')) return i";
export async function luckyPunch(id, n, prize, now = Date.now(), r = Math.random) {
  if (n === bigHole(id, weekKey(now))) return prize;   // the secret $25 hole is fixed
  const [bf, rs, one, hid] = await kv(...buffReads(id), ['HGET', 'lk', id], ['HGET', 'lk:h', id]);
  const L = shownLuck(activeBuffs(bf, rs, id, now), one) + (+hid || 0);
  if (!(L > 0) || r() >= Math.min(1, L * PUNCH_LUCK)) return prize;
  const again = punchPrize(r());
  if (!(again > prize)) return prize;
  const diff = again - prize, wk = weekKey(now);
  await kv(['HINCRBYFLOAT', 'bj:bal', id, diff], ['HINCRBYFLOAT', 'hs:wk:' + wk, 'punch card', -diff], ['HINCRBYFLOAT', 'hs:all', 'punch card', -diff],
    ['EVAL', REPRIZE, 1, 'gw:pc:' + wk, id, n, again]);
  return again;
}
/** Site: you tapped a silver hole. Chips were paid when it was punched, so this only flips the look. */
export async function scratchPunch(id, n, now = Date.now()) {
  const k = Math.floor(+n);
  if (!(k >= 1 && k <= PUNCH.max)) return null;
  await kv(['EVAL', SCRATCH, 1, 'gw:pc:' + weekKey(now), id, k]);
  const [nRaw, pcRaw] = await kv(...punchReads(id, now));
  return punchView(nRaw, pcRaw, id, now);
}
/** Redis reads for the lobby's race box (this week). */
export const raceReads = (now = Date.now()) => [['HGETALL', 'gw:' + weekKey(now)], ['HGETALL', 'gw:n:' + weekKey(now)], ['HGETALL', 'gw:pk:' + weekKey(now)]];

const pairs = a => { const o = {}; for (let k = 0; k < (a || []).length; k += 2) o[a[k]] = a[k + 1]; return o; };
const r2 = x => Math.round((+x || 0) * 100) / 100;
/** [{ id, name, net, peak, hands, ok }] best first: qualified (minHands+) players by peak net, then the rest. nameOf(id) -> shown name.
 *  Peak = best running net this week; hands from before peaks were kept (Nov 28 2026) fall back to the current net. */
export function race(netRaw, nRaw, pkRaw, nameOf = () => 'Someone') {
  const net = pairs(netRaw), n = pairs(nRaw), pk = pairs(pkRaw);
  return Object.keys(n).map(id => { const now = r2(net[id]); return { id, name: nameOf(id), net: now, peak: pk[id] != null ? Math.max(r2(pk[id]), now) : now, hands: +n[id] || 0 }; })
    .map(r => ({ ...r, ok: r.hands >= GOTW.minHands }))
    .sort((a, b) => (b.ok - a.ok) || (b.peak - a.peak) || (b.hands - a.hands));
}
/** The week's winner: top qualified player whose peak was up on the game, or null. */
export const winnerOf = list => list.find(r => r.ok && r.peak > 0) || null;

/** What the lobby shows: this week's game, when it switches, the race (top 5) and your own line. */
export function featuredView(netRaw, nRaw, pkRaw, nameOf, meId, now = Date.now()) {
  const game = featuredGame(now), list = race(netRaw, nRaw, pkRaw, nameOf), mine = list.find(r => r.id === meId);
  return { game, ...GAME_INFO[game], ends: featuredEnds(now), cut: GOTW.cut, minHands: GOTW.minHands,
    race: list.slice(0, 5), me: meId ? { net: mine ? mine.net : 0, peak: mine ? mine.peak : 0, hands: mine ? mine.hands : 0, rank: mine && mine.ok ? list.filter(r => r.ok).indexOf(mine) + 1 : null } : null };
}

/** Monday (cron): names last week's Headliner once, moves VIP runs, then posts the new week's game in #casino. */
export async function awardWeek(now = Date.now(), pot = null) {
  const last = weekKey(weekStart(now) - 1), lastGame = featuredGame(weekStart(now) - 1), game = featuredGame(now), G = GAME_INFO[game];
  const [first] = await kv(['SET', 'gw:done:' + last, String(now), 'NX', 'EX', 120 * 86400]);
  if (!first) return { week: last, skipped: 'already done' };
  const [netRaw, nRaw, pkRaw, names, runs] = await kv(['HGETALL', 'gw:' + last], ['HGETALL', 'gw:n:' + last], ['HGETALL', 'gw:pk:' + last], ['HGETALL', 'bj:name'], ['SMEMBERS', 'gw:run']);
  const nm = pairs(names), list = race(netRaw, nRaw, pkRaw, id => nm[id] || 'Someone'), w = winnerOf(list);
  // VIP: weeks in a row with minHands+ featured hands (a week without them ends the run)
  const ok = list.filter(r => r.ok).map(r => r.id), broke = (runs || []).filter(id => !ok.includes(id));
  const cmds = [...ok.flatMap(id => [['EVAL', RUN, 1, 'ac:n:' + id], ['SADD', 'ac:dirty', id]]), ...broke.map(id => ['HSET', 'ac:n:' + id, 'gwrun', 0]),
    ['DEL', 'gw:run'], ...(ok.length ? [['SADD', 'gw:run', ...ok]] : [])];
  // Headliner buff (Dec 8 2026, Renato's pick): +50% on every /daily claim until next Monday's reset (see _buffs.js)
  const until = featuredEnds(now);
  if (w) cmds.push(['HINCRBY', 'ac:n:' + w.id, 'gwwin', 1], ['SADD', 'ac:dirty', w.id],
    ['SET', 'bf:head', JSON.stringify({ id: w.id, name: w.name, until, week: last, game: GAME_INFO[lastGame].short }), 'PXAT', until]);
  await kv(...cmds);
  const lines = [];
  if (w) lines.push(`🏆 **Headliner:** <@${w.id}>, peaked at **+${money(w.peak)}** on ${GAME_INFO[lastGame].short} over ${w.hands} hands. New title unlocked, plus ⭐ **Headliner** +${BUFFS.head.luck} luck on \`/daily\` all week.`);
  const embed = { color: G.color, title: `⭐ Game of the Week: ${G.name}`, url: `${SITE}/casino#${G.route}`,
    description: `${G.short} hands are twice as likely to drop the jackpot this week.\n`
      + `Best ${G.short} peak by Monday (${GOTW.minHands}+ hands) wins **Headliner** and +${BUFFS.head.luck} luck on \`/daily\` next week.`,
    fields: [...(pot != null ? [{ name: 'Jackpot now', value: money(pot), inline: true }] : []),
      { name: 'Ends', value: `<t:${Math.floor(featuredEnds(now) / 1000)}:F>`, inline: true },
      { name: 'Play', value: `\`${G.cmd}\` or the site`, inline: true }] };
  let posted;
  try { posted = await postCasino({ content: lines.join('\n') || undefined, embeds: [embed], allowed_mentions: { parse: [] } }); } catch (e) { console.error('gotw post', e); posted = 'failed: ' + e.message; }
  return { week: last, lastGame, winner: w ? { name: w.name, net: w.net, peak: w.peak, hands: w.hands } : null, game, posted };
}

/** Thursday (cron, 16:05 UTC, right after payday's reset): one #casino post with the Headliner race so far. Top 3 by peak (only peaks
 *  above $0, nobody's losses), who's close to qualifying (GOTW.near+ hands, under minHands), the jackpot. Once per week (gw:mid:<week>),
 *  refused before Thursday's payday reset, so any caller is harmless. 1 SET + 5 reads. Renato's pick Nov 28 2026. */
export async function midweekPost(now = Date.now()) {
  const wk = weekKey(now), game = featuredGame(now), G = GAME_INFO[game];
  if (paydayStart(now) < weekStart(now)) return { week: wk, skipped: 'before Thursday' };
  const [first] = await kv(['SET', 'gw:mid:' + wk, String(now), 'NX', 'EX', 30 * 86400]);
  if (!first) return { week: wk, skipped: 'already posted' };
  const [netRaw, nRaw, pkRaw, names, jpRaw] = await kv(['HGETALL', 'gw:' + wk], ['HGETALL', 'gw:n:' + wk], ['HGETALL', 'gw:pk:' + wk], ['HGETALL', 'bj:name'], ['HGET', 'jp', 'pot']);
  const nm = pairs(names), list = race(netRaw, nRaw, pkRaw, id => nm[id] || 'Someone');
  const top = list.filter(r => r.ok && r.peak > 0).slice(0, 3);
  const near = list.filter(r => !r.ok && r.hands >= GOTW.near).sort((a, b) => b.hands - a.hands).slice(0, 4);
  const pot = jpRaw == null ? null : Math.round(+jpRaw * 100) / 100;
  const lines = [];
  lines.push(top.length ? top.map((r, i) => `**${i + 1}.** ${r.name}, peak **+${money(r.peak)}** · ${r.hands} hands`).join('\n')
    : `Nobody has qualified up yet. ${GOTW.minHands} ${G.short} hands and a winning run takes the lead.`);
  if (near.length) lines.push(`Close to qualifying: ${near.map(r => `**${r.name}** (${r.hands} of ${GOTW.minHands})`).join(', ')}`);
  if (pot != null) lines.push(`Jackpot now **${money(pot)}**, and ${G.short} hands feed it double.`);
  const embed = { color: G.color, title: `⭐ Headliner race: ${G.name}, halfway`, url: `${SITE}/casino#${G.route}`, description: lines.join('\n\n'),
    fields: [{ name: 'Ends', value: `<t:${Math.floor(featuredEnds(now) / 1000)}:F>`, inline: true }, { name: 'Play', value: `\`${G.cmd}\` or the site`, inline: true }],
    footer: { text: 'Headliner = highest peak this week, 20+ hands' } };
  let posted;
  try { posted = await postCasino({ embeds: [embed], allowed_mentions: { parse: [] } }); } catch (e) { console.error('gotw midweek', e); posted = 'failed: ' + e.message; }
  return { week: wk, game, top: top.map(r => ({ name: r.name, peak: r.peak, hands: r.hands })), near: near.map(r => ({ name: r.name, hands: r.hands })), posted };
}

// Discord replies on the featured game get a "⭐ Game of the Week" footer (no jackpot talk in game replies, by request).
const BY_CMD = { blackjack: 'blackjack', freebet: 'free bet', uth: 'UTH', baccarat: 'baccarat', roulette: 'roulette', ba: 'baccarat', ro: 'roulette', threecard: 'three card', tc: 'three card', craps: 'craps', cr: 'craps' };
/** Wraps an interaction reply: adds the footer tag when the reply is a table on this week's game. Anything odd = unchanged. */
/** Punches this tap made for the person who tapped: a private (ephemeral) follow-up only they see, prize behind a spoiler
 *  (Renato, Dec 1 2026). Sent after the reply itself, so it retries a few times while Discord registers that reply. */
export async function punchNote(i, punches = []) {
  const uid = (i.member && i.member.user && i.member.user.id) || (i.user && i.user.id);
  const mine = punches.filter(p => p.id === uid);
  if (!mine.length || !i.token || !i.application_id) return;
  const content = mine.map(p => `🎟️ **Punch ${p.n} of ${PUNCH.max}!** Today's Game of the Week punch. Prize: ||+${money(p.prize)}|| (already in your chips)${p.n < PUNCH.max ? '. Next punch after the daily reset.' : ''}`).join('\n');
  const url = `https://discord.com/api/v10/webhooks/${i.application_id}/${i.token}`;
  for (let k = 0; k < 4; k++) {
    await new Promise(ok => setTimeout(ok, k ? 1500 * k : 1200));
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content, flags: 64, allowed_mentions: { parse: [] } }) }).catch(() => null);
    if (r && r.ok) return;
  }
}
export async function featuredTag(res, i) {
  try {
    if (!res || !(res.headers.get('content-type') || '').includes('application/json')) return res;
    const j = JSON.parse(await res.clone().text()), d = j && j.data, e = d && d.embeds && d.embeds[0];
    if (!e || (d.flags & 64) || ![4, 7].includes(j.type)) return res;
    const key = i.type === 2 ? i.data.name : String(i.data.custom_id || '').split(':')[0];
    let game = BY_CMD[key];
    if (key === 'bj') { const t = `${e.title || ''} ${(e.footer && e.footer.text) || ''}`; game = /Madness|Double as often/.test(t) ? 'madness' : /Free Bet|Free doubles/.test(t) ? 'free bet' : 'blackjack'; }
    if (!game || game !== featuredGame()) return res;
    const was = (e.footer && e.footer.text) || '';
    if (was.startsWith('⭐')) return res;
    e.footer = { ...(e.footer || {}), text: ('⭐ Game of the Week' + (was ? ' · ' + was : '')).slice(0, 2000) };
    return new Response(JSON.stringify(j), { status: res.status, headers: { 'Content-Type': 'application/json' } });
  } catch (err) { return res; }
}
