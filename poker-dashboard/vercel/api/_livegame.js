// Live tables (/live): the rules of one shared casino table where several people play against the same dealer at once.
// Games: blackjack, Free Bet blackjack, Double Down Madness, Ultimate Texas Hold'em and baccarat, with exactly the solo games' rules:
// the hands are settled by the same code as /blackjack, /freebet, /madness, /uth and /baccarat (_blackjack.js, _uth.js, _baccarat.js),
// so pays and edges can't drift apart. Madness + baccarat added Dec 2 2026 (Renato's ask).
// Bets per seat: s.bet (main / ante), s.side (Buster | Push 22 | Trips | War), s.side2 (Trilux | Pot of Gold | Match), s.pick (baccarat: player|banker|tie).
// Baccarat has no decisions: the deal plays the coup and pays at once (bet -> done).
// Pure rules, no storage: api/_live.js loads the table, calls these, saves it and moves the chips.
//
// Pacing (Renato picked "everyone at once", Nov 24 2026):
//   bet    bets are open. The clock (cfg.betClock) starts with the first bet; the deal comes when it runs out, or as soon as
//          everyone seated has bet. Nobody bets = the table just waits.
//   act    everyone plays their own hand AT THE SAME TIME against the same dealer card, each with their own clock (cfg.clock).
//          A clock that runs out stands (blackjack) / checks, or folds on the river (UTH). UTH goes street by street: when
//          everyone still deciding has decided, the board turns and the next street starts.
//   done   the dealer has played and everyone is paid; the next round's betting opens at nextAt.
//   paused the host paused after a round; closed = no table.
// Chips never sit on the table: bets are taken from bj:bal when they're placed and paid straight back at the end of the round.
// The engine says what to pay in T._pay ([{ id, name, amt, feed }]); feed = { game, net, wager, stats } for the house books
// (feedCmds: casino feed, house, rakeback, jackpot, accolades), null for a plain refund.
// Timers: deadlines in the table (s.dl, T.deadline, T.nextAt); browsers send "tick" when one has passed (same as the poker room).
import { freshDeck, total, settle as bjSettle, moves, MAX_PUSH22, MAX_SIDE, madSides, trilux, betRows as bjRows, styleStats } from './_blackjack.js';
import { coup, payout as bacPayout } from './_baccarat.js';
import { featuredGame } from './_featured.js';
import { hustleEvBj, hustleEvUth, hustleEvBac } from './_hustle.js';
import { settle as uthSettle, best, CAT, MAX_ANTE, MAX_TRIPS, betRows as uthRows } from './_uth.js';

export const SEATS = 5;
export const MIN_BET = 5, MAX_BET = 2000;  // every table: $5 to $2,000 (was $500 until Dec 6 2026), UTH ante capped at $100 like /uth (MAX_ANTE), no host setting (by request)
export const CLOCK = 15; // seconds for both clocks, deciding and betting (fixed by request: no host setting); side bets always on
export const GAMES = { bj: 'Blackjack', fb: 'Free Bet', mad: 'Double Down Madness', uth: "Ultimate Texas Hold'em", bac: 'Baccarat' };
export const FEED = { bj: 'blackjack', fb: 'free bet', mad: 'madness', uth: 'UTH', bac: 'baccarat' }; // names in the casino feed + house books (HOUSE_GAMES)
export const PICKS = { player: 'Player', banker: 'Banker', tie: 'Tie' }; // baccarat spots
// Envy bonus (Dec 29 2026, Renato's ask, mockup https://claude.ai/artifact/LQ48niruHtw6HNXEU7Jt3x): when someone hits a big hand, EVERYONE ELSE with a
// bet that round gets a small bonus. The house pays it (no side bet). Each player collects at most ENVY.cap a casino week, and each envy
// collected gives +1 luck, up to ENVY.luck a week (still counted once the chips are capped). Capped + paid in api/_live.js (ENVY_LUA).
// Per game: [name, bonus], best first; a seat counts its best hit only.
// Crowd (Dec 29 2026, Renato: "reward more players at the table"): the bonus is multiplied by how many different players bet that round,
// ENVY.crowd = [players, x] best first (4+ = x2, 3 = x1.5, 2 = x1). The weekly cap stays the same.
export const ENVY = { cap: 50, luck: 3, crowd: [[4, 2], [3, 1.5]],
  bj: [['Three 7s', 25], ['Suited blackjack', 2]], fb: [['Three 7s', 25], ['Suited blackjack', 2]],
  mad: [['Won it doubled 3+ times', 5], ['Blackjack', 1]],
  uth: [['Royal flush', 100], ['Straight flush', 25], ['Four of a kind', 10], ['Full house', 2], ['Flush', 1]],
  bac: [['Tie on a natural', 5], ['Tie', 2]] };
