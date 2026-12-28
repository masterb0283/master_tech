// Withdrawals paid automatically through Paystack Transfers (from the owner's Paystack balance).
//  - Off until the owner turns it on (Admin › Settings › Withdrawals): Paystack Transfers must be enabled and the
//    transfer OTP turned off on the Paystack dashboard first.
//  - Paid instantly only when it's safe: Paystack checked the account and its name matches the customer, the
//    customer has bought something before, the owner already approved a payout to this same account once, the amount is within the instant limit and today's total for the whole
//    app is within the auto-pay daily limit. Everything else waits in Admin › Withdrawals ("Pay with Paystack" or by hand).
//  - The Paystack balance is checked first: if it's too low nothing is sent, the withdrawal waits and the owner is
//    told once. A customer is never refunded just because the balance is low, and never paid twice: our transfer
//    reference is fixed per withdrawal and always looked up before a new transfer is started.
//  - Paystack's result (webhook transfer.success / failed / reversed, or the 5-minute check) settles it: paid →
//    customer told with the reference; failed or reversed → amount and fee back in the wallet.
import crypto from 'node:crypto';
import config from './config.js';
import { all, get, run, tx } from './db.js';
import { paystackApi, paystackEnabled } from './paystack.js';
import { creditWallet, getTxn } from './ledger.js';
import { SERVICES } from './catalog.js';
import { inbox } from './inbox.js';
import { tgAlert } from './telegram.js';
import { HttpError, now, toNaira } from './util.js';

const naira = k => `₦${toNaira(k).toLocaleString('en-NG')}`;
/** Our Paystack transfer reference: fixed per withdrawal, so a retry can never start a second transfer. */
export const transferRef = w => `mtwd_${String(w.ref).toLowerCase()}`;

/** Withdrawal fee in kobo: the flat fee, or feePercent of the amount when that is more, capped at feeCap (0 = no cap). */
export function withdrawFeeKobo(amountKobo) {
  const c = config.withdraw;
  let fee = Math.max(Number(c.fee) || 0, Math.ceil((amountKobo / 100) * (Number(c.feePercent) || 0) / 100));
  if (Number(c.feeCap) > 0) fee = Math.min(fee, Math.max(Number(c.feeCap), Number(c.fee) || 0));
  return Math.round(fee * 100);
}

export const autoPayReady = () => !!config.withdraw.autoPay && paystackEnabled();

const dayStart = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d.toISOString(); };
/** Why this withdrawal can't be paid instantly, or null when it can. */
export function instantBlock(w) {
  const c = config.withdraw;
  if (!autoPayReady()) return 'Automatic payouts are off';
  if (!w.bank_code) return 'Bank not checked by Paystack';
  if (!w.name_match) return 'The account name doesn’t match the customer';
  if (w.amount_kobo > Math.round(c.instantMax * 100)) return `Above the instant limit (₦${Number(c.instantMax).toLocaleString('en-NG')})`;
  const svcList = SERVICES.map(s => `'${s}'`).join(',');
  if (!get(`SELECT 1 AS x FROM transactions WHERE user_id = ? AND direction = 'debit' AND status = 'success' AND service IN (${svcList}) LIMIT 1`, w.user_id)) return 'The customer hasn’t bought anything yet';
  // A new bank account is checked by the owner once (stops "change my name to a stranger's, cash out at once").
  if (!get(`SELECT 1 AS x FROM withdrawals WHERE user_id = ? AND account_number = ? AND bank_code = ? AND status = 'paid' AND id <> ? LIMIT 1`, w.user_id, w.account_number, w.bank_code, w.id)) return 'First withdrawal to this bank account: check it once';
  const today = get(`SELECT COALESCE(SUM(amount_kobo),0) AS s FROM withdrawals WHERE payout_at >= ? AND status <> 'rejected' AND id <> ?`, dayStart(), w.id).s;
  if (today + w.amount_kobo > Math.round(c.autoDaily * 100)) return 'Today’s automatic payout limit for the app is reached';
  return null;
}

