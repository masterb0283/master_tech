// AirtimeNigeria (https://www.airtimenigeria.com, API docs: /docs): a fourth data supplier. The key lives only in
// AIRTIMENIGERIA_API_KEY (AIRTIMENIGERIA_ENABLED=false switches it off). Every call is live: there is no sandbox.
//   - It is linked to the same plans Pairgate/Husmodata sell (see airtimenigeriaSync.js) and used when it's the cheapest.
//   - max_amount = what the customer paid plus the small loss the owner allows (Admin › Store switches, backupMaxLoss),
//     so AirtimeNigeria drops an order rather than charge more than that.
//   - There is no order-status endpoint: results come to our callback URL (secret path derived from the key).
//     An order it accepted but hasn't delivered yet stays pending until that report says delivered (→ successful) or
//     failed (→ refunded): it is never shown as successful before AirtimeNigeria confirms delivery.
//     A late failure of an order already shown as successful is sent to the owner on Telegram, to refund by hand.
import crypto from 'node:crypto';
import config from '../config.js';
import { get, run } from '../db.js';
import { ProviderError, now } from '../util.js';

const BASE = 'https://www.airtimenigeria.com/api/v1';
let fetchImpl = null; // replaceable in tests
export const setAirtimeNigeriaFetch = f => { fetchImpl = f; };
export const anReady = () => !!config.airtimenigeria.key;
export const anOn = () => anReady() && config.airtimenigeria.enabled !== false;
export const NET = { mtn: 'MTN', airtel: 'Airtel', glo: 'Glo', '9mobile': '9mobile' };

