// /threecard: Three Card Poker against the dealer, with the casino chips (bj:bal). Dec 15 2026, Renato's ship
// (mockup https://claude.ai/artifact/SwFCGAXgC4DZFGysGNMzn3, Pair Plus on the Vegas classic table).
//   /threecard ante:10 pairplus:5   ante (and the optional Pair Plus side bet) go up, you see three cards
//   Play (bet the ante again) or Fold (lose the ante). The deal also holds the Play bet (g.held = ante) so Play is always covered:
//   you can only deal when you have Ante x2 + Pair Plus (Renato). Play uses the held chips; a fold hands them back.
//   Dealer needs Q-high to qualify; if not, the Ante pays 1:1 and Play pushes. If it qualifies, the better hand wins Ante + Play 1:1.
//   Ante bonus (whenever you Play, win or lose): straight 1:1, trips 4:1, straight flush 5:1.
//   Pair Plus (your three cards only, paid even on a fold): pair 1, flush 4, straight 6, trips 30, straight flush 40 (2.32% edge).
//   6 Card Bonus (Dec 15 2026, Renato: "add 6 card bonus side bet"; your 3 + the dealer's 3, best five cards, paid even on a fold):
//   royal 1000, straight flush 200, quads 100, full house 25, flush 15, straight 10, trips 7 (4.48% edge, exact over every 6 cards of one deck;
//   the common Vegas table with full house 20 is 8.56%). Hits 7.3% of hands.
//   Hand order: straight flush > trips > straight > flush > pair > high card. A-2-3 is the lowest straight, A-K-Q the highest.
//   House edge (exact, one fresh deck a hand): Ante + Play 3.37% of the ante with best play (play Q-6-4 or better) = 2.0% of chips bet.
// Keys: tc:g:<id> (the hand, 1 hour), tc:lock:<id> (stops double taps). Feed / house books game name: 'three card'.
// Titles (ACC in loot.js): Three's Company (250 hands, ac:n 'three card'), Mini Royal (dealt A-K-Q suited, ac:n miniroyal).
import { randomBytes } from 'node:crypto';
import { hustleEvTc } from './_hustle.js';
import { kv, kvUrl, kvToken, money, json, quiet, whoIs, noStorage, freshDeck, feedCmds, takeChips, nameCmd, moneyEmbed, mainWord, backButton, ridingTag } from './_blackjack.js';

const SITE = 'https://www.thepoker.study';
export const TC_GAME = 'three card';
export const MAX_TC_ANTE = 100, MAX_PP = 100, MAX_SIX = 100, DEFAULT_TC_ANTE = 10;
export const PAIR_PLUS = { 1: 1, 2: 4, 3: 6, 4: 30, 5: 40 };   // by hand class: pair, flush, straight, trips, straight flush
export const ANTE_BONUS = { 3: 1, 4: 4, 5: 5 };                  // straight, trips, straight flush
export const SIX_CARD = { 1: 7, 2: 10, 3: 15, 4: 25, 5: 100, 6: 200, 7: 1000 }; // by SIX_CLS: trips, straight, flush, full house, quads, straight flush, royal
export const SIX_CLS = ['No hand', 'Trips', 'Straight', 'Flush', 'Full house', 'Quads', 'Straight flush', 'Royal flush'];

export const TC_COMMAND = { name: 'threecard', description: 'Three Card Poker against the dealer', type: 1,
  options: [
    { type: 4, name: 'ante', description: `Ante ($1 to $${MAX_TC_ANTE}, default $${DEFAULT_TC_ANTE}); Play costs the same again`, min_value: 1, max_value: MAX_TC_ANTE, required: false },
    { type: 4, name: 'pairplus', description: `Optional Pair Plus side bet, pays on a pair or better up to 40:1 ($0 to $${MAX_PP})`, min_value: 0, max_value: MAX_PP, required: false },
    { type: 4, name: 'sixcard', description: `Optional 6 Card Bonus: your 3 + the dealer's 3, trips or better up to 1,000:1 ($0 to $${MAX_SIX})`, min_value: 0, max_value: MAX_SIX, required: false }] };

