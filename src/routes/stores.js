// Agents' own stores: "My Store" for the agent (on your main site), and Admin › Stores for you.
// The rules and the money are in src/sites.js.
import dns from 'node:dns/promises';
import { Router } from 'express';
import config from '../config.js';
import { all, get, run } from '../db.js';
import { requireAuth, requireVerified, requireAdmin, rateLimit } from '../security.js';
import { getUser } from '../ledger.js';
import { HttpError, bad, now, toNaira, maskPhone } from '../util.js';
import { inbox } from '../inbox.js';
import { audit } from '../audit.js';
import {
  SITE_SERVICES, MARKUP_KEYS, baseDomain, siteUrl, siteById, siteOfOwner, forgetSites, publicSite, slugProblem,
  createSite, updateSite, setLogo, payMonthlyFee, siteStats,
} from '../sites.js';
import { checkPin } from './services.js';

const router = Router();
const limit = rateLimit({ name: 'store', windowMs: 60_000, max: 60 });
const naira = k => `₦${toNaira(k).toLocaleString('en-NG')}`;

/** Everything the owner sees about their store. */
function ownerView(s) {
  if (!s) return null;
  return {
    ...publicSite(s), status: s.status, statusNote: s.status_note || null, markups: s.markups || {},
    monthlyFee: toNaira(s.monthly_fee_kobo || 0), paidUntil: s.paid_until, createdAt: s.created_at, approvedAt: s.approved_at,
    subdomain: `${s.slug}.${baseDomain()}`,
    domain: s.domain ? { name: s.domain, status: s.domain_status, target: s.domain_target || null } : null,
  };
}
const txnRow = t => ({
  id: t.id, ref: t.ref, title: t.title, service: t.service, total: toNaira(t.total_kobo), status: t.status, createdAt: t.created_at,
  customer: t.name || '', earning: t.earn == null ? null : toNaira(t.earn), earningStatus: t.earn_status || null,
});

/* ---------------- My Store (the agent) ---------------- */
router.get('/store', requireAuth, (req, res) => {
  const u = req.user, s = siteOfOwner(u.id);
  const c = config.sites;
  res.json({
    enabled: !!c.enabled && !u.site_id, isAgent: u.tier === 'agent', baseDomain: baseDomain(),
    fees: { setup: c.setupFee, monthly: c.monthlyFee }, maxMarkup: c.maxMarkup, holdHours: c.holdHours, services: SITE_SERVICES, markupKeys: MARKUP_KEYS,
    site: ownerView(s), stats: s ? siteStats(s) : null,
  });
});
router.get('/store/slug', requireAuth, limit, (req, res) => {
  const slug = String(req.query.slug || '').toLowerCase().trim();
  const problem = slugProblem(slug);
  res.json({ ok: !problem, problem, address: problem ? null : `${slug}.${baseDomain()}` });
});
router.post('/store', requireAuth, requireVerified, limit, async (req, res) => {
  if (req.user.site_id) throw new HttpError(403, 'Store customers can’t open a store.');
  await checkPin(req.user, req.body?.pin); // the setup fee comes out of the wallet
  const s = createSite(getUser(req.user.id), req.body || {});
  res.status(201).json({ site: ownerView(s), stats: siteStats(s) });
});
function myStore(req) {
  const s = siteOfOwner(req.user.id);
  if (!s) throw new HttpError(404, 'You don’t have a store yet.', { code: 'NO_STORE' });
  if (s.status === 'closed') throw new HttpError(403, 'This store is closed.', { code: 'STORE_CLOSED' });
  return s;
}
router.patch('/store', requireAuth, requireVerified, limit, (req, res) => {
  const s = myStore(req);
  const b = req.body || {};
  const pick = Object.fromEntries(['name', 'tagline', 'color', 'whatsapp', 'email', 'markups'].filter(k => b[k] !== undefined).map(k => [k, b[k]]));
  const out = updateSite(s, pick);
  res.json({ site: ownerView(out) });
});
router.post('/store/logo', requireAuth, requireVerified, limit, (req, res) => {
  const s = myStore(req);
  setLogo(s, req.body?.logo === null ? null : req.body?.logo);
  res.json({ site: ownerView(siteById(s.id)) });
});
router.post('/store/pay-fee', requireAuth, requireVerified, limit, async (req, res) => {
  const s = myStore(req);
  await checkPin(req.user, req.body?.pin);
  payMonthlyFee(s);
  res.json({ site: ownerView(siteById(s.id)) });
});
router.get('/store/customers', requireAuth, (req, res) => {
  const s = myStore(req);
  const q = String(req.query.q || '').trim().toLowerCase().slice(0, 60);
  const like = `%${q.replace(/[%_]/g, '')}%`;
  const rows = all(`SELECT u.id, u.name, u.phone, u.created_at, u.status,
      (SELECT COUNT(*) FROM transactions t WHERE t.user_id = u.id AND t.direction = 'debit' AND t.status = 'success') AS orders,
      (SELECT COALESCE(SUM(t.total_kobo),0) FROM transactions t WHERE t.user_id = u.id AND t.direction = 'debit' AND t.status = 'success') AS spent,
      (SELECT MAX(t.created_at) FROM transactions t WHERE t.user_id = u.id) AS last_at
    FROM users u WHERE u.site_id = ? ${q ? 'AND (LOWER(u.name) LIKE ? OR u.phone LIKE ?)' : ''} ORDER BY u.created_at DESC LIMIT 200`, ...(q ? [s.id, like, like] : [s.id]));
  res.json({ customers: rows.map(r => ({ name: r.name, phone: maskPhone(r.phone), joined: r.created_at, orders: r.orders, spent: toNaira(r.spent), lastActive: r.last_at, active: r.status === 'active' })) });
});
router.get('/store/sales', requireAuth, (req, res) => {
  const s = myStore(req);
  const rows = all(`SELECT t.*, u.name, e.amount_kobo AS earn, e.status AS earn_status FROM transactions t JOIN users u ON u.id = t.user_id
    LEFT JOIN site_earnings e ON e.txn_id = t.id AND e.kind = 'sale'
    WHERE t.site_id = ? AND t.direction = 'debit' ORDER BY t.created_at DESC LIMIT 100`, s.id);
  res.json({ sales: rows.map(txnRow) });
});

