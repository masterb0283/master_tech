// 5SIM (https://5sim.net, docs: https://5sim.net/docs): virtual numbers that receive one verification code.
// The key lives only in FIVESIM_API_KEY. Prices are in US dollars; FIVESIM_NGN_RATE turns them into naira (set it a
// little above the rate you actually pay to fund 5SIM, so a weaker naira can't turn a sale into a loss).
//   Apps ("products") are a fixed list of popular ones; for each country we buy from the cheapest operator that has
//   numbers in stock and a decent success rate.
import config from '../config.js';
import { ProviderError } from '../util.js';

const BASE = 'https://5sim.net/v1';
let fetcher = (...a) => fetch(...a), fake = false; // replaceable in tests
export const setFiveSimFetch = fn => { fake = !!fn; fetcher = fn || ((...a) => fetch(...a)); };
export const fiveSimReady = () => !!config.fivesim.key;
/** Dollars → naira (whole naira, rounded up). */
export const usdToNgn = usd => Math.ceil(Number(usd) * Math.max(1, Number(config.fivesim.ngnRate) || 1600));

/** One GET call. Throws ProviderError: definite = 5SIM surely did nothing (safe to refund); otherwise unknown. */
async function call(path, { timeoutMs = 30_000 } = {}) {
  // Safety lock: automated tests may only use a fake fetch, never the real 5SIM account.
  if (process.env.NODE_TEST_CONTEXT && !fake) throw new ProviderError('Blocked: tests must never call the real 5SIM account.', { definite: true });
  if (!config.fivesim.key) throw new ProviderError('5SIM is not set up (FIVESIM_API_KEY).', { definite: true });
  let res, text;
  try {
    res = await fetcher(BASE + path, { method: 'GET', signal: AbortSignal.timeout(timeoutMs), headers: { Authorization: `Bearer ${config.fivesim.key}`, Accept: 'application/json' } });
    text = await res.text();
  } catch (err) {
    throw new ProviderError(`5SIM unreachable: ${err.message}`, { definite: false });
  }
  let data = null; try { data = JSON.parse(text); } catch { /* 5SIM answers errors in plain text */ }
  const why = String((data && (data.message || data.error)) || text || `HTTP ${res.status}`).trim().slice(0, 200);
  if (res.status === 401) throw new ProviderError('5SIM rejected the API key. Check FIVESIM_API_KEY on Railway.', { definite: true });
  if (res.status === 429 || res.status >= 500) throw new ProviderError(`5SIM busy (${res.status}): ${why}`, { definite: false });
  if (res.status >= 400) throw new ProviderError(`5SIM: ${why}`, { definite: true, lowBalance: /balance/i.test(why) });
  // A plain-text 200 is an error message ("no free phones", "not enough user balance"…): no order was made.
  if (data == null || typeof data !== 'object') throw new ProviderError(`5SIM: ${why}`, { definite: true, lowBalance: /balance/i.test(why) });
  return data;
}

/** Your 5SIM balance in naira (at FIVESIM_NGN_RATE), and in dollars. */
export async function fiveSimBalance() {
  const d = await call('/user/profile', { timeoutMs: 15_000 });
  const usd = Number(d.balance);
  return Number.isFinite(usd) ? usdToNgn(usd) : null;
}
export async function fiveSimBalanceUsd() { const d = await call('/user/profile', { timeoutMs: 15_000 }); return Number(d.balance); }

