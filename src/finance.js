// Money summary for the admin panel: where the real money came from, where it went, and what you made.
//   Money in   = what customers paid through Paystack (minus Paystack's fee).
//   Sales      = what customers bought from their wallets; Cost = what the VTU provider charged you for it.
//   Profit     = (sales − cost) + (funding charges − Paystack fees) + agent fees − rewards − bonuses.
// Wallet balances are NOT profit: that money still belongs to customers until they spend it.
import config from './config.js';
import { all, get } from './db.js';
import { SERVICES } from './catalog.js';
import provider from './providers/index.js';
import pairgate, { pairgateReady } from './providers/pairgate.js';
import { toNaira } from './util.js';
import { bigisubReady, bigisubBalance } from './providers/bigisub.js';
import { peyflexReady, peyflexBalance } from './providers/peyflex.js';
import { fiveSimReady, fiveSimBalance } from './providers/fivesim.js';
import { sizzleReady, sizzleBalance } from './providers/sizzle.js';
import { husmodataReady, husmodataOn, husmodataBalance } from './providers/husmodata.js';
import { anReady, anOn, anBalance } from './providers/airtimenigeria.js';
import { gsubzReady, gsubzOn, gsubzBalance } from './providers/gsubz.js';
import { gsubzNumbersOn } from './providers/gsubzNumbers.js';
import { datagiftReady, datagiftOn, datagiftBalanceInfo } from './providers/datagift.js';
import { vtuagentReady, vtuagentOn, vtuagentBalance } from './providers/vtuagent.js';
import { smsVia, smsBalance } from './sms.js';
import { termiiReady, termiiBalance, termiiSenderCount } from './providers/termii.js';

/** Every other supplier with a key on the server: name, what it's used for, and its live balance (₦). */
async function otherSuppliers() {
  const list = [
    bigisubReady() && ['Bigisub', 'Social Boost' + (smsVia() === 'bigisub' ? ' · Bulk SMS' : ''), bigisubBalance],
    sizzleReady() && ['Sizzle Social', 'Social Boost', sizzleBalance],
    fiveSimReady() && ['5SIM', gsubzNumbersOn() ? 'Virtual numbers (backup; Gsubz sells them now)' : 'Virtual numbers (₦ at your FIVESIM_NGN_RATE)', fiveSimBalance],
    peyflexReady() && ['Peyflex', fiveSimReady() || gsubzNumbersOn() ? 'Virtual numbers (backup)' : 'Virtual numbers', peyflexBalance],
    smsVia() === 'bulksmsnigeria' && ['BulkSMSNigeria', 'Bulk SMS', smsBalance],
    termiiReady() && ['Termii', termiiSenderCount() ? 'Bulk SMS (approved sender names)' : 'Bulk SMS — waiting for a sender name to be approved on Termii', termiiBalance],
    anReady() && ['AirtimeNigeria', anOn() ? 'Data (where it is the cheapest, and as a backup)' : 'Data — switched off (AIRTIMENIGERIA_ENABLED)', anBalance],
    husmodataReady() && ['Husmodata', husmodataOn() ? 'Data (cheapest supplier first)' : 'Data — switched off (HUSMODATA_ENABLED)', husmodataBalance],
    gsubzReady() && ['Gsubz', [gsubzNumbersOn() && 'Virtual numbers', config.gsubz.shop !== false && 'Game top-up · Gift cards', gsubzOn() ? 'Data (cheapest supplier first)' : 'Data: off (GSUBZ_ENABLED)'].filter(Boolean).join(' · '), gsubzBalance],
    datagiftReady() && ['Datagift', datagiftOn() ? 'Data (cheapest supplier first)' : 'Data — switched off (DATAGIFT_ENABLED)', datagiftBalanceInfo],
    vtuagentReady() && ['VTUAgent', vtuagentOn() ? 'Data (cheapest supplier first)' : 'Data — switched off (VTUAGENT_ENABLED)', vtuagentBalance],
  ].filter(Boolean);
  return Promise.all(list.map(async ([name, use, fn]) => {
    try { const v = await fn(); return v && typeof v === 'object' ? { name, use, balance: v.balance ?? null, note: v.note || null, error: null } : { name, use, balance: v, error: null }; } catch (err) { return { name, use, balance: null, error: String(err.message || err).slice(0, 160) }; }
  }));
}

