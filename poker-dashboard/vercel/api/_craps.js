// /craps: ONE shared craps table per channel (Renato's pick, Dec 21 2026: "shared table, Discord + site"), with the blackjack chips (bj:bal).
// Plan + mockup from Nov 16 2026: https://claude.ai/artifact/YWAxXL6N2TjGBnvwoAzAkT
//
// How it plays
//   - Everyone bets on the same dice. Bets: Pass, Don't Pass (come-out only; 12 pushes Don't Pass), Odds behind your line bet once
//     there's a point (true odds, up to CR.oddsX times your line bet), Field (one roll: 3 4 9 10 11 pay 1:1, 2 and 12 pay 2:1) and
//     Any 7 (one roll, 4:1). Chips come off when a bet goes down and come back with the win.
//     More bets (Dec 21 2026, Renato's pick "common set + Fire Bet"): Come / Don't Come (point on only; the next roll works like a
//     come-out for that bet, then it moves to its own number, b.on, and stays until that number or a 7), Place 4 5 6 8 9 10 (9:5 7:5 7:6),
//     Hardways 4 6 8 10 (7:1 9:1, lose to a 7 or the easy way), Place + Hardways are OFF on the come-out roll; one-roll Any Craps 7:1,
//     Yo (11) 15:1, Snake Eyes (2) 30:1, Boxcars (12) 30:1; Fire Bet (CR.fireMax, only before the shooter's first roll): unique points
//     the shooter makes (t.made) pay 4 = 24:1, 5 = 249:1, 6 = 999:1 (paid the moment the 6th lands), settled at the seven out.
//   - The shooter taps Roll. No timer and no sleeping function: every roll is its own short call. The first person to roll an
//     empty table becomes the shooter. After CR.shooterIdle with no roll, anyone with a bet down can "roll for" the shooter.
//     A short gap (CR.gap) after each roll lets people get bets down before the next one.
//   - Seven out = the dice pass to the next player who bet at this table in the last half hour (t.seat order).
//   - Take down: every bet except a line bet with a point on (Pass / Don't Pass are locked until the point is decided).
//   - A table with bets but no roll for CR.idle gives every bet back on the next touch (Discord or site).
// Books: each roll, every player with a bet decided on it gets one feedCmds line for game 'craps' (net, and the decided bets as the
// wager), so the house books, rakeback, jackpot, feed, titles and Players vs the House count it like any other house game.
// Titles (ACC in loot.js): Crapshooter (250 rolls with a bet decided, ac:n craps), Golden Arm (roll 20 times before sevening out, ac:n goldarm).
//
// Discord: one message per channel holds the table (t.msg = { ch, id }, edited in place with the bot token, so it keeps working
// past the 15-minute interaction window). /craps re-posts it at the bottom of the channel and the old message says it moved.
// Tapping an older table message makes that one the live message. Buttons cr:<act>, the chip dropdown cr:chip (hash cr:chip).
// Site (/casino#craps) plays the SAME #casino table: GET /api/casino?cr=1 (one GET of cr:t:<channel> + your balance), POST
// {a:'cr-bet', type, amt} | {a:'cr-roll'} | {a:'cr-down'}. Every change is pushed through Ably channel craps:table.
// Keys: cr:t:<channel> (the table, 7 days), cr:lock:<channel>, cr:chip (user -> chip size). Dice picture = bjcards?m=craps.
import { attachPicture, discordBody } from './_attach.js';
import { randomInt } from 'node:crypto';
import { waitUntil as vercelWaitUntil } from '@vercel/functions';
import { kv, kvUrl, kvToken, money, json, quiet, whoIs, noStorage, feedCmds, takeChips, nameCmd } from './_blackjack.js';
import { afterJackpot } from './_jackpot.js';
import { channelId } from './_rewards.js';
import { ablyKey, ablyPublish, ablyListenToken } from './_ably.js';

const SITE = 'https://www.thepoker.study', API = 'https://discord.com/api/v10';
export const CR = { fireMax: 10, max: 1000, chips: [5, 10, 25, 50, 100], chip: 10, oddsX: 2, shooterIdle: 45e3, gap: 2500, idle: 3600e3, seat: 1800e3, golden: 20, hist: 12 };
const KEEP = 7 * 86400;
export const POINTS = [4, 5, 6, 8, 9, 10];
// true odds [pays, per]: Pass odds win on the point, Don't Pass odds win on the seven
export const ODDS_PASS = { 4: [2, 1], 10: [2, 1], 5: [3, 2], 9: [3, 2], 6: [6, 5], 8: [6, 5] };
export const ODDS_DP = { 4: [1, 2], 10: [1, 2], 5: [2, 3], 9: [2, 3], 6: [5, 6], 8: [5, 6] };
export const LABEL = { pass: 'Pass', dp: "Don't Pass", odds: 'Odds', come: 'Come', dcome: "Don't Come", field: 'Field', any7: 'Any 7',
  p4: 'Place 4', p5: 'Place 5', p6: 'Place 6', p8: 'Place 8', p9: 'Place 9', p10: 'Place 10', h4: 'Hard 4', h6: 'Hard 6', h8: 'Hard 8', h10: 'Hard 10',
  craps: 'Any Craps', yo: 'Yo 11', snake: 'Snake Eyes', box: 'Boxcars', fire: 'Fire Bet' };
