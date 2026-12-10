// Pairgate (pairgate.com) — a second, cheaper supplier for DATA only. Everything else stays on ClubKonnect.
// Docs: https://pairgate.com/developers  ·  Base: https://pairgate.com/api/v1  ·  Auth: "Authorization: Bearer <key>"
//
// How a data order goes:
//   POST /data/purchase { provider_id, plan_id, recipient, reference } → "processing" + Pairgate's reference_code
//   then GET /transaction/status?reference_code=… until "successful" or "failed" (failed = Pairgate refunds its wallet).
// Safety rules (same contract as the other providers, see template.js):
//   - Pairgate clearly refused (bad plan, low balance, rate limit, bad key, "failed") → ProviderError definite: true.
//     The router then tries ClubKonnect, so the customer still gets their data.
//   - Unknown outcome (timeout, network, 5xx, still "processing"/"pending") → definite: false. The order stays
//     pending and is NEVER sent to ClubKonnect as well (no double delivery); the background checker finishes it.
// Pairgate allows only a few requests per minute, so calls are spaced out and a 429 is waited out once.
import { ProviderError } from '../util.js';

const BASE = 'https://pairgate.com/api/v1';
export const PG_NETWORKS = { MTN: 'mtn', Glo: 'glo', Airtel: 'airtel', '9mobile': '9mobile' };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const key = () => process.env.PAIRGATE_API_KEY || '';
export const pairgateReady = () => !!key();

let lastCall = 0;
const MIN_GAP_MS = Number(process.env.PAIRGATE_MIN_GAP_MS ?? 1500);

