// Agents' own stores ("white label"): an agent runs a branded site on this platform, at <slug>.<your domain> or on
// their own domain, with their own name, logo, colour, support contacts and prices.
//
// How the money works:
//  - A customer who signs up on a store belongs to it (users.site_id) and can only log in there.
//  - They pay the store's price: your normal price, plus or minus the store's markup for that service, never below
//    what the store owner would pay for the same thing as an agent (their "cost").
//  - The owner earns the difference on every successful order. It is held for config.sites.holdHours (refunds and
//    chargebacks come back out of it), then paid into the owner's wallet, where it can be withdrawn.
//  - Store customers fund through your Paystack as usual. Bonuses, cashback, referral rewards, deals, promo codes and
//    points are yours, so they are off on stores (an agent could otherwise farm them with fake customers).
//  - Stores pay a setup fee and a monthly fee from the owner's wallet; unpaid stores are paused after a grace period.
import config, { brandScope } from './config.js';
import { all, get, run, tx } from './db.js';
import { creditWallet, debitWallet, getUser } from './ledger.js';
import { inbox } from './inbox.js';
import { tgAlert } from './telegram.js';
import { HttpError, bad, newId, now, toNaira } from './util.js';

/** What store customers can buy (the services with simple, per-item prices). */
export const SITE_SERVICES = ['data', 'airtime', 'electricity', 'cable', 'exam', 'internet'];
/** What an owner can price: a % on each service, and a flat ₦ added to the electricity fee. */
export const MARKUP_KEYS = ['data', 'airtime', 'cable', 'exam', 'internet'];
const RESERVED = new Set(['www', 'api', 'app', 'admin', 'mail', 'email', 'smtp', 'ftp', 'static', 'cdn', 'assets', 'help', 'support', 'blog', 'status',
  'dev', 'test', 'staging', 'beta', 'store', 'stores', 'shop', 'pay', 'payments', 'paystack', 'master', 'mastervtu', 'vtu', 'login', 'signup', 'account',
  'secure', 'billing', 'docs', 'webhook', 'webhooks', 'ns1', 'ns2', 'm', 'wap', 'portal', 'official', 'customer', 'care']);

const naira = k => `₦${toNaira(k).toLocaleString('en-NG')}`;

/** Your own domain (e.g. "mastervtu.com"): stores live at <slug>.<baseDomain>. */
export function baseDomain() {
  if (config.sites.baseDomain) return config.sites.baseDomain.toLowerCase();
  try { return new URL(config.mainUrl).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; }
}
export const siteUrl = s => (s.domain && s.domain_status === 'active' ? `https://${s.domain}` : `${new URL(config.mainUrl).protocol}//${s.slug}.${baseDomain()}${(() => { try { const p = new URL(config.mainUrl).port; return p ? ':' + p : ''; } catch { return ''; } })()}`);
/** The address emails and payment pages should send this customer back to: their store, or the main site. */
export function urlForUser(user) {
  const s = user?.site_id ? siteById(user.site_id) : null;
  return s && !s.missing ? siteUrl(s) : config.mainUrl;
}

