import { Router } from 'express';
import config from '../config.js';
import { get, all, run, tx } from '../db.js';
import { requireAuth, requireVerified, hashSecret, verifySecret, destroyAllSessions, createSession, rateLimit } from '../security.js';
import { creditWallet, getTxn, getUser, publicTxn, publicUser } from '../ledger.js';
import { ALL_TXN_SERVICES, SERVICES } from '../catalog.js';
import { savingsSummary, payMaturedSavings } from '../extras.js';
import { startFunding, confirmPayment } from '../paystack.js';
import { dvaOn, ensureDva, publicDva } from '../dva.js';
import { dashboardHighlights } from '../highlights.js';
import { shouldAskReview, snoozeReview, submitReview, onboarding, networkStatus } from '../engage.js';
const PURCHASES = SERVICES.map(s => "'" + s + "'").join(','); // real purchases (not top-ups, reserves or adjustments)
import { HttpError, bad, cleanName, isPhone, normalizePhone, likeEscape, newId, now, parseAmount, toCSV, toKobo, toNaira } from '../util.js';
import { notify } from '../notify.js';
import { tgAlert } from '../telegram.js';
import { closeAccount, closeBlocker } from '../closeAccount.js';
import { checkinStatus, doCheckin, pointsSavedKobo, pointsHistory } from '../checkin.js';
import { inbox, unreadCount, pushConfigured, publicVapidKey, sendPush } from '../inbox.js';
import { whatsappReady, createLinkCode, linkStatus, updateLink, unlink } from '../whatsapp.js';

const router = Router();
router.use(requireAuth);
const secretLimit = rateLimit({ name: 'secret', windowMs: 15 * 60_000, max: 20 });

/* ---------------- Profile ---------------- */
router.get('/me', (req, res) => res.json({ user: publicUser(req.user) }));

router.patch('/me', (req, res) => {
  const name = cleanName(req.body?.name);
  const phone = normalizePhone(req.body?.phone);
  if (name.length < 2 || name.length > 80 || !/\p{L}/u.test(name)) throw bad('Enter your name or a username (at least 2 letters).', 'name');
  if (!isPhone(phone)) throw bad('Enter a valid 11-digit number.', 'phone');
  if (get('SELECT 1 FROM users WHERE phone = ? AND id <> ?', phone, req.user.id)) throw new HttpError(409, 'This number belongs to another account.', { field: 'phone' });
  run('UPDATE users SET name = ?, phone = ? WHERE id = ?', name, phone, req.user.id);
  res.json({ user: publicUser(getUser(req.user.id)) });
});

/** Notification preferences: { emailReceipts?: boolean, emailReminders?: boolean, dailyNotice?: boolean } */
router.patch('/me/preferences', (req, res) => {
  const b = req.body || {};
  if (typeof b.emailReceipts !== 'boolean' && typeof b.emailReminders !== 'boolean' && typeof b.dailyNotice !== 'boolean') throw bad('Choose on or off.', 'emailReceipts');
  if (typeof b.dailyNotice === 'boolean') run('UPDATE users SET daily_notice = ? WHERE id = ?', b.dailyNotice ? 1 : 0, req.user.id);
  if (typeof b.emailReceipts === 'boolean') run('UPDATE users SET email_receipts = ? WHERE id = ?', b.emailReceipts ? 1 : 0, req.user.id);
  if (typeof b.emailReminders === 'boolean') run('UPDATE users SET email_reminders = ? WHERE id = ?', b.emailReminders ? 1 : 0, req.user.id);
  res.json({ user: publicUser(getUser(req.user.id)) });
});

