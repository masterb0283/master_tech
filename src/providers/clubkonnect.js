// ClubKonnect / Nellobyte Systems VTU provider. Docs: https://www.clubkonnect.com/APIDocs
// Set in .env:  VTU_PROVIDER=clubkonnect, CLUBKONNECT_USER_ID=CK..., CLUBKONNECT_API_KEY=...
//
// Every request is a GET to https://www.nellobytesystems.com/<Endpoint>.asp with UserID + APIKey.
// Orders are usually accepted first (ORDER_RECEIVED, statuscode 100) and completed a few seconds later, so after
// placing an order we ask for its status (APIQueryV1.asp by RequestID) for a short while:
//   ORDER_COMPLETED              → delivered
//   ORDER_ERROR / CANCELLED / REFUNDED (and validation errors) → definitely failed, so the customer is refunded
//   still RECEIVED / PROCESSING / ONHOLD after the wait → result unknown: the order stays "pending" and the
//     background checker (checkPendingOrders) finishes it when ClubKonnect does.
import config from '../config.js';
import { HttpError, ProviderError, sleep } from '../util.js';

const BASE = 'https://www.nellobytesystems.com/';
const USER_ID = () => process.env.CLUBKONNECT_USER_ID || '';
const API_KEY = () => process.env.CLUBKONNECT_API_KEY || '';

export const NETWORK_CODES = { MTN: '01', Glo: '02', '9mobile': '03', Airtel: '04' };
export const DISCO_CODES = { ekedc: '01', ikedc: '02', aedc: '03', kedco: '04', phed: '05', jed: '06', ibedc: '07', kaedco: '08', eedc: '09', bedc: '10' };
export const CABLE_CODES = { DStv: 'dstv', GOtv: 'gotv', StarTimes: 'startimes' };
// Exam PINs ClubKonnect sells: endpoint + ExamType. NECO and NABTEB are not offered by ClubKonnect.
const EXAMS = { waec: { endpoint: 'APIWAECV1.asp', type: 'waecdirect' }, jamb: { endpoint: 'APIJAMBV1.asp', type: 'utme-no-mock' }, jambmock: { endpoint: 'APIJAMBV1.asp', type: 'utme-mock' } };

const DONE = 'ORDER_COMPLETED';
const WAITING = new Set(['ORDER_RECEIVED', 'ORDER_PROCESSING', 'ORDER_ONHOLD']);
const FAILED = new Set(['ORDER_ERROR', 'ORDER_CANCELLED', 'ORDER_REFUNDED']);
// Error codes ClubKonnect itself retries (money held, may still go through): treat as "unknown", not failed.
const RETRIED = new Set(['INSUFFICIENT_APIAMOUNT']);

/** ClubKonnect writes money with thousands commas ("4,869.36"); Number() alone would give NaN. */
export const ckNumber = v => { const n = Number(String(v ?? '').replace(/[,\s₦]/g, '')); return String(v ?? '').trim() !== '' && Number.isFinite(n) ? n : NaN; };
/** What ClubKonnect charged for an order (₦), when its reply says. */
const chargedOf = d => { const n = ckNumber(d.amountcharged); return Number.isFinite(n) && n > 0 ? n : undefined; };
const lower = o => Object.fromEntries(Object.entries(o || {}).map(([k, v]) => [k.toLowerCase(), v]));

/** One API call. Network problems and 5xx are "unknown"; anything else returns the parsed JSON (keys lower-cased). */
export async function ckCall(endpoint, params, { timeoutMs = 30_000 } = {}) {
  if (!USER_ID() || !API_KEY()) throw new ProviderError('ClubKonnect is not configured (CLUBKONNECT_USER_ID / CLUBKONNECT_API_KEY).', { definite: true });
  // Safety lock: automated tests (node --test) may only use fake test accounts, never a real ClubKonnect account.
  if (process.env.NODE_TEST_CONTEXT && !USER_ID().startsWith('CKTEST')) {
    throw new ProviderError('Blocked: tests must never call the real ClubKonnect account.', { definite: true });
  }
  const url = new URL(endpoint, BASE);
  for (const [k, v] of Object.entries({ UserID: USER_ID(), APIKey: API_KEY(), ...params })) if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
  let res, text;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { Accept: 'application/json' } });
    text = await res.text();
  } catch (err) {
    throw new ProviderError(`ClubKonnect unreachable: ${err.message}`, { definite: false });
  }
  if (res.status >= 500) throw new ProviderError(`ClubKonnect error ${res.status}`, { definite: false });
  let data;
  try { data = lower(JSON.parse(text)); } catch { throw new ProviderError(`ClubKonnect sent an unreadable reply (${res.status}).`, { definite: res.status >= 400 && res.status < 500 }); }
  return data;
}

