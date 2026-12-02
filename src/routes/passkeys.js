// Fingerprint / Face ID / phone-PIN login with passkeys (WebAuthn). The fingerprint never leaves the customer's phone:
// the phone keeps a private key and proves it to us; we only store the matching public key.
//   Settings › "Fingerprint / Face ID login" → POST /passkeys/register/options → browser → POST /passkeys/register/verify
//   Login page › "Log in with fingerprint"   → POST /auth/passkey/options → browser → POST /auth/passkey/verify
// Passkeys belong to the website address (PUBLIC_URL). After moving to a new domain customers simply add them again.
import crypto from 'node:crypto';
import { Router } from 'express';
import { generateRegistrationOptions, verifyRegistrationResponse, generateAuthenticationOptions, verifyAuthenticationResponse } from '@simplewebauthn/server';
import config from '../config.js';
import { all, get, run } from '../db.js';
import { requireAuth, requireVerified, createSession, rateLimit } from '../security.js';
import { getUser, publicUser } from '../ledger.js';
import { HttpError, bad, newId, now } from '../util.js';
import { afterLogin } from '../devices.js';

const router = Router();
const limit = rateLimit({ name: 'passkey', windowMs: 15 * 60_000, max: 40 });
const origin = () => new URL(config.publicUrl).origin;
const rpID = () => new URL(config.publicUrl).hostname;

// One-time challenges (5 minutes). The app runs as a single server, so memory is enough.
const challenges = new Map();
const putChallenge = (key, challenge) => { challenges.set(key, { challenge, until: Date.now() + 5 * 60_000 }); for (const [k, v] of challenges) if (v.until < Date.now()) challenges.delete(k); };
const takeChallenge = key => { const c = challenges.get(key); challenges.delete(key); return c && c.until > Date.now() ? c.challenge : null; };

const deviceName = ua => {
  const s = String(ua || '');
  const os = /iPhone|iPad/.test(s) ? 'iPhone/iPad' : /Android/.test(s) ? 'Android' : /Windows/.test(s) ? 'Windows' : /Mac OS/.test(s) ? 'Mac' : 'This device';
  const br = /Edg\//.test(s) ? 'Edge' : /Chrome\//.test(s) ? 'Chrome' : /Firefox\//.test(s) ? 'Firefox' : /Safari\//.test(s) ? 'Safari' : 'browser';
  return `${os} · ${br}`;
};

/* ---------- Manage (signed in) ---------- */
router.get('/passkeys', requireAuth, (req, res) => {
  res.json({ passkeys: all('SELECT id, name, created_at, last_used_at FROM passkeys WHERE user_id = ? ORDER BY created_at DESC', req.user.id)
    .map(p => ({ id: p.id, name: p.name, createdAt: p.created_at, lastUsedAt: p.last_used_at })) });
});

router.post('/passkeys/register/options', requireAuth, requireVerified, limit, async (req, res) => {
  const mine = all('SELECT cred_id, transports FROM passkeys WHERE user_id = ?', req.user.id);
  if (mine.length >= 10) throw new HttpError(400, 'You already have 10 devices. Remove one first.');
  const options = await generateRegistrationOptions({
    rpName: config.brand, rpID: rpID(), userName: req.user.email, userDisplayName: req.user.name,
    userID: new TextEncoder().encode(req.user.id), attestationType: 'none',
    excludeCredentials: mine.map(p => ({ id: p.cred_id, transports: p.transports ? JSON.parse(p.transports) : undefined })),
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
  });
  putChallenge('reg:' + req.user.id, options.challenge);
  res.json(options);
});

router.post('/passkeys/register/verify', requireAuth, limit, async (req, res) => {
  const expectedChallenge = takeChallenge('reg:' + req.user.id);
  if (!expectedChallenge) throw new HttpError(400, 'That took too long. Please try again.');
  let v;
  try { v = await verifyRegistrationResponse({ response: req.body?.response, expectedChallenge, expectedOrigin: origin(), expectedRPID: rpID(), requireUserVerification: true }); }
  catch (err) { throw new HttpError(400, `Couldn’t set up fingerprint login: ${err.message}`); }
  if (!v.verified) throw new HttpError(400, 'Couldn’t set up fingerprint login. Please try again.');
  const c = v.registrationInfo.credential;
  run(`INSERT INTO passkeys (id, user_id, cred_id, public_key, counter, transports, name, created_at) VALUES (?,?,?,?,?,?,?,?)`,
    newId('pk'), req.user.id, c.id, Buffer.from(c.publicKey), c.counter || 0, JSON.stringify(c.transports || req.body?.response?.response?.transports || []), deviceName(req.get('user-agent')), now());
  res.json({ ok: true });
});

router.delete('/passkeys/:id', requireAuth, (req, res) => {
  run('DELETE FROM passkeys WHERE id = ? AND user_id = ?', req.params.id, req.user.id);
  res.json({ ok: true });
});

/* ---------- Log in (signed out) ---------- */
router.post('/auth/passkey/options', limit, async (req, res) => {
  const options = await generateAuthenticationOptions({ rpID: rpID(), userVerification: 'required', allowCredentials: [] });
  const key = crypto.randomBytes(16).toString('hex');
  putChallenge('auth:' + key, options.challenge);
  res.json({ ...options, challengeKey: key });
});

router.post('/auth/passkey/verify', limit, async (req, res) => {
  const { challengeKey, response } = req.body || {};
  const expectedChallenge = takeChallenge('auth:' + String(challengeKey || ''));
  if (!expectedChallenge) throw new HttpError(400, 'That took too long. Please try again.');
  const pk = get('SELECT * FROM passkeys WHERE cred_id = ?', String(response?.id || ''));
  if (!pk) throw new HttpError(401, 'This fingerprint login isn’t set up on your account any more. Log in with your password.', { code: 'UNKNOWN_PASSKEY' });
  let v;
  try {
    v = await verifyAuthenticationResponse({
      response, expectedChallenge, expectedOrigin: origin(), expectedRPID: rpID(), requireUserVerification: true,
      credential: { id: pk.cred_id, publicKey: new Uint8Array(pk.public_key), counter: pk.counter, transports: pk.transports ? JSON.parse(pk.transports) : undefined },
    });
  } catch (err) { throw new HttpError(401, `Fingerprint login failed: ${err.message}`); }
  if (!v.verified) throw new HttpError(401, 'Fingerprint login failed.');
  const user = getUser(pk.user_id);
  if (!user || user.status === 'deleted') throw new HttpError(401, 'Fingerprint login failed.');
  if (user.status !== 'active') throw new HttpError(403, 'This account has been suspended. Contact support.');
  run('UPDATE passkeys SET counter = ?, last_used_at = ? WHERE id = ?', v.authenticationInfo.newCounter, now(), pk.id);
  createSession(res, user.id, req);
  afterLogin(user, req, 'fingerprint', res);
  res.json({ user: publicUser(getUser(user.id)) });
});

export default router;
