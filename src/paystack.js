// Wallet funding with Paystack (card, bank transfer, USSD… on Paystack's own secure page).
//   1. POST /wallet/paystack/init  → we create a payment row and ask Paystack for a checkout link (secret key).
//   2. The customer pays on Paystack and is sent back to the site with ?reference=…
//   3. We ask Paystack directly whether that reference was paid (GET /transaction/verify). Only a "success" for the
//      right amount in NGN credits the wallet, and only once (conditional update inside a transaction).
// The same check runs when Paystack's webhook arrives and every few minutes in the background, so a payment is
// never lost if the customer closes the page. Webhook signatures are checked too, but money only moves after the
// direct check with Paystack, so a forged notification can never credit a wallet.
import crypto from 'node:crypto';
import config from './config.js';
import { all, get, run, tx } from './db.js';
import { creditWallet } from './ledger.js';
import { HttpError, now, randomDigits, toNaira } from './util.js';
import { sendReceipt } from './alerts.js';
import { checkStoreFunding, urlForUser } from './sites.js';
import { tgAlert, telegramSettings } from './telegram.js';

const API = 'https://api.paystack.co';
export const paystackEnabled = () => !!config.paystack.secretKey;
// Called after a payment is credited (used by payment links, src/payLinks.js, to buy the customer's order).
let paidHook = null;
export const setPaidHook = fn => { paidHook = fn; };

/** Funding charge in kobo for crediting `amountKobo` (covers the gateway fee). */
export function fundingFeeKobo(amountKobo) {
  const f = config.fees;
  const naira = amountKobo / 100;
  let fee = naira * (f.fundingFeePercent / 100) + (naira >= f.fundingFeeWaiveBelow ? f.fundingFeeFlat : 0);
  if (f.fundingFeeCap > 0) fee = Math.min(fee, f.fundingFeeCap);
  return Math.ceil(fee) * 100; // whole naira, rounded up
}

