// The Desk (/desk, Dec 15 2026, Renato's pick from mockup https://claude.ai/artifact/K92RZEwykqgxWziAxEnXf2, cosmetics part cut by him):
// OWNER-ONLY page to hand out free ride coupons, chips and luck to players or groups, with an optional #casino post (no pings) and a log with Undo.
//   GET  /api/desk  -> { players, groups, log, cfg } (403 for anyone but the owner)
//   POST /api/desk  { a: 'give', kind: 'coupon'|'chips'|'luck', ids:[] | grp, amt, cnt, days, chips, luck, why, post } | { a: 'undo', g: <gift id> }
// Coupons = extra free rides (cp hash, _coupons.js) on top of the weekly one, same rules. Chips = NEW chips, booked as 'staff gift' in hs:wk / hs:all
// (not a house game or team perk, so not in the Players vs the House score, rakeback or titles). Luck = one-shot shown luck (lk hash), used up at the next claim.
// Undo: coupons not used yet come back, chips come back only up to what the player still has, luck only while it's still unused.
// Log = dk:log (last 50 gifts, JSON), gift ids 'g<ms>'.
import { kv, money, weekKey, sheetNames } from './_blackjack.js';
import { postCasino } from './_rewards.js';
import { addCoupons, revokeCoupons } from './_coupons.js';

