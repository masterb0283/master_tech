import { Router } from 'express';
import crypto from 'node:crypto';
import config from '../config.js';
import { get, run, tx } from '../db.js';
import {
  hashSecret, verifySecret, createSession, destroySession, destroyAllSessions,
  rateLimit, sha256, randomToken, isVerified, optionalAuth, requireAuth, getCookie, setNamedCookie,
} from '../security.js';
import { issueCode, consumeCode, secondsSinceLastCode, codesInLastHour } from '../codes.js';
import { mailVerifyCode, mailResetLink, mailIsLive } from '../mailer.js';
import { creditWallet, getUser, publicUser } from '../ledger.js';
import { HttpError, bad, cleanName, isEmail, isPhone, normalizePhone, newId, now, toKobo, firstName, maskPhone } from '../util.js';
import { sendCodeSms, smsCodesReady } from '../sms.js';
import { notify } from '../notify.js';
import { tgAlert } from '../telegram.js';
import { afterLogin } from '../devices.js';
import { siteOpen } from '../sites.js';

const router = Router();
// On a store, only the store's own accounts exist: no Google sign-in (it's set up for your main address) and no referral codes.
const storeId = req => (req.site && !req.site.missing ? req.site.id : null);
const belongsHere = (user, req) => !!user && (user.site_id ?? null) === storeId(req);
function storeSignupCheck(req) {
  if (req.site?.missing) throw new HttpError(404, 'This store doesn’t exist.', { code: 'NO_STORE' });
  if (req.site && !siteOpen(req.site)) throw new HttpError(403, 'This store isn’t taking new customers right now.', { code: 'STORE_CLOSED' });
}
const authLimit = rateLimit({ name: 'auth', windowMs: 15 * 60_000, max: 25 });
const resetLimit = rateLimit({ name: 'reset', windowMs: 60 * 60_000, max: 8 });
// Site-wide cap on "Forgot password" lookups (it says when no account matches), so nobody can test a long list of emails.
const resetLookupCap = rateLimit({ name: 'reset-all', windowMs: 60 * 60_000, max: 150, perIp: false });

function uniqueAccountNumber() {
  for (;;) {
    const n = '90' + String(crypto.randomInt(0, 100_000_000)).padStart(8, '0');
    if (!get('SELECT 1 FROM users WHERE account_number = ?', n)) return n;
  }
}
function uniqueReferralCode(name) {
  const base = firstName(name).toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4) || 'MT';
  for (;;) {
    const code = base + crypto.randomBytes(3).toString('hex').toUpperCase().slice(0, 4);
    if (!get('SELECT 1 FROM users WHERE referral_code = ?', code)) return code;
  }
}
function checkPassword(pw, field = 'password') {
  if (pw.length < 8) throw bad('Use at least 8 characters.', field);
  if (pw.length > 128) throw bad('Password is too long.', field);
}

/** Welcome + referral bonuses are paid once, when the account is verified (stops fake-account farming). */
function payBonuses(userId) {
  tx(() => {
    const u = getUser(userId);
    if (!u || u.bonus_paid) return;
    run('UPDATE users SET bonus_paid = 1 WHERE id = ?', userId);
    if (u.site_id) { notify(userId, 'welcome', { referralCode: '' }); return; } // a store's customer: your welcome gift doesn't apply
    if (config.fees.welcomeBonus > 0) {
      // Locked until enough referred friends have bought something (see src/gift.js); otherwise paid now.
      if (config.fees.welcomeReferrals > 0) run('UPDATE users SET gift_locked_kobo = ? WHERE id = ?', toKobo(config.fees.welcomeBonus), userId);
      else creditWallet(userId, toKobo(config.fees.welcomeBonus), { service: 'bonus', title: 'Welcome gift' });
    }
    // The referrer's bonus is paid later, once this friend has bought something (see src/gift.js).
    notify(userId, 'welcome', { referralCode: u.referral_code });
    tgAlert('newCustomers', `👋 New customer: ${u.name}`, [`${u.phone}${u.referred_by ? ' · referred by a customer' : ''}`], 'admin/users');
  });
}

/** The one-tap link in the verification email. Everything after "#" stays in the browser (never sent to servers). */
const verifyLink = (kind, id, code) => `${config.publicUrl}/#verify-link?k=${kind}.${encodeURIComponent(id)}&c=${code}`;

/** Emails a fresh verification code. In demo mode without a live mail provider, the code is also returned. */
async function sendVerification(user) {
  const code = issueCode(user.id, 'verify_email', 15);
  const sent = await mailVerifyCode(user.email, firstName(user.name), code, verifyLink('u', user.id, code));
  return { email: user.email, delivered: sent.delivered, ...(config.demoMode && !mailIsLive() ? { devCode: code } : {}) };
}

