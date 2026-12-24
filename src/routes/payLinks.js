// Payment links / invoices for agents (see src/payLinks.js). Managing links needs a login; paying doesn't.
import { Router } from 'express';
import { requireAuth, requireVerified, rateLimit } from '../security.js';
import { HttpError } from '../util.js';
import { paystackEnabled, confirmPayment } from '../paystack.js';
import { myLinks, recentSales, createLink, closeLink, linkInfo, startPay, payStatus, LINKS_MAX } from '../payLinks.js';
import { canUseBusiness } from '../business.js';

const router = Router();
const createLimit = rateLimit({ name: 'paylink-create', windowMs: 60_000, max: 20 });
const viewLimit = rateLimit({ name: 'paylink-view', windowMs: 60_000, max: 40 });
const payLimit = rateLimit({ name: 'paylink-pay', windowMs: 10 * 60_000, max: 10 });
const idOf = v => { const s = String(v || ''); if (!/^[A-Za-z0-9_-]{8,20}$/.test(s)) throw new HttpError(404, 'This payment link is not valid.', { code: 'LINK_NOT_FOUND' }); return s; };

router.get('/paylinks', requireAuth, (req, res) => res.json({
  links: myLinks(req.user.id), sales: recentSales(req.user.id), max: LINKS_MAX, allowed: canUseBusiness(req.user), paystack: paystackEnabled(),
}));
router.post('/paylinks', requireAuth, requireVerified, createLimit, (req, res) => res.status(201).json({ link: createLink(req.user, req.body || {}), links: myLinks(req.user.id) }));
router.delete('/paylinks/:id', requireAuth, (req, res) => { closeLink(req.user, req.params.id); res.json({ links: myLinks(req.user.id) }); });

router.get('/pay/:id', viewLimit, (req, res) => res.json({ link: linkInfo(idOf(req.params.id)) }));
router.post('/pay/:id/start', payLimit, async (req, res) => res.json(await startPay(idOf(req.params.id), req.body || {})));
/** After Paystack: confirm the payment (credits the seller and buys the order once), then report the order's state. */
router.post('/pay/:id/check', viewLimit, async (req, res) => {
  const id = idOf(req.params.id), reference = String(req.body?.reference || '');
  payStatus(id, reference); // 404 unless this payment belongs to this link
  try { await confirmPayment(reference); } catch { /* Paystack unreachable: the webhook / reconciler finish it */ }
  res.json(payStatus(id, reference));
});

export default router;
