// Gsubz (https://gsubz.com/api_doc/): a data supplier. The key lives only in GSUBZ_API_KEY; orders go there only when
// GSUBZ_ENABLED=true (see config.gsubz). Unlike Husmodata, every purchase carries our own order reference (requestID):
// Gsubz refuses the same reference twice (nothing is charged again) and we can look any order up by it later.
// Safety rules:
//   - Gsubz clearly refused (status "failed": low wallet, bad plan, bad key, service off, not delivered) →
//     ProviderError definite: true (refund / try a backup).
//   - No answer, a server or gateway error, or an unclear reply → definite: false: the order stays pending and is looked
//     up by our reference (never sent to a second supplier, never refunded blindly).
import config from '../config.js';
import { ProviderError } from '../util.js';

const BASE = 'https://api.gsubz.com/api';
let fetchImpl = null;
/** Tests replace fetch so they never reach the real Gsubz account. */
export const setGsubzFetch = f => { fetchImpl = f; };

export const gsubzReady = () => !!config.gsubz.key;
/** Data orders may go to Gsubz (switched on and has a key). */
export const gsubzOn = () => !!config.gsubz.enabled && gsubzReady();

/** One call. POSTs are form fields with the key both in the header and as "api", as Gsubz's examples show. */
export async function gsubzCall(method, path, fields = null, { timeoutMs = 30_000, auth = true } = {}) {
  if (auth && !gsubzReady()) throw new ProviderError('Gsubz is not configured (GSUBZ_API_KEY).', { definite: true });
  if (process.env.NODE_TEST_CONTEXT && !fetchImpl) throw new ProviderError('Blocked: tests must never call the real Gsubz account.', { definite: true });
  const body = fields ? new URLSearchParams({ ...(auth ? { api: config.gsubz.key } : {}), ...fields }) : undefined;
  const res = await (fetchImpl || fetch)(BASE + path, {
    method,
    headers: { Accept: 'application/json', ...(auth ? { Authorization: `Bearer ${config.gsubz.key}` } : {}), ...(body ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) },
    body,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { http: res.status, body: json, text: text.slice(0, 200) };
}
const msgOf = r => {
  const b = r.body || {};
  const e = b.api_response || b.description || b.error || b.message || r.text || `HTTP ${r.http}`;
  return String(typeof e === 'string' ? e : JSON.stringify(e)).slice(0, 200);
};
const word = r => `${r.body?.status ?? ''} ${r.body?.description ?? ''}`.toUpperCase();
// Refusals where nothing was bought: safe to refund or to try another supplier.
const REFUSED = /INSUFFICIENT_BALANCE|INVALID_PLAN|INVALID_API|INVALID_CONTENT|REQUIRED_CONTENT|SERVICE_DISABLED|ACCOUNT_BLOCKED|TOO_MANY_REQUESTS|REQUEST_METHOD/;
const costOf = b => (Number(b?.amountPaid) > 0 ? Number(b.amountPaid) : undefined);
const idOf = b => (b?.transactionID ?? b?.transaction_id ?? b?.transactionId) != null ? String(b.transactionID ?? b.transaction_id ?? b.transactionId) : undefined;

export async function gsubzBalance() {
  const r = await gsubzCall('POST', '/balance/', {}, { timeoutMs: 15_000 });
  const v = Number(r.body?.balance);
  if (r.http !== 200 || !Number.isFinite(v)) throw new Error(`Gsubz balance: ${msgOf(r)}`);
  return v;
}

/** One service's plans (public, no key): [{ displayName, value, price, api_price }]. */
export async function gsubzPlans(service) {
  const r = await gsubzCall('GET', `/plans/?service=${encodeURIComponent(service)}`, null, { auth: false, timeoutMs: 20_000 });
  if (r.http !== 200 || !Array.isArray(r.body?.plans)) throw new Error(`Gsubz plans (${service}): ${msgOf(r)}`);
  return r.body.plans;
}

/** An order by our own reference: { state: 'done' | 'failed' | 'notfound' | 'waiting', ... }. */
export async function gsubzStatus(ref, { raw = false } = {}) {
  const r = await gsubzCall('POST', '/verify/', { requestID: ref }, { timeoutMs: 15_000 });
  const w = word(r), code = Number(r.body?.code);
  if (/NOT_FOUND/.test(w) || code === 404) return { state: 'notfound', reason: 'Gsubz has no order with this reference' };
  if (!r.body) throw new Error(`Gsubz status: ${msgOf(r)}`);
  const st = String(r.body.status || '').toUpperCase();
  if (/FAIL|REFUND|REVERS|CANCEL/.test(st)) return { state: 'failed', reason: `Gsubz: ${msgOf(r)}` };
  if (/SUCCESS/.test(st) || /TRANSACTION_SUCCESSFUL/.test(w)) return { state: 'done', providerRef: idOf(r.body), cost: costOf(r.body), remark: '', ...(raw ? { raw: r.body } : {}) };
  return { state: 'waiting', reason: `Gsubz: ${r.body.status || 'processing'}` };
}

/** Buys a data plan. plan.gsService is Gsubz's serviceID and plan.gsPlan its plan value (both set by the sync). */
export async function gsubzBuyData({ phone, plan, ref }) {
  if (!plan.gsService || !plan.gsPlan) throw new ProviderError(`No Gsubz plan for ${plan.size}.`, { definite: true });
  let b;
  try {
    b = await gsubzPay({ serviceID: plan.gsService, plan: plan.gsPlan, amount: '', phone, requestID: ref });
  } catch (err) {
    if (err instanceof ProviderError) throw err;
    throw new ProviderError(`Gsubz didn’t answer (${err.message}).`, { definite: false }); // may have been placed
  }
  return { providerRef: idOf(b), cost: costOf(b) };
}

/**
 * One purchase on POST /pay/ (data, electricity, cable, exam PINs). Returns Gsubz's reply when it says "successful";
 * throws definite on a clear refusal (nothing bought), otherwise not definite (look it up by our reference later).
 * A network failure is thrown as is (the caller treats it as not definite).
 */
export async function gsubzPay(fields) {
  const r = await gsubzCall('POST', '/pay/', fields, { timeoutMs: 90_000 });
  const b = r.body, w = word(r), st = String(b?.status || '').toLowerCase();
  if (b && st === 'successful') return b;
  if (b && st === 'failed' && !/DUPLICATE|SERVER_ERROR|GATEWAY/.test(w) && (REFUSED.test(w) || Number(b.code) === 407 || r.http < 500)) {
    throw new ProviderError(`Gsubz: ${msgOf(r)}`, { definite: true, lowBalance: /INSUFFICIENT_BALANCE/.test(w) });
  }
  // Anything else (server/gateway error, a repeat of an earlier reference, an unclear reply): look it up later.
  const e = new ProviderError(`Gsubz: no clear answer yet (${msgOf(r)}).`, { definite: false });
  e.providerRef = idOf(b);
  throw e;
}
