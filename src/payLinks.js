// Payment links and invoices for agents: an agent makes a link for data or airtime at their own selling price and
// sends it to a customer (WhatsApp, SMS…). The customer opens it, enters their number (or it's already filled in for an
// invoice), and pays by card, transfer or USSD through Paystack, no account needed. Then:
//   1. the payment is credited to the agent's wallet (it's the agent's sale), and
//   2. the order is bought from that wallet at the agent's own price, straight away.
// What's left in the agent's wallet is their profit on the sale. The customer pays the same funding charge as a wallet
// top-up on top (it covers Paystack's fee). If delivery fails, the money stays in the agent's wallet and the agent is
// told, so they can retry or refund their customer. Links can't be made below the agent's own price.
import crypto from 'node:crypto';
import config from './config.js';
import { all, get, run } from './db.js';
import { getUser } from './ledger.js';
import { agentPrice, airtimePayKobo } from './rewards.js';
import { canUseBusiness } from './business.js';
import { NETWORKS } from './catalog.js';
import { inbox } from './inbox.js';
import { paystackEnabled, paystackApi, fundingFeeKobo, setPaidHook } from './paystack.js';
import { HttpError, bad, isPhone, maskPhone, normalizePhone, now, parseAmount, randomDigits, toKobo } from './util.js';
import provider from './providers/index.js';

export const LINKS_MAX = 50; // open links per agent

run(`CREATE TABLE IF NOT EXISTS pay_links (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), service TEXT NOT NULL, plan_id TEXT, amount_kobo INTEGER,
  price_kobo INTEGER NOT NULL, title TEXT NOT NULL, phone TEXT, note TEXT, single INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'open', sales INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL)`);
run('CREATE INDEX IF NOT EXISTS pay_links_user ON pay_links (user_id, created_at)');
run(`CREATE TABLE IF NOT EXISTS pay_orders (
  reference TEXT PRIMARY KEY, link_id TEXT NOT NULL, user_id TEXT NOT NULL, phone TEXT NOT NULL, network TEXT, email TEXT,
  price_kobo INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'awaiting', txn_ref TEXT, error TEXT, created_at TEXT NOT NULL, done_at TEXT)`);
run('CREATE INDEX IF NOT EXISTS pay_orders_link ON pay_orders (link_id, created_at)');

const naira = k => '₦' + (k / 100).toLocaleString('en-NG', { maximumFractionDigits: 2 });
const slug = () => crypto.randomBytes(9).toString('base64url'); // 12 characters
const linkUrl = id => `${config.publicUrl}/#pay/${id}`;
const cleanNote = m => String(m ?? '').replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s{2,}/g, ' ').trim().slice(0, 140);

/** What the agent pays for the item now (kobo), and the item's title. */
function itemCost(user, l) {
  if (l.service === 'data') {
    const p = get('SELECT * FROM plans WHERE id = ? AND active = 1', l.plan_id);
    if (!p) return null;
    return agentPrice(user, 'data', p.price_kobo, p.cost_kobo);
  }
  // The customer picks the network when paying: use the dearest network's price.
  const amount = l.amount_kobo / 100;
  return Math.max(...Object.keys(NETWORKS).map(n => {
    const cb = provider.airtimeCashbackFor?.(n, amount) ?? null;
    return airtimePayKobo(user, l.amount_kobo, cb == null ? null : Math.round(l.amount_kobo * (1 - cb)), provider.airtimeMinMargin?.(amount) || 0);
  }));
}

export function canSell(user) {
  if (!canUseBusiness(user)) throw new HttpError(403, 'Payment links are for agents. Upgrade to an agent account on the Earn page first.', { code: 'AGENTS_ONLY' });
  if (!paystackEnabled()) throw new HttpError(503, 'Card payments are not available yet, so payment links can’t be used.', { code: 'PAYSTACK_OFF' });
}

