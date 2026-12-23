// Buy accounts: ready-made social media, email, VPN and gaming accounts from Sizzle Social. The customer pays from
// their wallet (POST /purchase { service: 'accounts' }: PIN, wallet hold, refunds) and chooses the email address the
// login details are sent to (Sizzle emails them, unbranded). Instant listings arrive in minutes; "sourced" ones are
// found by hand and can take longer. A checker follows each order and refunds anything cancelled or not delivered.
import config from './config.js';
import { all, get, run, tx } from './db.js';
import { HttpError, bad, now } from './util.js';
import { creditWallet } from './ledger.js';
import { reverseForTxn } from './rewards.js';
import { notify } from './notify.js';
import { tgAlert } from './telegram.js';
import { sizzleReady, szAccountServices, szBoostStatus } from './providers/sizzle.js';

const isMock = () => !sizzleReady() && config.provider === 'mock';
export const accountsReady = () => sizzleReady() || isMock();

/** Our price for one account that costs Sizzle `costKobo`: + markup, at least + minProfit, rounded up to ₦10. */
export function accountPriceKobo(costKobo) {
  const a = config.accounts;
  const up = Math.max(Math.ceil(costKobo * (1 + Math.max(0, Number(a.markupPercent) || 0) / 100)), costKobo + Math.round(Math.max(0, Number(a.minProfit) || 0) * 100));
  return Math.ceil(up / 1000) * 1000;
}

const DEMO = [
  { id: 'demo1', group: 'Instagram', category: 'Instagram Accounts [Year] [Instant]', name: 'Instagram Account [2024] [Instant]', instant: true, description: 'Login details sent by email.', costKobo: 45000, min: 1, max: 50 },
  { id: 'demo2', group: 'Outlook', category: 'Outlook Accounts [Year] [Instant]', name: 'Outlook Account [2023] [Instant]', instant: true, description: '', costKobo: 40000, min: 1, max: 100 },
];
let cache = { at: 0, list: [] }, loading = null;
export async function accountCatalog({ force = false } = {}) {
  if (!force && cache.list.length && Date.now() - cache.at < 3600_000) return cache.list;
  if (isMock()) { cache = { at: Date.now(), list: DEMO }; return DEMO; }
  if (!sizzleReady()) return [];
  loading ||= (async () => {
    try { const list = await szAccountServices(); if (list.length) cache = { at: Date.now(), list }; }
    catch (err) {
      console.error('[accounts] catalogue:', err.message);
      if (!cache.list.length) throw new HttpError(503, 'Buy accounts is not available right now. Please try again shortly.', { code: 'SERVICE_OFF' });
    } finally { loading = null; }
    return cache.list;
  })();
  return loading;
}
export const _setAccountCache = list => { cache = { at: list ? Date.now() : 0, list: list || [] }; }; // tests