/** Turns a ClubKonnect order reply into done / failed (throws definite) / waiting. */
function classify(d) {
  const status = String(d.status || d.orderstatus || '').toUpperCase();
  const remark = d.remark || d.orderremark || '';
  if (status === DONE) return 'done';
  if (WAITING.has(status) || RETRIED.has(status)) return 'waiting';
  if (FAILED.has(status)) throw new ProviderError(`ClubKonnect: ${status}${remark ? ` (${remark})` : ''}`, { definite: true });
  // Validation / account errors come back as the status itself, e.g. INVALID_RECIPIENT, INSUFFICIENT_BALANCE.
  if (status) throw new ProviderError(`ClubKonnect: ${status}`, { definite: true });
  throw new ProviderError('ClubKonnect sent a reply without a status.', { definite: false });
}

/**
 * For a status CHECK of an order ClubKonnect already accepted: only an explicit cancelled/error/refunded order counts
 * as failed. Anything else we don't recognise (e.g. "not found yet") means "keep waiting": refunding on an unclear
 * answer could pay the customer back for data that is then delivered.
 */
function classifyQuery(d) {
  const status = String(d.status || d.orderstatus || '').toUpperCase();
  if (status === DONE) return 'done';
  if (FAILED.has(status)) throw new ProviderError(`ClubKonnect: ${status}${d.remark ? ` (${d.remark})` : ''}`, { definite: true });
  return 'waiting';
}

/** Status of an order by our reference (RequestID). */
export const queryOrder = ref => ckCall('APIQueryV1.asp', { RequestID: ref }, { timeoutMs: 15_000 });

/** Places an order and waits up to ~20s for it to complete. Returns the final ClubKonnect data. */
async function placeAndWait(endpoint, params, ref) {
  // ClubKonnect can take 20–30s to answer a new order, so give it a full minute before treating it as unknown.
  const first = await ckCall(endpoint, { ...params, RequestID: ref }, { timeoutMs: 60_000 });
  if (classify(first) === 'done') return first;
  for (const wait of (process.env.CLUBKONNECT_POLL_MS || '2000,3000,5000,10000').split(',').map(Number)) {
    await sleep(wait);
    let q;
    try { q = await queryOrder(ref); } catch { continue; } // couldn't check this time: try again
    if (classifyQuery(q) === 'done') return { ...first, ...q };
  }
  // Still not finished: keep the order pending; the background checker will complete or refund it.
  const err = new ProviderError('ClubKonnect is still processing this order.', { definite: false });
  err.providerRef = first.orderid;
  throw err;
}

/** "Serial No:WRN200343867, pin: 572871474684" (one or more, separated by new lines or ";") → [{serial, pin}] */
export function parseCards(text) {
  return String(text || '').split(/[\n;|]+/).map(s => {
    const serial = /serial\s*(?:no)?\s*[:=]\s*([A-Z0-9-]+)/i.exec(s)?.[1] || '';
    const pin = /pin\s*[:=]\s*([0-9A-Z-]+)/i.exec(s)?.[1] || '';
    return pin ? { pin, serial } : null;
  }).filter(Boolean);
}

/**
 * A several-PIN exam order: done only when every part is delivered with its PIN; refunded only when no part was
 * delivered. Some delivered and the rest failed: left pending for the owner (refunding all of it would give away
 * the PINs already bought; the stuck-order alert says so).
 */
export async function checkParts(ck, ref, parts) {
  const res = [];
  for (let i = 1; i <= parts; i++) res.push(await ck.checkOrder(`${ref}-${i}`));
  const done = res.filter(r => r.state === 'done');
  const pins = done.flatMap(r => r.pins || []);
  if (done.length === parts) {
    if (pins.length < parts) return { state: 'waiting', reason: `ClubKonnect finished the order but sent only ${pins.length} of ${parts} PINs` };
    const costs = done.map(r => Number(r.cost));
    return { state: 'done', providerRef: done.at(-1).providerRef, pins, token: null, remark: '', cost: costs.every(c => c > 0) ? costs.reduce((a, b) => a + b, 0) : undefined };
  }
  if (res.some(r => r.state === 'waiting')) return { state: 'waiting', reason: `ClubKonnect is still processing ${parts - done.length} of ${parts} PINs` };
  if (!done.length) return res.some(r => r.state === 'failed') ? { state: 'failed', reason: res.find(r => r.state === 'failed').reason } : { state: 'notfound', reason: res[0].reason };
  return { state: 'waiting', reason: `Only ${done.length} of ${parts} PINs were delivered (refs ${ref}-1 to ${ref}-${done.length}): give the customer those PINs and refund the rest by hand` };
}