router.post('/signup', authLimit, async (req, res) => {
  if (!config.signupsOpen) throw new HttpError(403, 'New sign-ups are paused right now. Please try again later.', { code: 'SIGNUPS_CLOSED' });
  storeSignupCheck(req);
  const b = req.body || {};
  const name = cleanName(b.name);
  const email = String(b.email || '').trim().toLowerCase();
  const phone = normalizePhone(b.phone);
  const password = String(b.password || '');
  const refCode = storeId(req) ? '' : String(b.ref || '').trim().toUpperCase();

  if (name.length < 2 || name.length > 80 || !/\p{L}/u.test(name)) throw bad('Enter your name or a username (at least 2 letters).', 'name');
  if (!isEmail(email)) throw bad('Enter a valid email address.', 'email');
  if (!isPhone(phone)) throw bad('Enter a valid 11-digit Nigerian number.', 'phone');
  checkPassword(password);
  if (b.agree !== true) throw bad('Please accept the terms to continue.', 'agree');
  if (get('SELECT 1 FROM users WHERE email = ?', email)) throw new HttpError(409, 'This email is already registered.', { field: 'email' });
  if (get('SELECT 1 FROM users WHERE phone = ?', phone)) throw new HttpError(409, 'This number is already registered.', { field: 'phone' });
  const referrer = refCode ? get('SELECT id FROM users WHERE referral_code = ?', refCode) : null;
  if (refCode && !referrer) throw bad('This referral code doesn’t exist.', 'ref');

  const passHash = await hashSecret(password);
  const details = { name, email, phone, pass_hash: passHash, referrer_id: referrer?.id ?? null, site_id: storeId(req) };
  // Where the customer wants the code. The owner's email and emails invited as admins must prove the email itself
  // (admin rights come with the email), so they always get the code by email.
  const adminEmail = !details.site_id && (config.adminEmail && email === config.adminEmail) || !!get('SELECT 1 FROM admin_invites WHERE email = ?', email);
  const via = b.via === 'sms' && signupSmsOn() && !adminEmail ? 'sms' : 'email';

  if (!config.requireEmailVerification) {
    const id = createAccount(details);
    createSession(res, id, req);
    payBonuses(id);
    return res.status(201).json({ user: publicUser(getUser(id)), verification: null });
  }

  // Verification on: nothing is saved as an account yet. The details wait (for up to an hour) until the code is entered.
  purgePending();
  const token = randomToken(), pid = newId('p');
  tx(() => {
    run('DELETE FROM pending_signups WHERE email = ? OR phone = ?', email, phone); // an earlier unfinished try
    run(`INSERT INTO pending_signups (id, token_hash, name, email, phone, pass_hash, referrer_id, code_hash, code_expires_at, expires_at, created_at, via, site_id)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      pid, sha256(token), name, email, phone, passHash, details.referrer_id, '', now(), new Date(Date.now() + PENDING_TTL_MS).toISOString(), now(), via, details.site_id);
  });
  const verification = await sendPendingCode(get('SELECT * FROM pending_signups WHERE id = ?', pid));
  setNamedCookie(res, PENDING_COOKIE, token, PENDING_TTL_MS / 1000);
  res.status(201).json({ user: null, pending: true, verification });
});

/** Creates the real account (proven by the email or SMS code, or verification switched off). Returns the new user id.
 *  how = 'email' | 'sms': which one the code proved (the other stays unconfirmed). */
function createAccount(p, how = 'email') {
  const id = newId('u');
  tx(() => {
    if (get('SELECT 1 FROM users WHERE email = ?', p.email)) throw new HttpError(409, 'This email is already registered.', { field: 'email' });
    if (get('SELECT 1 FROM users WHERE phone = ?', p.phone)) throw new HttpError(409, 'This number is already registered.', { field: 'phone' });
    // Admin only for the owner (ADMIN_EMAIL) or an email the owner approved in Admin › Admins.
    // A store's customer is never an admin and never has a referrer (stores have no referral rewards).
    const site = p.site_id || null;
    const invited = !site && !!get('SELECT 1 FROM admin_invites WHERE email = ?', p.email);
    const role = !site && ((config.adminEmail && p.email === config.adminEmail) || invited) ? 'admin' : 'user';
    if (invited) run('DELETE FROM admin_invites WHERE email = ?', p.email);
    const referrer = !site && p.referrer_id && get('SELECT id FROM users WHERE id = ?', p.referrer_id) ? p.referrer_id : null;
    run(`INSERT INTO users (id, name, email, phone, pass_hash, role, referral_code, referred_by, account_number, created_at, email_verified_at, phone_verified_at, site_id)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      id, p.name, p.email, p.phone, p.pass_hash, role, uniqueReferralCode(p.name), referrer, uniqueAccountNumber(), now(), how === 'sms' ? null : now(), how === 'sms' ? now() : null, site);
  });
  return id;
}

/* ---------------- Pending sign-ups (waiting for the email code) ----------------
   The browser holds a random token in the mt_signup cookie. Only that browser can enter the code, resend it,
   or correct the email address. */
const PENDING_COOKIE = 'mt_signup', PENDING_TTL_MS = 60 * 60_000, CODE_TTL_MIN = 15, MAX_CODE_TRIES = 5, MAX_SENDS_PER_HOUR = 8;
const pendingCodeHash = (id, code) => sha256(`${id}:signup:${code}`);
function purgePending() { run('DELETE FROM pending_signups WHERE expires_at < ?', now()); }
setInterval(purgePending, 10 * 60_000).unref();

function loadPending(req) {
  const token = getCookie(req, PENDING_COOKIE);
  if (!token) return null;
  const p = get('SELECT * FROM pending_signups WHERE token_hash = ? AND expires_at > ? AND completed_at IS NULL', sha256(token), now());
  return p && (p.site_id ?? null) === storeId(req) ? p : null;
}
const recentSends = p => { const t = Date.now(); return JSON.parse(p.sends || '[]').filter(x => t - x < 3600_000); };
function checkSendCap(p) {
  if (recentSends(p).length >= MAX_SENDS_PER_HOUR) throw new HttpError(429, 'Too many codes requested. Try again in an hour.', { code: 'RATE_LIMIT' });
}
/* Sign-up codes by SMS: the shop pays for each, so at most SMS_PER_NUMBER a day to one number and
   config.signupSmsDaily a day in all (then the customer is asked to use email). */
const SMS_PER_NUMBER = 4;
export const signupSmsOn = () => config.signupSms && smsCodesReady();
function checkSmsCaps(phone, alt = 'Get your code by email instead.') {
  const day = new Date(Date.now() - 86_400_000).toISOString();
  run('DELETE FROM code_sms WHERE sent_at < ?', new Date(Date.now() - 3 * 86_400_000).toISOString());
  if (get('SELECT COUNT(*) AS n FROM code_sms WHERE phone = ? AND sent_at >= ?', phone, day).n >= SMS_PER_NUMBER)
    throw new HttpError(429, `Too many SMS codes sent to this number today. ${alt}`, { code: 'SMS_LIMIT' });
  if (get('SELECT COUNT(*) AS n FROM code_sms WHERE sent_at >= ?', day).n >= config.signupSmsDaily)
    throw new HttpError(429, `SMS codes are busy right now. ${alt}`, { code: 'SMS_LIMIT' });
}
/** Issues a fresh code for a pending sign-up (cancelling the old one) and sends it by email or SMS (p.via). */
async function sendPendingCode(p) {
  const bySms = p.via === 'sms';
  if (bySms) checkSmsCaps(p.phone);
  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
  run('UPDATE pending_signups SET code_hash = ?, code_expires_at = ?, attempts = 0, sends = ?, expires_at = ? WHERE id = ?',
    pendingCodeHash(p.id, code), new Date(Date.now() + CODE_TTL_MIN * 60_000).toISOString(),
    JSON.stringify([...recentSends(p), Date.now()]), new Date(Date.now() + PENDING_TTL_MS).toISOString(), p.id);
  if (bySms) {
    run('INSERT INTO code_sms (phone, sent_at) VALUES (?,?)', p.phone, now());
    let r;
    try { r = await sendCodeSms(p.phone, `${code} is your ${config.brand} code. It expires in ${CODE_TTL_MIN} minutes. Never share it with anyone, not even our staff.`); }
    catch (err) {
      console.error('[signup] SMS code failed:', err.message);
      throw new HttpError(502, 'We couldn’t send the SMS just now. Get your code by email instead.', { code: 'SMS_FAILED' });
    }
    return { via: 'sms', phone: maskPhone(p.phone), email: p.email, delivered: r.via !== 'demo', ...(r.via === 'demo' ? { devCode: code } : {}) };
  }
  const sent = await mailVerifyCode(p.email, firstName(p.name), code, verifyLink('p', p.id, code));
  return { via: 'email', email: p.email, phone: maskPhone(p.phone), delivered: sent.delivered, ...(config.demoMode && !mailIsLive() ? { devCode: code } : {}) };
}
function checkPendingCode(p, code) {
  if (Date.parse(p.code_expires_at) <= Date.now()) throw new HttpError(400, 'This code has expired. Request a new one.', { code: 'CODE_EXPIRED', field: 'code' });
  if (!/^\d{6}$/.test(code)) throw new HttpError(400, 'Enter the 6-digit code.', { code: 'BAD_CODE', field: 'code' });
  const a = Buffer.from(p.code_hash, 'hex'), b = Buffer.from(pendingCodeHash(p.id, code), 'hex');
  if (a.length === b.length && crypto.timingSafeEqual(a, b)) return;
  const attempts = p.attempts + 1;
  if (attempts >= MAX_CODE_TRIES) {
    run('UPDATE pending_signups SET attempts = ?, code_expires_at = ? WHERE id = ?', attempts, now(), p.id);
    throw new HttpError(400, 'Too many wrong codes. Request a new one.', { code: 'CODE_EXPIRED', field: 'code' });
  }
  run('UPDATE pending_signups SET attempts = ? WHERE id = ?', attempts, p.id);
  const left = MAX_CODE_TRIES - attempts;
  throw new HttpError(400, `That code isn’t right. ${left} attempt${left === 1 ? '' : 's'} left.`, { code: 'BAD_CODE', field: 'code' });
}
const signupExpired = () => new HttpError(401, 'Your sign-up has expired. Please fill in the form again.', { code: 'SIGNUP_EXPIRED' });

/** The sign-up waiting for a code in this browser (so the code screen survives a page reload). */
router.get('/signup/pending', (req, res) => {
  const p = loadPending(req);
  const token = !p && getCookie(req, PENDING_COOKIE);
  const done = token && get('SELECT * FROM pending_signups WHERE token_hash = ? AND completed_at IS NOT NULL', sha256(token)); // finished from the email link
  // This browser started the sign-up (it holds the sign-up cookie and set the password), so it is signed in too,
  // once, within 30 minutes of the link being used.
  let signedIn = false;
  if (done?.completed_user_id && Date.now() - Date.parse(done.completed_at) < 30 * 60_000 && getUser(done.completed_user_id)?.status === 'active') {
    createSession(res, done.completed_user_id, req);
    signedIn = true;
  }
  if (done) setNamedCookie(res, PENDING_COOKIE, '', 0);
  res.json({ pending: p ? { email: p.email, name: p.name, via: p.via || 'email', phone: maskPhone(p.phone) } : null, ...(done ? { completed: true, signedIn } : {}) });
});
/** "Start again": forget the waiting sign-up. */
router.post('/signup/cancel', (req, res) => {
  const p = loadPending(req);
  if (p) run('DELETE FROM pending_signups WHERE id = ?', p.id);
  setNamedCookie(res, PENDING_COOKIE, '', 0);
  res.json({ ok: true });
});

/* ---------------- Email verification ----------------
   Each endpoint first serves a sign-up waiting in this browser; otherwise a logged-in account that is still
   unverified (accounts made before sign-ups waited for the code, or marked unverified by an admin). */
const codeLimit = rateLimit({ name: 'code', windowMs: 15 * 60_000, max: 30 });

router.post('/verify', codeLimit, optionalAuth, (req, res) => {
  const p = loadPending(req);
  if (p) {
    checkPendingCode(p, String(req.body?.code || '').trim());
    const id = createAccount(p, p.via === 'sms' ? 'sms' : 'email');
    run('DELETE FROM pending_signups WHERE id = ?', p.id);
    createSession(res, id, req);
    setNamedCookie(res, PENDING_COOKIE, '', 0);
    payBonuses(id);
    return res.json({ user: publicUser(getUser(id)) });
  }
  if (!req.user) throw getCookie(req, PENDING_COOKIE) ? signupExpired() : new HttpError(401, 'Please log in to continue.', { code: 'AUTH' });
  if (isVerified(req.user) && (req.user.email_verified_at || req.user.phone_verified_at)) return res.json({ user: publicUser(req.user), already: true });
  consumeCode(req.user.id, 'verify_email', String(req.body?.code || '').trim());
  run('UPDATE users SET email_verified_at = ? WHERE id = ?', now(), req.user.id);
  payBonuses(req.user.id);
  res.json({ user: publicUser(getUser(req.user.id)) });
});

/**
 * One-tap "Verify my email" link from the email: #verify-link?k=p.<sign-up id>|u.<user id>&c=<code>.
 * Works in any browser (the email app's own browser too), so it doesn't rely on the sign-up cookie.
 * The code rules are the same as typing it (expiry, 5 wrong tries). The page posts this from JavaScript, so link
 * scanners that only open links can't use the code up.
 */
// A link from an older email (a newer code was sent since) or an expired one: say so plainly. Wrong tries still count.
const staleLink = err => (['BAD_CODE', 'CODE_EXPIRED'].includes(err?.code) ? new HttpError(400, 'This link has expired. Use the button in the newest email we sent, or enter the code.', { code: 'LINK_EXPIRED' }) : err);
router.post('/verify/link', codeLimit, optionalAuth, (req, res) => {
  const [kind, id] = String(req.body?.k || '').split('.');
  const code = String(req.body?.c || '').trim();
  const gone = () => new HttpError(400, 'This link has expired or was already used. Log in, or sign up again.', { code: 'LINK_EXPIRED' });
  if (kind === 'p' && id) {
    const p = get('SELECT * FROM pending_signups WHERE id = ? AND expires_at > ?', id, now());
    if (!p || (p.site_id ?? null) !== storeId(req)) throw gone();
    if (p.completed_at) throw new HttpError(400, 'Your email is already verified. Log in to continue.', { code: 'ALREADY' });
    try { checkPendingCode(p, code); } catch (err) { throw staleLink(err); }
    const uid = createAccount(p);
    run('UPDATE pending_signups SET completed_at = ?, completed_user_id = ? WHERE id = ?', now(), uid, p.id);
    createSession(res, uid, req);
    if (getCookie(req, PENDING_COOKIE)) setNamedCookie(res, PENDING_COOKIE, '', 0);
    payBonuses(uid);
    return res.json({ user: publicUser(getUser(uid)), signedIn: true });
  }
  if (kind === 'u' && id) {
    const u = getUser(id);
    if (!u || u.status !== 'active') throw gone();
    if (u.email_verified_at) return res.json({ already: true, signedIn: req.user?.id === u.id });
    try { consumeCode(u.id, 'verify_email', code); } catch (err) { throw staleLink(err); }
    run('UPDATE users SET email_verified_at = ? WHERE id = ?', now(), u.id);
    payBonuses(u.id);
    // Existing accounts aren't signed in by the link: only a browser already signed in to this account continues.
    return res.json({ signedIn: req.user?.id === u.id, ...(req.user?.id === u.id ? { user: publicUser(getUser(u.id)) } : {}) });
  }
  throw gone();
});

router.post('/verify/resend', codeLimit, optionalAuth, async (req, res) => {
  const p = loadPending(req);
  if (p) {
    const last = recentSends(p).at(-1) || 0;
    const wait = Math.ceil(60 - (Date.now() - last) / 1000);
    if (wait > 0) throw new HttpError(429, `Please wait ${wait}s before requesting another code.`, { code: 'RATE_LIMIT', extra: { wait } });
    checkSendCap(p);
    return res.json({ verification: await sendPendingCode(p) });
  }
  if (!req.user) throw getCookie(req, PENDING_COOKIE) ? signupExpired() : new HttpError(401, 'Please log in to continue.', { code: 'AUTH' });
  if (req.user.email_verified_at || req.user.phone_verified_at) return res.json({ already: true });
  const wait = Math.ceil(60 - secondsSinceLastCode(req.user.id, 'verify_email'));
  if (wait > 0) throw new HttpError(429, `Please wait ${wait}s before requesting another code.`, { code: 'RATE_LIMIT', extra: { wait } });
  if (codesInLastHour(req.user.id, 'verify_email') >= 6) throw new HttpError(429, 'Too many codes requested. Try again in an hour.', { code: 'RATE_LIMIT' });
  res.json({ verification: await sendVerification(req.user) });
});

/** Switch where the sign-up code goes (email ⇄ SMS) while waiting for it: a fresh code is sent there. */
router.post('/verify/channel', codeLimit, async (req, res) => {
  const p = loadPending(req);
  if (!p) throw getCookie(req, PENDING_COOKIE) ? signupExpired() : new HttpError(400, 'Nothing is waiting for a code.', { code: 'NO_SIGNUP' });
  const via = req.body?.via === 'sms' ? 'sms' : 'email';
  if (via === 'sms' && ((config.adminEmail && p.email === config.adminEmail) || get('SELECT 1 FROM admin_invites WHERE email = ?', p.email))) throw new HttpError(400, 'This email must be verified by email.', { code: 'EMAIL_ONLY' });
  if (via === 'sms' && !signupSmsOn()) throw new HttpError(400, 'Codes by SMS aren’t available right now. Use email.', { code: 'SMS_OFF' });
  const last = recentSends(p).at(-1) || 0;
  const wait = Math.ceil(30 - (Date.now() - last) / 1000); // switching is allowed sooner than a resend
  if (wait > 0) throw new HttpError(429, `Please wait ${wait}s before requesting another code.`, { code: 'RATE_LIMIT', extra: { wait } });
  checkSendCap(p);
  run('UPDATE pending_signups SET via = ? WHERE id = ?', via, p.id);
  res.json({ verification: await sendPendingCode({ ...p, via }) });
});

/* Confirm the email later: for customers who verified their account by SMS. Their email is unconfirmed, so it gets no
   receipts or reminders until they enter the code sent to it (or tap the link in that email). */
router.post('/email/confirm/send', codeLimit, requireAuth, async (req, res) => {
  if (req.user.email_verified_at) return res.json({ already: true });
  const wait = Math.ceil(60 - secondsSinceLastCode(req.user.id, 'verify_email'));
  if (wait > 0) throw new HttpError(429, `Please wait ${wait}s before requesting another code.`, { code: 'RATE_LIMIT', extra: { wait } });
  if (codesInLastHour(req.user.id, 'verify_email') >= 6) throw new HttpError(429, 'Too many codes requested. Try again in an hour.', { code: 'RATE_LIMIT' });
  res.json({ verification: await sendVerification(req.user) });
});
router.post('/email/confirm', codeLimit, requireAuth, (req, res) => {
  if (req.user.email_verified_at) return res.json({ already: true, user: publicUser(req.user) });
  consumeCode(req.user.id, 'verify_email', String(req.body?.code || '').trim());
  run('UPDATE users SET email_verified_at = ? WHERE id = ?', now(), req.user.id);
  payBonuses(req.user.id); // no-op if already paid
  res.json({ user: publicUser(getUser(req.user.id)) });
});

/** Fix a mistyped email while waiting for the code: the code is sent again to the new address. */
router.post('/verify/email', codeLimit, optionalAuth, async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  if (!isEmail(email)) throw bad('Enter a valid email address.', 'email');
  if (get('SELECT 1 FROM users WHERE email = ?', email)) throw new HttpError(409, 'This email is already registered.', { field: 'email' });
  const p = loadPending(req);
  if (p) {
    checkSendCap(p);
    tx(() => {
      run('DELETE FROM pending_signups WHERE email = ? AND id <> ?', email, p.id);
      run('UPDATE pending_signups SET email = ? WHERE id = ?', email, p.id);
    });
    run("UPDATE pending_signups SET via = 'email' WHERE id = ?", p.id);
    return res.json({ verification: await sendPendingCode({ ...p, email, via: 'email' }) });
  }
  if (!req.user) throw getCookie(req, PENDING_COOKIE) ? signupExpired() : new HttpError(401, 'Please log in to continue.', { code: 'AUTH' });
  if (req.user.email_verified_at) throw new HttpError(400, 'Your email is already verified. Change it in your profile instead.');
  // The owner's address grants owner rights, so it can only be reached through a fresh sign-up.
  if (config.adminEmail && email === config.adminEmail) throw new HttpError(409, 'This email is already registered.', { field: 'email' });
  if (codesInLastHour(req.user.id, 'verify_email') >= 6) throw new HttpError(429, 'Too many codes requested. Try again in an hour.', { code: 'RATE_LIMIT' });
  run('UPDATE users SET email = ? WHERE id = ?', email, req.user.id);
  res.json({ verification: await sendVerification(getUser(req.user.id)) });
});

