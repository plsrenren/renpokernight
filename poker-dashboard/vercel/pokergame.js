// The poker room's game rules (no storage, no network): one no-limit Texas Hold'em table, 8 seats, play chips.
// Everything works on one plain table object T that _poker.js loads from Redis, changes here, and saves back.
// Time never "runs" on the server: a turn has a deadline and the next hand has a start time, and whichever client
// notices first asks the server to tick (see tick()). All functions take `now` (ms) so they are easy to test.
//
// Seat fields: id, name, stack, pend (top-up waiting for the next hand), buyins (all chips brought this sitting),
//   hand state: cards, bet (this street), total (this hand), folded, allIn, acted, last (label), show
//   flags: out (sitting out), timeouts (in a row), left (left mid-hand: already cashed out, removed after the hand)
// Host extras: cfg.straddle (the player after the big blind always posts 2x BB and acts last before the flop),
//   T.bomb (x BB everyone puts in on the next hand, which skips pre-flop betting; 0 = none), T.bombHand (this hand is one),
//   T.nit ({ amt, need: [ids] } while a nit game runs: whoever is last to win a pot pays everyone else amt),
//   T.nitNext ({ amt } = a nit game starts with the next hand).
// Test players (host only): bot seats (s.bot, ids 'bot:N') play on fake chips and are never paid out. While a bot is at the table every
//   real player's sitting is a test from the next hand (s.test): s.back = their stack then (+ top-ups), and that is exactly what they get when
//   they leave, win or lose, so play against bots never moves a balance.
//   Free seats (s.free): while a bot sits, buying in and topping up cost nothing (the caller skips takeChips) and leaving pays nothing.
//   Free seat (host's gift, cfg.gift = $ amount, 0 = off): a real seat bought by the house, no strings: the chips are the player's and
//   leaving pays the whole stack like any other seat. One per person per room opening (T.gifted = ids who took one); never at a test table.
//   s.gift = what the house put in (shows a FREE tag). The caller checks server membership and skips takeChips.
//   A free seat keeps the table a test table even after the bots leave, so nobody's real chips can end up with it. Every extra kicks in at the start of a hand, never mid-hand.
// Private games (Nov 30 2026, Renato: staff only): cfg.priv = the starting stack ($, 0 = a normal room). Everyone sits with exactly that,
//   free; a rebuy (topUp) adds the same amount again, any time, no asking, no limit. Casino chips never move: cashOut pays nothing and
//   T._out stays empty. T.led = { id: { name, n (buy-ins), in, out } } is the ledger; closeRoom hands it to _poker.js as T._ledger (posted
//   in #the-table if the host asked) and keeps it on the closed table as T.lastLed so the page can show the final numbers. Hands are
//   tagged rec.priv: My hands keeps them, poker room titles don't count them. The group settles the real money themselves, off the site.
// Practice tables (T.practice, T.owner): anyone signed in can start their own table against 1-7 bots, open room or not (openPractice).
//   Play money only: everyone's chips are fake, rebuys are free, nothing is ever paid out, no feed lines, rewards or accolades.
//   Only the owner is a real player, and hands only get dealt while they're in (no bots-only hands burning Redis commands).
//   Bots play their cards (botMove: equity by quick simulation vs pot odds) in a style (STYLES) picked from the owner's level.
// Hand histories: each hand is written down as it's played (T.rec: who sat where with what, everyone's cards, then events in order).
//   When the next hand starts (or the room closes) the finished record moves to T._hands and _poker.js saves it for 90 days.
//   Events: ['post', seat, amt, 'sb'|'bb'|'straddle'|'bomb'], ['act', seat, 'f'|'x'|'c'|'b'|'r', amt, allIn] (c: chips added; b/r: total
//   bet this street), ['board', cards], ['board2', cards] (run it twice), ['ret', seat, amt] (uncalled), ['show', seat, cards, hand name],
//   ['win', seat, amt, 'main'|'side'|'run1'|'run2'|'', hand name], ['rabbit', cards, name], ['note', text]. Hidden cards stay on the server:
//   each player only ever gets their own cards back, plus the ones that were shown to the table.
// Lives at the site root (not in api/) so the browser can load it too: guests play practice tables entirely on their own device
// (no sign-in, no server calls). api/_pokergame.js re-exports it for the server. Fair shuffles from crypto.getRandomValues (browser + Node 20).
const randomInt = n => { const a = new Uint32Array(1), lim = Math.floor(0x100000000 / n) * n; let x; do { globalThis.crypto.getRandomValues(a); x = a[0]; } while (x >= lim); return x % n; };

export const SEATS = 8;
export const STAKES = [[1, 2], [2, 5], [5, 10]];
export const MIN_BUYS = [20, 40, 100];
export const MAX_BUYS = [100, 200, 500, 1000];
export const TURNS = [15, 20, 30];
export const BOMBS = [2, 5, 10];   // bomb pot, x the big blind
export const NITS = [2, 5, 10];    // nit game payment to each player, x the big blind
export const DEFAULT_CFG = { sb: 1, bb: 2, min: 40, max: 200, turn: 20, straddle: false, gift: 0 };
export const GIFT_MIN = 10;
export const PRIV_STACKS = [25, 50, 100, 200, 500, 1000]; // quick picks for a private game's starting stack (= every rebuy)
export const PRIV_MIN = 10, PRIV_MAX = 10000;             // a private game's stack can be any whole amount in this range (Renato, Nov 30 2026)
export const PRIV_BLINDS = [[0.25, 0.5], [0.5, 1], [1, 2], [2, 5], [5, 10], [25, 50]]; // quick picks; private games take any blinds in cents (Renato: usually $0.25/$0.50)
/** a private game's blinds: whole dollars, small blind 1-500, big blind from the small blind up to 1,000 (chips move in whole dollars) */
const isCents = x => Number.isFinite(x) && Math.abs(x * 100 - Math.round(x * 100)) < 1e-6;
export const cents = x => Math.round(x * 100) / 100; // every amount stays on whole cents (private games can play $0.25/$0.50)
export const privBlinds = (sb, bb) => { sb = +sb; bb = +bb; return isCents(sb) && isCents(bb) && sb >= 0.01 && sb <= 500 && bb >= sb && bb <= 1000 ? [cents(sb), cents(bb)] : null; };
export const privStack = x => { x = +x; return Number.isInteger(x) && x >= PRIV_MIN && x <= PRIV_MAX ? x : 0; };        // a host's free seat: any whole amount from $10 up to the max buy-in
const LOG_KEEP = 40, SIT_OUT_AFTER = 2; // timeouts in a row before you're sat out

export const fresh = () => ({ v: 0, open: false, cfg: { ...DEFAULT_CFG }, gifted: [], seats: Array(SEATS).fill(null), hand: 0, hid: '', button: -1,
  board: [], deck: [], pot: 0, curBet: 0, minRaise: 2, toAct: -1, street: '', phase: 'idle', deadline: 0, nextAt: 0,
  pauseReq: false, closeReq: false, res: null, log: [], rec: null, at: 0, emptyAt: 0, bomb: 0, bombHand: false, nit: null, nitNext: null });

// ---------- cards ----------
const RANKS = '23456789TJQKA';
const rv = c => RANKS.indexOf(c[0]) + 2;
export const newDeck = () => { const d = []; for (const r of RANKS) for (const s of 'shdc') d.push(r + s);
  for (let k = d.length - 1; k > 0; k--) { const j = randomInt(k + 1); [d[k], d[j]] = [d[j], d[k]]; } return d; };
