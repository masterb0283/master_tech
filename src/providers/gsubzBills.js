// Gsubz as the backup for bills when ClubKonnect clearly refuses (empty wallet, service down): electricity, cable TV
// and WAEC PINs. Docs: https://gsubz.com/api_doc/ (POST /api/pay/, /api/verify-customer/, /api/verify/).
// Every order carries our own reference (requestID), so an order that gets no clear answer is looked up later by it
// and never sent anywhere else or refunded blindly. Same safety rules as Gsubz data (see gsubz.js).
// Switched on with the Gsubz key; GSUBZ_BILLS=false turns it off.
import config from '../config.js';
import { ProviderError, sleep } from '../util.js';
import { gsubzCall, gsubzReady, gsubzPay, gsubzStatus } from './gsubz.js';

export const gsubzBillsOn = () => gsubzReady() && config.gsubz.bills !== false;

export const GS_DISCO = {
  ikedc: 'ikeja-electric', ekedc: 'eko-electric', aedc: 'abuja-electric', ibedc: 'ibadan-electric', phed: 'portharcourt-electric',
  eedc: 'enugu-electric', kedco: 'kano-electric', jed: 'jos-electric', kaedco: 'kaduna-electric', bedc: 'benin-electric',
};
export const GS_CABLE = { DStv: 'dstv', GOtv: 'gotv', StarTimes: 'startimes' };
export const GS_EXAM = { waec: { serviceID: 'waec', match: /waec/i } };

/** "Token: 1234-5678-..." in Gsubz's reply text, or its token field. */
export function gsToken(b) {
  const direct = String(b?.token ?? '').trim();
  if (direct && /\d{4}/.test(direct)) return direct;
  const m = /token\s*[:=]?\s*([\d][\d\s-]{14,44}\d)/i.exec(String(b?.api_response ?? ''));
  return m ? m[1].replace(/\s+/g, '').trim() : '';
}
const gsUnits = b => { const m = /units?\s*[:=]?\s*([\d.]+)/i.exec(String(b?.api_response ?? '')); return m ? Number(m[1]) : undefined; };

/** Exam PINs in Gsubz's reply text: "968686868685<=>WRN2056666666" (PIN<=>serial), or "PIN: x, Serial: y". */
export function gsPins(text) {
  return String(text || '').split(/[\n;|]+/).map(s => {
    if (s.includes('<=>')) {
      const parts = s.split('<=>').map(x => x.trim().replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, ''));
      const pin = parts.find(x => /^\d{8,}$/.test(x)), serial = parts.find(x => x && x !== pin) || '';
      return pin ? { pin, serial } : null;
    }
    const pin = /pin\s*(?:no)?\s*[:=]\s*([0-9A-Z-]{6,})/i.exec(s)?.[1];
    const serial = /serial\s*(?:no)?\s*[:=]\s*([A-Z0-9-]+)/i.exec(s)?.[1] || '';
    return pin ? { pin, serial } : null;
  }).filter(Boolean);
}

/** Customer name for a meter or smartcard, or null when Gsubz can't find it. */
export async function gsVerify(serviceID, number, type) {
  const r = await gsubzCall('POST', '/verify-customer/', { serviceID, billersCode: number, ...(type ? { type } : {}) }, { timeoutMs: 20_000 });
  const name = String(r.body?.content?.customerName || r.body?.content?.Customer_Name || '').trim();
  return r.http === 200 && /success/i.test(String(r.body?.status || '')) && name ? { name, address: r.body.content.address || '' } : null;
}

