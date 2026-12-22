// Peyflex (https://client.peyflex.com.ng, docs: documenter.getpostman.com/view/17835214/2sB34imLMn):
// virtual numbers for OTP codes (and eSIM once Peyflex switches it on for the account).
// The key lives only in PEYFLEX_API_KEY. Every call is live.
import config from '../config.js';
import { ProviderError } from '../util.js';

const BASE = 'https://client.peyflex.com.ng';
let fetcher = (...a) => fetch(...a), fake = false; // replaceable in tests
export const setPeyflexFetch = fn => { fake = !!fn; fetcher = fn || ((...a) => fetch(...a)); };
export const peyflexReady = () => !!config.peyflex.key;

/** One API call. ProviderError.definite = Peyflex surely refused (safe to refund); otherwise outcome unknown. */
export async function pxCall(method, path, body, { timeoutMs = 45_000 } = {}) {
  // Safety lock: automated tests may only use a fake fetch, never the real Peyflex wallet.
  if (process.env.NODE_TEST_CONTEXT && !fake) throw new ProviderError('Blocked: tests must never call the real Peyflex account.', { definite: true });
  if (!config.peyflex.key) throw new ProviderError('Peyflex is not set up (PEYFLEX_API_KEY).', { definite: true });
  let res, text;
  try {
    res = await fetcher(BASE + path, {
      method, signal: AbortSignal.timeout(timeoutMs),
      headers: { Authorization: `Token ${config.peyflex.key}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    text = await res.text();
  } catch (err) {
    throw new ProviderError(`Peyflex unreachable: ${err.message}`, { definite: false });
  }
  let data = null; try { data = JSON.parse(text); } catch { /* not JSON */ }
  const why = data?.message || data?.error || data?.detail || `HTTP ${res.status}`;
  if (res.status === 429 || res.status >= 500) throw new ProviderError(`Peyflex busy (${res.status}): ${why}`, { definite: false });
  if (res.status === 401 || res.status === 403) throw new ProviderError(`Peyflex refused the API key (${res.status}): ${why}`, { definite: true });
  if (res.status === 402 || data?.error_code === 'INSUFFICIENT_BALANCE') throw new ProviderError('Peyflex wallet balance is too low. Fund your Peyflex wallet.', { definite: true, lowBalance: true });
  if (res.status >= 400) throw new ProviderError(`Peyflex: ${why}`, { definite: true });
  if (!data) throw new ProviderError(`Peyflex sent an unreadable reply (${res.status}).`, { definite: false });
  if (/^(failed|error)$/i.test(String(data.status || ''))) throw new ProviderError(`Peyflex: ${why}`, { definite: true });
  return data;
}

export async function peyflexBalance() {
  const d = await pxCall('GET', '/api/wallet/balance/', null, { timeoutMs: 15_000 });
  const v = Number(d?.wallet_credit);
  return Number.isFinite(v) ? v : null;
}

/* ---------------- Virtual numbers (OTP) ---------------- */
export async function pxOtpServices() {
  const d = await pxCall('GET', '/api/otp/services/', null, { timeoutMs: 20_000 });
  return (d.services || []).map(s => ({ id: Number(s.id), name: String(s.name || ''), icon: String(s.icon || ''), color: String(s.icon_color || ''), featured: !!s.is_featured, fromNgn: Number(s.price_ngn) || null, minutes: Number(s.validity_minutes) || null }));
}
export async function pxOtpCountries(serviceId) {
  const d = await pxCall('GET', `/api/otp/countries/?service_id=${encodeURIComponent(serviceId)}`, null, { timeoutMs: 20_000 });
  return (d.countries || []).map(c => ({ id: Number(c.id), name: String(c.name || ''), flag: String(c.flag || ''), iso: String(c.iso || ''), ngn: Number(c.price_ngn) || null }));
}
export async function pxOtpPrice(serviceId, countryId) {
  const d = await pxCall('GET', `/api/otp/price/?service_id=${encodeURIComponent(serviceId)}&country_id=${encodeURIComponent(countryId)}`, null, { timeoutMs: 20_000 });
  return { ngn: Number(d.price_ngn), minutes: Number(d.validity_minutes) || 18, service: String(d.service_name || ''), country: String(d.country_name || '') };
}

// Peyflex's docs show no example replies for these, so the fields are read flexibly (and the raw reply is kept).
const pick = (o, keys) => { for (const k of keys) { const v = k.split('.').reduce((x, p) => x?.[p], o); if (v != null && v !== '') return v; } return null; };
const REF = ['reference', 'activation.reference', 'data.reference', 'order.reference', 'activation_id', 'ref', 'id'];
const NUMBER = ['phone_number', 'number', 'phone', 'activation.phone_number', 'activation.number', 'data.phone_number', 'data.number', 'order.phone_number'];
const CODE = ['code', 'otp', 'sms_code', 'otp_code', 'activation.code', 'activation.otp', 'data.code', 'data.otp', 'sms.code'];
const SMS = ['sms', 'message_text', 'sms_text', 'full_sms', 'activation.sms', 'data.sms'];
const STATE = ['activation_status', 'state', 'otp_status', 'activation.status', 'data.status', 'order.status'];
const EXPIRES = ['expires_at', 'expiry', 'activation.expires_at', 'data.expires_at'];
export function readOtp(d) {
  const sms = pick(d, SMS);
  return {
    ref: pick(d, REF) != null ? String(pick(d, REF)) : null,
    number: pick(d, NUMBER) != null ? String(pick(d, NUMBER)) : null,
    code: pick(d, CODE) != null ? String(pick(d, CODE)) : (typeof sms === 'string' && /\b(\d{4,8})\b/.exec(sms)?.[1]) || null,
    sms: typeof sms === 'string' ? sms.slice(0, 300) : null,
    // The top-level "status" is usually the request result (SUCCESS); anything else there is the number's state.
    state: String(pick(d, STATE) || (/^(success|ok|true)$/i.test(String(d?.status ?? '')) ? '' : d?.status) || '').toLowerCase(),
    expiresAt: pick(d, EXPIRES),
    charged: Number(pick(d, ['charged', 'amount', 'price_ngn', 'data.amount'])) || null,
  };
}
export async function pxOtpPurchase(serviceId, countryId) {
  const d = await pxCall('POST', '/api/otp/purchase/', { service_id: serviceId, country_id: countryId });
  const o = readOtp(d);
  if (!o.ref) throw new ProviderError('Peyflex sold the number but sent no reference.', { definite: false });
  return { ...o, raw: d };
}
export async function pxOtpStatus(ref) { const d = await pxCall('GET', `/api/otp/status/${encodeURIComponent(ref)}/`, null, { timeoutMs: 20_000 }); return { ...readOtp(d), raw: d }; }
export async function pxOtpCancel(ref) { const d = await pxCall('POST', `/api/otp/cancel/${encodeURIComponent(ref)}/`, null, { timeoutMs: 20_000 }); return { ...readOtp(d), raw: d }; }
