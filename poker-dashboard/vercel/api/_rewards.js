// Casino chips for real poker nights. Runs after each save on the entry page (it calls /api/roles, which calls this).
// Everything is worked out again from the whole sheet each time and compared with what was already paid (rw:paid),
// so a night pays once, and fixing a result and saving again pays (or takes back) only the difference.
// After paying, a plain-text note lists who got what in the #casino channel on Discord.
// Only nights from REWARDS_START on count; older nights never pay. Chips go to the Discord ID on the Members tab
// (RSVP chips go straight to whoever reacted on the invite, Members tab or not).
//
// Per night (amounts in R below):
//   RSVP            reacted to the /game invite for that night
//   Showed up       reacted AND played
//   1st / 2nd / 3rd cash games by net, tournaments by cash out; only players who finished up or cashed; ties both get it
//   Bad beat        the night's biggest loser: 20% of the real loss back, up to $100 (on top of consolation)
//   Consolation     everyone who lost money that night
//   PKO bounties    1 chip per $1 of bounty money won (notes "PKO bounties $X"; ~ $10 per knockout at a $40 buy-in)
//   Heater          once per streak, when someone has finished up 3 nights in a row
//   Cold streak     once per streak, when someone has finished down 3 nights in a row
//   Comeback        finished up the night after finishing down
//   Giant killer    finished up and ahead of the quarter leader (leader going into that night)
//   Rebuy grit      bought in 2+ times and still finished up
//   Bring a friend  a first-time player whose note says "brought by <name>" pays <name>
// Per finished quarter (paid when the first night of the next quarter is saved):
//   Quarter champ   top net of the quarter
//   Most improved   biggest jump in net from the quarter before (played both)
import { kv, FEED_KEEP, flowCmds } from './_blackjack.js';
import { parseCSV } from '../recap-core.js';
import { dc, latestInvite, readReacts, limitInfo, noteLimit } from './_tourney.js';
import { BUFFS, FULL } from './_buffs.js';

export const REWARDS_START = '2026-11-13';   // nights on or after this date pay chips
export const R = { rsvp: 25, showed: 50, places: [200, 100, 50], badBeatPct: 0.2, badBeatMax: 100, consolation: 20,
  pkoPerDollar: 1, heater: 100, cold: 50, comeback: 50, giant: 50, grit: 75, friend: 50, champ: 1000, improved: 500 };
const LABEL = { rsvp: 'RSVP', showed: 'showed up', p1: '1st place', p2: '2nd place', p3: '3rd place', bad: 'bad beat insurance',
  cons: 'consolation', pko: 'PKO bounties', heater: 'Heater', cold: 'cold streak insurance', comeback: 'Comeback', giant: 'Giant killer', grit: 'Rebuy grit',
  friend: 'Bring a friend', champ: 'quarter champion', improved: 'most improved' };
