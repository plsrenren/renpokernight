// /game (was /tourney and /cash, merged Nov 21 2026): a game invite people answer with reactions. Any reaction counts as "in".
// type: Tournament (default) or Cash picks the card's wording; old /tourney and /cash still work if a client sends them.
// The bot can't watch reactions live (it only wakes up on commands and button presses), so refreshInvite() rewrites
// the newest card's names and count every 5 minutes from a scheduler (/api/invite?refresh=1). Until Nov 25 2026 it also
// ran on every bot command and site action; dropped then to save Redis commands (the scheduler is enough).
// Cards posted before Nov 16, 2026 had a "🔄 Update headcount" button (custom_id tally:...); tally() still answers it
// and removes it, and the next refresh removes it too.
// Needs the bot to be in the server (Add Reactions, Read Message History, View Channel, Mention Everyone).
import { kv, kvUrl } from './_blackjack.js';
const API = 'https://discord.com/api/v10';
// Auto-refresh: the newest invite's spot is kept in Redis (tv:last) until the end of game day (gameDayEnd; 3 days if the
// date can't be read), so refreshInvite() can rewrite its card. tv:seen = the list last drawn.
// No invite out = 1 Redis command per check (Nov 25 2026, Renato: don't spend commands between invites).
const LAST = 'tv:last', SEEN = 'tv:seen', KEEP = 3 * 86400;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
/** Seconds from now until the end of game day, read from the invite's date text ("Fri Nov 21", "11/21", "Friday, November 21st").
 *  End = 18:00 UTC the day after (the morning after in every US time zone). Can't read it, or it's in the past: 3 days. */
export function gameDayEnd(text, now = Date.now()) {
  const t = String(text || '').toLowerCase();
  let mo = -1, d = 0, m;
  if ((m = t.match(/\b(\d{1,2})\/(\d{1,2})\b/))) { mo = +m[1] - 1; d = +m[2]; }
  else if ((m = t.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?!\d)/))) { mo = MONTHS.indexOf(m[1]); d = +m[2]; }
  if (mo < 0 || mo > 11 || d < 1 || d > 31) return KEEP;
  const y = new Date(now).getUTCFullYear();
  // the game is at most a couple of months out, so pick the year that puts it closest to now (a December post for "Jan 3")
  const end = [y - 1, y, y + 1].map(yy => Date.UTC(yy, mo, d + 1, 18)).sort((a, b) => Math.abs(a - now) - Math.abs(b - now))[0];
  const left = Math.floor((end - now) / 1000);
  return left > 60 && left < 70 * 86400 ? left : KEEP;
}
/** When a Discord message was posted, from its id. */
const snowTime = id => { try { return Number(BigInt(id) >> 22n) + 1420070400000; } catch (e) { return 0; } };
const SEEN_V = 'v3|'; // bump to make every card redraw once (v2 = button removed, v3 = RSVP buff list saved)

const inviteOptions = buyinHint => [
  { type: 3, name: 'date', description: 'e.g. Fri Nov 21', required: true, max_length: 40 },
  { type: 3, name: 'time', description: 'e.g. 7:30 PM', required: false, max_length: 20 },
  { type: 3, name: 'buyin', description: buyinHint, required: false, max_length: 30 },
  { type: 4, name: 'min', description: 'Players needed (shows "We have enough!" when reached)', required: false, min_value: 2, max_value: 30 },
  { type: 11, name: 'meme', description: 'A picture to go with it', required: false },
  { type: 3, name: 'note', description: 'Anything else to say', required: false, max_length: 200 },
];
export const GAME_COMMAND = { name: 'game', description: 'Post a game invite (tournament or cash) people answer with reactions', type: 1, options: [
  { type: 3, name: 'type', description: 'Tournament or cash game', required: true,
    choices: [{ name: 'Tournament', value: 'tourney' }, { name: 'Cash game', value: 'cash' }] },
  ...inviteOptions('e.g. $25, or $20 buy-in / 25c/50c for cash')] };
const KIND = { t: { title: '🏆 Tournament @ The Study', ask: 'Tournament night?' }, c: { title: '💵 Cash game @ The Study', ask: 'Cash game?' } };

