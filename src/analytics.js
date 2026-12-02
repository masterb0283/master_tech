// Visitor analytics, kept on our own server (no Google Analytics, no cookies, no third parties).
// Each page view stores the page, where the visitor came from and the device type. Visitors are counted with a
// hash of IP + browser that changes every day, so nobody can be followed from one day to the next.
import crypto from 'node:crypto';
import { Router } from 'express';
import { all, get, run } from './db.js';
import { optionalAuth, rateLimit, sha256 } from './security.js';
import config from './config.js';
import { now } from './util.js';

const BOT = /bot|crawl|spider|slurp|preview|facebookexternalhit|whatsapp|headless|lighthouse|curl|wget|python|node-fetch|axios/i;
const KEEP_DAYS = 400;

function salt() {
  let s = get(`SELECT value FROM settings WHERE key = 'analyticsSalt'`)?.value;
  if (!s) { s = JSON.stringify(crypto.randomBytes(16).toString('hex')); run(`INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES ('analyticsSalt', ?, ?)`, s, now()); s = get(`SELECT value FROM settings WHERE key = 'analyticsSalt'`).value; }
  return s;
}
const deviceOf = ua => /ipad|tablet/i.test(ua) ? 'tablet' : /mobi|android|iphone/i.test(ua) ? 'mobile' : 'desktop';
const cleanPath = p => String(p || '/').split(/[?#]/)[0].replace(/[^a-z0-9/_-]/gi, '').slice(0, 60) || '/';
function refHost(ref) {
  try {
    const h = new URL(String(ref)).hostname.replace(/^www\./, '').replace(/^(m|l|lm)\./, '');
    const own = new URL(config.publicUrl).hostname.replace(/^www\./, '');
    return !h || h === own ? null : h.slice(0, 80);
  } catch { return null; }
}

let lastPrune = 0;
/** Records one page view. Bots and admin pages are ignored. */
export function recordView(req, { path, ref, entry } = {}) {
  const ua = String(req.get('user-agent') || '');
  if (!ua || BOT.test(ua)) return false;
  const p = cleanPath(path);
  if (p.startsWith('admin')) return false;
  const day = new Date().toISOString().slice(0, 10);
  const visitor = sha256(`${salt()}|${day}|${req.ip}|${ua}`).slice(0, 20);
  const signedIn = req.user ? 1 : 0;
  run('INSERT INTO page_views (day, path, visitor, referrer, device, signed_in, entry, created_at) VALUES (?,?,?,?,?,?,?,?)', day, p, visitor, entry ? refHost(ref) : null, deviceOf(ua), signedIn, entry ? 1 : 0, now());
  if (Date.now() - lastPrune > 6 * 3600_000) { lastPrune = Date.now(); run('DELETE FROM page_views WHERE day < ?', new Date(Date.now() - KEEP_DAYS * 86400_000).toISOString().slice(0, 10)); }
  return true;
}

/** POST /api/t { path, ref, entry }: called by the app on each screen change (entry = first page of the visit). */
export const trackRoutes = Router();
trackRoutes.post('/t', rateLimit({ name: 'track', windowMs: 60_000, max: 120 }), optionalAuth, (req, res) => {
  try { recordView(req, req.body || {}); } catch (err) { console.error('[analytics]', err.message); }
  res.status(204).end();
});

/** The admin report for the last `days` days. */
export function analyticsReport(days = 30) {
  days = Math.min(365, Math.max(1, Math.round(Number(days) || 30)));
  const from = new Date(Date.now() - (days - 1) * 86400_000).toISOString().slice(0, 10);
  const fromISO = from + 'T00:00:00.000Z';
  const byDay = Object.fromEntries(all('SELECT day, COUNT(*) AS views, COUNT(DISTINCT visitor) AS visitors FROM page_views WHERE day >= ? GROUP BY day', from).map(r => [r.day, r]));
  const signups = Object.fromEntries(all(`SELECT substr(created_at, 1, 10) AS day, COUNT(*) AS n FROM users WHERE created_at >= ? GROUP BY day`, fromISO).map(r => [r.day, r.n]));
  const series = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(Date.now() - i * 86400_000).toISOString().slice(0, 10);
    series.push({ day: d, views: byDay[d]?.views || 0, visitors: byDay[d]?.visitors || 0, signups: signups[d] || 0 });
  }
  const totals = get('SELECT COUNT(*) AS views, COUNT(DISTINCT day || visitor) AS visitors FROM page_views WHERE day >= ?', from);
  const signupTotal = series.reduce((s, x) => s + x.signups, 0);
  const buyers = get(`SELECT COUNT(DISTINCT t.user_id) AS n FROM transactions t JOIN users u ON u.id = t.user_id WHERE u.created_at >= ? AND t.direction = 'debit' AND t.status = 'success'`, fromISO).n;
  return {
    days, totals: { views: totals.views, visitors: totals.visitors, signups: signupTotal, newBuyers: buyers,
      signupRate: totals.visitors ? Math.round(signupTotal / totals.visitors * 1000) / 10 : 0 },
    series,
    pages: all('SELECT path, COUNT(*) AS views, COUNT(DISTINCT day || visitor) AS visitors FROM page_views WHERE day >= ? GROUP BY path ORDER BY views DESC LIMIT 12', from),
    referrers: all('SELECT referrer, COUNT(DISTINCT day || visitor) AS visitors FROM page_views WHERE day >= ? AND referrer IS NOT NULL GROUP BY referrer ORDER BY visitors DESC LIMIT 10', from),
    devices: all('SELECT device, COUNT(DISTINCT day || visitor) AS visitors FROM page_views WHERE day >= ? GROUP BY device ORDER BY visitors DESC', from),
    direct: get('SELECT COUNT(DISTINCT day || visitor) AS n FROM page_views WHERE day >= ? AND entry = 1 AND referrer IS NULL', from).n,
  };
}
