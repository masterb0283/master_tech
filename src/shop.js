// Game top-ups and gift cards, bought from Gsubz (https://gsubz.com/api_doc/ · Games, Gift Cards).
// Browsing is free and public at Gsubz; our price = Gsubz's price + SHOP_MARKUP % (at least SHOP_MIN_PROFIT ₦), rounded
// up to ₦10. Buying goes through POST /purchase { service: 'games' | 'giftcards', productID, ... } (PIN, wallet, refunds).
// Every order carries our reference (requestID): Gsubz refuses it twice and we look orders up by it.
// Safety: a clear refusal (out of stock, player not found, low wallet…) is refunded at once; anything unclear stays
// pending and is checked every 2 minutes (src/pending.js → providers checkOrder → shopOrderStatus).
import config from './config.js';
import { HttpError, ProviderError } from './util.js';
import { gsubzReady } from './providers/gsubz.js';

const BASE = 'https://api.gsubz.com/api';
let fetchImpl = null;
/** Tests replace fetch so they never reach the real Gsubz account. */
export const setShopFetch = f => { fetchImpl = f; };

export const KINDS = {
  games: { path: 'games', idKey: 'gameID', listKey: 'games', one: 'game', label: 'Game top-up' },
  giftcards: { path: 'giftcards', idKey: 'brandID', listKey: 'brands', one: 'brand', label: 'Gift card' },
};
/** The shop sells when the Gsubz key is set (GSUBZ_SHOP=false stops it) and the service isn't switched off in Admin › Services.
 *  Separate from GSUBZ_ENABLED, which only decides whether data orders may go to Gsubz. */
export const shopOn = kind => gsubzReady() && config.gsubz.shop !== false && config.services?.[kind] !== false;

