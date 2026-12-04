// /api/trophycard?u=<discord id>&p=y|wk|lw|q   one casino player's trophy room as a PNG, for the /trophy Discord command.
// The PUBLIC view only (trophyView with no viewer): how and what they play, showcase, latest unlocks. Never net, bets or rakeback.
// p = this year (default, Renato Dec 4 2026), this week, last week, or this quarter, same as the site's /trophy page.
import { SHEET_URL, MEMBERS_URL, gameRecords, memberIds } from '../recap-core.js';
import { draw, trophyCardTree } from './_late.js';
import { avatarPng, bannerPng, accentColor } from './_discord.js';
import { trophyView, traitsOf, GAMES } from './_trophy.js';

const pngUri = b => 'data:image/png;base64,' + Buffer.from(b).toString('base64');
const get = (u, ms) => { const c = new AbortController(), t = setTimeout(() => c.abort(), ms); return fetch(u, { cache: 'no-store', signal: c.signal }).then(r => r.ok ? r.text() : '').catch(() => '').finally(() => clearTimeout(t)); };

/** art.getPic / art.sheet / art.view override the reads (tests and previews) */
export async function render(uid, per, art = {}) {
  const p = ['y', 'wk', 'lw', 'q'].includes(per) ? per : 'y';
  let sh = art.sheet;
  if (sh === undefined) { const [csv, members] = await Promise.all([get(SHEET_URL, 4000), get(MEMBERS_URL, 4000)]); sh = csv ? { recs: gameRecords(csv), ids: memberIds(members) } : null; }
  const v = art.view || await trophyView(uid, null, sh);
  if (!v) return null;
  const safe = fn => Promise.resolve().then(() => fn(uid)).catch(() => null);
  const [pic, banner, color] = await Promise.all([safe(art.getPic || (id => avatarPng(id, 256))), safe(art.getBanner || bannerPng), safe(art.getColor || accentColor)]);
  return draw(trophyCardTree(v, p, { pic: pic ? pngUri(pic) : null, banner: banner ? pngUri(banner) : null, color, games: GAMES, traits: traitsOf(v.periods[p]) }));
}

export default async function handler(req, res) {
  try {
    const q = new URL(req.url, 'http://x').searchParams, uid = q.get('u') || '';
    if (!/^\d{5,25}$/.test(uid)) { res.status(400).send('add ?u=<discord id>'); return; }
    const png = await render(uid, q.get('p'));
    if (!png) { res.status(404).send('No casino stats for that player yet.'); return; }
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'public, s-maxage=300, stale-while-revalidate=3600');
    res.status(200).send(png);
  } catch (e) {
    res.status(500).send('Could not draw the trophy room: ' + e.message);
  }
}
