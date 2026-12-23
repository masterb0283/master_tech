// Sizzle Social (https://app.sizzlesocial.ng/api/docs): a social media panel (standard "SMM panel" API) used for Social
// Boost alongside Bigisub. The key lives only in SIZZLE_API_KEY. Every call is a POST of form fields with key + action.
// Rates are naira per 1,000. There is no sandbox, and orders can't be cancelled through the API.
import config from '../config.js';
import { ProviderError } from '../util.js';

const URL_ = 'https://app.sizzlesocial.ng/api/v1';
let fetcher = (...a) => fetch(...a), fake = false; // replaceable in tests
export const setSizzleFetch = fn => { fake = !!fn; fetcher = fn || ((...a) => fetch(...a)); };
export const sizzleReady = () => !!config.sizzle.key;

/** One call. Throws ProviderError: definite = Sizzle surely did nothing (safe to refund); otherwise unknown. */
export async function szCall(action, params = {}, { timeoutMs = 45_000 } = {}) {
  // Safety lock: automated tests may only use a fake fetch, never the real Sizzle account.
  if (process.env.NODE_TEST_CONTEXT && !fake) throw new ProviderError('Blocked: tests must never call the real Sizzle account.', { definite: true });
  if (!config.sizzle.key) throw new ProviderError('Sizzle is not set up (SIZZLE_API_KEY).', { definite: true });
  let res, text;
  try {
    res = await fetcher(URL_, {
      method: 'POST', signal: AbortSignal.timeout(timeoutMs),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({ key: config.sizzle.key, action, ...Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])) }).toString(),
    });
    text = await res.text();
  } catch (err) {
    throw new ProviderError(`Sizzle unreachable: ${err.message}`, { definite: false });
  }
  let data = null; try { data = JSON.parse(text); } catch { /* errors can be plain text */ }
  const why = String((data && typeof data === 'object' && !Array.isArray(data) && (data.error || data.message)) || (data == null ? text : '') || `HTTP ${res.status}`).trim().slice(0, 200);
  if (res.status === 429 || res.status >= 500) throw new ProviderError(`Sizzle busy (${res.status}): ${why}`, { definite: false });
  if (/api_is_disable|user_not_found/i.test(why) && (data == null || data.error)) throw new ProviderError('Sizzle rejected the API key. Check SIZZLE_API_KEY on Railway.', { definite: true });
  if (/not_enough_funds/i.test(why) && (data == null || data.error)) throw new ProviderError('Sizzle balance is too low. Fund your Sizzle account.', { definite: true, lowBalance: true });
  if (res.status >= 400 || data == null || (typeof data === 'object' && !Array.isArray(data) && data.error) || data?.status === 'error') {
    throw new ProviderError(`Sizzle: ${why.replace(/_/g, ' ')}`, { definite: res.status < 500 });
  }
  return data;
}

export async function sizzleBalance() {
  const d = await szCall('balance', {}, { timeoutMs: 15_000 });
  const v = Number(d?.balance);
  return Number.isFinite(v) ? v : null;
}

// Category words → our platform ids (src/boost.js PLATFORMS).
const PLATFORM_WORDS = [['instagram', 'instagram'], ['tiktok', 'tiktok'], ['facebook', 'facebook'], ['youtube', 'youtube'], ['twitter', 'twitter'], ['x ', 'twitter'],
  ['telegram', 'telegram'], ['whatsapp', 'whatsapp'], ['spotify', 'spotify'], ['audiomack', 'audiomack'], ['apple music', 'applemusic'], ['linkedin', 'linkedin'],
  ['snapchat', 'snapchat'], ['threads', 'threads'], ['twitch', 'twitch'], ['soundcloud', 'soundcloud'], ['boomplay', 'boomplay'], ['pinterest', 'pinterest'], ['discord', 'discord']];
const platformOf = cat => { const c = String(cat || '').toLowerCase() + ' '; return (PLATFORM_WORDS.find(([w]) => c.startsWith(w)) || [])[1] || null; };
const tidy = s => String(s || '').replace(/[^\x20-\x7E]/g, ' ').replace(/\[\s*\]/g, '').replace(/\s{2,}/g, ' ').trim();
/** "INSTAGRAM Followers [ 🇳🇬 Nigeria ] [ ✅ Normal Quality ]" → "Instagram Followers [Nigeria] [Normal Quality]". */
export const tidyCategory = c => tidy(c).replace(/\[\s*/g, '[').replace(/\s*\]/g, ']').replace(/^([A-Z][A-Z.]+)\b/, w => w.charAt(0) + w.slice(1).toLowerCase()).slice(0, 60);
export const PER_CATEGORY = 8; // the cheapest few of each kind, so the Boost page stays quick