const PL = { 2: 'Twos', 3: 'Threes', 4: 'Fours', 5: 'Fives', 6: 'Sixes', 7: 'Sevens', 8: 'Eights', 9: 'Nines', 10: 'Tens', 11: 'Jacks', 12: 'Queens', 13: 'Kings', 14: 'Aces' };
const RN = { 10: '10', 11: 'J', 12: 'Q', 13: 'K', 14: 'A' };
const rn = r => RN[r] || String(r);
const SYM = { s: '♠', h: '♥', d: '♦', c: '♣' };
export const cardText = c => rn(rv(c)) + SYM[c[1]];

function score5(cs) {
  const rs = cs.map(rv).sort((a, b) => b - a), fl = cs.every(c => c[1] === cs[0][1]);
  const cnt = {}; rs.forEach(r => cnt[r] = (cnt[r] || 0) + 1);
  const g = Object.entries(cnt).map(([r, n]) => [+r, n]).sort((a, b) => b[1] - a[1] || b[0] - a[0]);
  const u = [...new Set(rs)]; let st = 0;
  if (u.length === 5) { if (u[0] - u[4] === 4) st = u[0]; else if (u.join() === '14,5,4,3,2') st = 5; }
  let cat, ks;
  if (st && fl) { cat = 8; ks = [st]; }
  else if (g[0][1] === 4) { cat = 7; ks = [g[0][0], g[1][0]]; }
  else if (g[0][1] === 3 && g[1][1] === 2) { cat = 6; ks = [g[0][0], g[1][0]]; }
  else if (fl) { cat = 5; ks = rs; }
  else if (st) { cat = 4; ks = [st]; }
  else if (g[0][1] === 3) { cat = 3; ks = g.map(x => x[0]); }
  else if (g[0][1] === 2 && g[1][1] === 2) { cat = 2; ks = g.map(x => x[0]); }
  else if (g[0][1] === 2) { cat = 1; ks = g.map(x => x[0]); }
  else { cat = 0; ks = rs; }
  let v = cat; for (let i = 0; i < 5; i++) v = v * 15 + (ks[i] || 0);
  return { v, cat, ks, cards: cs };
}
/** best 5 of 5 to 7 cards: { v (bigger wins), cat, ks, cards } */
export function best(cs) {
  let b = null; const n = cs.length;
  for (let a = 0; a < n; a++) for (let b1 = a + 1; b1 < n; b1++) for (let c = b1 + 1; c < n; c++) for (let d = c + 1; d < n; d++) for (let e = d + 1; e < n; e++) {
    const s = score5([cs[a], cs[b1], cs[c], cs[d], cs[e]]); if (!b || s.v > b.v) b = s;
  }
  return b;
}
export function describe(h) {
  const k = h.ks;
  return [`${rn(k[0])} high`, `Pair of ${PL[k[0]]}`, `Two pair, ${PL[k[0]]} and ${PL[k[1]]}`, `Three ${PL[k[0]]}`, `Straight, ${rn(k[0])} high`,
    `Flush, ${rn(k[0])} high`, `Full house, ${PL[k[0]]} full of ${PL[k[1]]}`, `Four ${PL[k[0]]}`, k[0] === 14 ? 'Royal flush' : `Straight flush, ${rn(k[0])} high`][h.cat];
}

// ---------- helpers ----------
const $ = n => '$' + (Math.round(n * 100) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); // cents on every amount (Renato, Nov 25 2026)
const inHand = s => s && s.cards.length > 0;
const canAct = s => inHand(s) && !s.folded && !s.allIn;
const alive = T => T.seats.filter(s => inHand(s) && !s.folded);
export const potTotal = T => T.pot + T.seats.reduce((a, s) => a + (s ? s.bet : 0), 0);
export const seatOf = (T, id) => T.seats.findIndex(s => s && !s.left && s.id === id);
function nextSeat(T, from, pred) { for (let k = 1; k <= SEATS; k++) { const j = (from + k + SEATS) % SEATS; if (pred(T.seats[j], j)) return j; } return -1; }
/** adds an event to the hand being written down */
const rec = (T, ...ev) => { if (T.rec) T.rec.ev.push(ev); };
/** the hand that just finished goes out to be saved (a hand cut off half way is dropped) */
function flushRec(T) { if (T.rec && T.phase !== 'hand' && T.rec.ev.some(e => e[0] === 'win')) (T._hands ||= []).push(T.rec); T.rec = null; }
function log(T, text) { T.log.push(text); if (T.log.length > LOG_KEEP) T.log.splice(0, T.log.length - LOG_KEEP); }
function move(s, a) { a = cents(Math.max(0, Math.min(a, s.stack))); s.stack = cents(s.stack - a); s.bet = cents(s.bet + a); s.total = cents(s.total + a); if (s.stack === 0) s.allIn = true; return a; }
const blank = () => ({ cards: [], bet: 0, total: 0, folded: false, allIn: false, acted: false, last: '', show: false });
/** chips owed back to players after a change: [{ id, name, amt, net }] is pushed onto T._out (paid by _poker.js after saving) */
function cashOut(T, s, why) {
  let amt = Math.round((s.stack + (s.pend || 0)) * 100) / 100;
  if (s.priv) { const l = ledOf(T, s); l.out = Math.round((l.out + amt) * 100) / 100; log(T, `${s.name} ${why} with ${$(amt)}`); s.stack = 0; s.pend = 0; return 0; }
  if (s.bot) { log(T, `${s.name} ${why}`); s.stack = 0; s.pend = 0; return 0; }
  if (s.test) { log(T, `${s.name} ${why} with ${$(amt)} (test table: ${$(s.back)} back)`); amt = s.back; (T._out ||= []).push({ id: s.id, name: s.name, amt, net: Math.round((amt - s.buyins) * 100) / 100, test: true }); s.stack = 0; s.pend = 0; return amt; }
  (T._out ||= []).push({ id: s.id, name: s.name, amt, net: Math.round((amt - s.buyins) * 100) / 100 });
  log(T, `${s.name} ${why} with ${$(amt)}`);
  s.stack = 0; s.pend = 0;
  return amt;
}

const ledOf = (T, s) => ((T.led ||= {})[s.id] ||= { name: s.name, n: 0, in: 0, out: 0 });
/** the private game's ledger as rows (players still sitting count their stack as out so far), biggest net first */
export function ledgerRows(T) {
  const sit = {}; T.seats.forEach(s => { if (s && s.priv && !s.left) sit[s.id] = Math.round((s.stack + (s.pend || 0) + (T.phase === 'hand' ? s.total : 0)) * 100) / 100; });
  return Object.entries(T.led || {}).map(([id, l]) => { const out = Math.round((l.out + (sit[id] || 0)) * 100) / 100; return { id, name: l.name, n: l.n, in: l.in, out, net: Math.round((out - l.in) * 100) / 100, seated: id in sit }; })
    .sort((a, b) => b.net - a.net || a.name.localeCompare(b.name));
}

