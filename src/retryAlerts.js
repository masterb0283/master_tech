// "Try again now": when an order fails for a reason on our side (a supplier's wallet is low, a network is down, the
// service is paused), the customer is put on a short waiting list. When the same service works again (another order
// of it succeeds) they are marked "ready" and the owner gets a Telegram note; nothing is sent until the owner approves it
// in Admin (Overview › waiting to try again). Then each gets one notification with a button straight back to the order.
// Customer mistakes (wrong number, barred line, repeat order) are never watched.
import { all, get, run } from './db.js';
import { newId, now } from './util.js';
import { notify } from './notify.js';
import { tgAlert } from './telegram.js';

run(`CREATE TABLE IF NOT EXISTS retry_alerts (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, service TEXT NOT NULL, target TEXT, title TEXT NOT NULL, link TEXT NOT NULL,
  reason TEXT, refunded INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'waiting', created_at TEXT NOT NULL, sent_at TEXT, ready_at TEXT)`);
try { run('ALTER TABLE retry_alerts ADD COLUMN ready_at TEXT'); } catch { /* already there */ }
run('CREATE INDEX IF NOT EXISTS retry_alerts_wait ON retry_alerts (status, service)');

const KEEP_HOURS = 24;   // after this, the watch is dropped quietly
const MIN_WAIT_MS = 3 * 60_000; // a failure this recent isn't marked ready yet
const ONE_PER_HOURS = 6; // at most one "try again" per customer per service in this time

// The message the owner approves. They can edit it before sending; {name} becomes the customer's first name and
// {order} the order ("MTN ₦500 airtime"). The last one sent is remembered as the next default.
export const DEFAULT_RETRY_MSG = { title: 'It’s available now: you can try again', text: 'We’re sorry for the delay. {order} is available now, so you can try again now.' };
const plain = (s, max) => String(s ?? '').replace(/[<>]/g, '').replace(/[\u0000-\u0009\u000B-\u001F\u007F]/g, '').replace(/\n{3,}/g, '\n\n').trim().slice(0, max);
/** The saved message (or the default). */
export function retryMessage() {
  try { const m = JSON.parse(get('SELECT value FROM settings WHERE key = ?', 'retryMessage')?.value || 'null'); if (m?.title && m?.text) return m; } catch { /* default */ }
  return { ...DEFAULT_RETRY_MSG };
}
/** Checks an edited message: { msg } or { error }. Nothing given → the saved one. */
export function retryMessageFrom(body) {
  if (body?.title == null && body?.text == null) return { msg: retryMessage() };
  const title = plain(body.title, 80), text = plain(body.text, 500);
  if (title.length < 3) return { error: 'Write a short heading for the message.' };
  if (text.length < 5) return { error: 'Write the message the customers will get.' };
  return { msg: { title, text } };
}
function saveMessage(msg) {
  run(`INSERT INTO settings (key, value, updated_at, updated_by) VALUES ('retryMessage', ?, ?, 'admin')
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`, JSON.stringify(msg), now());
}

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
    const open = get(`SELECT id FROM retry_alerts WHERE user_id = ? AND service = ? AND COALESCE(target, '') = ? AND status IN ('waiting', 'ready')`, userId, service, t || '');
    if (open) run("UPDATE retry_alerts SET title = ?, link = ?, reason = ?, refunded = MAX(refunded, ?), created_at = ?, status = 'waiting', ready_at = NULL WHERE id = ?", String(title).slice(0, 120), link || linkFor(service), String(reason).slice(0, 300), refunded ? 1 : 0, now(), open.id);
    else run('INSERT INTO retry_alerts (id, user_id, service, target, title, link, reason, refunded, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
      newId('ra'), userId, service, t, String(title).slice(0, 120), link || linkFor(service), String(reason).slice(0, 300), refunded ? 1 : 0, now());
    return true;
  } catch (err) { console.error('[retry]', err.message); return false; }
}

// When each service (and service + network/app) last worked. In memory: a restart only delays alerts until the next success.
const lastOk = new Map();
/** An order of this service just succeeded: the customer's own watch closes; others become ready to be told. */
export function serviceWorks(service, target, userId) {
  try {
    const at = now();
    lastOk.set(`${service}|*`, at);
    if (target != null && target !== '') lastOk.set(`${service}|${target}`, at);
    if (userId) run(`UPDATE retry_alerts SET status = 'closed' WHERE user_id = ? AND service = ? AND status IN ('waiting', 'ready')`, userId, service);
    sweepRetries();
  } catch (err) { console.error('[retry]', err.message); }
}

function tell(row, msg) {
  run(`UPDATE retry_alerts SET status = 'sent', sent_at = ? WHERE id = ? AND status IN ('waiting', 'ready')`, now(), row.id);
  // Close their other waiting rows for the same service too, so one message covers them.
  run(`UPDATE retry_alerts SET status = 'closed' WHERE user_id = ? AND service = ? AND status IN ('waiting', 'ready')`, row.user_id, row.service);
  notify(row.user_id, 'tryAgainNow', { title: row.title, link: row.link, refunded: !!row.refunded, msg });
}