/** Link + quantity services (no accounts, comment lists, subscriptions…), the cheapest few per category, in the shape
 *  src/boost.js uses. Ids are "sz<id>" so they never clash with Bigisub's. */
export async function szBoostServices() {
  const list = await szCall('services', {}, { timeoutMs: 60_000 });
  if (!Array.isArray(list)) throw new ProviderError('Sizzle sent an unreadable services list.', { definite: false });
  const byCat = new Map();
  for (const s of list) {
    if (String(s.type || 'default').toLowerCase() !== 'default') continue;
    if (/accounts?\b|subscription/i.test(s.category)) continue;
    const platform = platformOf(s.category), rate = Number(s.rate), min = Number(s.min), max = Number(s.max);
    if (!platform || !(rate > 0) || !(min > 0) || !(max >= min)) continue;
    const category = tidyCategory(s.category);
    if (!byCat.has(category)) byCat.set(category, []);
    byCat.get(category).push({
      id: 'sz' + String(s.service), supplier: 'sizzle', name: tidy(s.name).slice(0, 140), platform, category,
      description: tidy(s.desc).slice(0, 300), costPer1000Kobo: Math.round(rate * 100), min, max, refill: /refill/i.test(s.name) && !/no refill/i.test(s.name), cancel: false,
    });
  }
  return [...byCat.values()].flatMap(v => v.sort((a, b) => a.costPer1000Kobo - b.costPer1000Kobo).slice(0, PER_CATEGORY));
}

export async function szBoostOrder({ serviceId, link, quantity }) {
  const d = await szCall('add', { service: String(serviceId).replace(/^sz/, ''), link, quantity });
  if (d?.order == null) throw new ProviderError('Sizzle accepted the order but sent no order number.', { definite: false });
  return { orderId: String(d.order), status: 'pending', cost: null };
}
/** { status (lower case: pending, in progress, processing, completed, partial, canceled…), delivered, remains }. */
export async function szBoostStatus(orderId) {
  const d = await szCall('status', { order: orderId }, { timeoutMs: 20_000 });
  const remains = d?.remains != null && d.remains !== '' ? Number(d.remains) : null;
  return { status: String(d?.status || '').toLowerCase(), remains: Number.isFinite(remains) ? remains : null, delivered: null };
}

/* ---------------- Digital accounts (social media, email, VPN, gaming…) ---------------- */
/** "INSTAGRAM Accounts [ Year ] [ ⚡️ Instant ]" → "Instagram"; "WINDSCRIBE VPN Accounts …" → "Windscribe VPN". */
export const accountGroup = cat => tidy(String(cat).split(/\baccounts?\b/i)[0]).toLowerCase().replace(/\b\w/g, c => c.toUpperCase()).replace(/\bVpn\b/, 'VPN').replace(/\bOf\b/, 'of') || 'Other';
/** Account listings (one price per account), in our shape. Ids are "sz<id>". */
export async function szAccountServices() {
  const list = await szCall('services', {}, { timeoutMs: 60_000 });
  if (!Array.isArray(list)) throw new ProviderError('Sizzle sent an unreadable services list.', { definite: false });
  return list.filter(s => /\baccounts?\b/i.test(s.category) && String(s.type || 'default').toLowerCase() === 'default'
    && Number(s.rate) > 0 && Number(s.min) >= 1 && Number(s.max) >= Number(s.min))
    .map(s => ({
      id: 'sz' + String(s.service), group: accountGroup(s.category), category: tidyCategory(s.category), name: tidy(s.name).slice(0, 140),
      instant: !/sourced|manual/i.test(s.category + ' ' + s.name),
      description: String(s.desc || '').replace(/\r/g, '').replace(/[=]{4,}/g, '').replace(/[^\x20-\x7E\n\u00A0-\u024F]/g, '').replace(/\n{3,}/g, '\n\n').trim().slice(0, 1500),
      costKobo: Math.round(Number(s.rate) / 1000 * 100), // the rate is per 1,000 accounts
      min: Number(s.min), max: Number(s.max),
    }));
}
/** Orders accounts; Sizzle emails them to `email` (instant ones at once, sourced ones by hand later). */
export async function szAccountOrder({ serviceId, quantity, email }) {
  const d = await szCall('add', { service: String(serviceId).replace(/^sz/, ''), quantity, destination_email: email });
  if (d?.order == null) throw new ProviderError('Sizzle accepted the order but sent no order number.', { definite: false });
  return { orderId: String(d.order) };
}