// ---------- hands ----------
/** Starts the next hand if it can (or pauses / closes the room if the host asked). */
export function startHand(T, now) {
  flushRec(T);
  T.seats = T.seats.map(s => s && s.left ? null : s);
  if (T.closeReq) return closeRoom(T, now);
  if (T.pauseReq) { T.pauseReq = false; T.phase = 'paused'; T.toAct = -1; T.res = null; T.board = []; T.seats.forEach(s => s && Object.assign(s, blank())); log(T, 'The host paused the game'); return; }
  markTest(T);
  T.seats.forEach(s => {
    if (!s) return;
    if (s.bot && s.stack <= 0) { s.stack = T.cfg.max; s.out = false; log(T, `${s.name} rebuys`); }
    if (s.pend) { s.stack = cents(s.stack + s.pend); log(T, `${s.name} topped up ${$(s.pend)}`); s.pend = 0; }
    Object.assign(s, blank());
  });
  const ok = (s) => s && !s.out && s.stack > 0;
  const live = T.seats.filter(ok);
  T.res = null; T.board = []; T.pot = 0; T.rabbit = null; T.rabbitBy = ''; T.rit = null; T.board2 = null;
  if (live.length < 2 || (T.practice && !live.some(s => !s.bot))) { T.phase = 'idle'; T.toAct = -1; T.nextAt = 0; return; }
  if (T.nitNext) { T.nit = { amt: T.nitNext.amt, need: T.seats.filter(s => s && !s.left).map(s => s.id) }; T.nitNext = null; log(T, `Nit game on: the last player to win a pot pays everyone ${$(T.nit.amt)}`); }
  T.hand++; T.hid = Math.random().toString(36).slice(2, 10);
  T.deck = newDeck(); T.street = 'pre'; T.phase = 'hand'; T.runout = false;
  T.button = nextSeat(T, T.button, ok);
  const heads = live.length === 2;
  const sb = heads ? T.button : nextSeat(T, T.button, ok), bb = nextSeat(T, sb, ok);
  log(T, `Hand #${T.hand}`);
  for (let r = 0; r < 2; r++) for (let k = 0; k < SEATS; k++) { const s = T.seats[(sb + k) % SEATS]; if (ok(s)) s.cards.push(T.deck.pop()); }
  T.rec = { n: T.hand, hid: T.hid, at: now, sb: T.cfg.sb, bb: T.cfg.bb, btn: T.button, test: testTable(T), ...(T.practice ? { practice: true } : {}), ...(T.cfg.priv ? { priv: true } : {}), cards: {}, ev: [],
    seats: T.seats.map((s, i) => inHand(s) ? { i, id: s.id, name: s.name, stack: s.stack, ...(s.bot ? { bot: true } : {}) } : null).filter(Boolean) };
  T.seats.forEach((s, i) => { if (inHand(s)) T.rec.cards[i] = s.cards.slice(); });
  T.bombHand = T.bomb > 0;
  if (T.bombHand) { // bomb pot: no blinds, everyone puts the same in and the cards start on the flop
    const amt = T.bomb * T.cfg.bb; T.bomb = 0;
    log(T, `Bomb pot: everyone puts in ${$(amt)}`);
    T.seats.forEach((s, i) => { if (inHand(s)) { rec(T, 'post', i, move(s, amt), 'bomb'); s.last = 'Bomb'; s.acted = true; } });
    T.curBet = Math.max(...T.seats.filter(inHand).map(s => s.bet));
    return endStreet(T, now);
  }
  rec(T, 'post', sb, move(T.seats[sb], T.cfg.sb), 'sb'); T.seats[sb].last = 'SB';
  rec(T, 'post', bb, move(T.seats[bb], T.cfg.bb), 'bb'); T.seats[bb].last = 'BB';
  let last = bb;
  if (T.cfg.straddle && live.length >= 3) { const st = nextSeat(T, bb, ok); rec(T, 'post', st, move(T.seats[st], 2 * T.cfg.bb), 'straddle'); T.seats[st].last = 'Straddle'; last = st; }
  T.curBet = Math.max(T.cfg.bb, ...T.seats.map(s => s ? s.bet : 0));
  T.minRaise = T.curBet;
  return nextTurn(T, last, now);
}
/** finds who acts after seat i; ends the street if nobody needs to */
function nextTurn(T, i, now) {
  if (alive(T).length === 1) return winUncontested(T, now);
  const n = nextSeat(T, i, s => canAct(s) && (!s.acted || s.bet < T.curBet));
  if (n < 0 || (T.seats.filter(canAct).length === 1 && T.seats[n].bet >= T.curBet)) return endStreet(T, now);
  T.toAct = n; T.deadline = now + (T.seats[n].bot ? (T.practice ? 600 + Math.random() * 700 : 900 + Math.random() * 1300) : T.cfg.turn * 1000); // bots think a bit quicker at practice tables
  if (T.seats[n].out) return act(T, n, T.seats[n].bet < T.curBet ? 'fold' : 'check', 0, now, true);
}
/** A player's move. kind = fold | check | call | raise (to = their total bet this street). Returns an error string or undefined. */
export function act(T, i, kind, to, now, auto = false) {
  if (T.phase !== 'hand' || T.toAct !== i) return "It's not your turn.";
  const s = T.seats[i], toCall = T.curBet - s.bet;
  if (kind === 'check' && toCall > 0) { if (!auto) return 'You need to call or fold.'; kind = 'fold'; }
  if (kind === 'raise') {
    to = T.cfg.priv ? cents(+to) : Math.floor(+to); // private games bet in cents, the casino room in whole dollars
    const maxTo = s.bet + s.stack, minTo = Math.min(maxTo, T.curBet === 0 ? T.cfg.bb : T.curBet + T.minRaise);
    if (!Number.isFinite(to)) return 'Pick an amount.';
    if (maxTo <= T.curBet) kind = 'call';
    else if (!T.seats.some((q, j) => j !== i && canAct(q))) kind = toCall > 0 ? 'call' : 'check';
    else if (to < minTo) return `The smallest raise is to ${$(minTo)}.`;
    else to = Math.min(to, maxTo);
  }
  if (kind === 'call' && toCall <= 0) kind = 'check';
  if (!['fold', 'check', 'call', 'raise'].includes(kind)) return 'Unknown move.';
  if (!auto) s.timeouts = 0;
  const tag = auto && !s.out ? ' (timed out)' : '';
  if (kind === 'fold') { s.folded = true; s.last = 'Fold'; log(T, `${s.name} folds${tag}`); rec(T, 'act', i, 'f'); if (auto && T.rec) (T.rec.afk ||= []).push(i); } // afk: timer folds (the AFK title)
  else if (kind === 'check') { s.last = 'Check'; log(T, `${s.name} checks${tag}`); rec(T, 'act', i, 'x'); }
  else if (kind === 'call') { const a = move(s, toCall); rec(T, 'act', i, 'c', a, s.allIn ? 1 : 0); s.last = s.allIn ? 'All in' : `Call ${$(a)}`; log(T, `${s.name} calls ${$(a)}${s.allIn ? ' and is all in' : ''}`); }
  else {
    const by = cents(to - T.curBet), wasBet = T.curBet === 0;
    move(s, to - s.bet);
    if (by >= T.minRaise) { T.minRaise = by; T.seats.forEach((q, j) => { if (j !== i && canAct(q)) q.acted = false; }); }
    else T.seats.forEach((q, j) => { if (j !== i && canAct(q) && q.bet < to) q.acted = false; }); // short all-in: only re-opens for people who still owe chips
    T.curBet = Math.max(T.curBet, to);
    rec(T, 'act', i, wasBet ? 'b' : 'r', to, s.allIn ? 1 : 0);
    s.last = s.allIn ? `All in ${$(to)}` : wasBet ? `Bet ${$(to)}` : `Raise ${$(to)}`;
    log(T, `${s.name} ${s.allIn ? 'is all in for' : wasBet ? 'bets' : 'raises to'} ${$(to)}`);
  }
  s.acted = true;
  if (auto && !s.out) { s.timeouts = (s.timeouts || 0) + 1; if (s.timeouts >= SIT_OUT_AFTER) { s.out = true; log(T, `${s.name} is sat out after ${SIT_OUT_AFTER} timeouts`); } }
  nextTurn(T, i, now);
}
function collect(T) { T.seats.forEach(s => { if (!s) return; T.pot = cents(T.pot + s.bet); s.bet = 0; s.acted = false; if (inHand(s) && !s.folded) s.last = s.allIn ? 'All in' : ''; }); T.curBet = 0; T.minRaise = T.cfg.bb; }
function deal(T) {
  T.deck.pop();
  if (T.street === 'pre') { T.board.push(T.deck.pop(), T.deck.pop(), T.deck.pop()); T.street = 'flop'; log(T, `Flop: ${T.board.map(cardText).join(' ')}`); rec(T, 'board', T.board.slice()); }
  else { T.board.push(T.deck.pop()); T.street = T.street === 'flop' ? 'turn' : 'river'; log(T, `${T.street === 'turn' ? 'Turn' : 'River'}: ${cardText(T.board[T.board.length - 1])}`); rec(T, 'board', T.board.slice(-1)); }
}
function endStreet(T, now) {
  T.toAct = -1;
  collect(T);
  if (T.street === 'river') return showdown(T, now);
  if (T.seats.filter(canAct).length <= 1) { // nobody left to bet: turn everyone's cards up and run the board out
    alive(T).forEach(s => s.show = true);
    // run it twice: everyone still in gets asked (bots answer at once); all yes = two boards, each worth half of every pot
    if (T.cfg.rit !== false && !T.bombHand) {
      const live = alive(T), bots = live.filter(s => s.bot), yesBots = bots.filter(() => Math.random() < .7).map(s => s.id);
      T.rit = { need: live.filter(s => !s.bot).map(s => s.id), yes: yesBots };
      if (yesBots.length < bots.length) { log(T, 'A test player wants it once'); return ritDone(T, false, now); }
      if (!T.rit.need.length) return ritDone(T, true, now); // only bots, and they all said yes
      T.toAct = -1; T.deadline = now + RIT_MS;
      log(T, 'All in: run it twice?');
      return;
    }
    return runOut(T, now, false);
  }
  deal(T);
  T.runout = false;
  return nextTurn(T, T.button, now);
}
const RIT_MS = 9000;
/** an all-in player's answer to "run it twice?" (any no, or the timer running out, = once) */
export function ritVote(T, i, yes, now) {
  const s = T.seats[i];
  if (T.phase !== 'hand' || !T.rit || !s || !T.rit.need.includes(s.id)) return 'Nothing to answer right now.';
  if (!yes) { log(T, `${s.name} wants it once`); return ritDone(T, false, now); }
  if (!T.rit.yes.includes(s.id)) { T.rit.yes.push(s.id); log(T, `${s.name} wants it twice`); }
  if (T.rit.need.every(id => T.rit.yes.includes(id))) return ritDone(T, true, now);
}
function ritDone(T, twice, now) { T.rit = null; return runOut(T, now, twice); }
function runOut(T, now, twice) {
  T.runout = true;
  if (!twice) { while (T.street !== 'river') deal(T); return showdown(T, now); }
  const start = T.board.slice(), street = T.street, evAt = T.rec ? T.rec.ev.length : 0, n0 = start.length;
  while (T.street !== 'river') deal(T);
  const first = T.board.slice();
  T.board = start; T.street = street;
  while (T.street !== 'river') deal(T);
  const second = T.board.slice();
  T.board = first; T.board2 = second;
  if (T.rec) { T.rec.ev.length = evAt; rec(T, 'board', first.slice(n0)); rec(T, 'board2', second.slice(n0)); } // (start itself grew during run 2)
  log(T, `Run it twice. Second board: ${second.map(cardText).join(' ')}`);
  return showdown(T, now, second);
}
/** nit game: pot winners are safe; when one player is left without a win, they pay everyone else and the nit game ends */
function nitCheck(T) {
  const N = T.nit; if (!N || !T.res) return;
  const seated = T.seats.filter(s => s && !s.left), won = T.res.win.map(i => T.seats[i] && T.seats[i].id);
  N.need = N.need.filter(id => seated.some(s => s.id === id) && !won.includes(id));
  if (N.need.length > 1) return;
  T.nit = null;
  const nit = seated.find(s => s.id === N.need[0]), others = seated.filter(s => s !== nit);
  if (!nit || !others.length) { log(T, 'The nit game is over'); return; }
  const each = Math.min(N.amt, Math.floor(Math.round(nit.stack * 100) / others.length) / 100);
  others.forEach(s => s.stack = cents(s.stack + each)); nit.stack = cents(nit.stack - each * others.length);
  log(T, `${nit.name} is the last nit and pays everyone ${$(each)}`); rec(T, 'note', `${nit.name} is the last nit and pays everyone ${$(each)}`);
  T.res.sub = `${nit.name} is the nit: pays ${$(each)} each`;
}
function finish(T, now, ms) {
  T.phase = 'done'; T.toAct = -1; T.deck = [];
  T.nextAt = now + ms;
  nitCheck(T);
  T.seats.forEach(s => { if (s && !s.left && s.stack <= 0 && !s.pend) { s.out = true; } });
}
function winUncontested(T, now) {
  const w = alive(T)[0], amt = potTotal(T), wi = T.seats.indexOf(w);
  const unc = Math.max(0, w.bet - Math.max(0, ...T.seats.map((s, j) => s && j !== wi ? s.bet : 0))); // the part of the last bet nobody called
  if (unc > 0) rec(T, 'ret', wi, unc);
  rec(T, 'win', wi, amt - unc, '');
  T.seats.forEach(s => { if (s) s.bet = 0; }); T.pot = 0;
  w.stack = cents(w.stack + amt); w.last = 'Wins';
  T.res = { banner: `${w.name} takes ${$(amt)}`, sub: 'Everyone else folded', hl: [], win: [T.seats.indexOf(w)], fold: true };
  log(T, `${w.name} takes ${$(amt)}`);
  // rabbit hunt: the board that would have come, dealt the normal way (burn + card) from what's left; only shown if someone asks
  if (T.board.length < 5 && !T.bombHand) { const d = T.deck.slice(), r = []; let n = T.board.length; while (n < 5) { d.pop(); if (n === 0) { r.push(d.pop(), d.pop(), d.pop()); n = 3; } else { r.push(d.pop()); n++; } } T.rabbit = r; }
  finish(T, now, 4500);
}
/** After everyone folded to you: turn your cards up for the table (you won, so you choose; mucking = doing nothing). */
export function showCards(T, i, now) {
  const s = T.seats[i];
  if (T.phase !== 'done' || !T.res || !T.res.fold || !s || !T.res.win.includes(i)) return 'Nothing to show right now.';
  if (s.show) return;
  s.show = true; log(T, `${s.name} shows ${s.cards.map(cardText).join(' ')}`); rec(T, 'show', i, s.cards.slice());
  T.nextAt = Math.max(T.nextAt, now + 3000);
}
/** Rabbit hunt: anyone who was dealt in can turn up the board that never came (once per hand, for everyone). */
export function rabbitHunt(T, i, now) {
  const s = T.seats[i];
  if (T.phase !== 'done' || !T.rabbit || !s || !s.cards.length) return 'No rabbit to hunt this hand.';
  if (T.rabbitBy) return;
  T.rabbitBy = s.name; log(T, `${s.name} rabbit hunts: ${T.rabbit.map(cardText).join(' ')}`); rec(T, 'rabbit', T.rabbit.slice(), s.name);
  T.nextAt = Math.max(T.nextAt, now + 3500);
}
function showdown(T, now, board2 = null) {
  if (board2) return showdown2(T, now, board2);
  const live = alive(T);
  live.forEach(s => { s.show = true; s.best = best([...s.cards, ...T.board]); });
  const levels = [...new Set(live.map(s => s.total))].sort((a, b) => a - b);
  let prev = 0; const pots = [];
  const dist = s => (T.seats.indexOf(s) - T.button + SEATS) % SEATS;
  levels.forEach((L, li) => {
    let amt = 0; T.seats.forEach(s => { if (s) amt += Math.max(0, Math.min(s.total, L) - prev); });
    if (li === levels.length - 1) T.seats.forEach(s => { if (s && s.total > L) amt += s.total - L; });
    amt = cents(amt);
    const elig = live.filter(s => s.total >= L), top = Math.max(...elig.map(s => s.best.v));
    const w = elig.filter(s => s.best.v === top).sort((a, b) => (dist(a) || SEATS) - (dist(b) || SEATS)); // odd chip: first left of the button
    const share = Math.floor(Math.round(amt * 100) / w.length) / 100, odd = cents(amt - share * w.length); // odd cent(s) to the first winner
    w.forEach((s, k) => s.stack = cents(s.stack + share + (k === 0 ? odd : 0)));
    if (amt > 0) pots.push({ amt, w, refund: elig.length === 1 && levels.length > 1 && li === levels.length - 1, got: w.map((s, k) => cents(share + (k === 0 ? odd : 0))) });
    prev = L;
  });
  T.pot = 0;
  const real = pots.filter(p => !p.refund), main = real[0] || pots[0];
  const winners = [...new Set(real.flatMap(p => p.w))];
  winners.forEach(s => s.last = 'Wins');
  const names = main.w.map(s => s.name).join(' & ');
  T.res = { banner: `${names} ${main.w.length > 1 ? 'split' : 'wins'} ${$(main.amt)}`, sub: describe(main.w[0].best), hl: main.w[0].best.cards, win: winners.map(s => T.seats.indexOf(s)) };
  live.forEach(s => log(T, `${s.name} shows ${s.cards.map(cardText).join(' ')} (${describe(s.best)})`));
  if (T.rec) {
    const ix = s => T.seats.indexOf(s);
    pots.filter(p => p.refund).forEach(p => rec(T, 'ret', ix(p.w[0]), p.amt));
    live.forEach(s => rec(T, 'show', ix(s), s.cards.slice(), describe(s.best)));
    real.forEach((p, k) => p.w.forEach((s, j) => rec(T, 'win', ix(s), p.got[j], real.length > 1 ? (k === 0 ? 'main' : 'side') : '', describe(s.best))));
  }
  pots.forEach((p, k) => log(T, p.refund ? `${p.w[0].name} gets ${$(p.amt)} back (uncalled)`
    : `${p.w.map(s => s.name).join(' & ')} ${p.w.length > 1 ? 'split' : 'wins'} ${real.length > 1 ? (k === 0 ? 'the main pot' : 'a side pot') + ' of ' : ''}${$(p.amt)}`));
  live.forEach(s => delete s.best);
  finish(T, now, T.runout ? 8000 : 6000);
}
/** run it twice: every pot is split in half (odd chip to run 1) and each half goes to the best hand on its own board */
function showdown2(T, now, board2) {
  const live = alive(T), boards = [T.board, board2];
  live.forEach(s => { s.show = true; s.bests = boards.map(b => best([...s.cards, ...b])); });
  const levels = [...new Set(live.map(s => s.total))].sort((a, b) => a - b);
  const dist = s => (T.seats.indexOf(s) - T.button + SEATS) % SEATS;
  let prev = 0; const won = new Map(), runs = [[], []];
  levels.forEach((L, li) => {
    let amt = 0; T.seats.forEach(s => { if (s) amt += Math.max(0, Math.min(s.total, L) - prev); });
    if (li === levels.length - 1) T.seats.forEach(s => { if (s && s.total > L) amt += s.total - L; });
    amt = cents(amt);
    const elig = live.filter(s => s.total >= L);
    if (elig.length === 1) { elig[0].stack = cents(elig[0].stack + amt); if (amt > 0) { log(T, `${elig[0].name} gets ${$(amt)} back (uncalled)`); rec(T, 'ret', T.seats.indexOf(elig[0]), amt); } prev = L; return; }
    const ac = Math.round(amt * 100);
    [Math.ceil(ac / 2) / 100, Math.floor(ac / 2) / 100].forEach((half, r) => {
      const top = Math.max(...elig.map(s => s.bests[r].v));
      const w = elig.filter(s => s.bests[r].v === top).sort((a, b) => (dist(a) || SEATS) - (dist(b) || SEATS));
      const share = Math.floor(Math.round(half * 100) / w.length) / 100;
      const got = w.map((s, k) => { const g = cents(share + (k === 0 ? half - share * w.length : 0)); s.stack = cents(s.stack + g); won.set(s, cents((won.get(s) || 0) + g)); return g; });
      if (half > 0) runs[r].push({ amt: half, w, got });
    });
    prev = L;
  });
  T.pot = 0;
  const winners = [...won.keys()];
  winners.forEach(s => s.last = 'Wins');
  const name = r => runs[r].length ? [...new Set(runs[r][0].w.map(s => s.name))].join(' & ') : '';
  const n1 = name(0), n2 = name(1);
  T.res = { banner: n1 === n2 ? `${n1} wins both runs` : `Run 1: ${n1} · Run 2: ${n2}`, sub: `Pot split over two boards`, hl: [], win: winners.map(s => T.seats.indexOf(s)), twice: true,
    runs: [0, 1].map(r => ({ names: name(r), hand: runs[r].length ? describe(runs[r][0].w[0].bests[r]) : '' })) };
  live.forEach(s => log(T, `${s.name} shows ${s.cards.map(cardText).join(' ')}`));
  live.forEach(s => rec(T, 'show', T.seats.indexOf(s), s.cards.slice(), describe(s.bests[0])));
  [0, 1].forEach(r => runs[r].forEach(p => p.w.forEach((s, j) => rec(T, 'win', T.seats.indexOf(s), p.got[j], 'run' + (r + 1), describe(s.bests[r])))));
  [0, 1].forEach(r => runs[r].forEach(p => log(T, `Run ${r + 1}: ${p.w.map(s => s.name).join(' & ')} ${p.w.length > 1 ? 'split' : 'wins'} ${$(p.amt)} (${describe(p.w[0].bests[r])})`)));
  live.forEach(s => delete s.bests);
  finish(T, now, 10000);
}

