// Promo codes: a discount on an order (percent with an optional cap, or a fixed amount), set up in Admin › Promos.
// Rules per code: services it applies to, minimum order, start/end dates, total uses and uses per customer.
// A use is recorded when the order is placed; failed or refunded orders don't count against the limits.
import { all, get, run } from './db.js';
import { HttpError, newId, now } from './util.js';

export const SERVICES_OK = ['data', 'airtime', 'electricity', 'cable', 'exam', 'betting', 'recharge', 'internet', 'sms', 'boost', 'otp', 'accounts'];
export const cleanCode = c => String(c || '').trim().toUpperCase().replace(/\s+/g, '');
const usedCount = (code, userId = null) => get(`SELECT COUNT(*) AS n FROM promo_uses u JOIN transactions t ON t.id = u.txn_id
  WHERE u.code = ? AND t.status IN ('success','pending') ${userId ? 'AND u.user_id = ?' : ''}`, ...[code, ...(userId ? [userId] : [])]).n;

/** Works out the discount (kobo) for an order, or throws a friendly error. amountKobo excludes service fees.
 *  With costKobo (what the order costs us), the discount never takes the price below cost + ₦1, like deals and points.
 *  Codes only work on the services an admin can pick (SERVICES_OK); "all services" means those. */
export function promoDiscount(rawCode, { userId, service, amountKobo, feeKobo = 0, costKobo = null }) {
  const code = cleanCode(rawCode);
  if (!code) return null;
  const p = get('SELECT * FROM promos WHERE code = ?', code);
  const bad = msg => new HttpError(400, msg, { field: 'promo', code: 'PROMO' });
  if (!p || !p.active) throw bad('That promo code isn’t valid.');
  const t = now();
  if (p.starts_at && t < p.starts_at) throw bad('That promo code isn’t active yet.');
  if (p.ends_at && t > p.ends_at) throw bad('That promo code has expired.');
  const services = p.services ? JSON.parse(p.services) : null;
  if (!SERVICES_OK.includes(service) || (services && !services.includes(service))) throw bad('That promo code can’t be used for this service.');
  if (amountKobo < (p.min_order_kobo || 0)) throw bad(`This code needs an order of at least ₦${(p.min_order_kobo / 100).toLocaleString()}.`);
  if (p.max_uses && usedCount(code) >= p.max_uses) throw bad('That promo code has been fully used.');
  if (p.per_user && usedCount(code, userId) >= p.per_user) throw bad('You’ve already used this promo code.');
  let d = p.kind === 'percent' ? Math.floor(amountKobo * p.value / 100) : Math.round(p.value * 100);
  if (p.max_discount_kobo) d = Math.min(d, p.max_discount_kobo);
  const room = costKobo != null ? amountKobo + feeKobo - costKobo - 100 : amountKobo - 100; // never below cost + ₦1
  d = Math.max(0, Math.min(d, room, amountKobo - 100)); // the customer always pays at least ₦1
  if (!d) throw bad('That promo code gives no discount on this order.');
  return { code, discountKobo: d, label: p.kind === 'percent' ? `${p.value}% off` : `₦${p.value.toLocaleString()} off` };
}

export const recordPromoUse = (code, userId, txnId, discountKobo) =>
  run('INSERT INTO promo_uses (id, code, user_id, txn_id, discount_kobo, created_at) VALUES (?,?,?,?,?,?)', newId('pu'), code, userId, txnId, discountKobo, now());

/* ---------- Admin ---------- */
export function listPromos() {
  return all('SELECT * FROM promos ORDER BY created_at DESC').map(p => ({
    code: p.code, kind: p.kind, value: p.value, maxDiscount: p.max_discount_kobo ? p.max_discount_kobo / 100 : null, minOrder: (p.min_order_kobo || 0) / 100,
    services: p.services ? JSON.parse(p.services) : null, maxUses: p.max_uses, perUser: p.per_user, startsAt: p.starts_at, endsAt: p.ends_at, active: !!p.active, note: p.note,
    used: usedCount(p.code), discountGiven: get(`SELECT COALESCE(SUM(u.discount_kobo),0) AS s FROM promo_uses u JOIN transactions t ON t.id = u.txn_id WHERE u.code = ? AND t.status IN ('success','pending')`, p.code).s / 100,
    createdAt: p.created_at,
  }));
}
export function savePromo(b) {
  const code = cleanCode(b.code);
  if (!/^[A-Z0-9_-]{3,20}$/.test(code)) throw new HttpError(400, 'Codes are 3–20 letters/numbers (e.g. WELCOME10).', { field: 'code' });
  const kind = b.kind === 'fixed' ? 'fixed' : 'percent';
  const value = Number(b.value);
  if (!(value > 0) || (kind === 'percent' && value > 90) || (kind === 'fixed' && value > 100_000)) throw new HttpError(400, kind === 'percent' ? 'Enter 1 to 90 (%).' : 'Enter an amount up to ₦100,000.', { field: 'value' });
  const num = (v, max) => { if (v === '' || v == null) return null; const n = Math.round(Number(v)); if (!(n >= 0 && n <= max)) throw new HttpError(400, 'Check the limits.', { field: 'limits' }); return n || null; };
  const services = Array.isArray(b.services) && b.services.length ? b.services.filter(s => SERVICES_OK.includes(s)) : null;
  const date = v => (v ? new Date(v).toISOString() : null);
  const row = [kind, value, num(b.maxDiscount, 1_000_000) ? num(b.maxDiscount, 1_000_000) * 100 : null, (num(b.minOrder, 10_000_000) || 0) * 100,
    services ? JSON.stringify(services) : null, num(b.maxUses, 1_000_000), num(b.perUser, 1000), date(b.startsAt), date(b.endsAt), b.active === false ? 0 : 1, String(b.note || '').slice(0, 120)];
  if (get('SELECT 1 FROM promos WHERE code = ?', code)) {
    run(`UPDATE promos SET kind = ?, value = ?, max_discount_kobo = ?, min_order_kobo = ?, services = ?, max_uses = ?, per_user = ?, starts_at = ?, ends_at = ?, active = ?, note = ? WHERE code = ?`, ...row, code);
  } else {
    run(`INSERT INTO promos (kind, value, max_discount_kobo, min_order_kobo, services, max_uses, per_user, starts_at, ends_at, active, note, code, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`, ...row, code, now());
  }
  return code;
}
