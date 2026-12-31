// Store settings that admins can change at runtime from Admin › Settings / Services.
// Values from .env are the defaults; anything saved here overrides them and survives restarts.
import config from './config.js';
import { all, run, tx } from './db.js';
import { CABLE, EXAMS, NETWORKS } from './catalog.js';
import { bad, isPhone, normalizePhone, now } from './util.js';

const clone = v => JSON.parse(JSON.stringify(v));

// Cable TV packages: the built-in list, replaced per TV provider by packages synced from the VTU provider
// (table cable_packages). Entries are [name, price in naira, provider package code].
const BUILTIN_CABLE = clone(CABLE);
function cableBase() {
  const base = clone(BUILTIN_CABLE);
  const rows = all('SELECT * FROM cable_packages ORDER BY provider, sort, price_kobo');
  const synced = {};
  for (const r of rows) (synced[r.provider] ||= []).push([r.name, r.price_kobo / 100, r.code]);
  return { ...base, ...synced };
}
const basePrices = () => Object.fromEntries(Object.entries(cableBase()).map(([prov, pkgs]) => [prov, Object.fromEntries(pkgs.map(([n, p]) => [n, p]))]));

const DEFAULTS = {
  fees: clone(config.fees),
  support: clone(config.support),
  services: clone(config.services),
  maintenance: config.maintenance,
  signupsOpen: config.signupsOpen,
  announcement: config.announcement,
  poster: clone(config.poster),
  sellAirtime: clone(config.sellAirtime),
  assistantEnabled: config.assistantEnabled,
  whatsappBuying: config.whatsappBuying,
  backupMaxLoss: config.backupMaxLoss,
  lowWalletMaxLoss: config.lowWalletMaxLoss,
  savings: clone(config.savings),
  withdraw: clone(config.withdraw),
  sites: clone(config.sites),
  rewards: clone(config.rewards),
  recharge: clone(config.recharge),
  alerts: clone(config.alerts),
  get cablePrices() { return basePrices(); },
  examPrices: Object.fromEntries(EXAMS.map(e => [e.id, e.price])),
};

/* ---- validation rules: [min, max] for numbers ---- */
const FEE_RULES = {
  welcomeBonus: [0, 100_000], welcomeReferrals: [0, 20], welcomeMinSpend: [0, 1_000_000], firstBuyBonus: [0, 10_000], firstBuyMinSpend: [0, 1_000_000], referralBonus: [0, 100_000], referralMinSpend: [0, 1_000_000], airtimeDiscount: [0, 0.2],
  electricityFee: [0, 10_000], cableFee: [0, 10_000], bettingFee: [0, 1_000], smsPrice: [1, 50], smsCost: [0, 50], minFunding: [50, 1_000_000], maxFunding: [100, 50_000_000], tariffPerKwh: [1, 10_000],
  fundingFeePercent: [0, 10], fundingFeeFlat: [0, 1_000], fundingFeeWaiveBelow: [0, 1_000_000], fundingFeeCap: [0, 100_000],
};
const SUPPORT_RULES = { phone: 40, phone2: 40, email: 120, whatsapp: 20, address: 120, cac: 80, instagram: 200, facebook: 200, twitter: 200, tiktok: 200, waChannel: 200 };
const OPTIONAL_SUPPORT = ['phone2', 'cac', 'instagram', 'facebook', 'twitter', 'tiktok', 'waChannel'];

function numberIn(v, [min, max], field) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) throw bad(`Enter a value from ${min.toLocaleString()} to ${max.toLocaleString()}.`, field);
  return n;
}

/** "3, 15, 25" (or [3, 15, 25]): the days after sign-up when someone who never bought gets a reminder. */
function newbieDaysOf(v) {
  const list = (Array.isArray(v) ? v : String(v ?? '').split(/[\s,]+/)).filter(x => String(x).trim() !== '').map(Number);
  if (!list.length || list.length > 6 || list.some(n => !Number.isInteger(n) || n < 1 || n > 90)) throw bad('Enter 1 to 6 days from 1 to 90, e.g. 3, 15, 25.', 'alerts.newbieDays');
  return [...new Set(list)].sort((a, b) => a - b);
}

