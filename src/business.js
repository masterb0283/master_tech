// My Business: a dashboard for agents (resellers) who buy for their own customers.
//   - Their selling prices: a simple rule per service (airtime and recharge cards sell at face value + %,
//     the rest at what they paid + ₦ or %). Used to estimate sales and profit, and for their shareable price list.
//   - Reports for a period: orders, money spent, estimated sales and profit, customers, by day and by service.
//   - Customers are the numbers they buy for (phone, meter, smartcard), named from their saved beneficiaries.
//   - "Customers to follow up": numbers they used to top up regularly that have gone quiet.
import config from './config.js';
import { all, get, run } from './db.js';
import { HttpError, newId, now, toNaira } from './util.js';
import { isAgent, agentPrice } from './rewards.js';

export const BIZ_SERVICES = ['data', 'airtime', 'electricity', 'cable', 'exam', 'recharge', 'betting', 'internet'];
const RULES = ['data', 'airtime', 'electricity', 'cable', 'exam', 'recharge'];
export const DEFAULT_PRICES = {
  data: { kind: 'fixed', value: 50 }, airtime: { kind: 'percent', value: 0 }, electricity: { kind: 'fixed', value: 100 },
  cable: { kind: 'fixed', value: 100 }, exam: { kind: 'fixed', value: 200 }, recharge: { kind: 'percent', value: 0 },
};
const FACE_VALUE = ['airtime', 'recharge']; // sold at the value on the card / top-up, not at the price paid

/** Agents (and admins) get My Business; when the agent programme is off, everyone does. */
export const canUseBusiness = user => !!user && (user.role === 'admin' || isAgent(user) || !(config.rewards.enabled && config.rewards.agent.enabled));

export function getPrices(user) {
  let saved = {};
  try { saved = JSON.parse(get('SELECT biz_prices FROM users WHERE id = ?', user.id)?.biz_prices || '{}'); } catch { saved = {}; }
  return Object.fromEntries(RULES.map(k => [k, { ...DEFAULT_PRICES[k], ...(saved[k] || {}) }]));
}
export function savePrices(user, body) {
  const out = {};
  for (const k of RULES) {
    const r = body?.[k];
    if (!r) continue;
    const kind = r.kind === 'percent' ? 'percent' : 'fixed', value = Number(r.value);
    if (!(value >= 0) || (kind === 'percent' && value > 100) || (kind === 'fixed' && value > 50_000)) throw new HttpError(400, kind === 'percent' ? 'Enter 0 to 100 (%).' : 'Enter ₦0 to ₦50,000.', { field: k });
    out[k] = { kind, value: Math.round(value * 100) / 100 };
  }
  run('UPDATE users SET biz_prices = ? WHERE id = ?', JSON.stringify({ ...getPrices(user), ...out }), user.id);
  return getPrices(user);
}

const naira = v => Number(String(v || '').replace(/[^\d.]/g, '')) || 0;
const fieldOf = (fields, name) => fields.find(([k]) => k === name)?.[1];

/** What the agent charges their customer for this order (kobo), from their price rules. */
export function sellKobo(t, fields, prices) {
  const rule = prices[t.service];
  if (!rule) return t.total_kobo; // betting: passed on at cost
  if (FACE_VALUE.includes(t.service)) {
    const face = t.service === 'airtime' ? naira(fieldOf(fields, 'Airtime value')) : naira(fieldOf(fields, 'Card value')) * (parseInt(fieldOf(fields, 'Quantity'), 10) || 1);
    const base = face ? Math.round(face * 100) : t.total_kobo;
    return Math.round(base * (1 + (rule.kind === 'percent' ? rule.value / 100 : 0))) + (rule.kind === 'fixed' ? Math.round(rule.value * 100) : 0);
  }
  return rule.kind === 'percent' ? Math.round(t.total_kobo * (1 + rule.value / 100)) : t.total_kobo + Math.round(rule.value * 100);
}

/** The customer this order was for: { key, number, kind } or null. */
export function recipientOf(t, fields) {
  for (const [name, kind] of [['Phone number', 'phone'], ['Meter number', 'meter'], ['Smartcard', 'iuc'], ['Customer ID', 'betting'], ['Account ID', 'internet']]) {
    const v = fieldOf(fields, name);
    if (v) return { key: `${kind}:${v}`, number: String(v), kind };
  }
  return null;
}

const lagosDay = iso => new Date(Date.parse(iso) + 3600_000).toISOString().slice(0, 10); // Nigeria is UTC+1, no DST
const parseFields = t => { try { return JSON.parse(t.fields || '[]'); } catch { return []; } };
const svcList = BIZ_SERVICES.map(s => `'${s}'`).join(',');
const ordersSince = (userId, sinceIso) => all(`SELECT id, ref, service, title, total_kobo, fields, created_at FROM transactions
  WHERE user_id = ? AND direction = 'debit' AND status = 'success' AND service IN (${svcList}) AND created_at >= ? ORDER BY created_at DESC LIMIT 20000`, userId, sinceIso);

/** Rows for the report and CSV: each order with its recipient, price paid and estimated selling price. */
export function businessRows(user, days) {
  const prices = getPrices(user);
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  return ordersSince(user.id, since).map(t => {
    const f = parseFields(t), sell = sellKobo(t, f, prices);
    return { ...t, fieldsArr: f, recipient: recipientOf(t, f), paidKobo: t.total_kobo, sellKobo: sell, profitKobo: sell - t.total_kobo };
  });
}

