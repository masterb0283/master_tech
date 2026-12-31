// Virtual numbers: a temporary foreign or Nigerian number that receives one verification code (WhatsApp, Telegram,
// Amazon…), through Gsubz (paid in naira from the Gsubz wallet), else 5SIM, else Peyflex. The customer pays from their wallet (POST /purchase { service: 'otp' }: PIN, wallet
// hold, refunds). The number lives for a few minutes; if no code arrives, it is cancelled and the wallet refunded.
import config from './config.js';
import { all, get, run, tx } from './db.js';
import { HttpError, bad, now } from './util.js';
import { creditWallet } from './ledger.js';
import { reverseForTxn } from './rewards.js';
import { notify } from './notify.js';
import { tgAlert } from './telegram.js';
import { peyflexReady, pxOtpServices, pxOtpCountries, pxOtpPrice, pxOtpStatus, pxOtpCancel } from './providers/peyflex.js';
import { fiveSimReady, fsServices, fsCountries, fsPrice, fsStatus, fsCancel, fsFinish } from './providers/fivesim.js';
import { gsubzNumbersOn, gsServices, gsCountriesFor, gsPrice, gsStatus, gsCancel, gsFinish, _resetGsIndex } from './providers/gsubzNumbers.js';

/** Who sells new numbers: Gsubz, else 5SIM, else Peyflex (null = none). Old orders keep their own supplier. */
export const otpVia = () => (gsubzNumbersOn() ? 'gsubz' : fiveSimReady() ? 'fivesim' : peyflexReady() ? 'peyflex' : null);
const isMock = () => !otpVia() && config.provider === 'mock';
export const otpReady = () => !!otpVia() || isMock();
const SUP = { gsubz: { status: gsStatus, cancel: gsCancel, name: 'Gsubz' }, fivesim: { status: fsStatus, cancel: fsCancel, name: '5SIM' }, peyflex: { status: pxOtpStatus, cancel: pxOtpCancel, name: 'Peyflex' } };

/** Our price for a number that costs Peyflex `ngn`: + markup, at least + minProfit, rounded up to ₦10. */
export function otpPriceKobo(ngn) {
  const cost = Math.round(Number(ngn) * 100);
  const up = Math.max(Math.ceil(cost * (1 + Math.max(0, Number(config.otp.markupPercent) || 0) / 100)), cost + Math.round(Math.max(0, Number(config.otp.minProfit) || 0) * 100));
  return Math.ceil(up / 1000) * 1000;
}

const DEMO_SERVICES = [
  { id: 2, name: 'WhatsApp', icon: 'fa-brands fa-whatsapp', color: '#25D366', featured: true, fromNgn: 788, minutes: 18 },
  { id: 3, name: 'Telegram', icon: 'fa-brands fa-telegram', color: '#229ED9', featured: true, fromNgn: 700, minutes: 18 },
];
const DEMO_COUNTRIES = [{ id: 19, name: 'Nigeria', flag: '🇳🇬', iso: 'NG', ngn: 1812 }, { id: 8, name: 'India', flag: '🇮🇳', iso: 'IN', ngn: 2804 }];

let svcCache = { at: 0, list: [] };
const ctyCache = new Map(); // serviceId -> { at, list }
export async function otpServices() {
  if (svcCache.list.length && Date.now() - svcCache.at < 3600_000) return svcCache.list;
  const via = otpVia();
  const list = (isMock() ? DEMO_SERVICES : via === 'gsubz' ? await gsServices() : via === 'fivesim' ? await fsServices() : await pxOtpServices()).map(s => ({ ...s, id: String(s.id) }));
  if (list.length) svcCache = { at: Date.now(), list };
  return list;
}
export async function otpCountries(serviceId) {
  const c = ctyCache.get(serviceId);
  if (c && Date.now() - c.at < 10 * 60_000) return c.list;
  const via = otpVia();
  const list = (isMock() ? DEMO_COUNTRIES : via === 'gsubz' ? await gsCountriesFor(serviceId) : via === 'fivesim' ? await fsCountries(serviceId) : await pxOtpCountries(serviceId)).map(c => ({ ...c, id: String(c.id) }));
  ctyCache.set(serviceId, { at: Date.now(), list });
  return list;
}
export const _resetOtpCache = () => { svcCache = { at: 0, list: [] }; ctyCache.clear(); _resetGsIndex(); }; // tests