// [5SIM product, name, icon, colour, featured]
export const PRODUCTS = [
  ['whatsapp', 'WhatsApp', 'fa-brands fa-whatsapp', '#25D366', 1], ['telegram', 'Telegram', 'fa-brands fa-telegram', '#229ED9', 1],
  ['facebook', 'Facebook', 'fa-brands fa-facebook', '#1877F2', 1], ['instagram', 'Instagram', 'fa-brands fa-instagram', '#E4405F', 1],
  ['google', 'Google / Gmail', 'fa-brands fa-google', '#4285F4', 1], ['tiktok', 'TikTok', 'fa-brands fa-tiktok', '#111111', 1],
  ['twitter', 'X (Twitter)', 'fa-brands fa-x-twitter', '#111111', 0], ['snapchat', 'Snapchat', 'fa-brands fa-snapchat', '#F7C600', 0],
  ['discord', 'Discord', 'fa-brands fa-discord', '#5865F2', 0], ['openai', 'ChatGPT / OpenAI', 'fa-solid fa-robot', '#10A37F', 0],
  ['microsoft', 'Microsoft / Outlook', 'fa-brands fa-microsoft', '#0078D4', 0], ['apple', 'Apple ID', 'fa-brands fa-apple', '#111111', 0],
  ['amazon', 'Amazon', 'fa-brands fa-amazon', '#FF9900', 0], ['paypal', 'PayPal', 'fa-brands fa-paypal', '#003087', 0],
  ['linkedin', 'LinkedIn', 'fa-brands fa-linkedin', '#0A66C2', 0], ['yahoo', 'Yahoo', 'fa-brands fa-yahoo', '#6001D2', 0],
  ['signal', 'Signal', 'fa-solid fa-comment-dots', '#3A76F0', 0], ['viber', 'Viber', 'fa-brands fa-viber', '#7360F2', 0],
  ['wechat', 'WeChat', 'fa-brands fa-weixin', '#07C160', 0], ['line', 'LINE', 'fa-brands fa-line', '#06C755', 0],
  ['imo', 'imo', 'fa-solid fa-comments', '#0E7AFE', 0], ['skype', 'Skype', 'fa-brands fa-skype', '#00AFF0', 0],
  ['tinder', 'Tinder', 'fa-solid fa-fire', '#FE3C72', 0], ['badoo', 'Badoo', 'fa-solid fa-heart', '#783BF9', 0],
  ['uber', 'Uber', 'fa-brands fa-uber', '#111111', 0], ['bolt', 'Bolt', 'fa-solid fa-car', '#34D186', 0],
  ['netflix', 'Netflix', 'fa-solid fa-film', '#E50914', 0], ['steam', 'Steam', 'fa-brands fa-steam', '#171A21', 0],
  ['airbnb', 'Airbnb', 'fa-brands fa-airbnb', '#FF5A5F', 0], ['ebay', 'eBay', 'fa-brands fa-ebay', '#E53238', 0],
  ['alibaba', 'Alibaba / AliExpress', 'fa-solid fa-bag-shopping', '#FF6A00', 0], ['payoneer', 'Payoneer', 'fa-solid fa-credit-card', '#FF4800', 0],
];
export const MINUTES = 20; // a 5SIM activation number lives 20 minutes

/** The operator to buy from in one country: in stock, preferably with a success rate of 20%+, then the cheapest. */
export function bestOperator(ops) {
  const list = Object.entries(ops || {}).map(([op, x]) => ({ op, cost: Number(x?.cost), count: Number(x?.count) || 0, rate: Number(x?.rate) || 0 }))
    .filter(x => x.count > 0 && x.cost > 0);
  if (!list.length) return null;
  const good = list.filter(x => x.rate >= 20);
  return (good.length ? good : list).sort((a, b) => a.cost - b.cost || b.rate - a.rate)[0];
}

/** Prices for one app: { country: { operator: { cost, count, rate } } }. */
export async function fsPrices(product, country = null) {
  const d = await call(`/guest/prices?product=${encodeURIComponent(product)}${country ? `&country=${encodeURIComponent(country)}` : ''}`);
  if (country) return { [country]: d?.[country]?.[product] || d?.[product]?.[country] || {} };
  return d?.[product] || {};
}

let countryNames = { at: 0, map: {} };
const flagOf = iso => (/^[a-z]{2}$/i.test(iso) ? String.fromCodePoint(...[...iso.toUpperCase()].map(c => 0x1F1E6 + c.charCodeAt(0) - 65)) : '🌍');
/** country id → { name, iso, flag } (cached a day). */
export async function fsCountryInfo() {
  if (Object.keys(countryNames.map).length && Date.now() - countryNames.at < 86_400_000) return countryNames.map;
  const d = await call('/guest/countries');
  const map = {};
  for (const [id, c] of Object.entries(d || {})) {
    const iso = Object.keys(c?.iso || {})[0] || '';
    map[id] = { name: String(c?.text_en || id), iso: iso.toUpperCase(), flag: flagOf(iso) };
  }
  if (Object.keys(map).length) countryNames = { at: Date.now(), map };
  return map;
}

