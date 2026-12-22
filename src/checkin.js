// Daily check-in: customers tap "Check in" once a day and collect points; a streak earns more (default week:
// 1, 1, 3, 1, 1, 1, 10 points, then it starts again). Points are only worth something when they pay: at checkout
// they can take a little off an order (capped per order, never below what the order costs you at the provider + ₦1).
//   - Only customers who bought something recently can collect (stops fake accounts farming points).
//   - Every change is in points_ledger; a check-in is unique per customer per day (Nigeria time), and points spent
//     on an order come back if the order fails or is refunded (once).
import { all, get, run, tx } from './db.js';
import { SERVICES } from './catalog.js';
import { HttpError, newId, now } from './util.js';

export const DEFAULT_CHECKIN = { enabled: true, ladder: [1, 1, 3, 1, 1, 1, 10], pointValue: 1, maxPct: 10, maxNaira: 50, needPurchaseDays: 30 };

export function getCheckinSettings() {
  let saved = {};
  try { saved = JSON.parse(get(`SELECT value FROM settings WHERE key = 'checkin'`)?.value || '{}') || {}; } catch { /* defaults */ }
  return { ...DEFAULT_CHECKIN, ...saved, ladder: Array.isArray(saved.ladder) && saved.ladder.length === 7 ? saved.ladder : DEFAULT_CHECKIN.ladder };
}
export function saveCheckinSettings(b) {
  const bad = (msg, field) => new HttpError(400, msg, { field });
  const num = (v, min, max, field) => { const n = Number(v); if (!(n >= min && n <= max)) throw bad(`Enter ${min} to ${max}.`, field); return n; };
  const ladder = Array.isArray(b.ladder) ? b.ladder.map((v, i) => Math.round(num(v, 0, 1000, `day${i + 1}`))) : null;
  if (!ladder || ladder.length !== 7) throw bad('Enter points for all 7 days.', 'day1');
  const next = {
    enabled: b.enabled !== false, ladder,
    pointValue: Math.round(num(b.pointValue, 0.01, 100, 'pointValue') * 100) / 100,
    maxPct: Math.round(num(b.maxPct, 0, 50, 'maxPct')), maxNaira: Math.round(num(b.maxNaira, 0, 10_000, 'maxNaira')),
    needPurchaseDays: Math.round(num(b.needPurchaseDays, 0, 365, 'needPurchaseDays')),
  };
  run(`INSERT INTO settings (key, value, updated_at) VALUES ('checkin', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`, JSON.stringify(next), now());
  return getCheckinSettings();
}

const lagosDay = (t = Date.now()) => new Date(t + 3600_000).toISOString().slice(0, 10); // Nigeria is UTC+1
const svcList = SERVICES.map(s => `'${s}'`).join(',');
const boughtRecently = (userId, days) => !days || !!get(`SELECT 1 FROM transactions WHERE user_id = ? AND direction = 'debit' AND status = 'success'
  AND service IN (${svcList}) AND created_at >= ? LIMIT 1`, userId, new Date(Date.now() - days * 86_400_000).toISOString());

export function checkinStatus(user) {
  const s = getCheckinSettings();
  const u = get('SELECT points, streak, last_checkin FROM users WHERE id = ?', user.id) || {};
  const today = lagosDay(), yesterday = lagosDay(Date.now() - 86_400_000);
  const checkedToday = u.last_checkin === today;
  const streak = checkedToday || u.last_checkin === yesterday ? u.streak || 0 : 0; // a missed day breaks the streak
  const eligible = boughtRecently(user.id, s.needPurchaseDays);
  return {
    enabled: s.enabled, eligible, checkedToday, streak, ladder: s.ladder, pointValue: s.pointValue,
    dayInWeek: checkedToday ? ((streak - 1) % 7) + 1 : (streak % 7) + 1, // the day of the 7-day ladder you're on (or about to tap)
    nextPoints: s.ladder[streak % 7], // today's tap, or tomorrow's if already checked in
    points: u.points || 0, worth: Math.round((u.points || 0) * s.pointValue * 100) / 100,
    maxPct: s.maxPct, maxNaira: s.maxNaira, needPurchaseDays: s.needPurchaseDays,
  };
}

/** The customer's recent points: check-ins, points used at checkout, and points returned for refunded orders. */
export function pointsHistory(userId, limit = 60) {
  return all(`SELECT p.kind, p.points, p.day, p.created_at, t.title FROM points_ledger p LEFT JOIN transactions t ON t.id = p.txn_id
    WHERE p.user_id = ? ORDER BY p.created_at DESC LIMIT ?`, userId, limit)
    .map(p => ({ kind: p.kind, points: p.points, day: p.day, at: p.created_at, title: p.title || null }));
}

