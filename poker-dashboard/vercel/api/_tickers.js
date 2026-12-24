// Board tickers (Dec 24 2026, Renato: "remove all names and prefer the ticker", 3-5 letters, first letters of the name).
// Mockup https://claude.ai/artifact/F4HC97WvnCPg1TpMqSvRGv. Each player's ticker is worked out once and saved in hash sk:tk
// (id -> 'CARLO'), so it never changes when someone with a similar name shows up later. Table tickers (INDEX.names) are never handed out.
// Rule: the first 5 letters of the name (KURT, SHAWN, CARLO, CHRIS); two-word names use initials when that gives 3+;
// under 3 letters padded with X (JP -> JPX); a clash tries 4 letters, then 3, then the first 4 + a digit.
import { INDEX } from './_blackjack.js';

const RESERVED = () => new Set([...Object.values(INDEX.names).map(s => s.replace('$', '')), 'HOUSE', 'FUND']);

export function tickerCands(name) {
  let w = String(name || '').normalize('NFD').toUpperCase().replace(/[^A-Z0-9 ]/g, '').trim().split(/\s+/).filter(Boolean);
  if (!w.length) w = ['PLAYER'];
  const out = [];
  if (w.length > 1) { const ini = w.map(x => x[0]).join(''); if (ini.length >= 3) out.push(ini.slice(0, 5)); w = [w.join('')]; }
  const s = w[0];
  if (s.length < 3) out.push((s + 'XXX').slice(0, 3));
  out.push(s.slice(0, 5));
  if (s.length > 4) out.push(s.slice(0, 4));
  if (s.length > 3) out.push(s.slice(0, 3));
  const b = (out[0] || s).slice(0, 4);
  for (let d = 2; d < 100; d++) out.push(b + d);
  return out.filter(x => x.length >= 3);
}

/** saved = sk:tk as an object, players = [{ id, n }]. Returns { map: id -> 'KURT', add: ['HSETNX', ...] commands for new ones }. */
export function assignTickers(saved, players) {
  const map = { ...saved }, taken = new Set([...RESERVED(), ...Object.values(saved)]), add = [];
  for (const p of [...players].sort((a, b) => (a.id < b.id ? -1 : 1))) {   // oldest Discord id first when two new ones clash
    if (map[p.id]) continue;
    const t = tickerCands(p.n).find(x => !taken.has(x));
    taken.add(t); map[p.id] = t; add.push(['HSETNX', 'sk:tk', p.id, t]);
  }
  return { map, add };
}