// ---------- hand ranking ----------
const VAL = { T: 10, J: 11, Q: 12, K: 13, A: 14 };
const val = c => VAL[c[0]] || +c[0];
const RN = v => ({ 14: 'A', 13: 'K', 12: 'Q', 11: 'J', 10: '10' }[v] || String(v));
const PL = v => ({ 14: 'aces', 13: 'kings', 12: 'queens', 11: 'jacks', 10: 'tens', 6: 'sixes' }[v] || RN(v) + 's');
export const CLS = ['High card', 'Pair', 'Flush', 'Straight', 'Trips', 'Straight flush'];
/** { cls 0-5, v (bigger beats smaller), name, qual (Q-high or better), mini (A-K-Q suited) } */
export function rank3(cs) {
  const r = cs.map(val).sort((a, b) => b - a), fl = cs.every(c => c[1] === cs[0][1]);
  const st = r[0] - r[1] === 1 && r[1] - r[2] === 1 ? r[0] : r[0] === 14 && r[1] === 3 && r[2] === 2 ? 3 : 0;
  const cls = st && fl ? 5 : r[0] === r[2] ? 4 : st ? 3 : fl ? 2 : r[0] === r[1] || r[1] === r[2] ? 1 : 0;
  let k, name;
  if (st) { k = st * 1e4; name = cls === 5 && st === 14 ? 'Mini royal' : `${CLS[cls]}, ${RN(st)} high`; }
  else if (cls === 4) { k = r[0] * 1e4; name = `Trip ${PL(r[0])}`; }
  else if (cls === 1) { const p = r[1], o = r[0] === r[1] ? r[2] : r[0]; k = p * 1e4 + o * 100; name = `Pair of ${PL(p)}`; }
  else { k = r[0] * 1e4 + r[1] * 100 + r[2]; name = cls === 2 ? `Flush, ${RN(r[0])} high` : `${RN(r[0])}-${RN(r[1])}-${RN(r[2])}`; }
  return { cls, v: cls * 1e6 + k, name, qual: cls > 0 || r[0] >= 12, mini: cls === 5 && st === 14 };
}
const byRank = cs => [...cs].sort((a, b) => val(b) - val(a));
/** 6 Card Bonus: the best five of these six cards as a SIX_CLS index (0 = less than trips). */
export function six(cs) {
  let best = 0;
  for (let k = 0; k < 6; k++) {
    const h = cs.filter((_, i) => i !== k), r = h.map(val).sort((a, b) => b - a), fl = h.every(c => c[1] === h[0][1]);
    const n = {}; r.forEach(v => { n[v] = (n[v] || 0) + 1; });
    const c = Object.values(n).sort((a, b) => b - a), uniq = c.length === 5;
    const st = uniq && (r[0] - r[4] === 4 || (r[0] === 14 && r[1] === 5)), hi = st && r[0] === 14 && r[1] === 13;
    const cls = st && fl ? (hi ? 7 : 6) : c[0] === 4 ? 5 : c[0] === 3 && c[1] === 2 ? 4 : fl ? 3 : st ? 2 : c[0] === 3 ? 1 : 0;
    if (cls > best) best = cls;
  }
  return best;
}

// ---------- settling ----------
/** Works out every bet. Sets g.lines ([bet, why, amount]), g.payout (chips handed back, not counting the held refund) and g.net. */
export function settle(g) {
  g.stage = 'done';
  const me = rank3(g.me), dl = rank3(g.dealer), a = g.ante, lines = [];
  g.myHand = me.name; g.dlHand = dl.name; g.qualifies = dl.qual;
  let back = 0;
  if (g.folded) { lines.push(['Ante', 'folded', -a]); g.res = 'fold'; }
  else {
    const cmp = me.v > dl.v ? 1 : me.v < dl.v ? -1 : 0;
    if (!dl.qual) { g.res = 'win'; back += a * 2 + g.play; lines.push(['Ante', "dealer doesn't qualify, 1:1", a], ['Play', "dealer doesn't qualify, push", 0]); }
    else if (cmp > 0) { g.res = 'win'; back += a * 2 + g.play * 2; lines.push(['Ante', 'beat the dealer, 1:1', a], ['Play', 'beat the dealer, 1:1', g.play]); }
    else if (cmp < 0) { g.res = 'lose'; lines.push(['Ante', 'dealer wins', -a], ['Play', 'dealer wins', -g.play]); }
    else { g.res = 'push'; back += a + g.play; lines.push(['Ante', 'tie, push', 0], ['Play', 'tie, push', 0]); }
    const bm = ANTE_BONUS[me.cls];
    if (bm) { back += a * bm; lines.push(['Ante bonus', `${CLS[me.cls].toLowerCase()} pays ${bm}:1`, a * bm]); }
  }
  if (g.pp) {
    const x = PAIR_PLUS[me.cls];
    if (x) { back += g.pp * (x + 1); lines.push(['Pair Plus', `${CLS[me.cls].toLowerCase()} pays ${x}:1`, g.pp * x]); }
    else lines.push(['Pair Plus', 'needs a pair or better', -g.pp]);
  }
  g.sixCls = six([...g.me, ...g.dealer]);
  if (g.six) {
    const x = SIX_CARD[g.sixCls];
    if (x) { back += g.six * (x + 1); lines.push([SIX, `${SIX_CLS[g.sixCls].toLowerCase()} pays ${x}:1`, g.six * x]); }
    else lines.push([SIX, 'needs trips or better in all six cards', -g.six]);
  }
  g.lines = lines; g.payout = back; g.net = Math.round((back - (a + g.play + g.pp + (g.six || 0))) * 100) / 100;
}