const svcList = SERVICES.map(s => `'${s}'`).join(',');
const DAY = 86_400_000;

/** Start (inclusive) and end (exclusive) of a period, in Nigerian time. */
export function periodRange(period = 'month', from = null, to = null) {
  const startOfDay = d => { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; };
  const today = startOfDay(new Date()), tomorrow = new Date(today.getTime() + DAY);
  switch (period) {
    case 'today': return { from: today, to: tomorrow, label: 'Today' };
    case 'yesterday': return { from: new Date(today.getTime() - DAY), to: today, label: 'Yesterday' };
    case '7d': return { from: new Date(today.getTime() - 6 * DAY), to: tomorrow, label: 'Last 7 days' };
    case '30d': return { from: new Date(today.getTime() - 29 * DAY), to: tomorrow, label: 'Last 30 days' };
    case 'lastmonth': { const f = new Date(today); f.setDate(1); f.setMonth(f.getMonth() - 1); const t = new Date(today); t.setDate(1); return { from: f, to: t, label: f.toLocaleDateString('en-NG', { month: 'long', year: 'numeric' }) }; }
    case 'all': { const first = get('SELECT MIN(created_at) AS m FROM transactions').m; return { from: first ? startOfDay(first) : today, to: tomorrow, label: 'All time' }; }
    case 'custom': {
      const f = /^\d{4}-\d{2}-\d{2}$/.test(from || '') ? startOfDay(`${from}T00:00:00`) : today;
      const t0 = /^\d{4}-\d{2}-\d{2}$/.test(to || '') ? startOfDay(`${to}T00:00:00`) : today;
      const t = new Date(Math.max(t0.getTime(), f.getTime()) + DAY);
      return { from: f, to: t, label: `${f.toLocaleDateString('en-NG')} – ${new Date(t.getTime() - DAY).toLocaleDateString('en-NG')}` };
    }
    default: { const f = new Date(today); f.setDate(1); return { from: f, to: tomorrow, label: f.toLocaleDateString('en-NG', { month: 'long', year: 'numeric' }) }; }
  }
}

function figures(fromISO, toISO) {
  const pay = get(`SELECT COUNT(*) AS n, COALESCE(SUM(total_kobo),0) AS paid, COALESCE(SUM(amount_kobo),0) AS credited, COALESCE(SUM(fee_kobo),0) AS charges,
                          COALESCE(SUM(gateway_fee_kobo),0) AS gw FROM payments WHERE status = 'success' AND COALESCE(paid_at, created_at) >= ? AND COALESCE(paid_at, created_at) < ?`, fromISO, toISO);
  const sales = get(`SELECT COUNT(*) AS n, COALESCE(SUM(total_kobo),0) AS revenue,
                            COALESCE(SUM(CASE WHEN cost_kobo IS NOT NULL THEN total_kobo END),0) AS revenueKnown,
                            COALESCE(SUM(cost_kobo),0) AS cost, COALESCE(SUM(CASE WHEN cost_kobo IS NULL THEN 1 ELSE 0 END),0) AS unknown
                     FROM transactions WHERE direction = 'debit' AND status = 'success' AND service IN (${svcList}) AND created_at >= ? AND created_at < ?`, fromISO, toISO);
  const sum = (where, ...p) => get(`SELECT COALESCE(SUM(total_kobo),0) AS s FROM transactions WHERE status = 'success' AND created_at >= ? AND created_at < ? AND ${where}`, fromISO, toISO, ...p).s;
  const rewards = get(`SELECT COALESCE(SUM(CASE WHEN kind IN ('cashback','commission','reversal') THEN amount_kobo END),0) AS net
                       FROM rewards_ledger WHERE created_at >= ? AND created_at < ?`, fromISO, toISO).net;
  return {
    pay, sales, rewards,
    bonuses: sum(`direction = 'credit' AND service IN ('bonus','referral')`),
    agentFees: sum(`direction = 'debit' AND service = 'agent'`),
    storeFees: sum(`direction = 'debit' AND service = 'storefee'`), // agents' store setup and monthly fees
    storeEarnings: sum(`direction = 'credit' AND service = 'siteprofit'`) - sum(`direction = 'debit' AND service = 'siteprofit'`), // paid to store owners (less refunds taken back)
    withdrawalFees: get(`SELECT COALESCE(SUM(fee_kobo),0) AS s FROM withdrawals WHERE status = 'paid' AND reviewed_at >= ? AND reviewed_at < ?`, fromISO, toISO).s,
    adminCredits: sum(`direction = 'credit' AND service = 'admin'`),
    adminDebits: sum(`direction = 'debit' AND service = 'admin'`),
    savingsInterest: get(`SELECT COALESCE(SUM(interest_kobo),0) AS s FROM savings WHERE status = 'paid' AND closed_at >= ? AND closed_at < ?`, fromISO, toISO).s,
  };
}
const profitOf = f => (f.sales.revenueKnown - f.sales.cost) + (f.pay.charges - f.pay.gw) + f.agentFees + f.storeFees + f.withdrawalFees - f.storeEarnings - f.rewards - f.bonuses - f.savingsInterest;