/** crowd multiplier for a round with n different players betting */
export const envyX = n => (ENVY.crowd.find(([k]) => n >= k) || [0, 1])[1];
const suited = cs => cs.length === 2 && cs[0][1] === cs[1][1];
/** the big hand this seat hit this round (its ENVY row), or null. Baccarat: your Tie bet won. */
function envyOf(T, s) {
  const g = s.g, L = ENVY[T.game], row = name => L.find(r => r[0] === name);
  if (T.game === 'uth') { if (g.folded) return null; const c = best([...g.me, ...g.board]).cat; return c >= 5 ? row(CAT[c]) : null; }
  if (T.game === 'bac') return g.pick === 'tie' && T.bac.winner === 'tie' ? row(T.bac.natural ? 'Tie on a natural' : 'Tie') : null;
  const hs = g.hands || [];
  if (T.game === 'mad') return hs.some(h => h.doubles >= 3 && ['win', 'bj'].includes(h.res)) ? row('Won it doubled 3+ times') : hs.some(h => h.res === 'bj') ? row('Blackjack') : null;
  return hs.some(h => h.cards.length === 3 && h.cards.every(c => c[0] === '7')) ? row('Three 7s') : hs.some(h => h.res === 'bj' && suited(h.cards)) ? row('Suited blackjack') : null;
}
const DONE_MS = 3800, CARD_MS = 650, BAC_MS = 450, STREET_MS = 1100, IDLE_ROUNDS = 5, LOG_KEEP = 14;
const draw = T => T.deck.pop();
const natural = h => h.cards.length === 2 && !h.split && total(h.cards).t === 21;
const r2 = n => Math.round(n * 100) / 100;

export const fresh = () => ({ v: 0, open: false, game: 'bj', cfg: { min: MIN_BET, max: MAX_BET, clock: CLOCK, betClock: CLOCK, side: true },
  seats: Array(SEATS).fill(null), phase: 'closed', round: 0, deadline: 0, nextAt: 0, dealer: [], board: [], street: '', log: [] });

const log = (T, line) => { T.log.unshift(line); T.log.length = Math.min(T.log.length, LOG_KEEP); };
const pay = (T, s, amt, feed = null) => { (T._pay ||= []).push({ id: s.id, name: s.name, amt: r2(amt), feed }); };
export const seatOf = (T, id) => T.seats.findIndex(s => s && s.id === id);
const seated = T => T.seats.filter(Boolean);
const inRound = T => T.seats.filter(s => s && s.g);
export const sideMax = T => T.game === 'fb' ? MAX_PUSH22 : T.game === 'uth' ? MAX_TRIPS : (T.game === 'mad' || T.game === 'bj') ? MAX_SIDE : 0;
export const side2Max = T => (T.game === 'mad' || T.game === 'bj' || T.game === 'fb') ? MAX_SIDE : 0; // Trilux | Pot of Gold | Match
export const betMax = T => T.game === 'uth' ? Math.min(T.cfg.max, MAX_ANTE) : T.cfg.max;
/** chips a bet takes: blackjack = bet (+ Buster/Trilux | Push 22/Pot of Gold | War/Match); UTH = ante + blind + 1x ante held for the river bet (+ Trips), like /uth.
 *  x = { side, side2 } (a seat works too) */
export const needFor = (T, bet, x = {}) => T.game === 'uth' ? bet * 3 + (x.side || 0) : bet + (x.side || 0) + (x.side2 || 0);