export async function publicOtpServices() {
  const list = await otpServices();
  return list.map(s => ({ id: s.id, name: s.name, icon: s.icon, color: s.color, featured: s.featured, minutes: s.minutes, from: s.fromNgn ? otpPriceKobo(s.fromNgn) / 100 : null }))
    .sort((a, b) => b.featured - a.featured || a.name.localeCompare(b.name));
}
// How often a code really arrived, per country, from our own orders (last 30 days, this supplier). A country needs
// RATE_MIN finished orders before it is rated; numbers Gsubz never sold, and ones still waiting, don't count.
const RATE_MIN = 3, RATE_GOOD = 0.6, RATE_POOR = 0.3;
export function otpCodeRates(serviceId, supplier = otpVia()) {
  const since = new Date(Date.now() - 30 * 86400_000).toISOString();
  const rows = all(`SELECT CAST(country_id AS TEXT) AS cid, COUNT(*) AS n, SUM(CASE WHEN code IS NOT NULL OR status = 'received' THEN 1 ELSE 0 END) AS got
    FROM otp_orders WHERE CAST(service_id AS TEXT) = ? AND supplier = ? AND created_at >= ? AND status IN ('received', 'cancelled', 'expired') GROUP BY country_id`, String(serviceId), String(supplier || ''), since);
  return new Map(rows.map(r => [r.cid, { n: r.n, got: r.got }]));
}
const rateTier = s => !s || s.n < RATE_MIN ? 'new' : s.got / s.n >= RATE_GOOD ? 'good' : s.got / s.n < RATE_POOR ? 'poor' : 'ok';
const TIER_ORDER = { good: 0, ok: 1, new: 2, poor: 3 };
export async function publicOtpCountries(serviceId) {
  const list = await otpCountries(serviceId);
  const rates = otpCodeRates(serviceId);
  return list.filter(c => c.ngn > 0).map(c => {
    const s = rates.get(String(c.id)), tier = rateTier(s);
    return { id: c.id, name: c.name, flag: c.flag, iso: c.iso, price: otpPriceKobo(c.ngn) / 100, tier, ...(tier !== 'new' ? { got: s.got, tried: s.n } : {}) };
  }).sort((a, b) => TIER_ORDER[a.tier] - TIER_ORDER[b.tier] || (b.iso === 'NG') - (a.iso === 'NG') || a.price - b.price);
}

/** Checks a number order and works out the price (Peyflex's live price, so a price change can't lose money). */
export async function planOtp(b) {
  if (!otpReady()) throw new HttpError(503, 'Virtual numbers are not available right now.', { code: 'SERVICE_OFF' });
  const serviceId = String(b.serviceId ?? '').slice(0, 40), countryId = String(b.countryId ?? '').slice(0, 40);
  const svc = (await otpServices()).find(s => s.id === serviceId);
  if (!svc) throw bad('Choose an app.', 'service');
  const cty = (await otpCountries(serviceId)).find(c => c.id === countryId);
  if (!cty) throw bad('Choose a country.', 'country');
  const via = isMock() ? 'demo' : otpVia();
  let live;
  try { live = via === 'demo' ? { ngn: cty.ngn, minutes: svc.minutes || 18 } : via === 'gsubz' ? await gsPrice(serviceId, countryId) : via === 'fivesim' ? await fsPrice(serviceId, countryId) : await pxOtpPrice(Number(serviceId), Number(countryId)); }
  catch (err) { // the supplier is busy or didn't answer: nothing was charged, so a plain "try again" (never the supplier's name)
    console.error('[otp] price', via, serviceId, countryId, err.message);
    throw new HttpError(503, 'Virtual numbers are busy right now. Nothing was charged. Please try again in a minute.', { code: 'BUSY' });
  }
  if (!(live.ngn > 0)) throw new HttpError(503, 'This number is not available right now. Try another country.', { code: 'SERVICE_OFF' });
  const priceKobo = otpPriceKobo(live.ngn);
  // The customer saw a price; if Peyflex has just raised it, say so instead of charging more.
  if (b.price != null && Math.round(Number(b.price) * 100) < priceKobo) throw new HttpError(409, `The price for this number just changed to ₦${(priceKobo / 100).toLocaleString()}. Please check and try again.`, { code: 'PRICE_CHANGED' });
  return { svc, cty, via, operator: live.operator || null, minutes: live.minutes || svc.minutes || 18, priceKobo, costKobo: Math.round(live.ngn * 100) };
}