/** The full report for a period. */
export function moneyReport({ period, from, to } = {}) {
  const r = periodRange(period, from, to);
  const fromISO = r.from.toISOString(), toISO = r.to.toISOString();
  const f = figures(fromISO, toISO);
  const bySvc = Object.fromEntries(SERVICES.map(s => [s, { orders: 0, revenue: 0, cost: 0, profit: 0, unknown: 0 }]));
  for (const row of all(`SELECT service, COUNT(*) AS n, SUM(total_kobo) AS revenue, SUM(cost_kobo) AS cost, SUM(CASE WHEN cost_kobo IS NOT NULL THEN total_kobo END) AS revenueKnown,
                                SUM(CASE WHEN cost_kobo IS NULL THEN 1 ELSE 0 END) AS unknown
                         FROM transactions WHERE direction = 'debit' AND status = 'success' AND service IN (${svcList}) AND created_at >= ? AND created_at < ? GROUP BY service`, fromISO, toISO)) {
    bySvc[row.service] = { orders: row.n, revenue: toNaira(row.revenue || 0), cost: toNaira(row.cost || 0), profit: toNaira((row.revenueKnown || 0) - (row.cost || 0)), unknown: row.unknown };
  }
  const sales = all(`SELECT COALESCE(SUM(COALESCE(received_kobo, amount_kobo)),0) AS airtime, COALESCE(SUM(payout_kobo),0) AS paid, COUNT(*) AS n
                     FROM airtime_sales WHERE status = 'paid' AND paid_at >= ? AND paid_at < ?`, fromISO, toISO)[0];

  // Day by day (up to 92 days, newest first)
  const days = [];
  for (let d = new Date(Math.max(r.from.getTime(), r.to.getTime() - 92 * DAY)); d < r.to; d = new Date(d.getTime() + DAY)) {
    const e = new Date(d.getTime() + DAY), x = figures(d.toISOString(), e.toISOString());
    if (!x.pay.n && !x.sales.n && !x.bonuses && !x.rewards && !x.agentFees) continue;
    days.push({
      date: d.toISOString(), moneyIn: toNaira(x.pay.paid - x.pay.gw), orders: x.sales.n, sales: toNaira(x.sales.revenue),
      cost: toNaira(x.sales.cost), profit: toNaira(profitOf(x)),
    });
  }
  days.reverse();

  return {
    period: { key: period || 'month', label: r.label, from: fromISO, to: toISO },
    moneyIn: {
      payments: f.pay.n, customersPaid: toNaira(f.pay.paid), paystackFees: toNaira(f.pay.gw), received: toNaira(f.pay.paid - f.pay.gw),
      creditedToWallets: toNaira(f.pay.credited), fundingCharges: toNaira(f.pay.charges),
    },
    sales: {
      orders: f.sales.n, revenue: toNaira(f.sales.revenue), cost: toNaira(f.sales.cost), grossProfit: toNaira(f.sales.revenueKnown - f.sales.cost),
      ordersWithoutCost: f.sales.unknown, bySvc,
    },
    givenAway: { rewards: toNaira(f.rewards), bonuses: toNaira(f.bonuses), savingsInterest: toNaira(f.savingsInterest), storeEarnings: toNaira(f.storeEarnings) },
    otherIncome: { agentFees: toNaira(f.agentFees), storeFees: toNaira(f.storeFees), fundingMargin: toNaira(f.pay.charges - f.pay.gw), withdrawalFees: toNaira(f.withdrawalFees) },
    adjustments: { adminCredits: toNaira(f.adminCredits), adminDebits: toNaira(f.adminDebits) },
    airtimeToCash: { sales: sales.n, airtimeReceived: toNaira(sales.airtime), paidOut: toNaira(sales.paid) },
    profit: toNaira(profitOf(f)),
    days,
  };
}

