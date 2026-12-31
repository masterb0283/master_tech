// Withdraw to bank: customers cash out their wallet to their own bank account. The money (plus a small fee) is set
// aside at once. Safe ones are paid at once through Paystack when automatic payouts are on (src/withdrawPay.js);
// the rest wait in Admin › Withdrawals: Pay with Paystack, or pay from the bank and mark it paid, or reject (full refund).
// With Paystack connected, the account name is looked up automatically and compared with the customer's name.
// Money deposited in the last WITHDRAW_HOLD_HOURS can't be withdrawn yet (stops "stolen card → cash out" fraud).
import { Router } from 'express';
import config from '../config.js';
import { all, get, run, tx } from '../db.js';
import { requireAuth, requireVerified, rateLimit } from '../security.js';
import { debitWallet, getUser, publicUser } from '../ledger.js';
import { checkPin } from './services.js';
import { paystackEnabled, paystackBanks, resolveAccount } from '../paystack.js';
import { BANKS, SERVICES } from '../catalog.js';
import { inbox } from '../inbox.js';
import { FIRST_BUY_TITLE } from '../rewards.js';
import { tgAlert } from '../telegram.js';
import { withdrawLimits, raiseHint } from '../idLimits.js';
import { lagosDayStart } from './transfer.js';
import { mailNotice } from '../mailer.js';
import { allowManualTransfers, approvalUrl, lastApproval, manualTransfersUntil, assertManualAllowed, autoPayReady, instantBlock, markWithdrawalPaid, payWithdrawal, paystackBalanceKobo, refundWithdrawal, withdrawFeeKobo } from '../withdrawPay.js';
import { HttpError, bad, newId, newRef, now, parseAmount, toKobo, toNaira } from '../util.js';

const router = Router();
router.use(['/withdraw', '/withdrawals'], requireAuth);
const limit = rateLimit({ name: 'withdraw', windowMs: 15 * 60_000, max: 20 });

const words = s => String(s || '').toUpperCase().replace(/[^A-Z\s]/g, ' ').split(/\s+/).filter(w => w.length > 1);
/** True when at least two of the customer's names (or their only name) appear in the bank account name. */
export const nameMatches = (profile, account) => { const a = new Set(words(account)), p = words(profile); return p.filter(w => a.has(w)).length >= Math.min(2, p.length); };

/** A first and last name on the profile: with one name, almost any bank account would "match". */
export const hasFullName = name => words(name).length >= 2;
const nameRequired = () => new HttpError(409, 'Add your full name (first name and surname, as on your bank account) before you withdraw.', { code: 'NAME_REQUIRED', field: 'name' });

/** What the customer can withdraw now (wallet minus very recent deposits). */
export function withdrawable(userId) {
  const u = getUser(userId);
  const since = new Date(Date.now() - config.withdraw.holdHours * 3600_000).toISOString();
  const recent = get(`SELECT COALESCE(SUM(total_kobo),0) AS s FROM transactions WHERE user_id = ? AND direction = 'credit' AND service IN ('funding','transfer') AND status = 'success' AND created_at >= ?`, userId, since).s;
  // Bonuses (welcome gift, referral bonus, cashback/commission) are for spending, not cashing out. They count as
  // used once the customer has spent at least that much on purchases.
  // The first purchase bonus is earned BY spending, so only purchases made after it was paid use it up.
  const svcList = SERVICES.map(s => `'${s}'`).join(',');
  const first = get(`SELECT total_kobo, created_at FROM transactions WHERE user_id = ? AND direction = 'credit' AND service = 'bonus' AND title = ? ORDER BY created_at LIMIT 1`, userId, FIRST_BUY_TITLE);
  const bonus = get(`SELECT COALESCE(SUM(total_kobo),0) AS s FROM transactions WHERE user_id = ? AND direction = 'credit' AND service IN ('bonus','referral','rewards')`, userId).s - (first?.total_kobo || 0);
  const spent = get(`SELECT COALESCE(SUM(total_kobo),0) AS s FROM transactions WHERE user_id = ? AND direction = 'debit' AND status = 'success' AND service IN (${svcList})`, userId).s;
  const firstLeft = first ? Math.max(0, first.total_kobo - get(`SELECT COALESCE(SUM(total_kobo),0) AS s FROM transactions WHERE user_id = ? AND direction = 'debit' AND status = 'success' AND service IN (${svcList}) AND created_at > ?`, userId, first.created_at).s) : 0;
  return Math.max(0, u.wallet_kobo - recent - Math.max(0, bonus - spent) - firstLeft);
}