/* ---------- Your own domain (Stage 4) ----------
   1. The agent asks for a domain (e.g. adadata.com). 2. You add it in Railway (Settings › Networking › Custom domain),
   which gives a CNAME target, and paste that target in Admin › Stores. 3. The agent adds the CNAME at their domain
   seller. 4. "Check" confirms the domain points here and answers, and switches the store to it. */
const DOMAIN = /^(?=.{4,253}$)(?:(?!-)[a-z0-9-]{1,63}(?<!-)\.)+[a-z]{2,24}$/;
function cleanDomain(v) {
  const d = String(v || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/\.$/, '');
  if (!DOMAIN.test(d)) throw bad('Enter a domain like adadata.com or shop.adadata.com.', 'domain');
  const base = baseDomain();
  if (base && (d === base || d.endsWith('.' + base))) throw bad(`That’s our address. Your free one is already ${'<slug>.' + base}.`, 'domain');
  if (/(^|\.)(railway\.app|up\.railway\.app|paystack\.(com|co)|localhost)$/.test(d)) throw bad('Use a domain you own.', 'domain');
  return d;
}
router.post('/store/domain', requireAuth, requireVerified, limit, (req, res) => {
  const s = myStore(req);
  const d = cleanDomain(req.body?.domain);
  if (get('SELECT 1 AS x FROM sites WHERE domain = ? AND id <> ?', d, s.id)) throw new HttpError(409, 'That domain is already used by another store.', { field: 'domain' });
  run(`UPDATE sites SET domain = ?, domain_status = 'requested', domain_target = NULL, updated_at = ? WHERE id = ?`, d, now(), s.id);
  forgetSites();
  import('../telegram.js').then(m => m.tgAlert('deposits', `🌐 Store domain requested: ${d}`, [`${s.name} (${s.slug})`, 'Add it in Railway, then paste the target in Admin › Stores.'], 'admin/stores')).catch(() => {});
  res.json({ site: ownerView(siteById(s.id)) });
});
router.delete('/store/domain', requireAuth, requireVerified, limit, (req, res) => {
  const s = myStore(req);
  run(`UPDATE sites SET domain = NULL, domain_status = 'none', domain_target = NULL, updated_at = ? WHERE id = ?`, now(), s.id);
  forgetSites();
  res.json({ site: ownerView(siteById(s.id)) });
});
/** Does the domain point at us, and does it answer as this app? */
export async function checkDomain(s, { fetchImpl = fetch } = {}) {
  if (!s.domain || !s.domain_target) return { ok: false, reason: 'Waiting for the admin to set up this domain.' };
  const want = s.domain_target.toLowerCase().replace(/\.$/, '');
  let points = false;
  try { points = (await dns.resolveCname(s.domain)).some(c => c.toLowerCase().replace(/\.$/, '') === want); } catch { /* no CNAME: an apex domain */ }
  if (!points) {
    try {
      const [a, b] = await Promise.all([dns.resolve4(s.domain), dns.resolve4(want)]);
      points = a.length > 0 && a.every(ip => b.includes(ip));
    } catch { points = false; }
  }
  if (!points) return { ok: false, reason: `The domain doesn’t point to ${want} yet. Changes can take up to a few hours.` };
  try {
    const r = await fetchImpl(`https://${s.domain}/api/health`, { signal: AbortSignal.timeout(8000), redirect: 'error' });
    const j = await r.json().catch(() => null);
    if (!r.ok || !j?.ok) return { ok: false, reason: 'The domain points here but its secure (https) certificate isn’t ready yet. Try again in a few minutes.' };
  } catch { return { ok: false, reason: 'The domain points here but its secure (https) certificate isn’t ready yet. Try again in a few minutes.' }; }
  run(`UPDATE sites SET domain_status = 'active', updated_at = ? WHERE id = ?`, now(), s.id);
  forgetSites();
  inbox(s.owner_id, { title: 'Your domain is live', body: `${s.name} now opens at https://${s.domain}.`, link: 'app/store', kind: 'deposit' });
  return { ok: true };
}
const domainLimit = rateLimit({ name: 'store-domain', windowMs: 10 * 60_000, max: 10 });
router.post('/store/domain/check', requireAuth, domainLimit, async (req, res) => {
  const s = myStore(req);
  if (s.domain_status === 'active') return res.json({ ok: true, site: ownerView(s) });
  const r = await checkDomain(s);
  res.json({ ...r, site: ownerView(siteById(s.id)) });
});