/** The NGN balance on Paystack, in kobo. */
export async function paystackBalanceKobo() {
  const list = await paystackApi('/balance');
  const ngn = Array.isArray(list) ? list.find(b => String(b.currency).toUpperCase() === 'NGN') : null;
  return ngn ? Number(ngn.balance) || 0 : 0;
}

let lowAlertAt = 0;
function lowBalanceAlert(balanceKobo, waitingKobo) {
  if (Date.now() - lowAlertAt < 3 * 3600_000) return;
  lowAlertAt = Date.now();
  const waiting = get(`SELECT COUNT(*) AS n, COALESCE(SUM(amount_kobo),0) AS k FROM withdrawals WHERE status = 'pending'`);
  tgAlert('deposits', '🏦 Paystack balance is low for withdrawals', [
    `Paystack balance: ${naira(balanceKobo)}${waitingKobo ? ` · this withdrawal needs ${naira(waitingKobo)}` : ''}`,
    `${waiting.n} withdrawal${waiting.n === 1 ? '' : 's'} waiting (${naira(waiting.k)}).`,
    'Top up your Paystack balance, then tap “Pay with Paystack” in Admin › Withdrawals, or pay them from your bank.',
  ], 'admin/withdrawals');
}

/** Marks a pending withdrawal paid and tells the customer. Returns false if it was already handled. */
export function markWithdrawalPaid(w, paidRef, by = null) {
  const done = tx(() => {
    const cur = get('SELECT * FROM withdrawals WHERE id = ?', w.id);
    if (!cur || cur.status !== 'pending') return false;
    run(`UPDATE withdrawals SET status = 'paid', paid_ref = ?, reviewed_by = ?, reviewed_at = ?, payout_state = CASE WHEN payout_state IS NULL THEN NULL ELSE 'done' END WHERE id = ? AND status = 'pending'`, paidRef, by, now(), w.id);
    const t = getTxn(cur.txn_id);
    const fields = JSON.parse(t.fields).filter(([k]) => k !== 'Note').concat([['Bank transfer ref', paidRef]]);
    run(`UPDATE transactions SET status = 'success', fields = ? WHERE id = ?`, JSON.stringify(fields), cur.txn_id);
    return true;
  });
  if (done) inbox(w.user_id, { title: `Withdrawal paid: ${naira(w.amount_kobo)}`, body: `Sent to ${w.bank_name} ${w.account_number}. Bank reference ${paidRef}.`, link: 'app/withdraw', kind: 'deposit' });
  return done;
}

/** Returns a withdrawal's amount and fee to the wallet (pending, or paid then reversed by the bank). */
export function refundWithdrawal(w, note, by = null) {
  const done = tx(() => {
    const cur = get('SELECT * FROM withdrawals WHERE id = ?', w.id);
    if (!cur || cur.status === 'rejected') return false;
    run(`UPDATE withdrawals SET status = 'rejected', note = ?, reviewed_by = ?, reviewed_at = ?, payout_state = CASE WHEN payout_state IS NULL THEN NULL ELSE 'done' END WHERE id = ?`, note, by, now(), w.id);
    const t = getTxn(cur.txn_id);
    run(`UPDATE transactions SET status = 'failed', fields = ? WHERE id = ?`, JSON.stringify(JSON.parse(t.fields).filter(([k]) => k !== 'Note').concat([['Note', `Not paid: ${note}. Money returned to your wallet.`]])), cur.txn_id);
    creditWallet(cur.user_id, cur.amount_kobo + cur.fee_kobo, { service: 'refund', title: `Withdrawal returned · ${cur.bank_name}`, fields: [['Reason', note], ['Withdrawal ref', cur.ref]] });
    return true;
  });
  if (done) inbox(w.user_id, { title: 'Withdrawal not paid: money returned', body: `${note}. ${naira(w.amount_kobo + w.fee_kobo)} is back in your wallet.`, link: 'app/withdraw', kind: 'orderRefunded' });
  return done;
}

