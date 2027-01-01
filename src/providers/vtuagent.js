// VTUAgent (https://docs.vtuagent.com): a data supplier. The key lives only in VTUAGENT_API_KEY; orders go there only
// when VTUAGENT_ENABLED=true (see config.vtuagent). Every purchase carries our own reference (request_ref), and any
// order can be looked up by it later, so a lost answer is never refunded blindly and never sent to a second supplier.
// Safety rules:
//   - VTUAgent clearly refused: HTTP 424 "failed" (its wallet refunded), or 400/401/403 (bad plan, low wallet, bad
//     key…) → ProviderError definite: true (refund / try a backup).
//   - A reused reference (400 "duplicate"), 202 "pending", a server error, no answer or an unclear reply →
//     definite: false: the order stays pending and is looked up by the reference we sent.
// Each attempt sends a fresh reference (our order ref + a short suffix, at most 50 characters): VTUAgent refuses a
// reference it has seen, and a stand-in plan for the same order would otherwise be refused as a duplicate.
import config from '../config.js';
import { ProviderError } from '../util.js';
import { get } from '../db.js';

const BASE = 'https://api.vtuagent.com/v1';
let fetchImpl = null;
/** Tests replace fetch so they never reach the real VTUAgent account. */
export const setVtuagentFetch = f => { fetchImpl = f; };

export const vtuagentReady = () => !!config.vtuagent.key;
/** Data orders may go to VTUAgent (switched on and has a key). */
export const vtuagentOn = () => !!config.vtuagent.enabled && vtuagentReady();

