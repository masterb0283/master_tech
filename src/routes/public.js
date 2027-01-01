import { Router } from 'express';
import { smsReady } from '../sms.js';
import { legalHTML } from '../legal.js';
import { boostReady } from '../boost.js';
import { otpReady } from '../otp.js';
import { accountsReady } from '../accounts.js';
import { shopOn } from '../shop.js';
import QRCode from 'qrcode';
import { HttpError } from '../util.js';
import config from '../config.js';
import { NOT_PAUSED, nowIso } from '../planPause.js';
import { dvaOn } from '../dva.js';
import { all, get } from '../db.js';
import { NETWORKS, PLAN_TYPES, DISCOS, CABLE, EXAMS } from '../catalog.js';
import { optionalAuth } from '../security.js';
import { publicUser } from '../ledger.js';
import { toNaira } from '../util.js';
import { publicSellConfig } from './sell.js';
import { publicDeals } from '../deals.js';
import provider from '../providers/index.js';
import { publicRecharge } from '../recharge.js';
import { publicBetting } from '../betting.js';
import { publicInternet, internetReady } from '../internet.js';
import { paystackEnabled } from '../paystack.js';
import { assistantAvailable } from '../assistant.js';
import { publicRewardsConfig, isAgent, agentPrice, airtimeDiscount, electricityFeeKobo, cableCostKobo } from '../rewards.js';
import { currentSeason } from '../seasonal.js';
import { signupSmsOn } from './auth.js';
import { tgReady, knownBotName } from '../tgbot.js';
import { whatsappReady } from '../whatsapp.js';
import { networkStatus } from '../engage.js';
import { SITE_SERVICES, publicSite } from '../sites.js';
import { smilePlan } from '../internet.js';
import { toKobo } from '../util.js';
import { planExtras } from '../planCombos.js';

const router = Router();

/** Prices as this user pays them (agents see agent prices; everyone else the normal ones). */
/** "1 days" → "1 day"; "day Plan - 2 days" → "2 days" (supplier names read badly). */
const cleanValidity = v => { const s = String(v ?? ''), d = /plan/i.test(s) && [...s.matchAll(/(\d+)\s*days?\b/gi)].pop(); return d ? `${+d[1]} day${+d[1] === 1 ? '' : 's'}` : s.replace(/^1 days\b/i, '1 day'); };
export function publicCatalog(user = null) {
  const priced = isAgent(user) || !!user?.site_id; // agents and a store's customers have their own prices
  const store = !!user?.site_id;
  const plans = all('SELECT id, network, type, size, price_kobo, cost_kobo, validity, pg_name, pg_plan_id, provider_code, hm_name FROM plans WHERE active = 1 AND ' + NOT_PAUSED, nowIso()).map(p => ({
      id: p.id, network: p.network, type: p.type, size: String(p.size).replace(/^Alwavs/i, 'Always'), price: toNaira(agentPrice(user, 'data', p.price_kobo, p.cost_kobo)), validity: cleanValidity(p.validity),
      ...(p.pg_plan_id && p.pg_name && p.pg_name !== p.size ? { providerName: p.pg_name } : {}), // e.g. "1GB + 1GB Youtube"
      ...(!p.pg_plan_id && !p.provider_code && p.hm_name && /night|nite|weekend|social|bundle|airtime|youtube|tiktok|whatsapp|instagram|\+/i.test(p.hm_name) ? { providerName: p.hm_name } : {}), // Husmodata-only: "250MB Night Plan"
      ...(isAgent(user) ? { normalPrice: toNaira(p.price_kobo) } : {}),
  }));
  const combos = planExtras(plans); // also marks plans that have a cheaper twin ("cheaper") or are hidden ("dear")
  return {
    networks: NETWORKS,
    planTypes: PLAN_TYPES,
    plans,
    combos,
    discos: DISCOS,
    cable: priced ? Object.fromEntries(Object.entries(CABLE).map(([prov, pkgs]) => [prov, pkgs.map(([n, price, code]) => [n, toNaira(agentPrice(user, 'cable', price * 100, cableCostKobo(prov, code))), code])])) : CABLE,
    exams: (priced ? EXAMS.map(e => ({ ...e, price: toNaira(agentPrice(user, 'exam', e.price * 100, (config.examCosts?.[e.id] || 0) * 100 || null)), ...(store ? {} : { normalPrice: e.price }) })) : EXAMS)
      .filter(e => !provider.supportsExam || provider.supportsExam(e.id)),
    recharge: !store && typeof provider.buyRechargePins === 'function' ? publicRecharge() : null,
    betting: !store && typeof provider.fundBetting === 'function' ? publicBetting() : null,
    internet: typeof provider.buySmile === 'function' ? internetFor(user, priced) : null, // Smile internet renewals
    reviews: store ? [] : all('SELECT name, location, text, rating FROM reviews WHERE active = 1 ORDER BY created_at DESC LIMIT 9'),
  };
}