const DONE = new Set(['success']);
const alertedTwice = new Set();
const FAILED = new Set(['failed', 'reversed', 'abandoned', 'rejected', 'blocked']);
/** Applies Paystack's word on a transfer to the withdrawal. */
function settle(w, d) {
  const status = String(d?.status || '').toLowerCase();
  const bankRef = String(d?.session?.id || d?.transfer_code || transferRef(w)).slice(0, 80);
  if (DONE.has(status)) {
    if (markWithdrawalPaid(w, bankRef)) return 'paid';
    const cur = get('SELECT * FROM withdrawals WHERE id = ?', w.id);
    // Settled by hand meanwhile (e.g. while Paystack waited for the OTP): Paystack paid it as well.
    if (cur && cur.reviewed_by && cur.paid_ref !== bankRef && !alertedTwice.has(cur.id)) {
      alertedTwice.add(cur.id);
      tgAlert('deposits', `🚨 Paystack also paid a withdrawal you handled by hand: ${naira(cur.amount_kobo)}`, [`${get('SELECT name FROM users WHERE id = ?', cur.user_id)?.name || cur.user_id} · ${cur.bank_name} ${cur.account_number} · ${cur.account_name} · Ref ${cur.ref}`, cur.status === 'rejected' ? 'You refunded it to the wallet, and Paystack sent it to the bank too.' : 'You marked it paid from your bank, and Paystack sent it too.', 'Contact the customer to recover the extra payment.'], 'admin/withdrawals');
    }
    return 'already';
  }
  if (FAILED.has(status)) {
    const cur = get('SELECT * FROM withdrawals WHERE id = ?', w.id);
    if (cur.status === 'rejected') return 'already';
    const why = status === 'reversed' ? 'The bank sent the transfer back' : 'The bank transfer failed';
    refundWithdrawal(cur, why);
    tgAlert('deposits', `↩️ Paystack withdrawal ${status}: ${naira(cur.amount_kobo)}`, [`${cur.bank_name} ${cur.account_number} · ${cur.account_name}`, String(d?.reason || d?.gateway_response || d?.failures?.reason || '').slice(0, 160) || 'No reason given', 'The customer got the amount and fee back in their wallet.'], 'admin/withdrawals');
    return 'refunded';
  }
  if (status === 'otp') {
    run(`UPDATE withdrawals SET payout_state = 'otp', payout_error = ? WHERE id = ?`, 'Paystack is waiting for the transfer OTP', w.id);
    return 'otp';
  }
  run(`UPDATE withdrawals SET payout_state = 'sent', payout_error = NULL WHERE id = ? AND status = 'pending'`, w.id);
  return 'sent';
}

/** Looks up our transfer on Paystack: its data, or null when Paystack has never seen it. */
async function findTransfer(w) {
  try { return await paystackApi(`/transfer/verify/${encodeURIComponent(transferRef(w))}`); }
  catch (e) { if (e.paystackStatus === 404 || (e.paystackStatus === 400 && /not found/i.test(e.message))) return null; throw e; }
}

/**
 * Pays a pending withdrawal through Paystack. Never throws. Result state:
 * paid | sent (Paystack is processing it) | otp | refunded | manual (nothing was sent: `reason` says why) | skip.
 */
