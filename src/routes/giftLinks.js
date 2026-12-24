// Gift by link (see src/giftLinks.js). The sender's pages need a login; opening and claiming a gift don't.
import { Router } from 'express';
import { requireAuth, requireVerified, rateLimit } from '../security.js';
import { HttpError } from '../util.js';
import { myGifts, createGift, cancelGift, giftInfo, claimGift, GIFT_DAYS, GIFT_OPEN_MAX } from '../giftLinks.js';
import { checkPin } from './services.js';
import { publicUser, getUser } from '../ledger.js';

const router = Router();
const createLimit = rateLimit({ name: 'gift-create', windowMs: 60_000, max: 10 });
const viewLimit = rateLimit({ name: 'gift-view', windowMs: 60_000, max: 30 });
const claimLimit = rateLimit({ name: 'gift-claim', windowMs: 10 * 60_000, max: 10 });
const tokenOf = v => { const t = String(v || ''); if (!/^[A-Za-z0-9_-]{20,40}$/.test(t)) throw new HttpError(404, 'This gift link is not valid. Check that you copied all of it.', { code: 'GIFT_NOT_FOUND' }); return t; };

router.get('/gifts', requireAuth, (req, res) => res.json({ gifts: myGifts(req.user.id), days: GIFT_DAYS, max: GIFT_OPEN_MAX }));
router.post('/gifts', requireAuth, requireVerified, createLimit, async (req, res) => {
  await checkPin(req.user, req.body?.pin);
  const gift = createGift(req.user, req.body || {});
  res.status(201).json({ gift, gifts: myGifts(req.user.id), user: publicUser(getUser(req.user.id)) });
});
router.delete('/gifts/:id', requireAuth, (req, res) => {
  cancelGift(req.user, req.params.id);
  res.json({ gifts: myGifts(req.user.id), user: publicUser(getUser(req.user.id)) });
});

router.get('/gift/:token', viewLimit, (req, res) => res.json({ gift: giftInfo(tokenOf(req.params.token)) }));
router.post('/gift/:token/claim', claimLimit, async (req, res) => res.json(await claimGift(tokenOf(req.params.token), req.body || {})));

export default router;