export function businessReport(user, { days = 30 } = {}) {
  days = [1, 7, 30, 90].includes(Number(days)) ? Number(days) : 30;
  const rows = businessRows(user, days);
  const labels = customerNames(user.id);
  const sum = (list, k) => list.reduce((s, r) => s + r[k], 0);

  // by day (Nigeria time), oldest first, including empty days
  const dayKeys = [];
  for (let i = Math.min(days, 30) - 1; i >= 0; i--) dayKeys.push(lagosDay(new Date(Date.now() - i * 86_400_000).toISOString()));
  const byDay = Object.fromEntries(dayKeys.map(d => [d, { date: d, orders: 0, paid: 0, profit: 0 }]));
  for (const r of rows) { const d = byDay[lagosDay(r.created_at)]; if (d) { d.orders++; d.paid += r.paidKobo; d.profit += r.profitKobo; } }

  const bySvc = {};
  for (const r of rows) { const s = (bySvc[r.service] ||= { service: r.service, orders: 0, paid: 0, profit: 0 }); s.orders++; s.paid += r.paidKobo; s.profit += r.profitKobo; }

  const cust = {};
  for (const r of rows) {
    if (!r.recipient) continue;
    const c = (cust[r.recipient.key] ||= { number: r.recipient.number, kind: r.recipient.kind, label: labels[r.recipient.key] || null, orders: 0, paid: 0, profit: 0, lastAt: r.created_at });
    c.orders++; c.paid += r.paidKobo; c.profit += r.profitKobo;
  }

  // follow-ups: phone numbers bought for 2+ times in the last 90 days, last time 7 to 60 days ago
  const hist = {};
  for (const t of ordersSince(user.id, new Date(Date.now() - 90 * 86_400_000).toISOString())) {
    if (!['data', 'airtime'].includes(t.service)) continue;
    const rc = recipientOf(t, parseFields(t)); if (!rc) continue;
    const h = (hist[rc.key] ||= { number: rc.number, label: labels[rc.key] || null, orders: 0, lastAt: t.created_at, lastTitle: t.title });
    h.orders++;
  }
  const now = Date.now();
  const followUps = Object.values(hist).filter(h => h.orders >= 2 && now - Date.parse(h.lastAt) >= 7 * 86_400_000 && now - Date.parse(h.lastAt) <= 60 * 86_400_000)
    .sort((a, b) => b.orders - a.orders).slice(0, 10)
    .map(h => ({ ...h, daysAgo: Math.floor((now - Date.parse(h.lastAt)) / 86_400_000) }));

  const money = o => ({ ...o, paid: toNaira(o.paid), profit: toNaira(o.profit) });
  return {
    days, prices: getPrices(user), agent: isAgent(user),
    totals: { orders: rows.length, paid: toNaira(sum(rows, 'paidKobo')), sales: toNaira(sum(rows, 'sellKobo')), profit: toNaira(sum(rows, 'profitKobo')), customers: Object.keys(cust).length },
    daily: Object.values(byDay).map(money),
    services: Object.values(bySvc).sort((a, b) => b.paid - a.paid).map(money),
    customers: Object.values(cust).sort((a, b) => b.paid - a.paid).slice(0, 15).map(money),
    followUps,
  };
}

/** Names the agent gave their customers. Automatic labels ("0803•••4567", "IKEDC · 5678") don't count as names. */
const isAutoLabel = l => !l || l.includes('•') || / · \d{4}$/.test(l);
export function customerNames(userId) {
  return Object.fromEntries(all('SELECT kind, number, label FROM beneficiaries WHERE user_id = ?', userId)
    .filter(b => !isAutoLabel(b.label)).map(b => [`${b.kind}:${b.number}`, b.label]));
}
/** Give a customer (phone, meter or smartcard number) a name; saved with the agent's beneficiaries. Empty name clears it. */
export function nameCustomer(user, { kind, number, name }) {
  if (!['phone', 'meter', 'iuc'].includes(kind)) throw new HttpError(400, 'Unknown customer.', { field: 'name' });
  const num = String(number || '').trim();
  if (!/^\d{10,13}$/.test(num)) throw new HttpError(400, 'Unknown customer number.', { field: 'name' });
  const label = String(name || '').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 40);
  if (label && isAutoLabel(label)) throw new HttpError(400, 'Use a name, like “Mama Ngozi”.', { field: 'name' });
  const fallback = kind === 'phone' ? `${num.slice(0, 4)}•••${num.slice(-4)}` : `${kind === 'meter' ? 'Meter' : 'Smartcard'} · ${num.slice(-4)}`;
  const upd = run('UPDATE beneficiaries SET label = ? WHERE user_id = ? AND kind = ? AND number = ?', label || fallback, user.id, kind, num);
  if (!upd.changes && label) {
    run('INSERT OR IGNORE INTO beneficiaries (id, user_id, kind, number, network, provider, extra, label, created_at) VALUES (?,?,?,?,?,?,?,?,?)', newId('b'), user.id, kind, num, null, null, null, label, now());
  }
  return label || null;
}

/** Data plans at the agent's price and their selling price, for the shareable price list. */
export function priceList(user) {
  const prices = getPrices(user), rule = prices.data;
  const plans = all('SELECT * FROM plans WHERE active = 1 ORDER BY network, type, price_kobo').map(p => {
    const pay = agentPrice(user, 'data', p.price_kobo, p.cost_kobo);
    let sell = rule.kind === 'percent' ? pay * (1 + rule.value / 100) : pay + rule.value * 100;
    sell = Math.ceil(sell / 500) * 500; // round up to the nearest ₦5
    return { id: p.id, network: p.network, type: p.type, size: p.size, validity: p.validity, pay: toNaira(pay), sell: toNaira(sell) };
  });
  return { plans, prices };
}
