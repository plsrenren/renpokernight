// Casino jackpot (Nov 2026): one "mystery drop" pot shared by the house games (blackjack, free bet, UTH, baccarat, roulette).
// - Every hand (spin) the house wins puts JP.cut of what it won into the pot. A hand the house loses takes nothing out.
// - After each win the server picks a secret drop point at random between JP.seed and JP.cap, leaning toward the cap ("gentle
//   lean", Dec 2 2026, Renato's pick: half the time every amount is equally likely, half the time higher amounts are more
//   likely, so a hit before $600 is ~1 in 28 instead of 1 in 15; average drop ~$1,375). See dropRandom. The losing hand that pushes the
//   pot past it wins the whole pot (it needs a bet of JP.minBet or more), then the pot restarts at JP.seed with a new secret point.
//   So it always pays by JP.cap. The drop point never leaves Redis.
// - The seed is new chips; the slices come out of the house's winnings. Both show on /house as their own lines
//   ('jackpot' = slices, 'jackpot seed' = seeds), next to rakeback. A jackpot win isn't a house-game result, so it doesn't
//   touch rakeback (rb:wk / rb:vol) or the accolade counts. Each win is also booked as 'jackpot paid' (Dec 2 2026, Renato's pick):
//   the players vs the house score (_team.js) counts the jackpot only when someone wins it, not slices/seeds on the way in.
//   The winner's week total also goes in jpw:<week> (id -> won, named from KEYS[4]) for their own You bar on the lobby card.
// - A win also writes bf:jp (Dec 3 2026, Renato's pick): everyone else gets "<winner>'s round" on /daily (+25%, see _buffs.js)
//   until the daily reset after next (roundEnds); a new win replaces it. Written like jpw:, as a key the script names itself.
// Redis: jp (hash: pot, drop, since, wins, last*), bf:jp, jp:news (wins waiting to be announced in #casino, see announceJackpots).
// Game of the Week (_featured.js): the featured game's losing hands put in 4% instead of 2%.
// Run inside every house hand's own pipeline: houseCmds() in _blackjack.js appends jackpotCmds().
import { randomInt } from 'node:crypto';
import { kv, money, FEED_KEEP, weekKey, lastReset, feedCmds } from './_blackjack.js';
import { BUFFS } from './_buffs.js';
import { postCasino } from './_rewards.js';
import { featuredGame, GOTW, GAME_INFO } from './_featured.js';

// Nerfs (Dec 24 2026, Renato, house was paying out more than it won): slices count only the first JP.sliceMax of a losing hand, drop point
// from JP.dropMin (the pot still restarts at JP.seed), early bird OFF (amt 0), fresh round fills 1x (its luck stays), GOTW 3% (_featured.js).
export const JP = { cut: 0.02, seed: 500, cap: 2000, minBet: 5, sliceMax: 100, dropMin: 750,
  early: { amt: 0, max: 1000 },            // early bird OFF since Dec 24 2026 (was $100 before the pot reaches $1,000; see the top of JACKPOT)
  fresh: { fill: 1, capCut: 0.04, every: 10, max: 3 },  // fresh round: no extra fill since Dec 24 2026 (was 2x), +1 luck per 10 hands, up to +3
  repeat: { days: 14, skip: [0.5, 0.75] } };            // winner's cooldown (Jan 1 2027, Renato): see "Second chance roll" below

// Second chance roll (Jan 1 2027, Renato's pick, to make repeat winners rarer but still possible): when a player who already won the
// main drop in the last JP.repeat.days days crosses the drop point, a roll skips them JP.repeat.skip[0] (50%) of the time, or
// JP.repeat.skip[1] (75%) after 2+ recent wins. A skip moves the secret point higher (somewhere between the pot and the cap, same
// lean as a new point) and the pot keeps growing for the next losing hand. At the cap it always drops, for anyone.
// Recent wins live in the jp hash itself as 'rw:<id>' = "ms,ms,ms" (last 3), so the lobby's HGETALL jp already carries them and the
// check costs one HGET only on the rare hand that crosses the point; 'skips' counts skips. 'rwv' = seeded once from the feed + last hit.
const SITE = 'https://www.thepoker.study';

