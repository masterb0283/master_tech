// Send money: instant wallet-to-wallet transfers between Master VTU customers (no fee).
//   POST /transfer/lookup { to }  → the recipient's name (so the sender can check it), by phone, email or Customer ID
//   POST /transfer { to, amount, note, pin }
// Limits (TRANSFER_MIN / TRANSFER_MAX / TRANSFER_DAILY in ₦): per transfer and per day. Verified accounts only.
import { Router } from 'express';
import config from '../config.js';
import { get, tx } from '../db.js';
import { requireAuth, requireVerified, rateLimit } from '../security.js';
import { creditWallet, debitWallet, getTxn, getUser, publicTxn, publicUser } from '../ledger.js';
import { checkPin } from './services.js';
import { notify } from '../notify.js';
import { tgAlert } from '../telegram.js';
import { HttpError, bad, normalizePhone, parseAmount, toKobo, toNaira } from '../util.js';

const router = Router();
router.use('/transfer', requireAuth);
const limit = rateLimit({ name: 'transfer', windowMs: 10 * 60_000, max: 30 });
const shortName = n => { const [f, l] = String(n || '').trim().split(/\s+/); return `${f || ''}${l ? ' ' + l[0] + '.' : ''}`.trim(); };

function findRecipient(raw, sender) {
  const v = String(raw || '').trim();
  if (!v) throw bad('Enter their phone number, email or Customer ID.', 'to');
  const phone = normalizePhone(v);
  const u = get(`SELECT * FROM users WHERE status = 'active' AND (lower(email) = lower(?) OR phone = ? OR account_number = ?)`, v, phone, v.replace(/\s/g, ''));
  if (!u) throw new HttpError(404, 'No Master VTU customer found with that phone, email or Customer ID.', { field: 'to' });
  if (u.id === sender.id) throw bad('You can’t send money to yourself.', 'to');
  if (!u.email_verified_at && !u.phone_verified_at) throw new HttpError(400, 'That customer hasn’t verified their account yet, so they can’t receive money.', { field: 'to' });
  return u;
}

router.post('/transfer/lookup', limit, (req, res) => {
  const u = findRecipient(req.body?.to, req.user);
  res.json({ name: shortName(u.name), customerId: u.account_number });
});

router.post('/transfer', limit, requireVerified, async (req, res) => {
  const t = config.transfer;
  if (!t.enabled) throw new HttpError(503, 'Sending money is paused right now.', { code: 'SERVICE_OFF' });
  const to = findRecipient(req.body?.to, req.user);
  const amount = parseAmount(req.body?.amount);
  if (!(amount >= t.min && amount <= t.max)) throw bad(`Send from ₦${t.min.toLocaleString()} to ₦${t.max.toLocaleString()} at a time.`, 'amount');
  const note = String(req.body?.note || '').trim().slice(0, 80);
  const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
  const sentToday = get(`SELECT COALESCE(SUM(total_kobo),0) AS s FROM transactions WHERE user_id = ? AND service = 'transfer' AND direction = 'debit' AND created_at >= ?`, req.user.id, dayStart.toISOString()).s;
  if (sentToday + toKobo(amount) > toKobo(t.daily)) throw new HttpError(400, `You can send up to ₦${t.daily.toLocaleString()} a day. You have ₦${toNaira(Math.max(0, toKobo(t.daily) - sentToday)).toLocaleString()} left today.`, { field: 'amount', code: 'DAILY_LIMIT' });
  await checkPin(req.user, req.body?.pin);

  const fromName = shortName(req.user.name), toName = shortName(to.name);
  const ids = tx(() => {
    // Checked again inside the transaction, so transfers sent at the same moment can't pass the daily limit together.
    const nowSent = get(`SELECT COALESCE(SUM(total_kobo),0) AS s FROM transactions WHERE user_id = ? AND service = 'transfer' AND direction = 'debit' AND created_at >= ?`, req.user.id, dayStart.toISOString()).s;
    if (nowSent + toKobo(amount) > toKobo(t.daily)) throw new HttpError(400, `You can send up to ₦${t.daily.toLocaleString()} a day.`, { field: 'amount', code: 'DAILY_LIMIT' });
    const out = debitWallet(req.user.id, { amountKobo: toKobo(amount), service: 'transfer', title: `Sent to ${toName}`,
      fields: [['To', `${toName} · ${to.account_number}`], ...(note ? [['Note', note]] : [])] });
    if (!out) return null;
    const ref = getTxn(out).ref;
    const inn = creditWallet(to.id, toKobo(amount), { service: 'transfer', title: `Received from ${fromName}`,
      fields: [['From', `${fromName} · ${req.user.account_number}`], ...(note ? [['Note', note]] : []), ['Sender’s ref', ref]] });
    return { out, inn };
  });
  if (!ids) throw new HttpError(402, 'Insufficient wallet balance.', { code: 'INSUFFICIENT', extra: { balance: toNaira(getUser(req.user.id).wallet_kobo), total: amount } });
  notify(to.id, 'transferIn', { amount, from: fromName, note, ref: getTxn(ids.inn).ref });
  notify(req.user.id, 'transferOut', { amount, to: toName, ref: getTxn(ids.out).ref });
  if (amount >= 20_000) tgAlert('deposits', `💸 Transfer ₦${amount.toLocaleString('en-NG')}`, [`${req.user.name} → ${to.name}`], 'admin/transactions');
  res.json({ transaction: publicTxn(getTxn(ids.out)), user: publicUser(getUser(req.user.id)) });
});

export default router;