export async function payWithdrawal(id, { by = null } = {}) {
  const w = get('SELECT * FROM withdrawals WHERE id = ?', id);
  if (!w || w.status !== 'pending') return { state: 'skip', reason: 'Already handled' };
  if (w.payout_state === 'sending' || w.payout_state === 'sent') return { state: 'sent', reason: 'Paystack is already sending it' };
  if (!paystackEnabled()) return { state: 'manual', reason: 'Paystack isn’t connected' };
  if (!w.bank_code) return { state: 'manual', reason: 'This bank wasn’t checked by Paystack: pay it by hand' };
  const keepManual = reason => { run('UPDATE withdrawals SET payout_state = NULL, payout_error = ? WHERE id = ? AND status = ?', reason.slice(0, 200), w.id, 'pending'); return { state: 'manual', reason }; };
  // Started before (e.g. waiting for an OTP, or a retry): Paystack's record decides, never a second transfer.
  try {
    const old = await findTransfer(w);
    if (old) return { state: settle(w, old) };
  } catch (e) { return { state: 'manual', reason: `Couldn’t reach Paystack: ${e.message}` }; }
  let bal;
  try { bal = await paystackBalanceKobo(); } catch (e) { return { state: 'manual', reason: `Couldn’t read the Paystack balance: ${e.message}` }; }
  if (bal < w.amount_kobo) { lowBalanceAlert(bal, w.amount_kobo); return keepManual(`Paystack balance too low (${naira(bal)})`); }
  // Claim it: two clicks (or the customer's request and an admin) can't both send it.
  if (!run(`UPDATE withdrawals SET payout_state = 'sending', payout_at = ?, payout_by = ?, payout_error = NULL WHERE id = ? AND status = 'pending' AND (payout_state IS NULL OR payout_state = 'otp')`, now(), by, w.id).changes) return { state: 'skip', reason: 'Already being paid' };
  let recipient;
  try {
    recipient = (await paystackApi('/transferrecipient', { method: 'POST', body: { type: 'nuban', name: w.account_name, account_number: w.account_number, bank_code: w.bank_code, currency: 'NGN' } }))?.recipient_code;
    if (!recipient) throw new Error('No recipient code');
  } catch (e) { return keepManual(`Paystack: ${e.message}`); }
  let t;
  try {
    t = await paystackApi('/transfer', { method: 'POST', body: { source: 'balance', amount: w.amount_kobo, recipient, reference: transferRef(w), currency: 'NGN', reason: `${config.brand || 'Master VTU'} withdrawal ${w.ref}` } });
  } catch (e) {
    // Paystack clearly refused (e.g. balance, Transfers not enabled): nothing was sent.
    if (e.paystackStatus >= 400 && e.paystackStatus < 500 && !/duplicate/i.test(e.message)) {
      const reason = /balance/i.test(e.message) ? 'Paystack balance too low' : e.message;
      if (/balance/i.test(e.message)) lowBalanceAlert(bal, w.amount_kobo);
      else tgAlert('deposits', '⚠️ Paystack didn’t send a withdrawal', [`${naira(w.amount_kobo)} → ${w.bank_name} ${w.account_number}`, reason.slice(0, 160), 'It is waiting in Admin › Withdrawals. Check that Transfers are enabled on your Paystack account.'], 'admin/withdrawals');
      return keepManual(reason);
    }
    // No clear answer: it may have gone. The 5-minute check asks Paystack (by our reference) before anything else.
    run(`UPDATE withdrawals SET payout_state = 'sent', payout_error = ? WHERE id = ?`, `No clear answer from Paystack: ${e.message}`.slice(0, 200), w.id);
    return { state: 'sent' };
  }
  if (t?.transfer_code) run('UPDATE withdrawals SET transfer_code = ? WHERE id = ?', String(t.transfer_code), w.id);
  const state = settle(w, t);
  if (state === 'otp') tgAlert('deposits', '🔐 Paystack is asking for an OTP on withdrawals', [`${naira(w.amount_kobo)} → ${w.bank_name} ${w.account_number}`, 'Turn off “Confirm transfers before sending” (transfer OTP) in your Paystack dashboard settings so payouts go out automatically.', 'Finish this one on Paystack (Transfers) with the OTP. Only if you cancel it there, pay it from your bank instead, or the customer is paid twice.'], 'admin/withdrawals');
  if (bal - w.amount_kobo < Math.round((Number(config.withdraw.lowBalance) || 0) * 100)) lowBalanceAlert(bal - w.amount_kobo);
  return { state };
}