/* ---------- Lookups (cached briefly: every request on a store asks) ---------- */
let cache = new Map(), cacheAt = 0;
const fresh = () => { if (Date.now() - cacheAt > 30_000) { cache = new Map(); cacheAt = Date.now(); } };
export function forgetSites() { cache = new Map(); cacheAt = 0; }
const COLS = 'id, owner_id, slug, domain, domain_status, domain_target, name, tagline, color, logo_mime, logo_at, whatsapp, email, markups, status, status_note, setup_fee_kobo, monthly_fee_kobo, paid_until, limits, created_at, approved_at, updated_at';
function load(sql, ...args) {
  const r = get(`SELECT ${COLS} FROM sites WHERE ${sql}`, ...args);
  if (!r) return null;
  try { r.markups = JSON.parse(r.markups || '{}'); } catch { r.markups = {}; }
  try { r.limits = JSON.parse(r.limits || '{}'); } catch { r.limits = {}; }
  return r;
}
export function siteById(id) {
  if (!id) return null;
  fresh();
  const k = 'id:' + id;
  if (!cache.has(k)) cache.set(k, load('id = ?', id));
  return cache.get(k);
}
export const siteOfOwner = ownerId => load('owner_id = ?', ownerId);
/** The store this address belongs to, or null for your main site. */
export function siteForHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/\.$/, '');
  const base = baseDomain();
  if (!h || !base || h === base || h === 'www.' + base || h === 'localhost' || h.endsWith('.up.railway.app') || h.endsWith('.railway.internal')
    || /^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.includes(':') || h.startsWith('[')) return null; // your main site, its Railway address, or a bare IP
  fresh();
  const k = 'host:' + h;
  if (cache.has(k)) return cache.get(k);
  let s = null;
  if (h.endsWith('.' + base)) {
    const slug = h.slice(0, -(base.length + 1));
    s = /^[a-z0-9-]+$/.test(slug) ? load('slug = ?', slug) : null;
    if (!s) s = { missing: true, slug };
  } else {
    s = load(`domain = ? AND domain_status = 'active'`, h) || { missing: true, domain: h };
  }
  cache.set(k, s);
  return s;
}
/** Is this store open for business (customers can buy and fund)? */
export const siteOpen = s => !!s && !s.missing && s.status === 'active';
/** Can the store's customers spend what's in their wallets? Yes while open, and while paused only for an unpaid fee
 *  (their money shouldn't be stuck because the owner is late). Not when you suspended or closed it. */
export const siteCanSell = s => siteOpen(s) || (!!s && !s.missing && s.status === 'suspended' && s.status_note === 'fee');

/** Express middleware: req.site = the store for this address (null on the main site). */
export function attachSite(req, _res, next) {
  req.site = siteForHost(req.hostname); // "enabled" only stops new stores; existing ones keep working
  if (req.site && !req.site.missing) brandScope.run(scopeOf(req.site), next);
  else next();
}
/** What config.brand / publicUrl / support read as for this store (see brandScope in config.js). */
function scopeOf(s) {
  const base = config.mainSupport;
  const wa = s.whatsapp || '';
  return {
    brand: s.name, publicUrl: siteUrl(s),
    support: { ...base, phone: wa ? '+' + wa.replace(/^0/, '234') : '', phone2: '', email: s.email || base.email, whatsapp: wa.replace(/^0/, '234'), address: '', cac: '',
      instagram: '', facebook: '', twitter: '', tiktok: '', waChannel: '' },
  };
}
/** Runs fn with the store's name and links (for emails and texts to a store's customer). */
export function asSiteOf(user, fn) {
  const s = user?.site_id ? siteById(user.site_id) : null;
  return s && !s.missing ? brandScope.run(scopeOf(s), fn) : brandScope.run(undefined, fn);
}

/* ---------- What a store shows ---------- */
export const logoUrl = s => (s.logo_at ? `/store-logo?v=${encodeURIComponent(s.logo_at)}` : null);
export function publicSite(s) {
  if (!s || s.missing) return null;
  return {
    id: s.id, slug: s.slug, name: s.name, tagline: s.tagline || '', color: s.color, logo: logoUrl(s),
    whatsapp: s.whatsapp || '', email: s.email || '', url: siteUrl(s), open: siteOpen(s),
    paused: s.status !== 'active' ? (s.status === 'pending' ? 'This store is not open yet.' : 'This store is paused right now.') : null,
  };
}

/* ---------- Prices ---------- */
/** The store's markup for a service in % (clamped to what's allowed). */
export function markupOf(s, service) {
  const max = Number(config.sites.maxMarkup) || 0;
  const v = Number(s?.markups?.[service]);
  return Number.isFinite(v) ? Math.max(-100, Math.min(max, v)) : 0;
}
export const electricityExtraKobo = s => Math.round(Math.max(0, Math.min(1000, Number(s?.markups?.electricityFee) || 0)) * 100);

