// "We miss you" reminder: one friendly email to a customer who hasn't bought anything for a few days
// (config.alerts.winbackDays, default 3).
//   • Only verified, active customers who haven't turned reminders off (users.email_reminders).
//   • One email per quiet spell: after a reminder, the next one only comes after they buy again and go quiet again.
//   • Sent in the daytime (9am–7pm Nigeria time), a limited number per run, so the mail service's daily limit is safe.
//   • With approval on (config.alerts.winbackApproval, the default) nothing is sent automatically: the customers wait
//     in Admin › Reminders, where the owner previews each email and sends or skips them.
//   • Every email has a one-tap unsubscribe link (also as a List-Unsubscribe header, so Gmail shows "Unsubscribe").
import crypto from 'node:crypto';
import { Router } from 'express';
import config from './config.js';
import { all, get, run } from './db.js';
import { SERVICES } from './catalog.js';
import { buildWinback, mailWinback } from './mailer.js';
import { now } from './util.js';

const PER_RUN = 40; // the job runs every 10 minutes; 40 per run stays far below Brevo's free 300 a day for a small shop
const lagosHour = () => Number(new Intl.DateTimeFormat('en-GB', { hour: 'numeric', hourCycle: 'h23', timeZone: 'Africa/Lagos' }).format(new Date()));
const inList = SERVICES.map(() => '?').join(',');

/** The customer's unsubscribe link (the token is made once and kept). */
function unsubLink(user) {
  let token = user.unsub_token;
  if (!token) { token = crypto.randomBytes(18).toString('base64url'); run('UPDATE users SET unsub_token = ? WHERE id = ?', token, user.id); }
  return `${config.publicUrl}/unsubscribe?t=${token}`;
}

/** Customers due a reminder now (oldest quiet spell first). */
export function dueForReminder(days = config.alerts.winbackDays, limit = PER_RUN) {
  const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
  // Last activity = the latest successful purchase, or the sign-up date for someone who never bought.
  return all(`SELECT u.*, COALESCE((SELECT MAX(t.created_at) FROM transactions t WHERE t.user_id = u.id AND t.direction = 'debit' AND t.status = 'success' AND t.service IN (${inList})), u.created_at) AS last_buy
    FROM users u
    WHERE u.status = 'active' AND u.role <> 'admin' AND u.email_verified_at IS NOT NULL AND u.email_reminders <> 0
    AND last_buy < ? AND (u.winback_at IS NULL OR u.winback_at < last_buy)
    ORDER BY last_buy LIMIT ?`, ...SERVICES, cutoff, limit);
}

// Cheapest everyday 1GB plan (night-only plans would be misleading)
const cheapest1GB = () => get(`SELECT MIN(price_kobo) AS p FROM plans WHERE active = 1 AND size = '1GB' AND lower(validity) NOT LIKE '%night%'`)?.p;
const daysQuiet = u => Math.max(config.alerts.winbackDays, Math.floor((Date.now() - Date.parse(u.last_buy)) / 86_400_000));
const firstName = u => String(u.name).trim().split(/\s+/)[0];

/**
 * Sends the reminders that are due. The 10-minute timer calls it with no options: it sends only when approval is off,
 * in the daytime. { ids } = the owner approved these customers (sent straight away, whatever the time).
 * { force } skips the daytime and approval checks (tests).
 */
export async function sendWinbacks({ force = false, ids = null } = {}) {
  if (!config.alerts.winback || !(config.alerts.winbackDays > 0)) return { sent: 0, off: true };
  const approved = Array.isArray(ids);
  if (!approved && !force && config.alerts.winbackApproval) return { sent: 0, waiting: true };
  if (!approved && !force) { const h = lagosHour(); if (h < 9 || h >= 19) return { sent: 0, night: true }; }
  const dataFrom = cheapest1GB();
  const want = approved ? new Set(ids.map(String)) : null;
  const list = approved ? dueForReminder(config.alerts.winbackDays, 100_000).filter(u => want.has(u.id)).slice(0, 200) : dueForReminder();
  let sent = 0, error = null;
  for (const u of list) {
    // Marked first, so a slow mail service or a restart can never send the same customer two reminders.
    run('UPDATE users SET winback_at = ? WHERE id = ?', now(), u.id);
    const r = await mailWinbackFor(u, dataFrom);
    // The mail service refused it (e.g. daily limit reached): undo the mark so they get it later, and stop for now.
    if (r?.error) { run('UPDATE users SET winback_at = ? WHERE id = ?', u.winback_at, u.id); console.error('[winback] mail service error, will retry later:', r.error); error = r.error; break; }
    sent++;
  }
  return { sent, ...(error ? { error } : {}) };
}

const emailData = (u, dataFrom, unsubscribe) => ({ name: firstName(u), days: daysQuiet(u), balance: (u.wallet_kobo || 0) / 100, dataFrom: dataFrom ? dataFrom / 100 : null, unsubscribe });
const mailWinbackFor = (u, dataFrom) => mailWinback(u.email, emailData(u, dataFrom, unsubLink(u)));