// GET /plans/ comes in two shapes (checked live, 2027-01-01): data / exams { PlanName, plans: [{ displayName, value,
// price, api_price }] } and cable TV { plan_name, list: [{ display_name, value, price }] }. PlanName / plan_name is the
// form field that carries the value when buying (variation_code for TV, exam_board for WAEC, plan for data).
const planCache = new Map(); // service -> { at, field, plans: [{ name, value, cost }] }
async function plansOf(service) {
  const c = planCache.get(service);
  if (c && Date.now() - c.at < 30 * 60_000) return c;
  const r = await gsubzCall('GET', `/plans/?service=${encodeURIComponent(service)}`, null, { auth: false, timeoutMs: 20_000 });
  const list = r.body?.plans || r.body?.list;
  const field = String(r.body?.PlanName || r.body?.plan_name || '').trim();
  if (r.http !== 200 || !Array.isArray(list) || !/^[a-z_]+$/i.test(field)) throw new Error(`Gsubz plans (${service}) not available`);
  const num = v => Number(String(v ?? '').replace(/,/g, ''));
  const out = { at: Date.now(), field, plans: list.map(p => ({ name: String(p.displayName ?? p.display_name ?? ''), value: String(p.value ?? ''), cost: Number.isFinite(num(p.api_price)) && num(p.api_price) > 0 ? num(p.api_price) : num(p.price) })).filter(p => p.value) };
  planCache.set(service, out);
  return out;
}
export const _clearGsPlanCache = () => planCache.clear();

// "Dstv Starter E36 - N6,000" / "GOtv Smallie - Monthly" → "startere36" / "smallie": the package's own name only.
const normPkg = s => String(s || '').toLowerCase()
  .replace(/\b(dstv|gotv|startimes|star\s*times|bouquet|package|monthly|month|1\s*month|30\s*days?)\b/g, '')
  .replace(/n?\s*[\d,]{4,}(\.\d+)?/g, '').replace(/[₦]/g, '').replace(/\bplus\b/g, '+').replace(/[^a-z0-9+]/g, '');

/**
 * The Gsubz package that is the same as ours: the same code, or the same name. Only when exactly one matches and it
 * costs us no more than the customer paid for the package. Otherwise null (the backup isn't used: never a wrong package).
 */
export async function gsCablePlan(provider, packageName, packageCode, paidKobo) {
  const { field, plans } = await plansOf(GS_CABLE[provider]);
  let hits = plans.filter(p => packageCode && p.value === String(packageCode));
  if (!hits.length) { const n = normPkg(packageName); hits = n ? plans.filter(p => normPkg(p.name) === n) : []; }
  if (hits.length !== 1) return null;
  const cost = hits[0].cost;
  if (!Number.isFinite(cost) || cost <= 0 || (paidKobo != null && Math.round(cost * 100) > paidKobo)) return null;
  return { field, value: hits[0].value, cost };
}

async function payOrPending(fields) {
  try { return await gsubzPay(fields); } catch (err) {
    if (err instanceof ProviderError) throw err;
    throw new ProviderError(`Gsubz didn’t answer (${err.message}).`, { definite: false }); // may have been placed
  }
}

export async function gsPayElectricity({ disco, type, meter, amount, phone, ref }) {
  if (!GS_DISCO[disco]) throw Object.assign(new ProviderError('Gsubz doesn’t sell this DisCo.', { definite: true }), { skip: true });
  let b = await payOrPending({ serviceID: GS_DISCO[disco], customerID: meter, amount: String(amount), variation_code: type === 'postpaid' ? 'postpaid' : 'prepaid', phone, requestID: ref });
  let token = gsToken(b);
  if (type === 'prepaid' && !token) {
    // Paid, token not ready yet (Gsubz adds it to the status reply later): ask a few times, then leave it pending.
    for (const wait of (process.env.GSUBZ_POLL_MS || '3000,5000,10000').split(',').map(Number)) {
      await sleep(wait);
      try { const s = await gsubzCall('POST', '/verify/', { requestID: ref }, { timeoutMs: 15_000 }); token = gsToken(s.body); if (token) { b = { ...b, ...s.body }; break; } } catch { /* again */ }
    }
    if (!token) { const e = new ProviderError('Gsubz took the payment but has not sent the meter token yet.', { definite: false }); e.providerRef = b.transactionID; throw e; }
  }
  const cost = Number(b.amountPaid) > 0 ? Number(b.amountPaid) : undefined;
  return { providerRef: b.transactionID != null ? String(b.transactionID) : undefined, cost, ...(type === 'prepaid' ? { token, units: gsUnits(b) } : {}) };
}

