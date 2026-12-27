// Loan eligibility and Save & Earn (savings that pay a fixed profit at the end of the period).
import { all, get, run, tx } from './db.js';
import { SERVICES } from './catalog.js';
import { creditWallet, debitWallet, getUser } from './ledger.js';
import { HttpError, newId, newRef, now, toNaira } from './util.js';
import config from './config.js';
import { notify } from './notify.js';

/* ---------------- Loans ----------------
   PRIVATE business rules: customers only ever see whether they qualify, never how amounts are worked out.
   Eligible after 3 months of consistent use: at least one successful purchase in EACH of the last 3 full calendar
   months (e.g. in December: September, October and November). The loan (data or airtime) is worth up to 10% of
   everything they have spent so far. */
export const LOAN = { months: 3, share: 0.10 };
const svcList = SERVICES.map(s => `'${s}'`).join(',');

/** Full details, for admins (and the eligibility flag for customers). Months use Nigerian time. */
export function loanStatus(userId) {
  const spentKobo = get(`SELECT COALESCE(SUM(total_kobo),0) AS s FROM transactions
                         WHERE user_id = ? AND direction = 'debit' AND status = 'success' AND service IN (${svcList})`, userId).s;
  const thisMonth = new Date(); thisMonth.setHours(0, 0, 0, 0); thisMonth.setDate(1);
  const months = [];
  for (let i = LOAN.months; i >= 1; i--) { // oldest first
    const start = new Date(thisMonth); start.setMonth(start.getMonth() - i);
    const end = new Date(thisMonth); end.setMonth(end.getMonth() - i + 1);
    const n = get(`SELECT COUNT(*) AS n FROM transactions WHERE user_id = ? AND direction = 'debit' AND status = 'success'
                   AND service IN (${svcList}) AND created_at >= ? AND created_at < ?`, userId, start.toISOString(), end.toISOString()).n;
    months.push({ month: start.toLocaleDateString('en-NG', { month: 'long', year: 'numeric' }), purchases: n, active: n > 0 });
  }
  const loanLimit = Math.floor(toNaira(spentKobo) * LOAN.share);
  return { months, totalSpent: toNaira(spentKobo), share: LOAN.share, loanLimit, eligible: months.every(m => m.active) && loanLimit > 0 };
}

/* ---------------- Save & Earn ----------------
   The customer moves money from the wallet into a savings plan for a fixed number of days. The profit is fixed when
   the plan starts (amount × the plan's rate). When the period ends, amount + profit goes back to the wallet
   automatically. Withdrawing early (if allowed) returns only the amount. Every status change is a conditional
   UPDATE inside a transaction, so a plan can never be paid out twice. */
const DAY = 86_400_000;
const savingsLabel = days => (days % 365 === 0 ? `${days / 365} year${days === 365 ? '' : 's'}` : days % 30 === 0 ? `${days / 30} month${days === 30 ? '' : 's'}` : `${days} days`);

export function publicSavingsConfig() {
  const s = config.savings;
  return {
    enabled: s.enabled, minAmount: s.minAmount, maxAmount: s.maxAmount, allowEarlyWithdrawal: s.allowEarlyWithdrawal,
    plans: s.plans.map(p => ({ days: p.days, rate: p.rate, label: savingsLabel(p.days) })),
  };
}

export function publicSaving(s) {
  if (!s) return null;
  return {
    id: s.id, ref: s.ref, amount: toNaira(s.amount_kobo), days: s.days, label: savingsLabel(s.days), rate: s.rate,
    interest: toNaira(s.interest_kobo), total: toNaira(s.amount_kobo + s.interest_kobo), status: s.status,
    payout: s.payout_kobo == null ? null : toNaira(s.payout_kobo), createdAt: s.created_at, maturesAt: s.matures_at, closedAt: s.closed_at,
  };
}

/** Version of the Invest & Earn terms; customers must accept the current one before starting a plan. */
export const INVEST_TERMS_VERSION = '2026-11-30';
export function investTermsAccepted(userId) {
  const u = get('SELECT invest_terms_at, invest_terms_version FROM users WHERE id = ?', userId);
  return !!u?.invest_terms_at && u.invest_terms_version === INVEST_TERMS_VERSION;
}
export function acceptInvestTerms(userId) {
  run('UPDATE users SET invest_terms_at = ?, invest_terms_version = ? WHERE id = ?', now(), INVEST_TERMS_VERSION, userId);
}

