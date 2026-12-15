// Free ride coupons (Dec 15 2026, Renato).
//   - Everyone gets ONE free ride a week from Thursday payday (rd:free:<payday> = set of who used it; RIDE.free $25), see _ride.js.
//   - EXTRA coupons come from the owner desk (/desk, _desk.js): hash cp, field = player id, value = JSON list [{ c: id, a: $ amount, x: use-by ms, w: reason }].
// A free ride (player back or pair, never tables) uses the weekly one first, then the extra coupon that runs out soonest.
// Same rules either way: profit only, locked, pays out after 7 days. A free ride that never moved gives its coupon back.
import { kv } from './_blackjack.js';

const live = (raw, now = Date.now()) => { try { return (JSON.parse(raw) || []).filter(c => c && +c.x > now && +c.a > 0).sort((a, b) => a.x - b.x); } catch (e) { return []; } };
export const extrasFrom = raw => live(raw);
/** What a player's next free ride is worth: weekly unused -> weeklyAmt, else the soonest-ending extra coupon. { amt, n (how many free rides waiting) } */
export function nextFree(weeklyUsed, extrasRaw, weeklyAmt) {
  const ex = live(extrasRaw), n = (+weeklyUsed ? 0 : 1) + ex.length;
  return { amt: +weeklyUsed ? (ex[0] ? ex[0].a : 0) : weeklyAmt, n };
}
/** Uses one free ride: { a, fw } (the weekly one) or { a, cp } (an extra coupon), or null when none is left. */
export async function takeCoupon(id, fw, weeklyAmt) {
  const [got] = await kv(['SADD', fw, id], ['EXPIRE', fw, 14 * 86400]);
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
