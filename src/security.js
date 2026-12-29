import crypto from 'node:crypto';
import { promisify } from 'node:util';
import config from './config.js';
import { get, run } from './db.js';
import { HttpError, now } from './util.js';

const scrypt = promisify(crypto.scrypt);
const SCRYPT = { N: 16384, r: 8, p: 1 };

/* ---------------- Secret hashing (passwords & PINs) ---------------- */
export async function hashSecret(secret) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(String(secret), salt, 32, SCRYPT);
  return `s1$${salt.toString('hex')}$${key.toString('hex')}`;
}
const DUMMY_HASH = 's1$' + '0'.repeat(32) + '$' + '0'.repeat(64);
export async function verifySecret(secret, stored) {
  const [, saltHex, keyHex] = String(stored || DUMMY_HASH).split('$');
  if (!saltHex || !keyHex) return false;
  const key = await scrypt(String(secret), Buffer.from(saltHex, 'hex'), 32, SCRYPT);
  const expected = Buffer.from(keyHex, 'hex');
  return stored != null && expected.length === key.length && crypto.timingSafeEqual(expected, key);
}

export const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');
export const randomToken = () => crypto.randomBytes(32).toString('base64url');

/* ---------------- Cookies & sessions ---------------- */
const COOKIE = 'mt_session';

function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
export function setNamedCookie(res, name, value, maxAgeSec) {
  const parts = [`${name}=${encodeURIComponent(value)}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAgeSec}`];
  if (config.secureCookies) parts.push('Secure');
  res.append('Set-Cookie', parts.join('; '));
}
export const getCookie = (req, name) => parseCookies(req.headers.cookie)[name];
const setCookie = (res, value, maxAgeSec) => setNamedCookie(res, COOKIE, value, maxAgeSec);

export function createSession(res, userId, req = null) {
  const token = randomToken();
  const expires = new Date(Date.now() + config.sessionDays * 86400_000);
  run('INSERT INTO sessions (token_hash, user_id, expires_at, created_at, ip, user_agent) VALUES (?,?,?,?,?,?)',
    sha256(token), userId, expires.toISOString(), now(), req?.ip ?? null, String(req?.get?.('user-agent') || '').slice(0, 200) || null);
  run('UPDATE users SET last_login = ? WHERE id = ?', now(), userId);
  setCookie(res, token, config.sessionDays * 86400);
}
export function destroySession(req, res) {
  const token = parseCookies(req.headers.cookie)[COOKIE];
  if (token) run('DELETE FROM sessions WHERE token_hash = ?', sha256(token));
  setCookie(res, '', 0);
}
export function destroyAllSessions(userId) {
  run('DELETE FROM sessions WHERE user_id = ?', userId);
}

/** The store this request is on (its id), or null on your main site. */
export const siteIdOf = req => (req?.site && !req.site.missing ? req.site.id : null);

function loadUser(req, res) {
  const token = parseCookies(req.headers.cookie)[COOKIE];
  if (!token) return null;
  const hash = sha256(token);
  const row = get(`SELECT u.*, s.expires_at AS session_expires_at, s.admin_until AS session_admin_until FROM sessions s JOIN users u ON u.id = s.user_id
                   WHERE s.token_hash = ? AND s.expires_at > ?`, hash, now());
  if (!row || row.status !== 'active') return null;
  // A store's customers sign in only on that store, everyone else only on your main site.
  if ((row.site_id ?? null) !== siteIdOf(req)) return null;
  req.session = { hash, adminUntil: row.session_admin_until };
  delete row.session_admin_until;
  // Sliding sessions: anyone who keeps using the app stays signed in. Once less than half of the
  // session lifetime is left, push the expiry forward again and refresh the cookie.
  const lifeMs = config.sessionDays * 86400_000;
  if (res && new Date(row.session_expires_at).getTime() - Date.now() < lifeMs / 2) {
    run('UPDATE sessions SET expires_at = ? WHERE token_hash = ?', new Date(Date.now() + lifeMs).toISOString(), hash);
    setCookie(res, token, config.sessionDays * 86400);
  }
  delete row.session_expires_at;
  return row;
}

export function optionalAuth(req, res, next) { req.user = loadUser(req, res); next(); }
export function requireAuth(req, res, next) {
  req.user = loadUser(req, res);
  if (!req.user) return next(new HttpError(401, 'Please log in to continue.', { code: 'AUTH' }));
  next();
}
export const isVerified = u => !!(u?.email_verified_at || u?.phone_verified_at) || !config.requireEmailVerification;
/** The store owner is the account whose email matches ADMIN_EMAIL. Only the owner can approve admins. */
export const isOwner = u => !!config.adminEmail && u?.email === config.adminEmail;
export function requireOwner(req, _res, next) {
  if (!isOwner(req.user)) return next(new HttpError(403, `Only the store owner can manage admins.`, { code: 'OWNER_ONLY' }));
  next();
}

