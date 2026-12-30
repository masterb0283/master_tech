// "Try again now": when an order fails for a reason on our side (a supplier's wallet is low, a network is down, the
// service is paused), the customer is put on a short waiting list. As soon as the same service works again (another
// order of it succeeds, or the owner taps "Tell them now" in Admin), they get one notification with a button that
// takes them straight back to the order. Customer mistakes (wrong number, barred line, repeat order) are never watched.
import { all, get, run } from './db.js';
import { newId, now } from './util.js';
import { notify } from './notify.js';

run(`CREATE TABLE IF NOT EXISTS retry_alerts (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, service TEXT NOT NULL, target TEXT, title TEXT NOT NULL, link TEXT NOT NULL,
  reason TEXT, refunded INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'waiting', created_at TEXT NOT NULL, sent_at TEXT)`);
run('CREATE INDEX IF NOT EXISTS retry_alerts_wait ON retry_alerts (status, service)');

const KEEP_HOURS = 24;   // after this, the watch is dropped quietly
const MIN_WAIT_MS = 3 * 60_000; // don't ping someone a few seconds after their failure
const ONE_PER_HOURS = 6; // at most one "try again" per customer per service in this time

/** Reasons that mean "it's on our side, try again later" (from failReason or a paused service). */
export function retryable(reason = '') {
  const r = String(reason);
  if (/Check the number|can’t receive it|repeat of an order|choose another plan, or|Choose a|Enter /i.test(r) && !/try again later/i.test(r)) return false;
  return /try again|refilling stock|having problems|short network problem|isn’t available right now|not available right now|temporarily unavailable|maintenance|couldn’t complete|No numbers left/i.test(r);
}

const ROUTE = { otp: 'app/numbers', transfer: 'app/send', giftcards: 'app/giftcards', recharge: 'app/recharge' };
export const linkFor = service => ROUTE[service] || `app/${service}`;

/** Puts (or keeps) a customer on the waiting list for one service. Returns true when they are being watched. */
export function watchRetry({ userId, service, target = null, title, link, reason = '', refunded = false }) {
  try {
    if (!userId || !service || !retryable(reason)) return false;
    const t = target == null || target === '' ? null : String(target);
    const recent = get(`SELECT 1 FROM retry_alerts WHERE user_id = ? AND service = ? AND status = 'sent' AND sent_at > ?`, userId, service, new Date(Date.now() - ONE_PER_HOURS * 3600_000).toISOString());
    if (recent) return false;
    const open = get(`SELECT id FROM retry_alerts WHERE user_id = ? AND service = ? AND COALESCE(target, '') = ? AND status = 'waiting'`, userId, service, t || '');
    if (open) run('UPDATE retry_alerts SET title = ?, link = ?, reason = ?, refunded = MAX(refunded, ?), created_at = ? WHERE id = ?', String(title).slice(0, 120), link || linkFor(service), String(reason).slice(0, 300), refunded ? 1 : 0, now(), open.id);
    else run('INSERT INTO retry_alerts (id, user_id, service, target, title, link, reason, refunded, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
      newId('ra'), userId, service, t, String(title).slice(0, 120), link || linkFor(service), String(reason).slice(0, 300), refunded ? 1 : 0, now());
    return true;
  } catch (err) { console.error('[retry]', err.message); return false; }
}

// When each service (and service + network/app) last worked. In memory: a restart only delays alerts until the next success.
const lastOk = new Map();
/** An order of this service just succeeded: the customer's own watch closes, others are told it works again. */
export function serviceWorks(service, target, userId) {
  try {
    const at = now();
    lastOk.set(`${service}|*`, at);
    if (target != null && target !== '') lastOk.set(`${service}|${target}`, at);
    if (userId) run(`UPDATE retry_alerts SET status = 'closed' WHERE user_id = ? AND service = ? AND status = 'waiting'`, userId, service);
    sweepRetries();
  } catch (err) { console.error('[retry]', err.message); }
}

function tell(row) {
  run(`UPDATE retry_alerts SET status = 'sent', sent_at = ? WHERE id = ? AND status = 'waiting'`, now(), row.id);
  // Close their other waiting rows for the same service too, so one message covers them.
  run(`UPDATE retry_alerts SET status = 'closed' WHERE user_id = ? AND service = ? AND status = 'waiting'`, row.user_id, row.service);
  notify(row.user_id, 'tryAgainNow', { title: row.title, link: row.link, refunded: !!row.refunded });
}

/** Sends the alerts that are due; drops old ones. Returns how many were sent. */
export function sweepRetries() {
  const old = new Date(Date.now() - KEEP_HOURS * 3600_000).toISOString();
  run(`UPDATE retry_alerts SET status = 'expired' WHERE status = 'waiting' AND created_at < ?`, old);
  let sent = 0;
  const ripe = new Date(Date.now() - MIN_WAIT_MS).toISOString();
  for (const r of all(`SELECT * FROM retry_alerts WHERE status = 'waiting' AND created_at <= ? ORDER BY created_at LIMIT 200`, ripe)) {
    const ok = r.target ? lastOk.get(`${r.service}|${r.target}`) : lastOk.get(`${r.service}|*`);
    if (ok && ok > r.created_at) { tell(r); sent++; }
  }
  return sent;
}

/** Admin: who is waiting, per service. */
export function waitingRetries() {
  return all(`SELECT service, COUNT(DISTINCT user_id) AS customers, MIN(created_at) AS since FROM retry_alerts WHERE status = 'waiting' AND created_at > ?
    GROUP BY service ORDER BY customers DESC`, new Date(Date.now() - KEEP_HOURS * 3600_000).toISOString());
}
/** Admin "Tell them now" (e.g. after topping up a supplier): tells everyone waiting for this service (or all). */
export function tellWaiting(service = null) {
  const rows = all(`SELECT * FROM retry_alerts WHERE status = 'waiting' AND created_at > ? ${service ? 'AND service = ?' : ''} ORDER BY created_at`,
    new Date(Date.now() - KEEP_HOURS * 3600_000).toISOString(), ...(service ? [service] : []));
  let n = 0;
  for (const r of rows) { if (get(`SELECT status FROM retry_alerts WHERE id = ?`, r.id)?.status === 'waiting') { tell(r); n++; } }
  return n;
}
export const _resetRetry = () => lastOk.clear(); // tests

let timer = null;
export function startRetryAlerts() {
  if (timer || process.env.NODE_TEST_CONTEXT) return;
  timer = setInterval(() => { try { sweepRetries(); } catch (err) { console.error('[retry]', err.message); } }, 60_000);
  timer.unref();
}
