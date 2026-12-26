// Send and request money between Master VTU customers (wallet to wallet, instant, no fee).
//   POST /transfer/lookup { to }            → the recipient's name (so the sender can check it), by phone or email
//   POST /transfer { to, amount, note, pin }
//   Requests (the payer always confirms with their own PIN; a request alone never moves money):
//   POST /requests { to?, amount, note, share? }   to a customer (phone/email), or share: true → a link for anyone
//   GET  /requests                                  incoming (to me) and outgoing (mine)
//   GET  /requests/:id   ·  GET /requests/link/:token
//   POST /requests/:id/pay { pin, token? }  ·  /decline { block? }  ·  /cancel
// Limits (TRANSFER_MIN / TRANSFER_MAX / TRANSFER_DAILY in ₦): per transfer and per day. Verified accounts only.
import crypto from 'node:crypto';
import { Router } from 'express';
import config from '../config.js';
import { all, get, run, tx } from '../db.js';
import { requireAuth, requireVerified, rateLimit } from '../security.js';
import { creditWallet, debitWallet, getTxn, getUser, publicTxn, publicUser } from '../ledger.js';
import { checkPin } from './services.js';
import { notify } from '../notify.js';
import { tgAlert } from '../telegram.js';
import { HttpError, bad, maskPhone, newId, normalizePhone, now, parseAmount, toKobo, toNaira } from '../util.js';

const router = Router();
router.use(['/transfer', '/requests'], requireAuth);
const limit = rateLimit({ name: 'transfer', windowMs: 10 * 60_000, max: 30 });
const reqLimit = rateLimit({ name: 'mreq', windowMs: 10 * 60_000, max: 40 });
export const shortName = n => { const [f, l] = String(n || '').trim().split(/\s+/); return `${f || ''}${l ? ' ' + l[0] + '.' : ''}`.trim(); };

export const REQUEST_DAYS = 7, REQUESTS_PER_DAY = 10, OPEN_PER_PERSON = 3;

function findRecipient(raw, sender) {
  const v = String(raw || '').trim();
  if (!v) throw bad('Enter their phone number or email.', 'to');
  const phone = normalizePhone(v);
  const u = get(`SELECT * FROM users WHERE status = 'active' AND (lower(email) = lower(?) OR phone = ? OR account_number = ?)`, v, phone, v.replace(/\s/g, ''));
  if (!u) throw new HttpError(404, 'No Master VTU customer found with that phone number or email.', { field: 'to' });
  if (u.id === sender.id) throw bad('That’s your own account.', 'to');
  if (!u.email_verified_at && !u.phone_verified_at) throw new HttpError(400, 'That customer hasn’t verified their account yet, so they can’t receive money.', { field: 'to' });
  return u;
}
const lagosDayStart = () => { const d = new Date(Date.now() + 3600_000); d.setUTCHours(0, 0, 0, 0); return new Date(d.getTime() - 3600_000).toISOString(); };
/* Scam guards. A request or a note is what the other customer reads, so it must not pass for us or ask for secrets:
   no staff-looking requester names, and notes without links, phone numbers or PIN/OTP/BVN/password talk. */
