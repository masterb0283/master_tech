// Today's Deals: time-limited discounts the owner sets in Admin › Deals, applied automatically (no code to type).
//   A deal targets a service, optionally one network/provider/exam and (for data) one plan, between two times,
//   with a total number of uses and a per-customer limit.
//   Safety: a deal never takes the price below what the order costs you at the provider (+ ₦1) when that cost is
//   known, and failed or refunded orders don't count against the limits (same as promo codes).
//   Deals apply to single purchases made in the app; bulk orders and automatic repeats pay the normal price.
import { all, get, run } from './db.js';
import { HttpError, newId, now, toNaira } from './util.js';
import { inbox } from './inbox.js';
import { agentPrice, isAgent } from './rewards.js';

export const DEAL_SERVICES = ['data', 'airtime', 'electricity', 'cable', 'exam', 'betting', 'recharge', 'internet', 'sms', 'boost', 'otp', 'accounts'];

const usedCount = (dealId, userId = null) => get(`SELECT COUNT(*) AS n FROM deal_uses u JOIN transactions t ON t.id = u.txn_id
  WHERE u.deal_id = ? AND t.status IN ('success','pending') ${userId ? 'AND u.user_id = ?' : ''}`, ...[dealId, ...(userId ? [userId] : [])]).n;
const givenKobo = dealId => get(`SELECT COALESCE(SUM(u.discount_kobo),0) AS s FROM deal_uses u JOIN transactions t ON t.id = u.txn_id
  WHERE u.deal_id = ? AND t.status IN ('success','pending')`, dealId).s;

/** The discount (kobo) a deal gives on an order, after the safety limits. 0 = nothing to give. */
export function dealDiscount(d, { amountKobo, feeKobo = 0, costKobo = null }) {
  let k = d.kind === 'percent' ? Math.floor(amountKobo * d.value / 100) : Math.round(d.value * 100);
  if (d.max_discount_kobo) k = Math.min(k, d.max_discount_kobo);
  const room = costKobo != null ? amountKobo + feeKobo - costKobo - 100 : amountKobo - 100; // never below cost + ₦1
  return Math.max(0, Math.min(k, room, amountKobo - 100));
}

const isLive = (d, t = now()) => d.active && (!d.starts_at || d.starts_at <= t) && (!d.ends_at || d.ends_at > t);
const matches = (d, { service, target, planId }) => d.service === service && (!d.target || d.target === target) && (!d.plan_id || d.plan_id === planId);
const hasRoom = (d, userId) => (!d.max_uses || usedCount(d.id) < d.max_uses) && (!userId || !d.per_user || usedCount(d.id, userId) < d.per_user);

/** The best live deal for an order, or null: { id, title, discountKobo }. */
export function findDeal({ userId, service, target = null, planId = null, amountKobo, feeKobo = 0, costKobo = null }) {
  if (!DEAL_SERVICES.includes(service)) return null;
  let best = null;
  for (const d of all('SELECT * FROM deals WHERE active = 1 AND service = ?', service)) {
    if (!isLive(d) || !matches(d, { service, target, planId }) || !hasRoom(d, userId)) continue;
    const k = dealDiscount(d, { amountKobo, feeKobo, costKobo });
    if (k > 0 && (!best || k > best.discountKobo)) best = { id: d.id, title: d.title, discountKobo: k };
  }
  return best;
}

export const recordDealUse = (dealId, userId, txnId, discountKobo) =>
  run('INSERT INTO deal_uses (id, deal_id, user_id, txn_id, discount_kobo, created_at) VALUES (?,?,?,?,?,?)', newId('du'), dealId, userId, txnId, discountKobo, now());

const label = d => (d.kind === 'percent' ? `${d.value}% off` : `₦${Number(d.value).toLocaleString('en-NG')} off`);

/** Deals for customers: live now, plus those starting in the next 24 hours. Plan prices are this viewer's own price
 *  (an agent's or a store customer's price), so a deal shows only where it really lowers what they pay. */