export const publicWithdrawal = (w, admin = false) => w && ({
  id: w.id, ref: w.ref, amount: toNaira(w.amount_kobo), fee: toNaira(w.fee_kobo), bankName: w.bank_name, accountNumber: w.account_number, accountName: w.account_name,
  nameMatch: !!w.name_match, status: w.status, note: w.note, paidRef: w.paid_ref, createdAt: w.created_at, reviewedAt: w.reviewed_at,
  sending: w.status === 'pending' && ['sending', 'sent'].includes(w.payout_state),
  ...(admin ? { payoutState: w.payout_state || null, payoutError: w.payout_error || null, viaPaystack: !!w.payout_state, canPaystack: !!w.bank_code, instantBlock: w.status === 'pending' ? instantBlock(w) : null, userId: w.user_id, userName: w.user_name, userEmail: w.user_email, userPhone: w.user_phone } : {}),
});

const publicSettings = u => { const c = config.withdraw, l = withdrawLimits(u); return { enabled: c.enabled, fee: c.fee, feePercent: c.feePercent, feeCap: c.feeCap, min: c.min, max: l.max, daily: l.daily, idChecked: l.checked, lowerLimit: l.daily < c.daily, holdHours: c.holdHours, instant: autoPayReady(), instantMax: c.instantMax }; };

router.get('/withdraw/info', async (req, res) => {
  let banks;
  try { banks = paystackEnabled() ? await paystackBanks() : null; } catch { banks = null; }
  res.json({
    settings: publicSettings(req.user), lookup: !!banks, needsFullName: !hasFullName(req.user.name),
    banks: banks || BANKS.map(name => ({ name, code: null })),
    available: toNaira(withdrawable(req.user.id)),
    history: all('SELECT * FROM withdrawals WHERE user_id = ? ORDER BY created_at DESC LIMIT 20', req.user.id).map(w => publicWithdrawal(w)),
  });
});

/** Looks up the account holder's name (Paystack). */
router.post('/withdraw/resolve', limit, async (req, res) => {
  const { bankCode, accountNumber } = req.body || {};
  if (!/^\d{10}$/.test(String(accountNumber || ''))) throw bad('Account numbers are 10 digits.', 'accountNumber');
  if (!paystackEnabled() || !bankCode) throw new HttpError(400, 'Type the account name instead.', { code: 'NO_LOOKUP' });
  const name = await resolveAccount(String(accountNumber), String(bankCode)).catch(() => null);
  if (!name) throw new HttpError(404, 'We couldn’t find that account. Check the number and bank.', { field: 'accountNumber' });
  res.json({ accountName: name, match: nameMatches(req.user.name, name) });
});

