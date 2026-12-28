// Payment-gateway webhook: credits a wallet when money arrives in a customer's dedicated account.
// Adapt the payload mapping to your gateway (Paystack, Monnify, Flutterwave…).
//
// Expected request:
//   Header  X-MT-Signature: hex HMAC-SHA256 of the raw request body using PAYMENT_WEBHOOK_SECRET
//   Body    { "event": "transfer.success", "reference": "GATEWAY-REF", "accountNumber": "90xxxxxxxx", "amount": 5000 }
import express, { Router } from 'express';
import { anReady, anCallbackToken, recordAnReport } from '../providers/airtimenigeria.js';
import crypto from 'node:crypto';
import config from '../config.js';
import { get, run, tx } from '../db.js';
import { creditWallet } from '../ledger.js';
import { HttpError, toKobo } from '../util.js';
import { validWebhook, confirmPayment } from '../paystack.js';
import { creditDvaTransfer } from '../dva.js';
import { onTransferEvent, approvalToken, approveTransfers } from '../withdrawPay.js';
import { tgAlert } from '../telegram.js';
import { whatsappReady, whatsappPinReady, checkSignature, processWebhook, decryptFlow, encryptFlow, handleFlow } from '../whatsapp.js';

const router = Router();

/** Paystack: charge.success → confirm the payment with Paystack directly, then credit the wallet (once). */
/** Remembers the last Paystack webhook (good or with a wrong signature) so Admin › Settings can show it works. */
function noteWebhook(patch) {
  try {
    const cur = JSON.parse(get(`SELECT value FROM settings WHERE key = 'paystackWebhook'`)?.value || '{}');
    run(`INSERT INTO settings (key, value, updated_at, updated_by) VALUES ('paystackWebhook', ?, ?, 'paystack')
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`, JSON.stringify({ ...cur, ...patch }), new Date().toISOString());
  } catch { /* never block a webhook */ }
}

router.post('/paystack', async (req, res) => {
  const signed = !!(req.get('paystack-signature') || req.get('x-paystack-signature'));
  if (!validWebhook(req)) {
    // Signed by Paystack but not with our secret: the PAYSTACK_WEBHOOK_SECRET on the server doesn't match.
    if (signed) {
      console.warn('[paystack] webhook rejected: signature does not match PAYSTACK_WEBHOOK_SECRET'); noteWebhook({ badAt: new Date().toISOString() });
      tgAlert('system', '⚠️ Paystack webhook rejected', ['The signing secret doesn’t match PAYSTACK_WEBHOOK_SECRET. Payments still confirm every 5 minutes, but not instantly.'], 'admin/settings');
    }
    throw new HttpError(401, 'Invalid signature.');
  }
  const { event, data } = req.body || {};
  console.log(`[paystack] webhook ${event || '?'}${data?.reference ? ' ' + data.reference : ''}`);
  noteWebhook({ okAt: new Date().toISOString(), event: event || null });
  if (event === 'charge.success' && data?.reference) {
    // A transfer into a customer's own bank account, or a checkout payment. Both are confirmed with Paystack first.
    try {
      if (data.channel === 'dedicated_nuban') await creditDvaTransfer(String(data.reference));
      else await confirmPayment(String(data.reference));
    } catch (err) { console.error('[paystack] webhook confirm failed:', err.message); }
  }
  if (/^transfer\.(success|failed|reversed)$/.test(event || '') && data?.reference) {
    // A withdrawal paid through Paystack (src/withdrawPay.js): its result is read from Paystack, not from this message.
    try { await onTransferEvent(String(data.reference)); } catch (err) { console.error('[paystack] transfer webhook:', err.message); }
  }
  if (event === 'dedicatedaccount.assign.success' || event === 'dedicated_account.assign.success') {
    const a = data?.dedicated_account, code = data?.customer?.customer_code;
    if (a?.account_number && code) run(`UPDATE users SET dva_bank = ?, dva_number = ?, dva_name = ?, dva_status = 'active', dva_error = NULL WHERE dva_customer = ? AND dva_number IS NULL`, a.bank?.name || null, String(a.account_number), a.account_name || null, code);
  }
  res.json({ ok: true });
});

/** Paystack transfer approval: 200 = send it, 400 = don't (see src/withdrawPay.js). */
router.post('/paystack-approve/:token', (req, res) => {
  const want = Buffer.from(approvalToken()), got = Buffer.from(String(req.params.token || ''));
  if (!config.paystack.secretKey || want.length !== got.length || !crypto.timingSafeEqual(want, got)) return res.status(404).json({ error: 'Not found.' });
  let ok = false;
  try { ok = approveTransfers(req.body); } catch (err) { console.error('[paystack] approval check failed:', err.message); }
  res.status(ok ? 200 : 400).json({ approved: ok });
});

/** AirtimeNigeria delivery reports. The secret path (derived from our key) proves it's AirtimeNigeria. A report only
 *  settles an order still waiting; a late failure of an order shown as successful goes to the owner to refund by hand. */
