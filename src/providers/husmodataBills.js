// Husmodata as a further backup for bills (after Gsubz) when ClubKonnect clearly refuses: electricity, cable TV, WAEC.
// Checked live on 2027-01-01 (read-only): GET /api/disco/ { disko: [{ id, name }] }, GET /api/cable/ { GOTVPLAN,
// DSTVPLAN, STARTIME: [{ cableplan_id, package, plan_amount }], cablename: [{ id: 1 GOTV, 2 DSTV, 3 STARTIME }] },
// GET /api/user/ Exam: [{ exam_name: 'WAEC', amount }], GET /api/validatemeter?meternumber&disconame=<id>&mtype=1|2,
// GET /api/validateiuc?smart_card_number&cablename=GOTV. Orders: POST /api/billpayment/, /api/cablesub/, /api/epin/
// (this website script's usual fields), looked up by Husmodata's id at GET /api/<list>/<id>.
// Husmodata takes no reference of ours: an order with no clear answer and no id stays pending for the owner to check
// (never refunded blindly, never sent anywhere else).
import config from '../config.js';
import { ProviderError, sleep } from '../util.js';
import { husmodataReady, husmodataCall as call, husmodataMsg as msgOf, husmodataState as stateOf } from './husmodata.js';

export const hmBillsOn = () => husmodataReady() && config.husmodata.bills !== false;

export const HM_DISCO = { ikedc: 1, ekedc: 2, aedc: 3, kedco: 4, eedc: 5, phed: 6, ibedc: 7, kaedco: 8, jed: 9, bedc: 13 };
export const HM_CABLE = { GOtv: { id: 1, name: 'GOTV', list: 'GOTVPLAN' }, DStv: { id: 2, name: 'DSTV', list: 'DSTVPLAN' }, StarTimes: { id: 3, name: 'STARTIME', list: 'STARTIME' } };
const skip = msg => Object.assign(new ProviderError(msg, { definite: true }), { skip: true });

/** The meter token in a reply: any "...token" field with digits, or "Token: 1234..." in its text. */
export function hmToken(d) {
  for (const k of Object.keys(d || {}).filter(k => /token/i.test(k))) { const v = String(d[k] ?? '').trim(); if (/\d{4}/.test(v)) return v.replace(/^token\s*[:=]?\s*/i, ''); }
  const m = /token\s*[:=]?\s*([\d][\d\s-]{14,44}\d)/i.exec(JSON.stringify(d || {}));
  return m ? m[1].replace(/\s+/g, '') : '';
}
/** Exam PINs in a reply: "pin"/"pins"/"card_details"... text; each PIN (8+ digits) with its serial if one is given. */
export function hmPins(d) {
  const text = ['pins', 'pin', 'card_details', 'carddetails', 'token', 'api_response', 'message'].map(k => d?.[k]).filter(v => v != null)
    .map(v => (typeof v === 'string' ? v : JSON.stringify(v))).join('\n');
  const out = [];
  for (const s of text.split(/[\n;|]+|\\n/)) {
    const pin = /pin\s*(?:no)?\s*[:=]?\s*"?(\d{8,})/i.exec(s)?.[1] || (/^\s*"?(\d{10,})"?\s*$/.exec(s)?.[1]);
    const serial = /serial\s*(?:no)?\s*[:=]?\s*"?([A-Z0-9-]{5,})/i.exec(s)?.[1] || '';
    if (pin && !out.some(p => p.pin === pin)) out.push({ pin, serial });
  }
  return out;
}