/* ---------------- Orders ---------------- */
const ACTIVE = "status IN ('waiting')";
export const publicOtpOrder = r => r && ({
  ref: r.ref, service: r.service_name, country: r.country_name, flag: r.flag, number: r.number, code: r.code, sms: r.sms,
  status: r.status, expiresAt: r.expires_at, refunded: (r.refunded_kobo || 0) / 100, createdAt: r.created_at,
});
/** Refunds a number order in full (once). */
function refundOtp(row, why) {
  let amt = 0;
  tx(() => {
    const r = get('SELECT o.*, t.id AS txn_id, t.status AS txn_status, t.total_kobo FROM otp_orders o JOIN transactions t ON t.ref = o.ref WHERE o.ref = ?', row.ref);
    if (!r || r.refunded_kobo > 0 || r.txn_status !== 'success') return;
    amt = r.total_kobo;
    creditWallet(r.user_id, amt, { service: 'refund', title: `Refund: ${r.service_name} number`, fields: [['Order', r.ref], ['Reason', why]] });
    run('UPDATE otp_orders SET refunded_kobo = ? WHERE ref = ?', amt, r.ref);
    // No longer a sale (reports, referral targets); the referrer's commission goes back.
    run(`UPDATE transactions SET status = 'refunded' WHERE id = ?`, r.txn_id); reverseForTxn(r.txn_id);
  });
  if (amt > 0) notify(row.user_id, 'orderRefunded', { title: `${row.service_name} number`, amount: amt / 100, ref: row.ref, balance: get('SELECT wallet_kobo FROM users WHERE id = ?', row.user_id).wallet_kobo / 100 });
  return amt;
}
const stateOf = o => {
  if (o.code) return 'received';
  const s = o.state;
  if (/cancel|refund/.test(s)) return 'cancelled';
  if (/expire|timeout|timed_out/.test(s)) return 'expired';
  if (/fail|error|banned/.test(s)) return 'failed';
  return 'waiting';
};

/** Asks Peyflex for news on one waiting number. Cancels (and refunds) it once its time is up with no code. */
export async function refreshOtp(row) {
  if (row.status !== 'waiting' || !row.px_ref) return row;
  if (isMock()) {
    const code = /DEMO-.*$/.test(row.px_ref) && Date.now() - Date.parse(row.created_at) > 3000 ? '482913' : null;
    if (code) run(`UPDATE otp_orders SET code = ?, sms = ?, status = 'received', checked_at = ? WHERE ref = ?`, code, `Your ${row.service_name} code is ${code}`, now(), row.ref);
    return get('SELECT * FROM otp_orders WHERE ref = ?', row.ref);
  }
  let o = null;
  const sup = SUP[row.supplier] || SUP.peyflex;
  try { o = await sup.status(row.px_ref); } catch (err) { console.error('[otp] status', row.ref, err.message); }
  // Bought while Gsubz didn't answer: the order is "pending" (money held). Settle it now that we know.
  if (o?.missing) {
    if (Date.now() - Date.parse(row.created_at) > 5 * 60_000) failUnsold(row);
    return get('SELECT * FROM otp_orders WHERE ref = ?', row.ref);
  }
  if (o?.number) confirmPending(row, o);
  if (o) {
    const st = stateOf(o);
    run('UPDATE otp_orders SET status = ?, code = COALESCE(?, code), sms = COALESCE(?, sms), number = COALESCE(number, ?), checked_at = ?, raw = ? WHERE ref = ?',
      st, o.code, o.sms, o.number, now(), JSON.stringify(o.raw).slice(0, 2000), row.ref);
    if (['cancelled', 'expired', 'failed'].includes(st)) refundOtp(row, st === 'expired' ? 'No code arrived in time' : `Number ${st}`);
    if (st === 'received' && row.supplier === 'fivesim') fsFinish(row.px_ref);
    if (st === 'received' && row.supplier === 'gsubz') gsFinish(row.px_ref);
  }
  const cur = get('SELECT * FROM otp_orders WHERE ref = ?', row.ref);
  if (cur.status === 'waiting' && Date.parse(cur.expires_at) < Date.now()) await cancelOtp(cur, 'No code arrived in time');
  return get('SELECT * FROM otp_orders WHERE ref = ?', row.ref);
}

