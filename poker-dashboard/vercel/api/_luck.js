// Luck (Dec 9 2026, Renato's pick, mockup https://claude.ai/artifact/MsCkwsgLN7iPzkKVhr6hfu): luck points make the next /daily pay
// envelope better. It replaced the % buffs: buffs now give luck instead of multiplying the claim.
//
// Luck players SEE (the /daily reply, /luck, the site day job card):
//   buffs       each running buff adds its BUFFS[k].luck (_buffs.js), for as long as it runs
//   one-shots   /beg events (Fortune cookie +1 ... Broken mirror -2) and tip karma (+1 / -1), kept in Redis hash `lk`
//               (id -> points) until the next claim uses them up
// HIDDEN luck: never shown on the site, the /daily reply or #casino posts. ONLY /luck in Discord (private reply) lists it (Renato,
//   Dec 15 2026: "unhide the hidden luck, but only show it when you /luck on discord"): betting at the house games (incl. live tables) earns up
//   to 6 secret dice, rolled silently at the claim (1-2 = 0, 3-5 = +1, 6 = +2) and added to the luck the envelope rolls with.
//   The bets come from rb:vol (already counted per hand by feedCmds), snapshotted per player at each claim in `lk:v`
//   (id -> "week|vol"), so hands cost no extra Redis commands. Dice steps (~$100/250/500/1k/2k/3.5k bet since the last claim) move
//   ±25% per player per day, and a few $5+ hands find a bonus die, so nobody can work out the numbers.
//   Bad day luck (Dec 13 2026): down $100+ at the house games since the last claim adds +1..+5 (badDayLuck; net from rb:wk,
//   snapshotted next to the bets in lk:v as "week|vol|net").
// No cap (Renato, Dec 9 2026); the floor is LUCK_MIN. Envelope odds by luck: oddsFor(). /beg reads luck only up to BEG_LUCK_MAX.
import { createHash, randomInt } from 'node:crypto';
import { waitUntil } from '@vercel/functions';

export const LUCK_MIN = -3, BEG_LUCK_MAX = 10;
/** Envelope chances in % for luck L: { thin, pay, bonus, fat, gold } (adds up to 100). Bonus tier added Dec 15 2026 (Renato);
 *  checked against the old table: every luck level pays at least as much on average as before.
 *  0..10: each point turns 4.5% of Thin into Bonus +1.5 / Fat +2 / Golden +1 (no Thins at +10).
 *  10..19.5: each point turns 4% of Pay into Fat +3 / Golden +1. 19.5..32.5: each point turns 2% of Bonus into Golden.
 *  Past that: each point turns 1% of Fat into Golden. */
export function oddsFor(L) {
  L = Math.max(LUCK_MIN, +L || 0);
  if (L < 0) return [{ thin: 50, pay: 37, bonus: 9, fat: 3.5, gold: 0.5 }, { thin: 55, pay: 36, bonus: 7, fat: 2, gold: 0 }, { thin: 60, pay: 34, bonus: 5, fat: 1, gold: 0 }][Math.min(2, Math.round(-L) - 1)];
  if (L <= 10) return { thin: 45 - 4.5 * L, pay: 38, bonus: 11 + 1.5 * L, fat: 5 + 2 * L, gold: 1 + L };
  const k = L - 10;
  if (k <= 9.5) return { thin: 0, pay: 38 - 4 * k, bonus: 26, fat: 25 + 3 * k, gold: 11 + k };
  const m = k - 9.5;
  if (m <= 13) return { thin: 0, pay: 0, bonus: 26 - 2 * m, fat: 53.5, gold: 20.5 + 2 * m };
  const j = Math.min(53.5, m - 13);
  return { thin: 0, pay: 0, bonus: 0, fat: 53.5 - j, gold: 46.5 + j };
}