/* ---------------- Notifications (the bell) and phone notifications ---------------- */
router.get('/notifications', (req, res) => {
  const list = all('SELECT id, kind, title, body, link, read_at, created_at FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 40', req.user.id)
    .map(n => ({ id: n.id, kind: n.kind, title: n.title, body: n.body, link: n.link, read: !!n.read_at, createdAt: n.created_at }));
  res.json({ notifications: list, unread: unreadCount(req.user.id), push: { available: pushConfigured(), key: publicVapidKey(), devices: get('SELECT COUNT(*) AS n FROM push_subs WHERE user_id = ?', req.user.id).n } });
});
router.post('/notifications/read', (req, res) => {
  if (req.body?.id) run('UPDATE notifications SET read_at = ? WHERE id = ? AND user_id = ? AND read_at IS NULL', now(), String(req.body.id), req.user.id);
  else run('UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL', now(), req.user.id);
  res.json({ unread: unreadCount(req.user.id) });
});
/** Turn on phone/computer notifications for this browser: { endpoint, keys: { p256dh, auth } } from PushManager. */
router.post('/push/subscribe', secretLimit, (req, res) => {
  if (!pushConfigured()) throw new HttpError(503, 'Phone notifications aren’t available yet.');
  const { endpoint, keys } = req.body || {};
  if (!/^https:\/\/[^\s]{10,1000}$/.test(String(endpoint || '')) || !/^[A-Za-z0-9_-]{40,200}$/.test(String(keys?.p256dh || '')) || !/^[A-Za-z0-9_-]{10,60}$/.test(String(keys?.auth || ''))) throw bad('Invalid subscription.', 'endpoint');
  run(`INSERT INTO push_subs (id, user_id, endpoint, p256dh, auth, ua, created_at) VALUES (?,?,?,?,?,?,?)
       ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth, ua = excluded.ua`,
    newId('ps'), req.user.id, endpoint, keys.p256dh, keys.auth, String(req.get('user-agent') || '').slice(0, 200), now());
  res.json({ ok: true });
});
router.post('/push/unsubscribe', (req, res) => {
  run('DELETE FROM push_subs WHERE user_id = ? AND endpoint = ?', req.user.id, String(req.body?.endpoint || ''));
  res.json({ ok: true });
});
router.post('/push/test', secretLimit, async (req, res) => {
  const n = await sendPush(req.user.id, { title: `${config.brand}: notifications are on 🎉`, body: 'You’ll get a message here when your orders are delivered or your wallet is funded.', link: 'app' });
  res.json({ sent: n });
});

/* ---------------- Profile photo ----------------
   The app shrinks the photo to a small square on the phone first, so uploads stay tiny. Only real JPEG/PNG/WebP
   images up to 200 KB are accepted. Photos are only shown to the customer themselves and to admins. */
const IMAGE_MAGIC = { 'image/jpeg': [0xff, 0xd8, 0xff], 'image/png': [0x89, 0x50, 0x4e, 0x47], 'image/webp': [0x52, 0x49, 0x46, 0x46] };
/* WhatsApp: link this account to the customer's WhatsApp, set the daily tap-only limit, or unlink. */
const waOn = () => { if (!whatsappReady()) throw new HttpError(404, 'WhatsApp is not available yet.'); };
router.get('/me/whatsapp', (req, res) => { waOn(); res.json(linkStatus(req.user.id)); });
router.post('/me/whatsapp/link', requireVerified, secretLimit, (req, res) => { waOn(); res.json(createLinkCode(req.user.id)); });
router.patch('/me/whatsapp', (req, res) => { waOn(); res.json(updateLink(req.user.id, req.body || {})); });
router.delete('/me/whatsapp', (req, res) => { waOn(); unlink(req.user.id); res.json(linkStatus(req.user.id)); });

/** The customer is using the installed app (home-screen icon): ticks "Install the app" in Get started. */
router.post('/me/installed', (req, res) => {
  if (!req.user.installed_at) run('UPDATE users SET installed_at = ? WHERE id = ?', now(), req.user.id);
  res.json({ ok: true });
});