// Fresh pot hooks (Dec 14 2026, Renato's "ship all", mockup https://claude.ai/artifact/UouresEWD1wny4Xzg7voLh): the drop point leans late,
// so a just-reset pot used to sit near $500 with nothing to play for.
// - Early bird (JP.early): a second secret point is picked with the main one, between the seed and min(JP.early.max, the drop point), so it
//   always comes first. The losing $5+ hand that crosses it gets JP.early.amt NEW chips on top; the pot isn't touched. Once per pot. Booked as
//   'jackpot paid' (it counts for the players like a jackpot win) + 'jackpot early bird' (so /house books can tell). jp fields: eb = the point
//   (-2 = none this pot, 0 = taken), ebId/ebName/ebWin/ebAt/ebPot/ebGame = who took it.
// - Fresh round (JP.fresh): from a hit until the daily reset after next (= "<winner>'s round", roundEnds) losing hands put JP.fresh.fill x
//   the usual slice in (jp field fr = when the round ends), and every JP.fresh.every $5+ house hands a player plays during it = +1 shown
//   luck (lk), up to JP.fresh.max. Hands are counted in hash jp:fr (cleared at each hit) by feedCmds, only while this instance knows a
//   round is on (jpFresh in _blackjack.js, learned from this script's answers), so it costs nothing outside the round.
// The script answers: the amount won (main drop), 'e<amt>' (early bird only), '-<fr>' (no win, fresh round on until fr ms) or '0'.
// It reads all four fields in ONE HMGET, so it is a command cheaper than before (it used to HGET pot and HGET drop).
// KEYS: jp, bj:bal, cas:feed, hs:wk:<week>, hs:all, jp:news, ac:n:<id>, ac:dirty (jackpot wins count toward the Mystery Machine / Struck Twice titles)
// ARGV: 1 id, 2 slice, 3 qualifies (1/0), 4 seed, 5 cap, 6 random 0-1 (next drop point), 7 name, 8 game, 9 src, 10 now ms, 11 feed keep, 12 featured game (1/0, Comped title), 13 round buff ends (ms),
//       14 random 0-1 (next early bird point), 15 early bird prize (0 = off), 16 early bird max, 17 fresh round fill x, 18 fresh round slice cap (4% of the loss), 19 lowest drop point,
//       20 random 0-1 (second chance roll), 21 cooldown window ms, 22 skip chance after 1 recent win, 23 after 2+
const JACKPOT = `
local seed, cap, now = tonumber(ARGV[4]), tonumber(ARGV[5]), tonumber(ARGV[10])
local ebMax = tonumber(ARGV[16])
if tonumber(ARGV[15]) <= 0 then ebMax = 0 end
local dmin = math.max(seed, tonumber(ARGV[19] or ARGV[4]))
local nextDrop = dmin + tonumber(ARGV[6]) * (cap - dmin)
local function books(f, n) redis.call('HINCRBYFLOAT', KEYS[4], f, -n) redis.call('HINCRBYFLOAT', KEYS[5], f, -n) end
local function ebPoint(from, drop) local hi = math.min(ebMax, drop) if hi <= from then return -2 end return from + tonumber(ARGV[14]) * (hi - from) end
local jw = 'jpw:' .. string.sub(KEYS[4], 7)
local h = redis.call('HMGET', KEYS[1], 'pot', 'drop', 'eb', 'fr')
local pot = tonumber(h[1] or '-1')
if pot < 0 then pot = seed redis.call('HSET', KEYS[1], 'pot', seed, 'drop', nextDrop, 'since', ARGV[10], 'eb', ebPoint(seed, nextDrop)) books('jackpot seed', seed) return '0' end
local drop = tonumber(h[2] or '0')
local fr = tonumber(h[4] or '0')
local eb
if h[3] then eb = tonumber(h[3]) else eb = ebPoint(math.max(pot, seed), drop) redis.call('HSET', KEYS[1], 'eb', eb) end
local add = tonumber(ARGV[2])
if now < fr then add = math.min(add * tonumber(ARGV[17]), tonumber(ARGV[18])) end
if add > 0 then pot = tonumber(redis.call('HINCRBYFLOAT', KEYS[1], 'pot', add)) books('jackpot', add) end
local out = '0'
if now < fr then out = '-' .. h[4] end
if ARGV[3] ~= '1' then return out end
if eb > 0 and pot >= eb and tonumber(ARGV[15]) > 0 then
  local amt = tonumber(ARGV[15])
  redis.call('HINCRBYFLOAT', KEYS[2], ARGV[1], amt)
  redis.call('HSET', KEYS[1], 'eb', 0, 'ebId', ARGV[1], 'ebName', ARGV[7], 'ebWin', amt, 'ebAt', ARGV[10], 'ebPot', math.floor(pot * 100 + 0.5) / 100, 'ebGame', ARGV[8])
  books('jackpot paid', amt) books('jackpot early bird', amt)
  redis.call('HINCRBYFLOAT', jw, ARGV[1], amt) redis.call('EXPIRE', jw, 10368000)
  local e = cjson.encode({ id = ARGV[1], name = ARGV[7], game = 'jackpot', why = 'early bird · ' .. ARGV[8], net = amt, src = ARGV[9], at = now, eb = 1, pot = math.floor(pot * 100 + 0.5) / 100 })
  redis.call('LPUSH', KEYS[3], e) redis.call('LTRIM', KEYS[3], 0, tonumber(ARGV[11]) - 1)
  redis.call('LPUSH', KEYS[6], e) redis.call('LTRIM', KEYS[6], 0, 19)
  out = 'e' .. amt
end
if pot < drop then return out end
local rwin = tonumber(ARGV[21] or '0')
local function recent(str) local t = {} for x in string.gmatch(str or '', '[^,]+') do local v = tonumber(x) if v and now - v < rwin then t[#t + 1] = v end end return t end
if rwin > 0 then
  if redis.call('HSETNX', KEYS[1], 'rwv', 1) == 1 then
    local got, seen = {}, {}
    local function note(id, at) at = tonumber(at) if id and at and now - at < rwin and not seen[id .. ':' .. at] then seen[id .. ':' .. at] = 1 got[id] = (got[id] and (got[id] .. ',') or '') .. at end end
    for _, r in ipairs(redis.call('LRANGE', KEYS[3], 0, -1)) do local ok, e = pcall(cjson.decode, r) if ok and type(e) == 'table' and e.game == 'jackpot' and not e.eb then note(tostring(e.id), e.at) end end
    local l = redis.call('HMGET', KEYS[1], 'lastId', 'lastAt') note(l[1], l[2])
    for id, v in pairs(got) do redis.call('HSET', KEYS[1], 'rw:' .. id, v) end
  end
  local rw = recent(redis.call('HGET', KEYS[1], 'rw:' .. ARGV[1]))
  if #rw > 0 and pot < cap then
    local p = tonumber(ARGV[22]) if #rw > 1 then p = tonumber(ARGV[23]) end
    if tonumber(ARGV[20]) < p then
      redis.call('HSET', KEYS[1], 'drop', pot + tonumber(ARGV[6]) * (cap - pot)) redis.call('HINCRBY', KEYS[1], 'skips', 1)
      return out
    end
  end
end
local win = math.floor(pot * 100 + 0.5) / 100
redis.call('HINCRBYFLOAT', KEYS[2], ARGV[1], win)
redis.call('HSET', KEYS[1], 'pot', seed, 'drop', nextDrop, 'since', ARGV[10], 'lastId', ARGV[1], 'lastName', ARGV[7], 'lastWin', win, 'lastAt', ARGV[10], 'lastGame', ARGV[8],
  'eb', ebPoint(seed, nextDrop), 'fr', ARGV[13])
redis.call('DEL', 'jp:fr')
redis.call('HINCRBY', KEYS[1], 'wins', 1)
if rwin > 0 then
  local rw = recent(redis.call('HGET', KEYS[1], 'rw:' .. ARGV[1])) rw[#rw + 1] = now
  while #rw > 3 do table.remove(rw, 1) end
  redis.call('HSET', KEYS[1], 'rw:' .. ARGV[1], table.concat(rw, ','))
end
redis.call('HINCRBY', KEYS[7], 'jackpots', 1) redis.call('SADD', KEYS[8], ARGV[1])
if ARGV[12] == '1' then redis.call('HINCRBY', KEYS[7], 'gwjack', 1) end
books('jackpot seed', seed) books('jackpot paid', win)
redis.call('HINCRBYFLOAT', jw, ARGV[1], win) redis.call('EXPIRE', jw, 10368000)
redis.call('SET', 'bf:jp', cjson.encode({ id = ARGV[1], name = ARGV[7], ['until'] = ARGV[13], at = ARGV[10] }), 'PXAT', ARGV[13])
local e = cjson.encode({ id = ARGV[1], name = ARGV[7], game = 'jackpot', why = 'mystery drop · ' .. ARGV[8], net = win, src = ARGV[9], at = now })
redis.call('LPUSH', KEYS[3], e) redis.call('LTRIM', KEYS[3], 0, tonumber(ARGV[11]) - 1)
redis.call('LPUSH', KEYS[6], e) redis.call('LTRIM', KEYS[6], 0, 19)
return tostring(win)`;

