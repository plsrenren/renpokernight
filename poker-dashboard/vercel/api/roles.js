// /api/roles   refreshes the results roles in Discord (see _roles.js). The entry page calls this (POST with the
// sheet as JSON { input, members }) right after a night is saved; /roles in Discord does the same.
// Safe to call any time: it only changes roles that don't match the results.
// It also pays the casino chip rewards for poker nights (see _rewards.js); those pay each night only once.
// /api/roles?rakeback=1 (GET, the Wednesday cron) pays last week's casino rakeback instead (see _rakeback.js).
// /api/roles?tipfill=1 (GET, opened by hand once) counts old /tips for the tip titles (see _tipfill.js).
// /api/roles?weekly=1 (GET, the Monday cron) settles players vs the house + Game of the Week, then hands out the
// weekly casino accolades and checks everyone for new ones (see _accolades.js). After a night, chip rewards can unlock the chip titles too,
// and the poker accolades (from the sheet, checkPoker) are checked then and on the cron.
// The sheet sent in the body is only trusted with the secret key (header X-Roles-Key = Vercel env ROLES_KEY, which the
// entry page keeps in its Script Properties). Without it the body is ignored and the sheet is read from Google itself,
// so nobody can pay themselves chips (or take everyone's back) by posting a made-up sheet.
import { createHash, timingSafeEqual } from 'node:crypto';
import { SHEET_URL, MEMBERS_URL, gameRecords, memberIds } from '../recap-core.js';
import { syncRoles } from './_roles.js';
import { payRewards, nightRows } from './_rewards.js';
import { kv, kvUrl, kvToken, weekKey, KEEP_WEEKS, rollHouse } from './_blackjack.js';
import { buffsFrom, saveBuffCmds } from './_buffs.js';
import { payRakeback } from './_rakeback.js';
import { teamWeek } from './_team.js';
import { awardWeek, midweekPost, KEEP as GW_KEEP } from './_featured.js';
import { readJackpot } from './_jackpot.js';
import { checkAccolades, weeklyAccolades, checkPoker } from './_accolades.js';
import { tablesWeek } from './_tables.js';
import { snapshotWeek } from './_trophy.js';
import { rollEvents } from './_events.js';
import { fundWeek } from './_fund.js';
import { pokerSweep } from './_poker.js';
import { tipFill, tipFillPage } from './_tipfill.js';

/** true when the request carries the right secret key (and one is set on Vercel). */
export function keyOk(sent, want = process.env.ROLES_KEY) {
  if (!want || !sent) return false;
  const h = v => createHash('sha256').update(String(v)).digest();
  return timingSafeEqual(h(sent), h(want.trim()));
}

async function readBody(req) {
  if (typeof req.body === 'string') return req.body;
  if (Buffer.isBuffer(req.body)) return req.body.toString('utf8');
  if (req.body && typeof req.body === 'object') return JSON.stringify(req.body);
  const chunks = []; for await (const ch of req) chunks.push(ch);
  return Buffer.concat(chunks).toString('utf8');
}