/** Finds an account by email (any letter case) or phone number (any common Nigerian format). */
/** bola@gmail.com → bo••@gmail.com: enough for the customer to recognise, not enough for a stranger to read. */
const maskEmail = e => { const [u, d] = String(e).split('@'); return `${u.slice(0, 2)}${'•'.repeat(Math.max(1, Math.min(6, u.length - 2)))}@${d}`; };
function findAccount(raw) {
  const id = String(raw || '').trim();
  if (!id) return null;
  return id.includes('@')
    ? get('SELECT * FROM users WHERE email = ?', id.toLowerCase())
    : get('SELECT * FROM users WHERE phone = ?', normalizePhone(id));
}

/* Per-account protection against password guessing spread over many IP addresses:
   10 wrong passwords within 15 minutes lock that account's login for 15 minutes. */
const LOGIN_MAX_FAILS = 10, LOGIN_WINDOW_MS = 15 * 60_000;
const loginFails = new Map(); // userId -> { count, first, lockedUntil }
setInterval(() => { const t = Date.now(); for (const [k, v] of loginFails) if (v.first + LOGIN_WINDOW_MS < t && (v.lockedUntil || 0) < t) loginFails.delete(k); }, 60_000).unref();
export const clearLoginFails = userId => loginFails.delete(userId);