/** 0-1 position of the next drop point between seed and cap. Gentle lean: a coin flip picks an even draw (u) or a late-leaning
 *  one (sqrt u, chance of landing below t is t^2), so the chance of dropping by t is (t + t^2) / 2. */
export function dropRandom() {
  const u = randomInt(1e6) / 1e6;
  return randomInt(2) ? u : Math.sqrt(u);
}

/** When "<winner>'s round" (the /daily buff a jackpot gives everyone else) runs out: the daily reset after next. */
export const roundEnds = (now = Date.now()) => lastReset(now) + 2 * 864e5;

/** The pot command for one finished house hand (net = the player's result, wager = what they bet). [] if the house didn't win it. */
export function jackpotCmds(me, game, net, wager) {
  if (!me || !me.id || !(net < 0)) return [];
  // Game of the Week hands put in GOTW.cut (3%) instead of JP.cut (see _featured.js); only the first JP.sliceMax of the loss counts
  const feat = game === featuredGame(), base = Math.min(-net, JP.sliceMax), slice = Math.round(base * (feat ? GOTW.cut : JP.cut) * 100) / 100, wk = weekKey();
  return [['EVAL', JACKPOT, 8, 'jp', 'bj:bal', 'cas:feed', 'hs:wk:' + wk, 'hs:all', 'jp:news', 'ac:n:' + me.id, 'ac:dirty',
    me.id, slice, (+wager || 0) >= JP.minBet ? 1 : 0, JP.seed, JP.cap, dropRandom(), me.name || 'Someone', game, me.src || 'discord', Date.now(), FEED_KEEP, feat ? 1 : 0, roundEnds(),
    randomInt(1e6) / 1e6, JP.early.amt, JP.early.max, JP.fresh.fill, Math.round(base * JP.fresh.capCut * 100) / 100, JP.dropMin,
    randomInt(1e6) / 1e6, JP.repeat.days * 864e5, JP.repeat.skip[0], JP.repeat.skip[1]]];
}

