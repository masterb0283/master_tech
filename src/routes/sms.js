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
  dailyLimit, sentToday, deliveryReport, smsBalance, checkSender, SAVED_KINDS, SAVED_MAX, publicSaved, cleanSaved, monthStats,
} from '../sms.js';
import { newId } from '../util.js';
import { listScheduled, scheduleSms, cancelScheduled, bdaySettings, saveBdaySettings, listContacts, addContacts, deleteContact, BDAY_MAX, SCHEDULE_DAYS } from '../smsExtras.js';
import { checkPin } from './services.js';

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
    month: monthStats(u.id),
    counts: Object.fromEntries(SAVED_KINDS.map(k => [k, get('SELECT COUNT(*) AS n FROM sms_saved WHERE user_id = ? AND kind = ?', u.id, k).n])),
  });
});
/** All sent messages, newest first, 30 per page. */
smsRoutes.get('/sms/history', (req, res) => {
  const page = Math.max(1, Math.min(1000, parseInt(req.query.page, 10) || 1));
  const rows = all(`${HISTORY_SQL} WHERE m.user_id = ? ORDER BY m.created_at DESC LIMIT 31 OFFSET ?`, req.user.id, (page - 1) * 30);
  res.json({ messages: rows.slice(0, 30).map(publicSms), page, more: rows.length > 30 });
});
/* Phone groups, templates and drafts: GET /sms/saved?kind=group, POST /sms/saved, PUT/DELETE /sms/saved/:id */
const savedLimit = rateLimit({ name: 'smsSaved', windowMs: 60_000, max: 60 });
smsRoutes.get('/sms/saved', (req, res) => {
  const kind = String(req.query.kind || '');
  if (!SAVED_KINDS.includes(kind)) throw bad('Unknown type.', 'kind');
  res.json({ items: all('SELECT * FROM sms_saved WHERE user_id = ? AND kind = ? ORDER BY updated_at DESC LIMIT ?', req.user.id, kind, SAVED_MAX).map(publicSaved) });
});
smsRoutes.post('/sms/saved', savedLimit, (req, res) => {
  const kind = String(req.body?.kind || '');
  const v = cleanSaved(kind, req.body || {});
  if (get('SELECT COUNT(*) AS n FROM sms_saved WHERE user_id = ? AND kind = ?', req.user.id, kind).n >= SAVED_MAX) throw bad(`You can keep up to ${SAVED_MAX}. Delete some old ones first.`, 'name');
  const id = newId('sv'), t = now();
  run('INSERT INTO sms_saved (id, user_id, kind, name, sender, numbers, body, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)', id, req.user.id, kind, v.name, v.sender, v.numbers, v.body, t, t);
  res.status(201).json({ item: publicSaved(get('SELECT * FROM sms_saved WHERE id = ?', id)) });
});
smsRoutes.put('/sms/saved/:id', savedLimit, (req, res) => {
  const r = get('SELECT * FROM sms_saved WHERE id = ? AND user_id = ?', req.params.id, req.user.id);
  if (!r) throw new HttpError(404, 'Not found.');
  const v = cleanSaved(r.kind, req.body || {});
  run('UPDATE sms_saved SET name = ?, sender = ?, numbers = ?, body = ?, updated_at = ? WHERE id = ?', v.name, v.sender, v.numbers, v.body, now(), r.id);
  res.json({ item: publicSaved(get('SELECT * FROM sms_saved WHERE id = ?', r.id)) });
});
smsRoutes.delete('/sms/saved/:id', (req, res) => {
  run('DELETE FROM sms_saved WHERE id = ? AND user_id = ?', req.params.id, req.user.id);
  res.json({ ok: true });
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

/* Scheduled messages and birthday messages (src/smsExtras.js). Charged when they are sent. */
const extrasLimit = rateLimit({ name: 'smsExtras', windowMs: 60_000, max: 30 });
smsRoutes.get('/sms/scheduled', (req, res) => res.json({ items: listScheduled(req.user.id), days: SCHEDULE_DAYS }));
smsRoutes.post('/sms/scheduled', extrasLimit, async (req, res) => {
  if (config.services.sms === false) throw new HttpError(503, 'Bulk SMS is temporarily unavailable.', { code: 'SERVICE_OFF' });
  await checkPin(req.user, req.body?.pin);
  const item = scheduleSms(req.user, req.body || {});
  res.status(201).json({ item, items: listScheduled(req.user.id) });
});
smsRoutes.delete('/sms/scheduled/:id', (req, res) => { cancelScheduled(req.user, req.params.id); res.json({ items: listScheduled(req.user.id) }); });
smsRoutes.get('/sms/birthdays', (req, res) => res.json({ settings: bdaySettings(req.user.id), contacts: listContacts(req.user.id), max: BDAY_MAX }));
smsRoutes.put('/sms/birthdays/settings', extrasLimit, async (req, res) => {
  if (req.body?.enabled && !bdaySettings(req.user.id).enabled) await checkPin(req.user, req.body?.pin); // turning it on: approve the charges
  res.json({ settings: saveBdaySettings(req.user, req.body || {}) });
});
smsRoutes.post('/sms/birthdays/contacts', extrasLimit, (req, res) => {
  const r = addContacts(req.user, req.body || {});
  res.status(201).json({ ...r, contacts: listContacts(req.user.id) });
});
smsRoutes.delete('/sms/birthdays/contacts/:id', (req, res) => { deleteContact(req.user, req.params.id); res.json({ contacts: listContacts(req.user.id) }); });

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