// ---------- the room ----------
/** Moves time forward: overdue turns time out, the next hand starts when it's due, an empty room closes after 30 min,
 *  a room nobody touched for 3 hours closes (everyone cashed out). Returns true if anything changed. */
export function tick(T, now) {
  if (!T.open) return false;
  const seated = T.seats.filter(s => s && !s.left).length;
  if (seated === 0 && T.phase !== 'hand' && !T.practice) { if (!T.emptyAt) { T.emptyAt = now; return true; } if (now - T.emptyAt > 30 * 60e3) { closeRoom(T, now); return true; } }
  if (T.at && now - T.at > 3 * 3600e3 && !T.practice) { closeRoom(T, now); return true; }
  if (T.phase === 'hand' && T.rit && now >= T.deadline) { log(T, 'No answer: running it once'); ritDone(T, false, now); return true; }
  if (T.phase === 'hand' && T.toAct >= 0 && now >= T.deadline && T.seats[T.toAct].bot) { const [k, to] = botMove(T, T.toAct); if (act(T, T.toAct, k, to, now)) act(T, T.toAct, T.curBet > T.seats[T.toAct].bet ? 'call' : 'check', 0, now); return true; }
  if (T.phase === 'hand' && T.toAct >= 0 && now >= T.deadline) { const s = T.seats[T.toAct]; act(T, T.toAct, T.curBet > s.bet ? 'fold' : 'check', 0, now, true); return true; }
  if ((T.phase === 'done' || T.phase === 'idle') && (T.closeReq || T.pauseReq || T.phase === 'done' ? now >= T.nextAt : canStart(T))) { startHand(T, now); return true; }
  return false;
}
const canStart = T => { const ok = T.seats.filter(s => s && !s.left && !s.out && s.stack > 0); return ok.length >= 2 && (!T.practice || ok.some(s => !s.bot)); };
/** Someone sits down with `amt` chips (already taken from their balance by the caller). Returns an error or undefined. */
export const testTable = T => T.seats.some(s => s && !s.left && (s.bot || s.free));
export function sit(T, me, idx, amt, now, free = false, gift = false) {
  if (!T.open) return 'The room is closed.';
  if (seatOf(T, me.id) >= 0) return "You're already sitting down.";
  if (!(idx >= 0 && idx < SEATS) || T.seats[idx]) return 'That seat is taken.';
  if (T.cfg.priv) { amt = T.cfg.priv; free = false; gift = false; }
  else if (gift) {
    const why = giftBlock(T, me.id); if (why) return why;
    amt = T.cfg.gift;
  } else if (amt < T.cfg.min || amt > T.cfg.max) return `Buy in for ${$(T.cfg.min)} to ${$(T.cfg.max)}.`;
  T.seats[idx] = { id: me.id, name: me.name, stack: amt, pend: 0, buyins: amt, out: false, timeouts: 0, ...blank() };
  T.emptyAt = 0;
  if (T.nit && !T.nit.need.includes(me.id)) T.nit.need.push(me.id);
  if (T.cfg.priv) { T.seats[idx].priv = true; const l = ledOf(T, T.seats[idx]); l.name = me.name; l.n++; l.in += amt; }
  else if (free && !T.seats.some(s => s && s.bot && !s.left)) { T.seats[idx] = null; return 'The test players just left. Try again.'; }
  if (free) Object.assign(T.seats[idx], { test: true, free: true, back: 0 });
  else if (testTable(T)) Object.assign(T.seats[idx], { test: true, back: amt });
  if (gift) { T.seats[idx].gift = amt; (T.gifted ||= []).push(me.id); }
  log(T, `${me.name} sits down with ${$(amt)}${T.cfg.priv ? '' : free ? ' (free test seat)' : gift ? ' (free seat from the house)' : ''}`);
  if (T.phase === 'idle' && canStart(T)) T.nextAt = now + 3000, T.phase = 'done';
}
/** Adds chips (already taken). Mid-hand they wait for the next hand. */
export function topUp(T, me, amt, t) {
  const i = seatOf(T, me.id); if (i < 0) return "You're not at the table.";
  const s = T.seats[i];
  if (s.priv) { // private game rebuy: the starting stack again, any time, no limit
    amt = T.cfg.priv; const l = ledOf(T, s); l.n++; l.in += amt; s.buyins += amt;
    if (inHand(s) && !s.folded && T.phase === 'hand') { s.pend = (s.pend || 0) + amt; log(T, `${s.name} rebuys ${$(amt)} for next hand`); }
    else { s.stack += amt; if (s.out && s.timeouts < SIT_OUT_AFTER) s.out = false; log(T, `${s.name} rebuys ${$(amt)}`); }
    if (T.phase === 'idle' && canStart(T)) T.nextAt = t + 3000, T.phase = 'done';
    return;
  }
  if (amt < 1 || s.stack + (s.pend || 0) + amt > T.cfg.max) return `You can top up to ${$(T.cfg.max)} in front of you.`;
  s.buyins += amt; if (s.test && !s.free) s.back += amt;
  if (inHand(s) && !s.folded && T.phase === 'hand') { s.pend = (s.pend || 0) + amt; log(T, `${s.name} adds ${$(amt)} for next hand`); }
  else { s.stack += amt; if (s.out && s.timeouts < SIT_OUT_AFTER) s.out = false; log(T, `${s.name} tops up ${$(amt)}`); }
  if (T.phase === 'idle' && canStart(T)) T.nextAt = t + 3000, T.phase = 'done';
}
/** Leaves: folds if in a hand, cashes out the rest. */
export function leave(T, me, t) {
  const i = seatOf(T, me.id); if (i < 0) return "You're not at the table.";
  const s = T.seats[i];
  if (T.phase === 'hand' && inHand(s) && !s.folded) {
    if (T.toAct === i) act(T, i, 'fold', 0, t); else { s.folded = true; s.last = 'Fold'; log(T, `${s.name} folds`); rec(T, 'act', i, 'f'); if (T.rit) { T.rit.need = T.rit.need.filter(id => id !== s.id); if (alive(T).length === 1) T.rit = null; else if (T.rit.need.every(id => T.rit.yes.includes(id))) ritDone(T, T.rit.need.length > 0, t); } if (alive(T).length === 1) winUncontested(T, t); }
  }
  cashOut(T, s, 'leaves the table');
  if (T.phase === 'hand' && inHand(s)) s.left = true; else T.seats[i] = null;
  if (!T.seats.some(x => x && !x.left)) T.emptyAt = t;
}
export function sitOut(T, i, on, t, byHost = '') {
  const s = T.seats[i]; if (!s || s.left) return 'Nobody is in that seat.';
  s.out = !!on; s.timeouts = 0;
  log(T, byHost ? `The host ${on ? 'sat out' : 'dealt in'} ${s.name}` : `${s.name} ${on ? 'sits out' : 'is back'}`);
  if (on && T.phase === 'hand' && T.toAct === i) act(T, i, s.bet < T.curBet ? 'fold' : 'check', 0, t, true);
  if (!on && T.phase === 'idle' && canStart(T)) { T.nextAt = t + 2000; T.phase = 'done'; }
}
// host
export function openRoom(T, cfg, t) {
  if (T.open) return 'The room is already open.';
  const pv = privStack(cfg.priv);
  const st = (pv && privBlinds(cfg.sb, cfg.bb)) || STAKES.find(([a, b]) => a === +cfg.sb && b === +cfg.bb) || STAKES[0];
  const min = MIN_BUYS.includes(+cfg.min) ? +cfg.min : DEFAULT_CFG.min, max = Math.max(min, MAX_BUYS.includes(+cfg.max) ? +cfg.max : DEFAULT_CFG.max);
  const keep = T.log;
  Object.assign(T, fresh(), { v: T.v, open: true, cfg: { sb: st[0], bb: st[1], min, max, turn: TURNS.includes(+cfg.turn) ? +cfg.turn : DEFAULT_CFG.turn, straddle: false }, log: keep, at: t, emptyAt: t });
  T.cfg.straddle = !!cfg.straddle;
  T.cfg.gift = giftAmt(cfg.gift, max);
  if (pv) { T.cfg.priv = pv; T.cfg.min = T.cfg.max = pv; T.cfg.gift = 0; T.cfg.post = cfg.post !== false; T.led = {}; } else delete T.led;
  if (BOMBS.includes(+cfg.bomb)) T.bomb = +cfg.bomb;
  if (NITS.includes(+cfg.nit)) T.nitNext = { amt: +cfg.nit * st[1] };
  const on = [T.cfg.gift && `free seats ${$(T.cfg.gift)}`, T.cfg.straddle && 'straddle on', T.nitNext && `nit game ${$(T.nitNext.amt)}`, T.bomb && `first hand a ${$(T.bomb * st[1])} bomb pot`].filter(Boolean);
  log(T, T.cfg.priv ? `The host opened a private game: ${$(st[0])}/${$(st[1])}, everyone starts with ${$(T.cfg.priv)}, free rebuys${on.length ? ', ' + on.join(', ') : ''}`
    : `The host opened the room: ${$(st[0])}/${$(st[1])}, buy-in ${$(min)} to ${$(max)}${on.length ? ', ' + on.join(', ') : ''}`);
}
export function setBlinds(T, sb, bb) {
  const st = T.cfg.priv ? privBlinds(sb, bb) : STAKES.find(([a, b]) => a === +sb && b === +bb);
  if (!st) return T.cfg.priv ? 'Blinds go to the cent: small blind $0.01 to $500, big blind at least the small blind (up to $1,000).' : 'Pick blinds from the list.';
  if (st[0] === T.cfg.sb && st[1] === T.cfg.bb) return false;
  T.cfg.sb = st[0]; T.cfg.bb = st[1]; if (T.phase !== 'hand') T.minRaise = st[1];
  log(T, `The host set the blinds to ${$(st[0])}/${$(st[1])} from the next hand`);
}
const BOT_NAMES = ['Ace', 'Deuce', 'Trey', 'Four', 'Five', 'Six', 'Seven', 'Eight'];
// run between hands (and on sit): s.back = what the player would walk away with right now; their real result so far is kept
function markTest(T) { if (testTable(T)) T.seats.forEach(s => { if (s && !s.bot && !s.left && !s.test) { s.test = true; s.back = Math.round((s.stack + (s.pend || 0)) * 100) / 100; } }); }