/** Right now: what customers hold (you owe it as goods) and your live balances at Paystack and the VTU provider. */
export async function moneyNow() {
  const owed = {
    wallets: toNaira(get('SELECT COALESCE(SUM(wallet_kobo),0) AS s FROM users').s),
    rewards: toNaira(get('SELECT COALESCE(SUM(rewards_kobo),0) AS s FROM users').s),
    pendingOrders: toNaira(get(`SELECT COALESCE(SUM(total_kobo),0) AS s FROM transactions WHERE status = 'pending' AND direction = 'debit' AND service <> 'withdrawal'`).s),
    pendingWithdrawals: toNaira(get(`SELECT COALESCE(SUM(amount_kobo),0) AS s FROM withdrawals WHERE status = 'pending'`).s),
    bankPayouts: toNaira(get(`SELECT COALESCE(SUM(payout_kobo),0) AS s FROM airtime_sales WHERE status = 'approved' AND method = 'bank'`).s),
    savings: toNaira(get(`SELECT COALESCE(SUM(amount_kobo + interest_kobo),0) AS s FROM savings WHERE status = 'active'`).s),
    heldLinks: toNaira(get(`SELECT COALESCE(SUM(total_kobo),0) AS s FROM transactions WHERE status = 'held' AND direction = 'debit'`).s), // money links and gifts nobody has claimed yet
    heldLinksCount: get(`SELECT COUNT(*) AS n FROM transactions WHERE status = 'held' AND direction = 'debit'`).n,
  };
  let providerBalance = null, providerError = null;
  if (typeof provider.balance === 'function') { try { providerBalance = await provider.balance(); } catch (err) { providerError = err.message; } }
  // Second supplier (data): shown next to ClubKonnect when its key is set.
  let pairgateBalance = null, pairgateError = null;
  if (pairgateReady()) { try { pairgateBalance = await pairgate.balance(); } catch (err) { pairgateError = err.message; } }
  const othersP = otherSuppliers(); // in parallel with Paystack
  let paystackBalance = null, paystackError = null;
  if (config.paystack.secretKey && !(process.env.NODE_TEST_CONTEXT && !config.paystack.secretKey.startsWith('sk_test_'))) {
    try {
      const res = await fetch('https://api.paystack.co/balance', { headers: { Authorization: `Bearer ${config.paystack.secretKey}` }, signal: AbortSignal.timeout(15_000) });
      const j = await res.json();
      if (j.status) paystackBalance = toNaira((j.data || []).filter(b => b.currency === 'NGN').reduce((s, b) => s + b.balance, 0));
      else paystackError = j.message || `Paystack ${res.status}`;
    } catch (err) { paystackError = err.message; }
  }
  return { owed, provider: provider.name, providerBalance, providerError, pairgate: pairgateReady() ? { balance: pairgateBalance, error: pairgateError, enabled: config.pairgate.enabled } : null, paystackBalance, paystackError, suppliers: await othersP };
}
