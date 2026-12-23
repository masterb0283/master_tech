// Price protection: once a day, compare your prices with ClubKonnect's current costs.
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
  if (config.provider !== 'clubkonnect') return { skipped: 'Only available with ClubKonnect.' };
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
  return r;
}
