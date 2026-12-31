import path from 'node:path';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import express from 'express';
import config from './src/config.js';
import { db, get } from './src/db.js';
import './src/settings.js'; // loads admin-saved settings over the .env defaults
import { securityHeaders, csrfGuard } from './src/security.js';
import { HttpError } from './src/util.js';
import publicRoutes from './src/routes/public.js';
import authRoutes from './src/routes/auth.js';
import accountRoutes from './src/routes/account.js';
import businessRoutes from './src/routes/business.js';
import serviceRoutes from './src/routes/services.js';
import { smsRoutes, adminSmsRoutes } from './src/routes/sms.js';
import sellRoutes from './src/routes/sell.js';
import assistantRoutes from './src/routes/assistant.js';
import extrasRoutes from './src/routes/extras.js';
import webhookRoutes from './src/routes/webhooks.js';
import adminRoutes from './src/routes/admin.js';
import adminAuthRoutes from './src/routes/adminAuth.js';
import provider from './src/providers/index.js';
import { readinessChecks } from './src/readiness.js';
import { startPendingChecker } from './src/pending.js';
import { startPaymentReconciler } from './src/paystack.js';
import { startDva } from './src/dva.js';
import { startAlerts } from './src/alerts.js';
import supportRoutes from './src/routes/support.js';
import priceAlertRoutes from './src/routes/priceAlerts.js';
import giftLinkRoutes from './src/routes/giftLinks.js';
import { giftInfo } from './src/giftLinks.js';
import payLinkRoutes from './src/routes/payLinks.js';
import passkeyRoutes from './src/routes/passkeys.js';
import transferRoutes, { requestPreview, cashLinkPreview } from './src/routes/transfer.js';
import tgBotRoutes, { tgHook } from './src/routes/tgbot.js';
import { tgReady, setupTgBot } from './src/tgbot.js';
import importDbRoutes from './src/routes/importDb.js';
import { runDueSchedules } from './src/schedules.js';
import { runSmsExtras } from './src/smsExtras.js';
import { performPurchase } from './src/routes/services.js';
import { processJobs } from './src/bulk.js';
import withdrawRoutes from './src/routes/withdraw.js';
import resellerApi, { keyRoutes } from './src/routes/reseller.js';
import { helpIndexPage, helpArticlePage, helpSlugs } from './src/help.js';
import { legalPage } from './src/legal.js';
import { boostRoutes } from './src/routes/boost.js';
import { otpRoutes } from './src/routes/otp.js';
import { buyAccountRoutes } from './src/routes/accounts.js';
import { shopRoutes } from './src/routes/shop.js';
import { startOtpChecker } from './src/otp.js';
import { startRetryAlerts } from './src/retryAlerts.js';
import { seoPage, seoSlugs, seoLinksHTML } from './src/seoPages.js';
import { indexNowKey, submitIndexNow } from './src/indexNow.js';
import { trackRoutes, recordView } from './src/analytics.js';
import { unsubscribeRoutes } from './src/winback.js';
import { attachSite, siteLogo, storeIconSvg, storeManifest, themeCss, startSites } from './src/sites.js';
import storeRoutes, { adminStoreRoutes } from './src/routes/stores.js';

import { cloudflareClientIp } from './src/clientIp.js';

export const app = express();
app.disable('x-powered-by');
if (config.trustProxy) app.set('trust proxy', config.proxyHops);
// Behind Cloudflare's proxy: the visitor's real address (only believed for requests that came from Cloudflare).
if (config.trustProxy) app.use(cloudflareClientIp);

// Moved to your own domain (PUBLIC_URL)? Pages opened on the old Railway address are sent there. The API (/api, /v1)
// is never redirected, so Paystack webhooks and reseller calls to the old address keep working.
const ownHost = (() => { try { return new URL(config.publicUrl).hostname; } catch { return ''; } })();
app.use((req, res, next) => {
  if ((req.method === 'GET' || req.method === 'HEAD') && ownHost && !ownHost.endsWith('.up.railway.app') && req.hostname?.endsWith('.up.railway.app')
    && !req.path.startsWith('/api/') && !req.path.startsWith('/v1')) return res.redirect(302, config.publicUrl + req.originalUrl);
  next();
});