router.post('/withdraw', limit, requireVerified, async (req, res) => {
  const c = { ...config.withdraw, ...withdrawLimits(get('SELECT id_checked_at FROM users WHERE id = ?', req.user.id)) }, b = req.body || {};
  if (!c.enabled) throw new HttpError(503, 'Withdrawals are paused right now.', { code: 'SERVICE_OFF' });
  if (!hasFullName(req.user.name)) throw nameRequired();
  const amount = parseAmount(b.amount);
  if (!(amount >= c.min && amount <= c.max)) throw bad(`Withdraw from ₦${c.min.toLocaleString()} to ₦${c.max.toLocaleString()} at a time.${c.max < config.withdraw.max ? raiseHint({}) : ''}`, 'amount');
  const accountNumber = String(b.accountNumber || '').trim();
  if (!/^\d{10}$/.test(accountNumber)) throw bad('Account numbers are 10 digits.', 'accountNumber');
  let bankName, bankCode = null, accountName;
  if (paystackEnabled() && b.bankCode) {
    const banks = await paystackBanks();
    const bank = banks.find(x => x.code === String(b.bankCode));
    if (!bank) throw bad('Choose your bank.', 'bank');
    bankName = bank.name; bankCode = bank.code;
    accountName = await resolveAccount(accountNumber, bankCode).catch(() => null);
    if (!accountName) throw new HttpError(404, 'We couldn’t find that account. Check the number and bank.', { field: 'accountNumber' });
  } else {
    bankName = String(b.bankName || '').trim();
    if (!BANKS.includes(bankName)) throw bad('Choose your bank.', 'bank');
    accountName = String(b.accountName || '').trim().slice(0, 80);
    if (accountName.length < 3) throw bad('Enter the account name exactly as your bank shows it.', 'accountName');
  }
  const kobo = toKobo(amount), fee = withdrawFeeKobo(kobo);
  const dayStart = new Date(lagosDayStart()); // midnight in Lagos, as for sending money
  const today = get(`SELECT COALESCE(SUM(amount_kobo),0) AS s FROM withdrawals WHERE user_id = ? AND status <> 'rejected' AND created_at >= ?`, req.user.id, dayStart.toISOString()).s;
  if (today + kobo > toKobo(c.daily)) throw new HttpError(400, `You can withdraw up to ₦${c.daily.toLocaleString()} a day.${c.checked ? '' : raiseHint({})}`, { field: 'amount', code: 'DAILY_LIMIT' });
  if (kobo + fee > withdrawable(req.user.id)) {
    const avail = Math.max(0, withdrawable(req.user.id) - fee);
    throw new HttpError(400, `You can withdraw up to ₦${toNaira(avail).toLocaleString()} right now${avail < getUser(req.user.id).wallet_kobo - fee ? ` (money added in the last ${c.holdHours} hours can be withdrawn after that, and bonuses can only be spent)` : ''}.`, { field: 'amount', code: 'TOO_MUCH' });
  }
  await checkPin(req.user, b.pin);
  const match = nameMatches(req.user.name, accountName);
  const ref = newRef();
  const id = tx(() => {
    // Checked again inside the transaction: two requests sent at the same moment can't both pass the checks above.
    const todayNow = get(`SELECT COALESCE(SUM(amount_kobo),0) AS s FROM withdrawals WHERE user_id = ? AND status <> 'rejected' AND created_at >= ?`, req.user.id, dayStart.toISOString()).s;
    if (todayNow + kobo > toKobo(c.daily)) throw new HttpError(400, `You can withdraw up to ₦${c.daily.toLocaleString()} a day.`, { field: 'amount', code: 'DAILY_LIMIT' });
    if (kobo + fee > withdrawable(req.user.id)) throw new HttpError(400, 'You can’t withdraw that much right now.', { field: 'amount', code: 'TOO_MUCH' });
    const t = debitWallet(req.user.id, { amountKobo: kobo, feeKobo: fee, service: 'withdrawal', title: `Withdrawal to ${bankName}`, status: 'pending',
      fields: [['Bank', bankName], ['Account', `${accountNumber} · ${accountName}`], ['Note', 'Waiting for payout']] });
    if (!t) return null;
    const wid = newId('wd');
    run(`INSERT INTO withdrawals (id, ref, user_id, amount_kobo, fee_kobo, bank_code, bank_name, account_number, account_name, name_match, status, txn_id, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,'pending',?,?)`,
      wid, ref, req.user.id, kobo, fee, bankCode, bankName, accountNumber, accountName, match ? 1 : 0, t, now());
    return wid;
  });
  if (!id) throw new HttpError(402, 'Insufficient wallet balance.', { code: 'INSUFFICIENT' });
  const label = `₦${amount.toLocaleString('en-NG')} to ${bankName} ${accountNumber} (${accountName})`;
  // Safe to pay at once through Paystack? Otherwise it waits for the owner, who is told why.
  const block = instantBlock(get('SELECT * FROM withdrawals WHERE id = ?', id));
  const paid = block ? null : await payWithdrawal(id);
  if (paid && ['paid', 'sent', 'refunded'].includes(paid.state)) {
    tgAlert('deposits', `🏦 Withdrawal ${paid.state === 'paid' ? 'paid' : paid.state === 'sent' ? 'sending' : 'failed and refunded'} via Paystack: ₦${amount.toLocaleString('en-NG')}`, [`${req.user.name} → ${bankName} ${accountNumber} · ${accountName}`], 'admin/withdrawals');
    const w = get('SELECT * FROM withdrawals WHERE id = ?', id);
    if (paid.state === 'sent') inbox(req.user.id, { title: `Withdrawal on its way: ₦${amount.toLocaleString('en-NG')}`, body: `Sent to ${bankName} ${accountNumber}. It usually arrives within minutes.`, link: 'app/withdraw', kind: 'deposit' });
    return res.status(201).json({ withdrawal: publicWithdrawal(w), user: publicUser(getUser(req.user.id)), payout: paid.state });
  }
  tgAlert('deposits', `🏦 Withdrawal request: ₦${amount.toLocaleString('en-NG')}`, [`${req.user.name} → ${bankName} ${accountNumber} · ${accountName}`, match ? '✅ Name matches the account' : '⚠️ Name does NOT match the customer’s name: check before paying', ...(autoPayReady() ? [`Not paid automatically: ${paid?.reason || block}`] : [])], 'admin/withdrawals');
  if (config.adminEmail) mailNotice(config.adminEmail, { subject: `Withdrawal request: ${label}`, title: 'New withdrawal request', intro: `${req.user.name} asked to withdraw ${label}.`,
    rows: [['Customer', `${req.user.name} · ${req.user.phone}`], ['Name check', match ? 'Matches' : 'DOES NOT MATCH: check before paying'], ['Reference', ref]], button: [`${config.publicUrl}/#admin/withdrawals`, 'Open withdrawals'] }).catch(() => {});
  inbox(req.user.id, { title: `Withdrawal requested: ₦${amount.toLocaleString('en-NG')}`, body: `To ${bankName} ${accountNumber}. We’ll pay it shortly and let you know.`, link: 'app/withdraw', kind: 'deposit' });
  res.status(201).json({ withdrawal: publicWithdrawal(get('SELECT * FROM withdrawals WHERE id = ?', id)), user: publicUser(getUser(req.user.id)) });
});

