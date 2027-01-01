// Free ride coupons (Dec 15 2026, Renato).
//   - Everyone always has ONE free ride (Jan 1 2027, Renato: was one a week from Thursday payday). rd:free:open = set of who has it out
//     right now (RIDE.free $25); it comes back the moment that ride / pair / team ride closes, however it closed (freeBack).
//   - EXTRA coupons come from the owner desk (/desk, _desk.js): hash cp, field = player id, value = JSON list [{ c: id, a: $ amount, x: use-by ms, w: reason }].
// A free ride (player back or pair, never tables) uses the weekly one first, then the extra coupon that runs out soonest.
// Same rules either way: profit only, locked, pays out after 7 days. A desk coupon that never moved comes back; the standing one always does.
import { kv } from './_blackjack.js';

export const FREE_KEY = 'rd:free:open';
/** Commands that hand the standing free ride back when a trade that used it ends (r.fw = the key it came from; old weekly keys too). */
export const freeBack = (id, r) => r && r.f && !r.cp ? [['SREM', FREE_KEY, id], ...(r.fw && r.fw !== FREE_KEY ? [['SREM', r.fw, id]] : [])] : [];

const live = (raw, now = Date.now()) => { try { return (JSON.parse(raw) || []).filter(c => c && +c.x > now && +c.a > 0).sort((a, b) => a.x - b.x); } catch (e) { return []; } };
export const extrasFrom = raw => live(raw);
/** What a player's next free ride is worth: weekly unused -> weeklyAmt, else the soonest-ending extra coupon. { amt, n (how many free rides waiting) } */
export function nextFree(weeklyUsed, extrasRaw, weeklyAmt) {
  const ex = live(extrasRaw), n = (+weeklyUsed ? 0 : 1) + ex.length;
  return { amt: +weeklyUsed ? (ex[0] ? ex[0].a : 0) : weeklyAmt, n };
}
/** Uses one free ride: { a, fw } (the weekly one) or { a, cp } (an extra coupon), or null when none is left. */
export async function takeCoupon(id, fw, weeklyAmt) {
  const [got] = await kv(['SADD', fw, id], ['EXPIRE', fw, 60 * 86400]);   // safety net only: every free trade closes within 7 days
  if (+got) return { a: weeklyAmt, fw };
  const [raw] = await kv(['HGET', 'cp', id]);
  const ex = live(raw);
  if (!ex.length) return null;
  const c = ex.shift();
  await kv(ex.length ? ['HSET', 'cp', id, JSON.stringify(ex)] : ['HDEL', 'cp', id]);
  return { a: c.a, cp: c };
}
/** Gives a coupon back (a free ride that never moved). r = the ride/pair record ({ fw } or { cp }). */
export async function giveBack(id, r, fallbackKey) {
  if (r.cp) { const [raw] = await kv(['HGET', 'cp', id]); return kv(['HSET', 'cp', id, JSON.stringify([...live(raw), r.cp])]); }
  return kv(['SREM', r.fw || fallbackKey, id]);
}
/** Adds extra coupons (the desk). ids = player ids, c = { c, a, x, w }, cnt = how many each. */
export async function addCoupons(ids, c, cnt = 1) {
  if (!ids.length) return;
  const raws = await kv(...ids.map(id => ['HGET', 'cp', id]));
  await kv(...ids.map((id, i) => ['HSET', 'cp', id, JSON.stringify([...live(raws[i]), ...Array.from({ length: cnt }, (_, k) => ({ ...c, c: c.c + '.' + k }))])]));
}
/** Takes back the UNUSED coupons of one desk gift (coupon ids start with gid). Returns how many came back. */
export async function revokeCoupons(ids, gid) {
  if (!ids.length) return 0;
  const raws = await kv(...ids.map(id => ['HGET', 'cp', id]));
  let n = 0; const cmds = [];
  ids.forEach((id, i) => { const ex = live(raws[i]), keep = ex.filter(c => !String(c.c).startsWith(gid + '.')); n += ex.length - keep.length;
    if (keep.length !== ex.length) cmds.push(keep.length ? ['HSET', 'cp', id, JSON.stringify(keep)] : ['HDEL', 'cp', id]); });
  if (cmds.length) await kv(...cmds);
  return n;
}
