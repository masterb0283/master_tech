// Gsubz virtual numbers (https://gsubz.com/api_doc/ › Virtual Numbers): a one-time number that receives one
// verification code. Paid from the same Gsubz wallet as data, so no dollar account is needed.
//   Gsubz lists countries first, then the apps in each country; our page goes app first, then country. So we build an
//   index (every country's apps and prices) in the background, a few requests at a time, and keep it for 3 hours.
//   Every purchase carries our own reference (requestID): Gsubz never sells twice for it, and we look orders up by it.
// Safety rules (same as the other suppliers):
//   - Gsubz clearly refused (out of stock, low wallet, bad key…) → ProviderError definite: true (refund the customer).
//   - No answer / server error → we look the order up by our reference before deciding; still unknown → definite: false.
import config from '../config.js';
import { ProviderError, sleep } from '../util.js';
import { gsubzCall, gsubzReady } from './gsubz.js';
import { PRODUCTS } from './fivesim.js';

/** Gsubz sells the numbers when its key is set (GSUBZ_NUMBERS=false hands them back to 5SIM / Peyflex). */
export const gsubzNumbersOn = () => gsubzReady() && config.gsubz.numbers !== false;
export const GS_MINUTES = 20; // a one-time Gsubz number waits 20 minutes for its code, then refunds itself

const failed = r => r.body?.status === 'failed' || r.http >= 400;
const why = r => String(r.body?.api_response || r.body?.description || r.body?.error || r.text || `HTTP ${r.http}`).slice(0, 200);
const desc = r => String(r.body?.description || '').toUpperCase();
const flagOf = iso => (/^[a-z]{2}$/i.test(iso) ? String.fromCodePoint(...[...iso.toUpperCase()].map(c => 0x1F1E6 + c.charCodeAt(0) - 65)) : '🌍');

/** One call; network failures become "unknown" errors. */
async function req(method, path, fields = null, opts = {}) {
  try { return await gsubzCall(method, path, fields, opts); }
  catch (err) {
    if (err instanceof ProviderError) throw err;
    throw new ProviderError(`Gsubz didn’t answer (${err.message}).`, { definite: false });
  }
}
// Gsubz limits how fast we may ask ("You sent too many requests…"): wait and ask again, twice. No waits in tests.
const BUSY = /too many requests|429|rate limit|wait a minute/i;
const WAITS = () => (process.env.NODE_TEST_CONTEXT ? [0, 0] : [3_000, 8_000]);
/** A GET listing; throws when Gsubz is busy (not when there's simply nothing in stock). */
async function list(path) {
  let r;
  for (const wait of [...WAITS(), null]) {
    r = await req('GET', path, null, { auth: false, timeoutMs: 20_000 });
    if (wait == null || !(r.http === 429 || BUSY.test(why(r)))) break;
    await sleep(wait);
  }
  if (r.http === 404 || /CONTENT_NOT_FOUND/.test(desc(r))) return null;
  if (failed(r) || !r.body) throw new ProviderError(`Gsubz: ${why(r)}`, { definite: r.http < 500 });
  return r.body;
}

export async function gsCountries() {
  const b = await list('/virtual-numbers/countries/?type=otp');
  return (b?.countries || []).map(c => ({ id: String(c.countryID), name: String(c.name || c.countryID), iso: String(c.iso || '').toUpperCase(), flag: flagOf(c.iso), fromNgn: Number(c.fromPrice) || 0 }));
}
export async function gsCountryApps(countryID, q = '') {
  const b = await list(`/virtual-numbers/services/?type=otp&countryID=${encodeURIComponent(countryID)}${q ? `&q=${encodeURIComponent(q)}` : ''}`);
  return (b?.services || []).map(s => ({ code: String(s.serviceCode), name: String(s.name || s.serviceCode), ngn: Number(s.price) || 0, stock: s.stock == null ? null : Number(s.stock), popular: !!s.popular }))
    .filter(s => s.ngn > 0 && s.stock !== 0);
}

