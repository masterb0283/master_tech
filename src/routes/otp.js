// Virtual numbers pages: apps, countries with prices, and the customer's numbers (with the code when it arrives).
// Buying goes through POST /purchase { service: 'otp' } (PIN check, wallet hold, refunds).
import { Router } from 'express';
import config from '../config.js';
import { all, get } from '../db.js';
import { HttpError } from '../util.js';
import { requireAuth, rateLimit } from '../security.js';
import { otpReady, publicOtpServices, publicOtpCountries, publicOtpOrder, refreshOtp, cancelOtp } from '../otp.js';

export const otpRoutes = Router();
otpRoutes.use('/otp', requireAuth);
const on = () => otpReady() && config.services.otp !== false;
const off = () => new HttpError(503, 'Virtual numbers are not available right now.', { code: 'SERVICE_OFF' });
const recent = userId => all(`SELECT o.* FROM otp_orders o JOIN transactions t ON t.ref = o.ref WHERE o.user_id = ? AND t.status <> 'failed' ORDER BY o.created_at DESC LIMIT 15`, userId).map(publicOtpOrder);

otpRoutes.get('/otp', rateLimit({ name: 'otpList', windowMs: 60_000, max: 30 }), async (req, res) => {
  if (!on()) return res.json({ ready: false, services: [], orders: recent(req.user.id) });
  res.json({ ready: true, services: await publicOtpServices(), orders: recent(req.user.id) });
});
otpRoutes.get('/otp/countries', rateLimit({ name: 'otpCty', windowMs: 60_000, max: 40 }), async (req, res) => {
  if (!on()) throw off();
  res.json({ countries: await publicOtpCountries(String(req.query.service || '').slice(0, 40)) });
});
/** One number: checks Peyflex for the code while it's waiting (the page asks every few seconds). */
otpRoutes.get('/otp/orders/:ref', rateLimit({ name: 'otpPoll', windowMs: 60_000, max: 40 }), async (req, res) => {
  const row = get('SELECT * FROM otp_orders WHERE ref = ? AND user_id = ?', String(req.params.ref), req.user.id);
  if (!row) throw new HttpError(404, 'Number not found.');
  res.json({ order: publicOtpOrder(await refreshOtp(row)) });
});
otpRoutes.post('/otp/orders/:ref/cancel', rateLimit({ name: 'otpCancel', windowMs: 60_000, max: 10 }), async (req, res) => {
  const row = get('SELECT * FROM otp_orders WHERE ref = ? AND user_id = ?', String(req.params.ref), req.user.id);
  if (!row) throw new HttpError(404, 'Number not found.');
  res.json({ order: publicOtpOrder(await cancelOtp(await refreshOtp(row))) });
});