/** Webhook: transfer.success / transfer.failed / transfer.reversed. Paystack's own record is read, never the payload. */
export async function onTransferEvent(reference) {
  const m = /^mtwd_(.+)$/.exec(String(reference || ''));
  if (!m) return;
  const w = get('SELECT * FROM withdrawals WHERE lower(ref) = ?', m[1]);
  if (!w) return;
  const d = await findTransfer(w);
  if (d) settle(w, d);
}

/** Every 5 minutes: settles transfers whose webhook didn't come, and frees claims that never reached Paystack. */
export async function checkPayouts() {
  if (!paystackEnabled()) return;
  const rows = all(`SELECT * FROM withdrawals WHERE payout_state IN ('sending','sent','otp') AND (status = 'pending' OR (status = 'paid' AND reviewed_at >= ?)) AND payout_at >= ? ORDER BY payout_at LIMIT 30`,
    new Date(Date.now() - 2 * 86_400_000).toISOString(), new Date(Date.now() - 7 * 86_400_000).toISOString());
  for (const w of rows) {
    if (Date.now() - Date.parse(w.payout_at) < 60_000) continue;
    let d;
    try { d = await findTransfer(w); } catch { continue; }
    if (d) { if (w.status === 'pending' || String(d.status).toLowerCase() === 'reversed') settle(w, d); else run(`UPDATE withdrawals SET payout_state = 'done' WHERE id = ?`, w.id); }
    else if (w.status === 'pending' && Date.now() - Date.parse(w.payout_at) > 30 * 60_000) {
      // Paystack has no transfer with our reference after 30 minutes: it was never sent. Back to the owner's list.
      run(`UPDATE withdrawals SET payout_state = NULL, payout_error = 'Paystack never received it: pay it again or by hand' WHERE id = ? AND status = 'pending'`, w.id);
    }
  }
}

/* ---------- Transfer approval (Paystack › Settings › Preferences › Approval URL) ----------
 * With "Confirm transfers in live mode" on, Paystack asks this address before sending ANY transfer from the account.
 * We approve only a transfer this app is sending right now for a pending withdrawal, with the same amount (and the
 * same account, when Paystack includes it). Anything else is rejected and the owner is alerted: e.g. someone who got
 * hold of the secret key trying to send money to themselves. The owner can allow their own dashboard transfers for a
 * short time (Admin › Withdrawals). No signature is needed for safety: a fake request can only approve a transfer we
 * started or reject one. The secret path keeps strangers out of the log. */
export const approvalToken = () => crypto.createHmac('sha256', String(config.paystack.secretKey || '')).update('mastervtu-transfer-approval').digest('hex').slice(0, 32);
export const approvalUrl = () => `${config.publicUrl}/api/webhooks/paystack-approve/${approvalToken()}`;
const readKey = key => { try { return JSON.parse(get('SELECT value FROM settings WHERE key = ?', key)?.value || 'null'); } catch { return null; } };
const saveKey = (key, value) => run(`INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, 'system')
  ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`, key, JSON.stringify(value), now());
/** Lets the owner's own dashboard transfers through for a few minutes (0 = stop now). */
export function allowManualTransfers(minutes, by) {
  const until = minutes > 0 ? new Date(Date.now() + minutes * 60_000).toISOString() : null;
  saveKey('transferManualUntil', { until, by });
  return until;
}
export const manualTransfersUntil = () => { const u = readKey('transferManualUntil')?.until; return u && Date.parse(u) > Date.now() ? u : null; };
/** When Paystack last asked, and what we answered (shown in Admin so the owner sees it works). */
export const lastApproval = () => readKey('transferApproval');