router.post('/login', authLimit, async (req, res) => {
  const id = String(req.body?.id || '').trim();
  const password = String(req.body?.password || '');
  if (!id) throw bad('Enter your email or phone number.', 'id');
  if (!password) throw bad('Enter your password.', 'password');
  const found = findAccount(id);
  const user = belongsHere(found, req) ? found : null; // an account from another store (or your main site) isn't found here
  const f = user && loginFails.get(user.id);
  if (f?.lockedUntil > Date.now()) {
    const mins = Math.ceil((f.lockedUntil - Date.now()) / 60000);
    throw new HttpError(429, `Too many wrong passwords for this account. Try again in ${mins} minute${mins === 1 ? '' : 's'}, or reset your password.`, { code: 'RATE_LIMIT' });
  }
  const ok = await verifySecret(password, user?.pass_hash); // runs even when user is missing (timing-safe)
  if (!user || !ok) {
    if (user) {
      const t = Date.now();
      const rec = f && f.first + LOGIN_WINDOW_MS > t ? f : { count: 0, first: t, lockedUntil: 0 };
      if (++rec.count >= LOGIN_MAX_FAILS) { rec.lockedUntil = t + LOGIN_WINDOW_MS; rec.count = 0; rec.first = t; }
      loginFails.set(user.id, rec);
    }
    throw new HttpError(401, 'Incorrect email/phone or password.', { field: 'password' });
  }
  loginFails.delete(user.id);
  if (user.status === 'deleted') throw new HttpError(401, 'Incorrect email/phone or password.');
  if (user.status !== 'active') throw new HttpError(403, 'This account has been suspended. Contact support.');
  createSession(res, user.id, req);
  afterLogin(user, req, 'password', res);
  res.json({ user: publicUser(getUser(user.id)) });
});

