// Bulk buying: data or airtime to up to 100 numbers in one go (handy for agents, offices, families).
// One PIN confirmation creates a job; numbers are bought one by one in the background with the normal purchase flow
// (so each gets its own receipt, price checks, refunds on failure, cashback/agent prices). The job survives restarts.
import { all, get, run } from './db.js';
import { getUser } from './ledger.js';
import { inbox } from './inbox.js';
import { NETWORKS } from './catalog.js';
import { HttpError, isPhone, newId, normalizePhone, now } from './util.js';

export const BULK_MAX = 100;
export const networkOf = phone => Object.entries(NETWORKS).find(([, pre]) => pre.some(p => phone.startsWith(p)))?.[0] || null;

/** "0803…, 0805…\n0703…" → { numbers: [{phone, network}], invalid: [...], duplicates: n } */
/** Splits pasted text into numbers: lines, commas or semicolons separate numbers; spaces inside a number
 *  ("0805 123 4567") are fine, and several numbers on one line separated by spaces also work. */
export function splitNumbers(text) {
  const out = [];
  for (const seg of String(text || '').split(/[\n\r,;]+/).map(x => x.trim()).filter(Boolean)) {
    const joined = seg.replace(/[\s\-().]/g, '');
    if (isPhone(normalizePhone(joined))) out.push(joined);
    else out.push(...seg.split(/\s+/).filter(Boolean));
  }
  return out;
}

export function parseNumbers(text) {
  const seen = new Set(), numbers = [], invalid = [];
  let duplicates = 0;
  for (const raw of splitNumbers(text)) {
    const phone = normalizePhone(raw);
    if (!isPhone(phone)) { invalid.push(raw); continue; }
    if (seen.has(phone)) { duplicates++; continue; }
    seen.add(phone); numbers.push({ phone, network: networkOf(phone) });
  }
  return { numbers, invalid, duplicates };
}

export const publicJob = j => j && ({
  id: j.id, service: j.service, title: j.title, status: j.status, total: j.total, done: j.done_count, ok: j.ok_count, failed: j.failed_count,
  createdAt: j.created_at, finishedAt: j.finished_at,
  items: all('SELECT idx, phone, network, status, ref, message FROM bulk_items WHERE job_id = ? ORDER BY idx', j.id),
});

export function createJob(userId, { service, title, spec, numbers }) {
  if (get(`SELECT 1 FROM bulk_jobs WHERE user_id = ? AND status IN ('queued','running')`, userId)) throw new HttpError(409, 'You already have a bulk order running. Wait for it to finish.', { code: 'BUSY' });
  const id = newId('bk');
  run(`INSERT INTO bulk_jobs (id, user_id, service, title, spec, status, total, done_count, ok_count, failed_count, created_at) VALUES (?,?,?,?,?,'queued',?,0,0,0,?)`,
    id, userId, service, title, JSON.stringify(spec), numbers.length, now());
  numbers.forEach((n, i) => run('INSERT INTO bulk_items (job_id, idx, phone, network, status) VALUES (?,?,?,?,?)', id, i, n.phone, n.network, 'queued'));
  return id;
}

let running = false;
/** Works through queued jobs one number at a time. performPurchase is passed in to avoid a circular import. */
export async function processJobs(performPurchase) {
  if (running) return; running = true;
  try {
    for (;;) {
      const job = get(`SELECT * FROM bulk_jobs WHERE status IN ('queued','running') ORDER BY created_at LIMIT 1`);
      if (!job) break;
      run(`UPDATE bulk_jobs SET status = 'running' WHERE id = ?`, job.id);
      const spec = JSON.parse(job.spec);
      const user = getUser(job.user_id);
      // Interrupted by a restart while a number was being bought: never buy it again. Its order (if the money was
      // taken) decides the result; if it never got that far, it is simply bought now.
      for (const item of all(`SELECT * FROM bulk_items WHERE job_id = ? AND status = 'sending' ORDER BY idx`, job.id)) {
        const t = item.ref ? get('SELECT status FROM transactions WHERE ref = ?', item.ref) : null;
        if (!t) { run(`UPDATE bulk_items SET status = 'queued' WHERE job_id = ? AND idx = ?`, job.id, item.idx); continue; }
        const status = t.status === 'success' ? 'delivered' : t.status === 'pending' ? 'processing' : 'failed';
        run('UPDATE bulk_items SET status = ?, message = ? WHERE job_id = ? AND idx = ?', status, status === 'delivered' ? '' : status === 'processing' ? 'Waiting for the network' : 'Failed, refunded', job.id, item.idx);
        run(`UPDATE bulk_jobs SET done_count = done_count + 1, ok_count = ok_count + ?, failed_count = failed_count + ? WHERE id = ?`, status === 'failed' ? 0 : 1, status === 'failed' ? 1 : 0, job.id);
      }
      for (const item of all(`SELECT * FROM bulk_items WHERE job_id = ? AND status = 'queued' ORDER BY idx`, job.id)) {
        let status = 'failed', ref = null, message = '';
        if (!run(`UPDATE bulk_items SET status = 'sending' WHERE job_id = ? AND idx = ? AND status = 'queued'`, job.id, item.idx).changes) continue;
        if (!user || user.status !== 'active') message = 'Account not active';
        else {
          try {
            const body = job.service === 'data' ? { service: 'data', planId: spec.planId, phone: item.phone } : { service: 'airtime', network: item.network || spec.network, phone: item.phone, amount: String(spec.amount) };
            const r = await performPurchase(user, body, { pinChecked: true, quiet: true,
              onDebit: t => run('UPDATE bulk_items SET ref = ? WHERE job_id = ? AND idx = ?', t.ref, job.id, item.idx) });
            ref = r.body.transaction?.ref || null;
            status = r.status === 200 ? 'delivered' : r.status === 202 ? 'processing' : 'failed';
            message = r.status === 200 ? '' : r.status === 202 ? 'Waiting for the network' : (r.body?.error || 'Failed, refunded');
          } catch (err) { message = err.code === 'INSUFFICIENT' ? 'Not enough money in the wallet' : err.message; }
        }
        run('UPDATE bulk_items SET status = ?, ref = ?, message = ? WHERE job_id = ? AND idx = ?', status, ref, message, job.id, item.idx);
        run(`UPDATE bulk_jobs SET done_count = done_count + 1, ok_count = ok_count + ?, failed_count = failed_count + ? WHERE id = ?`, status === 'failed' ? 0 : 1, status === 'failed' ? 1 : 0, job.id);
      }
      run(`UPDATE bulk_jobs SET status = 'done', finished_at = ? WHERE id = ?`, now(), job.id);
      const j = get('SELECT * FROM bulk_jobs WHERE id = ?', job.id);
      inbox(job.user_id, { title: `Bulk order finished: ${j.ok_count} of ${j.total} done`, body: `${j.title}${j.failed_count ? ` · ${j.failed_count} failed and were refunded` : ''}`, link: 'app/bulk', kind: j.failed_count ? 'orderRefunded' : 'order' });
    }
  } finally { running = false; }
}