export const OWNER = '147939795400654848';   // Renato (same id as RENATO in _poker.js)
const DESK = { coupons: [25, 50, 100], cnt: [1, 2, 3], days: [3, 7, 14], chipsMax: 5000, luck: [1, 2, 3, 5], logKeep: 50, week: 7 * 86400e3 };
const r2 = n => Math.round(n * 100) / 100;
const obj = a => { const o = {}; for (let k = 0; k + 1 < (a || []).length; k += 2) o[a[k]] = a[k + 1]; return o; };
const clean = s => String(s || '').replace(/[<>@*_~`|\\]/g, '').trim().slice(0, 40);
// take back up to n from a hash field, never below 0: returns how much came back
const TAKE = "local v=tonumber(redis.call('HGET',KEYS[1],ARGV[1]) or '0') local n=tonumber(ARGV[2]) if v<n then n=v end if n<=0 then return '0' end redis.call('HINCRBYFLOAT',KEYS[1],ARGV[1],-n) return tostring(n)";
const TAKE_INT = "local v=tonumber(redis.call('HGET',KEYS[1],ARGV[1]) or '0') local n=tonumber(ARGV[2]) if v<n then n=v end if n<=0 then return 0 end redis.call('HINCRBY',KEYS[1],ARGV[1],-n) return n";

/** Everyone who has casino chips, with balance + last $5+ hand. sh = sheet copy (names + last poker night). */
async function roster(sh) {
  const [names, bal, last] = await kv(['HGETALL', 'bj:name'], ['HGETALL', 'bj:bal'], ['HGETALL', 'sk:t']);
  const N = obj(names), B = obj(bal), T = obj(last), sn = sheetNames(sh);
  const players = Object.keys({ ...N, ...B }).map(id => ({ id, n: clean(sn[id] || N[id] || 'Someone'), b: r2(+B[id] || 0), t: +T[id] || 0 }))
    .sort((a, b) => (b.t - a.t) || a.n.localeCompare(b.n));
  const now = Date.now(), recs = (sh && sh.recs) || [], lastKey = recs.map(r => r.key).sort().pop();
  const night = new Set(lastKey ? recs.filter(r => r.key === lastKey).map(r => sh.ids && sh.ids[r.player]).filter(Boolean) : []);
  const groups = [
    { k: 'all', n: 'Everyone', s: 'every casino player', ids: players.map(p => p.id) },
    { k: 'wk', n: 'Played this week', s: 'a hand in the last 7 days', ids: players.filter(p => now - p.t < DESK.week).map(p => p.id) },
    { k: 'away', n: "Haven't played in 7+ days", s: 'played before, not this week', ids: players.filter(p => p.t && now - p.t >= DESK.week).map(p => p.id) },
    { k: 'broke', n: 'Under $250', s: 'running low', ids: players.filter(p => p.b < 250).map(p => p.id) },
    { k: 'night', n: 'Came to the last poker night', s: lastKey ? 'from the sheet' : 'sheet not loaded', ids: players.filter(p => night.has(p.id)).map(p => p.id) },
  ];
  return { players, groups };
}
const readLog = async () => { const [raw] = await kv(['LRANGE', 'dk:log', 0, DESK.logKeep - 1]); return (raw || []).map(x => { try { return JSON.parse(x); } catch (e) { return null; } }).filter(Boolean); };
const what = g => g.kind === 'coupon' ? `${g.cnt > 1 ? g.cnt + ' × ' : ''}free ${money(g.amt).replace('.00', '')} ride` : g.kind === 'chips' ? money(g.chips) : `+${g.luck} luck`;
const GROUP_WORDS = { all: 'plays here', wk: 'played this week', away: "hasn't played in a week", broke: 'is under $250', night: 'came to the last poker night' };

function postText(g, names) {
  const who = g.grp ? `Everyone who ${GROUP_WORDS[g.grp]}` : names.length <= 6 ? names.map(n => `**${n}**`).join(', ') : `${names.length} players`;
  const line = g.kind === 'coupon' ? `🎟 ${who} got a free ${money(g.amt).replace('.00', '')} ride${g.cnt > 1 ? ` (x${g.cnt})` : ''} on the house. Use it on the Board within ${g.days} days: <https://www.thepoker.study/board>`
    : g.kind === 'chips' ? `💰 ${who} got ${money(g.chips)} from the house.`
    : `🍀 ${who} got a little luck from the house. Open your next envelope.`;
  return line + (g.why ? `\n*${g.why}*` : '');
}

async function give(b, sh) {
  const kind = ['coupon', 'chips', 'luck'].includes(b.kind) ? b.kind : null;
  if (!kind) return { err: 'Pick what to give.' };
  const R = await roster(sh), byId = new Map(R.players.map(p => [p.id, p]));
  const grp = b.grp ? R.groups.find(x => x.k === b.grp) : null;
  const ids = [...new Set(grp ? grp.ids : (Array.isArray(b.ids) ? b.ids : []).map(String))].filter(id => byId.has(id)).slice(0, 500);
  if (!ids.length) return { err: 'Nobody picked.' };
  const g = { g: 'g' + Date.now(), kind, at: Date.now(), ids, why: clean(b.why).slice(0, 80) || '', ...(grp ? { grp: grp.k, gn: grp.n } : {}) };
  const names = ids.map(id => byId.get(id).n);
  if (kind === 'coupon') {
    g.amt = DESK.coupons.includes(+b.amt) ? +b.amt : 25; g.cnt = DESK.cnt.includes(+b.cnt) ? +b.cnt : 1; g.days = DESK.days.includes(+b.days) ? +b.days : 7;
    await addCoupons(ids, { c: g.g, a: g.amt, x: Date.now() + g.days * 86400e3, w: g.why }, g.cnt);
  } else if (kind === 'chips') {
    g.chips = r2(Math.min(DESK.chipsMax, Math.max(0, +b.chips || 0)));
    if (!(g.chips >= 1)) return { err: 'Pick an amount.' };
    const tot = r2(g.chips * ids.length), wk = weekKey();
    await kv(...ids.map(id => ['HINCRBYFLOAT', 'bj:bal', id, g.chips]), ['HINCRBYFLOAT', 'hs:wk:' + wk, 'staff gift', -tot], ['EXPIRE', 'hs:wk:' + wk, 120 * 86400], ['HINCRBYFLOAT', 'hs:all', 'staff gift', -tot]);
  } else {
    g.luck = DESK.luck.includes(+b.luck) ? +b.luck : 1;
    await kv(...ids.map(id => ['HINCRBY', 'lk', id, g.luck]));
  }
  g.label = `${what(g)} → ${grp ? `${grp.n} (${ids.length})` : names.length <= 3 ? names.join(', ') : ids.length + ' players'}`;
  await kv(['LPUSH', 'dk:log', JSON.stringify(g)], ['LTRIM', 'dk:log', 0, DESK.logKeep - 1]);
  if (b.post) await postCasino({ content: postText(g, names).slice(0, 1990), allowed_mentions: { parse: [] } }).catch(e => console.error('desk post', e));
  return { ok: true, n: ids.length, label: g.label };
}

async function undo(gid) {
  const log = await readLog(), i = log.findIndex(x => x.g === gid);
  if (i < 0) return { err: 'Not in the log.' };
  const g = log[i];
  if (g.u) return { err: 'Already undone.' };
  let back = 0;
  if (g.kind === 'coupon') back = await revokeCoupons(g.ids, g.g);
  else if (g.kind === 'chips') {
    const got = await kv(...g.ids.map(id => ['EVAL', TAKE, 1, 'bj:bal', id, g.chips]));
    back = r2(got.reduce((t, x) => t + (+x || 0), 0));
    const wk = weekKey();
    if (back) await kv(['HINCRBYFLOAT', 'hs:wk:' + wk, 'staff gift', back], ['HINCRBYFLOAT', 'hs:all', 'staff gift', back]);
  } else {
    const got = await kv(...g.ids.map(id => ['EVAL', TAKE_INT, 1, 'lk', id, g.luck]));
    back = got.reduce((t, x) => t + (+x || 0), 0);
  }
  g.u = Date.now(); g.back = back;
  await kv(['LSET', 'dk:log', i, JSON.stringify(g)]);
  return { ok: true, back, kind: g.kind };
}

/** Entry from _casino.js casinoWeb. me = signed-in player (or null), sheet() = cached sheet loader, out = JSON helper. */
export async function deskWeb(req, me, sheet, out) {
  if (!me) return out({ err: 'Sign in first.', signedOut: true }, 401);
  if (me.id !== OWNER) return out({ err: 'This page is only for the owner.' }, 403);
  const sh = sheet ? await sheet().catch(() => null) : null;
  if (req.method === 'GET') {
    const [R, log] = await Promise.all([roster(sh), readLog()]);
    return out({ ...R, log, cfg: DESK });
  }
  if (req.method !== 'POST') return out({ err: 'Method not allowed.' }, 405);
  const o = req.headers.get('origin');
  if (o && new URL(o).host !== (req.headers.get('x-forwarded-host') || new URL(req.url).host)) return out({ err: 'Wrong site.' }, 403);
  const b = await req.json().catch(() => ({}));
  const r = b.a === 'give' ? await give(b, sh) : b.a === 'undo' ? await undo(String(b.g || '')) : { err: 'Unknown action.' };
  if (r.err) return out(r, 400);
  return out({ ...r, log: await readLog() });
}