/* ---------------- Admin › Stores ---------------- */
export const adminStoreRoutes = Router();
adminStoreRoutes.use('/stores', requireAdmin);
function adminRow(s) {
  const owner = getUser(s.owner_id);
  const st = siteStats(s);
  return {
    ...ownerView(s), owner: owner ? { id: owner.id, name: owner.name, phone: owner.phone, email: owner.email, tier: owner.tier, status: owner.status } : null,
    setupFee: toNaira(s.setup_fee_kobo || 0), limits: s.limits || {}, stats: st,
    customerBalances: toNaira(get('SELECT COALESCE(SUM(wallet_kobo),0) AS k FROM users WHERE site_id = ?', s.id).k),
  };
}
adminStoreRoutes.get('/stores', (req, res) => {
  const rows = all(`SELECT id FROM sites ORDER BY CASE status WHEN 'pending' THEN 0 WHEN 'active' THEN 1 WHEN 'suspended' THEN 2 ELSE 3 END, created_at DESC LIMIT 500`);
  const sites = rows.map(r => adminRow(siteById(r.id)));
  res.json({ stores: sites, settings: config.sites, baseDomain: baseDomain() });
});
adminStoreRoutes.get('/stores/:id/sales', (req, res) => {
  const s = siteById(req.params.id);
  if (!s) throw new HttpError(404, 'Store not found.');
  const rows = all(`SELECT t.*, u.name, e.amount_kobo AS earn, e.status AS earn_status FROM transactions t JOIN users u ON u.id = t.user_id
    LEFT JOIN site_earnings e ON e.txn_id = t.id AND e.kind = 'sale' WHERE t.site_id = ? AND t.direction = 'debit' ORDER BY t.created_at DESC LIMIT 100`, s.id);
  res.json({ sales: rows.map(txnRow) });
});
const ACTIONS = { approve: ['pending'], suspend: ['active', 'pending'], resume: ['suspended'], close: ['pending', 'active', 'suspended'] };
adminStoreRoutes.post('/stores/:id/status', (req, res) => {
  const s = siteById(req.params.id);
  if (!s) throw new HttpError(404, 'Store not found.');
  const action = String(req.body?.action || '');
  if (!ACTIONS[action]) throw bad('Unknown action.', 'action');
  if (!ACTIONS[action].includes(s.status)) throw new HttpError(409, `This store is ${s.status}, so it can’t be ${action === 'approve' ? 'approved' : action + 'd'}.`);
  const note = String(req.body?.note || '').replace(/[<>]/g, '').trim().slice(0, 200) || null;
  const to = { approve: 'active', suspend: 'suspended', resume: 'active', close: 'closed' }[action];
  run(`UPDATE sites SET status = ?, status_note = ?, approved_at = CASE WHEN ? = 'approve' THEN ? ELSE approved_at END, updated_at = ? WHERE id = ?`,
    to, action === 'suspend' ? note || 'admin' : action === 'close' ? note : null, action, now(), now(), s.id);
  // The month starts when the store opens, not when it was asked for (the setup fee covers the first month).
  if (action === 'approve') run('UPDATE sites SET paid_until = ? WHERE id = ? AND (paid_until IS NULL OR paid_until < ?)', new Date(Date.now() + 30 * 86_400_000).toISOString(), s.id, new Date(Date.now() + 30 * 86_400_000).toISOString());
  forgetSites();
  const msg = {
    approve: ['Your store is open', `${s.name} is approved and open at ${siteUrl(s)}. Share the link with your customers.`],
    suspend: ['Your store is paused', `${s.name} has been paused by our team.${note ? ' Reason: ' + note : ''} Contact support if you have questions.`],
    resume: ['Your store is open again', `${s.name} is open again.`],
    close: ['Your store is closed', `${s.name} has been closed.${note ? ' ' + note : ''}`],
  }[action];
  inbox(s.owner_id, { title: msg[0], body: msg[1], link: 'app/store', kind: 'deposit' });
  try { audit(req, `store.${action}`, s.id, { name: s.name, note }); } catch { /* the audit log never blocks */ }
  res.json({ store: adminRow(siteById(s.id)) });
});
adminStoreRoutes.patch('/stores/:id', (req, res) => {
  const s = siteById(req.params.id);
  if (!s) throw new HttpError(404, 'Store not found.');
  const b = req.body || {};
  if (b.monthlyFee !== undefined) {
    const v = Number(b.monthlyFee);
    if (!(Number.isFinite(v) && v >= 0 && v <= 1_000_000)) throw bad('Enter ₦0 to ₦1,000,000.', 'monthlyFee');
    run('UPDATE sites SET monthly_fee_kobo = ?, updated_at = ? WHERE id = ?', Math.round(v * 100), now(), s.id);
  }
  if (b.limits !== undefined) {
    const lim = {};
    for (const k of ['customerDailyFunding', 'storeDailyFunding']) {
      if (b.limits?.[k] === undefined || b.limits[k] === '' || b.limits[k] === null) continue;
      const v = Number(b.limits[k]);
      if (!(Number.isFinite(v) && v >= 0 && v <= 100_000_000)) throw bad('Enter an amount in naira (0 = the default).', `limits.${k}`);
      if (v > 0) lim[k] = Math.round(v);
    }
    run('UPDATE sites SET limits = ?, updated_at = ? WHERE id = ?', JSON.stringify(lim), now(), s.id);
  }
  if (b.addDays !== undefined) { // free months, or a correction
    const d = Math.round(Number(b.addDays));
    if (!(Number.isFinite(d) && d >= -365 && d <= 365 && d !== 0)) throw bad('Enter −365 to 365 days.', 'addDays');
    const from = Math.max(Date.now(), Date.parse(s.paid_until || 0) || 0);
    run('UPDATE sites SET paid_until = ?, updated_at = ? WHERE id = ?', new Date(from + d * 86_400_000).toISOString(), now(), s.id);
  }
  forgetSites();
  try { audit(req, 'store.edit', s.id, { name: s.name, changes: b }); } catch { /* never blocks */ }
  res.json({ store: adminRow(siteById(s.id)) });
});
adminStoreRoutes.post('/stores/:id/domain', (req, res) => {
  const s = siteById(req.params.id);
  if (!s?.domain) throw new HttpError(404, 'This store hasn’t asked for a domain.');
  if (req.body?.action === 'reject') {
    run(`UPDATE sites SET domain = NULL, domain_status = 'none', domain_target = NULL, updated_at = ? WHERE id = ?`, now(), s.id);
    forgetSites();
    inbox(s.owner_id, { title: 'Domain not added', body: `We couldn’t add ${s.domain} to your store.${req.body?.note ? ' ' + String(req.body.note).slice(0, 200) : ''}`, link: 'app/store', kind: 'deposit' });
    return res.json({ store: adminRow(siteById(s.id)) });
  }
  const target = String(req.body?.target || '').trim().toLowerCase().replace(/\.$/, '');
  if (!DOMAIN.test(target)) throw bad('Paste the CNAME target Railway shows, e.g. abc123.up.railway.app.', 'target');
  run(`UPDATE sites SET domain_status = 'waiting', domain_target = ?, updated_at = ? WHERE id = ?`, target, now(), s.id);
  forgetSites();
  inbox(s.owner_id, { title: 'Point your domain to us', body: `At your domain seller, add a CNAME record for ${s.domain} pointing to ${target}. Then tap “Check domain” on Own a VTU website.`, link: 'app/store', kind: 'deposit' });
  res.json({ store: adminRow(siteById(s.id)) });
});
adminStoreRoutes.post('/stores/:id/domain/check', async (req, res) => {
  const s = siteById(req.params.id);
  if (!s?.domain) throw new HttpError(404, 'This store hasn’t asked for a domain.');
  const r = s.domain_status === 'active' ? { ok: true } : await checkDomain(s);
  res.json({ ...r, store: adminRow(siteById(s.id)) });
});

export default router;