router.post('/logout', (req, res) => {
  destroySession(req, res);
  res.json({ ok: true });
});

router.post('/forgot', resetLimit, resetLookupCap, async (req, res) => {
  // Accepts the account email or phone number. The reset link always goes to the account's email.
  const id = String(req.body?.id ?? req.body?.email ?? '').trim();
  if (!isEmail(id.toLowerCase()) && !isPhone(normalizePhone(id))) throw bad('Enter your account email or phone number.', 'id');
  // The owner chose to tell customers plainly when no account matches (sign-up already says "already registered",
  // so this reveals nothing new). The rate limit above stops anyone from checking many emails or numbers.
  const byEmail = id.includes('@');
  const found = findAccount(id);
  const user = belongsHere(found, req) ? found : null;
  if (!user || user.status === 'deleted') {
    throw new HttpError(404, `We couldn’t find an account with this ${byEmail ? 'email address' : 'phone number'}. Check it for typos, or create a new account.`, { code: 'NO_ACCOUNT', field: 'id' });
  }
  if (user.status !== 'active') {
    throw new HttpError(403, 'This account is on hold, so its password can’t be reset here. Please contact support and we’ll help you.', { code: 'ACCOUNT_HOLD', field: 'id' });
  }
  const token = randomToken();
  const link = `${config.publicUrl}/#reset?token=${token}`;
  // An account verified by SMS whose email was never confirmed: the email may be a typo (someone else's inbox), so the
  // link goes by SMS to the verified phone instead. Otherwise that inbox could take the account over.
  if (!user.email_verified_at && user.phone_verified_at) {
    if (!smsCodesReady()) throw new HttpError(503, 'We can’t send your reset link right now. Please contact support and we’ll help you.', { code: 'SMS_FAILED' });
    checkSmsCaps(user.phone, 'Please try again tomorrow, or contact support.');
    run('INSERT INTO password_resets (token_hash, user_id, expires_at, via) VALUES (?,?,?,?)', sha256(token), user.id, new Date(Date.now() + 30 * 60_000).toISOString(), 'sms');
    run('INSERT INTO code_sms (phone, sent_at) VALUES (?,?)', user.phone, now());
    let r;
    try { r = await sendCodeSms(user.phone, `Reset your ${config.brand} password: ${link} (valid 30 minutes). Didn’t ask? Ignore this.`); }
    catch (err) { console.error('[reset] SMS failed:', err.message); throw new HttpError(502, 'We couldn’t send the SMS just now. Please try again in a minute, or contact support.', { code: 'SMS_FAILED' }); }
    const to = maskPhone(user.phone);
    return res.json({ ok: true, sentTo: to, message: `We’ve sent a reset link by SMS to ${to}. It’s valid for 30 minutes.`, ...(r.via === 'demo' ? { devResetLink: link } : {}) });
  }
  run('INSERT INTO password_resets (token_hash, user_id, expires_at) VALUES (?,?,?)', sha256(token), user.id, new Date(Date.now() + 30 * 60_000).toISOString());
  const sent = await mailResetLink(user.email, firstName(user.name), link);
  if (mailIsLive() && !sent.delivered) {
    throw new HttpError(502, 'We couldn’t send the email just now. Please try again in a minute, or contact support.', { code: 'MAIL_FAILED' });
  }
  const out = { ok: true, sentTo: maskEmail(user.email), message: `We’ve sent a reset link to ${maskEmail(user.email)}. It’s valid for 30 minutes. Check your spam folder if you don’t see it.` };
  if (config.demoMode && !mailIsLive()) out.devResetLink = link;
  res.json(out);
});