/* ---------- Creating and changing a store ---------- */
export function slugProblem(slug) {
  const s = String(slug || '').toLowerCase();
  if (!/^[a-z0-9](?:[a-z0-9-]{1,28}[a-z0-9])$/.test(s)) return 'Use 3 to 30 letters or numbers (a hyphen in the middle is fine), e.g. adadata.';
  if (s.includes('--')) return 'Don’t use two hyphens in a row.';
  if (RESERVED.has(s) || /master|vtu-?official|paystack|admin/.test(s)) return 'That address is reserved. Try another.';
  if (get('SELECT 1 AS x FROM sites WHERE slug = ?', s)) return 'That address is taken. Try another.';
  return null;
}
const HEX = /^#[0-9a-fA-F]{6}$/;
const cleanText = (v, max) => String(v ?? '').replace(/[<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);
function cleanWhatsApp(v) {
  const d = String(v || '').replace(/\D/g, '');
  if (!d) return '';
  const n = d.startsWith('234') ? d : d.startsWith('0') ? '234' + d.slice(1) : d;
  if (!/^234[789]\d{9}$/.test(n)) throw bad('Enter a Nigerian WhatsApp number, e.g. 08031234567.', 'whatsapp');
  return n;
}
function cleanEmail(v) {
  const e = String(v || '').trim().toLowerCase();
  if (e && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e)) throw bad('Enter a valid email address.', 'email');
  return e.slice(0, 160);
}
/** Checks a branding/price change and returns the columns to save. */
function cleanChanges(b, cur = null) {
  const out = {};
  if (b.name !== undefined) {
    const name = cleanText(b.name, 40);
    if (name.length < 3) throw bad('Give your store a name (at least 3 letters).', 'name');
    if (/master\s*vtu/i.test(name)) throw bad('Use your own store name.', 'name');
    out.name = name;
  }
  if (b.tagline !== undefined) out.tagline = cleanText(b.tagline, 90);
  if (b.color !== undefined) { if (!HEX.test(String(b.color))) throw bad('Choose a colour.', 'color'); out.color = String(b.color).toUpperCase(); }
  if (b.whatsapp !== undefined) out.whatsapp = cleanWhatsApp(b.whatsapp);
  if (b.email !== undefined) out.email = cleanEmail(b.email);
  if (b.markups !== undefined) {
    const m = { ...(cur?.markups || {}) }, max = Number(config.sites.maxMarkup) || 0;
    for (const k of [...MARKUP_KEYS, 'electricityFee']) {
      if (b.markups?.[k] === undefined) continue;
      const v = Number(b.markups[k]);
      if (!Number.isFinite(v)) throw bad('Enter a number.', `markups.${k}`);
      if (k === 'electricityFee') { if (v < 0 || v > 1000) throw bad('Add ₦0 to ₦1,000 to the electricity fee.', 'markups.electricityFee'); m[k] = Math.round(v); }
      else { if (v < -100 || v > max) throw bad(`Set ${-100}% to +${max}%. Below your cost is never charged: the price stops at your cost.`, `markups.${k}`); m[k] = Math.round(v * 10) / 10; }
    }
    out.markups = JSON.stringify(m);
  }
  return out;
}
function saveSite(id, cols) {
  const keys = Object.keys(cols);
  if (!keys.length) return;
  run(`UPDATE sites SET ${keys.map(k => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`, ...keys.map(k => cols[k]), now(), id);
  forgetSites();
}