// ---------- one-shot luck (beg events, tip karma) ----------
/** Good and bad luck events on a house /beg (about 18% of begs): [name, line, points, % chance]. */
export const BEG_EVENTS = [
  ['Fortune cookie', 'A fortune cookie in the gutter says today is your day.', 1, 4],
  ['Lucky penny', 'Heads up on the sidewalk.', 1, 2.5],
  ['Four-leaf clover', 'Growing out of the cracked pavement.', 2, 3],
  ['Shooting star', 'You made a wish on it.', 3, 0.5],
  ['Black cat', 'It crossed right in front of you.', -1, 3],
  ['Ladder', 'You walked under one on the way out.', -1, 2],
  ['Sidewalk crack', 'You stepped right on it.', -1, 2],
  ['Broken mirror', 'Seven years, or at least until your next /daily.', -2, 1]];
/** One roll for a house beg: an event or null. */
export function begEvent(r = randomInt(0, 10000) / 100) {
  for (const e of BEG_EVENTS) { if (r < e[3]) return { name: e[0], line: e[1], luck: e[2] }; r -= e[3]; }
  return null;
}
/** Tip karma: chance (%) of +1 luck for a tip of `amt` (one roll a day, never for tipping someone straight back). */
export const karmaChance = amt => amt >= 100 ? 50 : amt >= 50 ? 35 : amt >= 10 ? 20 : 0;
export const NAH_BAD = 10;   // % chance a Nah on a /beg costs 1 luck
export const addLuckCmd = (id, n) => ['HINCRBY', 'lk', id, n];

/** Tip karma for a /tip or a /beg Give from `from` to `to`. Returns { luck: 0|1, cmds } after one Redis trip.
 *  kv = the Redis helper; reset = the current daily reset (ms); next = the next one. */
export async function tipKarma(kv, from, to, amt, reset, next) {
  const ch = karmaChance(amt);
  if (!ch || !from || !to) return { luck: 0 };
  // tipped back within 24h = no roll; one roll a day (lk:k:<id> lives until the next reset)
  const [back, , first] = await kv(['EXISTS', `lk:t:${to}:${from}`], ['SET', `lk:t:${from}:${to}`, '1', 'EX', 86400],
    ['SET', 'lk:k:' + from, '1', 'NX', 'PX', Math.max(1000, next - Date.now())]);
  if (+back || !first) { if (+back && first) await kv(['DEL', 'lk:k:' + from]); return { luck: 0 }; }   // a tip-back doesn't use up today's roll
  if (randomInt(0, 100) >= ch) return { luck: 0 };
  await kv(addLuckCmd(from, 1));
  return { luck: 1 };
}

// ---------- hidden luck from bets (never shown to players) ----------
const STEPS = [100, 250, 500, 1000, 2000, 3500];
export const DIE_LUCK = [0, 0, 0, 1, 1, 1, 2];   // by face 1-6
/** ±25% on each step, the same all day for one player (so re-reads agree), different every day and player. */
const jitter = (id, day) => { const h = createHash('sha256').update(`${id}|${day}|luck`).digest(); return STEPS.map((x, k) => x * (0.75 + h[k] / 255 * 0.5)); };
/** Dice for `played` dollars bet since the last claim: steps reached (jittered) + maybe a bonus die (2% per ~$20 hand, one at most). */
export function diceFor(played, id, day) {
  if (!(played > 0)) return 0;
  let n = jitter(id, day).filter(x => played >= x).length;
  const hands = Math.min(300, Math.floor(played / 20));
  if (n < 6 && hands && randomInt(0, 10000) < (1 - Math.pow(0.98, hands)) * 10000) n++;
  return Math.min(6, n);
}
/** Dice reached so far by the steps alone (no bonus die roll), for /luck. The claim may land on a different day's ±25%, so it's a guide. */
export const diceSteps = (played, id, day) => played > 0 ? jitter(id, day).filter(x => played >= x).length : 0;
export const rollDice = n => Array.from({ length: n }, () => 1 + randomInt(0, 6));
// House Fund luck (Dec 17 2026, Renato's picks: rolled, from the most held this week, hidden): bf:hf = { ids: { id: biggest $ held this week }, until },
// the 6th answer of buffReads' MGET. Each claim rolls a 10% chance of -1 for every $25 of it, down to -3. Only Discord /luck names it.
export const FUND_LUCK = { per: 25, odds: 10, max: 3 };
/** $ the player held in the House Fund this week (0 = not in), from the buffReads MGET answer. */
export function fundHeld(rsRaw, id, at = Date.now()) {
  const raw = Array.isArray(rsRaw) ? rsRaw[5] : null; if (!raw || !id) return 0;
  try { const hf = JSON.parse(raw); return hf && +hf.until > at && hf.ids ? Math.max(0, +hf.ids[id] || 0) : 0; } catch (e) { return 0; }
}
/** The claim's roll: 0 down to -FUND_LUCK.max. */
export function fundLuckRoll(held) {
  let n = 0; for (let k = Math.floor((+held || 0) / FUND_LUCK.per); k > 0 && n < FUND_LUCK.max; k--) if (randomInt(0, 100) < FUND_LUCK.odds) n++;
  return -n;
}
/** Reads for the claim: [lk one-shots, lk:v snapshot, this week's bets, last week's bets, this week's net, last week's net]. */
export const luckReads = (id, wk, prevWk) => [['HGET', 'lk', id], ['HGET', 'lk:v', id], ['HGET', 'rb:vol:' + wk, id], ['HGET', 'rb:vol:' + prevWk, id],
  ['HGET', 'rb:wk:' + wk, id], ['HGET', 'rb:wk:' + prevWk, id]];