// ---------- bots ----------
// A style is how loose (play: share of starting hands played), aggressive (aggr: how often strength turns into a bet or raise),
// tricky (bluff) and sticky (stick: calls this much worse than the pot odds say) a bot is.
export const STYLES = {
  fish:    { label: 'Fish',    play: .70, aggr: .15, bluff: .04, stick: .18 },
  station: { label: 'Station', play: .55, aggr: .08, bluff: .02, stick: .28 },
  maniac:  { label: 'Maniac',  play: .60, aggr: .70, bluff: .30, stick: .06 },
  rock:    { label: 'Rock',    play: .14, aggr: .35, bluff: .02, stick: -.06 },
  reg:     { label: 'Reg',     play: .26, aggr: .50, bluff: .10, stick: 0 },
  shark:   { label: 'Shark',   play: .22, aggr: .60, bluff: .15, stick: -.03 },
};
export const LEVELS = { easy: ['fish', 'station', 'fish', 'maniac', 'station'], mixed: ['fish', 'station', 'rock', 'maniac', 'reg', 'shark'], tough: ['shark', 'reg', 'shark', 'rock', 'reg'] };
const FULL = []; for (const r of RANKS) for (const u of 'shdc') FULL.push(r + u);
/** your share of the pot against `opp` unknown hands if everyone went to showdown, by quick simulation.
 *  Bots never peek: the unknown cards are the whole deck minus their own two and the board. */