router.post('/reset', resetLimit, async (req, res) => {
  const token = String(req.body?.token || '');
  const password = String(req.body?.password || '');
  checkPassword(password);
  const row = get('SELECT * FROM password_resets WHERE token_hash = ? AND used = 0 AND expires_at > ?', sha256(token), now());
  if (!row) throw new HttpError(400, 'This reset link is invalid or has expired. Request a new one.', { code: 'BAD_TOKEN' });
  const hash = await hashSecret(password);
  // Only an emailed link proves the email (one sent by SMS proves the phone, which is already verified).
  const wasUnverified = row.via !== 'sms' && !getUser(row.user_id)?.email_verified_at;
  tx(() => {
    run('UPDATE users SET pass_hash = ? WHERE id = ?', hash, row.user_id);
    notify(row.user_id, 'passwordChanged', { reset: true });
    run('UPDATE password_resets SET used = 1 WHERE user_id = ?', row.user_id);
    // Opening the emailed link proves the customer owns the email, so it counts as verification.
    if (wasUnverified) run('UPDATE users SET email_verified_at = ? WHERE id = ?', now(), row.user_id);
  });
  if (wasUnverified) payBonuses(row.user_id);
  destroyAllSessions(row.user_id);
  loginFails.delete(row.user_id);
  res.json({ ok: true });
});

