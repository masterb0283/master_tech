// Price alerts: "Tell me when MTN 10GB drops below ₦X." A customer picks a data plan and a target price; every few
// minutes (src/alerts.js) we compare it with what they would pay now (their own price, agents included, with the best
// live deal) and send one notification (bell + push) when it reaches the target. Each alert fires once, then ends.
import { all, get, run } from './db.js';
import { agentPrice } from './rewards.js';
import { findDeal } from './deals.js';
import { inbox } from './inbox.js';
import { bad, HttpError, newId, now, toKobo } from './util.js';

export const ALERTS_MAX = 10;
export const ALERT_DAYS = 90; // an alert that never fires ends after this

run(`CREATE TABLE IF NOT EXISTS price_alerts (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, plan_id TEXT NOT NULL,
  target_kobo INTEGER NOT NULL, label TEXT NOT NULL, created_at TEXT NOT NULL, done_at TEXT, done_price_kobo INTEGER)`);
run('CREATE INDEX IF NOT EXISTS price_alerts_open ON price_alerts (done_at, user_id)');

const naira = k => '₦' + (k / 100).toLocaleString('en-NG', { maximumFractionDigits: 2 });
const planLabel = p => `${p.network} ${p.size}${p.validity ? ` (${String(p.validity).replace(/^1 days\b/i, '1 day')})` : ''}`;

/** What this customer pays for the plan right now (kobo), with the best live deal. null if the plan isn't on sale. */
export function currentPrice(user, planId) {
  const p = get('SELECT * FROM plans WHERE id = ? AND active = 1', planId);
  if (!p) return null;
  const price = agentPrice(user, 'data', p.price_kobo, p.cost_kobo);
  const deal = findDeal({ userId: user.id, service: 'data', target: p.network, planId: p.id, amountKobo: price, costKobo: p.cost_kobo });
  return Math.max(1, price - (deal?.discountKobo || 0));
}

export function listAlerts(user) {
  return all('SELECT * FROM price_alerts WHERE user_id = ? ORDER BY done_at IS NOT NULL, created_at DESC LIMIT 30', user.id).map(a => ({
    id: a.id, planId: a.plan_id, label: a.label, target: a.target_kobo / 100, createdAt: a.created_at,
    done: !!a.done_at, doneAt: a.done_at, donePrice: a.done_price_kobo != null ? a.done_price_kobo / 100 : null,
    now: a.done_at ? null : (currentPrice(user, a.plan_id) ?? null) / 100 || null,
  }));
}

export function createAlert(user, { planId, target }) {
  const p = get('SELECT * FROM plans WHERE id = ? AND active = 1', String(planId || ''));
  if (!p) throw bad('Choose a data plan.', 'planId');
  const t = Number(String(target ?? '').replace(/[,\s₦]/g, ''));
  if (!(t >= 1 && t <= 1_000_000)) throw bad('Enter the price you want, in naira.', 'target');
  const targetKobo = toKobo(t);
  const nowPrice = currentPrice(user, p.id);
  if (nowPrice != null && nowPrice <= targetKobo) throw new HttpError(409, `${planLabel(p)} is already ${naira(nowPrice)}. You can buy it now.`, { field: 'target', code: 'ALREADY_CHEAPER' });
  const open = get('SELECT COUNT(*) AS n FROM price_alerts WHERE user_id = ? AND done_at IS NULL', user.id).n;
  if (open >= ALERTS_MAX) throw bad(`You can have up to ${ALERTS_MAX} price alerts. Delete one first.`, 'target');
  run('DELETE FROM price_alerts WHERE user_id = ? AND plan_id = ? AND done_at IS NULL', user.id, p.id); // one per plan: replace it
  const id = newId('pa');
  run('INSERT INTO price_alerts (id, user_id, plan_id, target_kobo, label, created_at) VALUES (?,?,?,?,?,?)', id, user.id, p.id, targetKobo, planLabel(p), now());
  return id;
}

export const deleteAlert = (user, id) => run('DELETE FROM price_alerts WHERE id = ? AND user_id = ?', String(id), user.id).changes > 0;

/** Sends the alerts whose plan has reached the target. Returns how many were sent. */
export function checkPriceAlerts() {
  const cutoff = new Date(Date.now() - ALERT_DAYS * 86400_000).toISOString();
  run('DELETE FROM price_alerts WHERE done_at IS NULL AND created_at < ?', cutoff);
  run('DELETE FROM price_alerts WHERE done_at IS NOT NULL AND done_at < ?', cutoff);
  let sent = 0;
  for (const a of all('SELECT * FROM price_alerts WHERE done_at IS NULL LIMIT 2000')) {
    const user = get(`SELECT * FROM users WHERE id = ? AND status = 'active'`, a.user_id);
    if (!user) continue;
    const price = currentPrice(user, a.plan_id);
    if (price == null || price > a.target_kobo) continue;
    // Mark first, so a slow notification can never send it twice.
    if (run('UPDATE price_alerts SET done_at = ?, done_price_kobo = ? WHERE id = ? AND done_at IS NULL', now(), price, a.id).changes !== 1) continue;
    inbox(a.user_id, { title: `🔔 ${a.label} is now ${naira(price)}`, body: `It dropped to your price (you asked for ${naira(a.target_kobo)} or less). Prices can change again, so buy while it lasts.`, link: `app/data?plan=${encodeURIComponent(a.plan_id)}`, kind: 'deal' });
    sent++;
  }
  return sent;
}
