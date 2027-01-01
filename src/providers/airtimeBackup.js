// Backups for airtime when the main supplier (ClubKonnect; Pairgate for ₦50–₦99) clearly refuses: Husmodata, then
// Gsubz. A backup is used only when what it charges is no more than the customer paid, so a saved order never loses
// money beyond the first Gsubz order on a network (its rate isn't published; it is learnt from what it reports).
//   Husmodata: POST /api/topup/ { network: 1 MTN, 2 Glo, 3 9mobile, 4 Airtel, amount, mobile_number, Ported_number,
//     airtime_type: 'VTU' }; its rates (percent of face value you pay) are in GET /api/user/ topuppercentage
//     (read live 2027-01-01: 97 / 93 / 95 / 98). No reference of ours: no clear answer and no id → stays pending.
//   Gsubz: POST /api/pay/ { serviceID: mtn | glo | etisalat | airtel, amount, phone, requestID } (our reference).
import config from '../config.js';
import { get, run } from '../db.js';
import { ProviderError, sleep } from '../util.js';
import { husmodataReady, husmodataCall as hmCall, husmodataMsg, husmodataState } from './husmodata.js';
import { gsubzReady, gsubzPay } from './gsubz.js';

const skip = msg => Object.assign(new ProviderError(msg, { definite: true }), { skip: true });

/* ---------- Husmodata ---------- */
export const hmAirtimeOn = () => husmodataReady() && config.husmodata.airtime !== false;
export const HM_NET = { MTN: 1, Glo: 2, '9mobile': 3, Airtel: 4 };
let rateCache = null;
/** Husmodata's airtime rate per network: the share of the face value you pay (0.97 = 3% off). */
export async function hmAirtimeRates() {
  if (rateCache && Date.now() - rateCache.at < 30 * 60_000) return rateCache.rates;
  const r = await hmCall('GET', '/user/', null, 20_000);
  const list = r.body?.topuppercentage;
  if (r.http !== 200 || !Array.isArray(list)) throw new Error('Husmodata airtime rates not available');
  const rates = {};
  for (const [net, id] of Object.entries(HM_NET)) { const p = Number(list.find(x => Number(x.network) === id)?.percent); if (p > 50 && p <= 100) rates[net] = p / 100; }
  rateCache = { at: Date.now(), rates };
  return rates;
}
export const _clearHmAirtimeCache = () => { rateCache = null; };

export async function hmBuyAirtime({ network, phone, amount, paidKobo }) {
  if (!HM_NET[network]) throw skip(`Husmodata doesn’t sell ${network} airtime.`);
  let rate = null;
  try { rate = (await hmAirtimeRates())[network]; } catch { /* unknown */ }
  const costKobo = rate ? Math.round(Number(amount) * rate * 100) : null;
  if (costKobo == null || (paidKobo != null && costKobo > paidKobo)) throw skip(`Husmodata ${network} airtime rate unknown or above the price paid.`);
  let r;
  try { r = await hmCall('POST', '/topup/', { network: HM_NET[network], amount: Number(amount), mobile_number: phone, Ported_number: true, airtime_type: 'VTU' }, 60_000); } catch (err) {
    if (err instanceof ProviderError) throw err;
    throw new ProviderError(`Husmodata didn’t answer (${err.message}).`, { definite: false });
  }
  const d = r.body || {}, id = d.id ?? d.ident;
  const paid = n => (Number(n) > 0 && Number(n) <= Number(amount) ? Number(n) : costKobo / 100);
  if (r.http >= 200 && r.http < 300 && id != null) {
    const st = husmodataState(d);
    if (st === 'done') return { providerRef: String(id), cost: paid(d.paid_amount) };
    if (st === 'failed') throw new ProviderError(`Husmodata: ${husmodataMsg(r)}`, { definite: true });
    for (const wait of (process.env.HUSMODATA_POLL_MS || '4000,6000,10000').split(',').map(Number)) {
      await sleep(wait);
      const s = await hmAirtimeStatus(String(id)).catch(() => null);
      if (s?.state === 'done') return { providerRef: String(id), cost: paid(s.cost) };
      if (s?.state === 'failed') throw new ProviderError(s.reason, { definite: true });
    }
    const e = new ProviderError('Husmodata is still processing this airtime.', { definite: false });
    e.providerRef = String(id);
    throw e;
  }
  if (r.http >= 400 && r.http < 500 && r.http !== 408 && r.http !== 409) throw new ProviderError(`Husmodata: ${husmodataMsg(r)}`, { definite: true });
  throw new ProviderError(`Husmodata: unexpected reply (${husmodataMsg(r)}).`, { definite: false });
}