export const PLACE = { 4: [9, 5], 10: [9, 5], 5: [7, 5], 9: [7, 5], 6: [7, 6], 8: [7, 6] };   // [pays, per]
export const HARD = { 4: 7, 10: 7, 6: 9, 8: 9 };
export const PROP = { craps: [n => n === 2 || n === 3 || n === 12, 7], yo: [n => n === 11, 15], snake: [n => n === 2, 30], box: [n => n === 12, 30] };
export const FIRE = { 4: 24, 5: 249, 6: 999 };
const TYPES = Object.keys(LABEL);
const r2 = x => Math.round(x * 100) / 100;

export const CRAPS_COMMAND = { name: 'craps', description: 'The shared craps table: Pass, Come, Place, Hardways, props, Fire Bet. Roll when you\'re shooting', type: 1 };

const sleep = ms => new Promise(r => setTimeout(r, ms));
const later = p => { try { vercelWaitUntil(p); } catch (e) { /* not on Vercel: the promise just runs */ } };
const save = t => ['SET', 'cr:t:' + t.channel, JSON.stringify(t), 'EX', KEEP];
async function lock(ch, tries = 20) {
  for (let k = 0; k < tries; k++) { const [got] = await kv(['SET', 'cr:lock:' + ch, '1', 'NX', 'EX', 8]); if (got) return true; await sleep(150); }
  return false;
}
const unlock = ch => kv(['DEL', 'cr:lock:' + ch]).catch(() => {});
const CR_CHAN = 'craps:table';
const announce = t => later(ablyPublish(CR_CHAN, 't', { ch: t.channel, now: Date.now(), t: siteView(t) }));