const SIX = '6 Card Bonus', SIDE = new Set(['Pair Plus', SIX]);
const onTable = g => g.ante + g.play + g.pp + (g.six || 0);
const held = g => g.held || 0;
/** A finished hand's money: the main bet (Ante + Play + Ante bonus) apart from the side bets (only the main bet says win / lose).
 *  detail = one row per bet (Discord money card), else Hand + one row per side bet (site). */
export function betRows(g, detail = false) {
  const r2 = n => Math.round(n * 100) / 100, sides = g.lines.filter(l => SIDE.has(l[0]));
  const main = r2(g.lines.reduce((s, l) => s + (SIDE.has(l[0]) ? 0 : l[2]), 0));
  const rows = detail ? g.lines.map(l => [l[0], r2(l[2])]) : [['Hand', main], ...sides.map(l => [l[0], r2(l[2])])];
  return { main, rows, sides: sides.length, net: r2(g.net), fold: g.res === 'fold' };
}
/** What Pair Plus will do with these cards (shown while the hand is open; paid when it ends). */
const ppNow = g => { if (!g.pp) return null; const c = rank3(g.me).cls, x = PAIR_PLUS[c]; return { x: x || 0, name: CLS[c] }; };

// ---------- the Discord message ----------
function view(g, bal) {
  const done = g.stage === 'done', me = rank3(g.me);
  const q = new URLSearchParams({ m: 'tcp', d: done ? g.dealer.join('.') : 'XX.XX.XX', p: g.me.join('.'), n: g.name, ph: done ? g.myHand : me.name,
    dh: done && !g.folded ? `${g.dlHand}${g.qualifies ? ' · qualifies' : " · doesn't qualify"}` : done ? g.dlHand : '', r: done ? g.res : '', v: g.id + g.step });
  const bets = [`Ante **${money(g.ante)}**`, ...(g.play ? [`Play **${money(g.play)}**`] : []), ...(g.pp ? [`Pair Plus **${money(g.pp)}**`] : []), ...(g.six ? [`6 Card **${money(g.six)}**`] : [])].join(' · ');
  const btn = (label, emoji, act, style, disabled = false) => ({ type: 2, style, label, ...(emoji ? { emoji: { name: emoji } } : {}), custom_id: `tc:${act}:${g.id}:${g.step}`, disabled });
  let title, description = bets, color, footer, cash = null, row;
  if (!done) {
    title = `🃏 Three Card Poker · ${g.name}`; color = 0x9fe870;
    const pp = ppNow(g);
    description = `Your cards: **${me.name}**\n${bets}${pp ? `\nPair Plus · ${pp.x ? `**${pp.name.toLowerCase()} pays ${pp.x}:1**` : 'no pair, loses'}` : ''}${g.six ? `\n6 Card Bonus · settles with the dealer's cards` : ''}`;
    footer = `Play bets ${money(g.ante)} more (already held), Fold gives up the ante · balance ${money(bal)} · only ${g.name} can press these`;
    row = [btn('Fold', null, 'fold', 4), btn(`Play (${money(g.ante)})`, '💰', 'play', 3)];
  } else {
    cash = betRows(g, true);
    title = `🃏 ${g.name} ${g.res === 'fold' ? 'folds' : mainWord(cash.main)}`;
    color = g.res === 'fold' ? 0x9a94c4 : cash.main > 0 ? 0x8ee0b0 : cash.main < 0 ? 0xf59bb0 : 0x9a94c4;
    description = g.lines.map(([b, why]) => `**${b}** · ${why}`).join('\n');
    footer = 'Dealer needs Q-high to qualify · Ante bonus on a straight or better · side bets pay even on a fold' + ridingTag(g.uid);
    const sides = (g.pp || 0) + (g.six || 0);
    row = [btn(`Play again (${money(g.ante)}${sides ? ` + ${money(sides)} side` : ''})`, '🔁', 'again', 1, bal < g.ante * 2 + sides), btn('Payouts', '📜', 'pay', 2), backButton(g.uid, g.name)];
  }
  return { allowed_mentions: { parse: [] }, embeds: [{ color, title, description, image: { url: `${SITE}/api/bjcards?${q}` }, footer: { text: footer } },
    ...(cash ? [moneyEmbed(cash, bal, bets)] : [])], components: [{ type: 1, components: row }] };
}

