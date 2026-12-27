// Price protection, for every supplier:
//   - guardAllPrices(): every data plan, exam PIN, cable package and the Bulk SMS price is compared with what it
//     costs at the supplier that delivers it (ClubKonnect, Pairgate, Husmodata, AirtimeNigeria…). Anything selling
//     below cost + your minimum profit is raised (mode "raise") or reported (mode "alert"). It runs after the daily
//     check and after the supplier syncs, and a data plan found under cost at checkout is re-priced before it sells.
//   - Social Boost, virtual numbers and Buy accounts are always priced live from the supplier's cost + your markup.
// checkPrices() below also refreshes ClubKonnect's own costs once a day:
//   - Costs are refreshed (so the Money summary stays right).
//   - Any data plan or exam PIN selling below cost + your minimum profit is raised (mode "raise"), or only reported
//     (mode "alert"), so you never lose money on an order because ClubKonnect raised its price.
//   - Plans ClubKonnect no longer sells are hidden (they would only fail and be refunded).
//   - Recharge card rates and the betting company list are refreshed too.
// The owner is emailed whenever something changed or needs attention. Settings: Admin › Settings › Alerts & emails.
import config from './config.js';
import { all, get, run, tx } from './db.js';
import { list, sellingPrice, lastSync } from './providers/clubkonnectSync.js';
import { reloadSettings } from './settings.js';
import { mailNotice } from './mailer.js';
import { now } from './util.js';
import { EXAMS } from './catalog.js';
import { tgAlert } from './telegram.js';

const NETWORK_KEYS = { MTN: 'MTN', Glo: 'Glo', m_9mobile: '9mobile', '9mobile': '9mobile', Airtel: 'Airtel' };
const N = k => '₦' + (k / 100).toLocaleString('en-NG', { maximumFractionDigits: 2 });
const save = (key, value) => run(`INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?,?,?,?)
  ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`, key, JSON.stringify(value), now(), 'price-guard');

export const lastPriceCheck = () => { try { return JSON.parse(get(`SELECT value FROM settings WHERE key = 'priceGuard'`)?.value || 'null'); } catch { return null; } };

/**
 * Runs the check. mode: 'raise' (fix losing prices) or 'alert' (report only). Returns what it found/changed.
 * Never throws for a ClubKonnect problem: the result says why it couldn't check.
 */