export function publicLink(l, withStats = false) {
  const out = { id: l.id, url: linkUrl(l.id), service: l.service, title: l.title, price: l.price_kobo / 100, phone: l.phone, note: l.note || '', single: !!l.single, status: l.status, sales: l.sales, createdAt: l.created_at };
  if (withStats) {
    const s = get(`SELECT COUNT(*) AS n, COALESCE(SUM(o.price_kobo), 0) AS paid, COALESCE(SUM(t.total_kobo), 0) AS cost FROM pay_orders o
                   LEFT JOIN transactions t ON t.ref = o.txn_ref AND t.status IN ('success', 'pending') WHERE o.link_id = ? AND o.status IN ('delivered', 'processing')`, l.id);
    out.sold = s.n; out.earned = Math.max(0, s.paid - s.cost) / 100;
  }
  return out;
}
export const myLinks = userId => all('SELECT * FROM pay_links WHERE user_id = ? ORDER BY created_at DESC LIMIT 60', userId).map(l => publicLink(l, true));
export const recentSales = userId => all(`SELECT o.*, l.title FROM pay_orders o JOIN pay_links l ON l.id = o.link_id WHERE o.user_id = ? AND o.status <> 'awaiting' ORDER BY o.created_at DESC LIMIT 20`, userId)
  .map(o => ({ title: o.title, phone: maskPhone(o.phone), price: o.price_kobo / 100, status: o.status, error: o.error || '', at: o.done_at || o.created_at, ref: o.txn_ref }));