const pairs = a => { const o = {}; for (let k = 0; k < (a || []).length; k += 2) o[a[k]] = a[k + 1]; return o; };
/** Your winner's cooldown from the raw jp hash: null, or { n recent wins, skip chance now, until = when that chance next drops }. */
export function coolOf(h, id, now = Date.now()) {
  const win = JP.repeat.days * 864e5, ts = String((id && h['rw:' + id]) || '').split(',').map(Number).filter(t => t && now - t < win).sort((a, b) => a - b);
  if (!ts.length) return null;
  return { n: ts.length, skip: JP.repeat.skip[ts.length > 1 ? 1 : 0], until: ts[ts.length > 1 ? ts.length - 2 : 0] + win };
}
/** What anyone may see: pot, cap, last win. Never the drop point. meId adds your own cooldown (cool), never anyone else's. */
export function jackpotView(raw, meId) {
  const h = pairs(raw);
  const fg = featuredGame();
  return { pot: h.pot === undefined ? JP.seed : Math.round(+h.pot * 100) / 100, seed: JP.seed, cap: JP.cap, wins: +h.wins || 0, cut: JP.cut,
    featured: { game: fg, short: GAME_INFO[fg].short, cut: GOTW.cut },
    last: h.lastId ? { id: h.lastId, name: h.lastName, win: +h.lastWin, at: +h.lastAt, game: h.lastGame } : null,
    // early bird: up = still to drop this pot (the point itself never leaves Redis); taken = who got this pot's one
    early: { amt: JP.early.amt, max: JP.early.max, up: JP.early.amt > 0 && +h.eb > 0,
      taken: h.eb === '0' && h.ebId && +h.ebAt >= (+h.since || 0) ? { id: h.ebId, name: h.ebName, win: +h.ebWin, at: +h.ebAt, pot: +h.ebPot, game: h.ebGame } : null },
    fresh: { until: +h.fr > Date.now() ? +h.fr : 0, fill: JP.fresh.fill, every: JP.fresh.every, max: JP.fresh.max },
    repeat: { days: JP.repeat.days, skip: JP.repeat.skip }, ...(meId ? { cool: coolOf(h, meId) } : {}) };
}
export async function readJackpot() { const [raw] = await kv(['HGETALL', 'jp']); return jackpotView(raw); }

