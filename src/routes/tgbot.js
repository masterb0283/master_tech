// Telegram customer bot: the account settings (Settings › Connect Telegram), the PIN page's API and Telegram's webhook.
import crypto from 'node:crypto';
import { Router } from 'express';
import { requireAuth, requireVerified, rateLimit, createSession } from '../security.js';
import { HttpError } from '../util.js';
import { tgReady, tgSecret, createTgLink, tgLinkStatus, updateTgLink, unlinkTg, miniOrder, payOrder, handleUpdate, tgLogin, SAFE_ROUTE } from '../tgbot.js';

const router = Router();
const linkLimit = rateLimit({ name: 'tglink', windowMs: 10 * 60_000, max: 10 });
const pinLimit = rateLimit({ name: 'tgpin', windowMs: 10 * 60_000, max: 30 });

router.get('/me/telegram', requireAuth, (req, res) => res.json(tgLinkStatus(req.user.id)));
router.post('/me/telegram/link', requireAuth, requireVerified, linkLimit, async (req, res) => res.json(await createTgLink(req.user.id)));
router.post('/me/telegram', requireAuth, (req, res) => {
  const b = req.body || {}, pick = k => (typeof b[k] === 'boolean' ? b[k] : undefined);
  res.json(updateTgLink(req.user.id, { buyOn: pick('buyOn'), sendOn: pick('sendOn'), alertsOn: pick('alertsOn') }));
});
router.delete('/me/telegram', requireAuth, (req, res) => { unlinkTg(req.user.id); res.json(tgLinkStatus(req.user.id)); });

// The PIN page inside Telegram: no website session; Telegram's signed initData proves who is asking.
router.post('/tg/order', pinLimit, (req, res) => res.json(miniOrder(req.body?.initData, req.body?.id)));
router.post('/tg/login', pinLimit, (req, res) => {
  const user = tgLogin(req.body?.initData);
  createSession(res, user.id, req);
  const to = String(req.body?.to || 'app');
  res.json({ ok: true, to: SAFE_ROUTE.test(to) ? to : 'app' });
});
router.post('/tg/pay', pinLimit, async (req, res) => res.json(await payOrder(req.body?.initData, req.body?.id, req.body?.pin)));

export default router;

/** POST /api/webhooks/telegram: updates from Telegram, signed with our secret header. */
export const tgHook = Router();
tgHook.post('/', (req, res) => {
  if (!tgReady()) throw new HttpError(404, 'Not found.');
  const want = Buffer.from(tgSecret()), got = Buffer.from(String(req.get('x-telegram-bot-api-secret-token') || ''));
  if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) throw new HttpError(401, 'Not allowed.');
  res.json({ ok: true }); // answer at once so Telegram doesn't resend; the reply goes out as a new message
  handleUpdate(req.body).catch(err => console.error('[tgbot] update', err.message));
});