export async function gsPayCable({ provider, iuc, packageName, packageCode, phone, ref, paidKobo }) {
  if (!GS_CABLE[provider]) throw Object.assign(new ProviderError('Gsubz doesn’t sell this TV provider.', { definite: true }), { skip: true });
  let plan = null;
  try { plan = await gsCablePlan(provider, packageName, packageCode, paidKobo); } catch { /* list not available */ }
  if (!plan) throw Object.assign(new ProviderError(`No matching Gsubz package for ${provider} ${packageName}.`, { definite: true }), { skip: true });
  const b = await payOrPending({ serviceID: GS_CABLE[provider], [plan.field]: plan.value, customerID: iuc, amount: '', phone, requestID: ref });
  return { providerRef: b.transactionID != null ? String(b.transactionID) : undefined, cost: Number(b.amountPaid) > 0 ? Number(b.amountPaid) : plan.cost };
}

/** WAEC PINs, one Gsubz order per PIN (REF-1, REF-2, ... like ClubKonnect), each checked against the price paid. */
export async function gsBuyExamPins({ exam, quantity, phone, ref, paidKobo }) {
  const e = GS_EXAM[exam.id];
  if (!e) throw Object.assign(new ProviderError(`Gsubz doesn’t sell ${exam.short} PINs.`, { definite: true }), { skip: true });
  // The PIN's product and price come from Gsubz's list: without it (or above the price paid) the backup isn't used.
  let field, value;
  try {
    const l = await plansOf(e.serviceID);
    const hits = l.plans.filter(x => e.match.test(x.value) || e.match.test(x.name));
    const p = hits.length === 1 ? hits[0] : l.plans.length === 1 ? l.plans[0] : null;
    if (p && Number.isFinite(p.cost) && p.cost > 0 && (paidKobo == null || Math.round(p.cost * 100) * quantity <= paidKobo)) { field = l.field; value = p.value; }
  } catch { /* list not available */ }
  if (!field) throw Object.assign(new ProviderError(`No usable Gsubz ${exam.short} PIN (price list missing or above the price paid).`, { definite: true }), { skip: true });
  const pins = []; let lastRef, total = 0;
  for (let i = 0; i < quantity; i++) {
    try {
      const b = await payOrPending({ serviceID: e.serviceID, [field]: value, amount: '', phone, requestID: quantity > 1 ? `${ref}-${i + 1}` : ref });
      const got = gsPins(b.api_response);
      if (!got.length) throw new ProviderError('Gsubz completed the order but the PIN was not in its reply. Check the order on Gsubz.', { definite: false });
      pins.push(got[0]); lastRef = b.transactionID; total += Number(b.amountPaid) || 0;
    } catch (err) {
      if (pins.length) throw new ProviderError(`Only ${pins.length} of ${quantity} ${exam.short} PINs were delivered by Gsubz: ${err.message}`, { definite: false });
      throw err;
    }
  }
  return { providerRef: lastRef != null ? String(lastRef) : undefined, pins, cost: total > 0 ? total : undefined };
}

/** Status of a Gsubz bill order, with the token (electricity) or PIN (exam) once it's there. */
export async function gsBillStatus(ref, service) {
  const s = await gsubzStatus(ref, { raw: true });
  if (s.state !== 'done') return s;
  const b = s.raw || {};
  const out = { state: 'done', providerRef: s.providerRef, cost: s.cost, remark: '' };
  if (service === 'electricity') { const t = gsToken(b); if (t) out.token = t; }
  if (service === 'exam') out.pins = gsPins(b.api_response);
  return out;
}
