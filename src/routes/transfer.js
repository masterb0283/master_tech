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
import { transferLimits, raiseHint } from '../idLimits.js';
import { notify } from '../notify.js';
import { tgAlert } from '../telegram.js';
import { HttpError, bad, maskPhone, newId, normalizePhone, now, parseAmount, toKobo, toNaira } from '../util.js';

const router = Router();
router.use(['/transfer', '/requests', '/cashlinks'], requireAuth);
const limit = rateLimit({ name: 'transfer', windowMs: 10 * 60_000, max: 30 });
const reqLimit = rateLimit({ name: 'mreq', windowMs: 10 * 60_000, max: 40 });
export const shortName = n => { const [f, l] = String(n || '').trim().split(/\s+/); return `${f || ''}${l ? ' ' + l[0] + '.' : ''}`.trim(); };

export const REQUEST_DAYS = 7, REQUESTS_PER_DAY = 10, OPEN_PER_PERSON = 3;

export function findRecipient(raw, sender) {
  const v = String(raw || '').trim();
  if (!v) throw bad('Enter their phone number or email.', 'to');
  const phone = normalizePhone(v);
  const u = get(`SELECT * FROM users WHERE status = 'active' AND (lower(email) = lower(?) OR phone = ? OR account_number = ?)`, v, phone, v.replace(/\s/g, ''));
  if (!u) throw new HttpError(404, 'No Master VTU customer found with that phone number or email.', { field: 'to' });
  if (u.id === sender.id) throw bad('That’s your own account.', 'to');
  if (!u.email_verified_at && !u.phone_verified_at) throw new HttpError(400, 'That customer hasn’t verified their account yet, so they can’t receive money.', { field: 'to' });
  return u;
}
export const lagosDayStart = () => { const d = new Date(Date.now() + 3600_000); d.setUTCHours(0, 0, 0, 0); return new Date(d.getTime() - 3600_000).toISOString(); };
/* Scam guards. A request or a note is what the other customer reads, so it must not pass for us or ask for secrets:
   no staff-looking requester names, and notes without links, phone numbers or PIN/OTP/BVN/password talk. */
