// Small Ably helpers for features that push live updates (site roulette). The poker room and live tables keep their own copies.
// Env ABLY_API_KEY stays on the server; browsers get short-lived token requests that can only listen.
import { createHmac, randomBytes } from 'node:crypto';

export const ablyKey = () => process.env.ABLY_API_KEY || '';

/** Publishes one message (REST). Never throws; gives up after 1.5s. X-Ably-ClientId is required on this account (40161 without it). */
export async function ablyPublish(chan, name, data) {
  const key = ablyKey(); if (!key) return;
  const c = new AbortController(), timer = setTimeout(() => c.abort(), 1500);
  try {
    const r = await fetch(`https://rest.ably.io/channels/${encodeURIComponent(chan)}/messages`, { method: 'POST', signal: c.signal,
      headers: { Authorization: 'Basic ' + Buffer.from(key).toString('base64'), 'X-Ably-ClientId': Buffer.from('server').toString('base64'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, data: JSON.stringify(data) }) });
    if (!r.ok) console.error('ably publish', chan, r.status, (await r.text().catch(() => '')).slice(0, 200));
  } catch (e) { console.error('ably publish', chan, e.name); } finally { clearTimeout(timer); }
}

/** A signed token request that can only subscribe to the given channels (the browser swaps it for a token itself). */
export function ablyListenToken(clientId, chans) {
  const [keyName, secret] = ablyKey().split(':');
  // Ably signs the capability in its sorted form (channels A-Z, operations A-Z)
  const capability = JSON.stringify(Object.fromEntries([...chans].sort().map(c => [c, ['subscribe']])));
  const ttl = 4 * 3600e3, timestamp = Date.now(), nonce = randomBytes(12).toString('hex');
  const mac = createHmac('sha256', secret).update([keyName, ttl, capability, clientId, timestamp, nonce, ''].join('\n')).digest('base64');
  return { keyName, ttl, capability, clientId, timestamp, nonce, mac };
}