router.post('/me/avatar', secretLimit, (req, res) => {
  const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(req.body?.image || ''));
  if (!m) throw bad('Choose a JPG, PNG or WebP photo.', 'image');
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length < 100 || buf.length > 200 * 1024) throw bad('That photo is too large. Please choose another one.', 'image');
  if (!IMAGE_MAGIC[m[1]].every((b, i) => buf[i] === b) || (m[1] === 'image/webp' && buf.subarray(8, 12).toString('latin1') !== 'WEBP')) throw bad('That file isn’t a valid photo.', 'image');
  const at = now();
  run(`INSERT INTO avatars (user_id, mime, data, updated_at) VALUES (?,?,?,?)
       ON CONFLICT(user_id) DO UPDATE SET mime = excluded.mime, data = excluded.data, updated_at = excluded.updated_at`, req.user.id, m[1], buf, at);
  run('UPDATE users SET avatar_at = ? WHERE id = ?', at, req.user.id);
  res.json({ user: publicUser(getUser(req.user.id)) });
});
router.delete('/me/avatar', (req, res) => {
  run('DELETE FROM avatars WHERE user_id = ?', req.user.id);
  run('UPDATE users SET avatar_at = NULL WHERE id = ?', req.user.id);
  res.json({ user: publicUser(getUser(req.user.id)) });
});
/** A profile photo: visible to its owner and to admins only. */
router.get('/avatar/:id', (req, res) => {
  if (req.params.id !== req.user.id && req.user.role !== 'admin') throw new HttpError(404, 'Not found.');
  const a = get('SELECT mime, data FROM avatars WHERE user_id = ?', req.params.id);
  if (!a) throw new HttpError(404, 'Not found.');
  res.set({ 'Content-Type': a.mime, 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': 'inline' }).send(Buffer.from(a.data));
});

router.post('/me/password', secretLimit, async (req, res) => {
  const current = String(req.body?.current || ''), next = String(req.body?.next || '');
  if (!(await verifySecret(current, req.user.pass_hash))) throw new HttpError(400, 'Current password is incorrect.', { field: 'current' });
  if (next.length < 8 || next.length > 128) throw bad('Use 8 to 128 characters.', 'next');
  run('UPDATE users SET pass_hash = ? WHERE id = ?', await hashSecret(next), req.user.id);
  notify(req.user.id, 'passwordChanged', {});
  destroyAllSessions(req.user.id); // sign out other devices
  createSession(res, req.user.id, req);
  res.json({ ok: true });
});

/**
 * Delete my account (Settings): { password | pin, confirm: 'DELETE' }. Only with an empty wallet and nothing still in
 * progress, so no money is ever lost by accident. Rewards and points not yet used are given up.
 */
router.post('/me/delete', secretLimit, async (req, res) => {
  let u = getUser(req.user.id);
  const reason = String(req.body?.reason || '').trim().slice(0, 60), detail = String(req.body?.detail || '').trim().slice(0, 500);
  if (!reason) throw bad('Choose a reason. It helps us improve.', 'reason');
  if (reason === 'Other' && detail.length < 3) throw bad('Tell us the reason in a few words.', 'detail');
  if (String(req.body?.confirm || '').trim().toUpperCase() !== 'DELETE') throw bad('Type DELETE to confirm.', 'confirm');
  const password = String(req.body?.password || ''), pin = String(req.body?.pin || '');
  const ok = (password && await verifySecret(password, u.pass_hash)) || (/^\d{4}$/.test(pin) && u.pin_hash && await verifySecret(pin, u.pin_hash));
  if (!ok) throw new HttpError(400, password ? 'That password is incorrect.' : 'Enter your password (or your 4-digit PIN).', { field: 'password' });
  if (u.role === 'admin') throw new HttpError(400, 'Admin accounts can’t be deleted here. Ask the owner to remove your admin access first.');
  const { closeCashLinksFor } = await import('./transfer.js');
  if (closeCashLinksFor(u.id)) u = getUser(u.id); // unclaimed money links come back to the wallet first
  const blocker = closeBlocker(u);
  if (blocker) throw new HttpError(409, blocker, { code: 'BUSY' });
  const money = u.wallet_kobo + (u.reserve_kobo || 0);
  if (money > 0) throw new HttpError(409, `Your wallet still has ₦${toNaira(money).toLocaleString('en-NG')}. Withdraw it to your bank or spend it first, then delete your account.`, { code: 'HAS_BALANCE', extra: { balance: toNaira(money) } });
  closeAccount(u, { by: 'Customer', note: 'Deleted by the customer' });
  // Why customers leave: kept without their details, so the owner can improve the service.
  run('INSERT INTO account_deletions (id, user_id, reason, detail, tier, created_at) VALUES (?, ?, ?, ?, ?, ?)', newId('del'), u.id, reason, detail, u.tier || 'personal', now());
  tgAlert('accountDeletions', '🗑 A customer deleted their account', [`Reason: ${reason}`, ...(detail ? [`“${detail.slice(0, 200)}”`] : [])], 'admin/users');
  res.clearCookie?.('mt_session');
  res.json({ ok: true });
});

const weakPin = p => /^(\d)\1{3}$/.test(p) || ['1234', '4321', '0123', '9876', '1212'].includes(p);
router.post('/me/pin', secretLimit, async (req, res) => {
  const pin = String(req.body?.pin || ''), current = String(req.body?.current || '');
  if (req.user.pin_hash) {
    const ok = (await verifySecret(current, req.user.pin_hash)) || (await verifySecret(current, req.user.pass_hash));
    if (!ok) throw new HttpError(400, 'That doesn’t match your current PIN or password.', { field: 'current' });
  }
  if (!/^\d{4}$/.test(pin)) throw bad('Your PIN must be exactly 4 digits.', 'pin');
  if (weakPin(pin)) throw bad('That PIN is too easy to guess.', 'pin');
  run('UPDATE users SET pin_hash = ?, pin_attempts = 0, pin_locked_until = NULL WHERE id = ?', await hashSecret(pin), req.user.id);
  notify(req.user.id, 'pinChanged', { first_time: !req.user.pin_hash });
  res.json({ user: publicUser(getUser(req.user.id)) });
});

router.delete('/me/beneficiaries/:id', (req, res) => {
  run('DELETE FROM beneficiaries WHERE id = ? AND user_id = ?', req.params.id, req.user.id);
  res.json({ user: publicUser(getUser(req.user.id)) });
});

/* ---------------- Dashboard ---------------- */
router.get('/dashboard', (req, res) => {
  const uid = req.user.id;
  payMaturedSavings(uid); // pay out anything that has just matured, so the balance shown is current
  const start = new Date(); start.setHours(0, 0, 0, 0); start.setDate(start.getDate() - 6);
  const monthStart = new Date(); monthStart.setHours(0, 0, 0, 0); monthStart.setDate(1);
  const debits = all(`SELECT total_kobo, created_at FROM transactions WHERE user_id = ? AND direction = 'debit' AND status = 'success' AND service IN (${PURCHASES}) AND created_at >= ?`,
    uid, (start < monthStart ? start : monthStart).toISOString());
  const days = Array.from({ length: 7 }, (_, i) => { const d = new Date(start); d.setDate(d.getDate() + i); return d; });
  const chart = days.map(d => {
    const end = new Date(d); end.setDate(end.getDate() + 1);
    const total = debits.filter(t => new Date(t.created_at) >= d && new Date(t.created_at) < end).reduce((s, t) => s + t.total_kobo, 0);
    return { date: d.toISOString(), total: toNaira(total) };
  });
  const month = debits.filter(t => new Date(t.created_at) >= monthStart);
  // Where the money went this month, and what Master VTU saved them (discounts, deals, promos, points, cashback).
  const mStart = monthStart.toISOString();
  const bySvc = all(`SELECT service, COUNT(*) AS n, SUM(total_kobo) AS s FROM transactions WHERE user_id = ? AND direction = 'debit' AND status = 'success' AND service IN (${PURCHASES}) AND created_at >= ? GROUP BY service ORDER BY s DESC`, uid, mStart);
  const airtimeSaved = all(`SELECT total_kobo, fields FROM transactions WHERE user_id = ? AND service = 'airtime' AND direction = 'debit' AND status = 'success' AND created_at >= ?`, uid, mStart)
    .reduce((s, t) => { try { const v = Number(String(JSON.parse(t.fields).find(([k]) => k === 'Airtime value')?.[1] || '').replace(/[^\d.]/g, '')); return s + (v ? Math.max(0, Math.round(v * 100) - t.total_kobo) : 0); } catch { return s; } }, 0);
  const okUse = table => get(`SELECT COALESCE(SUM(u.discount_kobo),0) AS s FROM ${table} u JOIN transactions t ON t.id = u.txn_id WHERE u.user_id = ? AND t.status = 'success' AND u.created_at >= ?`, uid, mStart).s;
  const cashback = get(`SELECT COALESCE(SUM(amount_kobo),0) AS s FROM rewards_ledger WHERE user_id = ? AND kind = 'cashback' AND created_at >= ?`, uid, mStart).s;
  const savedKobo = airtimeSaved + okUse('deal_uses') + okUse('promo_uses') + pointsSavedKobo(uid, mStart) + cashback;
  const funded = get(`SELECT COALESCE(SUM(total_kobo),0) AS s FROM transactions WHERE user_id = ? AND service = 'funding'`, uid).s;
  const recent = all('SELECT * FROM transactions WHERE user_id = ? ORDER BY created_at DESC LIMIT 6', uid).map(t => publicTxn(t));
  res.json({
    user: publicUser(getUser(uid)), chart, recent,
    monthSpent: toNaira(month.reduce((s, t) => s + t.total_kobo, 0)), monthOrders: month.length, totalFunded: toNaira(funded),
    monthByService: bySvc.map(r => ({ service: r.service, orders: r.n, total: toNaira(r.s) })), monthSaved: toNaira(Math.max(0, savedKobo)),
    checkin: checkinStatus(req.user),
    savings: savingsSummary(uid),
    highlights: (() => { try { return dashboardHighlights(req.user); } catch (err) { console.error('[highlights]', err.message); return []; } })(),
    askReview: (() => { try { return shouldAskReview(getUser(uid)); } catch (err) { console.error('[review]', err.message); return false; } })(),
    onboarding: (() => { try { return onboarding(getUser(uid)); } catch (err) { console.error('[onboarding]', err.message); return null; } })(),
    netStatus: (() => { try { return networkStatus(); } catch { return []; } })(),
  });
});

/* ---------------- Reviews (asked on the dashboard after 5 successful purchases) ---------------- */
router.post('/reviews', requireVerified, rateLimit({ windowMs: 3600_000, max: 5, name: 'review' }), (req, res) => {
  res.json(submitReview(getUser(req.user.id), req.body || {}));
});
router.post('/reviews/later', (req, res) => { snoozeReview(req.user.id); res.json({ ok: true }); });

/* ---------------- Daily check-in ---------------- */
router.get('/checkin', (req, res) => res.json({ ...checkinStatus(req.user), history: pointsHistory(req.user.id) }));
router.post('/checkin', requireVerified, (req, res) => {
  const r = doCheckin(req.user);
  res.json({ ...r, history: pointsHistory(req.user.id), user: publicUser(getUser(req.user.id)) });
});

/* ---------------- Transactions ---------------- */
function txnFilters(q, userId) {
  const where = [], params = [];
  if (userId) { where.push('t.user_id = ?'); params.push(userId); }
  if (q.service && ALL_TXN_SERVICES.includes(q.service)) { where.push('t.service = ?'); params.push(q.service); }
  if (q.direction === 'credit' || q.direction === 'debit') { where.push('t.direction = ?'); params.push(q.direction); }
  if (['success', 'pending', 'failed', 'refunded'].includes(q.status)) { where.push('t.status = ?'); params.push(q.status); }
  if (q.q) {
    const like = '%' + likeEscape(String(q.q).slice(0, 80)) + '%';
    where.push(`(t.title LIKE ? ESCAPE '\\' OR t.ref LIKE ? ESCAPE '\\' OR t.fields LIKE ? ESCAPE '\\' OR u.name LIKE ? ESCAPE '\\')`);
    params.push(like, like, like, like);
  }
  return { sql: where.length ? 'WHERE ' + where.join(' AND ') : '', params };
}
export function queryTxns(q, userId, limit) {
  const f = txnFilters(q, userId);
  return all(`SELECT t.*, u.name AS user_name FROM transactions t LEFT JOIN users u ON u.id = t.user_id ${f.sql} ORDER BY t.created_at DESC LIMIT ?`, ...f.params, limit);
}
export function sendTxnCSV(res, rows, name, withUser) {
  const head = ['Date', 'Reference', ...(withUser ? ['Customer'] : []), 'Service', 'Description', 'Direction', 'Amount', 'Fee', 'Total', 'Status', 'Balance after'];
  const body = rows.map(t => [t.created_at, t.ref, ...(withUser ? [t.user_name] : []), t.service, t.title, t.direction,
    toNaira(t.amount_kobo), toNaira(t.fee_kobo), toNaira(t.total_kobo), t.status, toNaira(t.balance_after_kobo)]);
  res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${name}"` });
  res.send(toCSV([head, ...body]));
}

router.get('/transactions', (req, res) => {
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 500);
  res.json({ transactions: queryTxns(req.query, req.user.id, limit).map(t => publicTxn(t)) });
});
router.get('/transactions.csv', (req, res) => {
  sendTxnCSV(res, queryTxns(req.query, req.user.id, 10_000), `master-tech-transactions-${new Date().toISOString().slice(0, 10)}.csv`, false);
});
router.get('/transactions/:id', (req, res) => {
  const t = getTxn(req.params.id);
  if (!t || (t.user_id !== req.user.id && req.user.role !== 'admin')) throw new HttpError(404, 'Transaction not found.');
  res.json({ transaction: publicTxn(t, { withUser: req.user.role === 'admin' }) });
});

/* ---------------- Referrals ---------------- */
router.get('/referrals', (req, res) => {
  // How far each friend is towards the referral bonus: their successful purchases (what they paid), not wallet top-ups.
  const svcList = SERVICES.map(s => `'${s}'`).join(',');
  const referred = all(`SELECT u.name, u.created_at, u.ref_bonus_paid,
      (SELECT COALESCE(SUM(t.total_kobo), 0) FROM transactions t WHERE t.user_id = u.id AND t.direction = 'debit' AND t.status = 'success' AND t.service IN (${svcList})) AS spent_kobo,
      (SELECT COUNT(*) FROM transactions t WHERE t.user_id = u.id AND t.direction = 'debit' AND t.status = 'pending' AND t.service IN (${svcList})) AS pending
    FROM users u WHERE u.referred_by = ? ORDER BY u.created_at DESC`, req.user.id)
    .map(u => {
      const [f, l] = u.name.split(' ');
      return { name: `${f} ${l ? l[0] + '.' : ''}`.trim(), createdAt: u.created_at, bonusPaid: !!u.ref_bonus_paid,
        ...(u.ref_bonus_paid ? {} : { spent: toNaira(u.spent_kobo), pendingOrders: u.pending }) };
    });
  const earned = get(`SELECT COALESCE(SUM(total_kobo),0) AS s FROM transactions WHERE user_id = ? AND service = 'referral'`, req.user.id).s;
  res.json({ code: req.user.referral_code, referred, earned: toNaira(earned), bonus: config.fees.referralBonus, minSpend: config.fees.referralMinSpend });
});

/* ---------------- Wallet funding with Paystack ---------------- */
const fundLimit = rateLimit({ name: 'fund', windowMs: 15 * 60_000, max: 20 });
/** Starts a card/bank payment; the browser then goes to Paystack's checkout page. */
router.post('/wallet/paystack/init', fundLimit, requireVerified, async (req, res) => {
  const amount = parseAmount(req.body?.amount);
  res.json(await startFunding(req.user, amount));
});
/** Called when the customer comes back from Paystack: confirms with Paystack and credits the wallet once. */
router.post('/wallet/paystack/verify', fundLimit, async (req, res) => {
  const reference = String(req.body?.reference || '');
  const p = get('SELECT user_id FROM payments WHERE reference = ?', reference);
  if (!p || p.user_id !== req.user.id) throw new HttpError(404, 'Payment not found.');
  const r = await confirmPayment(reference);
  const t = r.payment?.txn_id ? getTxn(r.payment.txn_id) : null;
  res.json({ status: r.status, transaction: t ? publicTxn(t) : null, user: publicUser(getUser(req.user.id)) });
});

/** Your own bank account for transfers (created now if it isn't ready yet). */
router.get('/wallet/dva', fundLimit, requireVerified, async (req, res) => {
  if (!dvaOn()) throw new HttpError(404, 'Bank transfer funding is not available.');
  const u = getUser(req.user.id);
  // Try again now if the last attempt failed (not while Paystack needs the customer's identity).
  const bank = !u.dva_number && u.dva_status !== 'needs_id' ? await ensureDva(u.id) : publicDva(u);
  res.json({ bank, fee: { percent: config.dva.feePercent, cap: config.dva.feeCap, min: config.dva.feeMin } });
});

/* ---------------- Wallet funding (demo) ----------------
   In production, wallets are credited by the payment-gateway webhook (see routes/webhooks.js). */
router.post('/wallet/fund', requireVerified, (req, res) => {
  if (!config.demoMode) throw new HttpError(403, 'Instant top-up is disabled. Fund your wallet by bank transfer.');
  // Never let free demo money buy real data/airtime from a real provider.
  if (config.provider !== 'mock') throw new HttpError(403, 'Instant demo top-up is off because real orders are switched on. Fund your wallet by bank transfer.', { code: 'DEMO_TOPUP_OFF' });
  const amount = parseAmount(req.body?.amount);
  const { minFunding, maxFunding } = config.fees;
  if (!(amount >= minFunding && amount <= maxFunding)) throw bad(`Enter an amount from ₦${minFunding.toLocaleString()} to ₦${maxFunding.toLocaleString()}.`, 'amount');
  const id = tx(() => creditWallet(req.user.id, toKobo(amount), { service: 'funding', title: 'Wallet top-up', fields: [['Method', 'Instant top-up (demo)']] }));
  res.json({ transaction: publicTxn(getTxn(id)), user: publicUser(getUser(req.user.id)) });
});

export default router;