/** For Admin › Reminders: who is waiting, and each one's exact email. */
export function remindersWaiting() {
  return dueForReminder(config.alerts.winbackDays || 3, 100_000).map(u => ({
    id: u.id, name: u.name, email: u.email, phone: u.phone, tier: u.tier || 'customer', balance: (u.wallet_kobo || 0) / 100,
    lastBuy: u.last_buy, neverBought: u.last_buy === u.created_at, days: daysQuiet(u),
  }));
}
export function reminderPreview(userId) {
  const u = dueForReminder(config.alerts.winbackDays || 3, 100_000).find(x => x.id === userId)
    || get(`SELECT u.*, u.created_at AS last_buy FROM users u WHERE u.id = ?`, userId);
  if (!u) return null;
  const m = buildWinback(emailData(u, cheapest1GB(), `${config.publicUrl}/unsubscribe?t=preview`));
  return { to: u.email, subject: m.subject, html: m.html };
}
/** "Not this time": marks them as reminded without an email, so they wait for their next quiet spell. */
export function skipReminders(ids) {
  const want = new Set((ids || []).map(String));
  const list = dueForReminder(config.alerts.winbackDays || 3, 100_000).filter(u => want.has(u.id));
  for (const u of list) run('UPDATE users SET winback_at = ? WHERE id = ?', now(), u.id);
  return { skipped: list.length };
}

/* ---------------- Unsubscribe page (no sign-in needed; the token in the link identifies the customer) ---------------- */
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const page = (title, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>${esc(title)} · ${esc(config.brand)}</title><link rel="stylesheet" href="/vendor/fonts/fonts.css">
<style>body{margin:0;font-family:'Plus Jakarta Sans',system-ui,sans-serif;background:#EEF0F4;color:#0B0D12;display:grid;place-items:center;min-height:100vh;padding:1rem;box-sizing:border-box}
.c{background:#fff;border-radius:16px;padding:2rem;max-width:420px;width:100%;box-shadow:0 10px 30px rgba(20,20,60,.08);text-align:center}h1{font-size:1.3rem;margin:.2rem 0 .6rem}p{color:#4A5261;line-height:1.55}
button,a.b{display:inline-block;margin-top:1rem;padding:.8rem 1.4rem;border:0;border-radius:10px;background:#4F2BD9;color:#fff;font:inherit;font-weight:700;text-decoration:none;cursor:pointer}a.l{color:#4F2BD9}</style></head>
<body><div class="c">${body}</div></body></html>`;
const findByToken = t => (typeof t === 'string' && /^[\w-]{20,40}$/.test(t) ? get('SELECT id, name, email_reminders FROM users WHERE unsub_token = ?', t) : null);

export const unsubscribeRoutes = Router();
// GET only shows a button: email scanners open links automatically, and that must not unsubscribe anyone.
unsubscribeRoutes.get('/unsubscribe', (req, res) => {
  res.set({ 'Cache-Control': 'no-store', 'Content-Type': 'text/html; charset=utf-8' });
  const u = findByToken(req.query.t);
  if (!u) return res.status(404).send(page('Link not valid', `<h1>This link isn’t valid</h1><p>You can turn reminder emails on or off any time in the app under <b>Profile &amp; settings</b>.</p><a class="b" href="/#app/profile">Open the app</a>`));
  if (u.email_reminders === 0) return res.send(page('Unsubscribed', `<h1>You’re unsubscribed</h1><p>You won’t get reminder emails any more. Receipts and security emails still arrive.</p><a class="l" href="/#app/profile">Change this in the app</a>`));
  res.send(page('Unsubscribe', `<h1>Stop reminder emails?</h1><p>We’ll stop the occasional “need data today?” reminders. You’ll still get receipts and security emails.</p>
<form method="post" action="/unsubscribe?t=${esc(req.query.t)}"><button type="submit">Yes, unsubscribe</button></form>`));
});
// POST does it: from the button above, or Gmail/Yahoo's one-click "Unsubscribe" (List-Unsubscribe-Post).
unsubscribeRoutes.post('/unsubscribe', (req, res) => {
  res.set({ 'Cache-Control': 'no-store', 'Content-Type': 'text/html; charset=utf-8' });
  const u = findByToken(req.query.t);
  if (!u) return res.status(404).send(page('Link not valid', '<h1>This link isn’t valid</h1>'));
  run('UPDATE users SET email_reminders = 0 WHERE id = ?', u.id);
  res.send(page('Unsubscribed', `<h1>Done, you’re unsubscribed</h1><p>You won’t get reminder emails any more. Receipts and security emails still arrive. You can turn reminders back on in the app under <b>Profile &amp; settings</b>.</p><a class="b" href="/#app">Back to ${esc(config.brand)}</a>`));
});
