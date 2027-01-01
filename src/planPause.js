// A data plan that every supplier keeps refusing is taken off sale for an hour, so customers pick a working plan
// instead of paying and getting a refund. Two refusals everywhere within an hour pause it; it comes back by itself.
import { run } from './db.js';
import { tgAlert } from './telegram.js';

const WINDOW_MS = 60 * 60_000, PAUSE_MS = 60 * 60_000, LIMIT = 2;
const refusals = new Map(); // plan id → times every supplier refused it (last hour)

/** The plan is paused right now. */
export const planPaused = p => !!(p?.paused_until && Date.parse(p.paused_until) > Date.now());
/** SQL for "not paused" (pass nowIso() as its parameter). */
export const NOT_PAUSED = '(paused_until IS NULL OR paused_until <= ?)';
export const nowIso = () => new Date().toISOString();

/** Every supplier (and every stand-in plan) clearly refused this plan. A skipped low wallet is not the plan's fault. */
export function noteRefusedEverywhere(plan, err) {
  if (!plan?.id || err?.skipped) return false;
  const t = Date.now(), list = (refusals.get(plan.id) || []).filter(x => t - x < WINDOW_MS);
  list.push(t);
  if (list.length < LIMIT) { refusals.set(plan.id, list); return false; }
  refusals.delete(plan.id);
  const until = new Date(t + PAUSE_MS).toISOString();
  run('UPDATE plans SET paused_until = ? WHERE id = ?', until, plan.id);
  const label = `${plan.network} ${plan.size} ${plan.type} (${plan.validity})`;
  console.warn(`[data] ${label} paused for an hour: every supplier refused it ${LIMIT} times.`);
  tgAlert('failedOrders', `⏸️ ${label} hidden for 1 hour`, [`Every supplier refused it ${LIMIT} times in the last hour (${String(err?.message || '').slice(0, 120)}).`, 'Customers don’t see it for now, so they pick a plan that works. It comes back by itself.'], 'admin/plans');
  return true;
}
/** A delivery went through: forget its earlier refusals. */
export const noteDelivered = planId => { refusals.delete(planId); };
/** For tests. */
export const resetPlanPause = () => refusals.clear();
