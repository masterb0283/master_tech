// Keeping customers happy and coming back:
//  - Reviews: after 5 successful purchases the dashboard asks "How was it?". Reviews wait for the owner's approval
//    in Admin before they show on the site; 1–3 stars go to the owner as private feedback (never published).
//  - First-day checklist: install the app → fund wallet → first purchase → first purchase bonus, until all are done.
//  - Data expiry reminders: about a day before a data plan (7 days or longer) runs out, the customer gets a
//    "renew in one tap" message in the bell (and as a push notification), between 8am and 9pm Nigeria time.
//    Not sent if they already bought data for that number again.
//  - Network status: when recent orders on a network are failing or stuck, the data/airtime pages say so.
import config from './config.js';
import { all, get, run } from './db.js';
import { inbox } from './inbox.js';
import { SERVICES } from './catalog.js';
import { FIRST_BUY_TITLE } from './rewards.js';
import { HttpError, maskPhone, newId, now } from './util.js';

run(`CREATE TABLE IF NOT EXISTS review_asks (user_id TEXT PRIMARY KEY, snooze_until TEXT, done_at TEXT)`);
run(`CREATE TABLE IF NOT EXISTS expiry_reminders (txn_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, sent_at TEXT NOT NULL, outcome TEXT NOT NULL)`);
if (!all(`PRAGMA table_info(reviews)`).some(c => c.name === 'user_id')) run('ALTER TABLE reviews ADD COLUMN user_id TEXT');

const svcList = SERVICES.map(s => `'${s}'`).join(',');
const purchases = userId => get(`SELECT COUNT(*) AS n FROM transactions WHERE user_id = ? AND direction = 'debit' AND status = 'success' AND service IN (${svcList})`, userId).n;

/* ---------------- Reviews ---------------- */
export const REVIEW_AFTER = 5;
export const REVIEW_SNOOZE_DAYS = 14;

/** Should the dashboard ask this customer for a review now? */
export function shouldAskReview(user, t = Date.now()) {
  if (!user || user.role === 'admin' || user.status !== 'active') return false;
  const a = get('SELECT snooze_until, done_at FROM review_asks WHERE user_id = ?', user.id);
  if (a?.done_at || (a?.snooze_until && Date.parse(a.snooze_until) > t)) return false;
  return purchases(user.id) >= REVIEW_AFTER;
}

/** "Not now": ask again in two weeks. */
export function snoozeReview(userId, t = Date.now()) {
  const until = new Date(t + REVIEW_SNOOZE_DAYS * 86400_000).toISOString();
  run(`INSERT INTO review_asks (user_id, snooze_until) VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET snooze_until = excluded.snooze_until`, userId, until);
}

/** Saves a customer's review. 4–5 stars with permission wait for approval; anything else is private feedback. */
export function submitReview(user, b = {}) {
  if (purchases(user.id) < 1) throw new HttpError(403, 'You can leave a review after your first purchase.');
  if (get('SELECT done_at FROM review_asks WHERE user_id = ?', user.id)?.done_at) throw new HttpError(409, 'Thank you, we already have your review.');
  const rating = Math.round(Number(b.rating));
  if (!(rating >= 1 && rating <= 5)) throw new HttpError(400, 'Choose 1 to 5 stars.', { field: 'rating' });
  const text = String(b.text || '').trim().replace(/\s+/g, ' ').slice(0, 400);
  if (rating >= 4 && b.publish && text.length < 10) throw new HttpError(400, 'Tell us a little more (at least 10 characters).', { field: 'text' });
  const location = String(b.location || '').trim().slice(0, 60);
  const parts = String(user.name || '').trim().split(/\s+/);
  const name = parts[0] + (parts[1] ? ` ${parts[1][0].toUpperCase()}.` : ''); // "Chioma E."
  const publishable = rating >= 4 && !!b.publish && text.length >= 10;
  if (text || publishable) {
    run('INSERT INTO reviews (id, name, location, text, rating, active, created_at, user_id) VALUES (?,?,?,?,?,0,?,?)',
      newId('rv'), name, location || null, publishable ? text : `[Private feedback] ${text || '(no comment)'}`, rating, now(), user.id);
  }
  run(`INSERT INTO review_asks (user_id, done_at) VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET done_at = excluded.done_at`, user.id, now());
  // Tell the owner, so a happy review can be approved and an unhappy customer can be helped quickly.
  const admin = get(`SELECT id FROM users WHERE role = 'admin' ORDER BY created_at LIMIT 1`);
  if (admin) inbox(admin.id, { title: `${'★'.repeat(rating)} New ${rating >= 4 ? 'review' : 'feedback'} from ${name}`, body: text ? text.slice(0, 160) : 'No comment.', link: 'admin/settings', kind: 'info' });
  return { published: publishable, rating };
}

