// Editing open Board trades (Dec 17 2026, Renato: "3 pair limit, if changing leverage has no issues we can do that, and do discord as well";
// mockup https://claude.ai/artifact/T5dcTPf9pepTLpvTonTZX8). Pairs (_pairs.js), table rides (_tables.js) and player rides (_ride.js) can:
//   - add chips (up to the $500 a trade cap). Price bets (pairs, tables) move the "in at" price so what the trade is worth now doesn't jump:
//     new amount a' = a + x and new entry e' with a' x (1 + lev x side x (e^(lp - e') - 1)) = worth now + x. Player rides keep their % per hand.
//   - take some off: that share closes now (a price bet's win share pays 95%, a loss is locked in), the rest keeps going; at least $5 stays in.
//   - change how much it moves (pairs + tables 2x-20x) or the share per hand (player rides 5-50%). A price bet keeps what it's worth now:
//     e' solved with the same equation at the new leverage, so only the rug price moves.
//   - set / change / clear take profit + stop loss.
// Free trades can't be edited (locked 7 days). Chips added count for the daily dividend only after DIV.late (24h), like a new ride: the
// trade keeps r.ad = [[time, amount], ...] for adds in the last 2 days (_dividend.js leaves them out).
// Writes are compare-and-set (CAS below): an edit only lands if the trade is still exactly what it read, else it's refused (chips back).
// Settles read the trade with TAKE (get + delete in one step), so a close always pays on the latest version. No Redis per hand.
export const EDIT = { min: 5, keep: 2 * 86400e3 };
// KEYS[1] hash, ARGV[1] field, ARGV[2] what we read, ARGV[3] the new value. 1 = written.
export const CAS = "if redis.call('HGET',KEYS[1],ARGV[1])==ARGV[2] then redis.call('HSET',KEYS[1],ARGV[1],ARGV[3]) return 1 end return 0";
// KEYS[1] hash, ARGV[1] field: the value (false when gone), deleted.
export const TAKE = "local v=redis.call('HGET',KEYS[1],ARGV[1]) if v then redis.call('HDEL',KEYS[1],ARGV[1]) end return v";
/** The rider of a pr:on field ('<rider>|<long>|<short>', or just '<rider>' for pairs opened before Dec 17 2026). */
export const riderOf = f => String(f).split('|')[0];
const r2 = n => Math.round(n * 100) / 100;
/** Adds still too fresh for the dividend at time `cut` (sum of amounts added after it). */
export const freshAdds = (r, cut) => (Array.isArray(r.ad) ? r.ad : []).reduce((t, [at, x]) => t + (+at > cut ? +x || 0 : 0), 0);
export const noteAdd = (r, x, now = Date.now()) => [...(Array.isArray(r.ad) ? r.ad : []).filter(([at]) => now - +at < EDIT.keep), [now, x]];
/** Parses an edit request: op add | take | lev | per | stop, x = chips, tp / sl (0 / '' = none). */
export function editOpts(b = {}) {
  const op = ['add', 'take', 'lev', 'per', 'stop'].includes(b.op) ? b.op : '';
  const n = v => Math.min(100000, Math.max(0, r2(+v || 0)));
  return { op, half: b.x === 'half' ? 1 : 0, x: r2(+b.x || 0), lev: +b.lev || 0, per: +b.per || 0, tp: n(b.tp), sl: n(b.sl) };
}
/** A price bet (pair or table ride) after an edit. r = { a, e, lev, tp, sl }, lp = log price now, side 1 = back / -1 = fade, L = default leverage,
 *  levs = allowed leverages, fee = cut of a win, hi = most a trade can hold, liq = the House Fund's liquidation level (part of a).
 *  Returns { r (new), cost (chips taken), pay (chips back), net (locked-in result of the share taken off), wager (that share's amount), err }. */