/** Smile plans at the price this customer pays (the same rule as at checkout). */
function internetFor(user, priced) {
  const i = publicInternet();
  if (!i || !priced) return i;
  return { ...i, providers: i.providers.map(pr => ({ ...pr, plans: pr.plans.map(p => { const sp = smilePlan(p.code); return sp ? { ...p, price: toNaira(agentPrice(user, 'internet', toKobo(sp.price), toKobo(sp.cost))) } : p; }) })) };
}

/** Real totals for the home page. Hidden (null) until they pass a minimum, so we never show tiny numbers. Cached 10 min. */
export const STATS_MIN = { orders: 100, customers: 25 };
let statsCache = { at: 0, value: null };
export function publicStats(now = Date.now()) {
  if (now - statsCache.at < 10 * 60_000) return statsCache.value;
  const r = get(`SELECT COUNT(*) AS orders, COUNT(DISTINCT user_id) AS customers FROM transactions
    WHERE direction = 'debit' AND status = 'success' AND service IN ('data','airtime','electricity','cable','exam','recharge','betting','internet')`) || { orders: 0, customers: 0 };
  const value = { orders: r.orders >= STATS_MIN.orders ? r.orders : null, customers: r.customers >= STATS_MIN.customers ? r.customers : null };
  statsCache = { at: now, value };
  return value;
}
export function resetStatsCache() { statsCache = { at: 0, value: null }; }

export function publicConfig(user = null, site = null) {
  if (site && !site.missing) return storeConfig(user, site);
  return {
    pricing: isAgent(user) ? 'agent' : 'customer',
    brand: config.brand, demoMode: config.demoMode, demoTopup: config.demoMode && config.provider === 'mock', provider: config.provider, support: config.support,
    fees: { ...config.fees, airtimeDiscount: airtimeDiscount(user), electricityFee: toNaira(electricityFeeKobo(user)) },
    services: config.services, maintenance: config.maintenance, signupsOpen: config.signupsOpen,
    poster: { ...config.poster, picture: get(`SELECT updated_at FROM site_images WHERE key = 'poster'`)?.updated_at || null }, // null = our family picture
    withdraw: { enabled: config.withdraw.enabled, fee: config.withdraw.fee, holdHours: config.withdraw.holdHours },
    announcement: config.announcement, requireEmailVerification: config.requireEmailVerification, signupSms: signupSmsOn(), whatsapp: whatsappReady() ? { number: config.whatsapp.number || null } : null, telegramBot: tgReady() ? { bot: knownBotName() } : null,
    assistant: assistantAvailable(),
    season: (() => { try { return currentSeason(); } catch { return null; } })(), // e.g. { id: 'christmas', year } on 24–26 Dec: the app greets customers once
    rewards: publicRewardsConfig(),
    stats: publicStats(),
    google: !!(config.google.clientId && config.google.clientSecret), // "Continue with Google" button
    smsReady: smsReady(),
    boostReady: boostReady() && config.services.boost !== false, // Social Boost (Bigisub)
    accountsReady: accountsReady() && config.services.accounts !== false, // Buy accounts (Sizzle)
    gamesReady: shopOn('games'), giftcardsReady: shopOn('giftcards'), // game top-ups and gift cards (Gsubz)
    internetReady: typeof provider.buySmile === 'function' && internetReady(), // Smile internet (plans loaded)
    otpReady: otpReady() && config.services.otp !== false, // Virtual numbers (Peyflex) // Bulk SMS has an API token (hidden from menus until it does)
    paystack: paystackEnabled(),
    stores: !!config.sites.enabled, // agents' own websites (My Store)
    dva: dvaOn() ? { percent: config.dva.feePercent, cap: config.dva.feeCap, min: config.dva.feeMin } : null, // own bank account for transfers
    airtimeMin: provider.minAirtime || 50,
    airtimeSmall: provider.airtimeSmallRule?.() || null,
    savings: { enabled: config.savings.enabled, bestRate: Math.max(0, ...config.savings.plans.map(p => p.rate)) },
    sellAirtime: (() => { const s = publicSellConfig(); return { enabled: s.enabled, bestRate: Math.max(0, ...Object.values(s.networks).map(n => n.rate)) }; })(),
  };
}