/* ---------------- First-day checklist ---------------- */
/** Progress for new customers, or null once everything is done (or for admins). */
export function onboarding(user) {
  if (!user || user.role === 'admin') return null;
  const funded = !!get(`SELECT 1 FROM transactions WHERE user_id = ? AND direction = 'credit' AND status = 'success' AND service IN ('funding','transfer') LIMIT 1`, user.id);
  const bought = purchases(user.id) > 0;
  const bonusOn = Number(config.fees.firstBuyBonus) > 0;
  const bonus = bonusOn && !!get(`SELECT 1 FROM transactions WHERE user_id = ? AND service = 'bonus' AND title = ? LIMIT 1`, user.id, FIRST_BUY_TITLE);
  const installed = !!user.installed_at;
  const done = installed && funded && bought && (!bonusOn || bonus);
  // Long-time customers who bought before the bonus existed never see it.
  if (done || (bought && purchases(user.id) >= 3)) return null;
  return { installed, funded, bought, bonus, bonusOn, bonusAmount: Number(config.fees.firstBuyBonus) || 0, minSpend: Number(config.fees.firstBuyMinSpend) || 0 };
}

/* ---------------- Data expiry reminders ---------------- */
const lagosHour = t => new Date(t + 3600_000).getUTCHours();
export const validityDays = v => { const s = String(v || ''); const m = /(\d+)\s*day/i.exec(s); return m ? +m[1] : /month/i.test(s) ? 30 : /week/i.test(s) ? 7 : 0; };
const field = (fields, k) => { try { return (JSON.parse(fields || '[]').find(([a]) => a === k) || [])[1] || ''; } catch { return ''; } };

/**
 * Admin: how the reminders are doing over the last `days` days. A reminded plan counts as renewed when the customer
 * bought data for the same number within 3 days of the reminder. Also how many reminders are due in the next 24 hours.
 */
export function reminderStats(days = 30, t = Date.now()) {
  const since = new Date(t - days * 86400_000).toISOString();
  const lagosDate = iso => new Date(Date.parse(iso) + 3600_000).toISOString().slice(0, 10);
  const rows = all(`SELECT r.txn_id, r.user_id, r.sent_at, r.outcome, x.title, x.fields FROM expiry_reminders r LEFT JOIN transactions x ON x.id = r.txn_id
    WHERE r.sent_at >= ? ORDER BY r.sent_at DESC`, since);
  const byDay = new Map(), recent = [];
  const totals = { sent: 0, renewed: 0, alreadyRenewed: 0, missed: 0 };
  for (const r of rows) {
    if (r.outcome === 'renewed') { totals.alreadyRenewed++; continue; }
    if (r.outcome === 'missed') { totals.missed++; continue; }
    if (r.outcome !== 'sent') continue;
    const phone = field(r.fields, 'Phone number');
    const until = new Date(Date.parse(r.sent_at) + 3 * 86400_000).toISOString();
    const renewed = !!(phone && get(`SELECT 1 FROM transactions WHERE user_id = ? AND service = 'data' AND direction = 'debit' AND status = 'success'
      AND created_at > ? AND created_at <= ? AND fields LIKE ? LIMIT 1`, r.user_id, r.sent_at, until, `%"Phone number","${phone}"%`));
    totals.sent++; if (renewed) totals.renewed++;
    const day = lagosDate(r.sent_at), d = byDay.get(day) || { date: day, sent: 0, renewed: 0 };
    d.sent++; if (renewed) d.renewed++; byDay.set(day, d);
    if (recent.length < 20) recent.push({ at: r.sent_at, plan: r.title || field(r.fields, 'Plan'), phone: maskPhone(phone), renewed });
  }
  // Due in the next 24 hours (the same rules as sendExpiryReminders, without sending anything).
  let dueSoon = 0;
  for (const x of all(`SELECT id, fields, created_at FROM transactions WHERE service = 'data' AND direction = 'debit' AND status = 'success' AND created_at >= ?
      AND id NOT IN (SELECT txn_id FROM expiry_reminders) LIMIT 2000`, new Date(t - 32 * 86400_000).toISOString())) {
    const d = validityDays(field(x.fields, 'Validity'));
    if (d < 7) continue;
    const left = Date.parse(x.created_at) + d * 86400_000 - t;
    if (left > 3600_000 && left <= 48 * 3600_000) dueSoon++;
  }
  return { days, totals, daily: [...byDay.values()].sort((a, b) => b.date.localeCompare(a.date)), recent, dueSoon };
}

