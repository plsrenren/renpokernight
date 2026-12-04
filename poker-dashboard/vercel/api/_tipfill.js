// One-time backfill for the /tip titles (Dec 2026, Renato's ask). Tips sent before the titles shipped were only kept as a net
// number (ac:n tips), so the counts behind Make It Rain / Spread the Love / Keep the Change / Tip Jar are rebuilt from the bot's
// own "💸 X tipped @Y $Z" replies in Discord. Every /tip reply since Nov 16 2026 has that exact shape, and only bot messages
// that answered a slash command count, so nobody can type a fake one.
// Run: open https://www.thepoker.study/api/roles?tipfill=1 and leave the tab open. Each visit reads Discord for ~20 seconds and
// the page reloads itself until it says done. It can be stopped and opened again any time: it picks up where it left off.
// Keys: tf:state (where the scan is), tf:msg (message id -> one tip found, so a page read twice counts once), tf:lock, tf:done.
// When the scan finishes it raises tipn / tipbig / tippl / tipfans (never lowers them: tips sent since the deploy are in the
// history too) and hands out the titles quietly (no #casino note for old tips).
import { kv } from './_blackjack.js';
import { checkAccolades } from './_accolades.js';
import { TIP_MIN, TIP_BIG } from './_shop.js';

const API = 'https://discord.com/api/v10';
/** /tip shipped Nov 16 2026; a little earlier to be safe */
const FROM = Date.UTC(2026, 10, 14);
const BUDGET = 20e3, KEEP = 30 * 86400;
const TIP = /^💸 \*\*.+?\*\* tipped <@!?(\d+)> \*\*\$([\d,]+(?:\.\d+)?)\*\*/;
const pairs = a => { const o = {}; for (let k = 0; k < (a || []).length; k += 2) o[a[k]] = a[k + 1]; return o; };
const sleep = ms => new Promise(r => setTimeout(r, ms));

/** one tip from a Discord message, or null: { f: giver id, t: getter id, a: amount, at: ms } */
export function tipFrom(m) {
  if (!m || !m.author || !m.author.bot) return null;
  const by = (m.interaction_metadata && m.interaction_metadata.user) || (m.interaction && m.interaction.user);
  const hit = TIP.exec(m.content || '');
  if (!by || !by.id || !hit) return null;
  const a = +hit[2].replace(/,/g, '');
  if (!(a > 0) || hit[1] === by.id) return null;
  return { f: by.id, t: hit[1], a, at: Date.parse(m.timestamp) || 0 };
}

/** the counts per player from a list of tips: { id: { tipn, tipbig, to: Set, from: Set } } */
export function countTips(tips) {
  const out = {}, of = id => out[id] ||= { tipn: 0, tipbig: 0, to: new Set(), from: new Set() };
  for (const x of tips) {
    const g = of(x.f);
    if (x.a >= TIP_MIN) g.tipn++;
    if (x.a >= TIP_BIG) g.tipbig++;
    g.to.add(x.t); of(x.t).from.add(x.f);
  }
  return out;
}

async function dc(path) {
  for (let k = 0; k < 4; k++) {
    const r = await fetch(API + path, { headers: { Authorization: `Bot ${process.env.DISCORD_BOT_TOKEN}` } });
    if (r.status === 429) { const j = await r.json().catch(() => ({})); await sleep(Math.min(5000, (j.retry_after || 1) * 1000 + 100)); continue; }
    if (!r.ok) return { err: r.status };
    return { data: await r.json() };
  }
  return { err: 429 };
}

/** Every text channel the bot can see in its servers (tips before Nov 24 could be in any channel). */
async function allChannels() {
  const g = await dc('/users/@me/guilds');
  if (g.err) throw new Error('Discord said ' + g.err + ' listing servers');
  const out = [];
  for (const s of (g.data || []).slice(0, 3)) {
    const c = await dc(`/guilds/${s.id}/channels`);
    for (const x of c.data || []) if (x.type === 0 || x.type === 5) out.push({ id: x.id, name: x.name });
  }
  return out;
}

/** Top tippers right now (Renato asked for the highest net): net given = minus ac:n tips (/tip + /beg gives). [{ name, gave }] */
async function topGivers(n = 5) {
  const [ids, names] = await kv(['HKEYS', 'bj:bal'], ['HGETALL', 'bj:name']);
  const list = (ids || []).filter(u => /^\d{5,25}$/.test(u));
  if (!list.length) return [];
  const nm = pairs(names), got = await kv(...list.map(u => ['HGET', 'ac:n:' + u, 'tips']));
  return list.map((u, j) => ({ name: nm[u] || u, gave: Math.round(-(+got[j] || 0) * 100) / 100 })).filter(x => x.gave > 0)
    .sort((a, b) => b.gave - a.gave).slice(0, n);
}