export function publicDeals(user = null) {
  const t = now(), soon = new Date(Date.now() + 24 * 3600_000).toISOString();
  return all('SELECT * FROM deals WHERE active = 1 AND (ends_at IS NULL OR ends_at > ?) AND (starts_at IS NULL OR starts_at <= ?) ORDER BY COALESCE(ends_at, \'9999\') ASC', t, soon)
    .map(d => {
      const used = usedCount(d.id), left = d.max_uses ? Math.max(0, d.max_uses - used) : null;
      if (left === 0) return null;
      const plan = d.plan_id ? get('SELECT * FROM plans WHERE id = ? AND active = 1', d.plan_id) : null;
      if (d.plan_id && !plan) return null;
      const out = {
        id: d.id, title: d.title, service: d.service, target: d.target, planId: d.plan_id, label: label(d), kind: d.kind, value: d.value,
        maxDiscount: d.max_discount_kobo ? toNaira(d.max_discount_kobo) : null,
        startsAt: d.starts_at, endsAt: d.ends_at, live: isLive(d, t), left,
        usedUp: !!(user && d.per_user && usedCount(d.id, user.id) >= d.per_user),
      };
      if (plan) {
        const mine = agentPrice(user, 'data', plan.price_kobo, plan.cost_kobo ?? null);
        const k = dealDiscount(d, { amountKobo: mine, costKobo: plan.cost_kobo ?? null });
        const info = { network: plan.network, size: plan.size, type: plan.type, validity: plan.validity };
        if (!k) {
          // An agent (or store) price already at or below what the deal gives customers: still shown, so the owner and
          // agents see what customers are offered, marked as not lowering their own price (it isn't applied to them).
          const kc = mine < plan.price_kobo ? dealDiscount(d, { amountKobo: plan.price_kobo, costKobo: plan.cost_kobo ?? null }) : 0;
          if (!kc) return null;
          return Object.assign(out, { plan: info, price: toNaira(plan.price_kobo), dealPrice: toNaira(plan.price_kobo - kc), yourPrice: toNaira(mine), yoursLower: true });
        }
        Object.assign(out, { plan: info, price: toNaira(mine), dealPrice: toNaira(mine - k) });
        // A customer (not an agent, not a store's customer): what an agent pays for this plan every day, if lower still.
        if (!isAgent(user) && !user?.site_id) {
          const ag = agentPrice({ tier: 'agent' }, 'data', plan.price_kobo, plan.cost_kobo ?? null);
          if (ag < mine - k) out.agentPrice = toNaira(ag);
        }
      }
      return out;
    }).filter(Boolean);
}

/* ---------- Admin ---------- */
export function listDeals() {
  return all('SELECT * FROM deals ORDER BY created_at DESC LIMIT 100').map(d => {
    const plan = d.plan_id ? get('SELECT network, size, type, price_kobo, cost_kobo FROM plans WHERE id = ?', d.plan_id) : null;
    return {
      id: d.id, title: d.title, service: d.service, target: d.target, planId: d.plan_id, kind: d.kind, value: d.value, label: label(d),
      maxDiscount: d.max_discount_kobo ? toNaira(d.max_discount_kobo) : null, startsAt: d.starts_at, endsAt: d.ends_at,
      maxUses: d.max_uses, perUser: d.per_user, active: !!d.active, note: d.note, notifiedAt: d.notified_at, createdAt: d.created_at,
      used: usedCount(d.id), discountGiven: toNaira(givenKobo(d.id)), live: isLive(d),
      plan: plan ? { label: `${plan.network} ${plan.size} ${plan.type}`, price: toNaira(plan.price_kobo), dealPrice: toNaira(plan.price_kobo - dealDiscount(d, { amountKobo: plan.price_kobo, costKobo: plan.cost_kobo ?? null })) } : null,
    };
  });
}