export async function paystackApi(path, { method = 'GET', body } = {}) {
  if (!paystackEnabled()) throw new HttpError(503, 'Card and bank funding is not available yet.', { code: 'PAYSTACK_OFF' });
  if (process.env.NODE_TEST_CONTEXT && !config.paystack.secretKey.startsWith('sk_test_')) throw new HttpError(503, 'Blocked: tests must never use a live Paystack key.');
  let res, data;
  try {
    res = await fetch(API + path, {
      method, signal: AbortSignal.timeout(20_000),
      headers: { Authorization: `Bearer ${config.paystack.secretKey}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    data = await res.json();
  } catch (err) {
    throw new HttpError(502, 'Couldn’t reach Paystack. Please try again.', { extra: { reason: err.message } });
  }
  if (!res.ok || data?.status !== true) {
    const e = new HttpError(res.status === 401 ? 503 : 502, res.status === 401 ? 'Paystack rejected the secret key. Check PAYSTACK_SECRET_KEY.' : `Paystack: ${data?.message || res.status}`);
    e.paystackStatus = res.status;
    throw e;
  }
  return data.data;
}

/* ---------- Banks (for withdrawals): list and account-name lookup ---------- */
let bankCache = null;
export async function paystackBanks() {
  if (bankCache && bankCache.until > Date.now()) return bankCache.list;
  const list = (await paystackApi('/bank?country=nigeria&perPage=200&currency=NGN')).filter(b => b.active !== false && !b.is_deleted)
    .map(b => ({ name: b.name, code: String(b.code) })).sort((a, b) => a.name.localeCompare(b.name));
  bankCache = { list, until: Date.now() + 24 * 3600_000 };
  return list;
}
/** The account holder's name as the bank has it, or null. */
export async function resolveAccount(accountNumber, bankCode) {
  const d = await paystackApi(`/bank/resolve?account_number=${encodeURIComponent(accountNumber)}&bank_code=${encodeURIComponent(bankCode)}`);
  return d?.account_name || null;
}

/** Starts a payment and returns Paystack's checkout link. */
export async function startFunding(user, amountNaira) {
  const { minFunding, maxFunding } = config.fees;
  if (!(Number.isInteger(amountNaira) && amountNaira >= minFunding && amountNaira <= maxFunding)) {
    throw new HttpError(400, `Enter an amount from ₦${minFunding.toLocaleString()} to ₦${maxFunding.toLocaleString()}.`, { field: 'amount', code: 'VALIDATION' });
  }
  const amountKobo = amountNaira * 100, feeKobo = fundingFeeKobo(amountKobo), totalKobo = amountKobo + feeKobo;
  checkStoreFunding(user, amountKobo); // a store's customer: the store must be open, within the daily limits
  const reference = `MTF${Date.now()}${randomDigits(4)}`;
  run('INSERT INTO payments (reference, user_id, amount_kobo, fee_kobo, total_kobo, status, created_at) VALUES (?,?,?,?,?,?,?)',
    reference, user.id, amountKobo, feeKobo, totalKobo, 'initialized', now());
  const d = await paystackApi('/transaction/initialize', {
    method: 'POST',
    body: {
      email: user.email, amount: totalKobo, currency: 'NGN', reference,
      callback_url: `${urlForUser(user)}/?paystack=return`, // back to the customer's store, or your main site
      metadata: { user_id: user.id, purpose: 'wallet_funding', credit_naira: amountNaira, custom_fields: [{ display_name: 'Customer', variable_name: 'customer', value: user.name }] },
    },
  });
  return { reference, authorizationUrl: d.authorization_url, amount: amountNaira, fee: toNaira(feeKobo), total: toNaira(totalKobo) };
}

/**
 * Asks Paystack about a payment and credits the wallet if it succeeded. Safe to call many times.
 * Returns { status: 'success' | 'pending' | 'failed' | 'abandoned' | 'unknown', credited: boolean, payment }.
 */
export async function confirmPayment(reference) {
  const p = get('SELECT * FROM payments WHERE reference = ?', String(reference || ''));
  if (!p) return { status: 'unknown', credited: false };
  if (p.status === 'success') return { status: 'success', credited: false, payment: p };
  const d = await paystackApi(`/transaction/verify/${encodeURIComponent(p.reference)}`);
  const ok = d.status === 'success' && d.reference === p.reference && String(d.currency || 'NGN').toUpperCase() === 'NGN' && Number(d.amount) >= p.total_kobo;
  if (ok) {
    let creditedTxn = null;
    const credited = tx(() => {
      if (!run(`UPDATE payments SET status = 'success', paid_at = ?, channel = ?, gateway_fee_kobo = ? WHERE reference = ? AND status <> 'success'`,
        d.paid_at || now(), d.channel || null, d.fees ?? null, p.reference).changes) return false; // already credited
      const txnId = creditWallet(p.user_id, p.amount_kobo, {
        service: 'funding', title: 'Wallet top-up',
        fields: [['Method', `Paystack${d.channel ? ' · ' + d.channel.replace(/_/g, ' ') : ''}`], ['Amount paid', `₦${toNaira(p.total_kobo).toLocaleString()}`], ...(p.fee_kobo ? [['Funding charge', `₦${toNaira(p.fee_kobo).toLocaleString()}`]] : []), ['Paystack ref', p.reference]],
        providerRef: p.reference,
      });
      run('UPDATE payments SET txn_id = ? WHERE reference = ?', txnId, p.reference);
      creditedTxn = txnId;
      return true;
    });
    if (creditedTxn && paidHook && p.reference.startsWith('MTP')) paidHook(p.reference, creditedTxn);
    if (creditedTxn) {
      sendReceipt(creditedTxn);
      if (p.amount_kobo >= (telegramSettings().depositMin || 0) * 100) {
        const u = get('SELECT name FROM users WHERE id = ?', p.user_id);
        tgAlert('deposits', `💰 Deposit ₦${toNaira(p.amount_kobo).toLocaleString('en-NG')}`, [`${u?.name || 'Customer'} funded their wallet via Paystack${d.channel ? ' (' + d.channel.replace(/_/g, ' ') + ')' : ''}`], 'admin/transactions');
      }
    }
    return { status: 'success', credited, payment: get('SELECT * FROM payments WHERE reference = ?', p.reference) };
  }
  if (d.status === 'success') {
    // Paid, but not the amount we asked for: never credit automatically; flag it for an admin.
    console.error(`[paystack] ${p.reference}: paid ${d.amount} ${d.currency}, expected ${p.total_kobo} NGN — not credited.`);
    return { status: 'unknown', credited: false, payment: p };
  }
  if (['failed', 'abandoned', 'reversed'].includes(d.status)) {
    const st = d.status === 'abandoned' ? 'abandoned' : 'failed';
    // An abandoned checkout can still be completed later; only close it after a day.
    if (st === 'failed' || Date.now() - Date.parse(p.created_at) > 86_400_000) run(`UPDATE payments SET status = ? WHERE reference = ? AND status = 'initialized'`, st, p.reference);
    return { status: st, credited: false, payment: p };
  }
  return { status: 'pending', credited: false, payment: p };
}

/* ---------------- Webhook signature ---------------- */
/** New format: header "paystack-signature: t=<unix>,v1=<kid>:<hex>", HMAC-SHA512 of "<t>.<raw body>" with the whsec_ secret. */
function validNewSignature(header, raw, secret, toleranceSec = 300) {
  if (!header || !secret) return false;
  const parts = Object.fromEntries(String(header).split(',').map(s => { const i = s.indexOf('='); return [s.slice(0, i).trim(), s.slice(i + 1).trim()]; }));
  const t = Number(parts.t);
  if (!t || Math.abs(Date.now() / 1000 - t) > toleranceSec || !parts.v1) return false;
  const given = parts.v1.includes(':') ? parts.v1.slice(parts.v1.lastIndexOf(':') + 1) : parts.v1;
  const expected = crypto.createHmac('sha512', secret).update(`${parts.t}.`).update(raw).digest('hex');
  const a = Buffer.from(given, 'utf8'), b = Buffer.from(expected, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
/** Classic format: header "x-paystack-signature: <hex>", HMAC-SHA512 of the raw body with the secret key. */
function validLegacySignature(header, raw, secretKey) {
  if (!header || !secretKey) return false;
  const expected = crypto.createHmac('sha512', secretKey).update(raw).digest('hex');
  const a = Buffer.from(String(header), 'utf8'), b = Buffer.from(expected, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
export function validWebhook(req) {
  const raw = req.rawBody || Buffer.alloc(0);
  return validNewSignature(req.get('paystack-signature'), raw, config.paystack.webhookSecret)
    || validLegacySignature(req.get('x-paystack-signature'), raw, config.paystack.secretKey);
}

/** What Paystack holds for the owner (not paid out yet), its recent payouts to the bank, and what came in through Paystack in 7 days. */
export async function paystackPayouts() {
  if (!paystackEnabled()) return { enabled: false };
  const [bal, list, totals] = await Promise.allSettled([paystackApi('/balance'), paystackApi('/settlement?perPage=15'), paystackApi('/transaction/totals')]);
  const n = k => (Number(k) || 0) / 100;
  const ngn = bal.status === 'fulfilled' && Array.isArray(bal.value) ? bal.value.find(b => String(b.currency).toUpperCase() === 'NGN') : null;
  const settlements = list.status === 'fulfilled' && Array.isArray(list.value) ? list.value.map(s => ({
    id: s.id, status: String(s.status || '').toLowerCase(), amount: n(s.effective_amount ?? s.total_amount), gross: n(s.total_amount), fees: n(s.total_fees),
    date: s.settlement_date || s.settled_at || s.createdAt || s.created_at || null,
  })) : [];
  const since = new Date(Date.now() - 7 * 86_400_000).toISOString();
  const paidIn = get(`SELECT COUNT(*) AS n, COALESCE(SUM(total_kobo),0) AS k, COALESCE(SUM(gateway_fee_kobo),0) AS fee, MAX(paid_at) AS last FROM payments WHERE status = 'success' AND COALESCE(paid_at, created_at) >= ?`, since);
  // Bank transfers to customers' own account numbers also go through Paystack (src/dva.js).
  const tr = get(`SELECT COUNT(*) AS n, COALESCE(SUM(amount_kobo),0) AS k FROM transactions WHERE service = 'funding' AND title = 'Bank transfer' AND status = 'success' AND created_at >= ?`, since);
  const lastOk = settlements.find(s => s.status === 'success');
  // Money still owed to the owner: Paystack's balance (not grouped into a payout yet) PLUS payouts that are
  // pending/processing (already grouped, so they no longer count in the balance).
  const waiting = settlements.filter(s => !['success', 'failed'].includes(s.status));
  const pendingTotal = Math.round(waiting.reduce((t, s) => t + s.amount, 0) * 100) / 100;
  const oldest = waiting.map(s => s.date).filter(Boolean).sort()[0] || null;
  // With automatic payouts to the bank, Paystack's balance stays ₦0: money from customers' payments that isn't paid out
  // yet shows only in its transaction totals ("pending transfers", what the dashboard calls the next payout).
  const t = totals.status === 'fulfilled' ? totals.value : null;
  const pt = (t?.pending_transfers_by_currency || []).find(x => String(x.currency).toUpperCase() === 'NGN');
  const unsettled = pt ? n(pt.amount) : t && Number.isFinite(Number(t.pending_transfers)) ? n(t.pending_transfers) : null;
  const scheduled = unsettled != null ? Math.max(unsettled, pendingTotal) : pendingTotal;
  return {
    enabled: true, balance: ngn ? n(ngn.balance) : null, settlements, unsettled,
    pendingTotal: scheduled, owed: Math.round(((ngn ? n(ngn.balance) : 0) + scheduled) * 100) / 100, oldestPending: oldest, lastPaid: lastOk ? lastOk.amount : null,
    paidIn7d: { count: paidIn.n + tr.n, total: n(paidIn.k + tr.k), card: n(paidIn.k), transfers: n(tr.k), fees: n(paidIn.fee), last: paidIn.last },
    lastSettled: lastOk ? lastOk.date : null,
    error: [bal, list, totals].find(x => x.status === 'rejected')?.reason?.message || null,
  };
}

/* ---------------- Background check ---------------- */
/** Confirms payments that were started but not yet confirmed (customer closed the page, webhook missed…). */
export async function reconcilePayments({ minAgeMs = 60_000 } = {}) {
  if (!paystackEnabled()) return { checked: 0, credited: 0 };
  const rows = all(`SELECT reference FROM payments WHERE status = 'initialized' AND created_at <= ? AND created_at >= ? ORDER BY created_at LIMIT 40`,
    new Date(Date.now() - minAgeMs).toISOString(), new Date(Date.now() - 3 * 86_400_000).toISOString());
  let credited = 0;
  for (const r of rows) {
    try { if ((await confirmPayment(r.reference)).credited) credited++; } catch { /* Paystack unreachable: next time */ }
  }
  return { checked: rows.length, credited };
}
let timer = null;
export function startPaymentReconciler() {
  if (timer) return;
  timer = setInterval(() => {
    reconcilePayments().catch(err => console.error('[paystack]', err.message));
    import('./withdrawPay.js').then(m => m.checkPayouts()).catch(err => console.error('[paystack] payouts', err.message)); // withdrawals sent through Paystack
  }, 5 * 60_000);
  timer.unref();
}