/** One step of the backfill (~20 s). Returns { done, ... } for the page. */
export async function tipFill(now = Date.now()) {
  if (!process.env.DISCORD_BOT_TOKEN) return { error: 'no bot token' };
  const [doneRaw] = await kv(['GET', 'tf:done']);
  if (doneRaw) return { done: true, ...JSON.parse(doneRaw), top: await topGivers() };
  const [lock] = await kv(['SET', 'tf:lock', String(now), 'NX', 'EX', 40]);
  if (!lock) return { busy: true };
  try {
    const [raw] = await kv(['GET', 'tf:state']);
    let st = raw ? JSON.parse(raw) : null;
    if (!st) st = { chans: await allChannels(), i: 0, before: '', pages: 0, found: 0, skipped: [] };
    const start = Date.now();
    while (st.i < st.chans.length && Date.now() - start < BUDGET) {
      const ch = st.chans[st.i];
      const r = await dc(`/channels/${ch.id}/messages?limit=100${st.before ? '&before=' + st.before : ''}`);
      if (r.err) { st.skipped.push(`#${ch.name} (${r.err})`); st.i++; st.before = ''; continue; }   // no access to that channel
      const msgs = r.data || [];
      st.pages++;
      const found = msgs.map(m => [m.id, tipFrom(m)]).filter(([, t]) => t);
      if (found.length) { await kv(['HSET', 'tf:msg', ...found.flatMap(([id, t]) => [id, JSON.stringify(t)])], ['EXPIRE', 'tf:msg', KEEP]); st.found += found.length; }
      const last = msgs[msgs.length - 1];
      if (msgs.length < 100 || !last || Date.parse(last.timestamp) < FROM) { st.i++; st.before = ''; }
      else st.before = last.id;
    }
    // not finished, or finished late in this visit: save and let the next visit (the page reloads) do the rest, inside Vercel's 30 s
    if (st.i < st.chans.length || Date.now() - start > 5e3) {
      await kv(['SET', 'tf:state', JSON.stringify(st), 'EX', KEEP]);
      const c = st.chans[st.i];
      return { done: false, channel: c ? '#' + c.name : 'all read, counting', channels: `${st.i} of ${st.chans.length}`, pages: st.pages, found: st.found };
    }
    // scan finished: raise the counts and hand out the titles quietly
    const [all] = await kv(['HGETALL', 'tf:msg']);
    const tips = Object.values(pairs(all)).map(v => JSON.parse(v));
    const per = countTips(tips), ids = Object.keys(per);
    if (ids.length) {
      const cur = await kv(...ids.map(id => ['HMGET', 'ac:n:' + id, 'tipn', 'tipbig']));
      const cmds = [];
      ids.forEach((id, j) => {
        const p = per[id], [n, b] = (cur[j] || []).map(v => +v || 0);
        if (p.tipn > n) cmds.push(['HSET', 'ac:n:' + id, 'tipn', p.tipn]);
        if (p.tipbig > b) cmds.push(['HSET', 'ac:n:' + id, 'tipbig', p.tipbig]);
        if (p.to.size) cmds.push(['SADD', 'ac:tipto:' + id, ...p.to]);
        if (p.from.size) cmds.push(['SADD', 'ac:tipfrom:' + id, ...p.from]);
      });
      if (cmds.length) await kv(...cmds);
      // the people counts = the sets now (old tips + any sent since the deploy)
      const sizes = await kv(...ids.flatMap(id => [['SCARD', 'ac:tipto:' + id], ['SCARD', 'ac:tipfrom:' + id]]));
      await kv(...ids.map((id, j) => ['HSET', 'ac:n:' + id, 'tippl', +sizes[j * 2] || 0, 'tipfans', +sizes[j * 2 + 1] || 0]));
    }
    const acc = await checkAccolades({ all: true, quiet: true, now });
    const summary = { tips: tips.length, players: ids.length, pages: st.pages, skipped: st.skipped,
      unlocked: (acc.unlocked || []).map(x => ({ id: x.id, keys: x.keys })), at: new Date(now).toISOString() };
    await kv(['DEL', 'tf:state']);
    // biggest single tips from the history, for the page
    const [names] = await kv(['HGETALL', 'bj:name']), nm = pairs(names);
    summary.biggest = tips.sort((a, b) => b.a - a.a).slice(0, 3).map(x => ({ from: nm[x.f] || x.f, to: nm[x.t] || x.t, a: x.a }));
    await kv(['SET', 'tf:done', JSON.stringify(summary), 'EX', 400 * 86400]);
    return { done: true, ...summary, top: await topGivers() };
  } finally { await kv(['DEL', 'tf:lock']).catch(() => {}); }
}

/** a small page that reloads itself until the backfill is done */
export function tipFillPage(o) {
  const esc = v => String(v).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const body = o.error ? `<h1>Stopped</h1><p>${esc(o.error)}</p>`
    : o.done ? `<h1>Done ✅</h1><p>Found ${esc(o.tips)} old tips between ${esc(o.players)} players. Titles handed out quietly: ${esc((o.unlocked || []).reduce((t, x) => t + x.keys.length, 0))}.</p>`
      + (o.top && o.top.length ? `<h2>Biggest tippers (net, right now)</h2><ol>${o.top.map(x => `<li>${esc(x.name)}: $${esc(x.gave.toLocaleString('en-US', { minimumFractionDigits: 2 }))}</li>`).join('')}</ol>` : '')
      + (o.biggest && o.biggest.length ? `<h2>Biggest single tips</h2><ol>${o.biggest.map(x => `<li>${esc(x.from)} → ${esc(x.to)}: $${esc(x.a.toLocaleString('en-US', { minimumFractionDigits: 2 }))}</li>`).join('')}</ol>` : '')
      + (o.skipped && o.skipped.length ? `<p>Channels the bot couldn't read (fine if tips never happened there): ${esc(o.skipped.join(', '))}</p>` : '') + '<p>You can close this tab.</p>'
    : o.busy ? '<h1>Working…</h1><p>Another step is running. This page checks again in a few seconds.</p>'
    : `<h1>Reading old tips…</h1><p>${esc(o.channel)} (${esc(o.channels)} done), ${esc(o.pages)} pages read, ${esc(o.found)} tips found so far.</p><p>Leave this tab open, it reloads itself.</p>`;
  const again = !o.done && !o.error ? `<meta http-equiv="refresh" content="${o.busy ? 8 : 1}">` : '';
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${again}<title>Tip backfill</title>`
    + `<style>body{font:16px system-ui,sans-serif;background:#15132a;color:#eee;padding:24px 16px;max-width:640px;margin:auto}h1,h2{color:#f0c75e}h2{font-size:18px}</style></head><body>${body}</body></html>`;
}