let cableCache = null;
async function cablePlans() {
  if (cableCache && Date.now() - cableCache.at < 30 * 60_000) return cableCache.data;
  const r = await call('GET', '/cable/', null, 20_000);
  if (r.http !== 200 || !r.body?.GOTVPLAN) throw new Error('Husmodata cable list not available');
  cableCache = { at: Date.now(), data: r.body };
  return r.body;
}
export const _clearHmCache = () => { cableCache = null; };
// "GOEASY" / "Gotv Easy" → "easy"; "Nova - 1,900 Naira - 1 Month" → "nova"; "STARTER E36" → "startere36".
const normPkg = (s, provider) => {
  let t = String(s || '').toLowerCase().replace(/\b(dstv|gotv|startimes?|star\s*times|bouquet|package|monthly|month|1\s*month|30\s*days?|naira)\b/g, '')
    .replace(/n?\s*[\d,]{4,}(\.\d+)?/g, '').replace(/[₦]/g, '').replace(/\bplus\b/g, '+').replace(/[^a-z0-9+]/g, '');
  if (provider === 'GOtv' && t.startsWith('go') && t.length > 4) t = t.slice(2);
  return t;
};
/** The one Husmodata package that is ours (monthly, same name), no dearer than the customer paid; or null. */
export async function hmCablePlan(provider, packageName, paidKobo) {
  const c = HM_CABLE[provider];
  const list = ((await cablePlans())[c.list] || []).filter(p => !/week|day/i.test(p.package));
  const n = normPkg(packageName, provider);
  const hits = n ? list.filter(p => normPkg(p.package, provider) === n) : [];
  if (hits.length !== 1) return null;
  const cost = Number(String(hits[0].plan_amount).replace(/,/g, ''));
  if (!(cost > 0) || (paidKobo != null && Math.round(cost * 100) > paidKobo)) return null;
  return { id: Number(hits[0].cableplan_id ?? hits[0].id), cost };
}

/**
 * One order and its outcome: done (returns the reply), refused (definite), or unknown (not definite, with Husmodata's
 * id when it gave one). `list` is the order list for status checks (billpayment / cablesub / epin).
 */
async function place(list, body, ready = () => true) {
  let r;
  try { r = await call('POST', `/${list}/`, body, 90_000); } catch (err) {
    if (err instanceof ProviderError) throw err;
    throw new ProviderError(`Husmodata didn’t answer (${err.message}).`, { definite: false });
  }
  const d = r.body || {}, id = d.id ?? d.ident;
  if (r.http >= 200 && r.http < 300 && id != null) {
    const st = stateOf(d);
    if (st === 'done' && ready(d)) return d;
    if (st === 'failed') throw new ProviderError(`Husmodata: ${msgOf(r)}`, { definite: true });
    for (const wait of (process.env.HUSMODATA_POLL_MS || '4000,6000,10000').split(',').map(Number)) {
      await sleep(wait);
      let s; try { s = await call('GET', `/${list}/${encodeURIComponent(id)}`, null, 15_000); } catch { continue; }
      if (s.http !== 200) continue;
      const st2 = stateOf(s.body);
      if (st2 === 'done' && ready(s.body)) return { ...d, ...s.body };
      if (st2 === 'failed') throw new ProviderError(`Husmodata: ${msgOf(s)}`, { definite: true });
    }
    const e = new ProviderError(st === 'done' ? 'Husmodata completed the order but its details (token / PIN) are not in yet.' : 'Husmodata is still processing this order.', { definite: false });
    e.providerRef = String(id);
    throw e;
  }
  if (r.http >= 400 && r.http < 500 && r.http !== 408 && r.http !== 409) throw new ProviderError(`Husmodata: ${msgOf(r)}`, { definite: true });
  throw new ProviderError(`Husmodata: unexpected reply (${msgOf(r)}).`, { definite: false });
}
const paidOf = d => { const n = Number(d?.paid_amount ?? d?.amount_paid ?? d?.amount); return n > 0 ? n : undefined; };

export async function hmPayElectricity({ disco, type, meter, amount }) {
  if (!HM_DISCO[disco]) throw skip('Husmodata doesn’t sell this DisCo.');
  const prepaid = type !== 'postpaid';
  const d = await place('billpayment', { disco_name: HM_DISCO[disco], amount: Number(amount), meter_number: meter, MeterType: prepaid ? 1 : 2 }, x => !prepaid || !!hmToken(x));
  return { providerRef: String(d.id ?? d.ident), cost: paidOf(d), ...(prepaid ? { token: hmToken(d) } : {}) };
}

