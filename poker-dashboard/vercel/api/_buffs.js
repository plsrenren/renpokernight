// Buffs (Nov 26 2026, Renato's picks): coming to the home poker game makes your /daily pay more for a while.
//   RSVP          +3 luck  reacted to the latest /game invite; lasts until game night ends, and turns into Showed Up once you played
//   Showed Up     +3 luck  played the last poker night you were at, for 14 days
//   Regular       +1 luck  played the last 3 game nights in a row (on top of Showed Up), for 21 days
//   Comeback Kid  +5 luck  played after missing 3+ game nights in a row, for 3 days (Nov 27 2026: a welcome-back burst, was 7)
//   Plus One      +4 luck  brought a first-timer (their note says "brought by <you>"), for 28 days (the prize buff)
//   Full House    +2 luck  played a night with FULL (8)+ players at the table, for 14 days (Nov 27 2026)
//   Team Spirit   +3 luck  bet $50+ at the house games in a week the players beat the house, until the next Monday settle (Nov 27 2026, see _team.js)
//   <Name>'s round +3 luck someone hit the casino jackpot: everyone else gets it until the daily reset after next (so today's claim if not
//                       taken yet + tomorrow's), shown as "<winner>'s round" (Dec 3 2026, Renato's pick "flat splash"; a new drop replaces it, never stacks)
//   Headliner     +4 luck  won last week's Game of the Week Headliner race: every claim for the next casino week, until the next Monday
//                       16:00 UTC (7 claims), shown as "⭐ Headliner" (Dec 8 2026, Renato's pick; written by awardWeek in _featured.js)
// Dec 9 2026 (Renato): buffs give LUCK points instead of a % (see _luck.js): each running buff adds BUFFS[k].luck to the luck the
// next pay envelope rolls with. They add up, no cap. (Before: +% multiplied the claim; the comments above still name the old %.)
// "N days" = until the daily reset (16:00 UTC) N+1 days after the night's date, so a night gives N boosted claims after it.
// Stored in Redis so a claim never waits on Google:
//   bf       hash   Discord ID -> JSON { show, reg, back, plus: night date 'YYYY-MM-DD', friend: name } (rewritten by roles.js after every save)
//   bf:rsvp  string JSON { ids: [...], end: ms, at: ms } of the newest invite (written by refreshInvite when the reactions change; expires with it)
//   bf:team  string JSON { ids: [...], until: ms, net } of last week's winning team (written by teamWeek on Monday when the players won; expires at until)
//   bf:jp    string JSON { id, name, until, at } of the latest jackpot winner (written by the jackpot Lua in _jackpot.js on a win; expires at until)
//   bf:head  string JSON { id, name, until, week, game } of last week's Headliner (written by awardWeek on Monday; expires at until)
//   bf:bvr   string JSON { ids, team 'B'|'R', mvp, mvpName, until, week } of last week's Blue vs Red winners (written by settleWeek in _bluered.js)
//   bf:ev:<id> string JSON { until, wk, name } once that player has EV_LUCK.hands $5+ hands in the week's event (written by eventLuck in _events.js
//            from the sweep, or at the claim; expires at the Monday reset). Event player +1 luck (Dec 28 2026, Renato: "add event luck").
// Only players with a Discord ID on the Members tab get the poker ones (same as the name-based chip rewards). Pure functions only.