/** A Husmodata airtime order by its id (no id: the owner checks it on Husmodata). */
export async function hmAirtimeStatus(id) {
  if (!id) return { state: 'waiting', reason: 'Husmodata airtime order without a reference: check it on Husmodata' };
  const r = await hmCall('GET', `/topup/${encodeURIComponent(id)}`, null, 15_000);
  if (r.http === 404) return { state: 'waiting', reason: 'Husmodata: order not found yet — check it on Husmodata' };
  if (r.http !== 200) throw new Error(`Husmodata status: ${husmodataMsg(r)}`);
  const st = husmodataState(r.body);
  if (st === 'done') return { state: 'done', providerRef: String(id), cost: Number(r.body?.paid_amount) > 0 ? Number(r.body.paid_amount) : undefined, remark: '' };
  if (st === 'failed') return { state: 'failed', reason: `Husmodata: ${husmodataMsg(r)}` };
  return { state: 'waiting', reason: `Husmodata: ${r.body?.Status || 'processing'}` };
}

/* ---------- Gsubz ---------- */
export const gsAirtimeOn = () => gsubzReady() && config.gsubz.airtime !== false;
const GS_NET = { MTN: 'mtn', Glo: 'glo', '9mobile': 'etisalat', Airtel: 'airtel' };
const rateKey = network => `gsubz:airtime-rate:${network}`;
/** The share of the face value Gsubz charged on its last airtime order on this network (null until one is made). */
export const gsAirtimeRate = network => { const v = Number(get('SELECT value FROM settings WHERE key = ?', rateKey(network))?.value); return v > 0 && v <= 1 ? v : null; };
function learnRate(network, amount, charged) {
  const rate = Number(charged) / Number(amount);
  if (!(rate > 0.5 && rate <= 1)) return;
  const at = new Date().toISOString();
  run(`INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, 'gsubz airtime') ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    rateKey(network), String(Math.round(rate * 10000) / 10000), at);
}

export async function gsBuyAirtime({ network, phone, amount, ref, paidKobo }) {
  if (!GS_NET[network]) throw skip(`Gsubz doesn’t sell ${network} airtime.`);
  if (Number(amount) < 100) throw skip('Gsubz airtime starts at ₦100.');
  const rate = gsAirtimeRate(network);
  // Known rate: only when it costs no more than paid. Unknown (first order on this network): at most the face value,
  // i.e. at most the customer's discount lost once; the rate it reports is then used from the next order on.
  if (rate != null && paidKobo != null && Math.round(Number(amount) * rate * 100) > paidKobo) throw skip(`Gsubz ${network} airtime costs more than the price paid.`);
  let b;
  try { b = await gsubzPay({ serviceID: GS_NET[network], amount: String(amount), phone, requestID: ref }); } catch (err) {
    if (err instanceof ProviderError) throw err;
    throw new ProviderError(`Gsubz didn’t answer (${err.message}).`, { definite: false });
  }
  // What Gsubz really took: its wallet before minus after (the surest figure), else the amount it reports as paid.
  const drop = Math.round((Number(b.initialBalance) - Number(b.finalBalance)) * 100) / 100;
  const charged = drop > 0 && drop <= Number(amount) ? drop : Number(b.amountPaid) > 0 ? Number(b.amountPaid) : undefined;
  if (charged) learnRate(network, amount, charged);
  return { providerRef: b.transactionID != null ? String(b.transactionID) : undefined, cost: charged };
}
