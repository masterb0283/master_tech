// Dedicated bank accounts (Paystack Dedicated Virtual Accounts). Every verified customer gets their own account number
// (Wema Bank by default); money transferred to it is added to their wallet automatically.
//   - Accounts are created in the background, a few at a time, for every verified customer (and at once when a
//     customer opens the Wallet page without one).
//   - A transfer is credited only after asking Paystack directly about it (GET /transaction/verify), only once per
//     Paystack reference (dva_payments), and only to the customer that account belongs to. Paystack's webhook
//     triggers it instantly; a background sweep of Paystack's recent transactions catches any missed webhook.
import config from './config.js';
import { all, get, run, tx } from './db.js';
import { creditWallet } from './ledger.js';
import { now, toNaira } from './util.js';
import { paystackApi, paystackEnabled } from './paystack.js';
import { sendReceipt } from './alerts.js';
import { tgAlert, telegramSettings } from './telegram.js';

export const dvaOn = () => !!config.dva.enabled && paystackEnabled();
const alerted = new Set(); // transfers already reported (the sweep sees them again every few minutes)
const alertOnce = (ref, title, lines) => { if (alerted.has(ref)) return; alerted.add(ref); tgAlert('system', title, lines, 'admin/transactions'); };
const RETRY_MS = 6 * 3600_000;

/** The charge taken from a transfer of amountKobo (whole naira, rounded up). */
export function dvaFeeKobo(amountKobo) {
  const { feePercent, feeCap, feeMin } = config.dva;
  let fee = (amountKobo / 100) * (feePercent / 100);
  if (feeCap > 0) fee = Math.min(fee, feeCap);
  fee = Math.max(fee, feeMin || 0);
  return Math.min(Math.ceil(fee) * 100, amountKobo);
}

/** What the customer sees: their account, or why it isn't ready. */
export function publicDva(u) {
  if (!dvaOn() || !u) return null;
  if (u.dva_number) return { status: 'active', bank: u.dva_bank, number: u.dva_number, name: u.dva_name };
  return { status: u.dva_status === 'needs_id' ? 'needs_id' : 'pending' };
}

const intlPhone = p => { const d = String(p || '').replace(/\D/g, ''); return d.startsWith('234') ? '+' + d : d.startsWith('0') ? '+234' + d.slice(1) : d ? '+234' + d : undefined; };
const names = full => {
  const parts = String(full || '').trim().split(/\s+/).filter(Boolean);
  const first = parts[0] || 'Customer';
  return { first_name: first.slice(0, 50), last_name: (parts.length > 1 ? parts.slice(1).join(' ') : first).slice(0, 50) };
};
const save = (id, a) => run(`UPDATE users SET dva_bank = ?, dva_number = ?, dva_name = ?, dva_status = 'active', dva_error = NULL, dva_at = ? WHERE id = ?`,
  a.bank?.name || null, String(a.account_number), a.account_name || null, now(), id);

/** Gives a customer their dedicated account (once). Returns publicDva(). Never throws. */
const inFlight = new Map();
export function ensureDva(userId) {
  if (!inFlight.has(userId)) inFlight.set(userId, createDva(userId).finally(() => inFlight.delete(userId)));
  return inFlight.get(userId);
}
async function createDva(userId) {
  let u = get('SELECT * FROM users WHERE id = ?', userId);
  if (!dvaOn() || !u || u.dva_number) return publicDva(u);
  let customer = null;
  try {
    const c = await paystackApi('/customer', { method: 'POST', body: { email: u.email, ...names(u.name), phone: intlPhone(u.phone) } });
    customer = c;
    run('UPDATE users SET dva_customer = ? WHERE id = ?', c.customer_code, u.id);
    // An existing Paystack customer (e.g. from a card payment) may lack the name or phone a bank account needs.
    if (!c.first_name || !c.last_name || !c.phone) {
      await paystackApi(`/customer/${encodeURIComponent(c.customer_code)}`, { method: 'PUT', body: { ...names(u.name), phone: intlPhone(u.phone) } }).catch(() => {});
    }
    const a = await paystackApi('/dedicated_account', { method: 'POST', body: { customer: c.customer_code, preferred_bank: config.dva.bank } });
    save(u.id, a);
  } catch (err) {
    const msg = String(err.message || err).replace(/^Paystack:\s*/, '').slice(0, 200);
    // The account may already exist (an earlier attempt that timed out): use it.
    if (customer?.id) {
      try {
        const list = await paystackApi(`/dedicated_account?customer=${encodeURIComponent(customer.id)}&active=true`);
        const a = (Array.isArray(list) ? list : []).find(x => x.account_number && x.active !== false);
        if (a) { save(u.id, a); return publicDva(get('SELECT * FROM users WHERE id = ?', u.id)); }
      } catch { /* fall through */ }
    }
    const needsId = /identif|validat|bvn|kyc|verif/i.test(msg);
    run('UPDATE users SET dva_status = ?, dva_error = ?, dva_at = ? WHERE id = ?', needsId ? 'needs_id' : 'failed', msg, now(), u.id);
    console.warn(`[dva] ${u.id}: ${msg}`);
  }
  return publicDva(get('SELECT * FROM users WHERE id = ?', u.id));
}