export function savingsSummary(userId) {
  const r = get(`SELECT COUNT(*) AS n, COALESCE(SUM(amount_kobo),0) AS a, COALESCE(SUM(interest_kobo),0) AS i FROM savings WHERE user_id = ? AND status = 'active'`, userId);
  const earned = get(`SELECT COALESCE(SUM(interest_kobo),0) AS e FROM savings WHERE user_id = ? AND status = 'paid'`, userId).e;
  const next = get(`SELECT matures_at, amount_kobo + interest_kobo AS due FROM savings WHERE user_id = ? AND status = 'active' ORDER BY matures_at LIMIT 1`, userId);
  const ever = get(`SELECT COUNT(*) AS n, COALESCE(SUM(amount_kobo),0) AS a FROM savings WHERE user_id = ?`, userId);
  const back = get(`SELECT COALESCE(SUM(payout_kobo),0) AS p FROM savings WHERE user_id = ? AND status IN ('paid','withdrawn')`, userId).p;
  return {
    active: r.n, saved: toNaira(r.a), pendingProfit: toNaira(r.i), earned: toNaira(earned),
    totalPlans: ever.n, investedEver: toNaira(ever.a), paidBack: toNaira(back),
    nextPayout: next ? { at: next.matures_at, amount: toNaira(next.due) } : null,
  };
}

/** Checks a new plan's amount and period; returns the matching plan. */
export function checkSavingInput(amountNaira, days) {
  const cfg = config.savings;
  if (!cfg.enabled) throw new HttpError(503, 'New Invest & Earn plans are paused right now. Plans already running still pay out on their date.', { code: 'SERVICE_OFF' });
  const plan = cfg.plans.find(p => p.days === days);
  if (!plan) throw new HttpError(400, 'Choose a savings period.', { field: 'days', code: 'VALIDATION' });
  if (!(amountNaira >= cfg.minAmount && amountNaira <= cfg.maxAmount)) {
    throw new HttpError(400, `Save from ₦${cfg.minAmount.toLocaleString()} to ₦${cfg.maxAmount.toLocaleString()}.`, { field: 'amount', code: 'VALIDATION' });
  }
  return plan;
}

export function createSaving(user, { amountNaira, days }) {
  const plan = checkSavingInput(amountNaira, days);
  const amountKobo = Math.round(amountNaira * 100);
  const interestKobo = Math.floor(amountKobo * plan.rate);
  const start = new Date(), matures = new Date(start.getTime() + days * DAY);
  const id = newId('sv');
  tx(() => {
    const t = debitWallet(user.id, {
      amountKobo, service: 'savings', title: `Saved for ${savingsLabel(days)}`,
      fields: [['Period', savingsLabel(days)], ['Profit', `₦${toNaira(interestKobo).toLocaleString()} (${Math.round(plan.rate * 1000) / 10}%)`],
        ['Pays back', `₦${toNaira(amountKobo + interestKobo).toLocaleString()} on ${matures.toLocaleDateString('en-NG', { day: 'numeric', month: 'short', year: 'numeric' })}`]],
    });
    if (!t) throw new HttpError(402, 'Insufficient wallet balance.', { code: 'INSUFFICIENT', extra: { balance: toNaira(getUser(user.id).wallet_kobo), total: amountNaira } });
    run(`INSERT INTO savings (id, ref, user_id, amount_kobo, days, rate, interest_kobo, status, created_at, matures_at) VALUES (?,?,?,?,?,?,?,'active',?,?)`,
      id, newRef(), user.id, amountKobo, days, plan.rate, interestKobo, start.toISOString(), matures.toISOString());
  });
  const saved = get('SELECT * FROM savings WHERE id = ?', id);
  notify(user.id, 'investStarted', { amount: amountKobo / 100, period: savingsLabel(days), profit: interestKobo / 100, total: (amountKobo + interestKobo) / 100,
    ends: matures.toLocaleDateString('en-NG', { day: 'numeric', month: 'short', year: 'numeric' }), ref: saved.ref });
  return saved;
}

