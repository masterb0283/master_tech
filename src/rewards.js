// Earn: cashback, referral commission and agent prices.
//  - Cashback: customers (not agents) get a share of each successful purchase as rewards.
//  - Referral commission: the person who referred a customer gets a share of every purchase that customer makes.
//  - Agents pay a one-off fee and then buy at lower prices (instead of earning cashback).
// Rewards collect in users.rewards_kobo and can be moved to the wallet once they reach the minimum.
// Every award is recorded in rewards_ledger with UNIQUE(txn_id, user_id, kind), so it can never be paid twice.
import config from './config.js';
import { all, get, run, tx } from './db.js';
import { SERVICES } from './catalog.js';
import { creditWallet, debitWallet, getUser } from './ledger.js';
import { maybeUnlockGift, maybePayReferralBonus } from './gift.js';
import { HttpError, newId, now, toNaira } from './util.js';
import { notify } from './notify.js';
import { inbox } from './inbox.js';
import { siteById, markupOf, electricityExtraKobo, recordSiteEarning, reverseSiteEarning } from './sites.js';

/* ---------------- Prices ---------------- */
export const isAgent = user => !!user && user.tier === 'agent' && config.rewards.enabled && config.rewards.agent.enabled;

/** Price after the agent discount (data, cable, exam). Customers pay the normal price.
 *  When the provider cost is known, an agent price never goes below cost + ₦1. */
/** A store customer's price: your normal price ± the store's markup, never below what the store owner pays for it.
 *  (Store customers are identified by user.site_id; a visitor who isn't signed in on a store is { site_id }.) */
const storeOwner = user => { const s = user?.site_id ? siteById(user.site_id) : null; const o = s && !s.missing ? getUser(s.owner_id) : null; return o ? { s, o } : null; };
export function agentPrice(user, service, kobo, costKobo = null) {
  const st = storeOwner(user);
  if (st) return Math.max(agentPrice(st.o, service, kobo, costKobo), Math.round(kobo * (1 + markupOf(st.s, service) / 100)));
  if (!isAgent(user)) return kobo;
  const d = config.rewards.agent.discounts[service] || 0;
  const floor = costKobo ? Math.min(kobo, costKobo + 100) : 1;
  return Math.max(floor, Math.round(kobo * (1 - d)));
}
/** What a cable package costs at the supplier (synced packages only), so agent discounts never go below it. */
export const cableCostKobo = (prov, code) => (code && get('SELECT cost_kobo FROM cable_packages WHERE provider = ? AND code = ?', prov, code)?.cost_kobo) || null;
/** Airtime discount: agents get the agent rate (if higher), customers the normal one. */
export function airtimeDiscount(user) {
  const normal = config.fees.airtimeDiscount;
  const st = storeOwner(user);
  if (st) return Math.round((1 - Math.max(1 - airtimeDiscount(st.o), Math.min(1, (1 - normal) * (1 + markupOf(st.s, 'airtime') / 100)))) * 10000) / 10000;
  return isAgent(user) ? Math.max(normal, config.rewards.agent.discounts.airtime || 0) : normal;
}
/** What a customer pays for airtime (kobo): the face value less their discount, but never below what it costs us
 *  (plus minMargin × face value, e.g. 0.01 on small Pairgate top-ups). */
export function airtimePayKobo(user, faceKobo, costKobo, minMargin = 0) {
  const st = storeOwner(user);
  if (st) return Math.min(faceKobo, Math.max(airtimePayKobo(st.o, faceKobo, costKobo, minMargin), Math.round(airtimePayKobo(null, faceKobo, costKobo, minMargin) * (1 + markupOf(st.s, 'airtime') / 100))));
  const pay = Math.round(faceKobo * (1 - airtimeDiscount(user)));
  return costKobo == null ? pay : Math.max(pay, Math.min(faceKobo, costKobo + Math.round(faceKobo * minMargin)));
}
export const electricityFeeKobo = user => { const st = storeOwner(user); if (st) return electricityFeeKobo(st.o) + electricityExtraKobo(st.s); return isAgent(user) && config.rewards.agent.waiveElectricityFee ? 0 : Math.round(config.fees.electricityFee * 100); };

/* ---------------- Awards ---------------- */
function addReward(userId, kind, amountKobo, txnId, note) {
  if (amountKobo <= 0) return false;
  const ins = run(`INSERT OR IGNORE INTO rewards_ledger (id, user_id, kind, amount_kobo, txn_id, note, created_at) VALUES (?,?,?,?,?,?,?)`,
    newId('r'), userId, kind, amountKobo, txnId, note, now());
  if (!ins.changes) return false; // already awarded for this order
  run('UPDATE users SET rewards_kobo = rewards_kobo + ? WHERE id = ?', amountKobo, userId);
  return true;
}