function inviteEmbed({ date, time, buyin, host, note, min, kind = 't' }, lists, image) {
  const n = lists ? lists[0].length : 0;
  const lines = [`📅 **${date}**${time ? ` · ${time}` : ''}`, `${buyin ? `💵 **${buyin}**${/buy|\//i.test(buyin) ? '' : ' buy-in'} · ` : ''}hosted by ${host}`];
  if (note) lines.push('', note);
  lines.push('');
  if (!lists) { if (min) lines.push(`👥 Need **${min}** players`); lines.push('React with anything to say you\'re in. The list fills in here on its own every few minutes.'); }
  else if (min) lines.push(`${'🟩'.repeat(Math.min(n, min))}${'⬛'.repeat(Math.max(0, min - n))} **${n} in** of ${min} needed${n >= min ? ' · **We have enough!**' : ''}`);
  else lines.push(`**${n} in**`);
  const fields = lists ? [{ name: `In (${n})`, value: lists[0].join('\n').slice(0, 1000) || '–', inline: true }] : [];
  return { color: kind === 'c' ? 0x8ee0b0 : 0xf1c75b, title: KIND[kind].title, description: lines.join('\n'), fields,
    ...(image ? { image: { url: image } } : {}),
    footer: { text: `${lists ? 'Updated' : 'Posted'} · react to answer, change it anytime · Poker Club @ The Study` } };
}
// old cards packed min/file/kind into the Update headcount button's id
const unpack = id => { try { const [min, file, kind] = JSON.parse(id.slice(6)); return { min, file, kind: kind === 'c' ? 'c' : 't' }; } catch (e) { return { kind: 't' }; } };
const TITLE = /^(🏆 Tournament|💵 Cash game) @ The Study$/;
/** min + kind + picture for redrawing a card: from what we saved, else read off the card itself. */
function stateOf(m, saved = {}) {
  const e = (m.embeds && m.embeds[0]) || {}, d = e.description || '';
  const btn = (m.components || []).flatMap(r => r.components || []).find(c => String(c.custom_id || '').startsWith('tally:'));
  if (btn && !saved.min) saved = { ...saved, min: unpack(btn.custom_id).min }; // old cards keep min in the button
  const min = saved.min || +((d.match(/of (\d+) needed/) || d.match(/Need \*\*(\d+)\*\*/) || [])[1] || 0);
  const kind = saved.kind || (/Cash/.test(e.title || '') ? 'c' : 't');
  const a = (m.attachments || [])[0];
  // keep: an edit must name the file it keeps, or Discord can drop the embed's link to it and show the picture below the card
  return { min, kind, image: a ? `attachment://${a.filename}` : null, keep: a ? [{ id: a.id }] : undefined };
}

// Who may post an invite: Renato (hostId / his Members ID), server admins, and anyone with the server's "pitboss" role
// (found by name, any case, "pit boss" works too). If the role is missing or Discord can't be reached, nobody is blocked.
let roleCache = { at: 0, guild: '', id: null };
async function pitbossRole(guild) {
  if (roleCache.guild === guild && Date.now() - roleCache.at < 600e3) return roleCache.id;
  const c = new AbortController(), t = setTimeout(() => c.abort(), 1200);
  try {
    const r = await fetch(`${API}/guilds/${guild}/roles`, { headers: { Authorization: `Bot ${process.env.DISCORD_BOT_TOKEN}` }, signal: c.signal });
    if (!r.ok) return undefined;
    const role = (await r.json()).find(x => /^pit ?boss(es)?$/i.test(String(x.name || '').replace(/[^a-z ]/gi, '').trim()));
    roleCache = { at: Date.now(), guild, id: role ? role.id : null };
    return roleCache.id;
  } catch (e) { return undefined; } finally { clearTimeout(t); }
}
/** null when this person may run /game (invites), otherwise the (ephemeral) answer to send back.
 *  strict (used by /house): DMs, a missing pitboss role, or a failed check block everyone but Renato and admins. */
export async function inviteBlocked(i, s, hostId, strict = false) {
  const m = i.member, uid = ((m && m.user) || i.user || {}).id;
  if (uid && (uid === hostId || uid === s.ids.Renato)) return null;
  const no = text => ({ type: 4, data: { flags: 64, allowed_mentions: { parse: [] }, content: text } });
  if (!m || !i.guild_id) return strict ? no('Only pitbosses can use this, in the server.') : null;
  if (m.permissions && (BigInt(m.permissions) & 8n)) return null; // server admins
  const rid = await pitbossRole(i.guild_id);
  if (rid && (m.roles || []).includes(rid)) return null;
  if (!rid) return strict ? no("Only pitbosses can use this, and I couldn't find a pitboss role.") : null; // invites: don't get in the way
  return no(strict ? (i.data.name === 'house' ? `Only <@&${rid}> can see the house books.` : `Only <@&${rid}> can use /${i.data.name}.`) : `Only <@&${rid}> can post game invites. Ask one of them to run /${i.data.name}.`);
}

/** The /game command: answers "thinking…" right away, then finishes the post in the background. */
export function startTourney(i, opts, s, waitUntil) {
  const v = k => opts[k] && opts[k].value;
  const who = (i.member && i.member.user) || i.user || {};
  const byId = Object.fromEntries(Object.entries(s.ids).map(([n, id]) => [id, n]));
  const host = byId[who.id] || (i.member && i.member.nick) || who.global_name || who.username || 'someone';
  const att = v('meme') && i.data.resolved && i.data.resolved.attachments && i.data.resolved.attachments[v('meme')];
  const info = { date: v('date'), time: v('time'), buyin: v('buyin'), note: v('note'), min: v('min'), host, kind: (i.data.name === 'cash' || (opts.type && opts.type.value) === 'cash') ? 'c' : 't' };
  waitUntil(finishTourney(i, info, att));
  return { type: 5 }; // "The Study is thinking…"
}

async function finishTourney(i, info, att) {
  const hook = `${API}/webhooks/${i.application_id}/${i.token}/messages/@original`;
  // only types an embed can show; the name's extension comes from the real type (a .jfif/.heic or no-extension name
  // made Discord treat it as a plain file and show it under the card instead of in it)
  const ext = att && { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' }[(att.content_type || '').split(';')[0].trim().toLowerCase()];
  const isImg = !!ext && att.size < 10e6;
  const file = isImg ? 'meme.' + ext : '';
  const payload = { content: `@everyone ${KIND[info.kind].ask} React below 👇`, allowed_mentions: { parse: ['everyone'] },
    embeds: [inviteEmbed(info, null, file ? `attachment://${file}` : null)], components: [] };
  let body, headers = { 'Content-Type': 'application/json' };
  const pic = isImg ? await fetch(att.url).then(r => r.ok ? r.arrayBuffer() : null).catch(() => null) : null;
  if (pic) {
    body = new FormData();
    body.append('payload_json', JSON.stringify({ ...payload, attachments: [{ id: 0, filename: file }] }));
    body.append('files[0]', new Blob([pic], { type: att.content_type }), file);
    headers = {};
  } else {
    payload.embeds = [inviteEmbed(info, null, null)];
    body = JSON.stringify(payload);
  }
  const r = await fetch(hook, { method: 'PATCH', headers, body });
  if (!r.ok) { console.error('tourney post failed', r.status, await r.text()); return; }
  const msg = await r.json().catch(() => null);
  const keep = gameDayEnd(info.date);
  if (msg && msg.id && kvUrl()) await kv(['SET', LAST, JSON.stringify({ c: msg.channel_id, m: msg.id, min: info.min || 0, kind: info.kind }), 'EX', keep],
    ['SET', SEEN, SEEN_V, 'EX', keep]).catch(e => console.error('invite remember', e));
}

// ---------- finding the newest invite (used by /api/invite and /seats) ----------
const sleep = ms => new Promise(r => setTimeout(r, ms));
/** GET from Discord's API with the bot token (waits out rate limits). null on failure. */
export async function dc(path) {
  for (let t = 0; t < 3; t++) {
    const r = await fetch(API + path, { headers: { Authorization: `Bot ${process.env.DISCORD_BOT_TOKEN}` } });
    if (r.status === 429) {
      const why = await limitInfo(r, path);
      // a long wait would run the function out of time before anything is saved, so give up and keep the reason instead
      if (why.retryAfter > 3 || t === 2) { await noteLimit(why); return null; }
      await sleep(1000 * (why.retryAfter || 1)); continue;
    }
    return r.ok ? r.json() : null;
  }
  return null;
}
/** Why Discord refused a request (Dec 2026, to see what's behind the 429s that stopped the RSVP check): Discord's own
 *  answer + rate limit headers. scope user = this bot's own requests, global = the bot's 50/s cap, shared = everyone on
 *  that channel/message; cloudflare = Discord's front door blocked the server's IP (too many bad requests from it). */
export async function limitInfo(r, path = '') {
  const h = k => r.headers.get(k) || undefined;
  const text = await r.text().catch(() => '');
  let body = {}; try { body = JSON.parse(text); } catch (e) {}
  const cloudflare = !!text.trim() && !text.trim().startsWith('{');
  return { at: new Date().toISOString(), status: r.status, path: String(path).replace(/\d{6,}/g, '#'),
    scope: h('x-ratelimit-scope'), global: !!(body.global || h('x-ratelimit-global')), retryAfter: +(body.retry_after || h('retry-after') || 0),
    bucket: h('x-ratelimit-bucket'), limit: h('x-ratelimit-limit'), remaining: h('x-ratelimit-remaining'),
    code: body.code, message: body.message || (cloudflare ? text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200) : undefined),
    cloudflare: cloudflare || undefined };
}
/** Logs the reason and keeps the latest one in Redis (dc:limit, 7 days) so /api/invite?why=1 can show it after the logs are gone. */
export async function noteLimit(why) {
  console.error('discord limit', JSON.stringify(why));
  try { if (kvUrl()) await kv(['SET', 'dc:limit', JSON.stringify(why), 'EX', 7 * 86400]); } catch (e) {}
}
/** A /game invite card: posted by the bot, with the invite title (or, on old cards, the Update headcount button). */
export const isInvite = (m, botId) => !!(m && m.author && m.author.id === botId
  && ((m.embeds || []).some(e => TITLE.test(e.title || ''))
    || (m.components || []).some(row => (row.components || []).some(c => String(c.custom_id || '').startsWith('tally:')))));

/** The bot's newest /game invite. Looks in channelId first (when given), then the text channels of the
 *  server guildId (or of every server the bot is in). Returns the message with guild_id added, or null. */
export async function latestInvite(botId, { channelId, guildId } = {}) {
  if (channelId) {
    const m = ((await dc(`/channels/${channelId}/messages?limit=50`)) || []).find(x => isInvite(x, botId));
    if (m) return { ...m, guild_id: guildId || '' };
  }
  const guilds = guildId ? [{ id: guildId }] : ((await dc('/users/@me/guilds')) || []).slice(0, 5);
  let best = null;
  for (const g of guilds) {
    const chans = ((await dc(`/guilds/${g.id}/channels`)) || []).filter(c => (c.type === 0 || c.type === 5) && c.id !== channelId);
    const found = await Promise.all(chans.slice(0, 40).map(c => dc(`/channels/${c.id}/messages?limit=50`).then(ms => (ms || []).find(m => isInvite(m, botId)))));
    for (const m of found) if (m && (!best || m.timestamp > best.timestamp)) best = { ...m, guild_id: g.id };
  }
  return best;
}

/** Who reacted on an invite (any emoji counts as in): { lists: [[{ id, name, known }]] } or { error, status }. names maps Discord ID → sheet name. */
export async function readReacts(channelId, messageId, names = {}) {
  const token = process.env.DISCORD_BOT_TOKEN, auth = { headers: { Authorization: `Bot ${token}` } }, seen = new Set(), list = [];
  const fail = async (r, path) => { const why = await limitInfo(r, path); if (r.status === 429) await noteLimit(why); return { error: true, status: r.status, why }; };
  const m = await fetch(`${API}/channels/${channelId}/messages/${messageId}`, auth);
  if (!m.ok) return fail(m, `/channels/${channelId}/messages/${messageId}`);
  const emojis = ((await m.json()).reactions || []).map(r => r.emoji).slice(0, 20);
  for (const [k, e] of emojis.entries()) {
    const code = encodeURIComponent(e.id ? `${e.name}:${e.id}` : e.name);
    const path = `/channels/${channelId}/messages/${messageId}/reactions/${code}`;
    let r;
    // Discord allows 5 of these reads every few seconds (Dec 2026: an invite with 6+ emoji types failed every check), so pause
    // when the batch is used up, and on a 429 wait the few seconds it asks for and try again (12s of waiting at most per read)
    for (let t = 0; ; t++) {
      r = await fetch(`${API}${path}?limit=100`, auth);
      if (r.status !== 429 || t >= 3) break;
      const why = await limitInfo(r, path);
      if (why.global || !(why.retryAfter <= 12)) break;
      await sleep(1000 * why.retryAfter + 100);
    }
    if (!r.ok) return fail(r, path);
    if (k < emojis.length - 1 && r.headers.get('x-ratelimit-remaining') === '0') {
      const wait = +r.headers.get('x-ratelimit-reset-after') || 0;
      if (wait > 0 && wait <= 12) await sleep(1000 * wait + 100);
    }
    // one entry per person, however many emojis they used
    for (const u of await r.json()) if (!u.bot && !seen.has(u.id)) { seen.add(u.id); list.push({ id: u.id, name: names[u.id] || u.global_name || u.username, known: !!names[u.id] }); }
  }
  return { lists: [list] };
}

/** Date/time/buy-in/host/note read back off an invite card (the card is the only place they're kept). */
function infoFrom(m, state) {
  const d = ((m.embeds && m.embeds[0]) || {}).description || '';
  const grab = re => (d.match(re) || [])[1];
  const p = d.split('\n\n')[1];
  return { date: grab(/📅 \*\*(.+?)\*\*/), time: grab(/📅 \*\*.+?\*\* · (.+)/), buyin: grab(/💵 \*\*(.+?)\*\*/), host: grab(/hosted by (.+)/),
    note: (p && !/^(React|👥|🟩|⬛|\*\*\d)/.test(p) ? p : ''), min: state.min, kind: state.kind };
}

/** The old cards' Update headcount button: reads the reactions, rewrites the card and takes the button off. */
export async function tally(i, s) {
  const m = i.message, state = unpack(i.data.custom_id);
  const names = Object.fromEntries(Object.entries(s.ids).map(([n, id]) => [id, n]));
  const got = await readReacts(m.channel_id, m.id, names);
  if (got.error) return { type: 4, data: { flags: 64, content: got.status === 403 ? "I can't read reactions here. The bot needs to be in the server with Read Message History in this channel." : `Couldn't read the reactions (Discord said ${got.status}). Try again in a moment.` } };
  const lists = got.lists.map(l => l.map(u => u.name));
  const st = stateOf(m, state);
  return { type: 7, data: { embeds: [inviteEmbed(infoFrom(m, st), lists, st.image)], attachments: st.keep, components: [], allowed_mentions: { parse: [] } } };
}

/** Edit body for an invite card. A card with a meme uploads the picture again with the edit: pointing the new embed at
 *  the file already on the message (attachment:// + attachments [{id}]) left the picture hanging below the card. */
async function withMeme(payload, m) {
  const a = (m.attachments || [])[0];
  const pic = a && await fetch(a.url).then(r => r.ok ? r.arrayBuffer() : null).catch(() => null);
  if (!pic) return JSON.stringify(a ? { ...payload, attachments: [{ id: a.id }] } : payload);
  const body = new FormData();
  body.append('payload_json', JSON.stringify({ ...payload, attachments: [{ id: 0, filename: a.filename }] })); // old copy is dropped
  body.append('files[0]', new Blob([pic], { type: a.content_type || 'image/png' }), a.filename);
  return body;
}

/** Rewrites the newest invite's card with the current reactions. Cheap to call often: one Redis command when no invite
 *  is out (tv:last expires at the end of game day), and nothing more when the list hasn't changed.
 *  getNames: async () => { discordId: sheetName }. Returns a short word on what happened. */
export async function refreshInvite(getNames = async () => ({})) {
  if (!kvUrl() || !process.env.DISCORD_BOT_TOKEN) return 'not set up';
  const [[raw, seen]] = await kv(['MGET', LAST, SEEN]);
  if (!raw) return 'no invite out';
  const last = JSON.parse(raw);
  const got = await readReacts(last.c, last.m, await getNames());
  if (got.error) { if (got.status === 404) await kv(['DEL', LAST]); return 'discord said ' + got.status; }
  const list = got.lists[0].map(u => u.name), key = SEEN_V + got.lists[0].map(u => u.id + ':' + u.name).join('|');
  if (seen === key) return 'no change';
  // who has the RSVP buff (_buffs.js): everyone who reacted, until game day ends (when tv:last runs out)
  const [ttl] = await kv(['TTL', LAST]);
  if (ttl > 0) await kv(['SET', 'bf:rsvp', JSON.stringify({ ids: got.lists[0].map(u => u.id), end: Date.now() + ttl * 1000, at: snowTime(last.m) }), 'EX', ttl]);
  const m = await dc(`/channels/${last.c}/messages/${last.m}`);
  if (!m) return 'invite not found';
  // RSVP chips for anyone new on the list, paid now with the buff (one #casino note per check); loaded here to avoid an import loop
  try { const { payRsvpNow } = await import('./_rewards.js'); await payRsvpNow(last.m, got.lists[0], infoFrom(m, stateOf(m, last)).date); } catch (e) { console.error('rsvp chips', e); }
  const st = stateOf(m, last);
  const payload = { embeds: [inviteEmbed(infoFrom(m, st), [list], st.image)], components: [], allowed_mentions: { parse: [] } };
  const body = await withMeme(payload, m);
  const r = await fetch(`${API}/channels/${last.c}/messages/${last.m}`, { method: 'PATCH',
    headers: { Authorization: `Bot ${process.env.DISCORD_BOT_TOKEN}`, ...(typeof body === 'string' ? { 'Content-Type': 'application/json' } : {}) }, body });
  if (!r.ok) return 'edit failed ' + r.status;
  await kv(['SET', SEEN, key, 'EX', KEEP]);
  return 'updated';
}