/** Countries for one app, each priced at its best operator: [{ id, name, flag, iso, ngn, usd, operator }]. */
export async function fsCountries(product) {
  const [prices, info] = await Promise.all([fsPrices(product), fsCountryInfo()]);
  const out = [];
  for (const [country, ops] of Object.entries(prices)) {
    const best = bestOperator(ops);
    if (!best) continue;
    const i = info[country] || { name: country.replace(/^\w/, c => c.toUpperCase()), iso: '', flag: '🌍' };
    out.push({ id: country, name: i.name, flag: i.flag, iso: i.iso, ngn: usdToNgn(best.cost), usd: best.cost, operator: best.op });
  }
  return out;
}

/** The apps we offer, with the cheapest price anywhere ("from"). Apps with no numbers in stock are left out. */
export async function fsServices() {
  const out = [];
  for (let i = 0; i < PRODUCTS.length; i += 6) { // a few at a time, to be gentle with 5SIM
    const batch = await Promise.all(PRODUCTS.slice(i, i + 6).map(async ([id, name, icon, color, featured]) => {
      try {
        const prices = await fsPrices(id);
        const costs = Object.values(prices).map(bestOperator).filter(Boolean).map(b => b.cost);
        return costs.length ? { id, name, icon, color, featured: !!featured, fromNgn: usdToNgn(Math.min(...costs)), minutes: MINUTES } : null;
      } catch { return null; }
    }));
    out.push(...batch.filter(Boolean));
  }
  return out;
}

/** Today's price in one country (so a price rise can't lose money): { ngn, usd, operator, minutes }. */
export async function fsPrice(product, country) {
  const p = await fsPrices(product, country);
  const best = bestOperator(p[country]);
  return best ? { ngn: usdToNgn(best.cost), usd: best.cost, operator: best.op, minutes: MINUTES } : { ngn: 0 };
}

/** Reads a 5SIM order into the shape the app uses. */
export function readOrder(o) {
  const sms = Array.isArray(o?.sms) ? o.sms : [];
  const last = sms[sms.length - 1] || null;
  const code = last?.code ? String(last.code) : (last?.text && /\b(\d{4,8})\b/.exec(last.text)?.[1]) || null;
  return {
    ref: o?.id != null ? String(o.id) : null, number: o?.phone ? String(o.phone) : null, code, sms: last?.text ? String(last.text).slice(0, 300) : null,
    state: String(o?.status || '').toLowerCase(), expiresAt: o?.expires || null, charged: Number(o?.price) > 0 ? usdToNgn(o.price) : null,
  };
}
export async function fsBuy(product, country, operator) {
  const d = await call(`/user/buy/activation/${encodeURIComponent(country)}/${encodeURIComponent(operator || 'any')}/${encodeURIComponent(product)}`, { timeoutMs: 45_000 });
  const o = readOrder(d);
  if (!o.ref) throw new ProviderError('5SIM sold the number but sent no order ID.', { definite: false });
  return { ...o, raw: d };
}
export async function fsStatus(id) { const d = await call(`/user/check/${encodeURIComponent(id)}`, { timeoutMs: 20_000 }); return { ...readOrder(d), raw: d }; }
export async function fsCancel(id) { const d = await call(`/user/cancel/${encodeURIComponent(id)}`, { timeoutMs: 20_000 }); return { ...readOrder(d), raw: d }; }
/** Marks an order done once the code arrived (tidy; 5SIM would also close it when time runs out). */
export async function fsFinish(id) { try { await call(`/user/finish/${encodeURIComponent(id)}`, { timeoutMs: 15_000 }); } catch { /* not important */ } }