export const TC_PAYTABLE = [
  '**Three Card Poker payouts**',
  '**Ante + Play**: after you see your cards, Play (bet your ante again) or Fold (lose the ante). The dealer needs Q-high or better to qualify: if not, the Ante pays 1:1 and Play pushes. If it does, the better hand wins and Ante + Play both pay 1:1. Ties push.',
  '**Ante bonus** (whenever you Play, even if the dealer wins): straight flush 5:1 · trips 4:1 · straight 1:1.',
  '**Pair Plus** (only your three cards, paid even if you fold): straight flush 40:1 · trips 30:1 · straight 6:1 · flush 4:1 · pair 1:1.',
  '**6 Card Bonus** (your three + the dealer\'s three, best five cards, paid even if you fold): royal flush 1,000:1 · straight flush 200:1 · four of a kind 100:1 · full house 25:1 · flush 15:1 · straight 10:1 · trips 7:1.',
  'Hand order: straight flush, trips, straight, flush, pair, high card. A-2-3 is the lowest straight.',
  'The deal holds your Play bet so you can always make it; folding gives it back.'].join('\n');

// ---------- a hand ----------
/** Deals a hand: takes ante + the side bets, plus the ante again held for Play. { g, bal } or { err }. Shared by /threecard and the site. */
export async function newHand(me, ante, pp, sx = 0) {
  const need = ante * 2 + pp + sx, took = await takeChips(me.id, need);
  if (took.short && took.had === null) return { err: "You don't have any chips yet. Use **/daily** to get some free." };
  if (took.short) return { err: `This hand needs ${money(need)}: your ante, the same again held for the Play bet${pp || sx ? ', plus your side bets' : ''} (you get the held part back if you fold). You have ${money(took.had)}.` };
  const deck = freshDeck(), g = { id: randomBytes(5).toString('hex'), uid: me.id, name: me.name, ante, pp, six: sx, play: 0, held: ante, step: 0, stage: 'deal' };
  g.me = byRank([deck.pop(), deck.pop(), deck.pop()]); g.dealer = byRank([deck.pop(), deck.pop(), deck.pop()]);
  await kv(nameCmd(me), ['SET', 'tc:g:' + g.id, JSON.stringify(g), 'EX', 3600]);
  return { g, bal: took.bal };
}

/** Play or fold on a hand in progress. Shared by the Discord buttons and the site.
 *  Returns { g, bal }, { err }, { gone }, { notYours }, { stale, g, bal } or { busy }. */
export async function tcAction(me, gid, act, step) {
  const [raw, lock, balRaw] = await kv(['GET', 'tc:g:' + gid], ['SET', 'tc:lock:' + gid, '1', 'NX', 'EX', 5], ['HGET', 'bj:bal', me.id]);
  let wrote = false;
  const unlock = () => kv(['DEL', 'tc:lock:' + gid]).catch(() => {});
  if (!raw) { if (lock) await unlock(); return { gone: true }; }
  const g = JSON.parse(raw);
  if (g.uid !== me.id) { if (lock) await unlock(); return { notYours: g.name }; }
  if (!lock) return { busy: true };
  try {
    const bal = +balRaw || 0;
    if (step !== undefined && (+step !== g.step || g.stage === 'done')) return { stale: true, g, bal };
    if (g.stage === 'done' || !['play', 'fold'].includes(act)) return { busy: true };
    let refund = 0;
    if (act === 'play') { g.play = g.ante; g.held = 0; }   // the Play bet is the chips held at the deal
    else { refund = held(g); g.held = 0; g.folded = true; }
    settle(g); g.step++;
    const mini = rank3(g.me).mini ? 1 : 0, delta = g.payout + refund;
    const res = await kv(...(delta ? [['HINCRBYFLOAT', 'bj:bal', me.id, delta]] : [['HGET', 'bj:bal', me.id]]), ['SET', 'tc:g:' + g.id, JSON.stringify(g), 'EX', 3600], ['DEL', 'tc:lock:' + gid],
      ...feedCmds(me, TC_GAME, g.net, onTable(g), { miniroyal: mini, sside: g.pp || g.six ? 1 : 0, ride: { m: betRows(g).main, b: g.ante }, hu: hustleEvTc(g, betRows(g).main) }));
    wrote = true;
    return { g, bal: +res[0] };
  } finally { if (!wrote) await unlock(); }
}