/** An agent opens a store: the setup fee is taken from their wallet; it opens at once or after the owner approves. */
export function createSite(owner, b) {
  const c = config.sites;
  if (!c.enabled) throw new HttpError(503, 'Stores are not available right now.', { code: 'SERVICE_OFF' });
  if (owner.site_id) throw new HttpError(403, 'Store customers can’t open a store.');
  if (owner.tier !== 'agent') throw new HttpError(403, 'Become an agent first to open your own store.', { code: 'AGENT_ONLY' });
  if (siteOfOwner(owner.id)) throw new HttpError(409, 'You already have a store.');
  const slug = String(b.slug || '').toLowerCase().trim();
  const problem = slugProblem(slug);
  if (problem) throw bad(problem, 'slug');
  const cols = cleanChanges({ name: b.name, tagline: b.tagline ?? '', color: b.color || '#4F2BD9', whatsapp: b.whatsapp ?? owner.phone, email: b.email ?? '', markups: b.markups || {} });
  const fee = Math.round((Number(c.setupFee) || 0) * 100), id = newId('st');
  const open = !!c.autoApprove;
  tx(() => {
    if (fee > 0 && !debitWallet(owner.id, { amountKobo: fee, service: 'storefee', title: 'Store setup fee', fields: [['Store', `${cols.name} (${slug})`]] })) {
      throw new HttpError(402, `The setup fee is ${naira(fee)}. Fund your wallet first.`, { code: 'INSUFFICIENT' });
    }
    run(`INSERT INTO sites (id, owner_id, slug, name, tagline, color, whatsapp, email, markups, status, setup_fee_kobo, monthly_fee_kobo, paid_until, created_at, approved_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      id, owner.id, slug, cols.name, cols.tagline, cols.color, cols.whatsapp, cols.email, cols.markups, open ? 'active' : 'pending',
      fee, Math.round((Number(c.monthlyFee) || 0) * 100), new Date(Date.now() + 30 * 86_400_000).toISOString(), now(), open ? now() : null);
  });
  forgetSites();
  tgAlert('deposits', `🏪 New store ${open ? 'opened' : 'waiting for approval'}: ${cols.name}`, [`${owner.name} · ${slug}.${baseDomain()}`, fee ? `Setup fee paid: ${naira(fee)}` : 'No setup fee'], 'admin/stores');
  return siteById(id);
}
export function updateSite(site, b) { saveSite(site.id, cleanChanges(b, site)); return siteById(site.id); }

/** Saves an uploaded logo (PNG/JPEG/WebP, as a data: URL from the app, at most 300 KB). */
export function setLogo(site, dataUrl) {
  if (dataUrl === null) { run('UPDATE sites SET logo = NULL, logo_mime = NULL, logo_at = NULL, updated_at = ? WHERE id = ?', now(), site.id); forgetSites(); return; }
  const m = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
  if (!m) throw bad('Upload a PNG, JPG or WebP picture.', 'logo');
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > 70 * 1024) throw bad('The picture is too big. Use one under 70 KB.', 'logo');
  // Check the file really is the picture type it says (never serve anything else from our address).
  const sig = m[1] === 'image/png' ? buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    : m[1] === 'image/jpeg' ? buf[0] === 0xff && buf[1] === 0xd8 : buf.subarray(0, 4).toString() === 'RIFF' && buf.subarray(8, 12).toString() === 'WEBP';
  if (!sig) throw bad('That file isn’t a picture we can use.', 'logo');
  run('UPDATE sites SET logo = ?, logo_mime = ?, logo_at = ?, updated_at = ? WHERE id = ?', buf, m[1], now(), now(), site.id);
  forgetSites();
}
export const siteLogo = id => get('SELECT logo, logo_mime FROM sites WHERE id = ? AND logo IS NOT NULL', id);

/* ---------- The owner's earnings ---------- */
/** After a store customer's order succeeds: the owner's share, held for a while. Must run inside tx(). */
export function recordSiteEarning(t) {
  if (!t?.site_id || t.site_cost_kobo == null) return;
  const s = siteById(t.site_id);
  const amount = t.total_kobo - t.site_cost_kobo;
  if (!s || amount <= 0) return;
  const release = new Date(Date.now() + (Number(config.sites.holdHours) || 0) * 3600_000).toISOString();
  run(`INSERT OR IGNORE INTO site_earnings (id, site_id, owner_id, txn_id, kind, amount_kobo, status, release_at, created_at) VALUES (?,?,?,?,?,?,?,?,?)`,
    newId('se'), s.id, s.owner_id, t.id, 'sale', amount, 'held', release, now());
}
/** A store order was refunded: its earning is cancelled, or taken back from the next payouts if already paid. Inside tx(). */
export function reverseSiteEarning(txnId) {
  const e = get(`SELECT * FROM site_earnings WHERE txn_id = ? AND kind = 'sale'`, txnId);
  if (!e || e.status === 'reversed') return;
  if (e.status === 'held') { run(`UPDATE site_earnings SET status = 'reversed' WHERE id = ?`, e.id); return; }
  run(`UPDATE site_earnings SET status = 'reversed' WHERE id = ?`, e.id);
  // Already paid: take it back from the owner's wallet now, or (not enough there) from their next earnings.
  if (debitWallet(e.owner_id, { amountKobo: e.amount_kobo, service: 'siteprofit', title: 'Store earning reversed (order refunded)', fields: [['Order', get('SELECT ref FROM transactions WHERE id = ?', txnId)?.ref || '']] })) return;
  run(`INSERT OR IGNORE INTO site_earnings (id, site_id, owner_id, txn_id, kind, amount_kobo, status, release_at, created_at) VALUES (?,?,?,?,?,?,?,?,?)`,
    newId('se'), e.site_id, e.owner_id, txnId, 'clawback', -e.amount_kobo, 'held', now(), now());
}
/** Pays held earnings that are due into each owner's wallet (netting any clawbacks). */
export function releaseEarnings() {
  const due = all(`SELECT owner_id, site_id, SUM(amount_kobo) AS net, COUNT(*) AS n FROM site_earnings WHERE status = 'held' AND release_at <= ? GROUP BY owner_id, site_id`, now());
  let paid = 0;
  for (const d of due) {
    if (d.net <= 0) continue; // more refunds than sales so far: wait for new sales to cover them
    const done = tx(() => {
      const rows = all(`SELECT id, amount_kobo FROM site_earnings WHERE status = 'held' AND release_at <= ? AND owner_id = ? AND site_id = ?`, now(), d.owner_id, d.site_id);
      const net = rows.reduce((s, r) => s + r.amount_kobo, 0);
      if (net <= 0) return false;
      const s = siteById(d.site_id);
      creditWallet(d.owner_id, net, { service: 'siteprofit', title: `Store earnings · ${s?.name || 'your store'}`, fields: [['Orders', String(rows.filter(r => r.amount_kobo > 0).length)], ['Store', s?.name || '']] });
      for (const r of rows) run(`UPDATE site_earnings SET status = 'paid', paid_at = ? WHERE id = ?`, now(), r.id);
      return net;
    });
    if (done) paid += done;
  }
  return paid;
}

/* ---------- Monthly fee ---------- */
const feeWarned = new Set(); // once per store per due date (until a restart)
/** Takes the monthly fee from owners whose month is over; pauses stores still unpaid after the grace period. */
export function chargeMonthlyFees() {
  const grace = (Number(config.sites.graceDays) || 0) * 86_400_000;
  const rows = all(`SELECT id FROM sites WHERE status IN ('active','suspended') AND paid_until IS NOT NULL AND paid_until <= ?`, now());
  for (const { id } of rows) {
    const s = siteById(id);
    if (!s) continue;
    if (s.status === 'suspended' && s.status_note !== 'fee') continue; // paused by the owner for another reason
    const r = payMonthlyFee(s, { quiet: true });
    if (r.paid) continue;
    if (s.status === 'active' && Date.parse(s.paid_until) + grace <= Date.now()) {
      run(`UPDATE sites SET status = 'suspended', status_note = 'fee', updated_at = ? WHERE id = ?`, now(), s.id); forgetSites();
      inbox(s.owner_id, { title: 'Your store is paused', body: `The monthly fee of ${naira(s.monthly_fee_kobo)} couldn’t be taken from your wallet. Fund your wallet and tap “Pay now” on Own a VTU website to open it again.`, link: 'app/store', kind: 'orderRefunded' });
      tgAlert('deposits', `⏸️ Store paused (monthly fee not paid): ${s.name}`, [`${s.slug}.${baseDomain()}`], 'admin/stores');
    } else if (s.status === 'active' && !feeWarned.has(s.id + s.paid_until)) {
      feeWarned.add(s.id + s.paid_until);
      inbox(s.owner_id, { title: 'Store fee due', body: `Your store’s monthly fee of ${naira(s.monthly_fee_kobo)} is due. Fund your wallet so your store isn’t paused.`, link: 'app/store', kind: 'deposit' });
    }
  }
}
/** Takes one month's fee from the owner's wallet now. A store paused for its fee opens again. */
export function payMonthlyFee(s, { quiet = false } = {}) {
  const fee = s.monthly_fee_kobo ?? Math.round((Number(config.sites.monthlyFee) || 0) * 100);
  const from = Math.max(Date.now(), Date.parse(s.paid_until || 0) || 0);
  const ok = tx(() => {
    if (fee > 0 && !debitWallet(s.owner_id, { amountKobo: fee, service: 'storefee', title: 'Store monthly fee', fields: [['Store', s.name], ['Month from', new Date(from).toISOString().slice(0, 10)]] })) return false;
    run(`UPDATE sites SET paid_until = ?, status = CASE WHEN status = 'suspended' AND status_note = 'fee' THEN 'active' ELSE status END,
         status_note = CASE WHEN status = 'suspended' AND status_note = 'fee' THEN NULL ELSE status_note END, updated_at = ? WHERE id = ?`,
      new Date(from + 30 * 86_400_000).toISOString(), now(), s.id);
    return true;
  });
  forgetSites();
  if (!ok && !quiet) throw new HttpError(402, `The monthly fee is ${naira(fee)}. Fund your wallet first.`, { code: 'INSUFFICIENT' });
  return { paid: ok };
}

/* ---------- Numbers for the owner and admin ---------- */
export function siteStats(s) {
  const since = d => new Date(Date.now() - d * 86_400_000).toISOString();
  const sales = d => get(`SELECT COUNT(*) AS n, COALESCE(SUM(total_kobo),0) AS k FROM transactions WHERE site_id = ? AND direction = 'debit' AND status = 'success' AND created_at >= ?`, s.id, since(d));
  const earn = st => get(`SELECT COALESCE(SUM(amount_kobo),0) AS k FROM site_earnings WHERE site_id = ? AND status = ?`, s.id, st).k;
  return {
    customers: get('SELECT COUNT(*) AS n FROM users WHERE site_id = ?', s.id).n,
    today: (() => { const d = new Date(); d.setHours(0, 0, 0, 0); const r = get(`SELECT COUNT(*) AS n, COALESCE(SUM(total_kobo),0) AS k FROM transactions WHERE site_id = ? AND direction = 'debit' AND status = 'success' AND created_at >= ?`, s.id, d.toISOString()); return { orders: r.n, sales: toNaira(r.k) }; })(),
    week: (() => { const r = sales(7); return { orders: r.n, sales: toNaira(r.k) }; })(),
    month: (() => { const r = sales(30); return { orders: r.n, sales: toNaira(r.k) }; })(),
    earningsHeld: toNaira(Math.max(0, earn('held'))), earningsPaid: toNaira(earn('paid')),
    earnedMonth: toNaira(get(`SELECT COALESCE(SUM(amount_kobo),0) AS k FROM site_earnings WHERE site_id = ? AND status <> 'reversed' AND created_at >= ?`, s.id, since(30)).k),
  };
}

/* ---------- Limits for store customers ---------- */
/** Store customers' card/bank funding: per customer and per store per day (stolen-card protection). */
export function checkStoreFunding(user, amountKobo) {
  if (!user?.site_id) return;
  const s = siteById(user.site_id);
  if (!siteOpen(s)) throw new HttpError(403, 'This store is paused right now, so funding is off.', { code: 'STORE_PAUSED' });
  const day = new Date(); day.setHours(0, 0, 0, 0);
  const mine = get(`SELECT COALESCE(SUM(amount_kobo),0) AS k FROM transactions WHERE user_id = ? AND service = 'funding' AND status = 'success' AND created_at >= ?`, user.id, day.toISOString()).k;
  const per = Math.round((Number(s.limits?.customerDailyFunding) || Number(config.sites.customerDailyFunding) || 0) * 100);
  if (per && mine + amountKobo > per) throw new HttpError(400, `You can add up to ${naira(per)} a day here.`, { code: 'DAILY_LIMIT', field: 'amount' });
  const all = get(`SELECT COALESCE(SUM(t.amount_kobo),0) AS k FROM transactions t JOIN users u ON u.id = t.user_id WHERE u.site_id = ? AND t.service = 'funding' AND t.status = 'success' AND t.created_at >= ?`, s.id, day.toISOString()).k;
  const cap = Math.round((Number(s.limits?.storeDailyFunding) || Number(config.sites.storeDailyFunding) || 0) * 100);
  if (cap && all + amountKobo > cap) throw new HttpError(400, 'This store has reached today’s funding limit. Please try again tomorrow.', { code: 'DAILY_LIMIT', field: 'amount' });
}

/* ---------- Background jobs ---------- */
let timer = null;
export function startSites() {
  if (timer) return;
  const tick = () => { try { releaseEarnings(); chargeMonthlyFees(); } catch (err) { console.error('[stores]', err.message); } };
  setTimeout(tick, 30_000).unref();
  timer = setInterval(tick, 15 * 60_000); timer.unref();
}

/* ---------- The store's look (used by server.js) ---------- */
const hexToRgb = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16));
const mix = (a, b, t) => '#' + hexToRgb(a).map((x, i) => Math.round(x + (hexToRgb(b)[i] - x) * t).toString(16).padStart(2, '0')).join('');
/** CSS that recolours the app in the store's colour (light and dark themes). */
export function themeCss(color) {
  const c = HEX.test(color || '') ? color : '#4F2BD9';
  return `:root{--brand:${c};--brand-600:${mix(c, '#000000', 0.14)};--brand-700:${mix(c, '#000000', 0.3)};--brand-50:${mix(c, '#FFFFFF', 0.92)};--brand-100:${mix(c, '#FFFFFF', 0.84)}}`
    + `html[data-theme="dark"]{--brand:${mix(c, '#FFFFFF', 0.3)};--brand-600:${mix(c, '#FFFFFF', 0.18)};--brand-700:${c};--brand-50:${mix(c, '#0A0C11', 0.86)};--brand-100:${mix(c, '#0A0C11', 0.76)}}`;
}
const xmlEsc = v => String(v).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
/** A simple icon for a store without a logo: its first letter on its colour. */
export function storeIconSvg(s) {
  const c = HEX.test(s?.color || '') ? s.color : '#4F2BD9';
  const letter = (String(s?.name || 'S').match(/\p{L}|\d/u)?.[0] || 'S').toUpperCase();
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect width="512" height="512" rx="112" fill="${c}"/><text x="256" y="256" dy=".35em" text-anchor="middle" font-family="Arial,Helvetica,sans-serif" font-weight="700" font-size="280" fill="#fff">${xmlEsc(letter)}</text></svg>`;
}
/** The store's install manifest (its own name, colour and icon). */
export function storeManifest(s) {
  const icon = s.logo_at ? { src: `/store-logo?v=${encodeURIComponent(s.logo_at)}`, sizes: 'any', type: s.logo_mime || 'image/png', purpose: 'any' }
    : { src: '/store-icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' };
  return {
    id: '/', name: s.name, short_name: s.name.slice(0, 20), description: s.tagline || `Buy data, airtime and pay bills on ${s.name}.`,
    lang: 'en-NG', start_url: '/#app', scope: '/', display: 'standalone', orientation: 'portrait',
    background_color: '#0B0D17', theme_color: HEX.test(s.color || '') ? s.color : '#4F2BD9', icons: [icon],
  };
}