// Icons and "featured" for well-known apps (matched on the first word of the name).
const keyOf = name => String(name || '').toLowerCase().split(/[\s/(]+/)[0].replace(/[^a-z0-9]/g, '');
const LOOK = new Map(PRODUCTS.map(([, name, icon, color, featured]) => [keyOf(name), { icon, color, featured: !!featured }]));
LOOK.set('x', LOOK.get('x') || { icon: 'fa-brands fa-x-twitter', color: '#111111', featured: false });
LOOK.set('gmail', LOOK.get('google'));
const MAX_APPS = 160; // the page lists apps; well-known and popular ones first, then those sold in most countries

// code -> { name, popular, countries: Map(countryId -> { id, name, iso, flag, ngn }) }. `missing`: countries that didn't
// answer last time (Gsubz busy); only those are asked again, every 10 minutes, up to FILL_TRIES times.
let index = { at: 0, apps: new Map(), missing: [], retryAt: 0, tries: 0 };
let building = null;
const FILL_EVERY = 10 * 60_000, FILL_TRIES = 6;
/** Asks Gsubz for the apps of these countries (a few at a time) and adds them to `apps`. Returns those that didn't answer. */
async function readCountries(countries, apps, { batch = 4, pause = 250 } = {}) {
  const missing = [];
  for (let i = 0; i < countries.length; i += batch) { // gently: Gsubz refuses callers that ask too fast
    if (i && !process.env.NODE_TEST_CONTEXT) await sleep(pause);
    await Promise.all(countries.slice(i, i + batch).map(async c => {
      let rows;
      try { rows = await gsCountryApps(c.id); } catch { missing.push(c); return; }
      for (const s of rows || []) {
        const a = apps.get(s.code) || { code: s.code, name: s.name, popular: false, countries: new Map() };
        a.popular ||= s.popular;
        a.countries.set(c.id, { id: c.id, name: c.name, iso: c.iso, flag: c.flag, ngn: s.ngn });
        apps.set(s.code, a);
      }
    }));
  }
  return missing;
}
async function build() {
  const countries = await gsCountries();
  const apps = new Map();
  const missing = await readCountries(countries, apps);
  if (missing.length === countries.length && countries.length) throw new ProviderError('Gsubz virtual numbers are not answering right now.', { definite: false });
  if (missing.length) console.warn(`[otp] gsubz index: ${missing.length} of ${countries.length} countries didn’t answer; asking just those again in 10 minutes`);
  index = { at: Date.now(), apps, missing, retryAt: Date.now() + FILL_EVERY, tries: 0 };
  return index;
}
/** Asks again only for the countries that didn't answer, slowly, and adds them to the index. */
async function fill() {
  const before = index.missing.length;
  const missing = await readCountries(index.missing, index.apps, { batch: 2, pause: 600 });
  const tries = index.tries + 1;
  index = { ...index, missing: tries >= FILL_TRIES ? [] : missing, retryAt: Date.now() + FILL_EVERY, tries };
  if (missing.length) console.warn(`[otp] gsubz index: ${before - missing.length} more countries added; ${missing.length} still not answering${tries >= FILL_TRIES ? ' (left until the next full refresh)' : ''}`);
  return index;
}
/** The index, rebuilt every 3 hours (one build at a time; an old index is used while a new one is built). */
export async function gsIndex() {
  const fresh = Date.now() - index.at < 3 * 3600_000;
  if (fresh && index.apps.size) {
    if (index.missing.length && Date.now() >= index.retryAt && !building) building = fill().catch(() => index).finally(() => { building = null; });
    return index;
  }
  if (!building) building = build().finally(() => { building = null; });
  if (index.apps.size) { building.catch(() => {}); return index; } // serve the old one meanwhile
  return building;
}
export const _resetGsIndex = () => { index = { at: 0, apps: new Map(), missing: [], retryAt: 0, tries: 0 }; building = null; }; // tests
export const _gsIndexState = () => ({ missing: index.missing.map(c => c.id), tries: index.tries, setRetryNow: () => { index.retryAt = 0; } }); // tests

/** Apps for the page: [{ id, name, icon, color, featured, fromNgn, minutes }]. */
export async function gsServices() {
  const { apps } = await gsIndex();
  const out = [...apps.values()].map(a => {
    const l = LOOK.get(keyOf(a.name));
    return { id: a.code, name: a.name, icon: l?.icon || 'fa-solid fa-comment-sms', color: l?.color || '#0EA5E9', featured: !!l?.featured, known: !!l, popular: a.popular,
      reach: a.countries.size, fromNgn: Math.min(...[...a.countries.values()].map(c => c.ngn)), minutes: GS_MINUTES };
  });
  out.sort((x, y) => y.featured - x.featured || y.known - x.known || y.popular - x.popular || y.reach - x.reach || x.name.localeCompare(y.name));
  return out.slice(0, MAX_APPS).map(({ known, popular, reach, ...s }) => s);
}
/** Countries for one app: [{ id, name, flag, iso, ngn }]. */
export async function gsCountriesFor(code) {
  const a = (await gsIndex()).apps.get(String(code));
  return a ? [...a.countries.values()] : [];
}
/** Today's price for one app in one country (asked fresh, so a price rise can't lose money). */
export async function gsPrice(code, countryID) {
  const a = (await gsIndex()).apps.get(String(code));
  const rows = await gsCountryApps(countryID, a?.name || '');
  const s = rows?.find(x => x.code === String(code)) || (await gsCountryApps(countryID))?.find(x => x.code === String(code));
  return s ? { ngn: s.ngn, minutes: GS_MINUTES } : { ngn: 0 };
}

/** Reads a Gsubz number order into the shape the app uses. */
export function gsReadOrder(o) {
  const msgs = Array.isArray(o?.messages) ? o.messages : [];
  const last = msgs.filter(m => m && (m.code || m.text)).pop() || null;
  const code = last?.code ? String(last.code) : (last?.text && /\b(\d{4,8})\b/.exec(last.text)?.[1]) || null;
  const st = String(o?.orderStatus || '').toLowerCase();
  return {
    ref: o?.requestID != null ? String(o.requestID) : null, number: o?.phone ? String(o.phone) : null, code,
    sms: last?.text ? String(last.text).slice(0, 300) : code ? `Your code is ${code}` : null,
    state: st === 'refunded' ? (/EXPIRED/i.test(o?.refundReason || '') ? 'expired' : /FAIL/i.test(o?.refundReason || '') ? 'failed' : 'cancelled') : st,
    expiresAt: o?.expiresAt || null, charged: Number(o?.amountPaid) > 0 ? Number(o.amountPaid) : null,
  };
}
async function lookup(ref) {
  const r = await req('POST', '/virtual-numbers/orders/', { requestID: ref }, { timeoutMs: 20_000 });
  if (r.http === 404 || /CONTENT_NOT_FOUND/.test(desc(r))) return null;
  const o = r.body?.orders?.[0];
  if (failed(r) || !o) throw new ProviderError(`Gsubz: ${why(r)}`, { definite: false });
  return { ...gsReadOrder(o), raw: o };
}

/** Buys a one-time number. `ref` is our order reference (Gsubz's requestID). */
export async function gsBuy(code, countryID, ref) {
  let r;
  try { r = await req('POST', '/virtual-numbers/buy/', { countryID: String(countryID), serviceCode: String(code), type: 'otp', requestID: ref }, { timeoutMs: 45_000 }); }
  catch (err) {
    if (err.definite) throw err;
    r = null; // no answer: look it up below
  }
  if (r?.body?.status === 'successful' && r.body.phone) return { ...gsReadOrder(r.body), raw: r.body };
  if (r && failed(r) && r.http < 500 && !/DUPLICATE/.test(desc(r))) {
    const d = desc(r);
    throw new ProviderError(/OUT_OF_STOCK/.test(d) ? 'No numbers left for this app in that country. Try another country.' : `Gsubz: ${why(r)}`, { definite: true, lowBalance: /INSUFFICIENT_BALANCE/.test(d) });
  }
  // Unclear (timeout, server error, or a repeat of our reference): ask Gsubz what happened to this reference.
  let o = null;
  try { o = await lookup(ref); } catch { /* still unknown */ }
  if (o?.number) return o;
  if (o === null && r && r.http < 500) throw new ProviderError('Gsubz didn’t sell a number.', { definite: true });
  throw new ProviderError('Gsubz didn’t confirm the number yet.', { definite: false });
}
/** One order by our reference; { missing: true } when Gsubz never sold it (e.g. it didn't answer while buying). */
export async function gsStatus(ref) {
  const o = await lookup(ref);
  return o || { missing: true, state: 'missing' };
}
export async function gsCancel(ref) {
  const r = await req('POST', '/virtual-numbers/manage/', { action: 'cancel', requestID: ref }, { timeoutMs: 20_000 });
  if (r.body?.status === 'successful') return { ...gsReadOrder(r.body.order || {}), raw: r.body };
  if (/NOT_CANCELLABLE/.test(desc(r))) { // the code has just come in: report it so the sale stands
    const o = await lookup(ref).catch(() => null);
    if (o?.code) return o;
  }
  throw new ProviderError(`Gsubz: ${why(r)}`, { definite: r.http < 500 });
}
/** Closes a number whose code arrived (tidy; it would close by itself). */
export async function gsFinish(ref) { try { await req('POST', '/virtual-numbers/manage/', { action: 'finish', requestID: ref }, { timeoutMs: 15_000 }); } catch { /* not important */ } }
