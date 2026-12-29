// "We miss you" reminder: one friendly email to a customer who hasn't bought anything for a few days
// (config.alerts.winbackDays, default 3). Someone who signed up and never bought gets one on each of
// config.alerts.newbieDays after sign-up (default days 3, 15 and 25): many sign up and never fund or set a PIN.
//   • Only verified, active customers who haven't turned reminders off (users.email_reminders).
//   • One email per quiet spell: after a reminder, the next one only comes after they buy again and go quiet again.
//   • Sent in the daytime (9am–7pm Nigeria time), a limited number per run, so the mail service's daily limit is safe.
//   • With approval on (config.alerts.winbackApproval, the default) nothing is sent automatically: the customers wait
//     in Admin › Reminders, where the owner previews each email and sends or skips them.
//   • Every email has a one-tap unsubscribe link (also as a List-Unsubscribe header, so Gmail shows "Unsubscribe").
//   • Two kinds: 'buyer' (bought before, then went quiet) and 'newbie' (signed up, never bought). The owner can change
//     the wording of each (saved in settings 'winbackTemplates'), and edit one customer's email before approving it.
import crypto from 'node:crypto';
import { Router } from 'express';
import config from './config.js';
import { all, get, run } from './db.js';
import { SERVICES } from './catalog.js';
import { buildWinback, mailWinback } from './mailer.js';
import { now } from './util.js';
import { smsReady } from './sms.js';
import { boostReady } from './boost.js';
import { otpReady } from './otp.js';
import { accountsReady } from './accounts.js';
import { internetReady } from './internet.js';

/** One line per service that is switched on, for the "everything you can do" list in the email. */
export function serviceLines() {
  const on = s => config.services[s] !== false;
  const ok = f => { try { return f(); } catch { return false; } };
  const sell = config.sellAirtime || {};
  return [
    (on('data') || on('airtime')) && 'Cheap data and airtime for MTN, Airtel, Glo and 9mobile, delivered in seconds.',
    [on('electricity') && 'electricity tokens', on('cable') && 'cable TV (DStv, GOtv, StarTimes)', on('exam') && 'exam PINs (WAEC, NECO, JAMB)', on('betting') && 'betting wallet top-ups', on('internet') && internetReady() && 'Smile internet renewals']
      .filter(Boolean).reduce((t, x, i, a) => (i ? t + (i === a.length - 1 ? ' and ' : ', ') : 'Pay bills: ') + x + (i === a.length - 1 ? '.' : ''), ''),
    on('recharge') && 'Print recharge cards to resell.',
    on('sms') && ok(smsReady) && 'Bulk SMS with your own business name as the sender.',
    on('boost') && ok(boostReady) && 'Social Boost: followers, likes and views for Instagram, TikTok and YouTube.',
    on('otp') && ok(otpReady) && 'Virtual numbers for WhatsApp and Telegram codes.',
    on('accounts') && ok(accountsReady) && 'Buy ready-made social media accounts.',
    sell.enabled && Object.values(sell.networks || {}).some(n => n.enabled && n.number) && 'Turn extra airtime into cash.',
    (on('data') || on('airtime')) && 'Bulk buy for many numbers at once, and auto top-ups so you never run out.',
    config.rewards?.enabled && 'Daily points, cashback and referral bonuses, or upgrade to agent and resell for profit.',
  ].filter(Boolean);
}

const PER_RUN = 40; // the job runs every 10 minutes; 40 per run stays far below Brevo's free 300 a day for a small shop
const lagosHour = () => Number(new Intl.DateTimeFormat('en-GB', { hour: 'numeric', hourCycle: 'h23', timeZone: 'Africa/Lagos' }).format(new Date()));
const inList = SERVICES.map(() => '?').join(',');

/** The customer's unsubscribe link (the token is made once and kept). Also used by the celebration emails. */
export function unsubLink(user) {
  let token = user.unsub_token;
  if (!token) { token = crypto.randomBytes(18).toString('base64url'); run('UPDATE users SET unsub_token = ? WHERE id = ?', token, user.id); }
  return `${config.publicUrl}/unsubscribe?t=${token}`;
}

const newbieSchedule = () => (Array.isArray(config.alerts.newbieDays) && config.alerts.newbieDays.length ? config.alerts.newbieDays : [3, 15, 25]);
/**
 * Never bought: which reminder of the schedule is due now (1, 2, 3…), and when it became due, or null.
 * One email per step; someone found late (e.g. 30 days after sign-up) gets one email, not all of them at once.
 */
export function newbieStep(u, at = Date.now()) {
  const days = newbieSchedule(), signed = Date.parse(u.created_at);
  const age = (at - signed) / 86_400_000;
  const i = days.findLastIndex(d => d <= age);
  if (i < 0) return null;
  const dueAt = signed + days[i] * 86_400_000;
  if (u.winback_at && Date.parse(u.winback_at) >= dueAt) return null; // this step was already sent (or skipped)
  return { step: i + 1, of: days.length, dueAt };
}