// ---------- rules (pure, tested in test-craps.mjs) ----------
export const fresh = channel => ({ channel, point: null, shooter: null, since: 0, rolledAt: 0, srolls: 0, made: [], roll: 0, bets: [], seat: [], hist: [], last: null, msg: null, at: Date.now() });
const lineOf = (t, uid) => t.bets.find(b => b.uid === uid && (b.type === 'pass' || b.type === 'dp'));
const sumOf = (t, uid, f) => t.bets.filter(b => b.uid === uid && (!f || f(b))).reduce((a, b) => a + b.amt, 0);
/** '' when uid may put a bet of this type down now, else why not. */
export function whyNot(t, uid, type) {
  if (!TYPES.includes(type)) return 'Pick a bet on the table.';
  if (type === 'pass' || type === 'dp') {
    if (t.point) return `Line bets go down on the come-out roll only. The point is ${t.point}: try Odds, Field or Any 7.`;
    const l = lineOf(t, uid); if (l && l.type !== type) return "You can't be on Pass and Don't Pass at once.";
  }
  if ((type === 'come' || type === 'dcome') && !t.point) return `${LABEL[type]} opens once there's a point. On the come-out roll, bet ${type === 'come' ? 'Pass' : "Don't Pass"}.`;
  if (type === 'fire') {
    if (t.point || (t.srolls || 0) > 0) return 'The Fire Bet goes down before a new shooter\'s first roll.';
    if (sumOf(t, uid, b => b.type === 'fire') >= CR.fireMax) return `The Fire Bet is capped at ${money(CR.fireMax)}.`;
  }
  if (type === 'odds') {
    if (!t.point) return 'Odds open once there\'s a point.';
    const l = lineOf(t, uid); if (!l) return 'Odds need a Pass or Don\'t Pass bet first.';
    if (sumOf(t, uid, b => b.type === 'odds') >= l.amt * CR.oddsX) return `Odds are capped at ${CR.oddsX}x your line bet.`;
  }
  return '';
}
/** The most this bet can be right now (odds room, table limit). */
export function roomFor(t, uid, type) {
  let room = CR.max - sumOf(t, uid);
  if (type === 'odds') { const l = lineOf(t, uid); room = Math.min(room, l ? l.amt * CR.oddsX - sumOf(t, uid, b => b.type === 'odds') : 0); }
  if (type === 'fire') room = Math.min(room, CR.fireMax - sumOf(t, uid, b => b.type === 'fire'));
  return Math.max(0, r2(room));
}
/** Adds amt (already taken from the player) to the table, stacking onto the same bet. */
export function addBet(t, me, type, amt) {
  const l = lineOf(t, me.id);
  const ex = t.bets.find(b => b.uid === me.id && b.type === type && !b.on);   // a come bet that already moved to a number is its own bet
  if (ex) { ex.amt = r2(ex.amt + amt); ex.name = me.name; }
  else t.bets.push({ uid: me.id, name: me.name, type, amt, ...(type === 'odds' ? { side: l.type } : {}), ...(me.src === 'site' ? { src: 'site' } : {}) });
  const s = t.seat.find(x => x.id === me.id);
  if (s) { s.at = Date.now(); s.name = me.name; } else t.seat.push({ id: me.id, name: me.name, at: Date.now() });
  t.at = Date.now();
}
// locked: line bets with a point on, come bets sitting on a number, a Fire Bet once the shooter has rolled
const movable = (t, b) => !((t.point && (b.type === 'pass' || b.type === 'dp')) || b.on || (b.type === 'fire' && (t.point || (t.srolls || 0) > 0)));
/** Takes down uid's bets that may come down. Returns the chips to hand back. */
export function takeDown(t, uid) {
  const back = t.bets.filter(b => b.uid === uid && movable(t, b));
  t.bets = t.bets.filter(b => !(b.uid === uid && movable(t, b)));
  return r2(back.reduce((a, b) => a + b.amt, 0));
}
/** Who may roll now: { ok: true, for?: shooter name } or { err }. */
export function mayRoll(t, me, now = Date.now()) {
  if (!t.bets.length) return { err: 'Nobody has a bet down yet. Put one down, then roll.' };
  if (now - t.rolledAt < CR.gap) return { err: 'Hold on a second, bets are going down.' };
  const mine = t.bets.some(b => b.uid === me.id);
  if (!t.shooter || t.shooter.id === me.id) return mine || t.shooter ? { ok: true } : { err: 'Put a bet down first, then you can shoot.' };
  if (now - t.since >= CR.shooterIdle && mine) return { ok: true, for: t.shooter.name };
  return { err: `**${t.shooter.name}** is shooting.${mine ? ` If they don't roll by <t:${Math.ceil((t.since + CR.shooterIdle) / 1000)}:T> you can roll for them.` : ''}` };
}
/** Settles one roll of d1 + d2 on table t (in place). Returns { n, nets, wager, back, title, kind, goldarm, by }. */
export function settle(t, d1, d2, by) {
  const n = d1 + d2, nets = {}, wager = {}, back = {};
  const wonT = {};   // uid -> types won this roll (Side Hustle events)
  const line = {};   // uid -> { m, b }: the line bet's result / amount when Pass or Don't Pass is decided (the Board's price, _blackjack.js STOCK)
  const add = (b, net, ret) => { if (b.type === 'pass' || b.type === 'dp') { const l = line[b.uid] = line[b.uid] || { m: 0, b: 0 }; l.m = r2(l.m + net); l.b = r2(l.b + b.amt); } if (net > 0) (wonT[b.uid] = wonT[b.uid] || new Set()).add(b.type); nets[b.uid] = r2((nets[b.uid] || 0) + net); wager[b.uid] = r2((wager[b.uid] || 0) + b.amt); if (ret) back[b.uid] = r2((back[b.uid] || 0) + ret); b.done = true; };
  const win = (b, x) => add(b, b.amt * x, b.amt + b.amt * x), lose = b => add(b, -b.amt, 0), push = b => add(b, 0, b.amt);
  const on = !!t.point;   // Place + Hardways only work with a point on
  for (const b of t.bets) {
    const ty = b.type;
    if (ty === 'field') { if ([2, 3, 4, 9, 10, 11, 12].includes(n)) win(b, n === 2 || n === 12 ? 2 : 1); else lose(b); }
    else if (ty === 'any7') { if (n === 7) win(b, 4); else lose(b); }
    else if (PROP[ty]) { if (PROP[ty][0](n)) win(b, PROP[ty][1]); else lose(b); }
    else if (ty[0] === 'p' && PLACE[ty.slice(1)] && on) { const x = +ty.slice(1); if (n === x) win(b, PLACE[x][0] / PLACE[x][1]); else if (n === 7) lose(b); }
    else if (ty[0] === 'h' && HARD[ty.slice(1)] && on) { const x = +ty.slice(1); if (n === 7 || (n === x && d1 !== d2)) lose(b); else if (n === x) win(b, HARD[x]); }
    else if (ty === 'come' || ty === 'dcome') {
      const c = ty === 'come';
      if (b.on) { if (n === b.on) (c ? win(b, 1) : lose(b)); else if (n === 7) (c ? lose(b) : win(b, 1)); }
      else if (n === 7 || n === 11) (c ? win(b, 1) : lose(b));
      else if (n === 2 || n === 3) (c ? lose(b) : win(b, 1));
      else if (n === 12) (c ? lose(b) : push(b));
      else b.on = n;   // moves to its number
    }
  }
  const shooter = t.shooter || by;
  let kind, title;
  if (!t.point) {
    if (n === 7 || n === 11) { kind = 'natural'; title = `${n} · winner on the come-out`; for (const b of t.bets) { if (b.type === 'pass') win(b, 1); if (b.type === 'dp') lose(b); } }
    else if (n === 2 || n === 3 || n === 12) { kind = 'craps'; title = `${n} · craps${n === 12 ? ' (Don\'t Pass pushes)' : ''}`; for (const b of t.bets) { if (b.type === 'pass') lose(b); if (b.type === 'dp') (n === 12 ? push(b) : win(b, 1)); } }
    else { kind = 'point'; title = `${n} · the point is ${n}`; t.point = n; }
  } else if (n === t.point) {
    kind = 'made'; title = `${n} · point made! ${shooter.name} keeps the dice`;
    t.made = [...new Set([...(t.made || []), n])];
    if (t.made.length === 6) for (const b of t.bets) if (b.type === 'fire') win(b, FIRE[6]);   // all six: pay now
    const [a, c] = ODDS_PASS[n];
    for (const b of t.bets) { if (b.done) continue; if (b.type === 'pass') win(b, 1); if (b.type === 'dp') lose(b); if (b.type === 'odds') (b.side === 'pass' ? win(b, a / c) : lose(b)); }
    t.point = null;
  } else if (n === 7) {
    kind = 'sevenout'; title = '7 · seven out';
    const f = FIRE[(t.made || []).length];
    for (const b of t.bets) if (b.type === 'fire') (f ? win(b, f) : lose(b));
    const [a, c] = ODDS_DP[t.point];
    for (const b of t.bets) { if (b.done) continue; if (b.type === 'pass') lose(b); if (b.type === 'dp') win(b, 1); if (b.type === 'odds') (b.side === 'dp' ? win(b, a / c) : lose(b)); }
    t.point = null;
  } else { kind = 'roll'; title = `${n} · the point is still ${t.point}`; }
  t.bets = t.bets.filter(b => !b.done);
  t.roll++; t.srolls = (t.shooter ? t.srolls : 0) + 1;
  if (!t.shooter) t.shooter = { id: by.id, name: by.name };
  const goldarm = kind === 'sevenout' && t.srolls >= CR.golden ? t.shooter.id : null;
  const last = { d: [d1, d2], n, kind, title, nets, by: by.name, shooter: t.shooter.name, roll: t.roll };
  // Side Hustle events per player with a bet decided (_hustle.js MISSIONS.craps): w = the roll's net sign, made = you shot a point made,
  // hard = a Hardway won, one = a one-roll bet won (Any 7, Any Craps, Yo, Snake Eyes, Boxcars)
  const ev = {};
  for (const uid of Object.keys(wager)) { const w = wonT[uid] || new Set();
    ev[uid] = { w: nets[uid] > 0.004 ? 1 : nets[uid] < -0.004 ? -1 : 0, made: kind === 'made' && t.shooter.id === uid ? 1 : 0,
      hard: ['h4', 'h6', 'h8', 'h10'].some(k => w.has(k)) ? 1 : 0, one: ['any7', 'craps', 'yo', 'snake', 'box'].some(k => w.has(k)) ? 1 : 0 }; }
  if (kind === 'sevenout') { const nx = nextShooter(t); last.next = nx ? nx.name : null; last.made = (t.made || []).length; t.shooter = nx; t.srolls = 0; t.made = []; }
  t.hist = [{ n, k: kind }, ...(t.hist || [])].slice(0, CR.hist);
  t.last = last; t.rolledAt = t.since = Date.now(); t.at = Date.now();
  return { n, nets, wager, back, title, kind, goldarm, last, ev, line };
}
/** The next player at the table (bet here in the last CR.seat) after the current shooter, or null for "whoever rolls next". */
export function nextShooter(t, now = Date.now()) {
  t.seat = (t.seat || []).filter(s => now - s.at < CR.seat);
  if (!t.seat.length) return null;
  const k = t.shooter ? t.seat.findIndex(s => s.id === t.shooter.id) : -1;
  const s = t.seat[(k + 1) % t.seat.length];
  return { id: s.id, name: s.name };
}

// ---------- loading (with the idle refund) ----------
/** The channel's table (fresh one if none). A table with bets and no roll for CR.idle hands every bet back first. Caller holds the lock. */
async function load(channel) {
  const [raw] = await kv(['GET', 'cr:t:' + channel]);
  const t = raw ? JSON.parse(raw) : fresh(channel);
  if (t.bets.length && Date.now() - t.at > CR.idle) {
    const back = {}; for (const b of t.bets) back[b.uid] = r2((back[b.uid] || 0) + b.amt);
    t.bets = []; t.point = null; t.shooter = null; t.srolls = 0; t.made = [];
    t.last = { title: 'Table cleared after an hour with no rolls. Every bet went back.', kind: 'idle', nets: {}, roll: t.roll };
    await kv(...Object.entries(back).map(([uid, a]) => ['HINCRBYFLOAT', 'bj:bal', uid, a]), save(t));
  }
  return t;
}

// ---------- the Discord message ----------
const sg = n => (n > 0 ? '+' : n < 0 ? '−' : '') + money(Math.abs(n));
const FACES = ['', '⚀', '⚁', '⚂', '⚃', '⚄', '⚅'];
function byPlayer(t) {
  const m = new Map();
  for (const b of t.bets) { if (!m.has(b.uid)) m.set(b.uid, { name: b.name, site: false, bets: [] }); const p = m.get(b.uid); p.bets.push(b); if (b.src === 'site') p.site = true; }
  return m;
}
const betText = b => `${b.type === 'odds' ? `Odds (${b.side === 'dp' ? 'lay' : 'take'})` : LABEL[b.type]}${b.on ? ` on ${b.on}` : ''} ${money(b.amt)}`;
// the "More bets" dropdown (Discord allows 25 options)
const MORE = ['p4', 'p5', 'p6', 'p8', 'p9', 'p10', 'h4', 'h6', 'h8', 'h10', 'craps', 'yo', 'snake', 'box', 'fire'];
const MORE_PAY = { p4: '9:5', p10: '9:5', p5: '7:5', p9: '7:5', p6: '7:6', p8: '7:6', h4: '7:1 · off on the come-out', h10: '7:1 · off on the come-out', h6: '9:1 · off on the come-out',
  h8: '9:1 · off on the come-out', craps: '2, 3 or 12 next roll · 7:1', yo: '11 next roll · 15:1', snake: '2 next roll · 30:1', box: '12 next roll · 30:1',
  fire: `before a new shooter's first roll, max ${money(CR.fireMax)} · 4 points 24:1, 5 points 249:1, all 6 999:1` };
export function tableView(t) {
  const btn = (label, id, style, emoji, off) => ({ type: 2, style, label, ...(emoji ? { emoji: { name: emoji } } : {}), custom_id: `cr:${id}`, ...(off ? { disabled: true } : {}) });
  const L = t.last, players = byPlayer(t), total = t.bets.reduce((a, b) => a + b.amt, 0);
  const lines = [];
  if (L && L.d) lines.push(`${FACES[L.d[0]]}${FACES[L.d[1]]} **${L.by}** rolled **${L.d[0]} + ${L.d[1]} = ${L.n}**${L.by !== L.shooter ? ` for ${L.shooter}` : ''} · ${L.title.split(' · ').slice(1).join(' · ')}`);
  if (L && L.kind === 'idle') lines.push(`_${L.title}_`);
  if (L && L.nets && Object.keys(L.nets).length) {
    const names = {}; for (const s of t.seat || []) names[s.id] = s.name;
    lines.push(Object.entries(L.nets).sort((a, b) => b[1] - a[1]).map(([u, v]) => `${names[u] || 'Someone'} \`${sg(v)}\``).join(' · '));
  }
  if (L && L.kind === 'sevenout') lines.push((L.made ? `🔥 ${L.shooter} made ${L.made} point${L.made === 1 ? '' : 's'}. ` : '') + (L.next ? `🎲 The dice go to **${L.next}**.` : '🎲 The dice are open: whoever rolls next shoots.'));
  if (t.made && t.made.length) lines.push(`🔥 Points made this shooter: ${t.made.join(' ')}`);
  lines.push('');
  lines.push(t.shooter ? `Shooter: **${t.shooter.name}**` : 'Shooter: open, the next one to roll shoots');
  lines.push([...players.values()].map(p => `**${p.name}**${p.site ? ' (site)' : ''} · ${p.bets.map(betText).join(' · ')}`).join('\n') || '_No bets down. Pick a chip size, tap a bet, then Roll._');
  lines.push('-# Pass / Don\'t Pass / Come / Don\'t Come 1:1 · Odds pay true odds, up to 2x your line bet · Field 1:1, 2 and 12 pay 2:1 · Any 7 4:1 · Place, Hardways, props and the Fire Bet are under More bets');
  const state = t.point ? `POINT IS ${t.point}` : 'COME-OUT ROLL';
  const color = !L || !L.kind ? 0x2f7d5b : L.kind === 'sevenout' || L.kind === 'craps' ? 0xc2283e : L.kind === 'made' || L.kind === 'natural' ? 0x248046 : 0xf1c75b;
  const pic = L && L.d ? { image: { url: `${SITE}/api/bjcards?m=craps&d=${L.d.join('.')}&p=${t.point || 0}&k=${L.kind}&v=${L.roll}` } } : {};
  return { allowed_mentions: { parse: [] }, embeds: [{ color, title: `🎲 Craps · ${state}`, url: `${SITE}/casino#craps`,
    description: lines.join('\n'), ...pic,
    footer: { text: `${players.size} player${players.size === 1 ? '' : 's'} · ${money(total)} on the table${t.hist && t.hist.length ? ` · last rolls ${t.hist.map(h => h.n).join(' ')}` : ''}` } }],
  components: [
    { type: 1, components: [btn('Pass', 'pass', 3, null, !!t.point), btn("Don't Pass", 'dp', 4, null, !!t.point), btn('Odds', 'odds', 2, null, !t.point), btn('Come', 'come', 3, null, !t.point), btn("Don't Come", 'dcome', 4, null, !t.point)] },
    { type: 1, components: [btn(t.shooter ? `Roll (${t.shooter.name.slice(0, 20)})` : 'Roll', 'roll', 1, '🎲'), btn('Field', 'field', 2), btn('Any 7', 'any7', 2), btn('Take down', 'down', 2), btn('My bets', 'mine', 2)] },
    { type: 1, components: [{ type: 3, custom_id: 'cr:more', placeholder: '➕ More bets: Place, Hardways, Yo, Fire Bet…', options: MORE.map(k => ({ label: LABEL[k], value: k, description: MORE_PAY[k].slice(0, 100), ...(k === 'fire' ? { emoji: { name: '🔥' } } : {}) })) }] },
    { type: 1, components: [{ type: 3, custom_id: 'cr:chip', placeholder: '🪙 Chip size (default $10)', options: CR.chips.map(c => ({ label: `Chip size: ${money(c)}`, value: String(c) })) }] }] };
}
const MOVED = { allowed_mentions: { parse: [] }, embeds: [{ color: 0x4e5058, description: '🎲 The craps table moved to a newer message below.' }], components: [], attachments: [] };

async function patchMsg(m, data, png = null) {
  const body = discordBody(data, png);
  const r = await fetch(`${API}/channels/${m.ch}/messages/${m.id}`, { method: 'PATCH', headers: { ...body.headers, Authorization: `Bot ${process.env.DISCORD_BOT_TOKEN}` }, body: body.body });
  if (!r.ok) console.error('craps edit failed', r.status, await r.text());
  return r.ok;
}
/** Redraws the table's Discord message with its dice picture uploaded. Re-reads the table so it never paints an old state. */
async function pushView(channel) {
  const [raw] = await kv(['GET', 'cr:t:' + channel]);
  if (!raw) return;
  const t = JSON.parse(raw);
  if (!t.msg || !process.env.DISCORD_BOT_TOKEN) return;
  const view = (await attachPicture(tableView(t), 5000)) || { data: tableView(t), png: null };
  await patchMsg(t.msg, view.data, view.png);
}
/** Posts a fresh table message in the channel with the bot (site play on a table with no message yet). */
async function postTable(channel) {
  if (!/^\d{5,25}$/.test(channel) || !process.env.DISCORD_BOT_TOKEN) return;
  if (!(await lock(channel))) return;
  try {
    const t = await load(channel);
    if (t.msg) return;
    const r = await fetch(`${API}/channels/${channel}/messages`, { method: 'POST', headers: { Authorization: `Bot ${process.env.DISCORD_BOT_TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ ...tableView(t), embeds: tableView(t).embeds.map(e => ({ ...e, image: undefined })) }) }).catch(() => null);
    const m = r && r.ok ? await r.json().catch(() => null) : null;
    if (m && m.id) { t.msg = { ch: channel, id: m.id }; await kv(save(t)); } else if (r) console.error('craps post failed', r.status);
  } finally { await unlock(channel); }
}

// ---------- actions (Discord taps and the site share these) ----------
/** Runs fn(t) on the channel's table under its lock. fn returns a result object; set .dirty to save + announce. */
async function withTable(channel, fn) {
  if (!(await lock(channel))) return { busy: true };
  try {
    const t = await load(channel);
    const r = await fn(t);
    if (r && r.dirty) { await kv(save(t)); announce(t); }
    return { ...r, t };
  } finally { await unlock(channel); }
}
/** One bet. me = { id, name, src?, guess? }; amt 0 = their chip size. */
export function betCore(channel, me, type, amtWanted) {
  return withTable(channel, async t => {
    const why = whyNot(t, me.id, type);
    if (why) return { err: why };
    const [chip, balRaw] = await kv(['HGET', 'cr:chip', me.id], ['HGET', 'bj:bal', me.id]);
    if (balRaw === null) return { err: "You don't have any chips yet. Use **/daily** to get some free." };
    const room = roomFor(t, me.id, type);
    if (room < 1) return { err: type === 'odds' ? 'Your odds are full.' : `That's the ${money(CR.max)} limit on the table at once.` };
    const amt = Math.min(Math.floor(amtWanted || +chip || CR.chip), Math.floor(room));
    const took = await takeChips(me.id, amt);
    if (took.short) return { err: `You only have ${money(took.had || 0)} left. Pick a smaller chip size.` };
    addBet(t, me, type, amt);
    await kv(nameCmd(me));
    return { dirty: true, amt, left: +took.bal, mine: sumOf(t, me.id) };
  });
}
export function downCore(channel, me) {
  return withTable(channel, async t => {
    if (!t.bets.some(b => b.uid === me.id)) return { err: 'You have no bets down.' };
    const amt = takeDown(t, me.id);
    if (!amt) return { err: 'Those bets are locked in: line bets with a point on, come bets on a number and a Fire Bet once the shooter has rolled.' };
    const [bal] = await kv(['HINCRBYFLOAT', 'bj:bal', me.id, amt]);
    t.at = Date.now();
    return { dirty: true, amt, left: +bal, kept: sumOf(t, me.id) };
  });
}
export function rollCore(channel, me) {
  return withTable(channel, async t => {
    const ok = mayRoll(t, me);
    if (ok.err) return { err: ok.err };
    const players = {}; for (const b of t.bets) players[b.uid] = { id: b.uid, name: b.name, ...(b.src === 'site' ? { src: 'site' } : {}) };
    const s = settle(t, randomInt(1, 7), randomInt(1, 7), { id: me.id, name: me.name });
    const pay = Object.entries(s.back).filter(([, a]) => a > 0).map(([uid, a]) => ['HINCRBYFLOAT', 'bj:bal', uid, a]);
    const feed = Object.keys(s.wager).flatMap(uid => feedCmds(players[uid], 'craps', s.nets[uid], s.wager[uid], { ...(s.goldarm === uid ? { goldarm: 1 } : {}), hu: s.ev[uid], ...(s.line[uid] ? { ride: s.line[uid] } : {}) }));
    await kv(...pay, save(t), ...feed, ...(s.goldarm && !s.wager[s.goldarm] ? [['HINCRBY', 'ac:n:' + s.goldarm, 'goldarm', 1], ['SADD', 'ac:dirty', s.goldarm]] : []));
    later(afterJackpot().catch(e => console.error('jackpot', e))); // a roll can hit the mystery drop: post it now
    announce(t);
    return { rolled: s };
  });
}

// ---------- Discord ----------
const chanOf = i => i.channel_id || (i.channel && i.channel.id) || 'dm';
const follow = (i, content) => later(fetch(`${API}/webhooks/${i.application_id}/${i.token}`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ flags: 64, content, allowed_mentions: { parse: [] } }) }).catch(() => {}));