/* ---------------- Continue with Google ----------------
   Standard Google sign-in (OAuth 2.0 "authorization code" flow), done on the server, so no Google script runs on
   our pages. Google proves the customer owns the email, so:
     - an account with that email (or already linked to that Google account) is signed in;
     - a new customer only adds a phone number (#google-finish) and the account is created, email already verified.
   Off until GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are set. Redirect URI to register on Google:
   <PUBLIC_URL>/api/auth/google/callback */
export const googleOn = () => !!(config.google.clientId && config.google.clientSecret);
const G_STATE = 'mt_gstate', G_PENDING = 'mt_gsignup', G_PENDING_MS = 30 * 60_000;
const gRedirect = () => `${config.publicUrl}/api/auth/google/callback`;
let gFetch = (...a) => fetch(...a), gFake = false; // replaceable in tests
export const setGoogleFetch = fn => { gFake = !!fn; gFetch = fn || ((...a) => fetch(...a)); };
const goHash = (res, hash) => res.redirect(302, `/#${hash}`);
const gFail = (res, msg) => goHash(res, `login?gerr=${encodeURIComponent(msg)}`);

router.get('/google/start', authLimit, (req, res) => {
  if (!googleOn() || req.site) return gFail(res, 'Google sign-in is not available right now.');
  const state = randomToken();
  const ref = String(req.query.ref || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 20);
  setNamedCookie(res, G_STATE, `${state}.${ref}`, 10 * 60);
  const q = new URLSearchParams({ client_id: config.google.clientId, redirect_uri: gRedirect(), response_type: 'code', scope: 'openid email profile', state, prompt: 'select_account' });
  res.redirect(302, `https://accounts.google.com/o/oauth2/v2/auth?${q}`);
});

/** Swaps Google's one-time code for the customer's Google identity: { sub, email, name }. */
async function googleIdentity(code) {
  if (process.env.NODE_TEST_CONTEXT && !gFake) throw new Error('Blocked: tests must never call the real Google.');
  const r = await gFetch('https://oauth2.googleapis.com/token', {
    method: 'POST', signal: AbortSignal.timeout(15_000),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code, client_id: config.google.clientId, client_secret: config.google.clientSecret, redirect_uri: gRedirect(), grant_type: 'authorization_code' }).toString(),
  });
  const d = await r.json().catch(() => null);
  if (!r.ok || !d?.id_token) throw new Error(`Google token exchange failed (${r.status} ${d?.error || ''})`);
  // The token came straight from Google over HTTPS with our secret, so its contents can be trusted
  // (Google's guidance); we still check it is for our app, from Google, fresh, and the email is verified.
  const c = JSON.parse(Buffer.from(String(d.id_token).split('.')[1] || '', 'base64url').toString('utf8'));
  if (c.aud !== config.google.clientId || !['https://accounts.google.com', 'accounts.google.com'].includes(c.iss) || !(c.exp * 1000 > Date.now()) || !c.sub) throw new Error('Google token is not valid for this app');
  if (c.email_verified !== true || !isEmail(String(c.email || '').toLowerCase())) return { unverified: true };
  return { sub: String(c.sub), email: String(c.email).toLowerCase(), name: cleanName(c.name || `${c.given_name || ''} ${c.family_name || ''}`) || firstName(c.email.split('@')[0]) };
}