/** Sends the day's reminders. Returns how many customers were reminded. */
export function sendExpiryReminders(t = Date.now()) {
  const h = lagosHour(t);
  if (h < 8 || h >= 21) return 0; // never at night
  const since = new Date(t - 32 * 86400_000).toISOString();
  const due = new Map(); // user → [{txn, phone, plan, left}]
  for (const x of all(`SELECT id, user_id, title, fields, again, created_at FROM transactions
      WHERE service = 'data' AND direction = 'debit' AND status = 'success' AND created_at >= ?
        AND id NOT IN (SELECT txn_id FROM expiry_reminders) ORDER BY created_at LIMIT 2000`, since)) {
    const d = validityDays(field(x.fields, 'Validity'));
    if (d < 7) continue; // short plans: no reminder
    const ends = Date.parse(x.created_at) + d * 86400_000, left = ends - t;
    if (left > 24 * 3600_000) continue; // not yet
    if (left < 3600_000) { run('INSERT OR IGNORE INTO expiry_reminders (txn_id, user_id, sent_at, outcome) VALUES (?,?,?,?)', x.id, x.user_id, now(), 'missed'); continue; }
    const phone = field(x.fields, 'Phone number');
    // Already renewed (bought data for this number again since)? Then no reminder.
    const renewed = phone && get(`SELECT 1 FROM transactions WHERE user_id = ? AND service = 'data' AND direction = 'debit' AND status IN ('success','pending') AND created_at > ? AND fields LIKE ? LIMIT 1`,
      x.user_id, x.created_at, `%"Phone number","${phone}"%`);
    if (renewed) { run('INSERT OR IGNORE INTO expiry_reminders (txn_id, user_id, sent_at, outcome) VALUES (?,?,?,?)', x.id, x.user_id, now(), 'renewed'); continue; }
    if (!due.has(x.user_id)) due.set(x.user_id, []);
    due.get(x.user_id).push({ x, phone, plan: field(x.fields, 'Plan') || x.title, left });
  }
  let sent = 0;
  for (const [uid, list] of due) {
    const u = get('SELECT status FROM users WHERE id = ?', uid);
    for (const { x } of list) run('INSERT OR IGNORE INTO expiry_reminders (txn_id, user_id, sent_at, outcome) VALUES (?,?,?,?)', x.id, uid, now(), u?.status === 'active' ? 'sent' : 'skipped');
    if (u?.status !== 'active') continue;
    if (list.length === 1) {
      const { x, phone, left } = list[0];
      const net = field(x.fields, 'Network');
      const when = left > 12 * 3600_000 ? 'tomorrow' : `in about ${Math.max(1, Math.round(left / 3600_000))} hours`;
      inbox(uid, { title: `⏳ Your ${net} data runs out ${when}`, body: `${x.title}${phone ? ` on ${maskPhone(phone)}` : ''} expires ${when}. Renew now in one tap so you’re never cut off.`, link: x.again || 'app/data', kind: 'info' });
    } else {
      inbox(uid, { title: `⏳ ${list.length} of your data plans run out soon`, body: `${list.slice(0, 3).map(l => maskPhone(l.phone) || l.plan).join(', ')}${list.length > 3 ? ' and more' : ''}. Renew from your history in one tap.`, link: 'app/history', kind: 'info' });
    }
    sent++;
  }
  if (sent) console.log(`[expiry] reminded ${sent} customers`);
  return sent;
}

/* ---------------- Network status ---------------- */
export const NET_WINDOW_MIN = 45, STUCK_MIN = 4;
let netCache = { at: 0, value: [] };
/** Networks whose recent orders are failing or stuck: [{ service, network, text }]. Cached for 2 minutes. */
export function networkStatus(t = Date.now()) {
  if (t - netCache.at < 120_000 && t >= netCache.at) return netCache.value;
  const since = new Date(t - NET_WINDOW_MIN * 60_000).toISOString(), stuckBefore = t - STUCK_MIN * 60_000;
  const groups = new Map();
  for (const r of all(`SELECT service, status, fields, created_at FROM transactions WHERE service IN ('data','airtime') AND direction = 'debit' AND created_at >= ?`, since)) {
    const network = field(r.fields, 'Network');
    if (!network) continue;
    const k = `${r.service}|${network}`;
    const g = groups.get(k) || { service: r.service, network, n: 0, bad: 0, stuck: 0 };
    g.n++;
    if (r.status === 'failed' || r.status === 'refunded') g.bad++;
    if (r.status === 'pending' && Date.parse(r.created_at) < stuckBefore) { g.bad++; g.stuck++; }
    groups.set(k, g);
  }
  const value = [...groups.values()].filter(g => (g.n >= 3 && g.bad / g.n >= 0.4) || g.stuck >= 3).map(g => ({
    service: g.service, network: g.network,
    text: `${g.network} ${g.service} is slower than usual right now. Orders still go through, and if one fails you’re refunded automatically.`,
  }));
  netCache = { at: t, value };
  return value;
}
export const resetNetworkStatus = () => { netCache = { at: 0, value: [] }; };
