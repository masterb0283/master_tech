// Airtime to cash (customer side). The customer sends airtime from their phone to the store's SIM, then submits
// a request here. Nothing is paid until an admin has checked that the airtime really arrived (see admin.js),
// because networks give no API to confirm a transfer.
import { Router } from 'express';
import config from '../config.js';
import { get, all, run, tx } from '../db.js';
import { requireAuth, requireVerified, rateLimit } from '../security.js';
import { checkPin } from './services.js';
import { NETWORKS, SELL_CODES, BANKS } from '../catalog.js';
import { mailNewSale } from '../mailer.js';
import { HttpError, bad, isPhone, normalizePhone, newId, newRef, now, parseAmount, toKobo, toNaira } from '../util.js';
import { tgAlert } from '../telegram.js';

const router = Router();
router.use('/sell-airtime', requireAuth);
const sellLimit = rateLimit({ name: 'sell', windowMs: 15 * 60_000, max: 30 }); // per IP; PIN lockout + daily limit do the real work

const MAX_OPEN = 3; // requests waiting for review at the same time, per customer

/** The settings a customer needs: which networks are open, the rate, and where to send the airtime. */
export function publicSellConfig() {
  const s = config.sellAirtime;
  const networks = Object.fromEntries(Object.entries(s.networks)
    .filter(([, n]) => n.enabled && n.number)
    .map(([k, n]) => [k, { rate: n.rate, number: n.number, code: SELL_CODES[k]?.code || '', help: SELL_CODES[k]?.help || '' }]));
  return { enabled: s.enabled && Object.keys(networks).length > 0, min: s.min, max: s.max, dailyLimit: s.dailyLimit, networks, banks: BANKS };
}

/** Do the account name and the customer's name share a word? A cheap check against paying out to someone else. */
export function namesMatch(accountName, userName) {
  const words = v => String(v || '').toLowerCase().split(/[^a-z]+/).filter(w => w.length >= 3);
  const a = new Set(words(accountName));
  return words(userName).some(w => a.has(w));
}

export function publicSale(s, { admin = false } = {}) {
  if (!s) return null;
  const out = {
    id: s.id, ref: s.ref, network: s.network, senderPhone: s.sender_phone, receiverPhone: s.receiver_phone,
    amount: toNaira(s.amount_kobo), rate: s.rate, payout: toNaira(s.payout_kobo),
    received: s.received_kobo == null ? null : toNaira(s.received_kobo),
    method: s.method, bankName: s.bank_name, accountNumber: s.account_number, accountName: s.account_name,
    status: s.status, note: s.note, payoutRef: s.payout_ref, reviewedAt: s.reviewed_at, paidAt: s.paid_at, createdAt: s.created_at,
    simName: s.sim_name, simCheck: s.sim_check,
  };
  if (admin) {
    Object.assign(out, {
      userId: s.user_id, userName: s.user_name, userEmail: s.user_email, userPhone: s.user_phone, reviewedBy: s.reviewer_name || null,
      nameMatch: s.method === 'bank' ? namesMatch(s.account_name, s.user_name) : null,
      simNameMatch: s.sim_name ? namesMatch(s.sim_name, s.user_name) : null,
      simCheckNote: s.sim_check_note, simCheckedBy: s.sim_checker_name || null, simCheckedAt: s.sim_checked_at,
      priorPaid: s.prior_paid ?? 0,
    });
  }
  return out;
}

const startOfToday = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d.toISOString(); };
const usedToday = userId => get(`SELECT COALESCE(SUM(amount_kobo),0) AS s FROM airtime_sales
                                 WHERE user_id = ? AND created_at >= ? AND status NOT IN ('rejected','cancelled')`, userId, startOfToday()).s;

router.get('/sell-airtime', (req, res) => {
  const last = get(`SELECT bank_name, account_number, account_name FROM airtime_sales WHERE user_id = ? AND method = 'bank' ORDER BY created_at DESC LIMIT 1`, req.user.id);
  res.json({
    settings: publicSellConfig(),
    usedToday: toNaira(usedToday(req.user.id)),
    lastBank: last ? { bankName: last.bank_name, accountNumber: last.account_number, accountName: last.account_name } : null,
    lastSimName: get(`SELECT sim_name FROM airtime_sales WHERE user_id = ? AND sim_name IS NOT NULL ORDER BY created_at DESC LIMIT 1`, req.user.id)?.sim_name || null,
    requests: all('SELECT * FROM airtime_sales WHERE user_id = ? ORDER BY created_at DESC LIMIT 30', req.user.id).map(s => publicSale(s)),
  });
});