/** Dollars bet since the last claim, from luckReads' answers (no snapshot yet = 0: counting starts at the first claim). */
export function playedSince(snap, cur, prev, wk, prevWk) {
  const [w, v] = String(snap || '').split('|');
  if (!w) return 0;
  if (w === wk) return Math.max(0, (+cur || 0) - (+v || 0));
  if (w === prevWk) return Math.max(0, (+prev || 0) - (+v || 0)) + (+cur || 0);
  return +cur || 0;
}
/** Net at the house games since the last claim (rb:wk, the same numbers rakeback pays from). Old snapshots without a net = 0
 *  (counting starts at the next claim). Negative = a down day. */
export function netSince(snap, cur, prev, wk, prevWk) {
  const [w, , n] = String(snap || '').split('|');
  if (!w || n === undefined || n === '') return 0;
  if (w === wk) return (+cur || 0) - (+n || 0);
  if (w === prevWk) return (+prev || 0) - (+n || 0) + (+cur || 0);
  return +cur || 0;
}
/** Bad day luck (Renato, Dec 13 2026: "bad day luck increase on next envelope"), HIDDEN like the dice: down $100/250/500/1k/2k+
 *  at the house games since the last claim = +1..+5 on the next envelope. ~$4 an envelope per point, so losing on purpose never pays. */
export const BAD_DAY = [100, 250, 500, 1000, 2000];
export const badDayLuck = net => BAD_DAY.filter(x => -net >= x).length;
export const snapCmd = (id, wk, cur, net) => ['HSET', 'lk:v', id, `${wk}|${+cur || 0}|${Math.round((+net || 0) * 100) / 100}`];
/** The luck players see for a claim: buffs + one-shots. list = activeBuffs() answer. */
export const shownLuck = (list, oneShot) => Math.max(LUCK_MIN, ((list && list.luck) || 0) + (+oneShot || 0));

/** A private (ephemeral) follow-up only the person who tapped/typed sees, sent after the reply (retries while Discord registers it). */
export function karmaNote(i, content) {
  if (!i || !i.token || !i.application_id) return;
  const url = `https://discord.com/api/v10/webhooks/${i.application_id}/${i.token}`;
  const go = (async () => { for (let k = 0; k < 4; k++) {
    await new Promise(ok => setTimeout(ok, k ? 1500 * k : 1200));
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content, flags: 64, allowed_mentions: { parse: [] } }) }).catch(() => null);
    if (r && r.ok) return;
  } })().catch(() => {});
  try { waitUntil(go); } catch (e) {}
}
