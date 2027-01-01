// Husmodata (https://husmodata.com/api): a third data supplier (cheap 9mobile/Glo/Airtel plans) and its wallet balance.
// The key lives only in HUSMODATA_API_KEY. Orders go there only when HUSMODATA_ENABLED=true (see config.husmodata).
// Safety rules, the same as Pairgate's:
//   - Husmodata clearly refused (HTTP 400/401/403, Status "failed") → ProviderError definite: true (refund / try a backup).
//   - No answer, a server error or "processing" → definite: false: it may still deliver, so the order stays pending and
//     is checked later (never sent to a second supplier, never refunded blindly).
import config from '../config.js';
import { ProviderError, sleep } from '../util.js';

const BASE = 'https://husmodata.com/api';
let fetchImpl = null;
/** Tests replace fetch so they never reach the real Husmodata account. */
export const setHusmodataFetch = f => { fetchImpl = f; };

export const husmodataReady = () => !!config.husmodata.key;
/** Data orders may go to Husmodata (switched on and has a key). */
export const husmodataOn = () => !!config.husmodata.enabled && husmodataReady();

async function call(method, path, body, timeoutMs = 30_000) {
  if (!husmodataReady()) throw new ProviderError('Husmodata is not configured (HUSMODATA_API_KEY).', { definite: true });
  if (process.env.NODE_TEST_CONTEXT && !fetchImpl) throw new ProviderError('Blocked: tests must never call the real Husmodata account.', { definite: true });
  const res = await (fetchImpl || fetch)(BASE + path, {
    method,
    headers: { Authorization: `Token ${config.husmodata.key}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { http: res.status, body: json, text: text.slice(0, 200) };
}
const msgOf = r => {
  const b = r.body || {};
  const e = Array.isArray(b.error) ? b.error.join(' ') : b.error || b.detail || b.message || b.api_response || r.text || `HTTP ${r.http}`;
  return String(typeof e === 'string' ? e : JSON.stringify(e)).slice(0, 200);
};
const stateOf = d => {
  const s = String(d?.Status ?? d?.status ?? '').toLowerCase();
  if (/success|completed|delivered/.test(s)) return 'done';
  if (/fail|cancel|reversed|refund/.test(s)) return 'failed';
  return 'waiting';
};
const costOf = d => (Number(d?.plan_amount) > 0 ? Number(d.plan_amount) : undefined);

export async function husmodataBalance() {
  const r = await call('GET', '/user/', null, 15_000);
  if (r.http !== 200) throw new Error(`Husmodata ${r.http}`);
  const u = r.body?.user || {};
  const v = Number(u.wallet_balance ?? u.Account_Balance);
  return Number.isFinite(v) ? v : null;
}

/** All data plans: { MTN_PLAN: [...], GLO_PLAN: [...], AIRTEL_PLAN: [...], '9MOBILE_PLAN': [...] }. */
export async function husmodataPlans() {
  const r = await call('GET', '/user/', null, 20_000);
  if (r.http !== 200 || !r.body?.Dataplans) throw new Error(`Husmodata plans: ${msgOf(r)}`);
  return r.body.Dataplans;
}

/** Status of an order by Husmodata's id: { state: 'done' | 'failed' | 'waiting', ... }. */
export async function husmodataStatus(id) {
  const r = await call('GET', `/data/${encodeURIComponent(id)}`, null, 15_000);
  if (r.http === 404) return { state: 'waiting', reason: 'Husmodata: order not found yet — check it on Husmodata' };
  if (r.http !== 200) throw new Error(`Husmodata status: ${msgOf(r)}`);
  const st = stateOf(r.body);
  if (st === 'done') return { state: 'done', providerRef: String(id), cost: costOf(r.body), remark: '' };
  if (st === 'failed') return { state: 'failed', reason: `Husmodata: ${msgOf(r)}` };
  return { state: 'waiting', reason: `Husmodata: ${r.body?.Status || 'processing'}` };
}

/**
 * Finds an order Husmodata never gave us a reference for (no answer, server error) in its order history: the newest
 * order to this phone number placed from 2 minutes before `since`, skipping orders already matched to another purchase
 * (`taken`), the closest in time winning. Reads up to 5 pages, newest first.
 * Returns { state, providerRef? } — 'missing' only when the history reaches back past that time without it.
 */
export async function husmodataFind(phone, since, taken = new Set(), rivals = []) {
  const sinceMs = Date.parse(since), from = sinceMs - 120_000;
  let best = null;
  const digits = p => String(p || '').replace(/\D/g, '').slice(-10);
  for (let page = 1; page <= 5; page++) {
    const r = await call('GET', `/data/?page=${page}`, null, 15_000);
    if (r.http !== 200 || !Array.isArray(r.body?.results)) throw new Error(`Husmodata history: ${msgOf(r)}`);
    let older = false;
    for (const d of r.body.results) {
      const at = Date.parse(d.create_date || d.created_at || '');
      if (Number.isFinite(at) && at < from) { older = true; continue; }
      const id = d.id ?? d.ident;
      if (id == null || taken.has(String(id)) || digits(d.mobile_number) !== digits(phone)) continue;
      const gap = Math.abs((Number.isFinite(at) ? at : sinceMs) - sinceMs);
      if (!best || gap < best.gap) best = { d, id: String(id), gap, at: Number.isFinite(at) ? at : sinceMs };
    }
    if (older || !r.body.next) break;
    if (page === 5 && !best) return { state: 'waiting', reason: 'Husmodata: too many recent orders to check; check it on Husmodata' };
  }
  if (!best) return { state: 'missing' };
  // Another unanswered order to the same number was placed closer to this one: it's that order's (it claims it next).
  if (rivals.some(t => Math.abs(t - best.at) < best.gap)) return { state: 'waiting', reason: 'Husmodata: another order to this number matches better' };
  const st = stateOf(best.d);
  if (st === 'done') return { state: 'done', providerRef: best.id, cost: costOf(best.d), remark: '' };
  if (st === 'failed') return { state: 'failed', providerRef: best.id, reason: `Husmodata: ${best.d.Status || 'failed'}` };
  return { state: 'waiting', providerRef: best.id, reason: `Husmodata: ${best.d.Status || 'processing'}` };
}

/** Buys a data plan. plan.hmPlanId is Husmodata's dataplan_id and plan.hmNetwork its network id (set by the sync). */
export async function husmodataBuyData({ phone, plan }) {
  if (!plan.hmPlanId || !plan.hmNetwork) throw new ProviderError(`No Husmodata plan for ${plan.size}.`, { definite: true });
  let r;
  try {
    r = await call('POST', '/data/', { network: Number(plan.hmNetwork), mobile_number: phone, plan: Number(plan.hmPlanId) || plan.hmPlanId, Ported_number: true }, 60_000);
  } catch (err) {
    if (err instanceof ProviderError) throw err;
    throw new ProviderError(`Husmodata didn’t answer (${err.message}).`, { definite: false }); // may have been placed
  }
  const d = r.body || {}, id = d.id ?? d.ident;
  if (r.http >= 200 && r.http < 300 && id != null) {
    let st = stateOf(d);
    if (st === 'done') return { providerRef: String(id), cost: costOf(d) };
    if (st === 'failed') throw new ProviderError(`Husmodata: ${msgOf(r)}`, { definite: true });
    for (const wait of (process.env.HUSMODATA_POLL_MS || '4000,6000,10000').split(',').map(Number)) {
      await sleep(wait);
      let s; try { s = await husmodataStatus(id); } catch { continue; }
      if (s.state === 'done') return { providerRef: String(id), cost: s.cost ?? costOf(d) };
      if (s.state === 'failed') throw new ProviderError(s.reason, { definite: true });
    }
    const e = new ProviderError('Husmodata is still processing this order.', { definite: false });
    e.providerRef = String(id);
    throw e;
  }
  // 400 (bad plan, low wallet…), 401/403 (bad key): nothing was bought. 5xx or an odd reply: it may have gone through.
  if (r.http >= 400 && r.http < 500 && r.http !== 408 && r.http !== 409) throw new ProviderError(`Husmodata: ${msgOf(r)}`, { definite: true });
  throw new ProviderError(`Husmodata: unexpected reply (${msgOf(r)}).`, { definite: false });
}

// For the bills backup (husmodataBills.js): the same call, reply reading and state rules as data orders.
export { call as husmodataCall, msgOf as husmodataMsg, stateOf as husmodataState };