// Agents' stores (src/sites.js): the address decides which store a request is for (req.site). A store's address only
// offers its customers' parts of the API; an address with no store behind it shows "store not found".
app.use(attachSite);
const STORE_API = new Set(['health', 'bootstrap', 'catalog', 'net-status', 'legal', 'auth', 'me', 'dashboard', 'transactions', 'transactions.csv',
  'wallet', 'notifications', 'push', 'avatar', 'verify', 'purchase', 'support', 't']);
const STORE_API_BLOCK = /^\/api\/(me\/telegram|auth\/google|auth\/passkey)/;
app.use((req, res, next) => {
  if (!req.site) return next();
  if (req.path.startsWith('/api/')) {
    const seg = req.path.split('/')[2] || '';
    if (req.site.missing && seg !== 'health') return res.status(404).json({ error: 'This store doesn’t exist.', code: 'NO_STORE' });
    if (!STORE_API.has(seg) || STORE_API_BLOCK.test(req.path)) return res.status(404).json({ error: 'This isn’t available here.', code: 'NOT_HERE' });
    return next();
  }
  if (req.path.startsWith('/v1')) return res.status(404).json({ error: 'Not found.' });
  if (req.site.missing) return res.status(404).set({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }).send(storeMissingHtml);
  next();
});
const storeMissingHtml = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Store not found</title>'
  + '<style>body{font-family:system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;background:#F6F7FB;color:#111}main{text-align:center;padding:2rem;max-width:26rem}h1{font-size:1.4rem}p{color:#555}</style></head>'
  + '<body><main><h1>This store doesn’t exist</h1><p>Check the address for typos. If you own this store, its address may have changed.</p></main></body></html>';

app.use(securityHeaders);
app.use(express.json({ limit: '100kb', verify: (req, _res, buf) => { req.rawBody = buf; } }));

/* ---------------- API ---------------- */
const api = express.Router();
api.use(csrfGuard);
// Names like "constructor" or "__proto__" sent as a value (e.g. service: "constructor") would match built-in object
// properties in our lookup tables and crash the request. No real input is exactly one of these, so refuse them early.
const PROTO_NAMES = new Set([...Object.getOwnPropertyNames(Object.prototype), 'prototype']);
const hasProtoName = (v, depth = 0) => typeof v === 'string' ? PROTO_NAMES.has(v.trim())
  : v && typeof v === 'object' && depth < 4 ? Object.entries(v).some(([k, x]) => PROTO_NAMES.has(k) || hasProtoName(x, depth + 1)) : false;