/** Validates a partial settings object and returns the clean version. */
function validate(patch) {
  const out = {};
  if (patch.fees) {
    out.fees = {};
    for (const [k, v] of Object.entries(patch.fees)) {
      if (!FEE_RULES[k]) throw bad(`Unknown fee “${k}”.`);
      out.fees[k] = numberIn(v, FEE_RULES[k], `fees.${k}`);
    }
    const min = out.fees.minFunding ?? config.fees.minFunding, max = out.fees.maxFunding ?? config.fees.maxFunding;
    if (min >= max) throw bad('Minimum funding must be less than maximum funding.', 'fees.minFunding');
  }
  if (patch.support) {
    out.support = {};
    for (const [k, v] of Object.entries(patch.support)) {
      if (!SUPPORT_RULES[k]) throw bad(`Unknown contact field “${k}”.`);
      const s = String(v ?? '').trim();
      if (OPTIONAL_SUPPORT.includes(k)) {
        if (s.length > SUPPORT_RULES[k]) throw bad('That’s too long.', `support.${k}`);
        if (s && k === 'phone2' && !/^\+?[\d\s()-]{7,20}$/.test(s)) throw bad('Enter a phone number, e.g. 0901 666 0294.', 'support.phone2');
        if (s && k !== 'cac' && k !== 'phone2' && !/^https:\/\/[^\s<>"]+$/.test(s)) throw bad('Paste the full link, starting with https://', `support.${k}`);
        if (s && k === 'waChannel' && !/^https:\/\/(www\.)?(whatsapp\.com\/channel\/|chat\.whatsapp\.com\/)[\w-]+\/?$/.test(s)) throw bad('Paste your WhatsApp channel or community link (whatsapp.com/channel/… or chat.whatsapp.com/…).', 'support.waChannel');
        out.support[k] = s; continue;
      }
      if (!s || s.length > SUPPORT_RULES[k]) throw bad('Enter a value.', `support.${k}`);
      if (k === 'whatsapp' && !/^\d{8,15}$/.test(s)) throw bad('Use digits only with the country code, e.g. 2348012345678.', 'support.whatsapp');
      if (k === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(s)) throw bad('Enter a valid email address.', 'support.email');
      out.support[k] = s;
    }
  }
  if (patch.services) {
    out.services = {};
    for (const [k, v] of Object.entries(patch.services)) {
      if (!(k in DEFAULTS.services)) throw bad(`Unknown service “${k}”.`);
      out.services[k] = !!v;
    }
  }
  if ('maintenance' in patch) out.maintenance = !!patch.maintenance;
  if ('signupsOpen' in patch) out.signupsOpen = !!patch.signupsOpen;
  if ('assistantEnabled' in patch) out.assistantEnabled = !!patch.assistantEnabled;
  if ('whatsappBuying' in patch) out.whatsappBuying = !!patch.whatsappBuying;
  if ('backupMaxLoss' in patch) out.backupMaxLoss = Math.round(numberIn(patch.backupMaxLoss, [0, 500], 'backupMaxLoss'));
  if ('lowWalletMaxLoss' in patch) out.lowWalletMaxLoss = Math.round(numberIn(patch.lowWalletMaxLoss, [0, 2000], 'lowWalletMaxLoss'));
  if (patch.savings) out.savings = validateSavings(patch.savings);
  if (patch.withdraw) out.withdraw = validateWithdraw(patch.withdraw);
  if (patch.sites) out.sites = validateSites(patch.sites);
  if (patch.rewards) out.rewards = validateRewards(patch.rewards);
  if (patch.recharge) out.recharge = validateRecharge(patch.recharge);
  if (patch.alerts) {
    out.alerts = {};
    for (const [k, v] of Object.entries(patch.alerts)) {
      if (k === 'lowBalance') out.alerts.lowBalance = Math.round(numberIn(v, [0, 10_000_000], 'alerts.lowBalance'));
      else if (k === 'dailyReport' || k === 'receipts' || k === 'emailBackup' || k === 'winback' || k === 'winbackApproval' || k === 'dailyNotice') out.alerts[k] = !!v;
      else if (k === 'winbackDays') out.alerts.winbackDays = Math.round(numberIn(v, [1, 60], 'alerts.winbackDays'));
      else if (k === 'newbieDays') out.alerts.newbieDays = newbieDaysOf(v);
      else if (k === 'priceGuard') { if (!['raise', 'alert', 'off'].includes(v)) throw bad('Choose raise, alert or off.', 'alerts.priceGuard'); out.alerts.priceGuard = v; }
      else if (k === 'priceMinProfit') out.alerts.priceMinProfit = Math.round(numberIn(v, [1, 5000], 'alerts.priceMinProfit'));
      else throw bad(`Unknown alert setting “${k}”.`);
    }
  }
  if ('announcement' in patch) {
    const a = String(patch.announcement ?? '').trim();
    if (a.length > 240) throw bad('Keep the announcement under 240 characters.', 'announcement');
    out.announcement = a;
  }
  if (patch.poster) out.poster = validatePoster(patch.poster);
  if (patch.sellAirtime) out.sellAirtime = validateSell(patch.sellAirtime);
  if (patch.cablePrices) {
    out.cablePrices = {};
    for (const [prov, pkgs] of Object.entries(patch.cablePrices)) {
      if (!DEFAULTS.cablePrices[prov]) throw bad(`Unknown TV provider “${prov}”.`);
      out.cablePrices[prov] = {};
      for (const [name, price] of Object.entries(pkgs || {})) {
        if (!(name in DEFAULTS.cablePrices[prov])) throw bad(`Unknown ${prov} package “${name}”.`);
        out.cablePrices[prov][name] = numberIn(price, [1, 1_000_000], `cable.${prov}.${name}`);
      }
    }
  }
  if (patch.examPrices) {
    out.examPrices = {};
    for (const [id, price] of Object.entries(patch.examPrices)) {
      if (!(id in DEFAULTS.examPrices)) throw bad(`Unknown exam “${id}”.`);
      out.examPrices[id] = numberIn(price, [1, 1_000_000], `exam.${id}`);
    }
  }
  return out;
}

/** Rewards & agents: merges the change onto the current values and returns the full, checked object.
 *  Rates are fractions: cashback 0–10%, referral commission 0–5%, agent discounts 0–20%. */
const REWARD_SERVICES = ['data', 'airtime', 'electricity', 'cable', 'exam'];
export const POSTER_THEMES = ['purple', 'blue', 'green', 'orange', 'dark'];
/** Poster wording. Every field is optional; empty text means "write it automatically". */
function validatePoster(p) {
  const out = {};
  const text = (k, max, label) => {
    if (!(k in p)) return;
    const v = String(p[k] ?? '').replace(/\s+/g, ' ').trim();
    if (v.length > max) throw bad(`Keep the ${label} under ${max} characters.`, `poster.${k}`);
    out[k] = v;
  };
  text('headline', 80, 'headline'); text('subheading', 140, 'sub-heading'); text('offer', 160, 'offer'); text('note', 120, 'extra line');
  if ('showPrices' in p) out.showPrices = p.showPrices !== false;
  if ('showPicture' in p) out.showPicture = p.showPicture !== false;
  if ('theme' in p) { if (!POSTER_THEMES.includes(p.theme)) throw bad('Choose a colour.', 'poster.theme'); out.theme = p.theme; }
  if ('services' in p) {
    if (!Array.isArray(p.services) || p.services.length > 8) throw bad('Up to 8 services.', 'poster.services');
    out.services = p.services.map(x => [String(x?.[0] ?? '').trim().slice(0, 30), String(x?.[1] ?? '').trim().slice(0, 40)]).filter(([t]) => t);
  }
  if ('benefits' in p) {
    if (!Array.isArray(p.benefits) || p.benefits.length > 7) throw bad('Up to 7 reasons.', 'poster.benefits');
    out.benefits = p.benefits.map(x => String(x ?? '').trim().slice(0, 50)).filter(Boolean);
  }
  return out;
}

function validateRewards(p) {
  const cur = clone(config.rewards);
  const rate = (v, max, field) => Math.round(numberIn(v, [0, max], field) * 10000) / 10000;
  if ('enabled' in p) cur.enabled = !!p.enabled;
  for (const [k, v] of Object.entries(p.cashback || {})) {
    if (!REWARD_SERVICES.includes(k)) throw bad(`Unknown service “${k}”.`);
    cur.cashback[k] = rate(v, 0.1, `rewards.cashback.${k}`);
  }
  if (p.referralCommission !== undefined) cur.referralCommission = rate(p.referralCommission, 0.05, 'rewards.referralCommission');
  if (p.minRedeem !== undefined) cur.minRedeem = Math.round(numberIn(p.minRedeem, [0, 100_000], 'rewards.minRedeem'));
  if (p.agent) {
    if ('enabled' in p.agent) cur.agent.enabled = !!p.agent.enabled;
    if ('waiveElectricityFee' in p.agent) cur.agent.waiveElectricityFee = !!p.agent.waiveElectricityFee;
    if (p.agent.fee !== undefined) cur.agent.fee = Math.round(numberIn(p.agent.fee, [0, 100_000], 'rewards.agent.fee'));
    for (const [k, v] of Object.entries(p.agent.discounts || {})) {
      if (!['data', 'airtime', 'cable', 'exam'].includes(k)) throw bad(`Unknown service “${k}”.`);
      cur.agent.discounts[k] = rate(v, 0.2, `rewards.agent.${k}`);
    }
  }
  return cur;
}

/** Recharge cards: profit per card (₦3 to ₦100) and which networks are sold. Cost rates come from the sync only. */
function validateRecharge(p) {
  const cur = { profit: config.recharge.profit, networks: { ...config.recharge.networks } };
  if (p.profit !== undefined) cur.profit = Math.round(numberIn(p.profit, [3, 100], 'recharge.profit'));
  for (const [net, on] of Object.entries(p.networks || {})) {
    if (!NETWORKS[net]) throw bad(`Unknown network “${net}”.`);
    cur.networks[net] = !!on;
  }
  return cur;
}

/** Save & Earn: merges the change onto the current values and returns the full, checked object.
 *  Plans: 1 to 6 periods of 7 to 730 days, each with a profit rate for the whole period of 0% to 30%. */
function validateSavings(p) {
  const cur = clone(config.savings);
  if ('enabled' in p) cur.enabled = !!p.enabled;
  if ('allowEarlyWithdrawal' in p) cur.allowEarlyWithdrawal = !!p.allowEarlyWithdrawal;
  if (p.minAmount !== undefined) cur.minAmount = Math.round(numberIn(p.minAmount, [100, 10_000_000], 'savings.minAmount'));
  if (p.maxAmount !== undefined) cur.maxAmount = Math.round(numberIn(p.maxAmount, [100, 50_000_000], 'savings.maxAmount'));
  if (cur.minAmount >= cur.maxAmount) throw bad('The minimum must be less than the maximum.', 'savings.minAmount');
  if (p.plans !== undefined) {
    if (!Array.isArray(p.plans) || p.plans.length < 1 || p.plans.length > 6) throw bad('Offer between 1 and 6 savings periods.', 'savings.plans');
    const plans = p.plans.map((x, i) => ({
      days: Math.round(numberIn(x?.days, [7, 730], `savings.plans.${i}.days`)),
      rate: Math.round(numberIn(x?.rate, [0, 0.3], `savings.plans.${i}.rate`) * 10000) / 10000,
    })).sort((a, b) => a.days - b.days);
    if (new Set(plans.map(x => x.days)).size !== plans.length) throw bad('Each savings period must be different.', 'savings.plans');
    cur.plans = plans;
  }
  return cur;
}

/** Withdraw to bank: fee, limits and automatic Paystack payouts. Merges the change and returns the full, checked object. */
function validateWithdraw(p) {
  const cur = clone(config.withdraw);
  for (const k of ['enabled', 'autoPay']) if (k in p) cur[k] = !!p[k];
  const ranges = { fee: [0, 5000], feePercent: [0, 10], feeCap: [0, 50_000], min: [100, 1_000_000], max: [100, 10_000_000], daily: [100, 50_000_000], holdHours: [0, 168], instantMax: [0, 10_000_000], autoDaily: [0, 100_000_000], lowBalance: [0, 100_000_000] };
  for (const [k, r] of Object.entries(ranges)) if (p[k] !== undefined) cur[k] = k === 'feePercent' ? Math.round(numberIn(p[k], r, `withdraw.${k}`) * 100) / 100 : Math.round(numberIn(p[k], r, `withdraw.${k}`));
  if (cur.min >= cur.max) throw bad('The minimum must be less than the maximum.', 'withdraw.min');
  if (cur.max > cur.daily) throw bad('The daily limit must be at least the maximum per withdrawal.', 'withdraw.daily');
  if (cur.feeCap > 0 && cur.feeCap < cur.fee) throw bad('The fee cap can’t be lower than the flat fee.', 'withdraw.feeCap');
  return cur;
}

/** Agents' own stores: fees, the price cap, earnings hold and customer limits. Returns the full, checked object. */
function validateSites(p) {
  const cur = clone(config.sites);
  for (const k of ['enabled', 'autoApprove']) if (k in p) cur[k] = !!p[k];
  const ranges = { setupFee: [0, 1_000_000], monthlyFee: [0, 500_000], maxMarkup: [0, 100], holdHours: [0, 720], graceDays: [0, 30], customerDailyFunding: [1000, 10_000_000], storeDailyFunding: [1000, 100_000_000] };
  for (const [k, r] of Object.entries(ranges)) if (p[k] !== undefined) cur[k] = Math.round(numberIn(p[k], r, `sites.${k}`));
  return cur;
}

/** Airtime to cash: merges the change onto the current values and returns the full, checked object. */
function validateSell(p) {
  const cur = clone(config.sellAirtime);
  if ('enabled' in p) cur.enabled = !!p.enabled;
  for (const k of ['min', 'max', 'dailyLimit']) if (p[k] !== undefined) cur[k] = Math.round(numberIn(p[k], [50, 5_000_000], `sellAirtime.${k}`));
  if (cur.min >= cur.max) throw bad('The minimum must be less than the maximum.', 'sellAirtime.min');
  if (cur.max > cur.dailyLimit) throw bad('The daily limit must be at least the maximum per request.', 'sellAirtime.dailyLimit');
  for (const [net, n] of Object.entries(p.networks || {})) {
    if (!NETWORKS[net]) throw bad(`Unknown network “${net}”.`);
    const c = cur.networks[net] ||= { enabled: false, rate: 0.7, number: '' };
    if (n.rate !== undefined) c.rate = Math.round(numberIn(n.rate, [0.3, 0.98], `sellAirtime.${net}.rate`) * 1000) / 1000;
    if (n.number !== undefined) {
      const num = normalizePhone(n.number);
      if (num && !isPhone(num)) throw bad('Enter a valid 11-digit number.', `sellAirtime.${net}.number`);
      if (num && !NETWORKS[net].some(pre => num.startsWith(pre))) throw bad(`That doesn’t look like a ${net} number.`, `sellAirtime.${net}.number`);
      c.number = num;
    }
    if ('enabled' in n) c.enabled = !!n.enabled;
    if (c.enabled && !c.number) throw bad(`Add the ${net} number that receives the airtime first.`, `sellAirtime.${net}.number`);
  }
  return cur;
}

/** Copies the saved values onto the live config/catalog objects that the rest of the app reads. */
function apply(s) {
  Object.assign(config.fees, DEFAULTS.fees, s.fees);
  Object.assign(config.support, DEFAULTS.support, s.support);
  Object.assign(config.services, DEFAULTS.services, s.services);
  config.maintenance = s.maintenance ?? DEFAULTS.maintenance;
  config.signupsOpen = s.signupsOpen ?? DEFAULTS.signupsOpen;
  config.assistantEnabled = s.assistantEnabled ?? DEFAULTS.assistantEnabled;
  config.whatsappBuying = s.whatsappBuying ?? DEFAULTS.whatsappBuying;
  config.backupMaxLoss = s.backupMaxLoss ?? DEFAULTS.backupMaxLoss;
  config.lowWalletMaxLoss = s.lowWalletMaxLoss ?? DEFAULTS.lowWalletMaxLoss;
  config.providerExams = Array.isArray(s.providerExams) ? s.providerExams : null; // set by the provider sync
  config.examCosts = s.examCosts || {};
  config.bettingCompanies = Array.isArray(s.bettingCompanies) ? s.bettingCompanies : null; // set by the provider sync
  config.internet = s.internet && typeof s.internet === 'object' ? s.internet : null; // Smile plans, set by the daily refresh
  config.savings = { ...clone(DEFAULTS.savings), ...(s.savings || {}) };
  config.withdraw = { ...clone(DEFAULTS.withdraw), ...(s.withdraw || {}) };
  config.sites = { ...clone(DEFAULTS.sites), ...(s.sites || {}), baseDomain: DEFAULTS.sites.baseDomain };
  const rw = s.rewards || {};
  config.rewards = {
    ...clone(DEFAULTS.rewards), ...rw,
    cashback: { ...DEFAULTS.rewards.cashback, ...(rw.cashback || {}) },
    agent: { ...clone(DEFAULTS.rewards.agent), ...(rw.agent || {}), discounts: { ...DEFAULTS.rewards.agent.discounts, ...(rw.agent?.discounts || {}) } },
  };
  config.recharge = {
    profit: s.recharge?.profit ?? DEFAULTS.recharge.profit,
    networks: { ...DEFAULTS.recharge.networks, ...(s.recharge?.networks || {}) },
    rates: s.rechargeRates || null, // set by the provider sync
  };
  config.alerts = { ...clone(DEFAULTS.alerts), ...(s.alerts || {}) };
  config.announcement = s.announcement ?? DEFAULTS.announcement;
  config.poster = { ...clone(DEFAULTS.poster), ...(s.poster || {}) };
  const sell = s.sellAirtime || {};
  config.sellAirtime = { ...clone(DEFAULTS.sellAirtime), ...sell, networks: Object.fromEntries(Object.entries(DEFAULTS.sellAirtime.networks).map(([k, v]) => [k, { ...v, ...(sell.networks?.[k] || {}) }])) };
  for (const [prov, list] of Object.entries(cableBase())) {
    CABLE[prov] = list.map(([name, price, code]) => [name, s.cablePrices?.[prov]?.[name] ?? price, code]);
  }
  for (const e of EXAMS) e.price = s.examPrices?.[e.id] ?? DEFAULTS.examPrices[e.id];
}

function load() {
  const s = {};
  for (const row of all('SELECT key, value FROM settings')) { try { s[row.key] = JSON.parse(row.value); } catch { /* ignore bad row */ } }
  return s;
}

export function currentSettings() {
  return {
    fees: clone(config.fees), support: clone(config.support), services: clone(config.services),
    maintenance: config.maintenance, signupsOpen: config.signupsOpen, announcement: config.announcement, poster: clone(config.poster),
    sellAirtime: clone(config.sellAirtime), assistantEnabled: config.assistantEnabled, whatsappBuying: config.whatsappBuying, backupMaxLoss: config.backupMaxLoss, lowWalletMaxLoss: config.lowWalletMaxLoss, savings: clone(config.savings), withdraw: clone(config.withdraw), sites: clone(config.sites), rewards: clone(config.rewards),
    recharge: { profit: config.recharge.profit, networks: { ...config.recharge.networks } }, alerts: clone(config.alerts),
    cablePrices: Object.fromEntries(Object.entries(CABLE).map(([prov, pkgs]) => [prov, Object.fromEntries(pkgs.map(([n, p]) => [n, p]))])),
    examPrices: Object.fromEntries(EXAMS.map(e => [e.id, e.price])),
  };
}
export const defaultSettings = () => clone(DEFAULTS);

/** Saves a partial update. Returns { before, after } of the keys that changed (for the audit log). */
export function updateSettings(patch, adminId) {
  const clean = validate(patch || {});
  const saved = load();
  const before = {}, after = {};
  tx(() => {
    for (const [key, value] of Object.entries(clean)) {
      const merged = value && typeof value === 'object' && !Array.isArray(value)
        ? (key === 'cablePrices'
          ? Object.fromEntries(Object.keys(DEFAULTS.cablePrices).map(p => [p, { ...(saved.cablePrices?.[p] || {}), ...(value[p] || {}) }]))
          : { ...(saved[key] || {}), ...value })
        : value;
      before[key] = currentSettings()[key];
      after[key] = value;
      run(`INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?,?,?,?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
        key, JSON.stringify(merged), now(), adminId);
      saved[key] = merged;
    }
  });
  apply(saved);
  return { before, after };
}

/** Removes saved overrides for the given keys (or all), going back to the defaults. */
export function resetSettings(keys) {
  if (keys?.length) for (const k of keys) run('DELETE FROM settings WHERE key = ?', k);
  else run('DELETE FROM settings');
  apply(load());
}

/** Re-reads settings and the synced cable list (after a provider sync). */
export const reloadSettings = () => apply(load());

apply(load());