export function saveDeal(b, { targets }) {
  const bad = (msg, field) => new HttpError(400, msg, { field });
  const service = String(b.service || '');
  if (!DEAL_SERVICES.includes(service)) throw bad('Choose a service.', 'service');
  const target = b.target ? String(b.target) : null;
  if (target && !(targets[service] || []).includes(target)) throw bad('Choose from the list.', 'target');
  let planId = null;
  if (service === 'data' && b.planId) {
    const p = get('SELECT * FROM plans WHERE id = ?', String(b.planId));
    if (!p) throw bad('That plan no longer exists.', 'planId');
    if (target && p.network !== target) throw bad('That plan is for another network.', 'planId');
    planId = p.id;
  }
  const kind = b.kind === 'fixed' ? 'fixed' : 'percent';
  const value = Number(b.value);
  if (!(value > 0) || (kind === 'percent' && value > 90) || (kind === 'fixed' && value > 100_000)) throw bad(kind === 'percent' ? 'Enter 1 to 90 (%).' : 'Enter an amount up to ₦100,000.', 'value');
  const int = (v, max, field) => { if (v === '' || v == null) return null; const n = Math.round(Number(v)); if (!(n >= 0 && n <= max)) throw bad('Check this number.', field); return n || null; };
  const maxDiscount = int(b.maxDiscount, 1_000_000, 'maxDiscount');
  const date = (v, field) => { if (!v) return null; const d = new Date(v); if (Number.isNaN(d.getTime())) throw bad('Enter a valid date and time.', field); return d.toISOString(); };
  const startsAt = date(b.startsAt, 'startsAt') || now(), endsAt = date(b.endsAt, 'endsAt');
  if (!endsAt) throw bad('Choose when the deal ends.', 'endsAt');
  if (endsAt <= startsAt) throw bad('The end must be after the start.', 'endsAt');
  if (endsAt <= now()) throw bad('That time has already passed.', 'endsAt');
  const title = String(b.title || '').trim().slice(0, 60) || null;
  if (!title) throw bad('Give the deal a short name customers will see, e.g. “MTN 1GB weekend deal”.', 'title');
  const row = [title, service, target, planId, kind, value, maxDiscount ? maxDiscount * 100 : null, startsAt, endsAt,
    int(b.maxUses, 1_000_000, 'maxUses'), b.perUser === '' || b.perUser == null ? 1 : int(b.perUser, 1000, 'perUser'), String(b.note || '').slice(0, 120)];
  if (b.id && get('SELECT 1 FROM deals WHERE id = ?', String(b.id))) {
    run('UPDATE deals SET title = ?, service = ?, target = ?, plan_id = ?, kind = ?, value = ?, max_discount_kobo = ?, starts_at = ?, ends_at = ?, max_uses = ?, per_user = ?, note = ? WHERE id = ?', ...row, String(b.id));
    return String(b.id);
  }
  const id = newId('deal');
  run('INSERT INTO deals (title, service, target, plan_id, kind, value, max_discount_kobo, starts_at, ends_at, max_uses, per_user, note, id, active, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,1,?)', ...row, id, now());
  return id;
}

export function setDealActive(id, active) {
  run('UPDATE deals SET active = ? WHERE id = ?', active ? 1 : 0, String(id));
}

/** Tells every active customer about a deal (bell + phone notification). Once per deal. */
export function notifyDeal(id) {
  const d = get('SELECT * FROM deals WHERE id = ?', String(id));
  if (!d) throw new HttpError(404, 'Deal not found.');
  if (!isLive(d) && !(d.active && d.starts_at > now())) throw new HttpError(400, 'This deal has ended or is switched off.');
  if (d.notified_at) throw new HttpError(409, 'Customers were already told about this deal.');
  run('UPDATE deals SET notified_at = ? WHERE id = ?', now(), d.id);
  const users = all(`SELECT id FROM users WHERE status = 'active'`);
  const when = d.starts_at > now() ? ` Starts ${new Date(d.starts_at).toLocaleString('en-NG', { timeZone: 'Africa/Lagos', weekday: 'short', hour: 'numeric', minute: '2-digit' })}.` : '';
  const ends = d.ends_at ? ` Ends ${new Date(d.ends_at).toLocaleString('en-NG', { timeZone: 'Africa/Lagos', weekday: 'short', hour: 'numeric', minute: '2-digit' })}.` : '';
  for (const u of users) inbox(u.id, { title: `🔥 Today’s deal: ${d.title}`, body: `${label(d)}${d.max_uses ? `, first ${d.max_uses} buyers only` : ''}.${when}${ends}`, link: 'app/deals', kind: 'deal' });
  return users.length;
}