/** Recharge card PINs from an EPIN reply: TXN_EPIN: [{ pin, sno, batchno, ... }] → [{ pin, serial, batch }] */
export function epinsOf(d) {
  return (Array.isArray(d?.txn_epin) ? d.txn_epin : []).map(lower).filter(x => x.pin)
    .map(x => ({ pin: String(x.pin).trim(), serial: String(x.sno || '').trim(), batch: String(x.batchno || '').trim() }));
}
const EPIN_WAITING = new Set([...WAITING, DONE, 'REQUEST_QUEUED', 'REQUEST_PROCESSING']);
/** An EPIN reply without PINs: still coming (returns) or refused (throws definite: nothing was charged). */
function epinNotReady(d) {
  const status = String(d.status || d.orderstatus || '').toUpperCase();
  if (!status || EPIN_WAITING.has(status) || RETRIED.has(status)) return;
  throw new ProviderError(`ClubKonnect: ${status}`, { definite: true }); // e.g. PIN_NOT_AVAILABLE, INSUFFICIENT_WALLET_BALANCE
}

/** The meter token in a reply: ClubKonnect calls it metertoken, but take any "...token" field that has one. */
export function tokenOf(d) {
  for (const k of ['metertoken', 'token', ...Object.keys(d || {}).filter(k => /token/i.test(k))]) {
    const v = String(d?.[k] ?? '').trim();
    if (v && /\d{4}/.test(v)) return v;
  }
  return '';
}

function verified(d, field, what) {
  const name = String(d.customer_name || '').trim();
  if (!name || /^INVALID|^MISSING|NOT_AVAILABLE/i.test(name)) throw new HttpError(404, `${what} not found. Check the number and try again.`, { field });
  return name;
}