/** Creates accounts for customers who don't have one yet, a few per run (Paystack rate limits). */
export async function provisionDvas({ limit = 5 } = {}) {
  if (!dvaOn()) return { created: 0, tried: 0 };
  const rows = all(`SELECT id FROM users WHERE dva_number IS NULL AND status = 'active' AND (email_verified_at IS NOT NULL OR phone_verified_at IS NOT NULL)
      AND (dva_status IS NULL OR (dva_status = 'failed' AND dva_at < ?)) ORDER BY created_at LIMIT ?`,
  new Date(Date.now() - RETRY_MS).toISOString(), limit);
  let created = 0;
  for (const r of rows) if ((await ensureDva(r.id))?.status === 'active') created++;
  return { created, tried: rows.length };
}

/** Credits one transfer, after confirming it with Paystack. Safe to call many times. */
export async function creditDvaTransfer(reference) {
  const ref = String(reference || '');
  if (!ref || get('SELECT 1 FROM dva_payments WHERE reference = ?', ref)) return { credited: false, duplicate: true };
  const d = await paystackApi(`/transaction/verify/${encodeURIComponent(ref)}`);
  if (d.status !== 'success' || d.channel !== 'dedicated_nuban' || String(d.currency || 'NGN').toUpperCase() !== 'NGN' || !(Number(d.amount) > 0) || d.reference !== ref) {
    return { credited: false, reason: 'not a successful transfer' };
  }
  const code = d.customer?.customer_code, acct = d.authorization?.receiver_bank_account_number;
  const u = (code && get('SELECT * FROM users WHERE dva_customer = ?', code)) || (acct && get('SELECT * FROM users WHERE dva_number = ?', String(acct)));
  if (!u) {
    console.error(`[dva] ${ref}: no customer for ${code || acct || '?'} — not credited.`);
    alertOnce(ref, '⚠️ Bank transfer to an unknown account', [`Paystack ref ${ref} · ₦${toNaira(Number(d.amount)).toLocaleString('en-NG')}`, 'Not credited: check it on Paystack.']);
    return { credited: false, reason: 'unknown customer' };
  }
  if (u.status === 'deleted') {
    // Nobody can use a deleted account's wallet: hold the money for the admin to send back to the sender.
    console.error(`[dva] ${ref}: transfer to deleted account ${u.id} — not credited.`);
    alertOnce(ref, '⚠️ Bank transfer to a deleted account', [`Paystack ref ${ref} · ₦${toNaira(Number(d.amount)).toLocaleString('en-NG')}`, `From ${[d.authorization?.sender_name, d.authorization?.sender_bank].filter(Boolean).join(' · ') || 'unknown sender'}`, 'Not credited: refund the sender from Paystack.']);
    return { credited: false, reason: 'deleted account' };
  }
  const amountKobo = Number(d.amount), feeKobo = dvaFeeKobo(amountKobo), creditKobo = amountKobo - feeKobo;
  const sender = [d.authorization?.sender_name, d.authorization?.sender_bank].filter(Boolean).join(' · ').slice(0, 120) || null;
  let txnId = null;
  tx(() => {
    if (!run('INSERT OR IGNORE INTO dva_payments (reference, user_id, amount_kobo, fee_kobo, sender, created_at) VALUES (?,?,?,?,?,?)',
      ref, u.id, amountKobo, feeKobo, sender, now()).changes) return; // already credited
    if (creditKobo <= 0) return;
    txnId = creditWallet(u.id, creditKobo, {
      service: 'funding', title: 'Bank transfer',
      fields: [['Method', `Bank transfer · ${u.dva_bank || 'your account'}`], ...(sender ? [['From', sender]] : []), ['Amount received', `₦${toNaira(amountKobo).toLocaleString()}`],
        ...(feeKobo ? [['Charge', `₦${toNaira(feeKobo).toLocaleString()}`]] : []), ['Paystack ref', ref]],
      providerRef: ref,
    });
    run('UPDATE dva_payments SET txn_id = ? WHERE reference = ?', txnId, ref);
  });
  if (!txnId) return { credited: false, duplicate: true };
  sendReceipt(txnId);
  if (amountKobo >= (telegramSettings().depositMin || 0) * 100) {
    tgAlert('deposits', `💰 Deposit ₦${toNaira(amountKobo).toLocaleString('en-NG')}`, [`${u.name} funded their wallet by bank transfer${u.status !== 'active' ? ` (account ${u.status})` : ''}`], 'admin/transactions');
  }
  return { credited: true, txnId, amount: toNaira(creditKobo), fee: toNaira(feeKobo) };
}

