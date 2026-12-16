// Weekly rakeback: every Wednesday at the daily reset (16:00 UTC; Monday until Nov 28 2026, moved so the free chips are spread
// over the week), everyone who played the house games in the casino week that ended that Monday
// (blackjack, free bet, UTH, baccarat, roulette) gets RAKE.loss of their net loss plus RAKE.volume of everything they bet,
// (no cap since Dec 3 2026), and the bot posts a plain-text "who got what" note in #casino. The note only shows what people get back,
// never what they lost (Renato's call). Nets and bets are counted as hands finish (houseCmds in _blackjack.js).
// Run by the Vercel cron (vercel.json -> /api/roles?rakeback=1). Safe to call any time: each finished week pays once.
import { kv, money, FEED_KEEP, weekStart, weekKey, rakeFor, rakeSlice, RAKE, RAKE_DAY } from './_blackjack.js';
import { fundCmds } from './_fund.js';
import { postCasino } from './_rewards.js';

const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const day = ms => { const d = new Date(ms); return `${MON[d.getUTCMonth()]} ${d.getUTCDate()}`; };
const pairs = a => { const o = {}; for (let k = 0; k < (a || []).length; k += 2) o[a[k]] = a[k + 1]; return o; };

/** Who gets what from week wk's rb:wk (nets) and rb:vol (bets) hashes: [{ id, net, vol, amt, hf (the House Fund's slice) }], biggest first. */
export function rakeList(netRaw, volRaw, wk) {
  const net = pairs(netRaw), vol = pairs(volRaw);
  return [...new Set([...Object.keys(net), ...Object.keys(vol)])]
    .map(id => ({ id, net: Math.round((+net[id] || 0) * 100) / 100, vol: Math.round((+vol[id] || 0) * 100) / 100, amt: rakeFor(net[id], vol[id], wk), hf: rakeSlice(net[id], vol[id], wk) }))
    .filter(p => p.amt >= 0.01).sort((a, b) => b.amt - a.amt);
}

/** The #casino note. Mentions show names without pinging anyone. */
export function rakeText(people, from, to) {
  const lines = people.map(p => `<@${p.id}> **+${money(p.amt)}**`);
  let text = [`💸 **Weekly rakeback** · ${day(from)} to ${day(to)} · thanks for playing`, ...lines,
    `-# Already in your balance · every Wednesday`].join('\n');
  if (text.length > 1990) text = text.slice(0, 1985) + '…';
  return text;
}

/** Pays last week's rakeback once, from Wednesday's reset on (RAKE_DAY). Returns a short report. */
export async function payRakeback(now = Date.now()) {
  await rakeUncap(now);
  const to = weekStart(now), from = to - 7 * 864e5, wk = weekKey(from);
  if (now < to + RAKE_DAY * 864e5) return { week: wk, skipped: 'pays on Wednesday' };
  const [first] = await kv(['SET', 'rb:done:' + wk, String(now), 'NX', 'EX', 120 * 86400]);
  if (!first) return { week: wk, skipped: 'already paid' };
  const [netRaw, volRaw, names] = await kv(['HGETALL', 'rb:wk:' + wk], ['HGETALL', 'rb:vol:' + wk], ['HGETALL', 'bj:name']);
  const people = rakeList(netRaw, volRaw, wk), nm = pairs(names);
  if (!people.length) return { week: wk, paid: [] };
  const total = Math.round(people.reduce((s, p) => s + p.amt, 0) * 100) / 100, slice = Math.round(people.reduce((s, p) => s + p.hf, 0) * 100) / 100;
  const cmds = [...fundCmds('rake', slice)];   // the House Fund's slice lands in this week's fund result (0 before RAKE.fundFrom)
  for (const p of people) {
    cmds.push(['HINCRBYFLOAT', 'bj:bal', p.id, p.amt], ['HSET', 'rb:paid:' + wk, p.id, p.amt],
      ['LPUSH', 'cas:feed', JSON.stringify({ id: p.id, name: nm[p.id] || 'Someone', game: 'rakeback', why: `${day(from)} to ${day(to)}`, net: p.amt, src: 'night', at: now })]);
  }
  cmds.push(['EXPIRE', 'rb:paid:' + wk, 120 * 86400], ['LTRIM', 'cas:feed', 0, FEED_KEEP - 1],
    ['HINCRBYFLOAT', 'hs:wk:' + wk, 'rakeback', -total], ['HINCRBYFLOAT', 'hs:all', 'rakeback', -total]);
  await kv(...cmds);
  let posted;
  try { posted = await postCasino({ content: rakeText(people, from, to), allowed_mentions: { parse: [] } }); } catch (e) { console.error('rakeback post', e); posted = 'failed: ' + e.message; }
  return { week: wk, total, fund: slice, posted, paid: people.map(p => ({ name: nm[p.id] || p.id, net: p.net, bet: p.vol, amt: p.amt })) };
}