async function call(method, path, body, timeoutMs = 30_000) {
  if (!anReady()) throw new ProviderError('AirtimeNigeria is not set up (AIRTIMENIGERIA_API_KEY).', { definite: true });
  if (process.env.NODE_TEST_CONTEXT && !fetchImpl) throw new ProviderError('Blocked: tests must never call the real AirtimeNigeria account.', { definite: true });
  const res = await (fetchImpl || fetch)(BASE + path, {
    method, signal: AbortSignal.timeout(timeoutMs),
    headers: { Authorization: `Bearer ${config.airtimenigeria.key}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { http: res.status, body: json, text: text.slice(0, 200) };
}
const msgOf = r => String(r.body?.message || r.body?.error || r.text || `HTTP ${r.http}`).slice(0, 200);

/** Your AirtimeNigeria wallet in ₦. */
export async function anBalance() {
  const r = await call('GET', '/balance', null, 15_000);
  if (r.http !== 200) throw new Error(`AirtimeNigeria ${r.http}: ${msgOf(r)}`);
  const v = Number(r.body?.universal_wallet?.balance);
  return Number.isFinite(v) ? v : null;
}

/** All data plans: [{ network_operator, plan_summary, package_code, validity, regular_price, ... }]. */
export async function anPlans() {
  const r = await call('GET', '/data/plans', null, 30_000);
  if (r.http !== 200 || !Array.isArray(r.body?.data)) throw new Error(`AirtimeNigeria plans: ${msgOf(r)}`);
  return r.body.data;
}

/* ---------- Delivery reports (callback) ---------- */
/** The secret part of our callback address: only AirtimeNigeria (which holds the key) and we can work it out. */
export const anCallbackToken = () => crypto.createHmac('sha256', String(config.airtimenigeria.key || '')).update('mastervtu-airtimenigeria-callback').digest('hex').slice(0, 32);
export const anCallbackUrl = () => `${config.publicUrl}/api/webhooks/airtimenigeria/${anCallbackToken()}`;
const stateWord = s => { const v = String(s || '').toLowerCase(); return /success|deliver|complete/.test(v) ? 'done' : /fail|reject|cancel|reverse|refund/.test(v) ? 'failed' : 'waiting'; };

/** Saves a delivery report. Returns { ref, state } (ref = our order reference). */
export function recordAnReport(body) {
  const b = body || {}, d = b.data && typeof b.data === 'object' ? b.data : {};
  const ref = String(b.customer_reference || '').slice(0, 80);
  if (!ref) return { ref: null, state: null };
  const state = stateWord(b.delivery_status || d.delivery_status || d.status || b.status);
  const message = String(b.gateway_response || d.gateway_response || '').slice(0, 300);
  run(`INSERT INTO an_reports (ref, state, message, an_ref, created_at) VALUES (?,?,?,?,?)
       ON CONFLICT(ref) DO UPDATE SET state = excluded.state, message = excluded.message, an_ref = COALESCE(excluded.an_ref, an_reports.an_ref), created_at = excluded.created_at`,
  ref, state, message, b.reference ? String(b.reference).slice(0, 80) : null, now());
  return { ref, state };
}

/** What we know about an order whose outcome was unknown: from its delivery report, if one came. */
export function anStatus(ref, placedAt) {
  const r = get('SELECT * FROM an_reports WHERE ref = ?', ref);
  if (r?.state === 'done') return { state: 'done', providerRef: r.an_ref || undefined, remark: '' };
  if (r?.state === 'failed') return { state: 'failed', reason: `AirtimeNigeria: ${r.message || 'failed'}` };
  const old = placedAt && Date.now() - Date.parse(placedAt) > 6 * 3600_000;
  return { state: 'waiting', reason: old ? 'AirtimeNigeria sent no delivery report: check it on AirtimeNigeria' : 'AirtimeNigeria: waiting for the delivery report' };
}

/** Buys a data plan. plan.anCode is AirtimeNigeria's package_code (set by the sync). */
export async function anBuyData({ phone, plan, ref, roomKobo }) {
  if (!plan.anCode) throw new ProviderError(`No AirtimeNigeria plan for ${plan.size}.`, { definite: true });
  const room = roomKobo ?? Math.round((config.backupMaxLoss || 0) * 100);
  const max = plan.paidKobo != null ? Math.floor((plan.paidKobo + room) / 100) : plan.anCostKobo != null ? Math.ceil(plan.anCostKobo / 100) : undefined;
  let r;
  try {
    r = await call('POST', '/data', {
      phone, package_code: plan.anCode, process_type: 'instant', customer_reference: ref, callback_url: anCallbackUrl(),
      ...(max != null ? { max_amount: String(max) } : {}),
    }, 90_000);
  } catch (err) {
    if (err instanceof ProviderError) throw err;
    throw new ProviderError(`AirtimeNigeria didn’t answer (${err.message}).`, { definite: false }); // may have been placed
  }
  const b = r.body || {}, d = b.details || {};
  if (r.http >= 200 && r.http < 300 && b.success === true) {
    // The delivery report can arrive before this answer: it wins (it is the later news).
    const report = get('SELECT state FROM an_reports WHERE ref = ?', ref)?.state;
    const st = report === 'done' || report === 'failed' ? report : stateWord(d.delivery_status || d.order_status);
    if (st === 'failed') throw new ProviderError(`AirtimeNigeria: ${d.gateway_response || b.message || 'failed'}`, { definite: true });
    const cost = Number(d.total_cost) > 0 && String(d.currency || 'NGN').toUpperCase() === 'NGN' ? Number(d.total_cost) : undefined;
    if (st !== 'done') {
      // Accepted, not delivered yet: pending until the delivery report (never "successful" on trust).
      const e = new ProviderError('AirtimeNigeria is still delivering this order.', { definite: false });
      e.providerRef = d.reference ? String(d.reference) : undefined;
      e.cost = cost; // what it charged: kept on the order so the profit is known once it's delivered
      throw e;
    }
    return { providerRef: d.reference ? String(d.reference) : undefined, cost };
  }
  // A clear refusal (bad plan, price above max_amount, low wallet, bad key): nothing was bought.
  if ((r.http >= 200 && r.http < 300 && b.success === false) || (r.http >= 400 && r.http < 500 && ![408, 409, 429].includes(r.http))) {
    throw new ProviderError(`AirtimeNigeria: ${msgOf(r)}`, { definite: true, lowBalance: /insufficient|balance/i.test(msgOf(r)) });
  }
  throw new ProviderError(`AirtimeNigeria: unexpected reply (${msgOf(r)}).`, { definite: false });
}