const told = new Map(); // service -> when the owner was last told on Telegram
/** Marks watches whose service works again as ready (the owner approves sending); drops old ones. Returns how many became ready. */
export function sweepRetries() {
  const old = new Date(Date.now() - KEEP_HOURS * 3600_000).toISOString();
  run(`UPDATE retry_alerts SET status = 'expired' WHERE status IN ('waiting', 'ready') AND created_at < ?`, old);
  let ready = 0;
  const ripe = new Date(Date.now() - MIN_WAIT_MS).toISOString();
  const by = new Map();
  for (const r of all(`SELECT * FROM retry_alerts WHERE status = 'waiting' AND created_at <= ? ORDER BY created_at LIMIT 500`, ripe)) {
    const ok = r.target ? lastOk.get(`${r.service}|${r.target}`) : lastOk.get(`${r.service}|*`);
    if (ok && ok > r.created_at) { run(`UPDATE retry_alerts SET status = 'ready', ready_at = ? WHERE id = ?`, now(), r.id); ready++; by.set(r.service, (by.get(r.service) || 0) + 1); }
  }
  for (const [service, n] of by) { // one Telegram note per service per hour, so the owner can approve
    if (Date.now() - (told.get(service) || 0) < 3600_000) continue;
    told.set(service, Date.now());
    tgAlert('retryReady', `🔔 ${service} works again: customers can be told to try again`, [`${n} customer${n === 1 ? '' : 's'} whose order failed earlier. Approve the message in Admin › Overview.`], 'admin');
  }
  return ready;
}

/** Admin: who is waiting, per service (ready = the service has worked since their failure). */
export function waitingRetries() {
  return all(`SELECT service, COUNT(DISTINCT user_id) AS customers, COUNT(DISTINCT CASE WHEN status = 'ready' THEN user_id END) AS ready, MIN(created_at) AS since FROM retry_alerts WHERE status IN ('waiting', 'ready') AND created_at > ?
    GROUP BY service ORDER BY ready DESC, customers DESC`, new Date(Date.now() - KEEP_HOURS * 3600_000).toISOString());
}
/** Admin approves: tells everyone waiting for this service (or all), ready or not (e.g. right after a top-up). */
export function tellWaiting(service = null, msg = retryMessage()) {
  const rows = all(`SELECT * FROM retry_alerts WHERE status IN ('waiting', 'ready') AND created_at > ? ${service ? 'AND service = ?' : ''} ORDER BY created_at`,
    new Date(Date.now() - KEEP_HOURS * 3600_000).toISOString(), ...(service ? [service] : []));
  let n = 0;
  for (const r of rows) { if (['waiting', 'ready'].includes(get(`SELECT status FROM retry_alerts WHERE id = ?`, r.id)?.status)) { tell(r, msg); n++; } }
  if (n) saveMessage(msg);
  return n;
}
/** Owner, from a failed order: "it's available now". Once per order; closes that customer's watch for the service. */
export function tellForTxn(t, msg = retryMessage()) {
  if (!t || t.status !== 'failed' || t.direction !== 'debit') return { ok: false, error: 'Only a failed order can be followed up.' };
  const key = `txn:${t.id}`;
  if (get('SELECT 1 FROM retry_alerts WHERE target = ? AND status = ?', key, 'sent')) return { ok: false, error: 'This customer was already told about this order.' };
  run(`UPDATE retry_alerts SET status = 'closed' WHERE user_id = ? AND service = ? AND status IN ('waiting', 'ready')`, t.user_id, t.service);
  run(`INSERT INTO retry_alerts (id, user_id, service, target, title, link, reason, refunded, status, created_at, sent_at) VALUES (?,?,?,?,?,?,?,?,'sent',?,?)`,
    newId('ra'), t.user_id, t.service, key, String(t.title).slice(0, 120), t.again || linkFor(t.service), 'Told by the owner', 1, now(), now());
  notify(t.user_id, 'tryAgainNow', { title: t.title, link: t.again || linkFor(t.service), refunded: true, msg });
  saveMessage(msg);
  return { ok: true };
}
/** Which of these failed orders the owner already followed up. */
export const toldTxnIds = ids => new Set(ids.length ? all(`SELECT target FROM retry_alerts WHERE status = 'sent' AND target IN (${ids.map(() => '?').join(',')})`, ...ids.map(i => `txn:${i}`)).map(r => r.target.slice(4)) : []);

export const _resetRetry = () => { lastOk.clear(); told.clear(); }; // tests

let timer = null;
export function startRetryAlerts() {
  if (timer || process.env.NODE_TEST_CONTEXT) return;
  timer = setInterval(() => { try { sweepRetries(); } catch (err) { console.error('[retry]', err.message); } }, 60_000);
  timer.unref();
}