const STAFF_NAME = /master\s*-?\s*vtu|\badmin|support|customer\s*care|help\s*desk|official|\bstaff\b|management/i;
const BAD_NOTE = /https?:|www\.|\b[a-z0-9-]+\.(com|ng|net|org|io|ly|me|link|xyz|app)\b|wa\.me|t\.me|master\s*-?\s*vtu|\badmin|customer\s*care|\bpin\b|\botp\b|\bbvn\b|\bnin\b|password|passcode|verif|unlock|activat|suspend|block(ed)? account|refund team/i;
export function cleanNote(raw) {
  const note = String(raw || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  if (note && (BAD_NOTE.test(note) || /(?:\d[\s.-]?){10,}/.test(note))) throw bad('Keep the note short and simple, e.g. “For lunch”. Links, phone numbers and words about PINs, codes or accounts aren’t allowed.', 'note');
  return note;
}
export const looksLikeStaff = user => user.role !== 'admin' && STAFF_NAME.test(String(user.name || ''));
export const amountOf = raw => {
  const t = config.transfer, amount = parseAmount(raw);
  if (!(amount >= t.min && amount <= t.max)) throw bad(`Enter an amount from ₦${t.min.toLocaleString()} to ₦${t.max.toLocaleString()}.`, 'amount');
  return amount;
};

/** Moves money from sender to recipient after the PIN check. With reqId, the request is closed in the same step (paid once). */
/** Money sent today (Nigerian day): transfers, request payments and money links. Refunded links don't count. */
const sentSoFar = userId => get(`SELECT COALESCE(SUM(total_kobo),0) AS s FROM transactions WHERE user_id = ? AND service = 'transfer' AND direction = 'debit'
  AND status NOT IN ('refunded','failed') AND created_at >= ?`, userId, lagosDayStart()).s;
function checkDaily(user, amount) {
  const u = get('SELECT id, id_checked_at FROM users WHERE id = ?', user.id) || user; // fresh: the owner may have just checked them
  const t = transferLimits(u), sent = sentSoFar(u.id);
  if (toKobo(amount) > toKobo(t.max)) throw new HttpError(400, `You can send up to ₦${t.max.toLocaleString()} at a time.${raiseHint(u)}`, { field: 'amount', code: 'DAILY_LIMIT' });
  if (sent + toKobo(amount) > toKobo(t.daily)) throw new HttpError(400, `You can send up to ₦${t.daily.toLocaleString()} a day. You have ₦${toNaira(Math.max(0, toKobo(t.daily) - sent)).toLocaleString()} left today.${raiseHint(u)}`, { field: 'amount', code: 'DAILY_LIMIT' });
}

/** Moves money from sender to recipient after the PIN check. With reqId, the request is closed in the same step (paid once).
 *  pinChecked: the PIN was already checked by the caller (the Telegram PIN page). */
export async function sendMoney(sender, to, amount, note, pin, { reqId = null, pinChecked = false } = {}) {
  const t = config.transfer;
  if (!t.enabled) throw new HttpError(503, 'Sending money is paused right now.', { code: 'SERVICE_OFF' });
  checkDaily(sender, amount);
  if (!pinChecked) await checkPin(sender, pin);

  const fromName = shortName(sender.name), toName = shortName(to.name);
  const ids = tx(() => {
    // Checked again inside the transaction, so transfers sent at the same moment can't pass the daily limit together.
    checkDaily(sender, amount);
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

/* ---------------- Send money by link ----------------
   The sender's money is held at once (a 'held' transfer). Anyone signed in (not the sender) can claim it once; a new
   person signs up first. Cancelled, or not claimed within LINK_DAYS: the full amount goes back to the sender. */
export const LINK_DAYS = 7, LINKS_OPEN_MAX = 10;
const hashToken = t => crypto.createHash('sha256').update(String(t)).digest('hex');
const linkUrl = token => `${config.publicUrl}/m/${token}`;
const dateNg = iso => new Date(iso).toLocaleDateString('en-NG', { day: 'numeric', month: 'short', year: 'numeric' });
function publicCashLink(l) {
  const claimer = l.claimed_by ? get('SELECT name FROM users WHERE id = ?', l.claimed_by) : null;
  return { id: l.id, amount: toNaira(l.amount_kobo), note: l.note || '', status: l.status === 'open' && l.expires_at <= now() ? 'expired' : l.status,
    createdAt: l.created_at, expiresAt: l.expires_at, claimedBy: claimer ? shortName(claimer.name) : null, closedAt: l.closed_at };
}
export const myCashLinks = userId => all('SELECT * FROM cash_links WHERE user_id = ? ORDER BY created_at DESC LIMIT 20', userId).map(publicCashLink);

/** Takes the money and returns the link (shown once: only its hash is kept). */
export async function createCashLink(sender, rawAmount, rawNote, pin, { pinChecked = false, via = 'app' } = {}) {
  if (!config.transfer.enabled) throw new HttpError(503, 'Sending money is paused right now.', { code: 'SERVICE_OFF' });
  const amount = amountOf(rawAmount), note = cleanNote(rawNote);
  if (get(`SELECT COUNT(*) AS n FROM cash_links WHERE user_id = ? AND status = 'open' AND expires_at > ?`, sender.id, now()).n >= LINKS_OPEN_MAX) {
    throw new HttpError(429, `You already have ${LINKS_OPEN_MAX} money links waiting to be claimed. Cancel one or wait for them to be claimed.`, { code: 'LINK_LIMIT' });
  }
  checkDaily(sender, amount);
  if (!pinChecked) await checkPin(sender, pin);
  const token = crypto.randomBytes(18).toString('base64url');
  const expires = new Date(Date.now() + LINK_DAYS * 86_400_000).toISOString();
  const id = tx(() => {
    checkDaily(sender, amount); // again inside the transaction (two at the same moment)
    const txnId = debitWallet(sender.id, { amountKobo: toKobo(amount), service: 'transfer', title: `Money link ₦${amount.toLocaleString('en-NG')}`, status: 'held',
      fields: [['Money link', 'Waiting to be claimed'], ...(note ? [['Note', note]] : []), ['Claim by', dateNg(expires)], ['If not claimed', 'The full amount comes back to your wallet']], again: 'app/send' });
    if (!txnId) throw new HttpError(402, 'Insufficient wallet balance.', { code: 'INSUFFICIENT', extra: { balance: toNaira(getUser(sender.id).wallet_kobo), total: amount } });
    const lid = newId('ml');
    run(`INSERT INTO cash_links (id, token_hash, user_id, txn_id, amount_kobo, note, via, created_at, expires_at) VALUES (?,?,?,?,?,?,?,?,?)`,
      lid, hashToken(token), sender.id, txnId, toKobo(amount), note || null, via, now(), expires);
    return lid;
  });
  notify(sender.id, 'moneyLinkMade', { amount, ref: getTxn(get('SELECT txn_id FROM cash_links WHERE id = ?', id).txn_id).ref, via, until: dateNg(expires) });
  return { ...publicCashLink(get('SELECT * FROM cash_links WHERE id = ?', id)), url: linkUrl(token) };
}

/** Gives a link's money back to the sender. Inside tx(). False if it was no longer open. */
function refundCashLink(l, why) {
  if (!run(`UPDATE cash_links SET status = ?, closed_at = ? WHERE id = ? AND status = 'open'`, why === 'cancelled' ? 'cancelled' : 'expired', now(), l.id).changes) return false;
  const t = getTxn(l.txn_id);
  if (!t || t.status !== 'held') return true;
  run('UPDATE users SET wallet_kobo = wallet_kobo + ? WHERE id = ?', t.total_kobo, t.user_id);
  const fields = [...JSON.parse(t.fields).filter(([k]) => !['Money link', 'If not claimed'].includes(k)), ['Money link', why === 'cancelled' ? 'You cancelled it' : `Not claimed within ${LINK_DAYS} days`], ['Refund', 'The full amount is back in your wallet']];
  run(`UPDATE transactions SET status = 'refunded', fields = ?, balance_after_kobo = balance_before_kobo WHERE id = ?`, JSON.stringify(fields), t.id);
  return true;
}
export function cancelCashLink(user, id) {
  const l = get('SELECT * FROM cash_links WHERE id = ? AND user_id = ?', String(id || ''), user.id);
  if (!l) throw new HttpError(404, 'Money link not found.');
  if (!tx(() => refundCashLink(l, 'cancelled'))) throw new HttpError(409, 'This link was already claimed or closed.', { code: 'LINK_CLOSED' });
}
/** Admin › Money: money links nobody has claimed yet (newest first). */
export function openCashLinksAdmin() {
  return all(`SELECT l.id, l.amount_kobo, l.note, l.via, l.created_at, l.expires_at, u.name, u.email, u.phone FROM cash_links l JOIN users u ON u.id = l.user_id
    WHERE l.status = 'open' ORDER BY l.created_at DESC LIMIT 100`).map(l => ({ id: l.id, amount: toNaira(l.amount_kobo), note: l.note || '', via: l.via || 'app',
    createdAt: l.created_at, expiresAt: l.expires_at, from: { name: l.name, email: l.email, phone: maskPhone(l.phone) } }));
}
/** Admin cancels a suspicious money link: the sender gets the full amount back and is told. */
export function adminCancelCashLink(id, reason) {
  const l = get('SELECT * FROM cash_links WHERE id = ?', String(id || ''));
  if (!l) throw new HttpError(404, 'Money link not found.');
  if (!tx(() => refundCashLink(l, 'cancelled'))) throw new HttpError(409, 'This link was already claimed or closed.', { code: 'LINK_CLOSED' });
  import('../inbox.js').then(({ inbox }) => inbox(l.user_id, { title: `Money link of ₦${toNaira(l.amount_kobo).toLocaleString('en-NG')} cancelled`, body: `Our team cancelled this link${reason ? ` (${reason})` : ''}. The full amount is back in your wallet.`, link: 'app/send', kind: 'info' })).catch(() => {});
  return l;
}
/** Account closing: the customer's open money links are cancelled and refunded first. Returns how many. */
export function closeCashLinksFor(userId) {
  return tx(() => all(`SELECT * FROM cash_links WHERE user_id = ? AND status = 'open'`, userId).filter(l => refundCashLink(l, 'cancelled')).length);
}
/** Refunds links nobody claimed in time (run by the regular checks in src/alerts.js). */
export function expireCashLinks() {
  let n = 0;
  for (const l of all(`SELECT * FROM cash_links WHERE status = 'open' AND expires_at <= ? LIMIT 500`, now())) {
    if (tx(() => refundCashLink(l, 'expired'))) { n++; notify(l.user_id, 'moneyLinkBack', { amount: toNaira(l.amount_kobo), days: LINK_DAYS }); }
  }
  return n;
}
const tokenOk = t => /^[A-Za-z0-9_-]{20,40}$/.test(String(t || ''));
const linkByToken = t => (tokenOk(t) ? get('SELECT * FROM cash_links WHERE token_hash = ?', hashToken(t)) : null);
/** What the person with the link sees before claiming. */
export function cashLinkInfo(token, viewer) {
  const l = linkByToken(token);
  if (!l) throw new HttpError(404, 'This money link isn’t valid. Check that you copied all of it.', { code: 'LINK_NOT_FOUND' });
  const from = get('SELECT name FROM users WHERE id = ?', l.user_id);
  return { ...publicCashLink(l), from: shortName(from?.name), mine: !!viewer && viewer.id === l.user_id, claimedBy: undefined };
}
/** Claims a link once: the money moves from the held transfer into the claimer's wallet. */
export function claimCashLink(user, token) {
  const l = linkByToken(token);
  if (!l) throw new HttpError(404, 'This money link isn’t valid. Check that you copied all of it.', { code: 'LINK_NOT_FOUND' });
  if (l.user_id === user.id) throw bad('This is your own money link. Share it with the person, or cancel it to get the money back.');
  const sender = getUser(l.user_id), fromName = shortName(sender?.name), toName = shortName(user.name);
  const inn = tx(() => {
    if (!run(`UPDATE cash_links SET status = 'claimed', claimed_by = ?, closed_at = ? WHERE id = ? AND status = 'open' AND expires_at > ?`, user.id, now(), l.id, now()).changes) {
      const cur = get('SELECT status, expires_at FROM cash_links WHERE id = ?', l.id);
      throw new HttpError(409, cur.status === 'claimed' ? 'This money link has already been claimed.' : 'This money link is no longer available. It was cancelled or not claimed in time.', { code: 'LINK_CLOSED' });
    }
    const t = getTxn(l.txn_id);
    if (!t || t.status !== 'held') throw new HttpError(409, 'This money link is no longer available.', { code: 'LINK_CLOSED' });
    const fields = [...JSON.parse(t.fields).filter(([k]) => !['Money link', 'Claim by', 'If not claimed'].includes(k)), ['Claimed by', `${toName}${user.phone ? ' · ' + maskPhone(user.phone) : ''}`]];
    run(`UPDATE transactions SET status = 'success', title = ?, fields = ? WHERE id = ?`, `Sent to ${toName} (money link)`, JSON.stringify(fields), t.id);
    return creditWallet(user.id, l.amount_kobo, { service: 'transfer', title: `Received from ${fromName}`,
      fields: [['From', `${fromName}${sender?.phone ? ' · ' + maskPhone(sender.phone) : ''}`], ...(l.note ? [['Note', l.note]] : []), ['By', 'Money link'], ['Sender’s ref', t.ref]] });
  });
  const amount = toNaira(l.amount_kobo);
  notify(user.id, 'transferIn', { amount, from: fromName, note: l.note || '', ref: getTxn(inn).ref });
  notify(l.user_id, 'moneyLinkClaimed', { amount, by: toName });
  if (amount >= 20_000) tgAlert('deposits', `💸 Money link ₦${amount.toLocaleString('en-NG')} claimed`, [`${sender?.name} → ${user.name}`], 'admin/transactions');
  return inn;
}
export function cashLinkPreview(token) {
  const l = linkByToken(token); if (!l) return null;
  const p = publicCashLink(l);
  return { from: shortName(get('SELECT name FROM users WHERE id = ?', l.user_id)?.name) || 'Someone', amount: p.amount, status: p.status };
}
const cashLimit = rateLimit({ name: 'cashlink', windowMs: 10 * 60_000, max: 20 });
router.get('/cashlinks', (req, res) => res.json({ links: myCashLinks(req.user.id), days: LINK_DAYS }));
router.post('/cashlinks', cashLimit, requireVerified, async (req, res) => {
  const link = await createCashLink(req.user, req.body?.amount, req.body?.note, req.body?.pin);
  res.status(201).json({ link, links: myCashLinks(req.user.id), user: publicUser(getUser(req.user.id)) });
});
router.delete('/cashlinks/:id', (req, res) => { cancelCashLink(req.user, req.params.id); res.json({ links: myCashLinks(req.user.id), user: publicUser(getUser(req.user.id)) }); });
router.get('/cashlinks/claim/:token', cashLimit, (req, res) => res.json({ link: cashLinkInfo(req.params.token, req.user) }));
router.post('/cashlinks/claim/:token', cashLimit, requireVerified, (req, res) => {
  const inn = claimCashLink(req.user, req.params.token);
  res.json({ transaction: publicTxn(getTxn(inn)), user: publicUser(getUser(req.user.id)) });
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

router.post('/requests', reqLimit, requireVerified, (req, res) => res.status(201).json({ request: makeRequest(req.user, req.body || {}) }));
/** Creates a request to a customer (to: phone/email) or a share link (share: true). Used by the app and the Telegram bot. */
export function makeRequest(user, b) {
  if (!config.transfer.enabled) throw new HttpError(503, 'Sending and requesting money is paused right now.', { code: 'SERVICE_OFF' });
  const share = b.share === true;
  if (looksLikeStaff(user)) throw new HttpError(403, 'Requests can’t be sent from an account name that looks like Master VTU staff. Contact support to change your name.', { code: 'NAME_NOT_ALLOWED' });
  const amount = amountOf(b.amount);
  const note = cleanNote(b.note);
  if (get('SELECT COUNT(*) AS n FROM money_requests WHERE from_user = ? AND created_at >= ?', user.id, lagosDayStart()).n >= REQUESTS_PER_DAY) {
    throw new HttpError(429, `You can make up to ${REQUESTS_PER_DAY} requests a day. Try again tomorrow.`, { code: 'REQUEST_LIMIT' });
  }
  let to = null;
  if (!share) {
    to = findRecipient(b.to, user);
    // A customer who blocked you never hears from you (the same answer as any refusal, so blocking isn't revealed).
    if (get('SELECT 1 FROM request_blocks WHERE user_id = ? AND blocked_id = ?', to.id, user.id)) throw new HttpError(403, 'You can’t send a request to this customer.', { field: 'to' });
    if (get(`SELECT COUNT(*) AS n FROM money_requests WHERE from_user = ? AND to_user = ? AND status = 'open' AND expires_at > ?`, user.id, to.id, now()).n >= OPEN_PER_PERSON) {
      throw new HttpError(429, `You already have ${OPEN_PER_PERSON} requests waiting with this person. Wait for them to answer.`, { field: 'to', code: 'REQUEST_LIMIT' });
    }
  }
  const id = newId('rq');
  const token = share ? crypto.randomBytes(18).toString('base64url') : null;
  run(`INSERT INTO money_requests (id, from_user, to_user, link_token, amount_kobo, note, created_at, expires_at) VALUES (?,?,?,?,?,?,?,?)`,
    id, user.id, to?.id || null, token, toKobo(amount), note || null, now(), new Date(Date.now() + REQUEST_DAYS * 86_400_000).toISOString());
  if (to) notify(to.id, 'moneyRequest', { id, amount, from: shortName(user.name), note });
  return publicRequest(get('SELECT * FROM money_requests WHERE id = ?', id), user);
}

router.get('/requests', (req, res) => {
  const incoming = all(`SELECT * FROM money_requests WHERE to_user = ? AND status = 'open' AND expires_at > ? ORDER BY created_at DESC LIMIT 20`, req.user.id, now());
  const outgoing = all(`SELECT * FROM money_requests WHERE from_user = ? ORDER BY created_at DESC LIMIT 20`, req.user.id);
  res.json({ incoming: incoming.map(r => publicRequest(r, req.user)), outgoing: outgoing.map(r => publicRequest(r, req.user)) });
});

/** A request this customer may see: their own, one sent to them, or a shared link they have the token for. */
export function requestFor(user, id, token) {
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

router.post('/requests/:id/decline', reqLimit, (req, res) => res.json(declineRequest(req.user, req.params.id, req.body?.block === true)));
/** The person asked declines (and may block the requester). Used by the app and the Telegram bot. */
export function declineRequest(user, id, block = false) {
  const r = requestFor(user, id);
  if (r.to_user !== user.id) throw bad('Only the person asked can decline this request.');
  const changed = run(`UPDATE money_requests SET status = 'declined', closed_at = ? WHERE id = ? AND status = 'open'`, now(), r.id).changes;
  if (block) {
    run('INSERT OR IGNORE INTO request_blocks (user_id, blocked_id, created_at) VALUES (?,?,?)', user.id, r.from_user, now());
    run(`UPDATE money_requests SET status = 'declined', closed_at = ? WHERE to_user = ? AND from_user = ? AND status = 'open'`, now(), user.id, r.from_user);
  }
  if (changed) notify(r.from_user, 'requestDeclined', { amount: toNaira(r.amount_kobo), by: shortName(user.name) });
  return { ok: true, blocked: block };
}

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