export function equity(hole, board, opp, sims) {
  const known = new Set([...hole, ...board]), rest = FULL.filter(c => !known.has(c)), need = 5 - board.length;
  let won = 0;
  for (let n = 0; n < sims; n++) {
    const d = rest.slice(), take = () => { const j = Math.floor(Math.random() * d.length), c = d[j]; d[j] = d[d.length - 1]; d.pop(); return c; };
    const b = board.slice(); for (let k = 0; k < need; k++) b.push(take());
    const mine = best([...hole, ...b]).v;
    let top = 0, ties = 0, lost = false;
    for (let o = 0; o < opp && !lost; o++) { const v = best([take(), take(), ...b]).v; if (v > mine) lost = true; else if (v === mine) ties++; top = Math.max(top, v); }
    if (!lost) won += 1 / (ties + 1);
  }
  return won / sims;
}
// heads-up equity of a starting hand -> about what share of starting hands are better than it
const PCT = [[.30, 1], [.43, .75], [.50, .5], [.55, .3], [.58, .2], [.63, .1], [.70, .04], [.86, 0]];
const better = e => { if (e <= PCT[0][0]) return 1; for (let k = 1; k < PCT.length; k++) if (e <= PCT[k][0]) { const [a, pa] = PCT[k - 1], [b, pb] = PCT[k]; return pa + (pb - pa) * (e - a) / (b - a); } return 0; };
/** A bot's move: [kind, to]. Before the flop it plays the top `play` share of hands (tighter against big raises); after it
 *  compares its equity with the pot odds. Bet sizes are half to most of the pot; a bet that would leave little behind goes all in. */