export async function checkPrices({ mode = config.alerts.priceGuard, email = true } = {}) {
  if (mode === 'off') return { skipped: 'Price protection is switched off.' };
  if (config.provider !== 'clubkonnect') return guardAllPrices({ mode, email }); // other suppliers keep their costs in their syncs
  const minKobo = Math.round((Number(config.alerts.priceMinProfit) || 10) * 100);
  const opts = { markupPercent: config.alerts.dataMarkup ?? lastSync()?.markupPercent ?? 5, minProfit: Number(config.alerts.priceMinProfit) || 10 };
  let plansData, waecData, epinData, betData;
  try {
    [plansData, waecData, epinData, betData] = await Promise.all([
      list('APIDatabundlePlansV2.asp'), list('APIWAECPackagesV2.asp').catch(() => null),
      list('APIEPINDiscountV2.asp').catch(() => null), list('APIBettingCompaniesV2.asp').catch(() => null),
    ]);
  } catch (err) {
    return { error: `Couldn’t reach ClubKonnect: ${err.message}` };
  }

  const costs = new Map(); // "MTN|code" -> cost in kobo
  for (const [key, groups] of Object.entries(plansData.MOBILE_NETWORK || {})) {
    const network = NETWORK_KEYS[key];
    if (!network) continue;
    for (const g of groups) for (const p of g.PRODUCT || []) {
      const cost = Number(p.PRODUCT_AMOUNT);
      if (cost > 0 && p.PRODUCT_CODE) costs.set(`${network}|${p.PRODUCT_CODE}`, Math.round(cost * 100));
    }
  }
  const r = { mode, checked: 0, costChanged: 0, raised: [], losing: [], hidden: [], at: now() };
  if (!costs.size) return { ...r, error: 'ClubKonnect sent an empty plan list; nothing was changed.' };

  tx(() => {
    for (const p of all('SELECT * FROM plans WHERE active = 1 AND provider_code IS NOT NULL')) {
      r.checked++;
      const name = `${p.network} ${p.size} ${p.type}`;
      const cost = costs.get(`${p.network}|${p.provider_code}`);
      if (p.pg_plan_id) {
        // Bought from Pairgate first (the Pairgate sync keeps its price above Pairgate's cost). Here we only refresh
        // ClubKonnect's cost, which decides whether ClubKonnect may deliver it as the backup without a loss.
        if (cost == null) run('UPDATE plans SET provider_code = NULL, ck_cost_kobo = NULL WHERE id = ?', p.id);
        else if (cost !== p.ck_cost_kobo) run('UPDATE plans SET ck_cost_kobo = ? WHERE id = ?', cost, p.id);
        continue;
      }
      if (cost == null) {
        if (mode === 'raise') run('UPDATE plans SET active = 0 WHERE id = ?', p.id);
        r.hidden.push(name);
        continue;
      }
      if (cost !== p.cost_kobo) { run('UPDATE plans SET cost_kobo = ? WHERE id = ?', cost, p.id); r.costChanged++; }
      if (p.price_kobo < cost + minKobo) {
        if (mode === 'raise') {
          const price = Math.max(sellingPrice(cost / 100, opts), Math.ceil((cost + minKobo) / 500) * 500);
          run('UPDATE plans SET price_kobo = ? WHERE id = ?', price, p.id);
          r.raised.push({ name, from: p.price_kobo, to: price, cost });
        } else r.losing.push({ name, price: p.price_kobo, cost });
      }
    }

    // WAEC result checker cost and price
    const waec = waecData?.EXAM_TYPE?.find(x => x.PRODUCT_CODE === 'waecdirect');
    if (waec && Number(waec.PRODUCT_AMOUNT) > 0) {
      const cost = Number(waec.PRODUCT_AMOUNT);
      const costsSaved = JSON.parse(get(`SELECT value FROM settings WHERE key = 'examCosts'`)?.value || '{}');
      if (costsSaved.waec !== cost) save('examCosts', { ...costsSaved, waec: cost });
      const prices = JSON.parse(get(`SELECT value FROM settings WHERE key = 'examPrices'`)?.value || '{}');
      const price = prices.waec ?? EXAMS.find(e => e.id === 'waec')?.price ?? 0; // the price shown on the site
      if (Math.round(price * 100) < Math.round(cost * 100) + minKobo) {
        const to = Math.max(sellingPrice(cost, opts) / 100, Math.ceil((cost * 100 + minKobo) / 500) * 5);
        if (mode === 'raise') { save('examPrices', { ...prices, waec: to }); r.raised.push({ name: 'WAEC result checker', from: Math.round(price * 100), to: Math.round(to * 100), cost: Math.round(cost * 100) }); }
        else r.losing.push({ name: 'WAEC result checker', price: Math.round(price * 100), cost: Math.round(cost * 100) });
      }
    }

    // Recharge card rates (card prices follow them automatically) and the betting company list
    const rates = {};
    for (const [key, items] of Object.entries(epinData?.MOBILE_NETWORK || {})) {
      const network = NETWORK_KEYS[key], x = Number(items?.[0]?.PRODUCT_DISCOUNT_AMOUNT);
      if (network && x > 0.5 && x <= 1) rates[network] = x;
    }
    if (Object.keys(rates).length) save('rechargeRates', rates);
    const betList = Array.isArray(betData) ? betData : (betData?.BETTING_COMPANY || betData?.BETTING_TYPE || betData?.PRODUCT || Object.values(betData || {}).find(Array.isArray) || []);
    const companies = betList.map(x => ({
      code: String(x.PRODUCT_CODE || x.ID || x.CODE || '').trim(), name: String(x.PRODUCT_DESCRIPTION || x.PRODUCT_NAME || x.NAME || '').trim(),
      rate: Number(x.PRODUCT_DISCOUNT_AMOUNT) > 0.5 && Number(x.PRODUCT_DISCOUNT_AMOUNT) <= 1 ? Number(x.PRODUCT_DISCOUNT_AMOUNT) : 1,
      min: Number(x.MINAMOUNT) > 0 ? Number(x.MINAMOUNT) : 100, max: Number(x.MAXAMOUNT) > 0 ? Number(x.MAXAMOUNT) : 5000,
    })).filter(c => c.code && c.name);
    if (companies.length) save('bettingCompanies', companies);
    save('priceGuard', { at: r.at, mode, checked: r.checked, costChanged: r.costChanged, raised: r.raised.length, losing: r.losing.length, hidden: r.hidden.length });
  });
  reloadSettings();

  if (email && (r.raised.length || r.losing.length || r.hidden.length)) {
    tgAlert('prices', r.losing.length ? `⚠️ ${r.losing.length} price(s) below cost` : `🏷️ Prices updated: ${r.raised.length} raised, ${r.hidden.length} hidden`,
      [...r.raised.slice(0, 8).map(x => `${x.name}: ₦${x.from / 100} → ₦${x.to / 100}`), ...r.losing.slice(0, 8).map(x => `${x.name}: price ₦${x.price / 100}, cost ₦${x.cost / 100}`), ...r.hidden.slice(0, 5).map(n => `Hidden: ${n}`)], 'admin/plans');
  }
  if (email && config.adminEmail && (r.raised.length || r.losing.length || r.hidden.length)) {
    const rows = [
      ...r.raised.map(x => [`Raised: ${x.name}`, `${N(x.from)} → ${N(x.to)} (cost ${N(x.cost)})`]),
      ...r.losing.map(x => [`Selling at a loss: ${x.name}`, `price ${N(x.price)}, cost ${N(x.cost)}`]),
      ...r.hidden.map(n => [`Hidden (ClubKonnect stopped selling it)`, n]),
    ].slice(0, 60);
    mailNotice(config.adminEmail, {
      subject: r.losing.length ? `⚠️ ${r.losing.length} price${r.losing.length === 1 ? '' : 's'} below cost: action needed` : `Prices updated: ${r.raised.length} raised, ${r.hidden.length} hidden`,
      title: 'Daily price check',
      intro: r.losing.length
        ? `ClubKonnect’s costs went up, and ${r.losing.length} of your prices are now below cost + ₦${opts.minProfit}. Price protection is set to “alert only”, so nothing was changed.`
        : `ClubKonnect’s costs changed. Your prices were protected so every order still earns at least ₦${opts.minProfit}.`,
      rows, button: [`${config.publicUrl}/#admin/plans`, 'Open Data plans'],
    }).catch(() => {});
  }
  return { ...r, others: guardAllPrices({ mode, email }) };
}