router.post('/sell-airtime', sellLimit, requireVerified, async (req, res) => {
  const b = req.body || {};
  const cfg = publicSellConfig();
  if (config.maintenance && req.user.role !== 'admin') throw new HttpError(503, 'We’re doing quick maintenance. Please try again in a few minutes.', { code: 'MAINTENANCE' });
  if (!cfg.enabled) throw new HttpError(503, 'Airtime to cash is not available right now.', { code: 'SERVICE_OFF' });

  const network = String(b.network || '');
  const net = cfg.networks[network];
  if (!NETWORKS[network] || !net) throw bad('We’re not buying airtime on this network right now.', 'network');
  const sender = normalizePhone(b.phone);
  if (!isPhone(sender)) throw bad('Enter the 11-digit number you sent the airtime from.', 'phone');
  if (!NETWORKS[network].some(p => sender.startsWith(p))) throw bad(`That doesn’t look like a ${network} number.`, 'phone');
  if (sender === net.number) throw bad('That is our receiving number. Enter the number you sent the airtime from.', 'phone');
  // The SIM must be registered in the customer's own name; an admin confirms this before paying.
  const simName = String(b.simName || '').trim().replace(/\s+/g, ' ');
  if (simName.length < 3 || simName.length > 80) throw bad('Enter the full name the SIM is registered to.', 'simName');
  if (!namesMatch(simName, req.user.name)) throw bad('For your safety we only buy airtime from a SIM registered in your own name (as on your profile).', 'simName');
  const amount = parseAmount(b.amount);
  if (!(amount >= cfg.min && amount <= cfg.max)) throw bad(`Enter an amount from ₦${cfg.min.toLocaleString()} to ₦${cfg.max.toLocaleString()}.`, 'amount');

  const method = b.method === 'bank' ? 'bank' : 'wallet';
  let bankName = null, accountNumber = null, accountName = null;
  if (method === 'bank') {
    bankName = String(b.bankName || '');
    if (!BANKS.includes(bankName)) throw bad('Choose your bank.', 'bankName');
    accountNumber = String(b.accountNumber || '').replace(/\s/g, '');
    if (!/^\d{10}$/.test(accountNumber)) throw bad('Account numbers are 10 digits.', 'accountNumber');
    accountName = String(b.accountName || '').trim().replace(/\s+/g, ' ');
    if (accountName.length < 3 || accountName.length > 80) throw bad('Enter the name on the account.', 'accountName');
    if (!namesMatch(accountName, req.user.name)) throw bad('For your safety we only pay into an account in your own name. Use an account that matches your profile name.', 'accountName');
  }

  await checkPin(req.user, b.pin);

  const amountKobo = toKobo(amount);
  const payoutKobo = Math.floor(amountKobo * net.rate);
  const sale = tx(() => {
    if (get(`SELECT COUNT(*) AS n FROM airtime_sales WHERE user_id = ? AND status IN ('pending','approved')`, req.user.id).n >= MAX_OPEN) {
      throw new HttpError(429, `You already have ${MAX_OPEN} requests waiting. Please wait for them to be checked.`, { code: 'TOO_MANY_OPEN' });
    }
    if (usedToday(req.user.id) + amountKobo > toKobo(cfg.dailyLimit)) {
      throw new HttpError(429, `You can sell up to ₦${cfg.dailyLimit.toLocaleString()} of airtime per day.`, { code: 'DAILY_LIMIT', field: 'amount' });
    }
    if (get(`SELECT 1 FROM airtime_sales WHERE user_id = ? AND network = ? AND sender_phone = ? AND amount_kobo = ? AND status = 'pending' AND created_at >= ?`,
      req.user.id, network, sender, amountKobo, new Date(Date.now() - 30 * 60_000).toISOString())) {
      throw new HttpError(409, 'You’ve already submitted this sale. We’ll check it shortly.', { code: 'DUPLICATE' });
    }
    const id = newId('s');
    run(`INSERT INTO airtime_sales (id, ref, user_id, network, sender_phone, receiver_phone, amount_kobo, rate, payout_kobo, method,
           bank_name, account_number, account_name, sim_name, sim_check, status, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,'pending','pending',?)`,
      id, newRef(), req.user.id, network, sender, net.number, amountKobo, net.rate, payoutKobo, method, bankName, accountNumber, accountName, simName, now());
    return get('SELECT * FROM airtime_sales WHERE id = ?', id);
  });

  // Tell the store owner there's airtime to check (never blocks the reply).
  if (config.adminEmail) mailNewSale(config.adminEmail, sale, req.user).catch(() => {});
  tgAlert('airtimeSales', `💱 Airtime to cash: ${sale.network} ₦${(sale.amount_kobo / 100).toLocaleString('en-NG')}`, [`${req.user.name} · from ${sale.sender_phone}`, `Pay ₦${(sale.payout_kobo / 100).toLocaleString('en-NG')} to ${sale.method === 'bank' ? 'their bank' : 'their wallet'} after checking the SIM`, `Ref ${sale.ref}`], 'admin/sales');
  res.status(201).json({ sale: publicSale(sale), usedToday: toNaira(usedToday(req.user.id)) });
});

/** A customer can withdraw a request that hasn't been reviewed yet (e.g. they never sent the airtime). */
router.post('/sell-airtime/:id/cancel', (req, res) => {
  const sale = tx(() => {
    const s = get('SELECT * FROM airtime_sales WHERE id = ? AND user_id = ?', req.params.id, req.user.id);
    if (!s) throw new HttpError(404, 'Request not found.');
    if (s.status !== 'pending') throw new HttpError(400, 'This request has already been reviewed.');
    run(`UPDATE airtime_sales SET status = 'cancelled' WHERE id = ?`, s.id);
    return get('SELECT * FROM airtime_sales WHERE id = ?', s.id);
  });
  res.json({ sale: publicSale(sale) });
});

export default router;
