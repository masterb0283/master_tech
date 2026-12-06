// New-device sign-in alerts. Each browser gets a random, long-lived device cookie. When an account signs in from a
// device it hasn't used before, the customer is told (email + bell + phone), like their bank does.
// The first device an account ever uses is simply remembered (no alert), and so is the same browser coming back with a
// new cookie (see below).
import crypto from 'node:crypto';
import config from './config.js';
import { get, run } from './db.js';
import { notify } from './notify.js';
import { now } from './util.js';

const COOKIE = 'mt_dev';
const readCookie = req => (/(?:^|;\s*)mt_dev=([a-f0-9]{32})/.exec(req.headers.cookie || '') || [])[1] || null;
const hash = id => crypto.createHash('sha256').update(id).digest('hex');
export const describeDevice = ua => {
  const s = String(ua || '');
  const os = /iPhone|iPad/.test(s) ? 'iPhone/iPad' : /Android/.test(s) ? 'Android' : /Windows/.test(s) ? 'Windows' : /Mac OS/.test(s) ? 'Mac' : /Linux/.test(s) ? 'Linux' : 'Unknown device';
  const br = /Edg\//.test(s) ? 'Edge' : /OPR\//.test(s) ? 'Opera' : /Chrome\//.test(s) ? 'Chrome' : /Firefox\//.test(s) ? 'Firefox' : /Safari\//.test(s) ? 'Safari' : 'browser';
  return `${os} · ${br}`;
};

/** Call after any successful sign-in. method: 'password' | 'fingerprint'. Never throws. */
export function afterLogin(user, req, method = 'password', res = req.res) {
  try {
    let id = readCookie(req);
    if (!id) {
      id = crypto.randomBytes(16).toString('hex');
      res?.cookie?.(COOKIE, id, { httpOnly: true, sameSite: 'lax', secure: config.secureCookies, maxAge: 400 * 86_400_000, path: '/' });
    }
    const key = hash(user.id + ':' + id);
    const known = get('SELECT 1 FROM known_devices WHERE user_id = ? AND device_hash = ?', user.id, key);
    const any = get('SELECT 1 FROM known_devices WHERE user_id = ? LIMIT 1', user.id);
    const ua = String(req.get?.('user-agent') || '').slice(0, 200);
    if (known) { run('UPDATE known_devices SET last_seen = ?, ip = ? WHERE user_id = ? AND device_hash = ?', now(), req.ip || null, user.id, key); return; }
    run('INSERT INTO known_devices (user_id, device_hash, ua, ip, first_seen, last_seen) VALUES (?,?,?,?,?,?)', user.id, key, ua, req.ip || null, now(), now());
    // Same phone or computer, new cookie: the cookie is lost when the site moves to a new address, the browser data is
    // cleared, or the customer switches between the browser and the home-screen app. An identical browser signature
    // used on this account in the last 60 days counts as the same device, so they aren't warned about themselves.
    const sameBrowser = ua && get(`SELECT 1 FROM known_devices WHERE user_id = ? AND device_hash <> ? AND ua = ? AND last_seen > ? LIMIT 1`,
      user.id, key, ua, new Date(Date.now() - 60 * 86_400_000).toISOString());
    if (any && !sameBrowser) notify(user.id, 'newDevice', { device: describeDevice(ua), ip: req.ip || 'unknown', method });
  } catch (err) { console.error('[devices]', err.message); }
}
