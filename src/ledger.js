// Wallet ledger helpers and public (API-safe) shapes.
import { get, all, run } from './db.js';
import { newId, newRef, now, toNaira } from './util.js';
import { giftStatus } from './gift.js';
import config from './config.js';
import { publicDva } from './dva.js';

const SUPPLIER_NAMES = {
  pairgate: 'Pairgate', husmodata: 'Husmodata', clubkonnect: 'ClubKonnect', mock: 'Demo (simulated)', demo: 'Demo (simulated)',
  gsubz: 'Gsubz', datagift: 'Datagift', vtuagent: 'VTUAgent', airtimenigeria: 'AirtimeNigeria', fivesim: '5SIM', peyflex: 'Peyflex', bigisub: 'BigiSub', sizzle: 'Sizzle',
};
const supplierLabel = via => SUPPLIER_NAMES[via] || (/^gsubz-/.test(via) ? 'Gsubz' : via);
// Services your main VTU supplier delivers. Others (virtual numbers, boosts, accounts…) have their own supplier, so
// an order of theirs with no record is never guessed to be the main supplier's.
const MAIN_SERVICES = new Set(['data', 'airtime', 'cable', 'electricity', 'exam', 'recharge', 'betting']);
/** Who delivered this order (admin only), or null when it isn't known. */
function supplierOf(t, { guess = false } = {}) {
  const via = get('SELECT provider FROM provider_orders WHERE ref = ?', t.ref)?.provider
    || (t.service === 'otp' ? get('SELECT supplier FROM otp_orders WHERE ref = ?', t.ref)?.supplier : null)
    || (t.service === 'boost' ? get('SELECT supplier FROM boost_orders WHERE ref = ?', t.ref)?.supplier : null)
    || (t.service === 'accounts' ? 'sizzle' : null)
    || (guess && MAIN_SERVICES.has(t.service) ? config.provider : null);
  return via ? supplierLabel(via) : null;
}

export const getUser = id => get('SELECT * FROM users WHERE id = ?', id);
export const getTxn = id => get('SELECT * FROM transactions WHERE id = ?', id);

export function publicUser(u) {
  if (!u) return null;
  return {
    id: u.id, name: u.name, email: u.email, phone: u.phone, role: u.role, status: u.status,
    wallet: toNaira(u.wallet_kobo), referralCode: u.referral_code, accountNumber: u.account_number, bank: publicDva(u),
    hasPin: !!u.pin_hash, passkeys: get('SELECT COUNT(*) AS n FROM passkeys WHERE user_id = ?', u.id)?.n || 0, createdAt: u.created_at, emailVerified: !!(u.email_verified_at || u.phone_verified_at), emailConfirmed: !!u.email_verified_at, phoneVerified: !!u.phone_verified_at,
    tier: u.tier || 'customer', rewards: toNaira(u.rewards_kobo || 0), points: u.points || 0, gift: giftStatus(u), emailReceipts: u.email_receipts !== 0, emailReminders: u.email_reminders !== 0, dailyNotice: u.daily_notice !== 0,
    unread: get('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL', u.id).n,
    telegram: !!get('SELECT 1 AS x FROM tg_links WHERE user_id = ?', u.id),
    investing: !!get(`SELECT 1 AS x FROM savings WHERE user_id = ? AND status = 'active' LIMIT 1`, u.id), // keeps Invest & Earn in reach while new plans are paused
    avatar: u.avatar_at ? `/api/avatar/${u.id}?v=${encodeURIComponent(u.avatar_at)}` : null,
    beneficiaries: all('SELECT id, kind, number, network, provider, extra, label FROM beneficiaries WHERE user_id = ? ORDER BY created_at DESC', u.id),
  };
}

export function publicTxn(t, { withUser = false } = {}) {
  if (!t) return null;
  const out = {
    id: t.id, ref: t.ref, service: t.service, title: t.title,
    amount: toNaira(t.amount_kobo), fee: toNaira(t.fee_kobo), total: toNaira(t.total_kobo),
    direction: t.direction, status: t.status,
    fields: JSON.parse(t.fields || '[]'), secret: t.secret ? JSON.parse(t.secret) : null,
    again: t.again, balanceBefore: toNaira(t.balance_before_kobo), balanceAfter: toNaira(t.balance_after_kobo),
    createdAt: t.created_at,
  };
  if (withUser) {
    out.userId = t.user_id;
    out.userName = t.user_name ?? get('SELECT name FROM users WHERE id = ?', t.user_id)?.name ?? 'Deleted user';
    // Admin only: which supplier delivered a purchase, what it cost there and what you made (never shown to customers).
    if (t.direction === 'debit' && ((t.status === 'success' && t.cost_kobo != null) || t.status === 'pending')) {
      const sup = supplierOf(t, { guess: t.status === 'success' });
      if (sup) out.supplier = sup;
      if (t.cost_kobo != null) { out.cost = toNaira(t.cost_kobo); out.profit = toNaira(t.total_kobo - t.cost_kobo); }
    }
    if (t.status === 'failed' && t.direction === 'debit') {
      out.failReason = (out.fields.find(([k]) => k === 'Reason') || [])[1] || null;
      out.failError = t.fail_error || null;
      const sup = supplierOf(t);
      if (sup) out.supplier = sup;
    }
  }
  return out;
}

/** Credit a wallet and record it. Must be called inside tx(). */
export function creditWallet(userId, amountKobo, { service, title, fields = [], providerRef = null }) {
  const u = get('SELECT wallet_kobo FROM users WHERE id = ?', userId);
  const after = u.wallet_kobo + amountKobo;
  run('UPDATE users SET wallet_kobo = ? WHERE id = ?', after, userId);
  const id = newId('t');
  run(`INSERT INTO transactions (id, ref, user_id, service, title, amount_kobo, fee_kobo, total_kobo, direction, status, fields,
         balance_before_kobo, balance_after_kobo, provider_ref, created_at)
       VALUES (?,?,?,?,?,?,0,?,'credit','success',?,?,?,?,?)`,
    id, newRef(), userId, service, title, amountKobo, amountKobo, JSON.stringify(fields), u.wallet_kobo, after, providerRef, now());
  return id;
}

/** Debit a wallet and record it. Must be called inside tx(). Returns null if balance is too low. */
export function debitWallet(userId, { amountKobo, feeKobo = 0, service, title, fields = [], again = null, status = 'success' }) {
  const total = amountKobo + feeKobo;
  // Last line of defence: a debit can never add money or move part of a kobo, whatever discount went before it.
  if (!Number.isInteger(amountKobo) || !Number.isInteger(feeKobo) || amountKobo < 0 || feeKobo < 0) throw new Error(`Refused debit: bad amount ${amountKobo}+${feeKobo}`);
  const u = get('SELECT wallet_kobo FROM users WHERE id = ?', userId);
  if (u.wallet_kobo < total) return null;
  const after = u.wallet_kobo - total;
  run('UPDATE users SET wallet_kobo = ? WHERE id = ?', after, userId);
  const id = newId('t');
  run(`INSERT INTO transactions (id, ref, user_id, service, title, amount_kobo, fee_kobo, total_kobo, direction, status, fields, again,
         balance_before_kobo, balance_after_kobo, created_at)
       VALUES (?,?,?,?,?,?,?,?,'debit',?,?,?,?,?,?)`,
    id, newRef(), userId, service, title, amountKobo, feeKobo, total, status, JSON.stringify(fields), again, u.wallet_kobo, after, now());
  return id;
}