/** Catches transfers whose webhook never arrived: Paystack's successful transactions of the last two days. */
export async function sweepDvaTransfers() {
  if (!dvaOn() || !get('SELECT 1 FROM users WHERE dva_number IS NOT NULL LIMIT 1')) return { checked: 0, credited: 0 };
  const from = new Date(Date.now() - 2 * 86_400_000).toISOString();
  const list = [];
  for (let page = 1; page <= 5; page++) { // up to 500 payments in two days
    const rows = await paystackApi(`/transaction?status=success&perPage=100&page=${page}&from=${encodeURIComponent(from)}`);
    if (!Array.isArray(rows)) break;
    list.push(...rows);
    if (rows.length < 100) break;
  }
  let checked = 0, credited = 0;
  for (const t of list) {
    if (t.channel !== 'dedicated_nuban' || !t.reference || get('SELECT 1 FROM dva_payments WHERE reference = ?', String(t.reference))) continue;
    checked++;
    try { if ((await creditDvaTransfer(t.reference)).credited) credited++; } catch (err) { console.error('[dva] sweep:', err.message); }
  }
  return { checked, credited };
}

/** Closes a customer's bank account at Paystack (account deleted). Never throws. */
export async function closeDva(user) {
  if (!user?.dva_customer || !paystackEnabled()) return false;
  try {
    const c = await paystackApi(`/customer/${encodeURIComponent(user.dva_customer)}`);
    const list = c?.id ? await paystackApi(`/dedicated_account?customer=${encodeURIComponent(c.id)}&active=true`) : [];
    for (const a of Array.isArray(list) ? list : []) if (a.id) await paystackApi(`/dedicated_account/${encodeURIComponent(a.id)}`, { method: 'DELETE' });
    run(`UPDATE users SET dva_status = 'closed', dva_at = ? WHERE id = ?`, now(), user.id);
    return true;
  } catch (err) {
    console.error(`[dva] couldn’t close the account of ${user.id}: ${err.message}`);
    tgAlert('system', '⚠️ Couldn’t close a deleted customer’s bank account', [`${user.dva_bank || ''} ${user.dva_number || ''}`, 'Deactivate it on Paystack › Dedicated accounts. Transfers to it are not credited.'], 'admin/users');
    return false;
  }
}

let timer = null;
export function startDva() {
  if (timer || process.env.NODE_TEST_CONTEXT) return;
  let n = 0;
  timer = setInterval(() => {
    n++;
    provisionDvas().catch(err => console.error('[dva]', err.message));
    if (n % 3 === 0) sweepDvaTransfers().catch(err => console.error('[dva] sweep:', err.message)); // every 6 minutes
  }, 2 * 60_000);
  timer.unref();
}