/* ---------- Admin (mounted under /admin by admin.js) ---------- */
const ADMIN_SELECT = `SELECT w.*, u.name AS user_name, u.email AS user_email, u.phone AS user_phone FROM withdrawals w JOIN users u ON u.id = w.user_id`;
export function adminWithdrawalRoutes(r, audit) {
  r.get('/withdrawals', async (req, res) => {
    const status = ['pending', 'paid', 'rejected'].includes(req.query.status) ? req.query.status : 'pending';
    res.json({
      withdrawals: all(`${ADMIN_SELECT} WHERE w.status = ? ORDER BY w.created_at ${status === 'pending' ? 'ASC' : 'DESC'} LIMIT 200`, status).map(w => publicWithdrawal(w, true)),
      paystack: { connected: paystackEnabled(), autoPay: autoPayReady(), balance: paystackEnabled() ? await Promise.race([paystackBalanceKobo().then(toNaira), new Promise(r => setTimeout(r, 6000, null))]).catch(() => null) : null, lowBalance: config.withdraw.lowBalance },
      settings: { ...config.withdraw },
      approval: paystackEnabled() ? { url: approvalUrl(), last: lastApproval(), manualUntil: manualTransfersUntil() } : null,
      counts: Object.fromEntries(['pending', 'paid', 'rejected'].map(k => [k, get('SELECT COUNT(*) AS n FROM withdrawals WHERE status = ?', k).n])),
    });
  });
  r.post('/withdrawals/:id/paid', (req, res) => {
    const paidRef = String(req.body?.reference || '').trim().slice(0, 80);
    if (paidRef.length < 4) throw bad('Enter the bank transfer reference (session ID).', 'reference');
    const w = get('SELECT * FROM withdrawals WHERE id = ?', req.params.id);
    if (!w || w.status !== 'pending') throw new HttpError(409, 'This withdrawal has already been handled.');
    assertManualAllowed(w);
    if (!markWithdrawalPaid(w, paidRef, req.user.id)) throw new HttpError(409, 'This withdrawal has already been handled.');
    audit(req, 'withdrawal.paid', w.ref, { amount: toNaira(w.amount_kobo), paidRef });
    res.json({ ok: true });
  });
  r.post('/withdrawals/:id/reject', (req, res) => {
    const note = String(req.body?.note || '').trim().slice(0, 200);
    if (note.length < 3) throw bad('Tell the customer why.', 'note');
    const w = get('SELECT * FROM withdrawals WHERE id = ?', req.params.id);
    if (!w || w.status !== 'pending') throw new HttpError(409, 'This withdrawal has already been handled.');
    assertManualAllowed(w);
    if (!refundWithdrawal(w, note, req.user.id)) throw new HttpError(409, 'This withdrawal has already been handled.');
    audit(req, 'withdrawal.reject', w.ref, { note });
    res.json({ ok: true });
  });
  /** Lets the owner's own Paystack dashboard transfers past the approval check for a while (0 = stop). */
  r.post('/withdrawals/allow-manual', (req, res) => {
    const minutes = Math.round(Number(req.body?.minutes));
    if (!(minutes >= 0 && minutes <= 120)) throw bad('Choose 0 to 120 minutes.', 'minutes');
    const until = allowManualTransfers(minutes, req.user.id);
    audit(req, 'transfers.allowManual', null, { minutes });
    res.json({ until });
  });
  /** Pays one through Paystack Transfers now (from the Paystack balance). */
  r.post('/withdrawals/:id/paystack', async (req, res) => {
    const w = get('SELECT * FROM withdrawals WHERE id = ?', req.params.id);
    if (!w || w.status !== 'pending') throw new HttpError(409, 'This withdrawal has already been handled.');
    if (!paystackEnabled()) throw new HttpError(400, 'Connect Paystack first.');
    const r2 = await payWithdrawal(w.id, { by: req.user.id });
    audit(req, 'withdrawal.paystack', w.ref, { amount: toNaira(w.amount_kobo), result: r2.state, reason: r2.reason || null });
    res.json(r2);
  });
}

export default router;
