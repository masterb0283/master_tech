// Bigisub (https://api.bigisub.ng, docs: rif.africa/technotronics/api/bigisub): Bulk SMS and Social Boost
// (likes, followers, views…). The key lives only in BIGISUB_API_KEY. There is no sandbox: every call is live.
import config from '../config.js';
import { ProviderError } from '../util.js';

const BASE = 'https://api.bigisub.ng';
let fetcher = (...a) => fetch(...a), fake = false; // replaceable in tests
export const setBigisubFetch = fn => { fake = !!fn; fetcher = fn || ((...a) => fetch(...a)); };
export const bigisubReady = () => !!config.bigisub.key;

/** One API call. Throws ProviderError: definite = Bigisub surely refused (safe to refund); otherwise outcome unknown. */
export async function bgCall(method, path, body, { timeoutMs = 45_000 } = {}) {
  // Safety lock: automated tests may only use a fake fetch, never the real Bigisub wallet.
  if (process.env.NODE_TEST_CONTEXT && !fake) throw new ProviderError('Blocked: tests must never call the real Bigisub account.', { definite: true });
  if (!config.bigisub.key) throw new ProviderError('Bigisub is not set up (BIGISUB_API_KEY).', { definite: true });
  let res, text;
  try {
    res = await fetcher(BASE + path, {
      method, signal: AbortSignal.timeout(timeoutMs),
      headers: { Authorization: `Token ${config.bigisub.key}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    text = await res.text();
  } catch (err) {
    throw new ProviderError(`Bigisub unreachable: ${err.message}`, { definite: false });
  }
  let data = null; try { data = JSON.parse(text); } catch { /* not JSON */ }
  const why = data?.message || data?.error || data?.detail || (data?.errors && JSON.stringify(data.errors).slice(0, 200)) || `HTTP ${res.status}`;
  if (res.status === 429 || res.status >= 500) throw new ProviderError(`Bigisub busy (${res.status}): ${why}`, { definite: false });
  if (res.status === 401 || res.status === 403) throw new ProviderError(`Bigisub refused the API key (${res.status}): ${why}`, { definite: true });
  if (res.status === 402) throw new ProviderError('Bigisub wallet balance is too low. Fund your Bigisub wallet.', { definite: true, lowBalance: true });
  if (res.status >= 400 || data?.success === false) throw new ProviderError(`Bigisub: ${why}`, { definite: res.status >= 400 && res.status < 500 });
  if (!data) throw new ProviderError(`Bigisub sent an unreadable reply (${res.status}).`, { definite: false });
  return data;
}

/** Your Bigisub wallet in ₦ (what's free to spend). */
export async function bigisubBalance() {
  const d = await bgCall('GET', '/api/v2/financial/wallet/balance/', null, { timeoutMs: 15_000 });
  const x = d?.data ?? d;
  const v = Number(x?.balance) - (Number(x?.pending_amount) || 0);
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : null;
}

/* ---------------- Bulk SMS ---------------- */
export async function bgSendSms({ sender, numbers, message }) {
  const d = await bgCall('POST', '/api/v2/communications/sms/send/', { recipients: numbers, message, sender_name: sender });
  const x = d?.data ?? {};
  const id = x.job_id ?? x.transaction_id;
  if (!id) throw new ProviderError('Bigisub accepted the SMS but sent no job ID.', { definite: false });
  // Sending is synchronous at Bigisub for now: a job that comes back "failed" with nothing sent was not delivered to anyone.
  if (String(x.status).toLowerCase() === 'failed' && !(Number(x.sent_count) > 0)) {
    let why = '';
    try { why = (await bgSmsJob(String(id), { full: true })).error; } catch { /* reason unknown */ }
    throw new ProviderError(`Bigisub could not send the SMS${why ? `: ${why}` : ''}`, { definite: true, smsCredits: /credit/i.test(why) });
  }
  return { messageId: String(id), cost: Number(x.total_cost) || null };
}
/** Delivery per number: [{ phone: '080…', status }] (statuses: pending, sent, delivered, failed). */
// With { full: true }: { status, error, recipients } (error = the first recipient's failure reason, e.g. "Insufficient SMS credits").
export async function bgSmsJob(jobId, { full = false } = {}) {
  const d = await bgCall('GET', `/api/v2/communications/sms/job/${encodeURIComponent(jobId)}/status/`, null, { timeoutMs: 20_000 });
  const x = d?.data ?? d ?? {};
  const list = x.recipients || x.results || x.messages || x.items || [];
  const recipients = (Array.isArray(list) ? list : []).map(r => ({ phone: String(r.phone_number ?? r.recipient ?? r.phone ?? r.number ?? ''), status: String(r.status ?? r.delivery_status ?? ''), error: String(r.error || '') }));
  if (!full) return recipients;
  return { status: String(x.status || ''), error: (recipients.find(r => r.error) || {}).error || '', recipients };
}

/* ---------------- Social Boost (Marketing Hub) ---------------- */
/** Every active service, all pages. Each: { id, name, platform, category, description, per1000 (₦ cost), min, max, refill, cancel }. */
export async function bgBoostServices() {
  const out = [];
  let path = '/api/v2/marketinghub/services/?page=1';
  for (let i = 0; path && i < 60; i++) {
    const d = await bgCall('GET', path, null, { timeoutMs: 30_000 });
    const page = d?.results ?? d?.data?.results ?? d?.data ?? [];
    for (const s of Array.isArray(page) ? page : []) out.push(s);
    const next = d?.next ?? d?.data?.next;
    path = next ? (String(next).startsWith('http') ? new URL(next).pathname + new URL(next).search : String(next)) : null;
  }
  return out;
}
export async function bgBoostOrder({ serviceId, link, quantity }) {
  const d = await bgCall('POST', '/api/v2/marketinghub/order/create/', { service_id: serviceId, link, quantity });
  const o = d?.data?.order ?? d?.data ?? {};
  const id = o.tran_id ?? o.order_id ?? o.id;
  if (!id) throw new ProviderError('Bigisub accepted the boost order but sent no order ID.', { definite: false });
  return { orderId: String(id), status: String(o.status || 'pending'), cost: Number(o.total_amount ?? o.amount) || null };
}
/** { status, delivered, remains } (delivered/remains may be null when Bigisub doesn't say). */
export async function bgBoostStatus(orderId) {
  const d = await bgCall('GET', `/api/v2/marketinghub/order/status/?order_id=${encodeURIComponent(orderId)}`, null, { timeoutMs: 20_000 });
  const o = d?.data?.order ?? d?.data ?? {};
  const num = v => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
  return { status: String(o.status || '').toLowerCase(), delivered: num(o.delivered ?? o.quantity_delivered ?? o.delivered_quantity), remains: num(o.remains ?? o.remaining ?? o.remaining_quantity), startCount: num(o.start_count) };
}