async function call(method, path, fields = null, { auth = true, timeoutMs = 30_000 } = {}) {
  if (auth && !gsubzReady()) throw new ProviderError('Gsubz is not configured (GSUBZ_API_KEY).', { definite: true });
  if (process.env.NODE_TEST_CONTEXT && !fetchImpl) throw new ProviderError('Blocked: tests must never call the real Gsubz account.', { definite: true });
  const body = fields ? new URLSearchParams({ ...(auth ? { api: config.gsubz.key } : {}), ...fields }) : undefined;
  const res = await (fetchImpl || fetch)(BASE + path, {
    method,
    headers: { Accept: 'application/json', ...(auth ? { Authorization: `Bearer ${config.gsubz.key}` } : {}), ...(body ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) },
    body, signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { http: res.status, body: json, text: text.slice(0, 200) };
}
const msgOf = r => String(r.body?.api_response || r.body?.description || r.body?.error || r.text || `HTTP ${r.http}`).slice(0, 200);

/** Our selling price (kobo) for something Gsubz sells for `naira`. */
export function shopPrice(naira) {
  const cost = Math.round(Number(naira) * 100);
  const pct = Number(config.shop?.markupPercent ?? 5), min = Math.round(Number(config.shop?.minProfit ?? 50) * 100);
  const p = Math.max(cost + Math.round(cost * pct / 100), cost + min);
  return Math.ceil(p / 1000) * 1000; // up to ₦10
}

// Lists and products change rarely: kept for 10 minutes.
const cache = new Map();
async function cached(key, fn, ms = 10 * 60_000) {
  const c = cache.get(key);
  if (c && Date.now() - c.at < ms) return c.value;
  const value = await fn();
  cache.set(key, { at: Date.now(), value });
  if (cache.size > 300) cache.delete(cache.keys().next().value);
  return value;
}
export const forgetShop = () => cache.clear();

/** Games or gift card brands: [{ id, name, image, note, fromPrice }] with fromPrice in our prices (₦). */
export async function shopList(kind, q = '') {
  const K = KINDS[kind];
  const list = await cached(`${kind}:list`, async () => {
    const r = await call('GET', `/${K.path}/list/`, null, { auth: false });
    const rows = r.body?.[K.listKey];
    if (r.http !== 200 || !Array.isArray(rows)) throw new HttpError(502, `${K.label}s are not available right now. Please try again shortly.`);
    return rows.map(g => ({ id: Number(g[K.idKey]), name: String(g.name || ''), image: String(g.image || ''), note: g.note ? String(g.note) : '', fromPrice: Number(g.fromPrice) > 0 ? shopPrice(g.fromPrice) / 100 : null }))
      .filter(g => g.id > 0 && g.name);
  });
  const s = String(q || '').trim().toLowerCase();
  return s ? list.filter(g => g.name.toLowerCase().includes(s)) : list;
}

const FIELD = /^[a-z][a-z0-9_]{0,30}$/;
/** One game or brand: its lines (regions/servers), each line's required fields and products, in our prices. */
export async function shopItem(kind, id) {
  const K = KINDS[kind], n = Number(id);
  if (!(n > 0)) throw new HttpError(400, 'Choose an item.', { field: 'id' });
  return cached(`${kind}:${n}`, async () => {
    const r = await call('GET', `/${K.path}/products/?${K.idKey}=${n}`, null, { auth: false });
    if (r.http === 404) throw new HttpError(404, `That ${K.label.toLowerCase()} is not available.`);
    if (r.http !== 200 || !Array.isArray(r.body?.lines)) throw new HttpError(502, `${K.label}s are not available right now. Please try again shortly.`);
    const head = r.body[K.one] || {};
    return {
      id: n, name: String(head.name || ''), image: String(head.image || ''), note: head.note ? String(head.note) : '',
      lines: r.body.lines.map(l => ({
        id: String(l.lineID ?? ''), name: String(l.name || ''), region: l.region ? String(l.region) : '',
        requirements: (Array.isArray(l.requirements) ? l.requirements : []).filter(q => FIELD.test(String(q.field || '')))
          .map(q => ({ field: String(q.field), label: String(q.label || q.field), type: String(q.type || 'text'), required: q.required !== false, options: Array.isArray(q.options) ? q.options.slice(0, 200).map(o => (typeof o === 'object' ? { value: String(o.value ?? o.id ?? ''), label: String(o.label ?? o.name ?? o.value ?? '') } : { value: String(o), label: String(o) })) : null })),
        products: (Array.isArray(l.products) ? l.products : []).filter(p => p.productID != null && Number(p.price) > 0)
          .map(p => ({ id: String(p.productID), name: String(p.name || ''), costKobo: Math.round(Number(p.price) * 100), price: shopPrice(p.price) / 100, kind: p.kind === 'pack' ? 'pack' : 'amount', inStock: p.inStock === false ? false : p.inStock === true ? true : null })),
      })).filter(l => l.products.length),
    };
  }, 5 * 60_000);
}
/** Strips the supplier's cost before it goes to a customer. */
export const publicItem = item => ({ ...item, lines: item.lines.map(l => ({ ...l, products: l.products.map(({ costKobo, ...p }) => p) })) });

/** Finds a product in an item, with the line it belongs to. */
export async function findProduct(kind, itemId, productId) {
  const item = await shopItem(kind, itemId);
  for (const line of item.lines) {
    const p = line.products.find(x => x.id === String(productId));
    if (p) return { item, line, product: p };
  }
  throw new HttpError(400, 'Choose what to buy.', { field: 'productID' });
}
/** The customer's answers to a line's required fields (player ID, server…), checked. */
export function requirementValues(line, input = {}) {
  const out = {};
  for (const q of line.requirements) {
    const v = String(input[q.field] ?? '').trim().slice(0, 80);
    if (!v && q.required) throw new HttpError(400, `Enter ${q.label}.`, { field: q.field });
    if (v && q.options?.length && !q.options.some(o => o.value === v)) throw new HttpError(400, `Choose ${q.label}.`, { field: q.field });
    if (v) out[q.field] = v;
  }
  return out;
}

/** Checks a game player ID before buying: { found, playerName, region } (free, rate-limited at Gsubz). */
export async function validatePlayer(productId, values) {
  const r = await call('POST', '/games/validate/', { productID: String(productId), ...values }, { timeoutMs: 20_000 });
  const d = String(r.body?.description || '').toUpperCase();
  if (d === 'PLAYER_FOUND') return { found: true, playerName: String(r.body.playerName || ''), region: r.body.region ? String(r.body.region) : '' };
  if (d === 'NO_ID_NEEDED') return { found: true, playerName: '', region: '', noIdNeeded: true };
  if (d === 'PLAYER_NOT_FOUND') return { found: false, message: 'We could not find that player ID. Please check it and try again.' };
  if (/TOO_MANY/.test(d) || r.http === 429) throw new HttpError(429, 'Too many checks right now. Please wait a few minutes and try again.');
  throw new HttpError(502, 'The player check isn’t working right now. You can still buy if you are sure of the ID.');
}

const codesSecret = (kind, codes) => {
  const list = (Array.isArray(codes) ? codes : []).filter(c => c?.code);
  if (!list.length) return null;
  return { label: kind === 'giftcards' ? (list.length > 1 ? 'Gift card codes' : 'Gift card code') : (list.length > 1 ? 'Codes' : 'Code'),
    values: list.map(c => [String(c.code), c.serial ? `PIN/Serial ${c.serial}` : '', c.expiry ? `Expires ${c.expiry}` : ''].filter(Boolean).join(' · ')) };
};
// Refusals where Gsubz charged nothing: refund now.
const REFUSED = /OUT_OF_STOCK|PLAYER_NOT_FOUND|INSUFFICIENT_BALANCE|INVALID_PLAN|INVALID_API|INVALID_CONTENT|REQUIRED_CONTENT|SERVICE_DISABLED|ACCOUNT_BLOCKED|TOO_MANY_REQUESTS|REGION_MISMATCH|PRICE_CHANGED|BELOW_MINIMUM|ORDER_FAILED|CONTENT_NOT_FOUND/;

/** Buys one product. Returns { providerRef, cost, secret } when done; throws ProviderError otherwise. */
export async function shopBuy(kind, { productId, values, ref }) {
  let r;
  try { r = await call('POST', `/${KINDS[kind].path}/buy/`, { productID: String(productId), ...values, requestID: ref }, { timeoutMs: 90_000 }); }
  catch (err) {
    if (err instanceof ProviderError) throw err;
    throw new ProviderError(`Gsubz didn’t answer (${err.message}).`, { definite: false }); // may have been placed
  }
  const b = r.body, st = String(b?.status || '').toLowerCase(), d = String(b?.description || '').toUpperCase();
  if (b && st === 'successful') {
    const order = String(b.orderStatus || '').toLowerCase(), cost = Number(b.amountPaid) > 0 ? Number(b.amountPaid) : undefined;
    const providerRef = b.transactionID != null ? String(b.transactionID) : undefined;
    if (order === 'completed') return { providerRef, cost, secret: codesSecret(kind, b.codes), playerName: b.playerName ? String(b.playerName) : '' };
    if (order === 'refunded') throw new ProviderError(`Gsubz: ${msgOf(r)}`, { definite: true });
    const e = new ProviderError('Gsubz is still completing this order.', { definite: false }); // charged, finishing soon
    e.providerRef = providerRef; e.cost = cost;
    throw e;
  }
  if (b && st === 'failed' && REFUSED.test(d) && !/DUPLICATE/.test(d)) {
    const friendly = d === 'OUT_OF_STOCK' ? 'That item is out of stock right now. You were not charged.' : d === 'PLAYER_NOT_FOUND' ? 'That player ID wasn’t found. You were not charged.' : `Gsubz: ${msgOf(r)}`;
    throw new ProviderError(friendly, { definite: true, lowBalance: d === 'INSUFFICIENT_BALANCE' });
  }
  const e = new ProviderError(`Gsubz: no clear answer yet (${msgOf(r)}).`, { definite: false });
  e.providerRef = b?.transactionID != null ? String(b.transactionID) : undefined;
  throw e;
}

/** A pending order by our reference: { state: 'done' | 'failed' | 'notfound' | 'waiting', secret?, cost? }. */
export async function shopOrderStatus(kind, ref) {
  const r = await call('POST', `/${KINDS[kind].path}/orders/`, { requestID: ref }, { timeoutMs: 20_000 });
  if (r.http === 404 || /NOT_FOUND/.test(String(r.body?.description || '').toUpperCase())) return { state: 'notfound', reason: 'Gsubz has no order with this reference' };
  const o = Array.isArray(r.body?.orders) ? r.body.orders.find(x => String(x.requestID) === ref) || (r.body.orders.length === 1 ? r.body.orders[0] : null) : null;
  if (!o) { if (r.http !== 200) throw new Error(`Gsubz ${kind} orders: ${msgOf(r)}`); return { state: 'waiting', reason: 'Gsubz: order not listed yet' }; }
  const st = String(o.orderStatus || '').toLowerCase();
  if (st === 'completed') return { state: 'done', providerRef: o.transactionID != null ? String(o.transactionID) : undefined, cost: Number(o.amountPaid) > 0 ? Number(o.amountPaid) : undefined, secret: codesSecret(kind, o.codes), remark: '' };
  if (st === 'refunded') return { state: 'failed', reason: 'Gsubz refunded this order (not delivered)' };
  return { state: 'waiting', reason: `Gsubz: ${o.orderStatus || 'processing'}` };
}