/** Customers due a reminder now (oldest quiet spell first). */
export function dueForReminder(days = config.alerts.winbackDays, limit = PER_RUN) {
  const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
  // Bought before: the latest successful purchase. Never bought: null (they follow the sign-up schedule).
  const rows = all(`SELECT * FROM (SELECT u.*, (SELECT MAX(t.created_at) FROM transactions t WHERE t.user_id = u.id AND t.direction = 'debit' AND t.status = 'success' AND t.service IN (${inList})) AS bought_at
    FROM users u
    WHERE u.status = 'active' AND u.role <> 'admin' AND u.site_id IS NULL AND u.email_verified_at IS NOT NULL AND u.email_reminders <> 0
    AND u.created_at < ?)
    WHERE bought_at IS NULL OR (bought_at < ? AND (winback_at IS NULL OR winback_at < bought_at))`,
  ...SERVICES, new Date(Date.now() - Math.min(days, newbieSchedule()[0]) * 86_400_000).toISOString(), cutoff);
  const out = [];
  for (const u of rows) {
    if (u.bought_at) { out.push({ ...u, last_buy: u.bought_at }); continue; }
    const s = newbieStep(u);
    if (s) out.push({ ...u, last_buy: u.created_at, newbie_step: s.step, newbie_of: s.of, due_at: s.dueAt });
  }
  // Longest waiting first: buyers by their last purchase, never-bought by when their reminder became due.
  return out.sort((a, b) => (a.due_at ?? Date.parse(a.last_buy)) - (b.due_at ?? Date.parse(b.last_buy))).slice(0, limit);
}

// Cheapest everyday 1GB plan (night-only plans would be misleading)
const cheapest1GB = () => get(`SELECT MIN(price_kobo) AS p FROM plans WHERE active = 1 AND size = '1GB' AND lower(validity) NOT LIKE '%night%'`)?.p;
const daysQuiet = u => Math.max(config.alerts.winbackDays, Math.floor((Date.now() - Date.parse(u.last_buy)) / 86_400_000));
const firstName = u => String(u.name).trim().split(/\s+/)[0];
const kindOf = u => (u.last_buy === u.created_at ? 'newbie' : 'buyer');
/** Has money ever come into the wallet (bank transfer, card or a transfer from someone)? */
const hasFunded = id => !!get(`SELECT 1 AS x FROM transactions WHERE user_id = ? AND direction = 'credit' AND status = 'success' AND service IN ('funding','transfer') LIMIT 1`, id);

/* ---------------- Wording (the owner can change it in Admin › Reminders) ---------------- */
export const DEFAULT_TEMPLATES = {
  buyer: {
    subject: '{name}, need data, airtime or bills today?',
    message: 'Hi {name}, it’s been a few days since your last purchase on {brand}.\n\nWhenever you need data, airtime, bills, bulk SMS, social boost or virtual numbers, everything is in one wallet and it only takes a few seconds.',
  },
  newbie: {
    subject: '{name}, your first top-up is one tap away',
    message: 'Hi {name}, welcome to {brand}! You signed up but haven’t made your first purchase yet.\n\nFund your wallet once, then use it for everything: data, airtime, electricity, cable TV, exam PINs, bulk SMS, social boost and more, any time of day.',
  },
};
const LIMITS = { subject: [3, 150], message: [10, 2000] };
const clean = v => String(v ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '').trim();
/** Checks { subject, message } from the admin. Throws a message the admin can read. */
export function checkWording(w, label = '') {
  const out = {};
  for (const k of ['subject', 'message']) {
    const v = clean(w?.[k]);
    const [min, max] = LIMITS[k];
    if (v.length < min || v.length > max) { const e = new Error(`${label}${k === 'subject' ? 'Subject' : 'Message'} must be ${min}–${max} characters.`); e.field = k; throw e; }
    out[k] = k === 'subject' ? v.replace(/\s+/g, ' ') : v;
  }
  return out;
}
export function getTemplates() {
  let saved = {};
  try { saved = JSON.parse(get(`SELECT value FROM settings WHERE key = 'winbackTemplates'`)?.value || '{}') || {}; } catch { /* use defaults */ }
  return { buyer: { ...DEFAULT_TEMPLATES.buyer, ...(saved.buyer || {}) }, newbie: { ...DEFAULT_TEMPLATES.newbie, ...(saved.newbie || {}) } };
}
export function saveTemplates(t) {
  const next = { buyer: checkWording(t?.buyer, 'Returning customers: '), newbie: checkWording(t?.newbie, 'New sign-ups: ') };
  run(`INSERT INTO settings (key, value, updated_at) VALUES ('winbackTemplates', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`, JSON.stringify(next), now());
  return getTemplates();
}
const naira = n => '₦' + Number(n).toLocaleString('en-NG', { maximumFractionDigits: 2 });
/** {name} {balance} {brand} in the wording become the customer's own details. */
// {Name}, { name } and {NAME} all work: easy to mistype on a phone.
const fill = (text, u) => String(text).replace(/\{\s*(name|balance|brand)\s*\}/gi, (_, k) => { k = k.toLowerCase(); return k === 'name' ? firstName(u) : k === 'brand' ? config.brand : naira((u.wallet_kobo || 0) / 100); });