// ---------- the host ----------
export function openTable(T, host, c, now) {
  if (T.open) return 'A table is already open.';
  Object.assign(T, fresh(), { v: T.v, open: true, game: GAMES[c.game] ? c.game : 'bj', host: { id: host.id, name: host.name }, openedAt: now, phase: 'bet',
    cfg: { min: MIN_BET, max: MAX_BET, clock: CLOCK, betClock: CLOCK, side: true } });
  log(T, `${host.name} opened a ${GAMES[T.game]} table`);
  return true;
}
const between = T => T.phase === 'done' || T.phase === 'paused' || (T.phase === 'bet' && !seated(T).some(s => s.locked));
/** settings that change the game: only between rounds (bets already down keep their game) */
export function setGame(T, game, now) {
  if (!GAMES[game]) return 'Pick a game.';
  if (!between(T)) return 'Change the game between rounds.';
  if (T.game === game) return false;
  T.game = game; log(T, `Now playing ${GAMES[game]}`); seated(T).forEach(s => { s.res = null; s.last = ''; });
  // clear the last round's cards so the felt doesn't show old blackjack hands under a UTH sign (the round is already paid)
  if (T.phase === 'done') { T.dealer = []; T.board = []; T.dealerHand = ''; T.bac = null; seated(T).forEach(s => Object.assign(s, { g: null, bet: 0, side: 0, side2: 0, locked: false })); } // unlocked too, so a close/leave can't refund a paid bet
  return true;
}
export function pause(T, on, now) {
  T.pause = !!on;
  if (on && T.phase === 'bet' && !seated(T).some(s => s.locked)) T.phase = 'paused';
  if (!on && T.phase === 'paused') { T.phase = 'bet'; T.deadline = 0; }
  log(T, on ? 'Paused after this round' : 'Back on');
  return true;
}
/** closes now if no hand is out (bets placed but not dealt are handed back), else at the end of the round */
export function requestClose(T, now) {
  if (!T.open) return 'The table is already closed.';
  if (T.phase === 'act') { T.closing = true; log(T, 'Closing after this round'); return true; }
  return close(T, now);
}
function close(T, now) {
  for (const s of seated(T)) if (s.locked && !s.g) pay(T, s, needFor(T, s.bet, s));
  const v = T.v, pays = T._pay; Object.assign(T, fresh(), { v, closedAt: now }); if (pays) T._pay = pays;
  return true;
}
/** host or not: the person who opened it, or anyone when they've left the table (any Discord member can host, by request) */
export const hostFree = T => !T.host || seatOf(T, T.host.id) < 0;

// ---------- seats ----------
export function sit(T, who, i, now) {
  if (!T.open) return 'No table is open.';
  if (seatOf(T, who.id) >= 0) return "You're already at the table.";
  if (!(i >= 0 && i < SEATS) || T.seats[i]) return 'That seat is taken.';
  T.seats[i] = { id: who.id, name: who.name, bet: 0, side: 0, side2: 0, pick: 'banker', locked: false, g: null, dl: 0, idle: 0, last: '', res: null, at: now };
  T.emptyAt = 0;
  return true;
}
export function leave(T, who, now) {
  const i = seatOf(T, who.id); if (i < 0) return "You're not at the table.";
  const s = T.seats[i];
  if (s.g && T.phase === 'act') { s.left = true; s.dl = now; tick(T, now); return true; } // their hand plays out on the clock rules, then the seat empties
  if (s.locked && !s.g) pay(T, s, needFor(T, s.bet, s));
  T.seats[i] = null;
  if (!seated(T).length) T.emptyAt = now;
  if (T.phase === 'bet') maybeDeal(T, now);
  return true;
}