/** First-purchase bonus: a customer's first successful purchase of at least fees.firstBuyMinSpend earns
 *  fees.firstBuyBonus in the wallet, once per customer. Paid as a 'bonus' credit, so it can be spent but not
 *  withdrawn. Agents (who already buy cheaper) don't get it. Must run inside tx(). Returns true if paid. */
export const FIRST_BUY_TITLE = 'First purchase bonus';
export function maybeFirstBuyBonus(buyer, t) {
  const bonus = Math.round((Number(config.fees.firstBuyBonus) || 0) * 100);
  if (bonus <= 0 || !buyer || buyer.status !== 'active' || isAgent(buyer)) return false;
  if (t.total_kobo < Math.round((Number(config.fees.firstBuyMinSpend) || 0) * 100)) return false;
  if (get(`SELECT 1 FROM transactions WHERE user_id = ? AND direction = 'credit' AND service = 'bonus' AND title = ? LIMIT 1`, buyer.id, FIRST_BUY_TITLE)) return false;
  creditWallet(buyer.id, bonus, { service: 'bonus', title: FIRST_BUY_TITLE, fields: [['Reason', `Thank you for your first purchase: ${t.title}`], ['Order', t.ref]] });
  inbox(buyer.id, { title: `🎉 You got a ₦${toNaira(bonus).toLocaleString('en-NG')} bonus!`, body: 'Thank you for your first purchase. Your bonus is in your wallet: use it on your next data, airtime or bill.', link: 'app', kind: 'deposit' });
  return true;
}

/** Cashback for the buyer and commission for their referrer, for one successful purchase. Must run inside tx(). */
export function awardForPurchase(txnId) {
  const r = config.rewards;
  const t = get('SELECT * FROM transactions WHERE id = ?', txnId);
  if (!t || t.status !== 'success' || t.direction !== 'debit' || !SERVICES.includes(t.service)) return;
  const buyer = getUser(t.user_id);
  // A store customer: the store owner earns the margin; your bonuses, cashback and referral rewards don't apply.
  if (buyer.site_id) { recordSiteEarning(t); return; }
  maybeFirstBuyBonus(buyer, t);
  if (buyer.referred_by) {
    maybePayReferralBonus(buyer.id); // the referrer's bonus, once this friend has bought enough
    maybeUnlockGift(buyer.referred_by); // and possibly the referrer's welcome gift
  }
  if (!r.enabled) return;
  // Cashback + commission are paid out of the order's profit: together they never take more than it earned
  // (price − supplier cost, keeping ₦1), so deals and thin-margin plans can never make a loss.
  let room = t.cost_kobo != null ? Math.max(0, t.total_kobo - t.cost_kobo - 100) : Infinity;
  if (!isAgent(buyer) && t.service !== 'sms') { // Bulk SMS margins are too small for cashback
    const k = Math.min(room, Math.floor(t.total_kobo * (r.cashback[t.service] || 0)));
    if (addReward(buyer.id, 'cashback', k, t.id, `${Math.round((r.cashback[t.service] || 0) * 1000) / 10}% on ${t.title}`)) room -= k;
  }
  // Recharge cards earn a fixed small profit per card, so they pay no referral commission.
  if (buyer.referred_by && r.referralCommission > 0 && !['recharge', 'betting', 'sms'].includes(t.service)) {
    const ref = getUser(buyer.referred_by);
    if (ref && ref.status === 'active' && (ref.email_verified_at || ref.phone_verified_at)) {
      const first = buyer.name.split(' ')[0];
      addReward(ref.id, 'commission', Math.min(room, Math.floor(t.total_kobo * r.referralCommission)), t.id, `From ${first}'s purchase`);
    }
  }
}

/** When an order is refunded, take back the cashback and commission it earned. Must run inside tx(). */
export function reverseForTxn(txnId) {
  reverseSiteEarning(txnId); // a store order: the owner's earning is cancelled or taken back
  for (const e of all(`SELECT * FROM rewards_ledger WHERE txn_id = ? AND kind IN ('cashback','commission')`, txnId)) {
    const u = get('SELECT rewards_kobo FROM users WHERE id = ?', e.user_id);
    const take = Math.min(u.rewards_kobo, e.amount_kobo); // what's already been moved to the wallet stays there
    const ins = run(`INSERT OR IGNORE INTO rewards_ledger (id, user_id, kind, amount_kobo, txn_id, note, created_at) VALUES (?,?,?,?,?,?,?)`,
      newId('r'), e.user_id, 'reversal', -take, txnId, `Order refunded (${e.kind})`, now());
    if (ins.changes && take > 0) run('UPDATE users SET rewards_kobo = rewards_kobo - ? WHERE id = ?', take, e.user_id);
  }
}

