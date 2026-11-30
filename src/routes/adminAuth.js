// Unlocking the admin panel ("step-up" sign-in): password again + a 6-digit code sent to the admin's email.
// The unlock lasts ADMIN_SESSION_MINUTES of inactivity and only applies to this browser session.
import { Router } from 'express';
import config from '../config.js';
import { requireAuth, verifySecret, rateLimit, unlockAdmin, lockAdmin, adminIpAllowed, isVerified, isOwner } from '../security.js';
import { issueCode, consumeCode } from '../codes.js';
import { mailAdminCode, mailIsLive } from '../mailer.js';
import { audit } from '../audit.js';
import { HttpError, firstName } from '../util.js';

const router = Router();
router.use(requireAuth);
const unlockLimit = rateLimit({ name: 'admin-unlock', windowMs: 15 * 60_000, max: 10 });

const maskEmail = e => { const [u, d] = String(e).split('@'); return `${u.slice(0, 2)}${'•'.repeat(Math.max(1, u.length - 2))}@${d}`; };

function assertAdmin(req) {
  if (req.user.role !== 'admin') throw new HttpError(403, 'Admin access only.', { code: 'FORBIDDEN' });
  if (!adminIpAllowed(req)) throw new HttpError(403, 'Admin access is not allowed from this network.', { code: 'FORBIDDEN' });
  if (!isVerified(req.user)) throw new HttpError(403, 'Verify your email address to use the admin panel.', { code: 'UNVERIFIED' });
}

router.get('/status', (req, res) => {
  const until = req.session?.adminUntil && Date.parse(req.session.adminUntil) > Date.now() ? req.session.adminUntil : null;
  res.set('Cache-Control', 'no-store');
  res.json({ isAdmin: req.user.role === 'admin', isOwner: isOwner(req.user), unlocked: !!until && req.user.role === 'admin', until, minutes: config.adminSessionMinutes, email: maskEmail(req.user.email) });
});

router.post('/start', unlockLimit, async (req, res) => {
  assertAdmin(req);
  const ok = await verifySecret(String(req.body?.password || ''), req.user.pass_hash);
  if (!ok) {
    audit(req, 'admin.unlock_failed', req.user.id, { reason: 'wrong password' });
    throw new HttpError(401, 'Incorrect password.', { field: 'password' });
  }
  const code = issueCode(req.user.id, 'admin_login', 10);
  await mailAdminCode(req.user.email, firstName(req.user.name), code, req.ip);
  res.json({ email: maskEmail(req.user.email), ...(config.demoMode && !mailIsLive() ? { devCode: code } : {}) });
});

router.post('/confirm', unlockLimit, (req, res) => {
  assertAdmin(req);
  try {
    consumeCode(req.user.id, 'admin_login', String(req.body?.code || '').trim());
  } catch (err) {
    audit(req, 'admin.unlock_failed', req.user.id, { reason: 'wrong code' });
    throw err;
  }
  const until = unlockAdmin(req);
  audit(req, 'admin.unlock', req.user.id);
  res.json({ until, minutes: config.adminSessionMinutes });
});

router.post('/lock', (req, res) => {
  if (req.user.role === 'admin') { lockAdmin(req); audit(req, 'admin.lock', req.user.id); }
  res.json({ ok: true });
});

export default router;