/** Pays out every plan whose period has ended (for one customer, or everyone). Safe to call any time. */
export function payMaturedSavings(userId = null) {
  const due = all(`SELECT * FROM savings WHERE status = 'active' AND matures_at <= ? ${userId ? 'AND user_id = ?' : ''}`, ...[now(), ...(userId ? [userId] : [])]);
  let paid = 0;
  for (const s of due) {
    tx(() => {
      const total = s.amount_kobo + s.interest_kobo;
      if (!run(`UPDATE savings SET status = 'paid', payout_kobo = ?, closed_at = ? WHERE id = ? AND status = 'active'`, total, now(), s.id).changes) return;
      creditWallet(s.user_id, total, {
        service: 'savings', title: `Savings matured · ${savingsLabel(s.days)}`,
        fields: [['Amount saved', `₦${toNaira(s.amount_kobo).toLocaleString()}`], ['Profit', `₦${toNaira(s.interest_kobo).toLocaleString()}`], ['Savings ref', s.ref]],
      });
      paid++;
      notify(s.user_id, 'investMatured', { total: total / 100, amount: s.amount_kobo / 100, profit: s.interest_kobo / 100, period: savingsLabel(s.days), ref: s.ref });
    });
  }
  return paid;
}

/** Early withdrawal: the amount goes back to the wallet without the profit. */
export function withdrawSaving(user, id) {
  if (!config.savings.allowEarlyWithdrawal) throw new HttpError(403, 'Savings can’t be withdrawn before the end of the period.', { code: 'LOCKED' });
  payMaturedSavings(user.id); // if it has just matured, pay it in full instead
  let result = null;
  tx(() => {
    const s = get('SELECT * FROM savings WHERE id = ? AND user_id = ?', id, user.id);
    if (!s) throw new HttpError(404, 'Savings plan not found.');
    if (s.status !== 'active') throw new HttpError(400, s.status === 'paid' ? 'This plan has already matured and been paid to your wallet.' : 'This plan has already been withdrawn.', { code: 'CLOSED' });
    if (!run(`UPDATE savings SET status = 'withdrawn', payout_kobo = ?, closed_at = ? WHERE id = ? AND status = 'active'`, s.amount_kobo, now(), s.id).changes) {
      throw new HttpError(409, 'This plan has just changed. Please refresh.');
    }
    creditWallet(user.id, s.amount_kobo, {
      service: 'savings', title: `Savings withdrawn early · ${savingsLabel(s.days)}`,
      fields: [['Amount returned', `₦${toNaira(s.amount_kobo).toLocaleString()}`], ['Profit forfeited', `₦${toNaira(s.interest_kobo).toLocaleString()}`], ['Savings ref', s.ref]],
    });
    result = get('SELECT * FROM savings WHERE id = ?', s.id);
  });
  notify(user.id, 'investWithdrawn', { amount: result.amount_kobo / 100, ref: result.ref });
  return result;
}

/** Store-wide totals for admins: money held and profit owed. */
export function savingsTotals() {
  const a = get(`SELECT COUNT(*) AS n, COALESCE(SUM(amount_kobo),0) AS a, COALESCE(SUM(interest_kobo),0) AS i FROM savings WHERE status = 'active'`);
  const p = get(`SELECT COALESCE(SUM(interest_kobo),0) AS i FROM savings WHERE status = 'paid'`).i;
  return { activePlans: a.n, held: toNaira(a.a), profitOwed: toNaira(a.i), profitPaid: toNaira(p) };
}

/* Emergency data was retired: return any money still set aside to the customer's wallet. */
export function refundRetiredReserves() {
  let rows = [];
  try { rows = all('SELECT * FROM data_reserves'); } catch { return; }
  for (const r of rows) {
    tx(() => {
      if (!run('UPDATE users SET reserve_kobo = reserve_kobo - ? WHERE id = ? AND reserve_kobo >= ?', r.amount_kobo, r.user_id, r.amount_kobo).changes) return;
      run('DELETE FROM data_reserves WHERE user_id = ?', r.user_id);
      creditWallet(r.user_id, r.amount_kobo, { service: 'reserve', title: 'Emergency data ended · returned to wallet', fields: [['Bundle', r.label]] });
    });
  }
}
refundRetiredReserves();

// Pay matured savings on start-up and every 5 minutes.
payMaturedSavings();
setInterval(() => { try { payMaturedSavings(); } catch (err) { console.error('[savings]', err.message); } }, 5 * 60_000).unref();