const pick = (o, ...paths) => { for (const p of paths) { const v = p.split('.').reduce((x, k) => (x == null ? x : x[k]), o); if (v != null && v !== '') return v; } return null; };
/** One transfer from Paystack's request → { ok, why, ref, amount, account }. */
function judge(t) {
  const ref = String(pick(t, 'reference', 'transfer.reference') || '');
  const amount = Number(pick(t, 'amount', 'transfer.amount'));
  const account = pick(t, 'recipient.details.account_number', 'recipient.account_number', 'details.account_number', 'account_number');
  const bank = pick(t, 'recipient.details.bank_code', 'recipient.bank_code', 'details.bank_code', 'bank_code');
  const m = /^mtwd_(.+)$/.exec(ref);
  const w = m ? get('SELECT * FROM withdrawals WHERE lower(ref) = ?', m[1]) : null;
  const base = { ref, amount: Number.isFinite(amount) ? amount : null, account: account ? String(account) : null };
  if (!w) return { ...base, ok: false, why: 'not started by the app' };
  if (w.status !== 'pending' || !['sending', 'sent', 'otp'].includes(w.payout_state)) return { ...base, ok: false, why: `withdrawal ${w.ref} is not being paid by the app (status ${w.status})` };
  if (!Number.isFinite(amount) || Math.round(amount) !== w.amount_kobo) return { ...base, ok: false, why: `amount differs from withdrawal ${w.ref}` };
  if (account && String(account) !== w.account_number) return { ...base, ok: false, why: `account differs from withdrawal ${w.ref}` };
  if (bank && w.bank_code && String(bank) !== w.bank_code) return { ...base, ok: false, why: `bank differs from withdrawal ${w.ref}` };
  return { ...base, ok: true, why: `withdrawal ${w.ref}` };
}
/** Paystack's approval request (one transfer, or several for a bulk transfer). true = approve all. */
export function approveTransfers(body) {
  const b = body && typeof body === 'object' ? body : {};
  const list = Array.isArray(b) ? b : Array.isArray(b.transfers) ? b.transfers : Array.isArray(b.data) ? b.data : [b.data && typeof b.data === 'object' ? b.data : b];
  const verdicts = list.map(judge);
  let ok = verdicts.length > 0 && verdicts.every(v => v.ok);
  const manual = !ok && manualTransfersUntil();
  if (manual) ok = true;
  saveKey('transferApproval', { at: now(), ok, manual: !!manual, count: verdicts.length, why: verdicts.map(v => v.why).join('; ').slice(0, 200) });
  const total = verdicts.reduce((s, v) => s + (v.amount || 0), 0);
  if (manual) tgAlert('deposits', `✋ Paystack transfer allowed by hand: ${naira(total)}`, [`${verdicts.map(v => `${v.account || '?'} · ${v.ref || 'no ref'}`).join(', ').slice(0, 200)}`, 'Allowed because you turned on “allow my own transfers” in Admin › Withdrawals.'], 'admin/withdrawals');
  else if (!ok) {
    console.warn('[paystack] transfer approval refused:', verdicts.map(v => v.why).join('; '), '| fields:', Object.keys(list[0] || {}).join(','));
    tgAlert('deposits', `🚨 Paystack transfer BLOCKED: ${naira(total)}`, [
      `To ${verdicts.map(v => v.account || 'unknown account').join(', ').slice(0, 120)} · Ref ${verdicts.map(v => v.ref || 'none').join(', ').slice(0, 80)}`,
      `Why: ${verdicts.map(v => v.why).join('; ').slice(0, 160)}`,
      'If you didn’t start this, someone may have your Paystack secret key: change it on Paystack (Settings › API Keys) and on Railway now.',
      'If it was you, tap “Allow my own transfers” in Admin › Withdrawals and send it again.',
    ], 'admin/withdrawals');
  }
  return ok;
}

/** For the admin: can a withdrawal be marked paid / rejected by hand right now? */
export function assertManualAllowed(w) {
  if (w.payout_state === 'sending' || w.payout_state === 'sent') throw new HttpError(409, 'Paystack is sending this withdrawal. Wait for its result (we check every 5 minutes) so it isn’t paid twice.', { code: 'PAYOUT_IN_PROGRESS' });
}