const STAFF_NAME = /master\s*-?\s*vtu|\badmin|support|customer\s*care|help\s*desk|official|\bstaff\b|management/i;
const BAD_NOTE = /https?:|www\.|\b[a-z0-9-]+\.(com|ng|net|org|io|ly|me|link|xyz|app)\b|wa\.me|t\.me|master\s*-?\s*vtu|\badmin|support|customer\s*care|\bpin\b|\botp\b|\bbvn\b|\bnin\b|password|passcode|verif|unlock|activat|suspend|block(ed)? account|refund team/i;
export function cleanNote(raw) {
  const note = String(raw || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  if (note && (BAD_NOTE.test(note) || /\d[\d\s-]{6,}\d/.test(note))) throw bad('Keep the note short and simple, e.g. “For lunch”. Links, phone numbers and words about PINs, codes or accounts aren’t allowed.', 'note');
  return note;
}
export const looksLikeStaff = user => user.role !== 'admin' && STAFF_NAME.test(String(user.name || ''));
const amountOf = raw => {
  const t = config.transfer, amount = parseAmount(raw);
  if (!(amount >= t.min && amount <= t.max)) throw bad(`Enter an amount from ₦${t.min.toLocaleString()} to ₦${t.max.toLocaleString()}.`, 'amount');
  return amount;
};

/** Moves money from sender to recipient after the PIN check. With reqId, the request is closed in the same step (paid once). */
async function sendMoney(sender, to, amount, note, pin, { reqId = null } = {}) {
  const t = config.transfer;
  if (!t.enabled) throw new HttpError(503, 'Sending money is paused right now.', { code: 'SERVICE_OFF' });
  const dayStart = lagosDayStart(); // the day starts at midnight in Nigeria, not on the server's clock
  const sentSoFar = () => get(`SELECT COALESCE(SUM(total_kobo),0) AS s FROM transactions WHERE user_id = ? AND service = 'transfer' AND direction = 'debit' AND created_at >= ?`, sender.id, dayStart).s;
  const sentToday = sentSoFar();
  if (sentToday + toKobo(amount) > toKobo(t.daily)) throw new HttpError(400, `You can send up to ₦${t.daily.toLocaleString()} a day. You have ₦${toNaira(Math.max(0, toKobo(t.daily) - sentToday)).toLocaleString()} left today.`, { field: 'amount', code: 'DAILY_LIMIT' });
  await checkPin(sender, pin);

  const fromName = shortName(sender.name), toName = shortName(to.name);
  const ids = tx(() => {
    // Checked again inside the transaction, so transfers sent at the same moment can't pass the daily limit together.
    if (sentSoFar() + toKobo(amount) > toKobo(t.daily)) throw new HttpError(400, `You can send up to ₦${t.daily.toLocaleString()} a day.`, { field: 'amount', code: 'DAILY_LIMIT' });
    if (reqId && !run(`UPDATE money_requests SET status = 'paid', paid_by = ?, closed_at = ? WHERE id = ? AND status = 'open' AND expires_at > ?`, sender.id, now(), reqId, now()).changes) {
      throw new HttpError(409, 'This request was already paid, cancelled or has expired.', { code: 'REQUEST_CLOSED' });
    }
    const out = debitWallet(sender.id, { amountKobo: toKobo(amount), service: 'transfer', title: `Sent to ${toName}`,
      fields: [['To', `${toName}${to.phone ? ' · ' + maskPhone(to.phone) : ''}`], ...(note ? [['Note', note]] : []), ...(reqId ? [['For', 'Money request']] : [])] });
    if (!out) throw new HttpError(402, 'Insufficient wallet balance.', { code: 'INSUFFICIENT', extra: { balance: toNaira(getUser(sender.id).wallet_kobo), total: amount } });
    const ref = getTxn(out).ref;
    const inn = creditWallet(to.id, toKobo(amount), { service: 'transfer', title: `Received from ${fromName}`,
      fields: [['From', `${fromName}${sender.phone ? ' · ' + maskPhone(sender.phone) : ''}`], ...(note ? [['Note', note]] : []), ...(reqId ? [['For', 'Your money request']] : []), ['Sender’s ref', ref]] });
    if (reqId) run('UPDATE money_requests SET paid_ref = ? WHERE id = ?', ref, reqId);
    return { out, inn };
  });
  if (reqId) notify(to.id, 'requestPaid', { amount, by: fromName, note, ref: getTxn(ids.inn).ref });
  else notify(to.id, 'transferIn', { amount, from: fromName, note, ref: getTxn(ids.inn).ref });
  notify(sender.id, 'transferOut', { amount, to: toName, ref: getTxn(ids.out).ref });
  if (amount >= 20_000) tgAlert('deposits', `💸 Transfer ₦${amount.toLocaleString('en-NG')}${reqId ? ' (request)' : ''}`, [`${sender.name} → ${to.name}`], 'admin/transactions');
  return ids;
}

router.post('/transfer/lookup', limit, requireVerified, (req, res) => {
  const u = findRecipient(req.body?.to, req.user);
  res.json({ name: shortName(u.name) });
});

router.post('/transfer', limit, requireVerified, async (req, res) => {
  const to = findRecipient(req.body?.to, req.user);
  const amount = amountOf(req.body?.amount);
  const note = cleanNote(req.body?.note);
  const ids = await sendMoney(req.user, to, amount, note, req.body?.pin);
  res.json({ transaction: publicTxn(getTxn(ids.out)), user: publicUser(getUser(req.user.id)) });
});

/* ---------------- Requests ---------------- */
const statusOf = r => (r.status === 'open' && r.expires_at <= now() ? 'expired' : r.status);
function publicRequest(r, viewer) {
  const from = get('SELECT name FROM users WHERE id = ?', r.from_user), to = r.to_user ? get('SELECT name FROM users WHERE id = ?', r.to_user) : null;
  const paidBy = r.paid_by ? get('SELECT name FROM users WHERE id = ?', r.paid_by) : null;
  const mine = r.from_user === viewer.id;
  return {
    id: r.id, amount: toNaira(r.amount_kobo), note: r.note || '', status: statusOf(r), createdAt: r.created_at, expiresAt: r.expires_at,
    from: shortName(from?.name), to: to ? shortName(to.name) : null, link: !r.to_user, mine,
    ...(mine && r.link_token ? { url: `${config.publicUrl}/r/${r.link_token}` } : {}),
    ...(paidBy ? { paidBy: shortName(paidBy.name) } : {}),
  };
}

router.post('/requests', reqLimit, requireVerified, (req, res) => {
  if (!config.transfer.enabled) throw new HttpError(503, 'Sending and requesting money is paused right now.', { code: 'SERVICE_OFF' });
  const b = req.body || {}, share = b.share === true;
  if (looksLikeStaff(req.user)) throw new HttpError(403, 'Requests can’t be sent from an account name that looks like Master VTU staff. Contact support to change your name.', { code: 'NAME_NOT_ALLOWED' });
  const amount = amountOf(b.amount);
  const note = cleanNote(b.note);
  if (get('SELECT COUNT(*) AS n FROM money_requests WHERE from_user = ? AND created_at >= ?', req.user.id, lagosDayStart()).n >= REQUESTS_PER_DAY) {
    throw new HttpError(429, `You can make up to ${REQUESTS_PER_DAY} requests a day. Try again tomorrow.`, { code: 'REQUEST_LIMIT' });
  }
  let to = null;
  if (!share) {
    to = findRecipient(b.to, req.user);
    // A customer who blocked you never hears from you (the same answer as any refusal, so blocking isn't revealed).
    if (get('SELECT 1 FROM request_blocks WHERE user_id = ? AND blocked_id = ?', to.id, req.user.id)) throw new HttpError(403, 'You can’t send a request to this customer.', { field: 'to' });
    if (get(`SELECT COUNT(*) AS n FROM money_requests WHERE from_user = ? AND to_user = ? AND status = 'open' AND expires_at > ?`, req.user.id, to.id, now()).n >= OPEN_PER_PERSON) {
      throw new HttpError(429, `You already have ${OPEN_PER_PERSON} requests waiting with this person. Wait for them to answer.`, { field: 'to', code: 'REQUEST_LIMIT' });
    }
  }
  const id = newId('rq');
  const token = share ? crypto.randomBytes(18).toString('base64url') : null;
  run(`INSERT INTO money_requests (id, from_user, to_user, link_token, amount_kobo, note, created_at, expires_at) VALUES (?,?,?,?,?,?,?,?)`,
    id, req.user.id, to?.id || null, token, toKobo(amount), note || null, now(), new Date(Date.now() + REQUEST_DAYS * 86_400_000).toISOString());
  if (to) notify(to.id, 'moneyRequest', { id, amount, from: shortName(req.user.name), note });
  res.status(201).json({ request: publicRequest(get('SELECT * FROM money_requests WHERE id = ?', id), req.user) });
});

router.get('/requests', (req, res) => {
  const incoming = all(`SELECT * FROM money_requests WHERE to_user = ? AND status = 'open' AND expires_at > ? ORDER BY created_at DESC LIMIT 20`, req.user.id, now());
  const outgoing = all(`SELECT * FROM money_requests WHERE from_user = ? ORDER BY created_at DESC LIMIT 20`, req.user.id);
  res.json({ incoming: incoming.map(r => publicRequest(r, req.user)), outgoing: outgoing.map(r => publicRequest(r, req.user)) });
});

/** A request this customer may see: their own, one sent to them, or a shared link they have the token for. */
function requestFor(user, id, token) {
  const r = get('SELECT * FROM money_requests WHERE id = ?', String(id || ''));
  const ok = r && (r.from_user === user.id || r.to_user === user.id || (!r.to_user && token && r.link_token === String(token)));
  if (!ok) throw new HttpError(404, 'This request wasn’t found. It may have been cancelled.', { code: 'REQUEST_NOT_FOUND' });
  return r;
}
router.get('/requests/link/:token', reqLimit, (req, res) => {
  const r = get('SELECT * FROM money_requests WHERE link_token = ?', String(req.params.token || ''));
  if (!r) throw new HttpError(404, 'This request link isn’t valid. Check that you copied all of it.', { code: 'REQUEST_NOT_FOUND' });
  res.json({ request: publicRequest(r, req.user) });
});
router.get('/requests/:id', reqLimit, (req, res) => res.json({ request: publicRequest(requestFor(req.user, req.params.id), req.user) }));

router.post('/requests/:id/pay', limit, requireVerified, async (req, res) => {
  const r = requestFor(req.user, req.params.id, req.body?.token);
  if (r.from_user === req.user.id) throw bad('You can’t pay your own request.');
  if (statusOf(r) !== 'open') throw new HttpError(409, 'This request was already paid, cancelled or has expired.', { code: 'REQUEST_CLOSED' });
  const to = get(`SELECT * FROM users WHERE id = ? AND status = 'active'`, r.from_user);
  if (!to) throw new HttpError(409, 'This customer can’t receive money right now.', { code: 'REQUEST_CLOSED' });
  const ids = await sendMoney(req.user, to, toNaira(r.amount_kobo), r.note || '', req.body?.pin, { reqId: r.id });
  res.json({ transaction: publicTxn(getTxn(ids.out)), user: publicUser(getUser(req.user.id)), request: publicRequest(get('SELECT * FROM money_requests WHERE id = ?', r.id), req.user) });
});

router.post('/requests/:id/decline', reqLimit, (req, res) => {
  const r = requestFor(req.user, req.params.id);
  if (r.to_user !== req.user.id) throw bad('Only the person asked can decline this request.');
  const changed = run(`UPDATE money_requests SET status = 'declined', closed_at = ? WHERE id = ? AND status = 'open'`, now(), r.id).changes;
  if (req.body?.block === true) run('INSERT OR IGNORE INTO request_blocks (user_id, blocked_id, created_at) VALUES (?,?,?)', req.user.id, r.from_user, now());
  if (req.body?.block === true) run(`UPDATE money_requests SET status = 'declined', closed_at = ? WHERE to_user = ? AND from_user = ? AND status = 'open'`, now(), req.user.id, r.from_user);
  if (changed) notify(r.from_user, 'requestDeclined', { amount: toNaira(r.amount_kobo), by: shortName(req.user.name) });
  res.json({ ok: true, blocked: req.body?.block === true });
});

router.post('/requests/:id/cancel', reqLimit, (req, res) => {
  const r = requestFor(req.user, req.params.id);
  if (r.from_user !== req.user.id) throw bad('Only the person who made the request can cancel it.');
  run(`UPDATE money_requests SET status = 'cancelled', closed_at = ? WHERE id = ? AND status = 'open'`, now(), r.id);
  res.json({ request: publicRequest(get('SELECT * FROM money_requests WHERE id = ?', r.id), req.user) });
});

/** For the link preview (/r/<token>): who is asking for how much. */
export function requestPreview(token) {
  const r = get('SELECT * FROM money_requests WHERE link_token = ?', String(token || ''));
  if (!r) return null;
  return { from: shortName(get('SELECT name FROM users WHERE id = ?', r.from_user)?.name) || 'Someone', amount: toNaira(r.amount_kobo), note: r.note || '', status: statusOf(r) };
}

export default router;
