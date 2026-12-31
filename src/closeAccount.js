// Closing (deleting) an account, by an admin or by the customer (Settings › Delete my account; Google Play requires
// that people can delete their own account). Orders and payments are financial records, so they stay; everything that
// identifies the person is wiped and the account can never be used again.
import { get, run, tx } from './db.js';
import { debitWallet, getUser } from './ledger.js';
import { destroyAllSessions } from './security.js';
import { closeDva } from './dva.js';
import { notify } from './notify.js';
import { HttpError, newId, toNaira } from './util.js';

/** What still has to finish before the account can close, as a sentence for the customer (null = nothing). */
export function closeBlocker(u) {
  const n = sql => get(sql, u.id).n;
  if (n(`SELECT COUNT(*) AS n FROM transactions WHERE user_id = ? AND status = 'pending'`)) return 'You have an order still processing. Wait for it to finish (or be refunded), then try again.';
  try { if (n(`SELECT COUNT(*) AS n FROM gift_links WHERE user_id = ? AND status IN ('open','claiming')`)) return 'You have a gift link waiting to be claimed. Cancel it in Gift by link (the money comes back to your wallet), then try again.'; } catch { /* no table */ }
  if (n(`SELECT COUNT(*) AS n FROM airtime_sales WHERE user_id = ? AND status IN ('pending','approved')`)) return 'You have an airtime-to-cash sale still in progress. Wait for it to be paid or declined first.';
  if (n(`SELECT COUNT(*) AS n FROM savings WHERE user_id = ? AND status = 'active'`)) return 'You have savings that haven’t matured yet. Close the account after they are paid into your wallet and withdrawn.';
  try { if (n(`SELECT COUNT(*) AS n FROM withdrawals WHERE user_id = ? AND status IN ('pending','approved')`)) return 'You have a withdrawal still being processed. Wait for it to reach your bank first.'; } catch { /* no table */ }
  try { if (n('SELECT COUNT(*) AS n FROM sites WHERE owner_id = ?')) return 'You own a VTU website. Contact support to close the website first, then you can delete your account.'; } catch { /* no table */ }
  return null;
}

/**
 * Wipes the account. Money left in the wallet is removed and recorded (an admin confirms this; a customer can only
 * close with an empty wallet). Call closeCashLinksFor first so unclaimed money links are back in the wallet.
 */
export function closeAccount(u, { by = 'Customer', note = '' } = {}) {
  if (u.status === 'deleted') throw new HttpError(400, 'This account is already deleted.');
  const money = u.wallet_kobo + (u.rewards_kobo || 0);
  notify(u.id, 'accountDeleted', { __user: { ...u, email_receipts: 1 }, balance: toNaira(money), note }); // sent before the details are wiped
  tx(() => {
    if (u.wallet_kobo > 0) debitWallet(u.id, { amountKobo: u.wallet_kobo, service: 'admin', title: 'Balance removed: account deleted', fields: [['Reason', note || 'Account deleted'], ['By', by]] });
    const short = u.id.replace(/[^a-z0-9]/gi, '').slice(-10);
    run(`UPDATE users SET name = 'Deleted customer', email = ?, phone = ?, pass_hash = ?, pin_hash = NULL, status = 'deleted',
           referral_code = ?, avatar_at = NULL, rewards_kobo = 0, gift_locked_kobo = 0, email_receipts = 0, email_reminders = 0, unsub_token = NULL, invest_terms_at = NULL, email_verified_at = NULL, phone_verified_at = NULL WHERE id = ?`,
      `deleted-${u.id}@deleted.invalid`, `deleted-${short}`, 'deleted:' + newId('x'), `DEL${short.toUpperCase()}`, u.id);
    run('DELETE FROM beneficiaries WHERE user_id = ?', u.id);
    run('DELETE FROM avatars WHERE user_id = ?', u.id);
    run('DELETE FROM codes WHERE user_id = ?', u.id);
    for (const t of ['tg_links', 'tg_link_tokens', 'wa_links', 'passkeys', 'push_subs']) { try { run(`DELETE FROM ${t} WHERE user_id = ?`, u.id); } catch { /* table not there */ } }
    try { run(`UPDATE users SET google_sub = NULL WHERE id = ?`, u.id); } catch { /* no column */ }
    try { run(`UPDATE schedules SET status = 'deleted' WHERE user_id = ?`, u.id); } catch { /* no table */ }
    run(`UPDATE tg_orders SET status = 'cancelled' WHERE user_id = ? AND status = 'open'`, u.id);
    run(`UPDATE money_requests SET status = 'cancelled' WHERE (from_user = ? OR to_user = ?) AND status = 'open'`, u.id, u.id);
    destroyAllSessions(u.id);
  });
  if (u.dva_customer) closeDva(u); // their bank account stops taking transfers (in the background)
  return getUser(u.id);
}