/** Groups (Instagram, Facebook, Outlook…) with their listings and our price per account. Popular ones first. */
const ORDER = ['Instagram', 'Facebook', 'Tiktok', 'Twitter', 'Snapchat', 'Linkedin', 'Discord', 'Outlook', 'Hotmail'];
export async function publicAccounts() {
  const by = new Map();
  for (const s of await accountCatalog()) { if (!by.has(s.group)) by.set(s.group, []); by.get(s.group).push(s); }
  const rank = g => { const i = ORDER.indexOf(g); return i < 0 ? 99 : i; };
  return [...by.entries()].sort((a, b) => rank(a[0]) - rank(b[0]) || b[1].length - a[1].length).map(([group, items]) => ({
    id: group, label: group.replace(/^Tiktok$/, 'TikTok').replace(/^Linkedin$/, 'LinkedIn').replace(/^Twitter$/, 'X (Twitter)'),
    items: items.map(s => ({ id: s.id, name: s.name, category: s.category, instant: s.instant, description: s.description, price: accountPriceKobo(s.costKobo) / 100, min: s.min, max: s.max }))
      .sort((a, b) => a.price - b.price),
  }));
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i;
/** Checks an order and works out the price (from the live list, so a price rise can't lose money). */
export async function planAccount(b, user) {
  if (!accountsReady()) throw new HttpError(503, 'Buy accounts is not available right now.', { code: 'SERVICE_OFF' });
  const svc = (await accountCatalog()).find(s => s.id === String(b.serviceId ?? ''));
  if (!svc) throw bad('That account is no longer available. Please pick another.', 'service');
  const quantity = parseInt(b.quantity, 10);
  if (!(quantity >= svc.min && quantity <= svc.max)) throw bad(svc.min === svc.max ? `This listing is sold ${svc.min} at a time.` : `Enter how many, from ${svc.min} to ${svc.max}.`, 'quantity');
  const email = String(b.email ?? user?.email ?? '').trim().toLowerCase();
  if (!EMAIL.test(email) || email.length > 120) throw bad('Enter the email address the account details should be sent to.', 'email');
  const each = accountPriceKobo(svc.costKobo);
  if (b.price != null && Math.round(Number(b.price) * 100) < each * quantity) throw new HttpError(409, `The price just changed to ₦${(each / 100).toLocaleString()} each. Please check and try again.`, { code: 'PRICE_CHANGED' });
  return { svc, quantity, email, priceKobo: each * quantity, costKobo: svc.costKobo * quantity };
}

/* ---------------- Following orders: refunds ---------------- */
const FINAL = ['completed', 'canceled', 'cancelled', 'refunded', 'partial', 'failed'];
export const publicAccountOrder = r => r && ({ ref: r.ref, name: r.service_name, group: r.grp, quantity: r.quantity, email: r.email, instant: !!r.instant, status: r.status, refunded: (r.refunded_kobo || 0) / 100, total: (r.total_kobo || 0) / 100, createdAt: r.created_at });

function refundAccount(row, share, why) {
  let amt = 0;
  tx(() => {
    const r = get('SELECT a.*, t.id AS txn_id, t.status AS txn_status, t.total_kobo FROM account_orders a JOIN transactions t ON t.ref = a.ref WHERE a.ref = ?', row.ref);
    if (!r || r.refunded_kobo > 0 || r.txn_status !== 'success') return;
    amt = Math.min(r.total_kobo, Math.max(0, Math.round(r.total_kobo * share)));
    if (amt <= 0) return;
    creditWallet(r.user_id, amt, { service: 'refund', title: `Refund: ${r.service_name.slice(0, 60)}`, fields: [['Order', r.ref], ['Reason', why]] });
    run('UPDATE account_orders SET refunded_kobo = ? WHERE ref = ?', amt, r.ref);
    if (amt === r.total_kobo) { run(`UPDATE transactions SET status = 'refunded' WHERE id = ?`, r.txn_id); reverseForTxn(r.txn_id); }
  });
  if (amt > 0) notify(row.user_id, 'orderRefunded', { title: row.service_name, amount: amt / 100, ref: row.ref, balance: get('SELECT wallet_kobo FROM users WHERE id = ?', row.user_id).wallet_kobo / 100 });
  return amt;
}

/** Checks orders not yet finished (each at most every 10 minutes, for up to 30 days). */
export async function checkAccountOrders({ limit = 40, force = false } = {}) {
  if (!sizzleReady()) return 0;
  const since = new Date(Date.now() - 30 * 86_400_000).toISOString(), stale = new Date(Date.now() - (force ? 0 : 10 * 60_000)).toISOString();
  const rows = all(`SELECT * FROM account_orders WHERE order_id IS NOT NULL AND status NOT IN (${FINAL.map(() => '?').join(',')}) AND created_at >= ? AND COALESCE(checked_at, '') <= ? ORDER BY checked_at LIMIT ?`, ...FINAL, since, stale, limit);
  let n = 0;
  for (const row of rows) {
    let s;
    try { s = await szBoostStatus(row.order_id); } catch (err) { console.error('[accounts] status', row.ref, err.message); run('UPDATE account_orders SET checked_at = ? WHERE ref = ?', now(), row.ref); continue; }
    const status = s.status === 'cancelled' ? 'canceled' : (s.status || row.status);
    run('UPDATE account_orders SET status = ?, checked_at = ? WHERE ref = ?', status, now(), row.ref);
    n++;
    if (['canceled', 'failed', 'refunded'].includes(status)) refundAccount(row, 1, `Order ${status === 'canceled' ? 'cancelled' : status}`);
    else if (status === 'partial') {
      if (s.remains != null && s.remains > 0) refundAccount(row, Math.min(1, s.remains / row.quantity), `Only ${row.quantity - s.remains} of ${row.quantity} delivered`);
      else tgAlert('failedOrders', `⚠️ Accounts partly delivered: ${row.service_name.slice(0, 60)}`, [`Ref ${row.ref} · Sizzle order ${row.order_id}`, 'Sizzle didn’t say how many were delivered. Check it and refund the customer the rest.'], 'admin/transactions');
    }
  }
  return n;
}