/** /craps: (re)posts the table at the bottom of the channel. */
export async function crapsCommand(i) {
  if (!kvUrl() || !kvToken()) return noStorage();
  const channel = chanOf(i);
  const [raw] = await kv(['GET', 'cr:t:' + channel]);
  const t = raw ? JSON.parse(raw) : fresh(channel);
  // once Discord has the reply, look up its message id and make it the table's message (the old one says it moved)
  later((async () => {
    await sleep(600);
    const r = await fetch(`${API}/webhooks/${i.application_id}/${i.token}/messages/@original`).catch(() => null);
    const m = r && r.ok ? await r.json().catch(() => null) : null;
    if (!m || !m.id) return;
    await adopt(channel, { ch: m.channel_id || channel, id: m.id });
  })().catch(e => console.error('craps adopt', e)));
  return json({ type: 4, data: tableView(t) });
}
/** Makes msg the table's message; the previous one is edited to say the table moved. */
async function adopt(channel, msg) {
  if (!(await lock(channel))) return;
  let old = null;
  try {
    const t = await load(channel);
    if (t.msg && t.msg.id === msg.id) return;
    old = t.msg; t.msg = msg;
    await kv(save(t));
  } finally { await unlock(channel); }
  if (old && process.env.DISCORD_BOT_TOKEN) await patchMsg(old, MOVED).catch(() => {});
}