api.use((req, _res, next) => {
  if (req.path.startsWith('/webhooks/')) return next(); // suppliers' payloads are checked by their own handlers
  if (hasProtoName(req.body) || hasProtoName(req.query) || Object.values(req.params || {}).some(v => PROTO_NAMES.has(v))) return next(new HttpError(400, 'Some of the details sent aren’t valid.', { code: 'BAD_INPUT' }));
  next();
});
api.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
api.use('/system/import-db', importDbRoutes); // one-time database move to a new server (off unless IMPORT_TOKEN is set)
api.use('/', publicRoutes);
api.use('/', trackRoutes);    // /t (page views for the admin Analytics tab)
api.use('/auth', authRoutes);
api.use('/', passkeyRoutes);  // /passkeys (signed in) and /auth/passkey (log in with fingerprint)
api.use('/webhooks/telegram', tgHook); // customer bot (secret header checked)
api.use('/webhooks', webhookRoutes);
api.use('/admin-auth', adminAuthRoutes); // unlock / lock the admin panel
api.use('/', adminSmsRoutes); // /admin/sms (sender name approvals)
api.use('/admin', adminStoreRoutes); // /admin/stores (agents' stores)
api.use('/admin', adminRoutes);
api.use('/', assistantRoutes); // /assistant/chat              (visitors and customers)
api.use('/', sellRoutes);      // /sell-airtime                  (auth required)
api.use('/', businessRoutes);  // /business (agents: My Business)
api.use('/', extrasRoutes);    // /loan, /savings (Save & Earn)  (auth required)
api.use('/', keyRoutes);       // /developer (reseller API keys)  (auth required)
api.use('/', storeRoutes);     // /store (an agent's own store: My Store)
api.use('/', withdrawRoutes);  // /withdraw (to bank)           (auth required)
api.use('/', tgBotRoutes);     // /me/telegram (Settings › Telegram), /tg/order + /tg/pay (PIN page in Telegram)
api.use('/', transferRoutes);  // /transfer (send money)       (auth required)
api.use('/', otpRoutes);       // /otp (virtual numbers)           (auth required)
api.use('/', shopRoutes);         // /shop/games, /shop/giftcards (game top-ups and gift cards; auth required)
api.use('/', buyAccountRoutes);   // /accounts (Buy accounts listings + orders) (auth required)
api.use('/', boostRoutes);     // /boost (Social Boost services + orders) (auth required)
api.use('/', payLinkRoutes);   // /paylinks (agents' payment links), /pay/:id (customer pays, no login)
api.use('/', giftLinkRoutes);  // /gifts (send data/airtime by link), /gift/:token (claim, no login)
api.use('/', priceAlertRoutes); // /price-alerts (data plan price alerts) (auth required)
api.use('/', supportRoutes);   // /support (help requests)      (auth required)
api.use('/', smsRoutes);      // /sms (Bulk SMS page data)      (auth required)
api.use('/', serviceRoutes);   // /verify/*, /purchase   (auth required)
api.use('/', accountRoutes);   // /me, /dashboard, /transactions, /referrals, /wallet (auth required)
api.use((_req, _res, next) => next(new HttpError(404, 'Not found.')));
app.use('/api', api);
app.use('/v1', resellerApi); // Reseller API: Bearer key, no cookies

/* ---------------- Frontend ---------------- */
const publicDir = path.join(config.root, 'public');