const pct = k => `+${BUFFS[k].luck} luck`;   // Dec 9 2026: buffs give luck (better /daily envelopes, _luck.js)
/** What the casino lobby ("Earn chips at poker night") and /earn list, in four groups. */
export const REWARD_LIST = [
  ['Every night', [['RSVP to the invite', R.rsvp], ['RSVP and play', R.showed], ['1st place', R.places[0]], ['2nd place', R.places[1]], ['3rd place', R.places[2]],
    ['Lost money', R.consolation], ['Biggest loser', `+${R.badBeatPct * 100}% back`]]],
  ['Special', [['PKO bounties', '$1 per $1'], ['Comeback (up after a down night)', R.comeback], ['Giant killer (beat the leader)', R.giant],
    ['Rebuy grit (rebought, finished up)', R.grit], ['Bring a friend', R.friend]]],
  ['Streaks + quarter', [['Heater (3 up in a row)', R.heater], ['Cold streak (3 down)', R.cold], ['Quarter champ', R.champ], ['Most improved', R.improved]]],
  // buffs (api/_buffs.js): luck on /daily for a while, they add up (Renato asked for them in this list, Nov 27 2026)
  ['Daily buffs (luck on /daily for a while)', [['RSVP (until game night)', pct('rsvp')], ['Showed up (14 days)', pct('show')], ['Regular, last 3 nights (21 days)', pct('reg')],
    ['Comeback Kid, missed 3+ (3 days)', pct('back')], ['Plus One, brought someone new (28 days)', pct('plus')],
    [`Full House, ${FULL}+ players (14 days)`, pct('full')], ['Team Spirit, players beat the house (1 week)', pct('team')],
    ["Jackpot round, someone else hit the jackpot (to tomorrow's reset)", pct('jp')], ["Headliner, won the Game of the Week (next week)", pct('head')],
    ["Event player, 10+ hands in the week's event (to Monday)", pct('ev')]]],
].map(([group, items]) => ({ group, items: items.map(([what, amt]) => ({ what, amt: typeof amt === 'number' ? '$' + amt.toLocaleString('en-US') : amt })) }));
const r2 = n => Math.round(n * 100) / 100;
const money = s => { const n = parseFloat(String(s).replace(/[$,\s]/g, '')); return isNaN(n) ? 0 : n; };