export const BUFFS = {
  rsvp: { name: 'RSVP', icon: '✉', luck: 3 },
  // Nov 27 2026 (Renato): lower % for longer, since game nights are ~20 days apart; same total value as before, but it carries to the next game
  show: { name: 'Showed Up', icon: '★', luck: 3, days: 14 },   // was +50% for 7 days
  reg: { name: 'Regular', icon: '♠', luck: 1, days: 21 },       // was +25% for 7 days
  back: { name: 'Comeback Kid', icon: '↺', luck: 5, days: 3 }, // a short welcome-back burst
  plus: { name: 'Plus One', icon: '+1', luck: 4, days: 28 },    // was +100% for 14 days
  full: { name: 'Full House', icon: '♣', luck: 2, days: 14 },  // was +25% for 7 days
  team: { name: 'Team Spirit', icon: '♦', luck: 3 },           // until the next Monday settle (bf:team)
  jp: { name: 'Jackpot Round', icon: '🍻', luck: 3 },           // shown as "<winner>'s round"; everyone but the winner (bf:jp)
  head: { name: 'Headliner', icon: '⭐', luck: 4 },              // last week's Game of the Week winner, for the whole next week (bf:head)
  bvr: { name: 'Team won', icon: '🏆', luck: 2 },               // Blue vs Red (_bluered.js): last week's winning team, shown as "Team Blue won" (bf:bvr)
  mvp: { name: 'Team MVP', icon: '🏅', luck: 3 },               // the best mover on that team, on top (Renato, Dec 15 2026: +3 luck on MVP)
  ev: { name: 'Event player', icon: '🎟', luck: 1 },             // 10+ $5+ hands in this week's event (_events.js eventLuck), until the Monday reset (bf:ev:<id>)
  fund: { name: 'House Fund', icon: '🏦', luck: -1 },          // unused since Dec 17 2026: House Fund luck is hidden and rolled at the claim (_luck.js fundLuckRoll)
};
export const FULL = 8;   // players at one night for Full House
export const AURA = 4;   // buffs running at once on a claim for the Aura Farmer title (Nov 27 2026)
const ORDER = ['head', 'mvp', 'bvr', 'ev', 'rsvp', 'show', 'reg', 'back', 'plus', 'full', 'team', 'jp', 'fund'];
const DAY = 864e5;
/** When a buff from the night dated `key` ('YYYY-MM-DD') runs out: the daily reset days+1 after it (7 days unless the buff says otherwise). */
export const buffEnd = (key, k) => { const [y, m, d] = String(key).split('-').map(Number); return Date.UTC(y, m - 1, d + ((BUFFS[k] && BUFFS[k].days) || 7) + 1, 16); };
const nice = key => { const [y, m, d] = String(key).split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }); };

/** Everyone's poker buffs from the sheet rows (nightRows in _rewards.js): { discordId: { show, reg, back, plus, friend } }.
 *  Only buffs still running at `now` are kept. */
export function buffsFrom(rows, ids = {}, now = Date.now()) {
  const dates = [...new Set(rows.map(r => r.key))].sort();
  const played = {}; rows.forEach(r => (played[r.player] ||= new Set()).add(r.key));
  const live = (key, k) => key && buffEnd(key, k) > now, out = {};
  const put = (name, k, v, extra) => { const id = ids[name]; if (!id || !live(v, k)) return; const b = out[id] ||= {}; if (!b[k] || b[k] < v) { b[k] = v; Object.assign(b, extra); } };
  for (const [p, set] of Object.entries(played)) {
    const mine = [...set].sort(), last = mine[mine.length - 1], at = dates.indexOf(last);
    put(p, 'show', last);
    // Regular: the last 3 game nights up to (and including) their latest one, all played
    if (at >= 2 && dates.slice(at - 2, at + 1).every(d => set.has(d))) put(p, 'reg', last);
    // Comeback Kid: they'd played before, then 3+ game nights went by without them
    const prev = mine[mine.length - 2];
    if (prev && at - dates.indexOf(prev) - 1 >= 3) put(p, 'back', last);
  }
  // Full House: played a night (one date, any game type) with FULL+ different players
  const seen = {}; rows.forEach(r => (seen[r.key] ||= new Set()).add(r.player.toLowerCase()));
  rows.forEach(r => { const n = seen[r.key].size; if (n >= FULL) put(r.player, 'full', r.key, { fullN: n }); });
  // Plus One: a first-timer whose note says "brought by <name>" (same rule as the bring-a-friend chips)
  const byName = {}; rows.forEach(r => { byName[r.player.toLowerCase()] = r.player; });
  const first = {}; rows.forEach(r => { const k = r.player.toLowerCase(); if (!first[k] || r.key < first[k]) first[k] = r.key; });
  rows.forEach(r => {
    const host = byName[(r.broughtBy || '').toLowerCase()];
    if (r.broughtBy && host && host !== r.player && first[r.player.toLowerCase()] === r.key) put(host, 'plus', r.key, { friend: r.player });
  });
  return out;
}
/** Redis commands that replace the stored poker buffs with `all` (from buffsFrom). */
export const saveBuffCmds = all => [['DEL', 'bf'], ...(Object.keys(all).length ? [['HSET', 'bf', ...Object.entries(all).flatMap(([id, b]) => [id, JSON.stringify(b)])]] : [])];
/** The two reads a claim or a page needs for one player (put them in the same pipeline as everything else). */
export const buffReads = id => [['HGET', 'bf', id || '-'], ['MGET', 'bf:rsvp', 'bf:team', 'bf:jp', 'bf:head', 'bf:bvr', 'bf:hf', 'bf:ev:' + (id || '-')]];   // 2nd answer = [rsvp, team, jackpot, headliner, blue vs red, house fund, event player]