/** Buttons + the chip dropdown (custom_id cr:<act>). */
export async function crapsInteraction(i, s) {
  if (!kvUrl() || !kvToken()) return noStorage();
  const act = String(i.data.custom_id).split(':')[1], channel = chanOf(i), me = whoIs(i, s);
  if (act === 'chip') {
    const v = +((i.data.values || [])[0]);
    if (!CR.chips.includes(v)) return json({ type: 6 });
    await kv(['HSET', 'cr:chip', me.id, v]);
    return quiet(`Chip size set to ${money(v)}. Every bet you tap is now ${money(v)}.`);
  }
  if (act === 'more') {
    const k = String((i.data.values || [])[0] || '');
    if (!MORE.includes(k)) return json({ type: 6 });
    return crapsInteraction({ ...i, data: { ...i.data, custom_id: 'cr:' + k } }, s);
  }
  if (act === 'mine') {
    const [raw, bal] = await kv(['GET', 'cr:t:' + channel], ['HGET', 'bj:bal', me.id]);
    const t = raw ? JSON.parse(raw) : fresh(channel), mine = t.bets.filter(b => b.uid === me.id);
    return quiet(mine.length ? `Your bets: ${mine.map(betText).join(' · ')}. You have ${money(+bal || 0)} left.` : `You have no bets down. You have ${money(+bal || 0)}.`);
  }
  let r;
  if (act === 'roll') r = await rollCore(channel, me);
  else if (act === 'down') r = await downCore(channel, me);
  else if (TYPES.includes(act)) r = await betCore(channel, me, act, 0);
  else return json({ type: 6 });
  if (r.busy) return json({ type: 6 });
  // tapping an older table message makes it the live one (the other one says the table moved)
  if (i.message && i.message.id && (!r.t.msg || r.t.msg.id !== i.message.id)) later(adopt(channel, { ch: channel, id: i.message.id }).catch(() => {}));
  if (r.err) return quiet(r.err);
  if (act === 'down') follow(i, `Took back ${money(r.amt)}.${r.kept ? ` ${money(r.kept)} stays down (line bets, come bets on a number and the Fire Bet are locked in).` : ''} You have ${money(r.left)}.`);
  else if (act !== 'roll') follow(i, `${money(r.amt)} on ${LABEL[act]}. You have ${money(r.mine)} on the table and ${money(r.left)} left.`);
  else if (r.rolled.nets[me.id] !== undefined) { const v = r.rolled.nets[me.id]; follow(i, v > 0 ? `You won ${money(v)} on that roll.` : v < 0 ? `You lost ${money(-v)} on that roll.` : 'Push. Your bet came back.'); }
  return json({ type: 7, data: tableView(r.t) });
}

