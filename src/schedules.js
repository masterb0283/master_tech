// Auto top-up: repeat a data, airtime, cable TV or electricity purchase every week or every month.
// The customer creates it by ticking "Repeat automatically" when confirming an order with their PIN; that confirmation
// authorises the repeats. Each run re-prices the order exactly like a normal purchase. If the wallet is short, the run
// is skipped (customer notified) and tried again at the next date. A schedule pauses itself after 3 failures in a row.
import { all, get, run } from './db.js';
import { getUser } from './ledger.js';
import { inbox } from './inbox.js';
import { HttpError, newId, now } from './util.js';

export const REPEATABLE = ['data', 'airtime', 'cable', 'electricity'];
const MAX_PER_USER = 10;
const SAFE_KEYS = ['service', 'planId', 'phone', 'network', 'amount', 'disco', 'type', 'meter', 'provider', 'iuc', 'package'];

export function nextRun(from, every) {
  const d = new Date(from);
  if (every === 'weekly') d.setDate(d.getDate() + 7);
  else { const day = d.getDate(); d.setMonth(d.getMonth() + 1); if (d.getDate() < day) d.setDate(0); } // 31st → last day of the month
  return d.toISOString();
}

/** Called after a successful purchase that the customer asked to repeat. */
export function createSchedule(userId, body, txn, every) {
  if (!['weekly', 'monthly'].includes(every)) return null;
  if (!REPEATABLE.includes(body.service)) throw new HttpError(400, 'Only data, airtime, cable TV and electricity can repeat automatically.', { field: 'repeat' });
  if (get(`SELECT COUNT(*) AS n FROM schedules WHERE user_id = ? AND status <> 'deleted'`, userId).n >= MAX_PER_USER) throw new HttpError(400, `You can have up to ${MAX_PER_USER} auto top-ups.`, { field: 'repeat' });
  const payload = Object.fromEntries(SAFE_KEYS.filter(k => body[k] != null).map(k => [k, String(body[k])]));
  const id = newId('sc');
  run(`INSERT INTO schedules (id, user_id, service, payload, title, amount_kobo, every, next_run_at, status, failures, runs, created_at) VALUES (?,?,?,?,?,?,?,?,'active',0,0,?)`,
    id, userId, body.service, JSON.stringify(payload), txn.title, txn.total_kobo, every, nextRun(new Date(), every), now());
  return id;
}

export const publicSchedule = s => ({
  id: s.id, service: s.service, title: s.title, amount: s.amount_kobo / 100, every: s.every, nextRunAt: s.next_run_at, status: s.status,
  lastRunAt: s.last_run_at, lastResult: s.last_result, runs: s.runs, createdAt: s.created_at,
});
export const listSchedules = userId => all(`SELECT * FROM schedules WHERE user_id = ? AND status <> 'deleted' ORDER BY created_at DESC`, userId).map(publicSchedule);

/** Runs every schedule that is due. performPurchase is passed in to avoid a circular import. */
export async function runDueSchedules(performPurchase) {
  const due = all(`SELECT * FROM schedules WHERE status = 'active' AND next_run_at <= ? ORDER BY next_run_at LIMIT 50`, now());
  let done = 0;
  for (const s of due) {
    // Claim it first, so two runners can never buy twice. The next date is always in the future: after downtime,
    // missed dates are skipped (one purchase now), never bought one after another.
    let next = nextRun(s.next_run_at, s.every);
    while (Date.parse(next) <= Date.now()) next = nextRun(next, s.every);
    if (!run(`UPDATE schedules SET next_run_at = ?, last_run_at = ? WHERE id = ? AND next_run_at = ? AND status = 'active'`, next, now(), s.id, s.next_run_at).changes) continue;
    const user = getUser(s.user_id);
    if (!user || user.status !== 'active') { run(`UPDATE schedules SET status = 'paused', last_result = 'Account not active' WHERE id = ?`, s.id); continue; }
    let result, ok = false;
    try {
      const r = await performPurchase(user, JSON.parse(s.payload), { pinChecked: true, noRetry: true }); // retries by itself
      ok = r.status === 200 || r.status === 202;
      result = r.status === 200 ? 'Delivered' : r.status === 202 ? 'Processing' : (r.body?.error || 'Failed, refunded');
    } catch (err) {
      result = err.code === 'INSUFFICIENT' ? 'Skipped: not enough money in the wallet' : err.message;
    }
    const failures = ok ? 0 : s.failures + 1;
    const pause = failures >= 3;
    run(`UPDATE schedules SET last_result = ?, failures = ?, runs = runs + ?, status = ? WHERE id = ?`, result, failures, ok ? 1 : 0, pause ? 'paused' : 'active', s.id);
    if (!ok) inbox(s.user_id, { title: `Auto top-up ${pause ? 'paused' : 'skipped'}: ${s.title}`, body: `${result}.${pause ? ' It failed 3 times in a row, so it’s paused. Fund your wallet and switch it back on.' : ' We’ll try again at the next date.'}`, link: 'app/auto', kind: 'orderRefunded' });
    done++;
  }
  return done;
}