const usd = n => '$' + (Math.round(n * 100) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const pctOf = x => Math.round(x * 100) + '%';
const ago = ms => { const m = Math.round((Date.now() - ms) / 60e3); return m < 60 ? `${Math.max(1, m)} min ago` : m < 1440 * 2 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`; };
/** /jackpot */
export function jackpotEmbed(v) {
  return { color: 0xf1c75b, title: `🎰 Casino jackpot: ${usd(v.pot)}`, url: `${SITE}/casino`,
    description: `Drops on a losing hand (${money(JP.minBet)}+ bet) before **${usd(v.cap)}**.\n`
      + `Grows ${Math.round(JP.cut * 100)}% of every losing hand (first ${money(JP.sliceMax)}), **${Math.round(GOTW.cut * 100)}% on ${GAME_INFO[featuredGame()].short}** this week.\n`
      + `Won it in the last ${JP.repeat.days} days? ${pctOf(JP.repeat.skip[0])} chance it skips you (${pctOf(JP.repeat.skip[1])} after 2 wins) and keeps growing. At ${usd(v.cap)} it drops for anyone.`,
    fields: [
      ...(v.early.up ? [{ name: '🐣 Early bird', value: `Extra **${money(v.early.amt)}** drops before **${money(v.early.max)}**.` }]
        : v.early.taken ? [{ name: '🐣 Early bird', value: `Taken by <@${v.early.taken.id}> · ${ago(v.early.taken.at)}` }] : []),
      ...(v.fresh.until ? [{ name: '🍻 Fresh pot', value: `${v.fresh.fill > 1 ? `**${v.fresh.fill}x** fill until <t:${Math.floor(v.fresh.until / 1000)}:t>. ` : `Until <t:${Math.floor(v.fresh.until / 1000)}:t>: `}+1 luck per ${v.fresh.every} hands (max +${v.fresh.max}).` }] : []),
      ...(v.last ? [{ name: 'Last hit', value: `<@${v.last.id}> won **${usd(v.last.win)}** · ${ago(v.last.at)}` }] : []),
    ] };
}

const winEmbed = w => ({ color: 0xf1c75b, title: `💥 JACKPOT! ${w.name} wins ${usd(w.net)}`, url: `${SITE}/casino`,
  description: `<@${w.id}> lost a ${String(w.why).replace('mystery drop · ', '')} hand and hit the mystery drop. **${usd(w.net)}** is already in their balance.`,
  thumbnail: { url: `${SITE}/api/avatar?id=${w.id}` },
  fields: [{ name: `🍻 ${w.name}'s round`, value: `Everyone else gets **+${BUFFS.jp.luck} luck** on /daily until tomorrow's reset.\n`
      + `Fresh pot: ${JP.fresh.fill > 1 ? `**${JP.fresh.fill}x** fill, ` : ''}+1 luck per ${JP.fresh.every} hands (max +${JP.fresh.max}).` },
    ...(JP.early.amt > 0 ? [{ name: '🐣 Early bird', value: `Extra **${money(JP.early.amt)}** drops before **${money(JP.early.max)}**.` }] : [])],
  footer: { text: `Next pot starts at ${money(JP.seed)} · must drop by ${money(JP.cap)} · winners get a ${JP.repeat.days}-day cooldown · /jackpot` } });
const ebEmbed = w => ({ color: 0x6fd6e8, title: `🐣 Early bird! ${w.name} grabs ${usd(w.net)}`, url: `${SITE}/casino`,
  description: `${String(w.why).replace('early bird · ', '')} hand, pot at ${usd(+w.pot || 0)}. The big drop is still out there.`,
  footer: { text: `Must drop by ${money(JP.cap)} · /jackpot` } });

/** Posts any new jackpot wins in #casino.
 *  Called after every bot/site answer (waitUntil) and after a roulette spin. */
export async function afterJackpot() {
  const [news] = await kv(['EVAL', "local a=redis.call('LRANGE',KEYS[1],0,-1) if #a>0 then redis.call('DEL',KEYS[1]) end return a", 1, 'jp:news']);
  const wins = (news || []).map(x => { try { return JSON.parse(x); } catch (e) { return null; } }).filter(Boolean).reverse();
  for (const w of wins) {
    try { await postCasino({ content: `<@${w.id}>`, embeds: [w.eb ? ebEmbed(w) : winEmbed(w)], allowed_mentions: { users: [w.id] },
      ...(w.eb ? {} : { components: [tipRow(`Tip all ${money(TIP_ALL.amt)}`, `jt:a:${w.id}:${w.at}`)] }) }); } catch (e) { console.error('jackpot post', e); }
  }
  return wins.length;
}

// ---------- Tip all (Dec 24 2026, Renato's ask) ----------
// The jackpot win post carries a "Tip all $50" button. Only the winner can press it: it sends TIP_ALL.amt of the winner's own chips
// to every other player who bet at the casino this week (rb:vol:<week>), once per win (jt:done:<win ms>). First press = a private
// "are you sure" with the head count + total; the confirm moves the chips in one Lua step, greys out the button on the post and
// posts one no-ping #casino line. Counts like /tip for Big Tipper (ac:n tips) and Make It Rain ($500+ in one go); no feed line per player.
export const TIP_ALL = { amt: 50, keepDays: 30 };
const TIPALL = "local amt=tonumber(ARGV[2]) local n=#ARGV-2 local b=tonumber(redis.call('HGET',KEYS[1],ARGV[1]) or '0') if b<amt*n then return {'-1',tostring(b)} end "
  + "local a=redis.call('HINCRBYFLOAT',KEYS[1],ARGV[1],-amt*n) for k=3,#ARGV do redis.call('HINCRBYFLOAT',KEYS[1],ARGV[k],amt) end return {a,tostring(n)}";
const tipRow = (label, id, style = 3, disabled = false) => ({ type: 1, components: [{ type: 2, style, label, custom_id: id, disabled, emoji: { name: '💸' } }] });
const priv = (content, components = [], type = 4) => ({ type, data: { content, flags: 64, components, allowed_mentions: { parse: [] } } });

/** Everyone with a bet this week except `id`: [{ id, name }] (names from bj:name). */
async function weekPlayers(id) {
  const [vol] = await kv(['HGETALL', 'rb:vol:' + weekKey()]);
  const ids = []; for (let k = 0; k < (vol || []).length; k += 2) if (+vol[k + 1] > 0 && vol[k] !== String(id)) ids.push(vol[k]);
  if (!ids.length) return [];
  const [names] = await kv(['HMGET', 'bj:name', ...ids]);
  return ids.map((x, k) => ({ id: x, name: (names || [])[k] || 'someone' }));
}

/** Greys out the Tip all button on the win post (bot token, so it works long after the post). */
async function markPost(ch, msg, label) {
  if (!ch || !msg || !process.env.DISCORD_BOT_TOKEN) return;
  await fetch(`https://discord.com/api/v10/channels/${ch}/messages/${msg}`, { method: 'PATCH',
    headers: { Authorization: `Bot ${process.env.DISCORD_BOT_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ components: [tipRow(label, 'jt:x', 2, true)] }) }).catch(e => console.error('tip all edit', e));
}

/** Buttons jt:a:<winner>:<win ms> (on the post) and jt:go:<winner>:<win ms>:<post id> (the private confirm). me = whoIs(). Returns the interaction answer. */
export async function tipAllButton(me, i) {
  const [, act, winner, at, msg] = String(i.data.custom_id).split(':');
  if (act === 'x') return priv('Already tipped.');
  if (!me || me.id !== winner) return priv(`Only <@${winner}> can tip from this jackpot.`);
  const doneKey = 'jt:done:' + at;
  const [[done], list] = await Promise.all([kv(['GET', doneKey]), weekPlayers(me.id)]);
  if (done) return priv(`You already tipped from this jackpot (${done}).`);
  if (!list.length) return priv('Nobody else has played at the casino this week yet.');
  const total = TIP_ALL.amt * list.length;
  if (act === 'a') return priv(`Send **${money(TIP_ALL.amt)}** to each of the **${list.length}** players who played this week? That's **${money(total)}** of your chips.`,
    [tipRow(`Tip ${list.length} players ${money(total)}`, `jt:go:${winner}:${at}:${i.message && i.message.id || ''}`)]);
  if (act !== 'go') return priv('Unknown button.');
  const [got] = await kv(['SET', doneKey, 'sending', 'NX', 'EX', TIP_ALL.keepDays * 86400]);
  if (!got) return priv('You already tipped from this jackpot.', [], 7);
  const [r] = await kv(['EVAL', TIPALL, 1, 'bj:bal', me.id, TIP_ALL.amt, ...list.map(p => p.id)]);
  if (String(r[0]) === '-1') { await kv(['DEL', doneKey]); return priv(`That's **${money(total)}** and you have ${money(+r[1])}.`, [], 7); }
  const n = +r[1], sent = TIP_ALL.amt * n, bal = +r[0];
  await kv(['SET', doneKey, `${money(sent)} to ${n} players`, 'KEEPTTL'], ...feedCmds(me, 'tip to everyone', -sent),
    ...(sent >= 500 ? [['HINCRBY', 'ac:n:' + me.id, 'tipbig', 1]] : []), // Make It Rain = TIP_BIG in _shop.js
    ...list.map(p => ['HINCRBYFLOAT', 'ac:n:' + p.id, 'tips', TIP_ALL.amt])).catch(e => console.error('tip all books', e));
  await Promise.all([markPost(i.channel_id, msg, `Tipped ${n} players ${money(sent)}`),
    postCasino({ content: `💸 **${me.name}** tipped **${money(TIP_ALL.amt)}** to everyone who played this week: ${list.map(p => `<@${p.id}>`).join(' ')}`, allowed_mentions: { parse: [] } })
      .catch(e => console.error('tip all post', e))]);
  return priv(`Done. **${money(TIP_ALL.amt)}** each to **${n}** players (${money(sent)}). Balance ${money(bal)}.`, [], 7);
}