// ---------- the site (/casino#craps) ----------
const plainMsg = m => String(m).replace(/\*\*/g, '').replace(/<t:(\d+):T>/, (_, s) => 'in ' + Math.max(1, Math.round((+s * 1000 - Date.now()) / 1000)) + 's')
  .replace(/Use \/daily to get some free/, 'Collect your day job pay in the lobby first').replace(/ Pick a smaller chip size\./, ' Pick a smaller chip.');
/** What the page sees: no Discord ids, just the table. */
export function siteView(t) {
  if (!t) return null;
  return { point: t.point, shooter: t.shooter, since: t.since, rolledAt: t.rolledAt, roll: t.roll, hist: t.hist || [], last: t.last,
    made: t.made || [], fireMax: CR.fireMax, srolls: t.srolls || 0,
    bets: t.bets.map(b => ({ uid: b.uid, name: b.name, type: b.type, side: b.side, on: b.on, amt: b.amt, site: b.src === 'site' })),
    names: Object.fromEntries((t.seat || []).map(s => [s.id, s.name])) };
}
const siteChannel = async () => (await channelId('casino').catch(() => '')) || 'site';

/** GET /api/casino?cr=1 and POST {a:'cr-bet'|'cr-roll'|'cr-down'} from _casino.js. out = its JSON responder. */
export async function crapsWeb(req, me, out, body = null) {
  const cfg = { max: CR.max, oddsX: CR.oddsX, gap: CR.gap, shooterIdle: CR.shooterIdle, ably: !!ablyKey() };
  if (!body) {
    const u = new URL(req.url);
    if (u.searchParams.get('token')) return me && ablyKey() ? out({ token: ablyListenToken(me.id, [CR_CHAN]) }) : out({ err: 'Live updates are not set up.' });
    const ch = await siteChannel();
    const [raw, bal] = await kv(['GET', 'cr:t:' + ch], ...(me ? [['HGET', 'bj:bal', me.id]] : []));
    return out({ ch, now: Date.now(), t: siteView(raw ? JSON.parse(raw) : fresh(ch)), bal: me && bal !== null && bal !== undefined ? r2(+bal) : null, ...cfg });
  }
  const who = { id: me.id, name: me.name, src: 'site', ...(me.guess ? { guess: true } : {}) }, ch = await siteChannel();
  let r;
  if (body.a === 'cr-bet') {
    const type = String(body.type || ''), amt = Math.floor(+body.amt);
    if (!TYPES.includes(type)) return out({ err: 'Pick a bet on the table.' });
    if (!(amt >= 1 && amt <= CR.max)) return out({ err: `Bets are $1 to ${money(CR.max)}.` });
    r = await betCore(ch, who, type, amt);
  } else if (body.a === 'cr-roll') r = await rollCore(ch, who);
  else if (body.a === 'cr-down') r = await downCore(ch, who);
  else return out({ err: 'Unknown action.' }, 400);
  if (r.busy) return out({ busy: true });
  if (r.err) return out({ err: plainMsg(r.err), t: siteView(r.t), now: Date.now() });
  // show it on the #casino message (the roll with its dice picture), or post the table there if it has no message yet
  later((r.t.msg ? pushView(ch) : postTable(ch)).catch(e => console.error('craps redraw', e)));
  const [bal] = r.left !== undefined ? [r.left] : await kv(['HGET', 'bj:bal', me.id]);
  return out({ t: siteView(r.t), bal: r2(+bal || 0), now: Date.now(), ...(r.rolled ? { mine: r.rolled.nets[me.id] } : {}), ...(r.amt ? { amt: r.amt } : {}) });
}