/** A store's settings for the app: its name, contacts and colour, only the store's services, none of your extras. */
function storeConfig(user, site) {
  const base = publicConfig(user);
  const services = Object.fromEntries(Object.keys(config.services).map(k => [k, SITE_SERVICES.includes(k) && config.services[k] !== false]));
  for (const k of SITE_SERVICES) if (!(k in services)) services[k] = true;
  return {
    ...base, pricing: 'customer', season: null, services, fees: { ...base.fees, welcomeBonus: 0, firstBuyBonus: 0, referralBonus: 0 }, announcement: null, whatsapp: null, telegramBot: null, assistant: false, google: false,
    rewards: { ...base.rewards, enabled: false, agent: { ...base.rewards.agent, enabled: false } },
    stats: { orders: null, customers: null }, smsReady: false, boostReady: false, accountsReady: false, gamesReady: false, giftcardsReady: false, otpReady: false,
    withdraw: { ...base.withdraw, enabled: false }, stores: false, savings: { enabled: false, bestRate: 0 }, sellAirtime: { enabled: false, bestRate: 0 },
    site: publicSite(site),
  };
}

router.get('/legal/:type', (req, res) => {
  const html = legalHTML(req.params.type);
  if (!html) throw new HttpError(404, 'Not found.');
  res.json({ html });
});
router.get('/bootstrap', optionalAuth, (req, res) => {
  const who = req.user || (req.site && !req.site.missing ? { site_id: req.site.id } : null); // a store's visitor sees the store's prices
  res.json({ config: publicConfig(who, req.site), catalog: publicCatalog(who), user: publicUser(req.user) });
});

router.get('/catalog', optionalAuth, (req, res) => res.json(publicCatalog(req.user || (req.site && !req.site.missing ? { site_id: req.site.id } : null))));
router.get('/deals', optionalAuth, (req, res) => res.json({ deals: publicDeals(req.user) }));
// Networks that are slow right now (data/airtime pages show a notice).
router.get('/net-status', (_req, res) => { let list = []; try { list = networkStatus(); } catch { /* never break the page */ } res.set('Cache-Control', 'no-store').json({ status: list }); });

/**
 * QR code (SVG) for a link on this website, e.g. the home page or a referral link: GET /api/qr.svg?path=/#signup?ref=ABC
 * Only links to this site can be made, so it can't be used as a free QR service for other addresses.
 */
router.get('/qr.svg', async (req, res) => {
  const p = String(req.query.path || '/');
  if (!p.startsWith('/') || p.startsWith('//') || p.length > 200 || /[\s<>"]/.test(p)) throw new HttpError(400, 'Bad link.');
  const svg = await QRCode.toString(config.publicUrl + (p === '/' ? '' : p), { type: 'svg', margin: 1, errorCorrectionLevel: 'M', color: { dark: '#0F0B1E', light: '#FFFFFF' } });
  res.set('Content-Type', 'image/svg+xml').set('Cache-Control', 'public, max-age=3600').send(svg);
});

/** For an uptime monitor (e.g. UptimeRobot): 200 only when the server AND the database answer, 503 otherwise. */
router.get('/health', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  let db = false;
  try { db = get('SELECT COUNT(*) AS n FROM settings')?.n >= 0; } catch { db = false; }
  res.status(db ? 200 : 503).json({ ok: db, db, time: new Date().toISOString() });
});

export default router;