/** What the site may see: the dealer's cards only once the hand is over. */
export function publicTc(g, bal) {
  const done = g.stage === 'done', me = rank3(g.me);
  return { id: g.id, stage: g.stage, ante: g.ante, pp: g.pp, six: g.six || 0, sixHand: done && g.six ? SIX_CLS[g.sixCls] : null, sixX: done && g.six ? SIX_CARD[g.sixCls] || 0 : null, play: g.play, held: held(g), me: g.me, dealer: done ? g.dealer : ['XX', 'XX', 'XX'],
    myHand: me.name, dlHand: done ? g.dlHand : null, qualifies: done ? g.qualifies : null, res: done ? g.res : null, ppNow: ppNow(g),
    lines: done ? g.lines : null, net: done ? g.net : null, money: done ? betRows(g) : null, onTable: onTable(g) };
}

/** The /threecard slash command. */
export async function tcCommand(i, opts, s) {
  if (!kvUrl() || !kvToken()) return noStorage();
  const ante = Math.min(MAX_TC_ANTE, Math.max(1, Math.floor((opts.ante && opts.ante.value) || DEFAULT_TC_ANTE)));
  const pp = Math.min(MAX_PP, Math.max(0, Math.floor((opts.pairplus && opts.pairplus.value) || 0)));
  const sx = Math.min(MAX_SIX, Math.max(0, Math.floor((opts.sixcard && opts.sixcard.value) || 0)));
  try {
    const out = await newHand(whoIs(i, s), ante, pp, sx);
    if (out.err) return quiet(out.err);
    return json({ type: 4, data: view(out.g, out.bal) });
  } catch (e) { console.error('threecard', e); return quiet("Couldn't reach the chip storage just now. Try again in a moment."); }
}

/** The buttons (custom_id tc:<play|fold|again|pay>:<hand id>:<step>). */
export async function tcButton(i, s) {
  if (!kvUrl() || !kvToken()) return noStorage();
  const [, act, gid, step] = String(i.data.custom_id).split(':');
  if (act === 'pay') return quiet(TC_PAYTABLE);
  const me = whoIs(i, s);
  if (act === 'again') {
    const [raw, lock] = await kv(['GET', 'tc:g:' + gid], ['SET', 'tc:lock:' + gid, '1', 'NX', 'EX', 5]);
    const unlock = () => kv(['DEL', 'tc:lock:' + gid]).catch(() => {});
    if (!raw) { if (lock) await unlock(); return quiet('This hand has expired. Start a new one with **/threecard**.'); }
    const g = JSON.parse(raw);
    if (g.uid !== me.id) { if (lock) await unlock(); return quiet(`That's ${g.name}'s hand. Start your own with **/threecard**.`); }
    if (!lock) return json({ type: 6 });
    try {
      if (g.stage !== 'done') return json({ type: 6 });
      // a second Play again on the same message while the hand it dealt is still open shows that hand instead of charging another
      if (g.next) {
        const [nRaw, nBal] = await kv(['GET', 'tc:g:' + g.next], ['HGET', 'bj:bal', me.id]);
        const n = nRaw && JSON.parse(nRaw);
        if (n && n.uid === me.id && n.stage !== 'done') return json({ type: 4, data: view(n, +nBal || 0) });
      }
      const out = await newHand(me, g.ante, g.pp, g.six || 0);
      if (out.err) return quiet(out.err);
      g.next = out.g.id; await kv(['SET', 'tc:g:' + g.id, JSON.stringify(g), 'KEEPTTL']);
      return json({ type: 4, data: view(out.g, out.bal) });
    } finally { await unlock(); }
  }
  const r = await tcAction(me, gid, act, step);
  if (r.gone) return quiet('This hand has expired. Start a new one with **/threecard**.');
  if (r.notYours) return quiet(`That's ${r.notYours}'s hand. Start your own with **/threecard**.`);
  if (r.stale) return json({ type: 7, data: view(r.g, r.bal) });
  if (r.busy) return quiet('Your last move is still going through. If the table looks behind, press any button to refresh it.');
  if (r.err) return quiet(r.err);
  return json({ type: 7, data: view(r.g, r.bal) });
}