/** A pending number purchase turned out to be sold: the order becomes a normal successful one. */
function confirmPending(row, o) {
  tx(() => {
    const t = get('SELECT id, status, fields FROM transactions WHERE ref = ?', row.ref);
    if (t?.status !== 'pending') return;
    const fields = JSON.parse(t.fields || '[]').filter(([k]) => k !== 'Note');
    run(`UPDATE transactions SET status = 'success', fields = ? WHERE id = ?`, JSON.stringify([...fields, ['Number', o.number]]), t.id);
    if (o.charged > 0) run('UPDATE transactions SET cost_kobo = ? WHERE id = ?', Math.round(o.charged * 100), t.id);
  });
}
/** A pending number purchase that the supplier never sold: the held money goes back, the order fails. */
function failUnsold(row) {
  let amt = 0;
  tx(() => {
    const t = get('SELECT id, status, total_kobo, fields FROM transactions WHERE ref = ?', row.ref);
    run(`UPDATE otp_orders SET status = 'failed', checked_at = ? WHERE ref = ? AND status = 'waiting'`, now(), row.ref);
    if (t?.status !== 'pending') return;
    amt = t.total_kobo;
    const u = get('SELECT wallet_kobo FROM users WHERE id = ?', row.user_id);
    run('UPDATE users SET wallet_kobo = ? WHERE id = ?', u.wallet_kobo + amt, row.user_id);
    const fields = [...JSON.parse(t.fields || '[]').filter(([k]) => k !== 'Note'), ['Reason', 'The number wasn’t sold. Please try again.'], ['Note', 'Amount refunded to your wallet']];
    run(`UPDATE transactions SET status = 'failed', fields = ?, balance_after_kobo = balance_before_kobo, fail_error = ? WHERE id = ?`, JSON.stringify(fields), 'Supplier has no order for this reference', t.id);
  });
  if (amt > 0) notify(row.user_id, 'orderRefunded', { title: `${row.service_name} number`, amount: amt / 100, ref: row.ref, balance: get('SELECT wallet_kobo FROM users WHERE id = ?', row.user_id).wallet_kobo / 100 });
}

/** Cancels a waiting number (customer's choice, or time up) and refunds the wallet. */
export async function cancelOtp(row, why = 'Cancelled by you') {
  if (row.status !== 'waiting') throw new HttpError(409, row.code ? 'The code has already arrived, so this number can’t be cancelled.' : 'This number is already closed.');
  if (!isMock() && row.px_ref) {
    try {
      const o = await (SUP[row.supplier] || SUP.peyflex).cancel(row.px_ref);
      if (o.code) { // the code came in at the last moment: keep the sale
        run(`UPDATE otp_orders SET status = 'received', code = ?, sms = ?, checked_at = ? WHERE ref = ?`, o.code, o.sms, now(), row.ref);
        throw new HttpError(409, 'Your code has just arrived, so the number wasn’t cancelled.');
      }
    } catch (err) {
      if (err instanceof HttpError) throw err;
      // Peyflex said no (e.g. "too early to cancel" or the code already arrived): keep it waiting, let them try later.
      if (err.definite) throw new HttpError(409, `This number can’t be cancelled yet: ${String(err.message).replace(/^(Peyflex|5SIM|Gsubz):\s*/, '')}`);
      throw new HttpError(503, 'We couldn’t reach the number provider. Please try again in a minute.');
    }
  }
  run(`UPDATE otp_orders SET status = 'cancelled', checked_at = ? WHERE ref = ? AND status = 'waiting'`, now(), row.ref);
  refundOtp(row, why);
  return get('SELECT * FROM otp_orders WHERE ref = ?', row.ref);
}

/** Every minute: follows waiting numbers, and cancels + refunds those whose time is up. */
export async function checkOtpOrders() {
  if (!otpReady()) return 0;
  const rows = all(`SELECT * FROM otp_orders WHERE ${ACTIVE} AND px_ref IS NOT NULL ORDER BY created_at LIMIT 50`);
  for (const r of rows) {
    try { await refreshOtp(r); }
    catch (err) {
      console.error('[otp]', r.ref, err.message);
      if (Date.parse(r.expires_at) < Date.now() - 30 * 60_000) tgAlert('failedOrders', `⚠️ Virtual number stuck: ${r.service_name}`, [`Ref ${r.ref} · ${(SUP[r.supplier] || SUP.peyflex).name} ${r.px_ref}`, `Time is up but it couldn’t be cancelled. Check it on ${(SUP[r.supplier] || SUP.peyflex).name} and refund the customer if no code came.`], 'admin/transactions');
    }
  }
  return rows.length;
}
let timer = null;
export function startOtpChecker() { if (timer || process.env.NODE_TEST_CONTEXT) return; timer = setInterval(() => checkOtpOrders().catch(() => {}), 60_000); timer.unref();
  // Gsubz: build the app/country list soon after start, so the first customer doesn't wait for it.
  if (otpVia() === 'gsubz') setTimeout(() => otpServices().catch(err => console.error('[otp] gsubz index', err.message)), 5_000).unref();
}
