// Help & support: customers report a problem (optionally about one of their transactions) and see the replies.
// Admins answer from Admin › Support (routes in admin.js). Both sides get an email when there is something new.
import { Router } from 'express';
import config from '../config.js';
import { all, get, run } from '../db.js';
import { requireAuth, rateLimit } from '../security.js';
import { mailNewTicket } from '../mailer.js';
import { HttpError, bad, newId, now } from '../util.js';
import { tgAlert } from '../telegram.js';

export const TICKET_TOPICS = {
  order: 'An order (not delivered, wrong number…)',
  wallet: 'Wallet funding or balance',
  airtime_cash: 'Airtime to cash',
  account: 'My account or PIN',
  other: 'Something else',
};
const MAX_OPEN = 5;

export function publicTicket(t, { withUser = false } = {}) {
  if (!t) return null;
  const txn = t.txn_id ? get('SELECT ref, title FROM transactions WHERE id = ?', t.txn_id) : null;
  return {
    id: t.id, ref: t.ref, topic: t.topic, topicLabel: TICKET_TOPICS[t.topic] || t.topic, message: t.message, status: t.status,
    reply: t.reply, repliedAt: t.replied_at, createdAt: t.created_at, updatedAt: t.updated_at,
    txn: txn ? { id: t.txn_id, ref: txn.ref, title: txn.title } : null,
    ...(withUser ? (() => { const u = get('SELECT name, email, phone FROM users WHERE id = ?', t.user_id); return { userId: t.user_id, userName: u?.name, userEmail: u?.email, userPhone: u?.phone }; })() : {}),
  };
}

const newTicketRef = () => 'HLP' + Date.now().toString(36).toUpperCase().slice(-6) + Math.floor(Math.random() * 90 + 10);

const router = Router();
router.use('/support', requireAuth);
const ticketLimit = rateLimit({ name: 'tickets', windowMs: 60 * 60_000, max: 10 });

router.get('/support', (req, res) => {
  res.json({
    topics: TICKET_TOPICS,
    tickets: all('SELECT * FROM tickets WHERE user_id = ? ORDER BY created_at DESC LIMIT 50', req.user.id).map(t => publicTicket(t)),
  });
});

/** { topic, message, txnId? } */
router.post('/support', ticketLimit, (req, res) => {
  const b = req.body || {};
  const topic = String(b.topic || '');
  if (!TICKET_TOPICS[topic]) throw bad('Choose what your problem is about.', 'topic');
  const message = String(b.message || '').trim();
  if (message.length < 10) throw bad('Tell us a little more (at least 10 characters).', 'message');
  if (message.length > 1500) throw bad('Please keep it under 1,500 characters.', 'message');
  let txnId = null;
  if (b.txnId) {
    const t = get('SELECT id FROM transactions WHERE id = ? AND user_id = ?', String(b.txnId), req.user.id);
    if (!t) throw new HttpError(404, 'Transaction not found.');
    txnId = t.id;
  }
  if (get(`SELECT COUNT(*) AS n FROM tickets WHERE user_id = ? AND status = 'open'`, req.user.id).n >= MAX_OPEN) {
    throw new HttpError(429, `You already have ${MAX_OPEN} open requests. We’ll answer those first; you can also chat with us on WhatsApp.`, { code: 'TOO_MANY' });
  }
  const id = newId('k'), ts = now();
  run(`INSERT INTO tickets (id, ref, user_id, txn_id, topic, message, status, created_at, updated_at) VALUES (?,?,?,?,?,?,'open',?,?)`,
    id, newTicketRef(), req.user.id, txnId, topic, message, ts, ts);
  const t = get('SELECT * FROM tickets WHERE id = ?', id);
  if (config.adminEmail) mailNewTicket(config.adminEmail, publicTicket(t, { withUser: true })).catch(() => {});
  tgAlert('tickets', `🆘 New help request ${t.ref}`, [`${req.user.name} · ${req.user.phone}`, TICKET_TOPICS[topic], message.slice(0, 300)], 'admin/support');
  res.status(201).json({ ticket: publicTicket(t) });
});

export default router;