async function call(method, path, body = null, timeoutMs = 30_000) {
  if (!vtuagentReady()) throw new ProviderError('VTUAgent is not configured (VTUAGENT_API_KEY).', { definite: true });
  if (process.env.NODE_TEST_CONTEXT && !fetchImpl) throw new ProviderError('Blocked: tests must never call the real VTUAgent account.', { definite: true });
  const res = await (fetchImpl || fetch)(BASE + path, {
    method,
    headers: { Authorization: `Bearer ${config.vtuagent.key}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { http: res.status, body: json, text: text.slice(0, 200) };
}
const msgOf = r => String(r.body?.message || r.body?.error || r.text || `HTTP ${r.http}`).slice(0, 200);
const amountOf = r => { const n = Number(r.body?.data?.amount); return n > 0 ? n : undefined; };

/** Wallet balance in naira. */
export async function vtuagentBalance() {
  const r = await call('GET', '/balance', null, 15_000);
  const n = Number(r.body?.data?.balance);
  if (r.http !== 200 || !Number.isFinite(n)) throw new Error(`VTUAgent balance: ${msgOf(r)}`);
  return n;
}

/** Every data plan at our account's price: [{ plan_id, network, name, plan_name, price, is_active }]. */
export async function vtuagentPlans() {
  const r = await call('GET', '/data/plans', null, 60_000);
  if (r.http !== 200 || !Array.isArray(r.body?.data)) throw new Error(`VTUAgent plans: ${msgOf(r)}`);
  return r.body.data;
}

const newRequestRef = ref => `${String(ref).slice(0, 40)}-${Date.now().toString(36).slice(-6)}`;

/** Buys a data plan. plan.vaPlanId is VTUAgent's plan_id (set by the sync). providerRef = the reference we sent. */
export async function vtuagentBuyData({ phone, plan, ref }) {
  if (!plan.vaPlanId) throw new ProviderError(`No VTUAgent plan for ${plan.size}.`, { definite: true });
  const requestRef = newRequestRef(ref);
  let r;
  try {
    r = await call('POST', '/data/purchase', { plan_id: String(plan.vaPlanId), phone, request_ref: requestRef }, 45_000);
  } catch (err) {
    if (err instanceof ProviderError) throw err;
    const e = new ProviderError(`VTUAgent didn’t answer (${err.message}).`, { definite: false }); // may have been placed
    e.providerRef = requestRef;
    throw e;
  }
  const st = String(r.body?.status || '').toLowerCase();
  if (r.http === 200 && st === 'successful') return { providerRef: requestRef, cost: amountOf(r) };
  if (r.http === 424 || st === 'failed') throw new ProviderError(`VTUAgent: ${msgOf(r)}`, { definite: true }); // its wallet refunded
  const duplicate = /duplicate|already\s*(been\s*)?used|exists/i.test(msgOf(r));
  if ([400, 401, 403, 404, 422].includes(r.http) && !duplicate) throw new ProviderError(`VTUAgent: ${msgOf(r)}`, { definite: true });
  // 202 pending, a duplicate reference, 5xx or an odd reply: it may go through. Looked up later by our reference.
  const e = new ProviderError(r.http === 202 || st === 'pending' ? 'VTUAgent is still processing this order.' : `VTUAgent: unclear reply (${msgOf(r)}).`, { definite: false });
  e.providerRef = requestRef;
  throw e;
}

/**
 * Status by the reference we sent: { state: 'done' | 'failed' | 'waiting', ... }. Never found 30 minutes after the
 * order: VTUAgent never took it (the customer is refunded).
 */
export async function vtuagentStatus(requestRef, ref) {
  const r = await call('POST', '/transaction/status', { request_ref: requestRef }, 20_000);
  const st = String(r.body?.status || '').toLowerCase();
  if (r.http === 200 && st === 'successful') return { state: 'done', providerRef: requestRef, cost: amountOf(r), remark: '' };
  if (r.http === 424 || st === 'failed') return { state: 'failed', reason: 'VTUAgent: failed (refunded to the VTUAgent wallet)' };
  if (r.http === 404) {
    const at = get('SELECT created_at FROM transactions WHERE ref = ?', ref)?.created_at;
    return at && Date.now() - Date.parse(at) > 30 * 60_000
      ? { state: 'failed', reason: 'VTUAgent never received this order' }
      : { state: 'waiting', reason: 'VTUAgent: not found yet' };
  }
  if (r.http === 202 || st === 'pending') return { state: 'waiting', reason: 'VTUAgent: processing' };
  throw new Error(`VTUAgent status: ${msgOf(r)}`);
}

/* ---------------- Plans as offers (for linkSync.js) ---------------- */
const NETS = { mtn: 'MTN', glo: 'Glo', airtel: 'Airtel', '9mobile': '9mobile', etisalat: '9mobile' };
// VTUAgent's plan groups and the plan types they stand for. Router, broadband, social, talk-more and weekend groups are
// never used. Airtel and MTN "Gifting" and "Awoof" are the same network bundles under two names.
const GROUPS = { GIFTING: ['Gifting', 'Awoof'], AWOOF: ['Awoof', 'Gifting'], CORPORATE: ['CG'], DATASHARE: ['SME'], SME: ['SME'] };
/** "Weekly Plan 3000 - Data - 10.0 GB (7.0 Days)", "8GB 2-Day Plan", "GET 1GB for 30 Days", "11GB Weekly" → days. */
export function vaDays(name) {
  const s = String(name || '');
  const d = /(\d+(?:\.\d+)?)\s*-?\s*days?\b/i.exec(s);
  if (d) return Math.round(Number(d[1])) || null;
  const m = /(\d+)\s*-?\s*months?\b/i.exec(s);
  if (m) return Number(m[1]) * 30;
  if (/\bdaily\b/i.test(s)) return 1;
  if (/\bweekly\b/i.test(s)) return 7;
  if (/\bmonthly\b/i.test(s)) return 30;
  return null;
}
/** The data size: "Data - 10.0 GB" when shown, else the first size in the name ("5.000 GB" → "5GB"). */
export function vaSize(name) {
  const s = String(name || '');
  const m = /data\s*-\s*([\d.]+)\s*(MB|GB|TB)\b/i.exec(s) || /([\d.]+)\s*(MB|GB|TB)\b/i.exec(s);
  return m ? `${+m[1]}${m[2].toUpperCase()}` : null;
}
/** VTUAgent plans as offers: { network, types, key, planId, size, days, costKobo, name } (normal plans only). */
export function vaOffersFrom(list, { special, sensibleSize }) {
  const out = [];
  for (const p of list || []) {
    const network = NETS[String(p.network || '').toLowerCase()];
    const group = String(p.name || '').trim().toUpperCase().split(/\s+/).slice(1).join(' ');
    const name = String(p.plan_name || '').replace(/\s+/g, ' ').trim();
    const costKobo = Math.round(Number(p.price) * 100);
    if (!network || p.is_active === false || !p.plan_id || !(costKobo > 0) || special.test(name)) continue;
    let types = GROUPS[group];
    if (!types) continue;
    if (/awoof/i.test(`${p.plan_id} ${name}`)) types = ['Awoof', 'Gifting']; // Glo's awoof plans sit in its "Corporate" group
    const days = vaDays(name) ?? vaDays(p.validity);
    const size = sensibleSize(vaSize(name), costKobo);
    if (!size || !days) continue;
    out.push({ network, types, key: String(p.plan_id), planId: String(p.plan_id), size, days, costKobo, name: name.slice(0, 60) });
  }
  return out;
}