export function botMove(T, i) {
  const s = T.seats[i], st = STYLES[s.style] || STYLES.reg, toCall = T.curBet - s.bet, pot = potTotal(T), r = Math.random(), bb = T.cfg.bb;
  const maxTo = s.bet + s.stack, minTo = Math.min(maxTo, T.curBet === 0 ? bb : T.curBet + T.minRaise);
  const sized = f => { let to = Math.max(minTo, Math.round(T.curBet + f * (pot + toCall))); if (to >= maxTo * .7) to = maxTo; return ['raise', to]; };
  const opp = Math.max(1, alive(T).length - 1);
  if (T.street === 'pre') {
    const top = better(equity(s.cards, [], 1, 160)), big = toCall / Math.max(1, s.stack + s.bet);
    let play = st.play; if (toCall > 3 * bb) play *= .55; if (big > .3) play *= .45 + st.stick;
    const strong = top < play * .4, ok = top < play;
    if (strong && r < .35 + st.aggr * .6) return sized(T.curBet <= bb ? .9 : 1.1);
    if (r < st.bluff * .5 && toCall <= 3 * bb) return sized(.8);
    if (toCall <= 0) return ['check', 0];
    if (ok || (toCall <= bb && top < play * 1.4)) return ['call', 0];
    return ['fold', 0];
  }
  const e = equity(s.cards, T.board, opp, Math.max(60, Math.round(360 / (opp + 1)))), fair = 1 / (opp + 1);
  if (toCall <= 0) {
    if (e > Math.max(.62, fair * 1.7) && r < .45 + st.aggr * .5) return sized(.55 + Math.random() * .3);
    if (e > fair * 1.15 && r < st.aggr * .45) return sized(.45 + Math.random() * .2);
    if (r < st.bluff) return sized(.5);
    return ['check', 0];
  }
  const odds = toCall / (pot + toCall);
  if (e > Math.max(.7, odds + .3) && r < .25 + st.aggr * .6) return sized(.7 + Math.random() * .4);
  if (e >= odds - st.stick) return ['call', 0];
  if (r < st.bluff * .35) return sized(.8);
  return ['fold', 0];
}
/** seats a bot (play money, never paid). style: a STYLES key, default one picked from the table's level */
export function addBot(T, t, idx = -1, style = '') {
  if (!T.open) return 'Open the room first.';
  if (!T.practice) return 'Bots only play at practice tables now.';
  if (idx < 0) idx = T.seats.findIndex(s => !s); if (idx < 0 || T.seats[idx]) return 'The table is full.';
  const used = new Set(T.seats.filter(Boolean).map(s => s.id));
  let k = 0; while (used.has('bot:' + k)) k++;
  const pool = LEVELS[T.cfg.level] || LEVELS.mixed;
  if (!STYLES[style]) style = pool[Math.floor(Math.random() * pool.length)];
  const name = `${STYLES[style].label} ${BOT_NAMES[k % 8]}`;
  T.seats[idx] = { id: 'bot:' + k, name, bot: true, style, stack: T.cfg.max, pend: 0, buyins: 0, out: false, timeouts: 0, ...blank() };
  T.emptyAt = 0; if (T.phase !== 'hand') markTest(T);
  log(T, `${name} sits down`);
  if (T.phase === 'idle' && canStart(T)) T.nextAt = t + 2000, T.phase = 'done';
}
/** takes one bot off (seat given) or all of them (no seat) */
export function removeBots(T, t, seat = -1) {
  const bots = T.seats.filter((s, j) => s && s.bot && !s.left && (seat < 0 || j === seat));
  if (!bots.length) return seat < 0 ? 'No bots at the table.' : 'No bot in that seat.';
  bots.forEach(b => leave(T, { id: b.id }, t));
}
export const PRACTICE_STACKS = [100, 200, 500, 1000];
/** Starts someone's own practice table: blinds, starting stack (play money), 1-7 bots of a level, and the owner in seat 0. */
export function openPractice(T, me, cfg, t) {
  if (T.open) return 'Your practice table is already running.';
  const st = STAKES.find(([a, b]) => a === +cfg.sb && b === +cfg.bb) || STAKES[0];
  const stack = PRACTICE_STACKS.includes(+cfg.stack) ? +cfg.stack : 100 * st[1];
  const n = Math.max(1, Math.min(SEATS - 1, Math.floor(+cfg.bots) || 4)), level = LEVELS[cfg.level] ? cfg.level : 'mixed';
  Object.assign(T, fresh(), { v: T.v, open: true, practice: true, owner: me.id, log: [], at: t,
    cfg: { ...DEFAULT_CFG, sb: st[0], bb: st[1], min: stack, max: stack, turn: TURNS.includes(+cfg.turn) ? +cfg.turn : DEFAULT_CFG.turn, level, rit: true } });
  T.seats[0] = { id: me.id, name: me.name, stack, pend: 0, buyins: stack, out: false, timeouts: 0, test: true, free: true, back: 0, ...blank() };
  // spread the bots round the table
  const spots = { 1: [4], 2: [3, 5], 3: [2, 4, 6], 4: [2, 3, 5, 6], 5: [1, 2, 4, 6, 7], 6: [1, 2, 3, 5, 6, 7], 7: [1, 2, 3, 4, 5, 6, 7] }[n];
  spots.forEach(j => addBot(T, t, j));
  log(T, `${me.name} started a practice table: ${$(st[0])}/${$(st[1])}, ${$(stack)} stacks, ${n} bot${n > 1 ? 's' : ''} (${level})`);
  T.phase = 'done'; T.nextAt = t + 1500;
}
export function setLevel(T, level) {
  if (!T.practice || !LEVELS[level]) return 'Pick a level.';
  if (T.cfg.level === level) return false;
  T.cfg.level = level; log(T, `New bots will be ${level}`);
}
export function setBomb(T, x) {
  x = +x; if (x && !BOMBS.includes(x)) return 'Pick a bomb pot size from the list.';
  T.bomb = x || 0;
  log(T, x ? `The host made the next hand a bomb pot (${$(x * T.cfg.bb)} each)` : 'The host called off the bomb pot');
}
export function setStraddle(T, on) {
  T.cfg.straddle = !!on;
  log(T, `The host turned the straddle ${on ? 'on' : 'off'} from the next hand`);
}
/** Why this person can't take a free seat right now ('' = they can). */
export function giftBlock(T, id) {
  if (!T.open) return 'The room is closed.';
  if (!(T.cfg.gift > 0)) return 'No free seats right now.';
  if ((T.gifted || []).includes(id)) return 'You already took your free seat in this room.';
  if (testTable(T)) return 'No free seats at a test table.';
  return '';
}
const giftAmt = (x, max) => { x = Math.floor(+x); return Number.isFinite(x) && x >= GIFT_MIN ? Math.min(x, max) : 0; };
/** Host: free seat amount (0 = off). Changing it only affects people who sit down after this. */
/** Host, private game: a new starting stack for everyone who sits down or rebuys from now on (stacks already on the table stay). */
export function setPrivStack(T, x) {
  if (!T.cfg.priv) return 'This is not a private game.';
  const amt = privStack(x); if (!amt) return `Pick a stack from ${$(PRIV_MIN)} to ${$(PRIV_MAX)} (whole dollars).`;
  if (amt === T.cfg.priv) return false;
  T.cfg.priv = T.cfg.min = T.cfg.max = amt;
  log(T, `The host set the stack to ${$(amt)}: new seats and rebuys get ${$(amt)} from now on`);
}
export function setGift(T, x) {
  if (T.cfg.priv) return 'No free seats in a private game: everyone sits free already.';
  const amt = giftAmt(x, T.cfg.max);
  if (+x && !amt) return `A free seat is at least ${$(GIFT_MIN)}.`;
  if (amt === (T.cfg.gift || 0)) return false;
  T.cfg.gift = amt;
  log(T, amt ? `The host set free seats to ${$(amt)} (one each)` : 'The host turned free seats off');
}
export function setNit(T, x) {
  x = +x;
  if (!x) { if (T.nit || T.nitNext) { T.nit = null; T.nitNext = null; log(T, 'The host ended the nit game'); } return; }
  if (!NITS.includes(x)) return 'Pick a nit game amount from the list.';
  if (T.nit) return 'A nit game is already running.';
  T.nitNext = { amt: cents(x * T.cfg.bb) }; // starts with the next hand, so the hand being played doesn't count
  log(T, `The host set a nit game (${$(x * T.cfg.bb)}) to start next hand`);
}
export function pause(T, t) {
  if (T.phase === 'paused') return;
  if (T.phase === 'hand') { T.pauseReq = true; log(T, 'The host will pause after this hand'); return; }
  T.pauseReq = true; startHand(T, t);
}
export function resume(T, t) { if (T.phase !== 'paused' && !T.pauseReq) return; T.pauseReq = false; if (T.phase === 'paused') { T.phase = 'done'; T.nextAt = t + 2000; } log(T, 'The host resumed the game'); }
export function requestClose(T, t) {
  if (!T.open) return 'The room is already closed.';
  if (T.phase === 'hand') { T.closeReq = true; log(T, 'The host will close the room after this hand'); return; }
  closeRoom(T, t);
}
export function closeRoom(T, t) {
  flushRec(T);
  T.seats.forEach(s => { if (s && !s.left) cashOut(T, s, 'cashes out'); });
  const keep = T.log, out = T._out, hands = T._hands;
  const led = T.cfg.priv && T.open ? { at: t, sb: T.cfg.sb, bb: T.cfg.bb, stack: T.cfg.priv, hands: T.hand, post: T.cfg.post !== false, host: T.host ? T.host.name : '', rows: ledgerRows(T) } : null;
  const last = led ? (({ post, ...x }) => x)(led) : T.lastLed && t - T.lastLed.at < 12 * 3600e3 ? T.lastLed : null;
  Object.assign(T, fresh(), { v: T.v, log: keep, at: t });
  T._out = out; if (hands) T._hands = hands; delete T.led; delete T.lastLed;
  if (last) T.lastLed = last; // the final ledger stays on the closed table for 12 hours
  if (led && led.rows.length) T._ledger = led;
  log(T, 'The room is closed');
}

