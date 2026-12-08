// Bulk SMS pages: what the customer can send, their sender names, recent messages and delivery reports.
// Sending itself goes through POST /purchase { service: 'sms' } so it gets the PIN check, wallet hold and refunds.
// Admin: approve or reject sender names, see the BulkSMSNigeria balance.
import { Router } from 'express';
import config from '../config.js';
import { all, get, run } from '../db.js';
import { requireAuth, requireAdmin, rateLimit } from '../security.js';
import { audit } from '../audit.js';
import { inbox } from '../inbox.js';
import { HttpError, bad, now } from '../util.js';
import {
  SMS_MAX_NUMBERS, SMS_MAX_PAGES, smsReady, smsMode, sendersFor, requestSender, publicSender, publicSms,
  dailyLimit, sentToday, deliveryReport, smsBalance, checkSender,
} from '../sms.js';

const HISTORY_SQL = `SELECT m.*, t.status, t.total_kobo FROM sms_messages m JOIN transactions t ON t.ref = m.ref`;

export const smsRoutes = Router();
smsRoutes.use('/sms', requireAuth);
smsRoutes.get('/sms', (req, res) => {
  const u = req.user;
  res.json({
    ready: smsReady() && config.services.sms !== false, mode: smsMode(),
    price: Number(config.fees.smsPrice), maxNumbers: SMS_MAX_NUMBERS, maxPages: SMS_MAX_PAGES,
    senders: sendersFor(u.id), defaultSender: config.sms.defaultSender || null,
    requests: all('SELECT * FROM sms_senders WHERE user_id = ? ORDER BY created_at DESC LIMIT 20', u.id).map(publicSender),
    dailyLeft: Math.max(0, dailyLimit(u) - sentToday(u.id)),
    history: all(`${HISTORY_SQL} WHERE m.user_id = ? ORDER BY m.created_at DESC LIMIT 15`, u.id).map(publicSms),
  });
});
smsRoutes.post('/sms/senders', rateLimit({ name: 'smsSender', windowMs: 60 * 60_000, max: 10 }), (req, res) => {
  const r = requestSender(req.user.id, req.body || {});
  res.status(201).json({ request: publicSender(r) });
});
smsRoutes.get('/sms/report/:ref', rateLimit({ name: 'smsReport', windowMs: 60_000, max: 20 }), async (req, res) => {
  const row = get(`${HISTORY_SQL} WHERE m.ref = ? AND m.user_id = ?`, String(req.params.ref), req.user.id);
  if (!row) throw new HttpError(404, 'Message not found.');
  if (row.status === 'failed') return res.json({ message: publicSms(row), refunded: true });
  try { res.json({ message: publicSms(row), report: await deliveryReport(row) }); }
  catch { throw new HttpError(503, 'We couldn’t get the delivery report right now. Please try again in a minute.'); }
});

/* ---------------- Admin ---------------- */
export const adminSmsRoutes = Router();
adminSmsRoutes.use('/admin/sms', requireAdmin);
adminSmsRoutes.get('/admin/sms', async (req, res) => {
  const status = ['pending', 'approved', 'rejected'].includes(req.query.status) ? req.query.status : 'pending';
  let balance = null, balanceError = null;
  try { balance = await smsBalance(); } catch (err) { balanceError = err.message; }
  const counts = Object.fromEntries(['pending', 'approved', 'rejected'].map(s => [s, get('SELECT COUNT(*) AS n FROM sms_senders WHERE status = ?', s).n]));
  const since = new Date(Date.now() - 30 * 86_400_000).toISOString();
  const month = get(`SELECT COUNT(*) AS orders, COALESCE(SUM(m.recipients * m.pages), 0) AS pages, COALESCE(SUM(t.total_kobo), 0) AS revenue, COALESCE(SUM(t.cost_kobo), 0) AS cost
                     FROM sms_messages m JOIN transactions t ON t.ref = m.ref WHERE t.status = 'success' AND m.created_at >= ?`, since);
  res.json({
    mode: smsMode(), on: config.services.sms !== false, defaultSender: config.sms.defaultSender || null,
    price: Number(config.fees.smsPrice), cost: Number(config.fees.smsCost), balance, balanceError, counts,
    month: { orders: month.orders, pages: month.pages, revenue: month.revenue / 100, profit: (month.revenue - month.cost) / 100 },
    senders: all(`SELECT s.*, u.name AS user_name, u.phone AS user_phone FROM sms_senders s JOIN users u ON u.id = s.user_id
                  WHERE s.status = ? ORDER BY s.created_at ${status === 'pending' ? 'ASC' : 'DESC'} LIMIT 200`, status)
      .map(r => ({ ...publicSender(r), userName: r.user_name, userPhone: r.user_phone })),
  });
});
adminSmsRoutes.post('/admin/sms/senders/:id/:action', (req, res) => {
  const { id, action } = req.params;
  if (!['approve', 'reject'].includes(action)) throw new HttpError(404, 'Not found.');
  const r = get('SELECT * FROM sms_senders WHERE id = ?', id);
  if (!r) throw new HttpError(404, 'Sender name not found.');
  if (r.status !== 'pending') throw new HttpError(409, 'This request was already decided.');
  const note = String(req.body?.note ?? '').trim().slice(0, 200);
  if (action === 'reject' && note.length < 3) throw bad('Tell the customer why.', 'note');
  if (action === 'approve') checkSender(r.sender); // still a safe name
  const status = action === 'approve' ? 'approved' : 'rejected';
  run(`UPDATE sms_senders SET status = ?, note = ?, decided_at = ? WHERE id = ? AND status = 'pending'`, status, note || null, now(), id);
  audit(req, `sms.sender.${action}`, r.sender, { user: r.user_id, note });
  inbox(r.user_id, status === 'approved'
    ? { title: `Sender name approved: ${r.sender}`, body: 'You can now send Bulk SMS with this name.', link: 'app/sms', kind: 'support' }
    : { title: `Sender name not approved: ${r.sender}`, body: note, link: 'app/sms', kind: 'support' });
  res.json({ sender: publicSender(get('SELECT * FROM sms_senders WHERE id = ?', id)) });
});