// One-time top-up (Dec 3 2026, Renato: "uncap them, backfill"): every week already paid under the old $250 cap gets the
// difference between the uncapped amount and what rb:paid:<week> says it got (or the old capped amount if no record).
// Runs once (rb:uncap), from the casino GET (like jpBackfill) and before Wednesday's payout. Safe to delete after Dec 14 2026.
const UNCAP_FROM = Date.parse('2026-11-16T16:00:00Z'), OLD_CAP = 250, UNCAP_UNTIL = Date.parse('2026-12-14T00:00:00Z');
let uncapped = false;
export async function rakeUncap(now = Date.now()) {
  if (uncapped || now > UNCAP_UNTIL) return null;
  try {
    const [first] = await kv(['SET', 'rb:uncap', String(now), 'NX', 'EX', 120 * 86400]);
    uncapped = true;
    if (!first) return null;
    const weeks = [];
    for (let t = UNCAP_FROM; t + 7 * 864e5 <= weekStart(now); t += 7 * 864e5) weeks.push(t);
    const got = await kv(['HGETALL', 'bj:name'], ...weeks.flatMap(t => { const wk = weekKey(t); return [['GET', 'rb:done:' + wk], ['HGETALL', 'rb:wk:' + wk], ['HGETALL', 'rb:vol:' + wk], ['HGETALL', 'rb:paid:' + wk]]; }));
    const nm = pairs(got[0]), cmds = [], report = [];
    weeks.forEach((t, i) => {
      const [done, netRaw, volRaw, paidRaw] = got.slice(1 + i * 4, 5 + i * 4), wk = weekKey(t);
      if (!done) return; // not paid yet: Wednesday pays it uncapped
      const paid = pairs(paidRaw); let total = 0;
      for (const p of rakeList(netRaw, volRaw, wk)) {
        const had = paid[p.id] !== undefined ? +paid[p.id] : Math.min(OLD_CAP, p.amt), add = Math.round((p.amt - had) * 100) / 100;
        if (add < 0.01) continue;
        total += add; report.push({ week: wk, name: nm[p.id] || p.id, add });
        cmds.push(['HINCRBYFLOAT', 'bj:bal', p.id, add], ['HINCRBYFLOAT', 'rb:paid:' + wk, p.id, add],
          ['LPUSH', 'cas:feed', JSON.stringify({ id: p.id, name: nm[p.id] || 'Someone', game: 'rakeback', why: `cap removed · ${day(t)} to ${day(t + 7 * 864e5)}`, net: add, src: 'night', at: now })]);
      }
      total = Math.round(total * 100) / 100;
      if (total) cmds.push(['HINCRBYFLOAT', 'hs:wk:' + wk, 'rakeback', -total], ['HINCRBYFLOAT', 'hs:all', 'rakeback', -total]);
    });
    if (cmds.length) { cmds.push(['LTRIM', 'cas:feed', 0, FEED_KEEP - 1]); await kv(...cmds); }
    await kv(['SET', 'rb:uncap', JSON.stringify(report).slice(0, 4000), 'EX', 120 * 86400]);
    return report;
  } catch (e) { console.error('rake uncap', e); return null; }
}