export async function hmPayCable({ provider, iuc, packageName, paidKobo }) {
  if (!HM_CABLE[provider]) throw skip('Husmodata doesn’t sell this TV provider.');
  let plan = null;
  try { plan = await hmCablePlan(provider, packageName, paidKobo); } catch { /* list not available */ }
  if (!plan) throw skip(`No matching Husmodata package for ${provider} ${packageName}.`);
  const d = await place('cablesub', { cablename: HM_CABLE[provider].id, cableplan: plan.id, smart_card_number: iuc });
  return { providerRef: String(d.id ?? d.ident), cost: paidOf(d) ?? plan.cost };
}

export async function hmBuyExamPins({ exam, quantity, paidKobo }) {
  if (exam.id !== 'waec') throw skip(`Husmodata backup isn’t set up for ${exam.short} PINs.`);
  let price = null;
  try { const u = await call('GET', '/user/', null, 20_000); price = Number((u.body?.Exam || []).find(x => String(x.exam_name).toUpperCase() === 'WAEC')?.amount); } catch { /* unknown */ }
  if (!(price > 0) || (paidKobo != null && Math.round(price * 100) * quantity > paidKobo)) throw skip('Husmodata WAEC price unknown or above the price paid.');
  const d = await place('epin', { exam_name: 'WAEC', quantity }, x => hmPins(x).length >= quantity);
  return { providerRef: String(d.id ?? d.ident), pins: hmPins(d).slice(0, quantity), cost: paidOf(d) };
}

const LIST = { electricity: 'billpayment', cable: 'cablesub', exam: 'epin' };
/** Status of a Husmodata bill order by its id (no id: the owner checks it on Husmodata). */
export async function hmBillStatus(id, service) {
  if (!id) return { state: 'waiting', reason: 'Husmodata bill order without a reference: check it on Husmodata' };
  const r = await call('GET', `/${LIST[service]}/${encodeURIComponent(id)}`, null, 15_000);
  if (r.http === 404) return { state: 'waiting', reason: 'Husmodata: order not found yet — check it on Husmodata' };
  if (r.http !== 200) throw new Error(`Husmodata status: ${msgOf(r)}`);
  const st = stateOf(r.body);
  if (st === 'failed') return { state: 'failed', reason: `Husmodata: ${msgOf(r)}` };
  if (st !== 'done') return { state: 'waiting', reason: `Husmodata: ${r.body?.Status || 'processing'}` };
  const out = { state: 'done', providerRef: String(id), cost: paidOf(r.body), remark: '' };
  if (service === 'electricity') { const t = hmToken(r.body); if (t) out.token = t; }
  if (service === 'exam') { out.pins = hmPins(r.body); }
  return out;
}

/** Meter / smartcard name when ClubKonnect and Gsubz can't be reached; null if not found. */
export async function hmVerifyMeter(disco, meter, type) {
  if (!HM_DISCO[disco]) return null;
  const r = await call('GET', `/validatemeter?meternumber=${encodeURIComponent(meter)}&disconame=${HM_DISCO[disco]}&mtype=${type === 'postpaid' ? 2 : 1}`, null, 20_000);
  const name = String(r.body?.name || '').trim();
  return r.http === 200 && !r.body?.invalid && name && !/invalid/i.test(name) ? { name, address: r.body.address || '' } : null;
}
export async function hmVerifyIuc(provider, iuc) {
  if (!HM_CABLE[provider]) return null;
  const r = await call('GET', `/validateiuc?smart_card_number=${encodeURIComponent(iuc)}&cablename=${HM_CABLE[provider].name}`, null, 20_000);
  const name = String(r.body?.name || '').trim();
  return r.http === 200 && !r.body?.invalid && name && !/invalid/i.test(name) ? { name } : null;
}