// ---------- betting ----------
/** checks a bet before any chips are taken; returns an error or null */
export function betBlock(T, i, bet, x = {}) {
  const side = x.side || 0, side2 = x.side2 || 0;
  if (!T.open || i < 0) return 'Sit down first.';
  if (T.phase !== 'bet') return T.phase === 'paused' ? 'The table is paused.' : 'Bets for the next round open in a moment.';
  if (T.seats[i].locked) return "You're already in this round.";
  if (!(bet >= T.cfg.min && bet <= betMax(T))) return `Bet $${T.cfg.min} to $${betMax(T)}${T.game === 'uth' ? ' on the ante' : ''}.`;
  if (side && (!T.cfg.side || !sideMax(T) || side < 0 || side > sideMax(T))) return 'That side bet is off.';
  if (side2 && (!T.cfg.side || !side2Max(T) || side2 < 0 || side2 > side2Max(T))) return 'That side bet is off.';
  if (T.game === 'bac' && !PICKS[x.pick]) return 'Pick Player, Banker or Tie.';
  return null;
}
/** places a bet whose chips (needFor) were already taken */
export function placeBet(T, i, bet, x, now) {
  const why = betBlock(T, i, bet, x); if (why) return why;
  const s = T.seats[i]; Object.assign(s, { bet, side: x.side || 0, side2: x.side2 || 0, ...(T.game === 'bac' ? { pick: x.pick } : {}), locked: true, last: 'In', res: null });
  if (!T.deadline) T.deadline = now + T.cfg.betClock * 1000;
  maybeDeal(T, now);
  return true;
}
function maybeDeal(T, now) {
  const people = seated(T), locked = people.filter(s => s.locked);
  if (!locked.length) { T.deadline = 0; return false; }
  if (locked.length === people.length || now >= T.deadline) { deal(T, now); return true; }
  return false;
}

function deal(T, now) {
  T.round++; T.deck = freshDeck(T.game === 'fb' || T.game === 'mad' ? 6 : 1); T.phase = 'act'; // Free Bet + Madness: six-deck shoe, like solo T.deadline = 0; T.dealer = []; T.board = []; T.street = '';
  for (const [i, s] of T.seats.entries()) {
    if (!s) continue;
    if (!s.locked) { s.res = null; s.last = ''; if (++s.idle >= IDLE_ROUNDS) { T.seats[i] = null; log(T, `${s.name} stood up (sat out ${IDLE_ROUNDS} rounds)`); } continue; }
    s.idle = 0; s.last = '';
  }
  const live = inPlayers(T);
  if (T.game === 'bac') { // the cards play themselves: one coup for the whole table, everyone paid on it right away
    for (const s of live) s.g = { pick: s.pick, bet: s.bet };
    T.deck = null; T.bac = coup();
    return finish(T, now);
  }
  if (T.game === 'mad') { // Double Down Madness: ONE card each, two to the dealer; War + Match settle on your card vs the up card
    for (const s of live) s.g = { mode: 'mad', bet: s.bet, war: s.side, match: s.side2, hands: [{ cards: [draw(T)], bet: s.bet, free: 0, doubles: 0 }], active: 0, over: false, nat: 0 };
    T.dealer = [draw(T), draw(T)];
    for (const s of live) { const g = s.g; if (g.war || g.match) { g.sides = madSides(g.hands[0].cards[0], T.dealer[0], g.war, g.match); g.sidePay = (g.sides.war ? g.sides.war.pay : 0) + (g.sides.match ? g.sides.match.pay : 0); } }
    if (total(T.dealer).t === 21) return finish(T, now); // the dealer peeks
    return startClocks(T, now, 0);
  }
  if (T.game === 'uth') {
    for (const s of live) s.g = { ante: s.bet, trips: s.side, play: 0, held: s.bet, me: [draw(T), draw(T)], folded: false };
    T.dealer = [draw(T), draw(T)]; T.board5 = [draw(T), draw(T), draw(T), draw(T), draw(T)]; T.street = 'pre';
  } else {
    const mode = T.game === 'fb' ? 'free' : undefined;
    for (const s of live) s.g = T.game === 'fb'
      ? { mode, bet: s.bet, side: s.side, ...(s.side2 ? { pog: s.side2, fb: 0 } : {}), hands: [{ cards: [draw(T)], bet: s.bet, free: 0 }], active: 0, over: false }
      : { mode, bet: s.bet, side: 0, ...(s.side ? { bst: s.side } : {}), ...(s.side2 ? { tlx: s.side2 } : {}), hands: [{ cards: [draw(T)], bet: s.bet, free: 0 }], active: 0, over: false };
    T.dealer.push(draw(T)); for (const s of live) s.g.hands[0].cards.push(draw(T)); T.dealer.push(draw(T));
    for (const s of live) {
      const h = s.g.hands[0];
      if (s.g.tlx) { s.g.sides = { tlx: trilux([...h.cards, T.dealer[0]], s.g.tlx) }; s.g.sidePay = s.g.sides.tlx.pay; }
      s.g.nat = natural(h) ? 1 : 0; if (s.g.nat) { h.done = true; s.last = 'Blackjack'; }
    }
    if (total(T.dealer).t === 21) return finish(T, now); // the dealer has blackjack: everyone settles on the deal, like /blackjack
  }
  startClocks(T, now, 0);
}
const inPlayers = T => T.seats.filter(s => s && s.locked);
/** seats that still owe a decision this street / hand */
export function deciding(T) {
  if (T.phase !== 'act') return [];
  if (T.game === 'uth') return inRound(T).filter(s => !s.g.folded && !s.g.play && !s.dec);
  return inRound(T).filter(s => s.g.hands.some(h => !h.done));
}
function startClocks(T, now, delay) {
  const list = deciding(T);
  if (!list.length) return endStreet(T, now);
  for (const s of list) s.dl = s.left ? now : now + delay + T.cfg.clock * 1000;
}