export function doCheckin(user) {
  const s = getCheckinSettings();
  if (!s.enabled) throw new HttpError(400, 'Daily check-in is switched off right now.');
  if (!boughtRecently(user.id, s.needPurchaseDays)) throw new HttpError(400, `Buy anything (data, airtime, bills) to start collecting daily points. Check-in is for customers who bought in the last ${s.needPurchaseDays} days.`, { code: 'NEED_PURCHASE' });
  const today = lagosDay(), yesterday = lagosDay(Date.now() - 86_400_000);
  const earned = tx(() => {
    const u = get('SELECT points, streak, last_checkin FROM users WHERE id = ?', user.id);
    if (u.last_checkin === today) throw new HttpError(409, 'You’ve already checked in today. Come back tomorrow!', { code: 'ALREADY' });
    const streak = u.last_checkin === yesterday ? (u.streak || 0) + 1 : 1;
    const pts = s.ladder[(streak - 1) % 7] || 0;
    run(`INSERT INTO points_ledger (id, user_id, kind, points, day, txn_id, created_at) VALUES (?,?,?,?,?,?,?)`, newId('pt'), user.id, 'checkin', pts, today, null, now());
    run('UPDATE users SET points = points + ?, streak = ?, last_checkin = ? WHERE id = ?', pts, streak, today, user.id);
    return pts;
  });
  return { earned, ...checkinStatus(user) };
}

/** Points the customer can use on this order: { points, discountKobo } or null. */
export function pointsDiscount(user, { amountKobo, feeKobo = 0, costKobo = null }) {
  const s = getCheckinSettings();
  const have = get('SELECT points FROM users WHERE id = ?', user.id)?.points || 0;
  if (!s.enabled || have <= 0 || !(s.pointValue > 0)) return null;
  const per = Math.round(s.pointValue * 100); // kobo per point
  const room = costKobo != null ? amountKobo + feeKobo - costKobo - 100 : amountKobo - 100; // never below cost + ₦1
  const cap = Math.min(have * per, s.maxNaira * 100, Math.floor(amountKobo * s.maxPct / 100), room, amountKobo - 100);
  const points = Math.floor(Math.max(0, cap) / per);
  return points > 0 ? { points, discountKobo: points * per } : null;
}

/** Inside the order's transaction: take the points. Throws if the customer no longer has them. */
export function spendPoints(userId, txnId, points) {
  if (!run('UPDATE users SET points = points - ? WHERE id = ? AND points >= ?', points, userId, points).changes) {
    throw new HttpError(409, 'Your points changed. Please try again.', { code: 'POINTS_CHANGED' });
  }
  run(`INSERT INTO points_ledger (id, user_id, kind, points, day, txn_id, created_at) VALUES (?,?,?,?,?,?,?)`, newId('pt'), userId, 'spend', -points, null, txnId, now());
}

/** The order failed or was refunded: give back the points used on it (once). Call inside the refund's transaction. */
export function returnPointsForTxn(txnId) {
  const spent = get(`SELECT user_id, points FROM points_ledger WHERE txn_id = ? AND kind = 'spend'`, txnId);
  if (!spent) return 0;
  const ins = run(`INSERT OR IGNORE INTO points_ledger (id, user_id, kind, points, day, txn_id, created_at) VALUES (?,?,?,?,?,?,?)`, newId('pt'), spent.user_id, 'return', -spent.points, null, txnId, now());
  if (!ins.changes) return 0;
  run('UPDATE users SET points = points + ? WHERE id = ?', -spent.points, spent.user_id);
  return -spent.points;
}

/** For Admin: today's check-ins, points customers hold, points used this month. */
export function checkinStats() {
  const s = getCheckinSettings(), monthStart = new Date(); monthStart.setDate(1); monthStart.setHours(0, 0, 0, 0);
  const held = get('SELECT COALESCE(SUM(points),0) AS p, COUNT(CASE WHEN points > 0 THEN 1 END) AS n FROM users').p;
  const usedPts = -get(`SELECT COALESCE(SUM(points),0) AS p FROM points_ledger WHERE kind IN ('spend','return') AND created_at >= ?`, monthStart.toISOString()).p;
  return {
    today: get(`SELECT COUNT(*) AS n FROM points_ledger WHERE kind = 'checkin' AND day = ?`, lagosDay()).n,
    week: get(`SELECT COUNT(DISTINCT user_id) AS n FROM points_ledger WHERE kind = 'checkin' AND created_at >= ?`, new Date(Date.now() - 7 * 86_400_000).toISOString()).n,
    heldPoints: held, heldWorth: Math.round(held * s.pointValue * 100) / 100,
    usedPoints: usedPts, usedWorth: Math.round(usedPts * s.pointValue * 100) / 100,
  };
}

/** What a customer saved with points since a date (kobo, at today's point value). */
export const pointsSavedKobo = (userId, sinceIso) => {
  const s = getCheckinSettings();
  const p = -get(`SELECT COALESCE(SUM(points),0) AS p FROM points_ledger WHERE user_id = ? AND kind IN ('spend','return') AND created_at >= ?`, userId, sinceIso).p;
  return Math.round(p * s.pointValue * 100);
};