export default async function handler(req, res) {
  try {
    // Casino rakeback (Vercel cron Saturday + Wednesday, see vercel.json): Saturday's early part of this week, Wednesday's rest of last week, each only once, never early, so any caller is harmless.
    // Moved off Monday on Nov 28 2026 (Renato) so the free chips don't all land on one day.
    const q = new URL(req.url, 'http://x').searchParams;
    if (q.has('rakeback')) {
      if (!kvUrl() || !kvToken()) { res.status(500).json({ error: 'chip storage not set up' }); return; }
      const out = await payRakeback();
      res.setHeader('Cache-Control', 'no-store'); res.status(200).json(out); return;
    }
    // One-time backfill of the /tip title counts from the old #casino tip messages (see _tipfill.js). Only ever raises counts
    // and stops for good once done, so any caller is harmless. Opened by hand: the page reloads itself until it's done.
    if (q.has('tipfill')) {
      if (!kvUrl() || !kvToken()) { res.status(500).json({ error: 'chip storage not set up' }); return; }
      let out; try { out = await tipFill(); } catch (e) { console.error('tipfill', e); out = { error: e.message }; }
      res.setHeader('Cache-Control', 'no-store'); res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.status(200).send(tipFillPage(out)); return;
    }
    // Thursday's Headliner race post in #casino (Vercel cron, right after payday). Once per week, refused before Thursday, so any caller is harmless.
    if (q.has('midweek')) {
      if (!kvUrl() || !kvToken()) { res.status(500).json({ error: 'chip storage not set up' }); return; }
      const out = await midweekPost();
      res.setHeader('Cache-Control', 'no-store'); res.status(200).json(out); return;
    }
    // Monday's weekly jobs (Vercel cron). Each one runs once per week, so any caller is harmless.
    if (q.has('weekly')) {
      if (!kvUrl() || !kvToken()) { res.status(500).json({ error: 'chip storage not set up' }); return; }
      const out = {};
      // Game of the Week: last week's Headliner (title stamped by checkAccolades below) + this week's game, in #casino
      // players vs the house: last week's result, $25 for playing, team bonus + titles if the players won (see _team.js)
      // Trophy room: everyone's starting counts for the new week (and quarter), so /trophy can show this week vs last week
      try { out.trophy = await snapshotWeek(); } catch (e) { console.error('trophy', e); out.trophy = { error: e.message }; }
      try { out.houseRoll = await rollHouse(); } catch (e) { console.error('house roll', e); out.houseRoll = { error: e.message }; }   // last week's house games into hs:all (_blackjack.js)
      try { out.team = await teamWeek(); } catch (e) { console.error('team', e); out.team = { error: e.message }; }
      try { out.featured = await awardWeek(Date.now(), (await readJackpot()).pot); } catch (e) { console.error('gotw', e); out.featured = { error: e.message }; }
      try { out.events = await rollEvents(); } catch (e) { console.error('events', e); out.events = { error: e.message }; }   // weekly event: last week's payout + this week's draw, incl. Blue vs Red (_events.js)
      try { out.fund = await fundWeek(); } catch (e) { console.error('house fund', e); out.fund = { error: e.message }; }   // the House Fund's Monday close (_fund.js)
      try { out.tables = await tablesWeek(); } catch (e) { console.error('tables', e); out.tables = { error: e.message }; }   // Bull Run (_tables.js), before the accolade check
      try { out.accolades = { weekly: await weeklyAccolades(), everyone: await checkAccolades({ all: true }) }; } catch (e) { console.error('accolades', e); out.accolades = { error: e.message }; }
      // weekly hashes get their EXPIRE once per server instance now (expOnce in _blackjack.js), so set them again on last week's keys
      try { const lw = weekKey(Date.now() - 7 * 864e5); await kv(...['rb:wk:', 'rb:vol:', 'hs:wk:'].map(k => ['EXPIRE', k + lw, KEEP_WEEKS]), ...['gw:', 'gw:n:', 'gw:pk:', 'gw:p:', 'gw:pc:'].map(k => ['EXPIRE', k + lw, GW_KEEP])); out.expires = lw; } catch (e) { console.error('expires', e); }
      // poker accolades too, in case nobody saved a night since they shipped (reads Google's copy of the sheet)
      try {
        const [csv, members] = await Promise.all([SHEET_URL, MEMBERS_URL].map(u => fetch(u, { cache: 'no-store' }).then(r => r.ok ? r.text() : '').catch(() => '')));
        if (csv) out.poker = await checkPoker(csv, memberIds(members));
      } catch (e) { console.error('poker accolades', e); out.poker = { error: e.message }; }
      try { out.pokerRoom = await pokerSweep(); } catch (e) { out.pokerRoom = { error: e.message }; } // a forgotten poker room cashes everyone out
      res.setHeader('Cache-Control', 'no-store'); res.status(200).json(out); return;
    }
    if (!process.env.DISCORD_BOT_TOKEN) { res.status(500).json({ error: 'DISCORD_BOT_TOKEN is not set on Vercel' }); return; }
    let csv = '', members = null;
    const trusted = keyOk(req.headers['x-roles-key']);
    if (req.method === 'POST' && trusted) { const j = JSON.parse(await readBody(req) || '{}'); csv = j.input || ''; members = j.members ?? null; }
    if (!csv) csv = await fetch(SHEET_URL, { cache: 'no-store' }).then(r => r.ok ? r.text() : '').catch(() => '');
    if (members == null) members = await fetch(MEMBERS_URL, { cache: 'no-store' }).then(r => r.ok ? r.text() : '').catch(() => '');
    if (!csv || csv.length > 2_000_000) { res.status(400).json({ error: 'could not read the sheet' }); return; }
    let ids = memberIds(members);
    // No Discord IDs at all (the posted Members text had no usable Discord column, or Google's copy failed to load):
    // read Google's Members tab before paying, or every name-based chip payout gets parked (happened Nov 21 2026).
    if (!Object.keys(ids).length) {
      const again = await fetch(MEMBERS_URL, { cache: 'no-store' }).then(r => r.ok ? r.text() : '').catch(() => '');
      ids = memberIds(again);
    }
    const hasKv = kvUrl() && kvToken();
    let report;
    try { report = await syncRoles(gameRecords(csv), ids); } catch (e) { report = { changes: [], errors: ['Roles: ' + e.message], holders: {} }; }
    if (hasKv && !Object.keys(ids).length) report.errors = [...(report.errors || []), 'Chip rewards skipped: no Discord IDs found on the Members tab.'];
    else if (hasKv) {
      try { report.chips = await payRewards(csv, ids); } catch (e) { console.error('rewards', e); report.errors = [...(report.errors || []), 'Chip rewards: ' + e.message]; }
      // /daily buffs from poker night attendance (_buffs.js), rewritten from the whole sheet each save
      try { const b = buffsFrom(nightRows(csv), ids); await kv(...saveBuffCmds(b)); report.buffs = Object.keys(b).length; } catch (e) { console.error('buffs', e); report.errors = [...(report.errors || []), 'Buffs: ' + e.message]; }
      try { report.accolades = await checkAccolades({ all: true, ids }); } catch (e) { console.error('accolades', e); }
      try { report.poker = await checkPoker(csv, ids); } catch (e) { console.error('poker accolades', e); }
    }
    res.setHeader('Cache-Control', 'no-store');
    report.source = trusted ? 'entry page' : 'google sheet';
    res.status(200).json(report);
  } catch (e) {
    res.status(500).json({ error: 'Could not update roles: ' + e.message });
  }
}