// The page itself, with link-preview tags (WhatsApp, Facebook, X, Google) pointing at this site's real address.
const escAttr = v => String(v).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
// Cached, but rebuilt whenever something it shows changes in Admin (brand, contacts, price links), so saved
// settings reach search engines without a restart.
let pageCache = null, pageKey = '';
// A fingerprint of the app's scripts and styles, added to their addresses (/app.js?v=…). A new release gets new
// addresses, so no browser or proxy cache (Cloudflare keeps .js and .css files for hours) can serve old code with a
// new page.
const assetVersion = createHash('sha1').update(['app.js', 'admin.js', 'styles.css'].map(f => { try { return fs.readFileSync(path.join(publicDir, f)); } catch { return ''; } }).join('|')).digest('hex').slice(0, 10);
function renderPage() {
  const key = JSON.stringify([config.brand, config.publicUrl, config.support, seoLinksHTML()]);
  if (pageCache && config.isProd && key === pageKey) return pageCache;
  pageKey = key;
  const html = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');
  const url = config.publicUrl, title = `${config.brand} — Cheap Data, Airtime, Electricity & Cable TV in Nigeria`;
  const desc = 'Buy cheap data and airtime for MTN, Airtel, Glo and 9mobile, pay electricity, cable TV and Smile internet bills, get exam PINs, fund betting, send bulk SMS, boost your social media and get virtual numbers, all from one wallet. Instant delivery, automatic refunds.';
  const sup = config.support;
  // Social pages set in Admin: Google links them to the business ("sameAs") in its search panel.
  const sameAs = ['twitter', 'tiktok', 'instagram', 'facebook', 'waChannel'].map(k => sup[k]).filter(v => /^https:\/\/\S+$/.test(v || ''))
    .map(v => { try { const u = new URL(v); u.search = ''; u.hash = ''; return u.href; } catch { return v; } }); // drop share junk like ?s=11
  const region = String(sup.address || '').replace(/\s+,/g, ',').replace(/,?\s*Nigeria\s*$/i, '').trim();
  const org = { '@context': 'https://schema.org', '@type': 'Organization', name: config.brand, url, logo: `${url}/icons/icon-512.png`,
    description: 'Nigerian online platform for cheap data, airtime, electricity, cable TV, exam PINs and betting top-ups.',
    ...(sameAs.length ? { sameAs } : {}),
    address: { '@type': 'PostalAddress', ...(region ? { addressRegion: region } : {}), addressCountry: 'NG' },
    contactPoint: [sup.phone, sup.phone2].filter(Boolean).map(telephone => ({ '@type': 'ContactPoint', telephone, email: sup.email, contactType: 'customer support', areaServed: 'NG', availableLanguage: ['English', 'Yoruba', 'Hausa', 'Igbo'] })) };
  const xHandle = /^https:\/\/(?:www\.)?(?:x|twitter)\.com\/([A-Za-z0-9_]{1,15})(?:[/?#]|$)/.exec(sup.twitter || '')?.[1];
  const tags = [
    `<link rel="canonical" href="${escAttr(url)}/">`,
    '<meta property="og:type" content="website">', `<meta property="og:site_name" content="${escAttr(config.brand)}">`,
    `<meta property="og:title" content="${escAttr(title)}">`, `<meta property="og:description" content="${escAttr(desc)}">`,
    `<meta property="og:url" content="${escAttr(url)}/">`, `<meta property="og:image" content="${escAttr(url)}/images/og-image.jpg">`,
    '<meta property="og:image:width" content="1200">', '<meta property="og:image:height" content="630">', '<meta property="og:locale" content="en_NG">',
    '<meta name="twitter:card" content="summary_large_image">', `<meta name="twitter:title" content="${escAttr(title)}">`,
    `<meta name="twitter:description" content="${escAttr(desc)}">`, `<meta name="twitter:image" content="${escAttr(url)}/images/og-image.jpg">`,
    ...(xHandle ? [`<meta name="twitter:site" content="@${escAttr(xHandle)}">`] : []),
    `<script type="application/ld+json">${JSON.stringify(org).replace(/</g, '\\u003c')}</script>`,
    `<script type="application/ld+json">${JSON.stringify({ '@context': 'https://schema.org', '@type': 'WebSite', name: config.brand, url: url + '/' }).replace(/</g, '\\u003c')}</script>`,
  ].join('\n');
  // The real <title> and description (index.html has short placeholders), plus plain links in the page body so
  // search engines can reach the price pages; the app replaces them with the full home page as soon as it loads.
  pageCache = html
    .replace(/<title>[^<]*<\/title>/, `<title>${escAttr(title)}</title>`)
    .replace(/<meta name="description" content="[^"]*">/, `<meta name="description" content="${escAttr(desc)}">`)
    .replace('<main id="siteMain"></main>', `<main id="siteMain">${seoLinksHTML().replace(/<h2>([\s\S]*?)<\/h2>/, '<h1>$1</h1>')}</main>`)
    .replace('</head>', `${tags}\n</head>`)
    .replace('href="/styles.css"', `href="/styles.css?v=${assetVersion}"`)
    .replace('src="/app.js"', `src="/app.js?v=${assetVersion}"`);
  return pageCache;
}
// A store's page: the same app in the store's name and colour, without your price pages or search-engine tags.
let rawIndex = null;
function renderStorePage(s) {
  if (!rawIndex || !config.isProd) rawIndex = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');
  const name = escAttr(s.name), desc = escAttr(s.tagline || `Buy cheap data and airtime, pay electricity and cable TV bills on ${s.name}.`);
  return rawIndex
    .replace(/<title>[^<]*<\/title>/, () => `<title>${name}${s.tagline ? ' — ' + escAttr(s.tagline) : ''}</title>`)
    .replace(/<meta name="description" content="[^"]*">/, () => `<meta name="description" content="${desc}">`)
    .replace(/<meta name="theme-color" content="[^"]*">/, () => `<meta name="theme-color" content="${escAttr(s.color)}">`)
    .replace(/Master VTU/g, () => name)
    .replace('</head>', () => `<style id="storeTheme">${themeCss(s.color)}</style>\n<meta property="og:type" content="website">\n<meta property="og:title" content="${name}">\n<meta property="og:description" content="${desc}">\n</head>`);
}
app.use((req, res, next) => {
  const s = req.site;
  if (!s || s.missing || (req.method !== 'GET' && req.method !== 'HEAD')) return next();
  const p = req.path;
  if (p === '/manifest.webmanifest') return res.type('application/manifest+json').set('Cache-Control', 'no-cache').send(JSON.stringify(storeManifest(s)));
  if (p === '/store-logo' || p === '/store-icon.svg' || p === '/favicon.ico' || /^\/icons\/icon-\d+\.png$/.test(p)) {
    const img = p !== '/store-icon.svg' && s.logo_at ? siteLogo(s.id) : null;
    if (img) return res.set({ 'Content-Type': img.logo_mime, 'Cache-Control': 'public, max-age=300', 'X-Content-Type-Options': 'nosniff' }).send(Buffer.from(img.logo));
    return res.set({ 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=300', 'X-Content-Type-Options': 'nosniff' }).send(storeIconSvg(s));
  }
  if (p === '/robots.txt') return res.type('text/plain').send('User-agent: *\nAllow: /\nDisallow: /api/\n');
  if (p === '/unsubscribe' || p === '/terms' || p === '/privacy' || p === '/delete-account' || (/\.[a-z0-9]+$/i.test(p) && p !== '/index.html' && p !== '/sitemap.xml')) return next();
  // Everything else (the home page, your gift/request links, help and price pages, unknown addresses): the store's app.
  const home = p === '/' || p === '/index.html';
  res.status(home ? 200 : 404).set({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' }).send(renderStorePage(s));
});
const sendPage = (_req, res) => res.set({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' }).send(renderPage());
app.get('/', sendPage);
app.get('/index.html', sendPage);
// Gift links (/g/<token>): the same app page, but the link preview on WhatsApp etc. says who sent what
// ("🎁 Ada sent you ₦100 airtime"). The app moves itself to #gift/<token> straight away. Never indexed or cached.
app.get('/g/:token', (req, res) => {
  let title = `🎁 A gift for you on ${config.brand}`, desc = 'Open the link, enter your phone number and receive it instantly.';
  try {
    const t = String(req.params.token);
    if (/^[A-Za-z0-9_-]{20,40}$/.test(t)) {
      const g = giftInfo(t);
      if (g.status === 'open') { title = `🎁 ${g.from || 'Someone'} sent you ${g.label}`; desc = `${g.message ? `“${g.message}” · ` : ''}Tap to receive it on ${config.brand}: enter your phone number and it’s delivered instantly.`; }
      else title = `🎁 A gift on ${config.brand} (${g.status === 'claimed' ? 'already received' : 'no longer available'})`;
    }
  } catch { /* unknown link: the generic preview */ }
  const swap = (html, prop, v) => html.replace(new RegExp(`(<meta (?:property|name)="${prop}" content=")[^"]*(">)`), (_, a, b) => a + escAttr(v) + b);
  let html = renderPage();
  for (const [p, v] of [['og:title', title], ['twitter:title', title], ['og:description', desc], ['twitter:description', desc], ['description', desc], ['og:url', `${config.publicUrl}/g/${req.params.token}`]]) html = swap(html, p, v);
  html = html.replace(/<title>[^<]*<\/title>/, `<title>${escAttr(title)}</title>`).replace('</head>', '<meta name="robots" content="noindex">\n</head>');
  res.set({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }).send(html);
});
// Request links (/r/<token>): the link preview says who is asking for how much; the app opens the request at once.
app.get('/r/:token', (req, res) => {
  let title = `💸 A money request on ${config.brand}`, desc = 'Open the link to see it and pay with your wallet. Nothing is taken without your PIN.';
  try {
    const t = String(req.params.token);
    const r = /^[A-Za-z0-9_-]{20,40}$/.test(t) ? requestPreview(t) : null;
    if (r?.status === 'open') { title = `💸 ${r.from} is requesting ₦${r.amount.toLocaleString('en-NG')}`; desc = `${r.note ? `“${r.note}” · ` : ''}Tap to pay from your ${config.brand} wallet. New here? Create a free account in a minute.`; }
    else if (r) title = `💸 A money request on ${config.brand} (${r.status === 'paid' ? 'already paid' : 'no longer open'})`;
  } catch { /* unknown link: the generic preview */ }
  const swap = (html, prop, v) => html.replace(new RegExp(`(<meta (?:property|name)="${prop}" content=")[^"]*(">)`), (_, a, b) => a + escAttr(v) + b);
  let html = renderPage();
  for (const [p, v] of [['og:title', title], ['twitter:title', title], ['og:description', desc], ['twitter:description', desc], ['description', desc], ['og:url', `${config.publicUrl}/r/${req.params.token}`]]) html = swap(html, p, v);
  html = html.replace(/<title>[^<]*<\/title>/, `<title>${escAttr(title)}</title>`).replace('</head>', '<meta name="robots" content="noindex">\n</head>');
  res.set({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }).send(html);
});
// /m/<token>: a money link. The preview says who is sending how much; the app then opens the claim screen.
app.get('/m/:token', (req, res) => {
  let title = `💸 Money for you on ${config.brand}`, desc = 'Open the link to claim it into your wallet. New here? Create a free account in a minute.';
  try {
    const t = String(req.params.token);
    const r = /^[A-Za-z0-9_-]{20,40}$/.test(t) ? cashLinkPreview(t) : null;
    if (r?.status === 'open') title = `💸 ${r.from} sent you ₦${r.amount.toLocaleString('en-NG')}`;
    else if (r) title = `💸 A money link on ${config.brand} (${r.status === 'claimed' ? 'already claimed' : 'no longer open'})`;
  } catch { /* unknown link: the generic preview */ }
  const swap = (html, prop, v) => html.replace(new RegExp(`(<meta (?:property|name)="${prop}" content=")[^"]*(">)`), (_, a, b) => a + escAttr(v) + b);
  let html = renderPage();
  for (const [p, v] of [['og:title', title], ['twitter:title', title], ['og:description', desc], ['twitter:description', desc], ['description', desc], ['og:url', `${config.publicUrl}/m/${req.params.token}`]]) html = swap(html, p, v);
  html = html.replace(/<title>[^<]*<\/title>/, `<title>${escAttr(title)}</title>`).replace('</head>', '<meta name="robots" content="noindex">\n</head>');
  res.set({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }).send(html);
});
// /tg/pin: the PIN page that opens inside Telegram. Telegram Web shows it in a frame, so only that site may frame it.
const tgPinHtml = fs.readFileSync(path.join(publicDir, 'tg-pin.html'), 'utf8');
const tgAppHtml = fs.readFileSync(path.join(publicDir, 'tg-app.html'), 'utf8');
app.get('/tg/app', (_req, res) => {
  res.removeHeader('X-Frame-Options');
  res.set({
    'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors https://web.telegram.org; base-uri 'none'; form-action 'none'",
  }).send(tgAppHtml);
});
app.get('/tg/pin', (_req, res) => {
  res.removeHeader('X-Frame-Options');
  res.set({
    'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors https://web.telegram.org; base-uri 'none'; form-action 'none'",
  }).send(tgPinHtml);
});
app.get('/.well-known/assetlinks.json', (_req, res) => {
  const { package: pkg, sha256 } = config.android;
  if (!pkg || !sha256.length) return res.status(404).type('application/json').send('[]');
  res.type('application/json').set('Cache-Control', 'public, max-age=3600').send(JSON.stringify([{
    relation: ['delegate_permission/common.handle_all_urls'],
    target: { namespace: 'android_app', package_name: pkg, sha256_cert_fingerprints: sha256 },
  }]));
});
app.get('/robots.txt', (_req, res) => res.type('text/plain').send(`User-agent: *\nAllow: /\nDisallow: /api/\nSitemap: ${config.publicUrl}/sitemap.xml\n`));
app.get('/sitemap.xml', (_req, res) => res.type('application/xml').send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${escAttr(config.publicUrl)}/</loc><changefreq>daily</changefreq><priority>1.0</priority></url>`
  + seoSlugs().map(p => `<url><loc>${escAttr(config.publicUrl)}/${p}</loc><lastmod>${new Date().toISOString().slice(0, 10)}</lastmod><changefreq>daily</changefreq><priority>0.8</priority></url>`).join('')
  + ['help', 'terms', 'privacy', 'delete-account', ...helpSlugs().map(s => `help/${s}`)].map(p => `<url><loc>${escAttr(config.publicUrl)}/${p}</loc><changefreq>monthly</changefreq><priority>0.6</priority></url>`).join('') + '</urlset>\n'));
// Help centre: plain pages Google can read.
const sendHelp = (res, html, status = 200) => res.status(status).set({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=600' }).send(html);
const helpView = (req, p) => { try { recordView(req, { path: p, ref: req.get('referer'), entry: true }); } catch { /* never break the page */ } };
app.use(unsubscribeRoutes); // /unsubscribe?t=… from reminder emails
app.get('/help', (req, res) => { helpView(req, 'help'); sendHelp(res, helpIndexPage()); });
// Terms and Privacy policy as real pages (Google sign-in and app stores link to them).
for (const t of ['terms', 'privacy', 'delete-account']) app.get('/' + t, (req, res) => { helpView(req, t); sendHelp(res, legalPage(t)); });
app.get('/help/:slug', (req, res) => { const html = helpArticlePage(req.params.slug); if (html) helpView(req, `help/${req.params.slug}`); return html ? sendHelp(res, html) : sendHelp(res, helpIndexPage(), 404); });
// Price pages (src/seoPages.js): /mtn-data-plans, /buy-airtime, … with today's live prices.
// The poster picture: the owner's upload, or our family illustration.
app.get('/poster-picture', (_req, res) => {
  const img = get(`SELECT mime, data FROM site_images WHERE key = 'poster'`);
  if (!img) return res.redirect(302, '/images/poster-family.svg');
  res.set({ 'Content-Type': img.mime, 'Cache-Control': 'public, max-age=300', 'X-Content-Type-Options': 'nosniff' }).send(Buffer.from(img.data));
});
app.get('/:slug', (req, res, next) => {
  if (req.params.slug === `${indexNowKey()}.txt`) return res.type('text/plain').send(indexNowKey()); // proves to Bing we own the site
  const html = seoPage(req.params.slug);
  if (!html) return next();
  helpView(req, req.params.slug);
  res.set({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=600' }).send(html);
});
app.get('/favicon.ico', (_req, res) => res.set('Cache-Control', 'public, max-age=86400').sendFile(path.join(publicDir, 'icons', 'icon-192.png')));

app.use(express.static(publicDir, {
  index: false,
  // Pages, scripts and styles are always revalidated (cheap 304s) so a new release is picked up at once;
  // icons can be cached for a day.
  // Fonts and icon files in /vendor never change, so phones keep them for 30 days.
  setHeaders: (res, file) => res.set('Cache-Control', /[\\/]vendor[\\/]|\.woff2$/.test(file) ? 'public, max-age=2592000' : /\.(png|svg|ico|jpe?g|webp)$/.test(file) ? 'public, max-age=86400' : 'no-cache'),
}));
// Unknown addresses still show the app (so a mistyped link isn't a dead end) but answer 404,
// so search engines don't treat every made-up address as a real page.
app.use((req, res, next) => (req.method === 'GET' && !req.path.startsWith('/api/') ? sendPage(req, res.status(404)) : next()));

/* ---------------- Errors ---------------- */
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, _next) => {
  if (err.type === 'entity.parse.failed') err = new HttpError(400, 'Invalid JSON body.');
  if (err.type === 'entity.too.large') err = new HttpError(413, 'Request body too large.');
  // A malformed address such as /%ZZ (bots send these): a plain "not found", not a server error with a stack trace.
  if (err instanceof URIError) {
    if (req.method === 'GET' && !req.path.startsWith('/api/') && !res.headersSent) return sendPage(req, res.status(404));
    err = new HttpError(400, 'Bad address.');
  }
  if (err instanceof HttpError) {
    return res.status(err.status).json({ error: err.message, code: err.code, field: err.field, ...(err.extra || {}) });
  }
  // Two requests racing to create the same unique record (e.g. double-clicked sign-up).
  if (/UNIQUE constraint failed: users\.(email|phone)/.test(err?.message || '')) {
    const field = /email/.test(err.message) ? 'email' : 'phone';
    return res.status(409).json({ error: `This ${field === 'email' ? 'email' : 'number'} is already registered.`, field });
  }
  console.error(`[error] ${req.method} ${req.originalUrl}`, err);
  res.status(500).json({ error: 'Something went wrong on our side. Please try again.' });
});

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(config.root, 'server.js')) {
  const { blockers, warnings } = readinessChecks();
  for (const w of warnings) console.warn(`  [warning] ${w}`);
  if (blockers.length) {
    for (const b of blockers) console.error(`  [blocker] ${b}`);
    if (config.isProd) {
      console.error('\n  Refusing to start in production until the blockers above are fixed.\n');
      process.exit(1);
    }
  }
  startPendingChecker(); // finishes orders the provider confirms late
  startPaymentReconciler(); // confirms Paystack payments whose customer never came back to the site
  startDva(); // own bank account for every verified customer; credits transfers missed by the webhook
  startAlerts(); // low provider balance alert + daily summary email to the owner
  startSites(); // agents' stores: pay out earnings, take monthly fees
  if (tgReady()) setupTgBot().then(() => console.log('[tgbot] webhook set')).catch(err => console.error('[tgbot] setup', err.message)); // customer bot
  startOtpChecker(); // virtual numbers: follow waiting numbers, refund those with no code in time
  startRetryAlerts(); // "try again now" for customers whose order failed on our side
  setTimeout(async () => console.log('[indexnow] startup', JSON.stringify(await submitIndexNow()), `key file /${indexNowKey()}.txt`), 60_000).unref(); // tell Bing about the pages (at most once a day)
  setInterval(() => submitIndexNow(), 6 * 3600_000).unref();
  processJobs(performPurchase).catch(err => console.error('[bulk]', err.message)); // finish bulk orders interrupted by a restart
  setInterval(() => runDueSchedules(performPurchase).catch(err => console.error('[schedules]', err.message)), 5 * 60_000).unref(); // auto top-ups
  setInterval(() => runSmsExtras(performPurchase).catch(err => console.error('[sms-extras]', err.message)), 60_000).unref(); // scheduled + birthday SMS
  const server = app.listen(config.port, () => {
    console.log(`\n  ${config.brand} is running → ${config.publicUrl}`);
    console.log(`  Mode: ${config.isProd ? 'production' : 'development'} · Demo: ${config.demoMode ? 'on' : 'off'} · VTU provider: ${provider.name}`);
    console.log(`  Database: ${config.dbFile} · ${get('SELECT COUNT(*) AS n FROM users').n} saved account(s)\n`);
  });
  // Requests being answered right now. On a deploy the old server lets them finish (a purchase already talking to
  // the supplier is not cut off and left "pending") before it closes. No new connections are taken meanwhile.
  let inFlight = 0, closing = false;
  server.on('request', (req, res) => {
    if (closing && !res.headersSent) res.setHeader('Connection', 'close');
    inFlight++; let done = false;
    const end = () => { if (!done) { done = true; inFlight--; } };
    res.on('finish', end); res.on('close', end);
  });
  // Close the database cleanly on Ctrl+C / platform shutdown so every write is flushed to disk.
  const DRAIN_MS = 25_000;
  const shutdown = async sig => {
    if (closing) return; closing = true;
    console.log(`\n  ${sig} received: finishing ${inFlight} request(s) in progress, then saving data and shutting down…`);
    server.close(); server.closeIdleConnections?.();
    const until = Date.now() + DRAIN_MS;
    while (inFlight > 0 && Date.now() < until) await new Promise(r => setTimeout(r, 200));
    if (inFlight > 0) console.warn(`  ${inFlight} request(s) still running after ${DRAIN_MS / 1000}s; closing anyway.`);
    try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); db.close(); } catch { /* already closed */ }
    process.exit(0);
  };
  // Last resort: a promise nobody caught is logged instead of stopping the whole site.
  process.on('unhandledRejection', err => console.error('[unhandled]', err?.stack || err));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}