/** A price that earns at least the minimum profit over this cost, rounded up to ₦5. */
const safePrice = (costKobo, minKobo) => Math.ceil((costKobo + minKobo) / 500) * 500;
const minProfitKobo = () => Math.round((Number(config.alerts.priceMinProfit) || 10) * 100);
const savedJson = key => { try { return JSON.parse(get('SELECT value FROM settings WHERE key = ?', key)?.value || '{}') || {}; } catch { return {}; } };

/**
 * Every supplier: data plans (the cost of the supplier that delivers each one), exam PINs, cable packages and Bulk SMS.
 * mode 'raise' fixes prices under cost + minimum profit; 'alert' only reports them.
 */
export function guardAllPrices({ mode = config.alerts.priceGuard, email = true } = {}) {
  if (mode === 'off') return { skipped: 'Price protection is switched off.' };
  const minKobo = minProfitKobo();
  const r = { mode, raised: [], losing: [], at: now() };
  const fix = (name, price, cost, apply) => {
    if (mode === 'raise') { const to = safePrice(cost, minKobo); apply(to); r.raised.push({ name, from: price, to, cost }); }
    else r.losing.push({ name, price, cost });
  };
  tx(() => {
    for (const p of all('SELECT * FROM plans WHERE active = 1 AND cost_kobo > 0 AND price_kobo < cost_kobo + ?', minKobo)) {
      fix(`${p.network} ${p.size} ${p.type}`, p.price_kobo, p.cost_kobo, to => run('UPDATE plans SET price_kobo = ? WHERE id = ?', to, p.id));
    }
    const examCosts = savedJson('examCosts'), examPrices = savedJson('examPrices');
    let exams = false;
    for (const e of EXAMS) {
      const cost = Math.round((Number(examCosts[e.id]) || 0) * 100), price = Math.round(Number(examPrices[e.id] ?? e.price) * 100);
      if (cost > 0 && price < cost + minKobo) fix(e.name, price, cost, to => { examPrices[e.id] = to / 100; exams = true; });
    }
    if (exams) save('examPrices', examPrices);
    const cablePrices = savedJson('cablePrices');
    let cable = false;
    for (const c of all('SELECT * FROM cable_packages WHERE cost_kobo > 0')) {
      const price = Math.round(Number(cablePrices[c.provider]?.[c.name] ?? c.price_kobo / 100) * 100);
      if (price < c.cost_kobo + minKobo) fix(`${c.provider} ${c.name}`, price, c.cost_kobo, to => { (cablePrices[c.provider] ||= {})[c.name] = to / 100; cable = true; });
    }
    if (cable) save('cablePrices', cablePrices);
    // Bulk SMS: the price per page must stay at least 50 kobo above its cost.
    const smsP = Math.round(Number(config.fees.smsPrice) * 100), smsC = Math.round(Number(config.fees.smsCost) * 100);
    if (smsC > 0 && smsP < smsC + 50) {
      if (mode === 'raise') { save('fees', { ...savedJson('fees'), smsPrice: (smsC + 50) / 100 }); r.raised.push({ name: 'Bulk SMS (per page)', from: smsP, to: smsC + 50, cost: smsC }); }
      else r.losing.push({ name: 'Bulk SMS (per page)', price: smsP, cost: smsC });
    }
    save('priceGuardAll', { at: r.at, mode, raised: r.raised.length, losing: r.losing.length });
  });
  if (r.raised.length) reloadSettings();
  if (email && (r.raised.length || r.losing.length)) {
    const lines = [...r.raised.map(x => `${x.name}: ₦${x.from / 100} → ₦${x.to / 100} (cost ₦${x.cost / 100})`), ...r.losing.map(x => `${x.name}: price ₦${x.price / 100}, cost ₦${x.cost / 100}`)];
    tgAlert('prices', r.losing.length ? `⚠️ ${r.losing.length} price(s) below supplier cost` : `🏷️ ${r.raised.length} price(s) raised above supplier cost`, lines.slice(0, 10), 'admin/plans');
    if (config.adminEmail) mailNotice(config.adminEmail, {
      subject: r.losing.length ? `⚠️ ${r.losing.length} price${r.losing.length === 1 ? '' : 's'} below supplier cost` : `Prices raised: ${r.raised.length} (supplier costs went up)`,
      title: 'Price protection',
      intro: r.losing.length ? `${r.losing.length} of your prices are below what they cost at your supplier + ₦${minKobo / 100}. Price protection is set to “alert only”, so nothing was changed.`
        : `Your suppliers’ costs went up. These prices were raised so every order still earns at least ₦${minKobo / 100}.`,
      rows: [...r.raised.map(x => [`Raised: ${x.name}`, `${N(x.from)} → ${N(x.to)} (cost ${N(x.cost)})`]), ...r.losing.map(x => [`Below cost: ${x.name}`, `price ${N(x.price)}, cost ${N(x.cost)}`])].slice(0, 60),
      button: [`${config.publicUrl}/#admin/plans`, 'Open prices'],
    }).catch(() => {});
  }
  return r;
}

/** At checkout: a data plan now priced under its cost is re-priced at once (mode "raise"). Returns the new price or null. */
export function guardPlanNow(planId) {
  if (config.alerts.priceGuard !== 'raise') return null;
  const minKobo = minProfitKobo();
  const p = get('SELECT * FROM plans WHERE id = ? AND cost_kobo > 0 AND price_kobo < cost_kobo + ?', String(planId || ''), minKobo);
  if (!p) return null;
  const to = safePrice(p.cost_kobo, minKobo);
  run('UPDATE plans SET price_kobo = ? WHERE id = ?', to, p.id);
  tgAlert('prices', `🏷️ Price raised at checkout: ${p.network} ${p.size} ${p.type}`, [`₦${p.price_kobo / 100} → ₦${to / 100} (supplier cost ₦${p.cost_kobo / 100})`], 'admin/plans');
  return to;
}