/** Rows from the Input CSV with what the rewards need: night, player, net, cash out, PKO bounty money. */
export function nightRows(csv) {
  const [head, ...body] = parseCSV(String(csv || '').trim());
  if (!head) return [];
  const ix = n => head.findIndex(h => h.trim() === n);
  const c = { date: ix('Event_Date'), type: ix('Game_Type'), player: ix('Player_Name'), cin: ix('Cash_In'), buys: ix('Buy_In'), cout: ix('Cash_Out'), notes: ix('Notes'), q: ix('Quarter') };
  return body.filter(r => /^\d+\/\d+\/\d{4}$/.test((r[c.date] || '').trim()) && (r[c.player] || '').trim()).map(r => {
    const [m, d, y] = r[c.date].trim().split('/').map(Number);
    const key = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`, type = (r[c.type] || '').trim() || 'Cash';
    const cin = money(r[c.cin]), cout = money(r[c.cout]), pko = ((r[c.notes] || '').match(/PKO bounties \$([\d.,]+)/) || [])[1];
    const by = ((r[c.notes] || '').match(/brought by ([^,;.()]+)/i) || [])[1];
    return { key, night: key + '|' + type, type, player: r[c.player].trim(), cin, cout, net: r2(cout - cin), pko: pko ? money(pko) : 0,
      buys: c.buys < 0 ? 1 : (parseInt(r[c.buys], 10) || 1), broughtBy: by ? by.trim() : '',
      quarter: (r[c.q] || '').trim() || `Q${Math.floor((m - 1) / 3) + 1} ${y}` };
  }).sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
}

/** Everything owed, as { 'what|who': { who, whoType: 'name'|'id', why, amt, night } }. rsvps = { night: [discordIds] }. */
export function owed(rows, rsvps = {}, ids = {}, start = REWARDS_START) {
  const out = {}, add = (night, why, who, amt, whoType = 'name') => { if (amt) out[`${night}|${why}|${who}`] = { night, why, who, whoType, amt: r2(amt) }; };
  const nights = {}; rows.forEach(r => (nights[r.night] ||= []).push(r));
  for (const [night, list] of Object.entries(nights)) {
    if (night.split('|')[0] < start) continue;
    // places
    const tourney = list[0].type === 'Tournament';
    const ranked = list.filter(r => r.net > 0 || (tourney && r.cout > 0)).sort((a, b) => tourney ? (b.cout - a.cout) || (b.net - a.net) : b.net - a.net);
    let place = 0;
    ranked.forEach((r, k) => {
      const prev = ranked[k - 1], tied = prev && (tourney ? prev.cout === r.cout && prev.net === r.net : prev.net === r.net);
      if (!tied) place = k;
      if (place < 3) add(night, 'p' + (place + 1), r.player, R.places[place]);
    });
    // bad beat + consolation
    const losers = list.filter(r => r.net < 0), worst = losers.length ? Math.min(...losers.map(r => r.net)) : 0;
    losers.forEach(r => { add(night, 'cons', r.player, R.consolation); if (r.net === worst) add(night, 'bad', r.player, Math.min(R.badBeatMax, -r.net * R.badBeatPct)); });
    // PKO
    list.forEach(r => r.pko > 0 && add(night, 'pko', r.player, r.pko * R.pkoPerDollar));
    // Rebuy grit
    list.forEach(r => r.buys >= 2 && r.net > 0 && add(night, 'grit', r.player, R.grit));
    // Giant killer: the quarter leader going into tonight (net over earlier nights of the same quarter)
    const q = list[0].quarter, sofar = {};
    rows.forEach(r => { if (r.quarter === q && r.night < night) sofar[r.player] = (sofar[r.player] || 0) + r.net; });
    const lead = Math.max(0, ...Object.values(sofar)), leaders = Object.keys(sofar).filter(p => lead > 0 && sofar[p] === lead);
    const leaderNet = Math.max(-Infinity, ...list.filter(r => leaders.includes(r.player)).map(r => r.net));
    if (leaderNet > -Infinity) list.forEach(r => !leaders.includes(r.player) && r.net > 0 && r.net > leaderNet && add(night, 'giant', r.player, R.giant));
    // Bring a friend: the new player's first night ever, note "brought by Name"
    const known = new Set(rows.filter(r => r.night < night).map(r => r.player.toLowerCase()));
    const byName = {}; rows.forEach(r => { byName[r.player.toLowerCase()] = r.player; });
    const friends = {};
    list.forEach(r => { const host = byName[r.broughtBy.toLowerCase()]; if (r.broughtBy && !known.has(r.player.toLowerCase()) && host && host !== r.player) friends[host] = (friends[host] || 0) + 1; });
    Object.entries(friends).forEach(([host, n]) => add(night, 'friend', host, R.friend * n));
    // RSVP + showed up (reactors are Discord IDs)
    const played = new Set(list.map(r => ids[r.player]).filter(Boolean));
    (rsvps[night] || []).forEach(id => { add(night, 'rsvp', id, R.rsvp, 'id'); if (played.has(id)) add(night, 'showed', id, R.showed, 'id'); });
  }
  // Heater (3 up in a row) and cold streak (3 down in a row): once per streak, keyed by the streak's first night.
  // Comeback: up the night after a down night.
  const byPlayer = {}; rows.forEach(r => (byPlayer[r.player] ||= []).push(r));
  for (const [p, g] of Object.entries(byPlayer)) {
    let up = [], down = [];
    g.forEach((r, k) => {
      up = r.net > 0 ? [...up, r] : []; down = r.net < 0 ? [...down, r] : [];
      if (up.length === 3 && up[2].key >= start) add(up[0].night, 'heater', p, R.heater);
      if (down.length === 3 && down[2].key >= start) add(down[0].night, 'cold', p, R.cold);
      if (k && r.net > 0 && g[k - 1].net < 0 && r.key >= start) add(r.night, 'comeback', p, R.comeback);
    });
  }
  // finished quarters: paid when the next quarter's first night is saved (only quarters that end after REWARDS_START)
  const qs = {}; rows.forEach(r => (qs[r.quarter] ||= []).push(r));
  const qKey = q => { const [n, y] = q.split(' '); return +y * 10 + +n.slice(1); };
  const order = Object.keys(qs).sort((a, b) => qKey(a) - qKey(b));
  order.forEach((q, k) => {
    const next = order[k + 1];
    if (!next || qs[next][0].key < start) return;
    const tot = {}; qs[q].forEach(r => tot[r.player] = (tot[r.player] || 0) + r.net);
    const best = Math.max(...Object.values(tot));
    if (best > 0) Object.entries(tot).filter(([, v]) => v === best).forEach(([p]) => add('Q:' + q, 'champ', p, R.champ));
    // most improved: biggest rise from the quarter before, among players in both
    const prev = order[k - 1];
    if (prev) {
      const was = {}; qs[prev].forEach(r => { was[r.player] = (was[r.player] || 0) + r.net; });
      const jump = Object.fromEntries(Object.keys(tot).filter(p => p in was).map(p => [p, r2(tot[p] - was[p])]));
      const top = Math.max(0, ...Object.values(jump));
      if (top > 0) Object.entries(jump).filter(([, v]) => v === top).forEach(([p]) => add('Q:' + q, 'improved', p, R.improved));
    }
  });
  return out;
}

/** Saves who reacted on the latest invite as the RSVP list of the night it was for (once per night). */
async function captureRsvp(rows, idsByName) {
  const token = process.env.DISCORD_BOT_TOKEN;
  if (!token) return null;
  const me = await dc('/users/@me');
  if (!me) return null;
  const msg = await latestInvite(me.id);
  if (!msg) return null;
  const [used] = await kv(['GET', 'rw:invite:' + msg.id]);
  if (used) return { night: used, msg: msg.id };
  // the invite belongs to the newest night dated from 1 day before it was posted to 10 days after
  const posted = new Date(msg.timestamp), day = 864e5, iso = t => new Date(t).toISOString().slice(0, 10);
  const lo = iso(posted - day), hi = iso(+posted + 10 * day);
  const night = [...new Set(rows.filter(r => r.key >= lo && r.key <= hi && r.key >= REWARDS_START).map(r => r.night))].sort().pop();
  if (!night) return null;
  const [have] = await kv(['GET', 'rw:rsvp:' + night]);
  if (have) return { night, msg: msg.id };
  const names = Object.fromEntries(Object.entries(idsByName).map(([n, id]) => [id, n]));
  const got = await readReacts(msg.channel_id, msg.id, names);
  if (got.error) return null;
  const list = got.lists[0];
  await kv(['SET', 'rw:rsvp:' + night, JSON.stringify(list.map(u => u.id))], ['SET', 'rw:invite:' + msg.id, night],
    ...list.map(u => ['HSETNX', 'bj:name', u.id, u.name]));
  return { night, msg: msg.id };
}

// ---------- the #casino channel note ----------
const API = 'https://discord.com/api/v10';
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** "Nov 15 tournament", "Nov 20 cash game" or "Q4 2026" from a payout's night key. */
export function nightLabel(night) {
  if (night.startsWith('Q:')) return night.slice(2);
  const [date, type] = night.split('|'), [, m, d] = date.split('-').map(Number);
  return `${MON[m - 1]} ${d} ${type === 'Tournament' ? 'tournament' : 'cash game'}`;
}
/** The plain-text message: one line per player, biggest payout first. Mentions show names without pinging anyone. */
export function casinoText(people, nights) {
  const ns = [...new Set(nights)].sort().map(nightLabel);
  const head = `🎰 **Poker night chips** · ${ns.join(', ')}`;
  const $ = n => (n < 0 ? '-' : '+') + '$' + Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 });
  const lines = [...people].sort((a, b) => b.total - a.total).map(p => {
    const by = new Map();   // same reason twice (two nights) shows once, as "×2"
    p.lines.forEach(l => { const m = l.match(/^(.*) ([+-][\d.]+)$/); const k = m ? m[1] : l, v = m ? +m[2] : 0, x = by.get(k) || { n: 0, v: 0 }; by.set(k, { n: x.n + 1, v: r2(x.v + v) }); });
    return `<@${p.id}> **${$(p.total)}** · ${[...by].filter(([, x]) => x.v).map(([k, x]) => `${k}${x.n > 1 ? ' ×' + x.n : ''} ${$(x.v)}`).join(', ')}`;
  });
  let text = [head, ...lines, '-# Spend them at /blackjack, /freebet, /uth, /threecard, /baccarat, /roulette or thepoker.study/casino'].join('\n');
  if (text.length > 1990) text = text.slice(0, 1985) + '…';
  return text;
}
/** Finds the #casino text channel (remembered in rw:chan) and posts the note there. Returns where it went, or why not. */
const postToCasino = (people, nights) => postCasino({ content: casinoText(people, nights), allowed_mentions: { parse: [] } });
/** Posts a Discord message body ({ content, embeds, allowed_mentions }) in #casino. Also used by the lottery draw. */
export const postCasino = payload => postChannel(payload, 'casino');
const CHANS = { casino: { name: 'casino', key: 'rw:chan', test: n => /^casino$/i.test(n) },
  table: { name: 'the-table', key: 'rw:tchan', test: n => /^the-table$/i.test(n) } };
/** GET from Discord as the bot; on a 429 waits the few seconds Discord asks for and tries again (Dec 5 2026: a busy roles run
 *  got "no #the-table channel found" from a refused channel list), and keeps the reason (/api/invite?why=1). null if it fails. */
async function botGet(path) {
  const H = { Authorization: `Bot ${process.env.DISCORD_BOT_TOKEN}` };
  for (let t = 0; t < 3; t++) {
    const r = await fetch(API + path, { headers: H }).catch(() => null);
    if (!r) return null;
    if (r.status === 429) {
      const why = await limitInfo(r, path);
      if (t === 2 || !(why.retryAfter <= 6)) { await noteLimit(why); return null; }
      await new Promise(ok => setTimeout(ok, 1000 * why.retryAfter + 100)); continue;
    }
    return r.ok ? r.json() : null;
  }
  return null;
}
/** Which of these Discord ids are in the server right now (the bot's first servers; a lookup that fails counts as not in it).
 *  Used so nobody outside the Discord shows up in a note. */
export async function inServer(uids) {
  const token = process.env.DISCORD_BOT_TOKEN;
  if (!token || !uids.length) return new Set();
  const get = botGet;
  const guilds = ((await get('/users/@me/guilds')) || []).slice(0, 3).map(g => g.id), out = new Set();
  await Promise.all([...new Set(uids)].slice(0, 50).map(async id => {
    for (const g of guilds) if (await get(`/guilds/${g}/members/${id}`)) { out.add(id); return; }
  }));
  return out;
}
/** The Discord id of #casino (which = 'casino') or #the-table ('table'), found by name and remembered a day; '' if none. */
export async function channelId(which = 'casino') {
  const token = process.env.DISCORD_BOT_TOKEN, ch = CHANS[which];
  if (!token) return '';
  let [chan] = await kv(['GET', ch.key]);
  if (chan) return chan;
  const get = botGet;
  for (const g of ((await get('/users/@me/guilds')) || []).slice(0, 3)) {
    const c = ((await get(`/guilds/${g.id}/channels`)) || []).find(x => (x.type === 0 || x.type === 5) && ch.test(x.name));
    if (c) { chan = c.id; break; }
  }
  if (chan) await kv(['SET', ch.key, chan, 'EX', 86400]);
  return chan || '';
}
/** Posts in #casino (which = 'casino') or #the-table ('table'); the channel id is found by name and remembered a day. Returns where it went, or why not. */
export async function postChannel(payload, which = 'casino') {
  const token = process.env.DISCORD_BOT_TOKEN, ch = CHANS[which];
  if (!token) return 'no bot token';
  const H = { Authorization: `Bot ${token}`, 'Content-Type': 'application/json' };
  const chan = await channelId(which);
  if (!chan) return `no #${ch.name} channel found`;
  const r = await fetch(`${API}/channels/${chan}/messages`, { method: 'POST', headers: H,
    body: JSON.stringify(payload) });
  if (!r.ok) { await kv(['DEL', ch.key]); return `Discord said ${r.status} (does the bot have Send Messages in #${ch.name}?)`; }
  return `posted in #${ch.name}`;
}

/** RSVP chips at the 5-minute invite check (Nov 26 2026, Renato: pay them when the RSVP buff turns on). Everyone new on the
 *  invite gets R.rsvp now, once per invite (kept if they take the reaction back), and ONE #casino note per check lists them.
 *  rw:rsvpnow:<invite message id> = who was paid; payRewards counts those as paid for the night. Nothing once the night was saved
 *  (rw:invite:<id> set = the save already paid that invite's RSVPs). list = [{ id, name }], date = the invite's date text. */
export async function payRsvpNow(msgId, list, date = '') {
  if (!list.length || !msgId) return null;
  const key = 'rw:rsvpnow:' + msgId;
  const [done] = await kv(['GET', 'rw:invite:' + msgId]);
  if (done) return null;   // the night was already saved, and that save paid this invite's RSVPs
  const got = await kv(...list.map(u => ['HSETNX', key, u.id, String(R.rsvp)]), ['EXPIRE', key, 45 * 86400]);
  const fresh = list.filter((u, k) => got[k] === 1);
  if (!fresh.length) return null;
  const at = Date.now();
  await kv(...fresh.flatMap(u => [['HINCRBYFLOAT', 'bj:bal', u.id, R.rsvp], ['HSETNX', 'bj:name', u.id, u.name],
    ['LPUSH', 'cas:feed', JSON.stringify({ id: u.id, name: u.name, game: 'poker night', why: 'RSVP', net: R.rsvp, src: 'night', at })]]), ['LTRIM', 'cas:feed', 0, FEED_KEEP - 1],
    ...flowCmds('rsvp', R.rsvp * fresh.length));   // money flow (/money)
  const text = `✉️ **RSVP chips**${date ? ' · ' + String(date).slice(0, 40) : ''} · ${fresh.map(u => `<@${u.id}>`).join(', ')} got **+$${R.rsvp}**${fresh.length > 1 ? ' each' : ''} and the RSVP buff (+25% on /daily)`;
  try { return { paid: fresh.length, posted: await postCasino({ content: text.slice(0, 1990), allowed_mentions: { parse: [] } }) }; }
  catch (e) { console.error('rsvp post', e); return { paid: fresh.length, posted: 'failed' }; }
}

/** Pays what's owed minus what was paid. csv = Input tab CSV, ids = { sheetName: discordId }. Returns a short report. */
export async function payRewards(csv, ids) {
  const [lock] = await kv(['SET', 'rw:lock', '1', 'NX', 'EX', 25]);
  if (!lock) return { skipped: 'already running' };
  try {
    const rows = nightRows(csv);
    let rsvpNight = null, rsvpMsg = null;
    try { const c = await captureRsvp(rows, ids); if (c) { rsvpNight = c.night; rsvpMsg = c.msg; } } catch (e) { console.error('rewards rsvp', e); }
    const nights = [...new Set(rows.filter(r => r.key >= REWARDS_START).map(r => r.night))];
    const saved = nights.length ? await kv(...nights.map(n => ['GET', 'rw:rsvp:' + n])) : [];
    const rsvps = {}; nights.forEach((n, k) => { try { if (saved[k]) rsvps[n] = JSON.parse(saved[k]); } catch (e) {} });
    const want = owed(rows, rsvps, ids);
    const [paidRaw] = await kv(['HGETALL', 'rw:paid']);
    const paid = {}; for (let k = 0; k < (paidRaw || []).length; k += 2) paid[paidRaw[k]] = +paidRaw[k + 1];
    // what changed, per payout line (including lines that are no longer owed: a fixed typo takes the chips back)
    // Safety net: a night (or quarter) that is missing from the sheet altogether is never taken back. A blank or cut-off
    // copy of the sheet would otherwise claw back every chip ever paid. Fixing a night that is still there adjusts as usual.
    const present = new Set([...rows.map(r => r.night), ...rows.map(r => 'Q:' + r.quarter)]);
    const cmds = [], perPerson = {}, noId = new Set(), nightsPaid = new Set(), keptMissing = new Set(), flow = { rsvp: 0, night: 0 };   // flow = money flow (/money)
    // RSVP chips already paid at the 5-minute invite check (payRsvpNow) count as paid for that night, so they never pay twice
    // or show up again in the night's note. Only people still on the night's RSVP list (an unreact keeps the $25, nothing taken back).
    if (rsvpNight && rsvpMsg) {
      const [early] = await kv(['HKEYS', 'rw:rsvpnow:' + rsvpMsg]);
      for (const id of early || []) { const k = `${rsvpNight}|rsvp|${id}`; if (want[k] && !paid[k]) { paid[k] = want[k].amt; cmds.push(['HSET', 'rw:paid', k, want[k].amt]); } }
    }
    for (const key of new Set([...Object.keys(want), ...Object.keys(paid)])) {
      const w = want[key], delta = r2((w ? w.amt : 0) - (paid[key] || 0));
      if (!delta) continue;
      const [night, why, who] = key.split('|').length === 4 ? [key.split('|').slice(0, 2).join('|'), ...key.split('|').slice(2)] : key.split('|');
      if (!w && !present.has(night)) { keptMissing.add(night); continue; }
      const isId = /^\d{17,20}$/.test(who), id = isId ? who : ids[who];
      if (!id) { noId.add(who); continue; }   // no Discord ID on the Members tab yet: paid once it's added
      cmds.push(['HINCRBYFLOAT', 'bj:bal', id, delta], ['HSET', 'rw:paid', key, w ? w.amt : 0]);
      flow[why === 'rsvp' ? 'rsvp' : 'night'] += delta;
      if (!isId) cmds.push(['HSETNX', 'bj:name', id, who]);
      const p = perPerson[id] ||= { id, name: isId ? null : who, total: 0, lines: [] };
      nightsPaid.add(night);
      p.total = r2(p.total + delta); p.lines.push(`${LABEL[why] || why} ${delta > 0 ? '+' : ''}${delta}`);
    }
    // one "Just now" feed line per person on the casino page
    const [names] = Object.keys(perPerson).length ? await kv(['HGETALL', 'bj:name']) : [[]];
    const nm = {}; for (let k = 0; k < (names || []).length; k += 2) nm[names[k]] = names[k + 1];
    for (const p of Object.values(perPerson)) {
      p.name = p.name || nm[p.id] || 'Someone';
      cmds.push(['LPUSH', 'cas:feed', JSON.stringify({ id: p.id, name: p.name, game: 'poker night', why: p.lines.map(l => l.replace(/ [+-][\d.]+$/, '')).join(' · '), net: p.total, src: 'night', at: Date.now() })]);
    }
    if (Object.keys(perPerson).length) cmds.push(['LTRIM', 'cas:feed', 0, FEED_KEEP - 1]);
    cmds.push(...flowCmds('night rewards', flow.night), ...flowCmds('rsvp', flow.rsvp));
    if (cmds.length) await kv(...cmds);
    let posted = null;
    if (Object.keys(perPerson).length) { try { posted = await postToCasino(Object.values(perPerson), [...nightsPaid]); } catch (e) { console.error('rewards post', e); posted = 'failed: ' + e.message; } }
    return { posted, paid: Object.values(perPerson).map(p => ({ name: p.name, total: p.total, lines: p.lines })), rsvpNight, waitingForDiscordId: [...noId],
      ...(keptMissing.size ? { notTakenBack: [...keptMissing].map(nightLabel) } : {}) };
  } finally { await kv(['DEL', 'rw:lock']).catch(() => {}); }
}