router.post('/airtimenigeria/:token', express.urlencoded({ extended: true, limit: '50kb' }), (req, res) => {
  const want = anCallbackToken(), got = String(req.params.token || '');
  if (!anReady() || got.length !== want.length || !crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want))) throw new HttpError(404, 'Not found.');
  const { ref, state } = recordAnReport(req.body);
  // A pending order can be finished now (delivered → successful, failed → refunded), not at the next 2-minute check.
  if (ref && (state === 'done' || state === 'failed') && get(`SELECT 1 AS x FROM transactions WHERE ref = ? AND status = 'pending'`, ref)) {
    import('../pending.js').then(m => m.checkPendingOrders({ minAgeMs: 0, ref })).catch(err => console.error('[airtimenigeria] finish', err.message));
  }
  if (ref && state === 'failed') {
    const t = get('SELECT status, title, total_kobo FROM transactions WHERE ref = ?', ref);
    if (t?.status === 'success') {
      console.warn(`[airtimenigeria] ${ref} failed after it was shown as successful`);
      tgAlert('failedOrders', '⚠️ AirtimeNigeria failed a data order after accepting it', [`${t.title} · Ref ${ref} · ₦${t.total_kobo / 100}`, 'Check it on AirtimeNigeria; if the customer got nothing, refund them from Admin › Transactions.'], 'admin/transactions');
    }
  }
  res.json({ ok: true });
});

router.post('/payment', (req, res) => {
  // Generic gateway hook (credits by account number). Not used once Paystack is connected, so it's switched off
  // then: an unused way to add money to wallets is only a risk.
  if (config.paystack.secretKey) throw new HttpError(404, 'Not found.');
  const secret = config.paymentWebhookSecret;
  if (!secret || secret === 'change-me') throw new HttpError(503, 'Webhook secret not configured.');
  const sig = Buffer.from(String(req.get('X-MT-Signature') || ''), 'utf8');
  const expected = Buffer.from(crypto.createHmac('sha256', secret).update(req.rawBody || '').digest('hex'), 'utf8');
  if (sig.length !== expected.length || !crypto.timingSafeEqual(sig, expected)) {
    throw new HttpError(401, 'Invalid signature.');
  }

  const { event, reference, accountNumber, amount } = req.body || {};
  if (event !== 'transfer.success') return res.json({ ok: true, ignored: true });
  const naira = Number(amount);
  if (!reference || !accountNumber || !(Number.isFinite(naira) && naira > 0 && naira <= 50_000_000)) throw new HttpError(400, 'Malformed payload.');

  const user = get('SELECT id FROM users WHERE account_number = ?', String(accountNumber));
  if (!user) throw new HttpError(404, 'Unknown account number.');

  // Idempotent: the same gateway reference is only ever credited once. The check and the credit run inside one
  // write transaction, so two copies of the same notification arriving together can't both credit.
  const credited = tx(() => {
    if (get('SELECT 1 FROM transactions WHERE provider_ref = ?', String(reference))) return false;
    creditWallet(user.id, toKobo(naira), {
      service: 'funding', title: 'Bank transfer', fields: [['Method', 'Bank transfer'], ['Gateway ref', String(reference)]], providerRef: String(reference),
    });
    return true;
  });
  res.json(credited ? { ok: true } : { ok: true, duplicate: true });
});

/* WhatsApp (Meta Cloud API). GET: Meta checks the webhook with the verify token. POST: incoming messages, signed with
   the app secret. Answer at once and handle the messages after, so Meta never retries because we were slow. */
router.get('/whatsapp', (req, res) => {
  const q = req.query || {};
  if (whatsappReady() && q['hub.mode'] === 'subscribe' && String(q['hub.verify_token'] || '') === config.whatsapp.verifyToken) return res.type('text/plain').send(String(q['hub.challenge'] || ''));
  res.sendStatus(403);
});
router.post('/whatsapp', (req, res) => {
  if (!whatsappReady()) return res.sendStatus(404);
  if (!checkSignature(req.rawBody, req.get('x-hub-signature-256'))) return res.sendStatus(401);
  res.sendStatus(200);
  processWebhook(req.body).catch(err => console.error('[whatsapp]', err.message));
});
/** The PIN box (WhatsApp Flow data endpoint). Everything in and out is encrypted; HTTP 421 tells Meta to refresh our key. */
router.post('/whatsapp/flow', async (req, res) => {
  if (!whatsappReady() || !whatsappPinReady()) return res.sendStatus(404);
  if (!checkSignature(req.rawBody, req.get('x-hub-signature-256'))) return res.sendStatus(401);
  let dec;
  try { dec = decryptFlow(req.body || {}); } catch { return res.sendStatus(421); }
  const reply = await handleFlow(dec.json);
  res.type('text/plain').send(encryptFlow(reply, dec.aesKey, dec.iv));
});

export default router;