/** Makes a link. b: { service, planId | amount, price, phone?, note? } */
export function createLink(user, b) {
  canSell(user);
  const service = b?.service === 'airtime' ? 'airtime' : b?.service === 'data' ? 'data' : null;
  if (!service) throw bad('Choose data or airtime.', 'service');
  const l = { service, plan_id: null, amount_kobo: null };
  let title;
  if (service === 'data') {
    const p = get('SELECT * FROM plans WHERE id = ? AND active = 1', String(b.planId || ''));
    if (!p) throw bad('Choose a data plan.', 'plan');
    l.plan_id = p.id; title = `${p.network} ${p.size} data${p.validity ? ` (${String(p.validity).replace(/^1 days\b/i, '1 day')})` : ''}`;
  } else {
    const a = parseAmount(b.amount), min = Math.max(100, provider.minAirtime || 50);
    if (!(a >= min && a <= 50_000)) throw bad(`Enter an airtime amount from ₦${min} to ₦50,000.`, 'amount');
    l.amount_kobo = toKobo(a); title = `₦${a.toLocaleString()} airtime`;
  }
  const cost = itemCost(user, l);
  const price = parseAmount(b.price);
  if (!(price > 0)) throw bad('Enter your selling price.', 'price');
  if (toKobo(price) < cost) throw bad(`Your price can’t be below what it costs you (${naira(cost)}).`, 'price');
  if (toKobo(price) > cost * 3 + 100_000) throw bad('That price is too high for this item.', 'price');
  let phone = null;
  if (String(b.phone || '').trim()) { phone = normalizePhone(b.phone); if (!isPhone(phone)) throw bad('Enter a valid 11-digit number, or leave it empty so the customer types theirs.', 'phone'); }
  if (get(`SELECT COUNT(*) AS n FROM pay_links WHERE user_id = ? AND status = 'open'`, user.id).n >= LINKS_MAX) throw bad(`You can have up to ${LINKS_MAX} open links. Close some old ones first.`, 'price');
  let id = slug(); while (get('SELECT 1 FROM pay_links WHERE id = ?', id)) id = slug();
  run(`INSERT INTO pay_links (id, user_id, service, plan_id, amount_kobo, price_kobo, title, phone, note, single, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    id, user.id, service, l.plan_id, l.amount_kobo, toKobo(price), title, phone, cleanNote(b.note) || null, phone || b.single ? 1 : 0, now());
  return publicLink(get('SELECT * FROM pay_links WHERE id = ?', id), true);
}
export function closeLink(user, id) {
  if (!run(`UPDATE pay_links SET status = 'closed' WHERE id = ? AND user_id = ? AND status = 'open'`, String(id), user.id).changes) throw new HttpError(404, 'Link not found or already closed.');
}

function shopName(userId) {
  const u = getUser(userId);
  return String(u?.biz_name || '').trim() || String(u?.name || '').trim().split(/\s+/)[0] || 'Seller';
}
function linkOf(id) {
  const l = get('SELECT * FROM pay_links WHERE id = ?', String(id || ''));
  if (!l) throw new HttpError(404, 'This payment link is not valid. Ask the seller for a new one.', { code: 'LINK_NOT_FOUND' });
  return l;
}
/** What the customer sees. */
export function linkInfo(id) {
  const l = linkOf(id);
  const fee = fundingFeeKobo(l.price_kobo);
  const p = l.plan_id ? get('SELECT network FROM plans WHERE id = ?', l.plan_id) : null;
  const owner = getUser(l.user_id);
  const usable = l.status === 'open' && owner?.status === 'active' && paystackEnabled() && itemCost(owner, l) != null && itemCost(owner, l) <= l.price_kobo;
  return {
    seller: shopName(l.user_id), title: l.title, service: l.service, network: p?.network || null, note: l.note || '',
    price: l.price_kobo / 100, fee: fee / 100, total: (l.price_kobo + fee) / 100,
    phone: l.phone ? maskPhone(l.phone) : null, fixedPhone: !!l.phone, status: usable ? 'open' : l.status === 'paid' ? 'paid' : 'closed',
  };
}

/** The customer pays: returns Paystack's checkout URL. b: { phone, network, email } */
export async function startPay(id, b) {
  const l = linkOf(id);
  const owner = getUser(l.user_id);
  if (l.status !== 'open' || owner?.status !== 'active') throw new HttpError(410, l.status === 'paid' ? 'This invoice has already been paid.' : 'This payment link is closed. Ask the seller for a new one.', { code: 'LINK_CLOSED' });
  const cost = itemCost(owner, l);
  if (cost == null || cost > l.price_kobo) throw new HttpError(410, 'This price is out of date. Ask the seller for a new link.', { code: 'LINK_CLOSED' });
  const phone = l.phone || normalizePhone(b?.phone);
  if (!isPhone(phone)) throw bad('Enter the phone number to top up.', 'phone');
  let network = null;
  if (l.service === 'airtime') { network = String(b?.network || ''); if (!NETWORKS[network]) throw bad('Choose the network.', 'network'); }
  const email = String(b?.email || '').trim().toLowerCase();
  if (!/^[^\s@]{1,64}@[^\s@]{1,190}\.[a-z]{2,24}$/i.test(email)) throw bad('Enter your email address for the payment receipt.', 'email');
  const fee = fundingFeeKobo(l.price_kobo), total = l.price_kobo + fee;
  const reference = `MTP${Date.now()}${randomDigits(4)}`;
  run('INSERT INTO payments (reference, user_id, amount_kobo, fee_kobo, total_kobo, status, created_at) VALUES (?,?,?,?,?,?,?)', reference, l.user_id, l.price_kobo, fee, total, 'initialized', now());
  run('INSERT INTO pay_orders (reference, link_id, user_id, phone, network, email, price_kobo, created_at) VALUES (?,?,?,?,?,?,?,?)', reference, l.id, l.user_id, phone, network, email, l.price_kobo, now());
  const d = await paystackApi('/transaction/initialize', {
    method: 'POST',
    body: {
      email, amount: total, currency: 'NGN', reference, callback_url: `${config.publicUrl}/?paylink=${encodeURIComponent(l.id)}`,
      metadata: { user_id: l.user_id, purpose: 'pay_link', link_id: l.id, custom_fields: [{ display_name: 'For', variable_name: 'item', value: `${l.title} to ${maskPhone(phone)}` }] },
    },
  });
  return { reference, authorizationUrl: d.authorization_url, total: total / 100 };
}

/** Status of a payment for the customer's page (after coming back from Paystack). */
export function payStatus(id, reference) {
  const o = get('SELECT * FROM pay_orders WHERE reference = ? AND link_id = ?', String(reference || ''), String(id || ''));
  if (!o) throw new HttpError(404, 'Payment not found.');
  return { status: o.status, phone: maskPhone(o.phone), error: o.status === 'failed' ? 'We couldn’t deliver it. The seller has been told and will sort it out with you.' : '' };
}

/** Called once a pay-link payment is credited to the agent's wallet: buys the order from it. */
export async function fulfilPayOrder(reference, creditTxnId) {
  const o = get('SELECT * FROM pay_orders WHERE reference = ?', reference);
  if (!o) return; // a normal wallet top-up
  const l = get('SELECT * FROM pay_links WHERE id = ?', o.link_id);
  if (creditTxnId) {
    run(`UPDATE transactions SET title = ?, fields = ? WHERE id = ?`, `Customer payment: ${l.title}`,
      JSON.stringify([['From', `${o.email} · for ${maskPhone(o.phone)}`], ['Paid', naira(o.price_kobo)], ['Paystack ref', reference], ['Note', 'Paid through your payment link. The order is bought from your wallet at your price.']]), creditTxnId);
  }
  if (!run(`UPDATE pay_orders SET status = 'processing' WHERE reference = ? AND status = 'awaiting'`, reference).changes) return;
  if (l.single && l.status === 'paid') {
    run(`UPDATE pay_orders SET status = 'failed', error = ?, done_at = ? WHERE reference = ?`, 'This invoice was already paid once.', now(), reference);
    inbox(o.user_id, { title: '💳 Invoice paid twice', body: `${l.title} for ${maskPhone(o.phone)} was paid again (${naira(o.price_kobo)}). The money is in your wallet: refund your customer or deliver it by hand.`, link: 'app/paylinks', kind: 'alert' });
    return;
  }
  if (l.single) run(`UPDATE pay_links SET status = 'paid' WHERE id = ?`, l.id);
  const user = getUser(o.user_id);
  const { performPurchase } = await import('./routes/services.js');
  const body = l.service === 'data' ? { service: 'data', planId: l.plan_id, phone: o.phone } : { service: 'airtime', network: o.network, phone: o.phone, amount: String(l.amount_kobo / 100) };
  let r, error = null;
  try { r = await performPurchase(user, body, { pinChecked: true }); } catch (err) { error = err.message; }
  const ok = r && (r.status === 200 || r.status === 202);
  run(`UPDATE pay_orders SET status = ?, txn_ref = ?, error = ?, done_at = ? WHERE reference = ?`,
    ok ? (r.status === 200 ? 'delivered' : 'processing') : 'failed', r?.body?.transaction?.ref || null, ok ? null : String(error || r?.body?.error || 'Delivery failed').slice(0, 300), now(), reference);
  if (ok) {
    run('UPDATE pay_links SET sales = sales + 1 WHERE id = ?', l.id);
    const profit = o.price_kobo - (r.body.transaction.total * 100);
    inbox(o.user_id, { title: `💰 Sold ${l.title}`, body: `Your customer paid ${naira(o.price_kobo)} and ${maskPhone(o.phone)} ${r.status === 200 ? 'got it' : 'is getting it now'}. You earned ${naira(Math.max(0, profit))}.`, link: 'app/paylinks' });
  } else {
    if (l.single) run(`UPDATE pay_links SET status = 'open' WHERE id = ? AND status = 'paid'`, l.id);
    inbox(o.user_id, { title: '⚠️ Paid but not delivered', body: `Your customer paid ${naira(o.price_kobo)} for ${l.title} to ${maskPhone(o.phone)}, but delivery failed (${String(error || r?.body?.error || '').slice(0, 120)}). The money is in your wallet: buy it for them again or refund them.`, link: 'app/paylinks', kind: 'alert' });
  }
}
/** Payments credited but never delivered (e.g. the server restarted in between): deliver them now. */
export async function recoverPayOrders() {
  const rows = all(`SELECT o.reference, p.txn_id FROM pay_orders o JOIN payments p ON p.reference = o.reference
                    WHERE o.status = 'awaiting' AND p.status = 'success' AND COALESCE(p.paid_at, p.created_at) < ? LIMIT 20`, new Date(Date.now() - 3 * 60_000).toISOString());
  for (const r of rows) await fulfilPayOrder(r.reference, r.txn_id).catch(err => console.error('[pay-link]', err.message));
  return rows.length;
}
setPaidHook((reference, txnId) => fulfilPayOrder(reference, txnId).catch(err => console.error('[pay-link]', err.message)));