/** One API call. Returns { http, body } (body is parsed JSON or null). Network problems throw (outcome unknown). */
async function call(method, path, body, { timeoutMs = 30_000, retry429 = true } = {}) {
  const k = key();
  if (!k) throw new ProviderError('Pairgate is not configured (PAIRGATE_API_KEY).', { definite: true });
  if (process.env.NODE_TEST_CONTEXT && !k.startsWith('PGTEST')) throw new ProviderError('Blocked: tests must never call the real Pairgate account.', { definite: true });
  // One request at a time, spaced out: several customers ordering at once must not trip Pairgate's rate limit.
  // Each caller reserves the next free slot before waiting, so simultaneous callers can't pick the same moment.
  const slot = Math.max(Date.now(), lastCall + MIN_GAP_MS);
  lastCall = slot;
  if (slot > Date.now()) await sleep(slot - Date.now());
  const res = await fetch(BASE + path, {
    method,
    headers: { Authorization: `Bearer ${k}`, Accept: 'application/json', 'Cache-Control': 'no-cache', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
  if (res.status === 429 && retry429) {
    // "Please wait N seconds before retrying." — a 429 means the request was NOT processed, so retrying is safe.
    const secs = Number(/wait\s+(\d+)/i.exec(json?.message || '')?.[1] ?? res.headers.get('retry-after') ?? 3);
    await sleep(Math.min(15, Math.max(1, secs + 1)) * 1000);
    return call(method, path, body, { timeoutMs, retry429: false });
  }
  return { http: res.status, body: json, text: text.slice(0, 200) };
}
const msgOf = r => String(r.body?.message || r.body?.data?.message || r.text || `HTTP ${r.http}`).slice(0, 200);

/** Plans for one network and plan type: [{ planId, name, price (₦), days }]. */
export async function listPlans(network, planType) {
  const r = await call('GET', `/data-plans?provider_id=${PG_NETWORKS[network]}&plan_type=${encodeURIComponent(planType)}`);
  if (r.http !== 200 || r.body?.status !== 'success') throw new Error(`Pairgate plans (${network} ${planType}): ${msgOf(r)}`);
  return Object.values(r.body.data || {}).flat().map(p => ({ planId: String(p.plan_id), name: String(p.name || ''), price: Number(p.price), days: Number(p.duration) || null }))
    .filter(p => p.planId && p.price > 0);
}

/** Status by Pairgate's reference_code: { state: 'done' | 'failed' | 'waiting' | 'notfound', ... }. */
async function status(referenceCode) {
  const r = await call('GET', `/transaction/status?reference_code=${encodeURIComponent(referenceCode)}`, null, { timeoutMs: 15_000 });
  if (r.http === 404) return { state: 'notfound', reason: msgOf(r) };
  if (r.http !== 200 || r.body?.status !== 'success') throw new Error(`Pairgate status: ${msgOf(r)}`);
  const d = r.body.data || {}, s = String(d.status || '').toLowerCase();
  const cost = Number(d.amount) > 0 ? Number(d.amount) : undefined;
  if (s === 'successful') return { state: 'done', providerRef: referenceCode, cost, remark: '' };
  if (s === 'failed') return { state: 'failed', reason: 'Pairgate: failed (refunded to the Pairgate wallet)' };
  return { state: 'waiting', reason: `Pairgate: ${s || 'unknown'}` };
}

/** Places an order, then asks its status a few times. Same safety rules as described at the top. */
async function placeAndWait(path, body) {
  let r;
  try {
    r = await call('POST', path, body, { timeoutMs: 45_000 });
  } catch (err) {
    if (err instanceof ProviderError) throw err;
    throw new ProviderError(`Pairgate didn’t answer (${err.message}).`, { definite: false }); // may have been placed
  }
  const d = r.body?.data;
  if (r.http === 200 && r.body?.status === 'success' && d && d.status !== false && d.reference_code) {
    const code = String(d.reference_code);
    for (const wait of (process.env.PAIRGATE_POLL_MS || '3000,4000,6000,10000').split(',').map(Number)) {
      await sleep(wait);
      let s; try { s = await status(code); } catch { continue; }
      if (s.state === 'done') return { providerRef: code, cost: s.cost ?? (Number(d.amount) || undefined) };
      if (s.state === 'failed') throw new ProviderError(s.reason, { definite: true });
    }
    const e = new ProviderError('Pairgate is still processing this order.', { definite: false });
    e.providerRef = code;
    throw e;
  }
  const m = msgOf(r);
  if (/duplicate/i.test(m)) throw new ProviderError(`Pairgate: ${m}`, { definite: false }); // may be this very order
  if (r.http >= 400 && r.http < 500) throw new ProviderError(`Pairgate: ${m}`, { definite: true });
  if (r.http === 200 && r.body?.status === 'error') throw new ProviderError(`Pairgate: ${m}`, { definite: true });
  throw new ProviderError(`Pairgate: unexpected reply (${m}).`, { definite: false });
}

export default {
  name: 'pairgate',

  // Pairgate's airtime discount for API users (pairgate.com/price/airtime-rechargecards, Dec 2026): used to record
  // what an airtime order really cost when Pairgate's reply doesn't say.
  airtimeCashback: { MTN: 0.02, Glo: 0.04, Airtel: 0.02, '9mobile': 0.04 },
  minAirtime: 50,

  /** Buys a data plan. plan.pgPlanId is Pairgate's plan_id (matched by syncPairgate). */
  async buyData({ network, phone, plan, ref }) {
    if (!plan.pgPlanId || !PG_NETWORKS[network]) throw new ProviderError(`No Pairgate plan for ${network} ${plan.size}.`, { definite: true });
    return placeAndWait('/data/purchase', { provider_id: PG_NETWORKS[network], plan_id: String(plan.pgPlanId), recipient: phone, reference: ref });
  },

  /** Airtime (from ₦50). */
  async buyAirtime({ network, phone, amount, ref }) {
    if (!PG_NETWORKS[network]) throw new ProviderError(`Pairgate doesn't sell ${network} airtime.`, { definite: true });
    const r = await placeAndWait('/airtime/purchase', { provider_id: PG_NETWORKS[network], amount: Number(amount), recipient: phone, reference: ref });
    // Pairgate may report the face value as "amount": record the discounted cost unless it reported less.
    const fair = Math.round(Number(amount) * (1 - (this.airtimeCashback[network] || 0)) * 100) / 100;
    return { providerRef: r.providerRef, cost: r.cost && r.cost < Number(amount) ? r.cost : fair };
  },

  /** Status of an order Pairgate handled, by Pairgate's reference_code. */
  checkOrder: status,

  /** Pairgate wallet balance (₦). */
  async balance() {
    const r = await call('GET', '/wallet/balance', null, { timeoutMs: 15_000 });
    const n = Number(r.body?.data?.balance);
    if (r.http !== 200 || !Number.isFinite(n)) throw new Error(`Pairgate balance: ${msgOf(r)}`);
    return n;
  },
};