/**
 * Sends the reminders that are due. The 10-minute timer calls it with no options: it sends only when approval is off,
 * in the daytime. { ids } = the owner approved these customers (sent straight away, whatever the time).
 * { force } skips the daytime and approval checks (tests).
 */
export async function sendWinbacks({ force = false, ids = null, custom = null } = {}) {
  if (!config.alerts.winback || !(config.alerts.winbackDays > 0)) return { sent: 0, off: true };
  const approved = Array.isArray(ids);
  if (!approved && !force && config.alerts.winbackApproval) return { sent: 0, waiting: true };
  if (!approved && !force) { const h = lagosHour(); if (h < 9 || h >= 19) return { sent: 0, night: true }; }
  const dataFrom = cheapest1GB();
  if (custom && !(approved && ids.length === 1)) custom = null; // an edited email is for one customer only
  const want = approved ? new Set(ids.map(String)) : null;
  const list = approved ? dueForReminder(config.alerts.winbackDays, 100_000).filter(u => want.has(u.id)).slice(0, 200) : dueForReminder();
  let sent = 0, error = null;
  for (const u of list) {
    // Marked first, so a slow mail service or a restart can never send the same customer two reminders.
    run('UPDATE users SET winback_at = ? WHERE id = ?', now(), u.id);
    const r = await mailWinback(u.email, emailData(u, dataFrom, unsubLink(u), custom));
    // The mail service refused it (e.g. daily limit reached): undo the mark so they get it later, and stop for now.
    if (r?.error) { run('UPDATE users SET winback_at = ? WHERE id = ?', u.winback_at, u.id); console.error('[winback] mail service error, will retry later:', r.error); error = r.error; break; }
    sent++;
  }
  return { sent, ...(error ? { error } : {}) };
}

/** The email's details for one customer. custom = { subject, message } the admin wrote for just this customer. */
function emailData(u, dataFrom, unsubscribe, custom = null) {
  const kind = kindOf(u), w = custom || getTemplates()[kind];
  // Never bought: where they stopped (no PIN yet? no money yet?), so the email shows their own next step.
  const progress = kind === 'newbie' && u.id ? { pin: !!u.pin_hash, funded: (u.wallet_kobo || 0) > 0 || hasFunded(u.id) } : null;
  return { kind, subject: fill(w.subject, u), message: fill(w.message, u), balance: (u.wallet_kobo || 0) / 100, dataFrom: dataFrom ? dataFrom / 100 : null, unsubscribe, services: serviceLines(), progress };
}

/** For Admin › Reminders: who is waiting, and each one's exact email. */
export function remindersWaiting() {
  return dueForReminder(config.alerts.winbackDays || 3, 100_000).map(u => ({
    id: u.id, name: u.name, email: u.email, phone: u.phone, tier: u.tier || 'customer', balance: (u.wallet_kobo || 0) / 100,
    lastBuy: u.last_buy, neverBought: kindOf(u) === 'newbie', days: daysQuiet(u),
    step: u.newbie_step || null, of: u.newbie_of || null, // never bought: reminder 1, 2 or 3 of the schedule
    hasPin: !!u.pin_hash, funded: hasFunded(u.id),
  }));
}
/** The exact email one customer would get (custom = the admin's edited wording, not saved). */
export function reminderPreview(userId, custom = null) {
  const u = dueForReminder(config.alerts.winbackDays || 3, 100_000).find(x => x.id === userId)
    || get(`SELECT u.*, u.created_at AS last_buy FROM users u WHERE u.id = ?`, userId);
  if (!u) return null;
  const d = emailData(u, cheapest1GB(), `${config.publicUrl}/unsubscribe?t=preview`, custom);
  const m = buildWinback(d);
  return { to: u.email, kind: d.kind, subject: m.subject, message: d.message, html: m.html };
}
/** A sample of each kind of email for the wording editor (a made-up customer, ₦0 or ₦1,500 in the wallet). */
export function templateSample(kind, wording) {
  const u = { name: 'Ada Okafor', wallet_kobo: kind === 'buyer' ? 150_000 : 0, created_at: '2026-01-01', last_buy: kind === 'newbie' ? '2026-01-01' : '2026-01-05' };
  const w = checkWording(wording);
  const p = cheapest1GB();
  return buildWinback({ kind, subject: fill(w.subject, u), message: fill(w.message, u), balance: u.wallet_kobo / 100, dataFrom: p ? p / 100 : null, unsubscribe: `${config.publicUrl}/unsubscribe?t=preview`, services: serviceLines(), progress: kind === 'newbie' ? { pin: false, funded: false } : null });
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