/* ---------------- Customer actions ---------------- */
/** Moves the whole rewards balance into the wallet. */
export function redeemRewards(user) {
  const min = Math.round(config.rewards.minRedeem * 100);
  return tx(() => {
    const bal = get('SELECT rewards_kobo FROM users WHERE id = ?', user.id).rewards_kobo;
    if (bal < Math.max(1, min)) throw new HttpError(400, `You need at least ₦${config.rewards.minRedeem.toLocaleString()} in rewards to move them to your wallet.`, { code: 'TOO_LITTLE' });
    run('UPDATE users SET rewards_kobo = rewards_kobo - ? WHERE id = ? AND rewards_kobo >= ?', bal, user.id, bal);
    const id = creditWallet(user.id, bal, { service: 'rewards', title: 'Rewards moved to wallet', fields: [['Cashback & commission', `₦${toNaira(bal).toLocaleString()}`]] });
    run(`INSERT INTO rewards_ledger (id, user_id, kind, amount_kobo, txn_id, note, created_at) VALUES (?,?,?,?,?,?,?)`, newId('r'), user.id, 'redeem', -bal, id, 'Moved to wallet', now());
    return toNaira(bal);
  });
}

/** Pays the one-off fee and makes the customer an agent. */
export function upgradeToAgent(user) {
  const a = config.rewards.agent;
  if (!config.rewards.enabled || !a.enabled) throw new HttpError(503, 'Agent accounts are not available right now.', { code: 'SERVICE_OFF' });
  return tx(() => {
    const u = getUser(user.id);
    if (u.tier === 'agent') throw new HttpError(409, 'You’re already an agent.', { code: 'ALREADY_AGENT' });
    if (a.fee > 0) {
      const id = debitWallet(u.id, { amountKobo: Math.round(a.fee * 100), service: 'agent', title: 'Agent account upgrade', fields: [['Plan', 'Agent (one-off fee)']] });
      if (!id) throw new HttpError(402, 'Insufficient wallet balance.', { code: 'INSUFFICIENT', extra: { balance: toNaira(u.wallet_kobo), total: a.fee } });
    }
    run(`UPDATE users SET tier = 'agent' WHERE id = ?`, u.id);
    notify(u.id, 'agentUpgraded', {});
    return getUser(u.id);
  });
}

/* ---------------- Summaries ---------------- */
export function publicRewardsConfig() {
  const r = config.rewards;
  return {
    enabled: r.enabled, cashback: r.cashback, referralCommission: r.referralCommission, minRedeem: r.minRedeem,
    agent: { enabled: r.agent.enabled, fee: r.agent.fee, discounts: r.agent.discounts, waiveElectricityFee: r.agent.waiveElectricityFee },
  };
}

export function rewardsSummary(userId) {
  const sum = kind => get(`SELECT COALESCE(SUM(amount_kobo),0) AS s FROM rewards_ledger WHERE user_id = ? AND kind = ?`, userId, kind).s;
  const u = get('SELECT rewards_kobo, tier FROM users WHERE id = ?', userId);
  return {
    balance: toNaira(u.rewards_kobo), tier: u.tier,
    cashbackEarned: toNaira(sum('cashback')), commissionEarned: toNaira(sum('commission')), movedToWallet: toNaira(-sum('redeem')),
    history: all('SELECT kind, amount_kobo, note, created_at FROM rewards_ledger WHERE user_id = ? ORDER BY created_at DESC LIMIT 40', userId)
      .map(e => ({ kind: e.kind, amount: toNaira(e.amount_kobo), note: e.note, createdAt: e.created_at })),
  };
}

/** Store-wide: rewards customers can still move to their wallets (money you owe), and agent count. */
export function rewardsTotals() {
  return {
    outstanding: toNaira(get('SELECT COALESCE(SUM(rewards_kobo),0) AS s FROM users').s),
    paidToWallets: toNaira(-get(`SELECT COALESCE(SUM(amount_kobo),0) AS s FROM rewards_ledger WHERE kind = 'redeem'`).s),
    agents: get(`SELECT COUNT(*) AS n FROM users WHERE tier = 'agent'`).n,
  };
}