// ---------- moves ----------
/** chips a move needs on top of what's down (null = not allowed now). Free doubles/splits and UTH bets covered by the hold cost less. */
export function costOf(T, i, act) {
  const s = T.seats[i]; if (!s || !s.g || !deciding(T).includes(s)) return null;
  if (T.game === 'uth') {
    const ok = { pre: ['b4', 'chk'], flop: ['b2', 'chk'], river: ['b1', 'fold'] }[T.street] || [];
    if (!ok.includes(act)) return null;
    return act[0] === 'b' ? Math.max(0, s.g.ante * +act[1] - s.g.held) : 0;
  }
  const g = s.g, m = moves(g, Infinity);
  if (T.game === 'mad') { const h = g.hands[0]; return act === 'hit' ? 0 : act === 'stand' ? (h.cards.length >= 2 ? 0 : null) : act === 'double' ? h.bet : null; } // a double adds the whole bet so far
  if (act === 'hit' || act === 'stand') return 0;
  if (act === 'double') return m.dbl ? (m.dblFree ? 0 : g.bet) : null;
  if (act === 'split') return m.spl ? (m.splFree ? 0 : g.bet) : null;
  return null;
}
/** a move whose extra chips (costOf) were already taken: paid must match, or nothing happens and the chips go back */
export function move(T, i, act, now, paid = 0) {
  const c = costOf(T, i, act);
  if (c === null) return T.phase === 'act' ? "That move isn't open right now." : 'Wait for the next round.';
  if (c !== paid) return 'Try again.';
  const s = T.seats[i], g = s.g;
  if (T.game === 'uth') {
    if (act[0] === 'b') { g.play = g.ante * +act[1]; g.held = 0; s.last = `Bet ${act[1]}x`; }
    else if (act === 'fold') { g.folded = true; s.last = 'Fold'; }
    else { s.dec = true; s.last = 'Check'; }
    s.dl = 0;
  } else {
    const h = g.hands[g.active];
    // Madness: 21 or a bust ends the hand, a first-card ace gets one more card only, and a double doesn't end it (same as handAction)
    const madDone = () => { if (total(h.cards).t >= 21 || (h.cards[0][0] === 'A' && h.cards.length >= 2)) h.done = true; };
    if (T.game === 'mad' && act === 'hit') { h.cards.push(draw(T)); s.last = total(h.cards).t > 21 ? 'Bust' : 'Hit'; madDone(); }
    else if (T.game === 'mad' && act === 'double') { h.bet += paid; h.doubles = (h.doubles || 0) + 1; h.doubled = true; h.cards.push(draw(T)); s.last = total(h.cards).t > 21 ? 'Bust' : `Double ${2 ** h.doubles}x`; madDone(); }
    else if (act === 'hit') { const ht = total(h.cards); if (!ht.soft && ht.t >= 18) g.thr = 1;   // an obvious throw: riders skip this hand (_ride.js)
      h.cards.push(draw(T)); s.last = total(h.cards).t > 21 ? 'Bust' : 'Hit'; if (total(h.cards).t >= 21) h.done = true; }
    else if (act === 'stand') { h.done = true; s.last = 'Stand'; }
    else if (act === 'double') {
      if (paid) h.bet += g.bet; else { h.free = (h.free || 0) + g.bet; h.freeDbl = true; if (g.pog) g.fb = (g.fb || 0) + 1; }
      h.doubled = true; h.cards.push(draw(T)); h.done = true; s.last = paid ? 'Double' : 'Free double';
    } else if (act === 'split') {
      const [c1, c2] = h.cards, aces = c1[0] === 'A';
      const nh = { cards: [c2, draw(T)], bet: paid ? g.bet : 0, free: paid ? 0 : g.bet, split: true, aces };
      if (!paid && g.pog) g.fb = (g.fb || 0) + 1;
      h.cards = [c1, draw(T)]; h.split = true; h.aces = aces;
      g.hands.splice(g.active + 1, 0, nh);
      for (const x of [h, nh]) { if (aces || total(x.cards).t >= 21) x.done = true; }
      s.last = paid ? 'Split' : 'Free split';
    }
    while (g.active < g.hands.length && g.hands[g.active].done) g.active++;
    if (g.active >= g.hands.length) { g.active = g.hands.length - 1; s.dl = 0; }
    else s.dl = now + T.cfg.clock * 1000; // a fresh clock for the next card / hand
  }
  if (!deciding(T).length) endStreet(T, now);
  return true;
}
/** what a clock running out does: stand / check / fold on the river (Madness with one card: hit, since you can't stand yet) */
const timeoutMove = (T, s) => T.game === 'uth' ? (T.street === 'river' ? 'fold' : 'chk') : T.game === 'mad' && s.g.hands[0].cards.length < 2 ? 'hit' : 'stand';