export function priceEdit(r, lp, side, o, { L, levs, fee, hi, liq }) {
  const lev = +r.lev || L, v = Math.max(0, r.a * (1 + lev * side * (Math.exp(lp - r.e) - 1)));
  if (!(v > r.a * liq)) return { err: 'This trade is about to be liquidated. Close it instead.' };
  const out = { r: { ...r }, cost: 0, pay: 0, net: 0, wager: 0 };
  if (o.op === 'add') {
    const x = o.x;
    if (!(x >= EDIT.min)) return { err: `Add at least $${EDIT.min}.` };
    if (r.a + x > hi + 0.001) return { err: `A trade holds $${hi} at most: you can add $${r2(Math.max(0, hi - r.a)).toFixed(2)}.` };
    const a2 = r2(r.a + x), k = 1 + ((v + x) / a2 - 1) / (lev * side);
    if (!(k > 0)) return { err: "That doesn't work at this price. Try a different amount." };
    Object.assign(out.r, { a: a2, e: lp - Math.log(k) }); out.cost = x; out.add = x;
    return out;
  }
  if (o.op === 'take') {
    const y = o.half ? r2(v / 2) : Math.min(o.x, r2(v));
    if (!(y > 0)) return { err: 'Pick how much to take off.' };
    const f = Math.min(1, y / v), a2 = r2(r.a * (1 - f));
    if (f < 0.999 && a2 < EDIT.min) return { err: `Keep at least $${EDIT.min} in, or close it.` };
    if (f >= 0.999) return { err: 'That is all of it: use Close.' };
    const part = r2(r.a - a2), gain = y - part, pay = r2(gain > 0 ? part + gain * (1 - fee) : y);
    Object.assign(out.r, { a: a2 }); out.pay = pay; out.net = r2(pay - part); out.wager = part;
    return out;
  }
  if (o.op === 'lev') {
    if (!levs.includes(o.lev)) return { err: 'Pick how much it moves.' };
    if (o.lev === lev) return { err: `It already moves ${lev}x.` };
    const k = 1 + (v / r.a - 1) / (o.lev * side);
    if (!(k > 0.01)) return { err: 'That would liquidate it right away. Pick less.' };
    Object.assign(out.r, { e: lp - Math.log(k) });
    if (o.lev === L) delete out.r.lev; else out.r.lev = o.lev;
    return out;
  }
  if (o.op === 'stop') { if (o.tp) out.r.tp = o.tp; else delete out.r.tp; if (o.sl) out.r.sl = o.sl; else delete out.r.sl; return out; }
  return { err: 'Nothing to change.' };
}

// ---------- Discord: the same edits under a private trade view (pairs _board.js, tables _tables.js, player rides _ride.js) ----------
// Row of buttons '<pre>:ed:<key>:<op>:<x>' (+$25, +$100, take half off) + '<pre>:edm:<key>' (Change… opens a box with moves / per hand + TP / SL,
// sent back as '<pre>:eds:<key>'). key = '<long>:<short>' for pairs, the table key, or the player id.
const dbtn = (id, label, style = 2) => ({ type: 2, style, label, custom_id: id });
export function editRow(pre, key) {
  return { type: 1, components: [dbtn(`${pre}:ed:${key}:add:25`, '+$25', 3), dbtn(`${pre}:ed:${key}:add:100`, '+$100', 3), dbtn(`${pre}:ed:${key}:take:half`, 'Take half off'), dbtn(`${pre}:edm:${key}`, 'Change…', 1)] };
}
/** The Change… box. r = the trade, kind 'price' (pairs, tables: moves) | 'ride' (per hand). */
export function editModal(pre, key, r, kind, title) {
  const box = (id, label, value, ph) => ({ type: 1, components: [{ type: 4, custom_id: id, label, style: 1, max_length: 8, required: false, value: value ? String(value) : '', placeholder: ph }] });
  const lev = kind === 'price' ? box('lev', 'Moves: 2, 5, 10 or 20 (x the price)', +r.lev || 5, '5')
    : box('per', 'Share per hand: 5, 10, 20 or 50 (%)', Math.round((r.p || 0) / (r.a || 1) * 100), '10');
  return { type: 9, data: { custom_id: `${pre}:eds:${key}`, title: String(title).slice(0, 45), components: [lev,
    box('tp', 'Take profit at +$ (empty = none)', r.tp || '', 'none'), box('sl', 'Stop loss at -$ (empty = none)', r.sl || '', 'none')] } };
}
/** The fields of a sent box: { lev, per, tp, sl } (strings). */
export function boxFields(components) {
  const o = {}; for (const row of components || []) for (const c of row.components || []) o[c.custom_id] = String(c.value || '').replace(/[$,%x\s]/gi, '');
  return o;
}
/** Splits '<pre>:<act>:<key...>:<op>:<x>' (ed) or '<pre>:<act>:<key...>' (edm / eds). */
export function editId(customId) {
  const p = String(customId).split(':'), act = p[1];
  if (act === 'ed') return { act, key: p.slice(2, -2).join(':'), op: p[p.length - 2], x: p[p.length - 1] };
  return { act, key: p.slice(2).join(':') };
}
/** Runs a sent Change… box through fn(op opts) = the trade's edit: moves / per hand first (when changed), then TP / SL (when changed). */
export async function applyBox(f, r, fn) {
  const msgs = [];
  if (f.lev && +f.lev !== (+r.lev || 5)) { const x = await fn(editOpts({ op: 'lev', lev: +f.lev })); if (x.err) return x; msgs.push(x.msg); }
  if (f.per && +f.per !== Math.round((r.p || 0) / (r.a || 1) * 100)) { const x = await fn(editOpts({ op: 'per', per: +f.per })); if (x.err) return x; msgs.push(x.msg); }
  const tp = +f.tp || 0, sl = +f.sl || 0;
  if (tp !== (+r.tp || 0) || sl !== (+r.sl || 0)) { const x = await fn(editOpts({ op: 'stop', tp, sl })); if (x.err) return { err: [...msgs, x.err].join(' ') }; msgs.push(x.msg); }
  return { ok: true, msg: msgs.join(' ') || 'Nothing changed.' };
}