export default {
  name: 'clubkonnect',
  minAirtime: 100, // ClubKonnect refuses smaller airtime orders
  // ClubKonnect charges the full airtime value, then pays this cashback into your ClubKonnect wallet after success
  // (from its API commission page; update if ClubKonnect changes its rates). Used to work out your real airtime cost.
  airtimeCashback: { MTN: 0.03, Glo: 0.08, Airtel: 0.03, '9mobile': 0.07 },

  /** Exams ClubKonnect can sell (after a sync: only those it currently lists). */
  supportsExam: id => !!EXAMS[id] && (!config.providerExams || config.providerExams.includes(id)),

  async verifyMeter({ disco, meter, type }) {
    const d = await ckCall('APIVerifyElectricityV1.asp', { ElectricCompany: DISCO_CODES[disco], MeterNo: meter, MeterType: type === 'postpaid' ? '02' : '01' }, { timeoutMs: 20_000 })
      .catch(err => { throw new HttpError(503, 'We couldn’t verify the meter right now. Please try again.', { field: 'meter', extra: { reason: err.message } }); });
    return { name: verified(d, 'meter', 'Meter number'), address: d.customer_address || d.address || '' };
  },

  async verifySmartcard({ provider, iuc, packages }) {
    const d = await ckCall('APIVerifyCableTVV1.asp', { CableTV: CABLE_CODES[provider], SmartCardNo: iuc }, { timeoutMs: 20_000 })
      .catch(err => { throw new HttpError(503, 'We couldn’t verify the smartcard right now. Please try again.', { field: 'iuc', extra: { reason: err.message } }); });
    return { name: verified(d, 'iuc', 'Smartcard/IUC number'), currentPackage: d.current_package || d.customer_package || packages?.[0]?.[0] || '', dueDate: d.due_date || null };
  },

  /** Betting customer ID check: { name } or a 404 for an unknown ID. */
  async verifyBetting({ company, customerId }) {
    const d = await ckCall('APIVerifyBettingV1.asp', { BettingCompany: company, CustomerID: customerId }, { timeoutMs: 20_000 })
      .catch(err => { throw new HttpError(503, 'We couldn’t check the betting ID right now. Please try again.', { field: 'customerId', extra: { reason: err.message } }); });
    const name = String(d.customer_name || '').trim();
    if (!name || /^error|invalid|not.?found|missing/i.test(name)) throw new HttpError(404, 'Betting account not found. Check the customer ID and company.', { field: 'customerId' });
    return { name };
  },

  /** Smile internet account check: { name } or a 404 for an unknown account. */
  async verifySmile({ account }) {
    const d = await ckCall('APIVerifySmileV1.asp', { MobileNetwork: 'smile-direct', MobileNumber: account }, { timeoutMs: 20_000 })
      .catch(err => { throw new HttpError(503, 'We couldn’t check the Smile account right now. Please try again.', { field: 'account', extra: { reason: err.message } }); });
    return { name: verified(d, 'account', 'Smile account') };
  },

  /** Smile plan (code) or Smile airtime (amount). ClubKonnect charges the face value minus its discount. */
  async buySmile({ account, code, amount, ref }) {
    const d = await placeAndWait('APISmileV1.asp', { MobileNetwork: 'smile-direct', DataPlan: code || 'airtime', ...(code ? {} : { Amount: amount }), MobileNumber: account }, ref);
    return { providerRef: d.orderid, cost: chargedOf(d) };
  },

  async fundBetting({ company, customerId, amount, ref }) {
    const d = await placeAndWait('APIBettingV1.asp', { BettingCompany: company, CustomerID: customerId, Amount: amount }, ref);
    return { providerRef: d.orderid, cost: chargedOf(d) };
  },

  async buyAirtime({ network, phone, amount, ref }) {
    const d = await placeAndWait('APIAirtimeV1.asp', { MobileNetwork: NETWORK_CODES[network], Amount: amount, MobileNumber: phone }, ref);
    const charged = chargedOf(d);
    return { providerRef: d.orderid, cost: charged ? Math.round(charged * (1 - (this.airtimeCashback[network] || 0)) * 100) / 100 : undefined };
  },

  async buyData({ network, phone, plan, ref }) {
    if (!plan.code) throw new ProviderError(`No ClubKonnect product code is set for ${network} ${plan.size} ${plan.type}.`, { definite: true });
    const d = await placeAndWait('APIDatabundleV1.asp', { MobileNetwork: NETWORK_CODES[network], DataPlan: plan.code, MobileNumber: phone }, ref);
    return { providerRef: d.orderid, cost: chargedOf(d) };
  },

  async payElectricity({ disco, type, meter, amount, phone, ref }) {
    let d = await placeAndWait('APIElectricityV1.asp', { ElectricCompany: DISCO_CODES[disco], MeterType: type === 'postpaid' ? '02' : '01', MeterNo: meter, Amount: amount, PhoneNo: phone }, ref);
    let token = tokenOf(d);
    if (type === 'prepaid' && !token) {
      // Paid, but the token isn't in the reply yet: ask again, and if it still isn't there keep the order pending so
      // the background check brings the token (a prepaid customer can't use the purchase without it).
      for (const wait of (process.env.CLUBKONNECT_POLL_MS || '2000,3000,5000').split(',').map(Number)) {
        await sleep(wait);
        try { const q = await queryOrder(ref); token = tokenOf(q); if (token) { d = { ...d, ...q }; break; } } catch { /* try again */ }
      }
      if (!token) { const err = new ProviderError('ClubKonnect took the payment but has not sent the meter token yet.', { definite: false }); err.providerRef = d.orderid; throw err; }
    }
    return { providerRef: d.orderid, cost: chargedOf(d), ...(type === 'prepaid' && token ? { token, units: d.units ? (Number.isFinite(ckNumber(d.units)) ? ckNumber(d.units) : undefined) : undefined } : {}) };
  },

  async payCable({ provider, iuc, packageName, packageCode, phone, ref }) {
    // Package codes come from the ClubKonnect package list (Admin › Data plans › Sync from ClubKonnect).
    if (!packageCode) throw new ProviderError(`${provider} ${packageName} has no ClubKonnect package code yet. Sync from ClubKonnect in the admin panel.`, { definite: true });
    const d = await placeAndWait('APICableTVV1.asp', { CableTV: CABLE_CODES[provider], Package: packageCode, SmartCardNo: iuc, PhoneNo: phone }, ref);
    return { providerRef: d.orderid, cost: chargedOf(d) };
  },

  async buyExamPins({ exam, quantity, phone, ref }) {
    const e = EXAMS[exam.id];
    if (!e) throw new ProviderError(`${exam.short} PINs are not available from ClubKonnect.`, { definite: true });
    const pins = [];
    let lastRef = null;
    for (let i = 0; i < quantity; i++) {
      try {
        const d = await placeAndWait(e.endpoint, { ExamType: e.type, PhoneNo: phone }, quantity > 1 ? `${ref}-${i + 1}` : ref);
        pins.push(...parseCards(d.carddetails));
        lastRef = d.orderid;
      } catch (err) {
        // Some PINs were already bought: don't refund automatically; an admin sorts it out.
        if (pins.length) { const x = new ProviderError(`Only ${pins.length} of ${quantity} ${exam.short} PINs were delivered: ${err.message}`, { definite: false }); throw x; }
        throw err;
      }
    }
    if (!pins.length) throw new ProviderError('ClubKonnect completed the order but sent no PIN. Check the order on ClubKonnect.', { definite: false });
    return { providerRef: lastRef, pins };
  },

  /** Recharge card PINs (₦100 / ₦200 / ₦500, 1 to 100 per order). */
  async buyRechargePins({ network, value, quantity, ref }) {
    const first = await ckCall('APIEPINV1.asp', { MobileNetwork: NETWORK_CODES[network], Value: value, Quantity: quantity, RequestID: ref }, { timeoutMs: 60_000 });
    let pins = epinsOf(first), last = first;
    if (!pins.length) {
      epinNotReady(first);
      for (const wait of (process.env.CLUBKONNECT_POLL_MS || '2000,3000,5000,10000').split(',').map(Number)) {
        await sleep(wait);
        try { last = await queryOrder(ref); } catch { continue; }
        pins = epinsOf(last);
        if (pins.length) break;
        if (FAILED.has(String(last.status || last.orderstatus || '').toUpperCase())) throw new ProviderError(`ClubKonnect: ${last.status || last.orderstatus}`, { definite: true });
      }
    }
    const providerRef = first.order_id || first.orderid || last.order_id || last.orderid;
    if (pins.length < quantity) {
      // Not all cards came back yet (or none): money may be taken, so keep it pending for the background checker.
      const err = new ProviderError(pins.length ? `Only ${pins.length} of ${quantity} recharge PINs came back.` : 'ClubKonnect is still preparing these recharge PINs.', { definite: false });
      err.providerRef = providerRef;
      throw err;
    }
    return { providerRef, pins: pins.slice(0, quantity), cost: chargedOf(last) || chargedOf(first) };
  },

  /** Status of an earlier order by our reference: { state: 'done' | 'failed' | 'waiting', ... } (for pending orders). */
  async checkOrder(ref, { parts = 1 } = {}) {
    // A WAEC order for several PINs is placed as one ClubKonnect order per PIN: REF-1, REF-2, ... (see buyExamPins).
    if (parts > 1) return checkParts(this, ref, parts);
    const d = await queryOrder(ref);
    const epins = epinsOf(d); // recharge card orders come back as a PIN list, often without a status
    if (epins.length) return { state: 'done', providerRef: d.order_id || d.orderid || null, pins: epins, token: null, remark: '', cost: chargedOf(d) };
    // ClubKonnect has no order with this reference: it never reached them (nothing charged).
    if (/NOT_FOUND|BEYOND_30_DAYS|INVALID_REQUESTID|INVALID_ORDERID|NO_RECORD/i.test(String(d.status || ''))) return { state: 'notfound', reason: String(d.status) };
    try {
      const state = classifyQuery(d);
      const token = tokenOf(d);
      return { state, providerRef: d.orderid || null, token: token || null, pins: parseCards(d.carddetails), remark: d.remark || '', cost: chargedOf(d) };
    } catch (err) {
      if (err.definite) return { state: 'failed', reason: err.message };
      throw err;
    }
  },

  /** Wallet balance on ClubKonnect (₦), for the admin panel. */
  async balance() {
    const d = await ckCall('APIWalletBalanceV1.asp', {}, { timeoutMs: 15_000 });
    const n = ckNumber(d.balance);
    if (!Number.isFinite(n)) throw new Error(String(d.status || 'Could not read the ClubKonnect balance'));
    return n;
  },
};
