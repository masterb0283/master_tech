// Payment-gateway webhook: credits a wallet when money arrives in a customer's dedicated account.
// Adapt the payload mapping to your gateway (Paystack, Monnify, Flutterwave…).
//
// Expected request:
//   Header  X-MT-Signature: hex HMAC-SHA256 of the raw request body using PAYMENT_WEBHOOK_SECRET
//   Body    { "event": "transfer.success", "reference": "GATEWAY-REF", "accountNumber": "90xxxxxxxx", "amount": 5000 }
import { Router } from 'express';
import crypto from 'node:crypto';
import config from '../config.js';
import { get, tx } from '../db.js';
import { creditWallet } from '../ledger.js';
import { HttpError, toKobo } from '../util.js';
import { validWebhook, confirmPayment } from '../paystack.js';

const router = Router();

/** Paystack: charge.success → confirm the payment with Paystack directly, then credit the wallet (once). */
router.post('/paystack', async (req, res) => {
  if (!validWebhook(req)) throw new HttpError(401, 'Invalid signature.');
  const { event, data } = req.body || {};
  if (event === 'charge.success' && data?.reference) {
    try { await confirmPayment(String(data.reference)); } catch (err) { console.error('[paystack] webhook confirm failed:', err.message); }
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

export default router;