/** What everyone may see (no deck, no hidden cards). */
export function publicView(T, t = Date.now()) {
  return {
    v: T.v, now: t, open: T.open, practice: !!T.practice, cfg: T.cfg, hand: T.hand, hid: T.hid, button: T.button, board: T.board, pot: T.pot, curBet: T.curBet, minRaise: T.minRaise,
    toAct: T.toAct, street: T.street, phase: T.phase, runout: !!T.runout, bomb: T.bomb || 0, bombHand: !!T.bombHand, nit: T.nit || null, nitNext: T.nitNext || null, gifted: T.gifted || [], deadline: T.deadline, nextAt: T.nextAt, pauseReq: T.pauseReq, closeReq: T.closeReq, res: T.res, log: T.log.slice(-30),
    rit: T.rit ? { need: T.rit.need, yes: T.rit.yes } : null, board2: T.board2 || null, canRabbit: !!T.rabbit && !T.rabbitBy, rabbit: T.rabbitBy ? T.rabbit : null, rabbitBy: T.rabbitBy || '',
    led: T.cfg.priv ? ledgerRows(T) : null, lastLed: !T.open && T.lastLed && t - T.lastLed.at < 12 * 3600e3 ? T.lastLed : null,
    seats: T.seats.map(s => s && { id: s.id, name: s.name, bot: !!s.bot, style: s.bot ? s.style || '' : undefined, test: !!s.test, free: !!s.free, gift: s.gift || 0, priv: !!s.priv, stack: s.stack, pend: s.pend || 0, bet: s.bet, last: s.last, folded: s.folded, allIn: s.allIn, out: s.out, left: !!s.left,
      dealt: inHand(s), cards: s.show ? s.cards : undefined }),
  };
}