function endStreet(T, now) {
  if (T.game === 'uth' && T.street !== 'river') {
    T.street = T.street === 'pre' ? 'flop' : 'river';
    T.board = T.board5.slice(0, T.street === 'flop' ? 3 : 5);
    inRound(T).forEach(s => { s.dec = false; });
    return startClocks(T, now, STREET_MS);
  }
  finish(T, now);
}

// ---------- the dealer + paying ----------
function finish(T, now) {
  let drawn = 0;
  if (T.game === 'bac') {
    const c = T.bac;
    for (const s of inRound(T)) {
      const back = bacPayout(s.g.pick, s.g.bet, c.winner), net = r2(back - s.g.bet), lbl = `${PICKS[s.g.pick]} $${s.g.bet.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`; // cents on every amount
      s.res = { net, pick: s.g.pick, money: { main: net, rows: [[lbl, net]], sides: 0, net } };
      pay(T, s, back, { game: FEED.bac, net, wager: s.g.bet, stats: { ride: { m: net, b: s.g.bet, o: s.g.pick === 'tie' ? 1 : 0 }, hu: hustleEvBac(s.g.pick, c.winner, net) } });
    }
    drawn = c.p.length + c.b.length;
  } else if (T.game === 'uth') {
    T.board = T.board5.slice(); T.street = 'show';
    const dl = best([...T.dealer, ...T.board]); T.dealerHand = CAT[dl.cat] + (dl.cat >= 1 ? '' : ", doesn't qualify");
    for (const s of inRound(T)) {
      const g = s.g; Object.assign(g, { dealer: T.dealer, board: T.board }); uthSettle(g);
      const refund = g.folded ? g.held : 0; g.held = 0;
      s.res = { net: r2(g.net), hand: g.myHand, res: g.res, money: uthRows(g) }; // money: main bet apart from Trips (the result word goes by the main bet)
      pay(T, s, g.payout + refund, { game: FEED.uth, net: g.net, wager: g.ante * 2 + g.trips + g.play, stats: { royal: g.royal, sside: g.trips ? 1 : 0, ride: { m: uthRows(g).main, b: g.ante * 2 }, hu: hustleEvUth(g, uthRows(g).main) } });
    }
  } else {
    const soft17 = T.game === 'fb' || T.game === 'mad', hits = () => { const t = total(T.dealer); return t.t < 17 || (soft17 && t.t === 17 && t.soft); };
    const dealerNat = T.dealer.length === 2 && total(T.dealer).t === 21;
    // same rule as settle(): the dealer plays out when any hand is still standing or a Push 22 / Buster bet is waiting
    const needed = inRound(T).some(s => s.g.side || s.g.bst || s.g.hands.some(h => total(h.cards).t <= 21 && !natural(h)));
    if (needed && !dealerNat) while (hits()) { T.dealer.push(draw(T)); drawn++; }
    for (const s of inRound(T)) {
      const g = s.g; g.dealer = T.dealer; g.deck = []; bjSettle(g); // the dealer is already played out, so settle() draws nothing
      const sweep = g.hands.length >= 3 && g.hands.every(h => h.res === 'win' || h.res === 'bj') ? 1 : 0;
      s.res = { net: r2(g.net), hands: g.hands.map(h => h.res), d22: !!g.d22, sideWin: g.sideWin || 0, money: bjRows(g) };
      // Madness: War + Match pay on top (g.sidePay, already in g.net); Absolute Madlad = won a hand doubled 3+ times
      const madlad = g.mode === 'mad' && g.hands[0].doubles >= 3 && ['win', 'bj'].includes(g.hands[0].res) ? { madlad: 1 } : {};
      pay(T, s, g.payout + (g.sidePay || 0), { game: FEED[T.game], net: g.net, wager: g.hands.reduce((a, h) => a + h.bet, 0) + (g.side || 0) + (g.pog || 0) + (g.bst || 0) + (g.tlx || 0) + (g.war || 0) + (g.match || 0), stats: { naturals: g.nat, sweep, ...styleStats(g), ...madlad, ride: { m: bjRows(g).main, b: g.bet, t: g.thr ? 1 : 0 }, hu: hustleEvBj(g, bjRows(g).main) } });
    }
  }
  const cents = n => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); // cents on every amount, site-wide
  // envy: one line per payment in T._envy (to, by, hand, amt); the server caps it per week and pays it after the save
  const ins = inRound(T), x = envyX(new Set(ins.map(s => s.id)).size);
  if (ins.length >= 2) for (const s of ins) {
    const e = envyOf(T, s); if (!e) continue; const amt = Math.round(e[1] * x * 100) / 100;
    for (const o of ins) if (o !== s) (T._envy ||= []).push({ id: o.id, name: o.name, by: s.id, byName: s.name, hand: e[0], amt, x });
    log(T, `${s.name} hit ${e[0].toLowerCase()}: envy +$${cents(amt)} to the table${x > 1 ? ` (x${x}, ${new Set(ins.map(s => s.id)).size} players)` : ''}`);
  }
  const line = inRound(T).map(s => `${s.name} ${s.res.net > 0 ? '+$' + cents(s.res.net) : s.res.net < 0 ? '−$' + cents(-s.res.net) : 'push'}`).join(', ');
  if (line) log(T, `Round ${T.round}: ${line}`);
  // this seat's run at the table, for the hover card on /live (kept in the seat, no Redis): hands, wins, best win
  for (const s of inRound(T)) { const st = s.st ||= { n: 0, w: 0, top: 0 }; st.n++; if (s.res.net > 0) { st.w++; st.top = Math.max(st.top, s.res.net); } }
  T.phase = 'done'; T.nextAt = now + DONE_MS + (T.game === 'bac' ? drawn * BAC_MS : drawn * CARD_MS) + (T.game === 'uth' ? 900 : 0);
  T.seats.forEach(s => { if (s) s.dl = 0; });
}

