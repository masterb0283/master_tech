// Welcome gift: given on email verification but LOCKED (users.gift_locked_kobo) until the customer has referred
// enough friends who each bought at least the minimum on the app. Then it moves into their wallet once.
// Settings: fees.welcomeBonus (₦), fees.welcomeReferrals (friends needed), fees.welcomeMinSpend (₦ each friend must spend).
import config from './config.js';
import { get, run } from './db.js';
import { SERVICES } from './catalog.js';
import { creditWallet } from './ledger.js';
import { notify } from './notify.js';

const svcList = SERVICES.map(s => `'${s}'`).join(',');

/** How many of this customer's referred friends have bought at least the minimum (successful purchases). */
export function qualifiedReferrals(userId) {
  return get(`SELECT COUNT(*) AS n FROM (
      SELECT u.id FROM users u JOIN transactions t ON t.user_id = u.id
      WHERE u.referred_by = ? AND u.status = 'active' AND u.email_verified_at IS NOT NULL
        AND t.direction = 'debit' AND t.status = 'success' AND t.service IN (${svcList})
      GROUP BY u.id HAVING SUM(t.total_kobo) >= ?)`, userId, Math.round(config.fees.welcomeMinSpend * 100)).n;
}

/** For the app: whether the gift is still locked, and progress towards unlocking it. */
export function giftStatus(u) {
  if (!u?.gift_locked_kobo) return null;
  return { locked: true, amount: u.gift_locked_kobo / 100, friends: Math.min(qualifiedReferrals(u.id), config.fees.welcomeReferrals), needed: config.fees.welcomeReferrals, minSpend: config.fees.welcomeMinSpend };
}

/** Pays the referrer's bonus once, when this friend's successful purchases reach the minimum. Must run inside tx(). */
export function maybePayReferralBonus(buyerId) {
  const u = get('SELECT id, name, referred_by, ref_bonus_paid FROM users WHERE id = ?', buyerId);
  if (!u?.referred_by || u.ref_bonus_paid || !(config.fees.referralBonus > 0)) return false;
  const spent = get(`SELECT COALESCE(SUM(total_kobo),0) AS s FROM transactions WHERE user_id = ? AND direction = 'debit' AND status = 'success' AND service IN (${svcList})`, u.id).s;
  if (spent < Math.round(config.fees.referralMinSpend * 100)) return false;
  if (!run('UPDATE users SET ref_bonus_paid = 1 WHERE id = ? AND ref_bonus_paid = 0', u.id).changes) return false;
  const referrer = get('SELECT id, status FROM users WHERE id = ?', u.referred_by);
  if (!referrer || referrer.status !== 'active') return false;
  const first = String(u.name).split(' ')[0];
  creditWallet(referrer.id, Math.round(config.fees.referralBonus * 100), { service: 'referral', title: `Referral bonus · ${first}`, fields: [['Referred user', first], ['Reason', 'Your friend made their first purchases']] });
  notify(referrer.id, 'referralBonus', { amount: config.fees.referralBonus, friend: first });
  return true;
}

/** Moves the locked gift into the wallet once enough friends qualify. Must run inside tx(). Returns true if paid. */
export function maybeUnlockGift(userId) {
  const u = get('SELECT id, gift_locked_kobo, status FROM users WHERE id = ?', userId);
  if (!u?.gift_locked_kobo || u.status !== 'active') return false;
  if (qualifiedReferrals(userId) < config.fees.welcomeReferrals) return false;
  const amount = u.gift_locked_kobo;
  if (!run('UPDATE users SET gift_locked_kobo = 0 WHERE id = ? AND gift_locked_kobo = ?', userId, amount).changes) return false;
  creditWallet(userId, amount, { service: 'bonus', title: 'Welcome gift unlocked', fields: [['Reason', `${config.fees.welcomeReferrals} friends you referred are now buying on the app`]] });
  notify(userId, 'giftUnlocked', { amount: amount / 100 });
  return true;
}
