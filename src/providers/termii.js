// Termii (https://developers.termii.com): Bulk SMS. The key lives only in TERMII_API_KEY; the account's own base URL
// in TERMII_BASE_URL (default https://v4.api.termii.com). Every call is live: there is no sandbox.
//   - Termii only sends from sender names approved on the Termii account (Dashboard › Sender ID). The approved list is
//     read every 10 minutes; a message whose sender isn't approved there goes through the other SMS supplier.
//   - channel "generic" (default) doesn't reach numbers on DND, and MTN blocks it from 8 PM to 8 AM; "dnd" (TERMII_CHANNEL=dnd)
//     reaches everyone but must be switched on by Termii support first.
//   - Up to 100 numbers per call: longer lists are sent in batches.
import config from '../config.js';
import { ProviderError } from '../util.js';

let fetcher = (...a) => fetch(...a), fake = false; // replaceable in tests
export const setTermiiFetch = fn => { fake = !!fn; fetcher = fn || ((...a) => fetch(...a)); };
export const termiiReady = () => !!config.termii.key;
const base = () => String(config.termii.baseUrl || 'https://v4.api.termii.com').replace(/\/+$/, '');
const intl = p => '234' + String(p).slice(1); // 08031234567 → 2348031234567

/** One API call. Throws ProviderError: definite = Termii surely refused (safe to refund); otherwise outcome unknown. */
async function call(method, path, body, { timeoutMs = 45_000 } = {}) {
  // Safety lock: automated tests may only use a fake fetch, never the real Termii account.
  if (process.env.NODE_TEST_CONTEXT && !fake) throw new ProviderError('Blocked: tests must never call the real Termii account.', { definite: true });
  if (!termiiReady()) throw new ProviderError('Termii is not set up (TERMII_API_KEY).', { definite: true });
  const key = encodeURIComponent(config.termii.key);
  const url = base() + path + (method === 'GET' ? `${path.includes('?') ? '&' : '?'}api_key=${key}` : '');
  let res, text;
  try {
    res = await fetcher(url, {
      method, signal: AbortSignal.timeout(timeoutMs),
      headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify({ api_key: config.termii.key, ...body }) : undefined,
    });
    text = await res.text();
  } catch (err) {
    throw new ProviderError(`Termii unreachable: ${err.message}`, { definite: false });
  }
  let data = null; try { data = JSON.parse(text); } catch { /* not JSON */ }
  const why = String(data?.message || data?.error || (typeof data === 'string' ? data : '') || text || `HTTP ${res.status}`).slice(0, 200);
  if (res.status === 429 || res.status >= 500) throw new ProviderError(`Termii busy (${res.status}): ${why}`, { definite: false });
  if (res.status === 401 || res.status === 403) throw new ProviderError(`Termii refused the API key (${res.status}): ${why}`, { definite: true });
  if (/insufficient/i.test(why)) throw new ProviderError(`Termii balance is too low: ${why}`, { definite: true, smsCredits: true });
  if (res.status >= 400) throw new ProviderError(`Termii: ${why}`, { definite: true });
  if (data == null) throw new ProviderError(`Termii sent an unreadable reply (${res.status}).`, { definite: false });
  return data;
}

/** Your Termii balance in ₦. */
export async function termiiBalance() {
  const d = await call('GET', '/api/get-balance', null, { timeoutMs: 15_000 });
  const v = Number(d?.balance);
  return Number.isFinite(v) ? v : null;
}

/* ---------- Approved sender names (cached, so checking an order needs no API call) ---------- */
let senders = new Set(), senderNames = [], sendersAt = 0;
const norm = s => String(s || '').trim().toLowerCase();
/** Reads the sender names Termii has approved (status "active"). Keeps the old list if Termii can't be reached. */
export async function refreshTermiiSenders() {
  if (!termiiReady()) { senders = new Set(); return []; }
  const names = [];
  for (let page = 0; page < 10; page++) {
    const d = await call('GET', `/api/sender-id?page=${page}`, null, { timeoutMs: 15_000 });
    const rows = Array.isArray(d) ? d : d?.content || d?.data || [];
    for (const r of rows) if (/^active$/i.test(String(r.status || '')) && r.sender_id) names.push(String(r.sender_id));
    if (Array.isArray(d) || d?.last !== false) break;
  }
  senders = new Set(names.map(norm)); senderNames = names; sendersAt = Date.now();
  return names;
}
/** True when this sender name is approved on Termii (from the last refresh). */
export const termiiSenderOk = s => termiiReady() && senders.has(norm(s));
export const termiiSenderCount = () => (termiiReady() ? senders.size : 0);
export const termiiSendersAge = () => sendersAt;
export const _setTermiiSenders = list => { senders = new Set(list.map(norm)); senderNames = [...list]; sendersAt = Date.now(); }; // tests
/** An approved Termii sender name, preferring the ones given (exact spelling as approved on Termii), or null. */
export const termiiPickSender = (...prefer) => {
  if (!termiiReady()) return null;
  for (const p of prefer) { const hit = p && senderNames.find(n => norm(n) === norm(p)); if (hit) return hit; }
  return senderNames[0] || null;
};

/** Sends one message. Returns { messageId: 'id1,id2', cost, unsent: [phones in batches Termii surely refused] }.
 *  Throws (refund-safe when definite) only if nothing at all was sent. */
export async function tmSendSms({ sender, numbers, message }) {
  const channel = /^dnd$/i.test(config.termii.channel) ? 'dnd' : 'generic';
  const ids = [], unsent = [];
  for (let i = 0; i < numbers.length; i += 100) {
    const batch = numbers.slice(i, i + 100);
    try {
      const d = await call('POST', '/api/sms/send/bulk', { to: batch.map(intl), from: sender, sms: message, type: 'plain', channel });
      const id = d?.message_id_str || d?.message_id;
      if (!id || (d.code && d.code !== 'ok')) throw new ProviderError(`Termii: ${d?.message || 'no message ID in the reply'}`, { definite: !!(d?.code && d.code !== 'ok') });
      ids.push(String(id));
    } catch (err) {
      if (!ids.length) throw err;               // nothing went out: the whole order fails (refunded when definite)
      if (err.definite) unsent.push(...batch);  // later batch surely refused: refunded by the checker
      else ids.push('?' + i);                   // outcome unknown: not refunded automatically
    }
  }
  return { messageId: ids.join(','), cost: null, unsent };
}

/** Delivery rows for a sent message: [{ phone (080…), status }]. */
export async function tmSmsReport(messageId) {
  const out = [];
  for (const id of String(messageId || '').split(',').filter(x => x && !x.startsWith('?'))) {
    const d = await call('GET', `/api/sms/inbox?message_id=${encodeURIComponent(id)}`, null, { timeoutMs: 20_000 });
    const rows = Array.isArray(d) ? d : d?.data || d?.content || [];
    for (const r of rows) out.push({ phone: String(r.receiver || r.to || '').replace(/^\+?234/, '0'), status: String(r.status || '') });
  }
  return out;
}