router.get('/google/callback', authLimit, async (req, res) => {
  const [state, ref = ''] = String(getCookie(req, G_STATE) || '').split('.');
  setNamedCookie(res, G_STATE, '', 0);
  if (!googleOn() || req.site) return gFail(res, 'Google sign-in is not available right now.');
  if (req.query.error) return gFail(res, req.query.error === 'access_denied' ? 'Google sign-in was cancelled.' : 'Google sign-in didn’t finish. Please try again.');
  // The state must match this browser's cookie, so nobody can sign you into their account with a forged link.
  const a = Buffer.from(String(req.query.state || '')), b = Buffer.from(state || '');
  if (!state || a.length !== b.length || !crypto.timingSafeEqual(a, b)) return gFail(res, 'That sign-in link expired. Please tap “Continue with Google” again.');
  let g;
  try { g = await googleIdentity(String(req.query.code || '')); }
  catch (err) { console.error('[google]', err.message); return gFail(res, 'We couldn’t reach Google just now. Please try again.'); }
  if (g.unverified) return gFail(res, 'Your Google email isn’t verified. Please use another way to sign in.');

  const user = get('SELECT * FROM users WHERE google_sub = ?', g.sub) || get('SELECT * FROM users WHERE email = ?', g.email);
  if (user?.site_id) return gFail(res, 'This email belongs to an account on an agent’s store. Log in on that store’s website.');
  if (user) {
    if (user.status === 'deleted') return gFail(res, 'This account was closed. Contact support if you’d like it back.');
    if (user.status !== 'active') return gFail(res, 'This account has been suspended. Contact support.');
    if (user.google_sub && user.google_sub !== g.sub) return gFail(res, 'This email is linked to a different Google account. Log in with your password.');
    // Verified by SMS, email never confirmed: the email may not be theirs, so Google can't open this account until
    // the owner confirms it (Profile › Confirm your email).
    if (!user.google_sub && !user.email_verified_at && user.phone_verified_at) return gFail(res, 'This account was set up with a phone number. Log in with your phone number and password, then confirm your email in Profile to use Google.');
    const wasUnverified = !user.email_verified_at;
    run('UPDATE users SET google_sub = ?, email_verified_at = COALESCE(email_verified_at, ?) WHERE id = ?', g.sub, now(), user.id);
    if (wasUnverified) payBonuses(user.id); // Google just proved the email
    createSession(res, user.id, req);
    afterLogin(user, req, 'google', res);
    return goHash(res, 'app');
  }
  if (!config.signupsOpen) return gFail(res, 'New sign-ups are paused right now. Please try again later.');
  // New customer: remember who Google says they are, then ask for their phone number.
  const token = randomToken();
  run('DELETE FROM google_pending WHERE expires_at < ? OR sub = ?', now(), g.sub);
  run('INSERT INTO google_pending (token_hash, sub, email, name, ref, expires_at) VALUES (?,?,?,?,?,?)',
    sha256(token), g.sub, g.email, g.name, ref || null, new Date(Date.now() + G_PENDING_MS).toISOString());
  setNamedCookie(res, G_PENDING, token, G_PENDING_MS / 1000);
  goHash(res, 'google-finish');
});

const loadGooglePending = req => {
  const t = getCookie(req, G_PENDING);
  return t ? get('SELECT * FROM google_pending WHERE token_hash = ? AND expires_at > ?', sha256(t), now()) : null;
};
router.get('/google/pending', (req, res) => {
  const p = loadGooglePending(req);
  res.json({ pending: p ? { name: p.name, email: p.email, ref: p.ref || '' } : null });
});
router.post('/google/finish', authLimit, async (req, res) => {
  const p = loadGooglePending(req);
  if (!p || req.site) throw new HttpError(401, 'Your Google sign-in expired. Please tap “Continue with Google” again.', { code: 'SIGNUP_EXPIRED' });
  if (!config.signupsOpen) throw new HttpError(403, 'New sign-ups are paused right now. Please try again later.', { code: 'SIGNUPS_CLOSED' });
  const phone = normalizePhone(req.body?.phone);
  if (!isPhone(phone)) throw bad('Enter a valid 11-digit Nigerian number.', 'phone');
  const refCode = String(req.body?.ref ?? p.ref ?? '').trim().toUpperCase();
  const referrer = refCode ? get('SELECT id FROM users WHERE referral_code = ?', refCode) : null;
  if (refCode && !referrer) throw bad('This referral code doesn’t exist.', 'ref');
  if (get('SELECT 1 FROM users WHERE phone = ?', phone)) throw new HttpError(409, 'This number is already registered. Log in with it instead.', { field: 'phone' });
  // No password yet (they sign in with Google). "Forgot password" lets them set one any time.
  const passHash = await hashSecret(randomToken());
  const id = createAccount({ name: p.name, email: p.email, phone, pass_hash: passHash, referrer_id: referrer?.id ?? null });
  run('UPDATE users SET google_sub = ? WHERE id = ?', p.sub, id);
  run('DELETE FROM google_pending WHERE token_hash = ?', p.token_hash);
  setNamedCookie(res, G_PENDING, '', 0);
  createSession(res, id, req);
  payBonuses(id);
  res.status(201).json({ user: publicUser(getUser(id)) });
});

export default router;