function nextRound(T, now) {
  for (const [i, s] of T.seats.entries()) {
    if (!s) continue;
    if (s.left) { T.seats[i] = null; continue; }
    Object.assign(s, { bet: 0, side: 0, side2: 0, locked: false, g: null, dl: 0, dec: false });
  }
  T.dealer = []; T.board = []; T.board5 = null; T.bac = null; T.street = ''; T.deck = null; T.dealerHand = '';
  if (T.closing) return close(T, now);
  T.phase = T.pause ? 'paused' : 'bet'; T.deadline = 0;
  if (!seated(T).length) T.emptyAt ||= now; else T.emptyAt = 0;
}

/** moves the table along when a clock has run out. true = something changed (save it). */
export function tick(T, now) {
  if (!T.open) return false;
  let changed = false;
  // nobody touched it for 3 hours, or nobody sat for 30 minutes: close (any bets not dealt yet go back)
  if (T.phase !== 'act' && ((T.at && now - T.at > 3 * 3600e3) || (!seated(T).length && now - (T.emptyAt || T.openedAt || now) > 30 * 60e3))) { close(T, now); return true; }
  for (let k = 0; k < 40; k++) { // a few steps can be due at once (several clocks, then a street, then the dealer)
    if (T.phase === 'bet') { if (T.deadline && now >= T.deadline && maybeDeal(T, now)) { changed = true; continue; } break; }
    if (T.phase === 'act') {
      const s = deciding(T).find(x => x.dl && now >= x.dl);
      if (!s) break;
      const i = T.seats.indexOf(s), a = timeoutMove(T, s);
      move(T, i, a, now, 0); s.last = s.left ? 'Left' : a === 'fold' ? 'Fold (clock)' : 'Clock'; changed = true; continue;
    }
    if (T.phase === 'done') { if (now >= T.nextAt) { nextRound(T, now); changed = true; continue; } break; }
    break;
  }
  return changed;
}