/** Blocks money-moving actions until the account's email is verified. */
export function requireVerified(req, _res, next) {
  if (!isVerified(req.user)) return next(new HttpError(403, 'Verify your email address to continue.', { code: 'UNVERIFIED' }));
  next();
}

/** Admin requests may be limited to known IP addresses with ADMIN_IPS (comma-separated). */
export function adminIpAllowed(req) {
  return !config.adminIps.length || config.adminIps.includes(req.ip) || config.adminIps.includes(String(req.ip).replace(/^::ffff:/, ''));
}

/**
 * Admin panel guard. An admin must:
 *  1. be logged in with role "admin", active and email-verified,
 *  2. come from an allowed IP (if ADMIN_IPS is set),
 *  3. have unlocked the admin panel in this session (password + emailed code), within the last
 *     ADMIN_SESSION_MINUTES of activity. Each admin request extends the unlock window.
 */
export function requireAdmin(req, res, next) {
  req.user = loadUser(req, res);
  if (!req.user) return next(new HttpError(401, 'Please log in to continue.', { code: 'AUTH' }));
  if (req.user.role !== 'admin') return next(new HttpError(403, 'Admin access only.', { code: 'FORBIDDEN' }));
  if (!adminIpAllowed(req)) return next(new HttpError(403, 'Admin access is not allowed from this network.', { code: 'FORBIDDEN' }));
  if (!isVerified(req.user)) return next(new HttpError(403, 'Verify your email address to use the admin panel.', { code: 'UNVERIFIED' }));
  const until = req.session?.adminUntil ? Date.parse(req.session.adminUntil) : 0;
  if (!(until > Date.now())) return next(new HttpError(403, 'Unlock the admin panel to continue.', { code: 'ADMIN_LOCKED' }));
  const newUntil = new Date(Date.now() + config.adminSessionMinutes * 60_000).toISOString();
  run('UPDATE sessions SET admin_until = ? WHERE token_hash = ?', newUntil, req.session.hash);
  res.set('Cache-Control', 'no-store');
  res.set('X-Admin-Until', newUntil);
  next();
}
export function unlockAdmin(req) {
  const until = new Date(Date.now() + config.adminSessionMinutes * 60_000).toISOString();
  run('UPDATE sessions SET admin_until = ? WHERE token_hash = ?', until, req.session.hash);
  return until;
}
export function lockAdmin(req) {
  if (req.session?.hash) run('UPDATE sessions SET admin_until = NULL WHERE token_hash = ?', req.session.hash);
}

/* ---------------- CSRF guard ----------------
   Every state-changing API call must carry a custom header. Browsers can't send custom
   headers cross-site without a CORS preflight (which this server never approves). */
export function csrfGuard(req, _res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method) || req.path.startsWith('/webhooks/')) return next();
  if (req.get('X-MT-Client') !== 'web') return next(new HttpError(403, 'Request blocked.', { code: 'CSRF' }));
  next();
}

/* ---------------- Rate limiting (in-memory, per IP) ---------------- */
/** perIp: false counts every visitor together: a site-wide cap that still holds if visitor addresses can't be told apart. */
export function rateLimit({ windowMs, max, name, perIp = true }) {
  const hits = new Map();
  setInterval(() => { const t = Date.now(); for (const [k, v] of hits) if (v.reset < t) hits.delete(k); }, windowMs).unref();
  return (req, _res, next) => {
    const key = perIp ? `${name}:${req.ip}` : name;
    const t = Date.now();
    let h = hits.get(key);
    if (!h || h.reset < t) { h = { count: 0, reset: t + windowMs }; hits.set(key, h); }
    if (++h.count > max) {
      const mins = Math.ceil((h.reset - t) / 60000);
      return next(new HttpError(429, `Too many attempts. Try again in ${mins} minute${mins === 1 ? '' : 's'}.`, { code: 'RATE_LIMIT' }));
    }
    next();
  };
}

/* ---------------- Security headers ---------------- */
export function securityHeaders(_req, res, next) {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    'Content-Security-Policy': [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline' https://cdnjs.cloudflare.com https://fonts.googleapis.com",
      "font-src 'self' data: https://cdnjs.cloudflare.com https://fonts.gstatic.com",
      "img-src 'self' data: https://gsubz.com",
      "connect-src 'self'",
      "frame-ancestors 'none'",
      "base-uri 'self'",
      "form-action 'self'",
    ].join('; '),
  });
  if (config.secureCookies) res.set('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
  next();
}