/** Buffs running for one player at time `at`, from the two reads above: [{ k, name, icon, luck, until, why }], plus .luck = the total. */
export function activeBuffs(raw, rsvpRaw, id, at = Date.now()) {
  let b = {}, rs = null, tm = null, jp = null, hd = null, bv = null, hf = null, ev = null;
  const [rsRaw, tmRaw, jpRaw, hdRaw, bvRaw, hfRaw, evRaw] = Array.isArray(rsvpRaw) ? rsvpRaw : [rsvpRaw, null, null, null, null, null, null];
  try { b = raw ? JSON.parse(raw) : {}; } catch (e) {}
  try { rs = rsRaw ? JSON.parse(rsRaw) : null; } catch (e) {}
  try { tm = tmRaw ? JSON.parse(tmRaw) : null; } catch (e) {}
  try { jp = jpRaw ? JSON.parse(jpRaw) : null; } catch (e) {}
  try { hd = hdRaw ? JSON.parse(hdRaw) : null; } catch (e) {}
  try { bv = bvRaw ? JSON.parse(bvRaw) : null; } catch (e) {}
  try { hf = hfRaw ? JSON.parse(hfRaw) : null; } catch (e) {}
  try { ev = evRaw ? JSON.parse(evRaw) : null; } catch (e) {}
  const list = [];
  const add = (k, until, why, extra) => { if (until > at) list.push({ k, ...BUFFS[k], until, why, ...extra }); };
  if (b.show) add('show', buffEnd(b.show, 'show'), `Played ${nice(b.show)}`);
  if (b.reg) add('reg', buffEnd(b.reg, 'reg'), '3+ nights in a row');
  if (b.back) add('back', buffEnd(b.back, 'back'), `Back at the table ${nice(b.back)}`);
  if (b.plus) add('plus', buffEnd(b.plus, 'plus'), b.friend ? `Brought ${b.friend}` : 'Brought a new player');
  if (b.full) add('full', buffEnd(b.full, 'full'), `${b.fullN || FULL}+ at the table ${nice(b.full)}`);
  if (tm && id && (tm.ids || []).includes(id)) add('team', tm.until, 'The players beat the house');
  // the jackpot winner's round: everyone except the winner
  if (jp && id && jp.id && jp.id !== id && +jp.until) add('jp', +jp.until, `${jp.name || 'Someone'} hit the jackpot`, { name: `${jp.name || 'Someone'}'s round` });
  if (hd && id && hd.id === id && +hd.until) add('head', +hd.until, `Won last week's Game of the Week${hd.game ? ` (${hd.game})` : ''}`);
  if (bv && id && (bv.ids || []).includes(id) && +bv.until) {
    const tn = bv.team === 'R' ? 'Red' : 'Blue';
    add('bvr', +bv.until, `Team ${tn} won last week's Blue vs Red`, { name: `Team ${tn} won`, icon: bv.team === 'R' ? '🔴' : '🔵' });
    if (bv.mvp === id) add('mvp', +bv.until, `Best mover on Team ${tn} last week`);
  }
  if (ev && id && +ev.until) add('ev', +ev.until, `Played this week's ${ev.name || 'event'}`);
  // House Fund luck is hidden now (Dec 17 2026): rolled at the claim from bf:hf (fundHeld / fundLuckRoll in _luck.js), only Discord /luck names it
  // RSVP turns into Showed Up: once you have a Showed Up from a night since the invite went out, the RSVP one stops
  const showSince = b.show && Date.UTC(...b.show.split('-').map((v, k) => k === 1 ? v - 1 : +v)) >= (rs ? rs.at : 0) - DAY;
  if (rs && id && (rs.ids || []).includes(id) && !showSince) add('rsvp', rs.end, "RSVP'd to the next game");
  list.sort((x, y) => ORDER.indexOf(x.k) - ORDER.indexOf(y.k));
  list.luck = list.reduce((a, x) => a + x.luck, 0);
  return list;
}
/** What the site gets: plain objects (no functions), for the badge card and the casino lobby. */
export const buffView = list => ({ luck: list.luck || 0, list: list.map(({ k, name, icon, luck, until, why }) => ({ k, name, icon, luck, until, why })) });