// ---------- what everyone may see ----------
/** no deck, no UTH hole cards (except at showdown), dealer's hole card face down until the dealer plays */
export function publicView(T, now) {
  const show = T.phase === 'done';
  const dealer = T.game === 'uth' ? (show ? T.dealer : T.dealer.map(() => 'XX')) : T.dealer.map((c, k) => k === 1 && !show ? 'XX' : c);
  return { open: T.open, game: T.game, cfg: T.cfg, host: T.host || null, phase: T.phase, round: T.round, deadline: T.deadline, nextAt: T.nextAt,
    pause: !!T.pause, closing: !!T.closing, street: T.street, board: T.board || [], dealer, dealerHand: show ? T.dealerHand || '' : '',
    bac: T.game === 'bac' && T.bac ? T.bac : null, // baccarat: the coup is only ever stored once it's dealt and paid
    dealerTotal: T.game !== 'uth' && T.dealer.length ? (show ? total(T.dealer).t : null) : null, log: T.log, now, v: T.v,
    sideMax: sideMax(T), side2Max: side2Max(T), betMax: betMax(T), envyCfg: { cap: ENVY.cap, luck: ENVY.luck, crowd: ENVY.crowd, n: new Set((inRound(T).length ? inRound(T) : T.seats.filter(s => s && s.locked && s.bet)).map(s => s.id)).size, list: ENVY[T.game] || [] },
    fg: Object.keys(FEED).find(k => FEED[k] === featuredGame(now)) || null, // this week's Game of the Week, if it's a live game (date math, no Redis)
    seats: T.seats.map(s => s && { id: s.id, name: s.name, bet: s.bet, side: s.side, side2: s.side2 || 0, pick: s.pick || null, locked: s.locked, dl: s.dl, last: s.last, res: s.res, left: !!s.left, deciding: false, st: s.st || null, at: s.at || 0,
      ...(s.g ? T.game === 'uth' ? { play: s.g.play, folded: s.g.folded, cards: show && !s.g.folded ? s.g.me : ['XX', 'XX'], dec: !!s.dec }
        : s.g.hands ? { hands: s.g.hands.map(h => ({ cards: h.cards, bet: h.bet, free: h.free || 0, done: !!h.done, doubled: !!h.doubled, doubles: h.doubles || 0, res: h.res || null, won: h.res ? h.won : null, t: total(h.cards).t, soft: total(h.cards).soft })), active: s.g.active, sides: s.g.sides || null } : {} : {}) })
    .map((s, i) => s && { ...s, deciding: deciding(T).includes(T.seats[i]) }) };
}
/** your own UTH cards (+ what you have so far) */
export function mine(T, i) {
  const s = T.seats[i]; if (!s || !s.g || T.game !== 'uth') return null;
  const cs = [...s.g.me, ...(T.board || [])];
  return { cards: s.g.me, hand: cs.length >= 5 ? CAT[best(cs).cat] : null };
}
