// Loads ClubKonnect's real products into Master VTU and sets selling prices = cost + your markup.
//   - Data plans: every MTN / Glo / 9mobile / Airtel plan, with its PRODUCT_CODE (what ClubKonnect's DataPlan needs).
//   - Cable TV: DStv, GOtv and StarTimes packages with their PACKAGE_ID codes. Cable prices are fixed by the TV
//     companies, so customers pay the package price (plus your cable service fee); your profit is the discount.
//   - Exam PINs: which exams ClubKonnect sells right now, and the WAEC cost.
// Plans you created yourself (without a ClubKonnect code) are hidden, because they can't be delivered.
import { all, get, run, tx } from '../db.js';
import { newId, now } from '../util.js';
import { reloadSettings } from '../settings.js';
import config from '../config.js';

// Pairgate is this network's data catalog (switched on there and its plans are loaded): ClubKonnect plans are only backups.
const pairgateCatalog = network => config.pairgate.enabled && config.pairgate.networks.includes(network)
  && !!get('SELECT 1 FROM plans WHERE network = ? AND pg_plan_id IS NOT NULL AND active = 1 LIMIT 1', network);

const BASE = 'https://www.nellobytesystems.com/';
const NETWORK_KEYS = { MTN: 'MTN', Glo: 'Glo', m_9mobile: '9mobile', '9mobile': '9mobile', Airtel: 'Airtel' };
const TV_KEYS = { DStv: 'DStv', GOtv: 'GOtv', Startimes: 'StarTimes', StarTimes: 'StarTimes' };

export async function list(endpoint) {
  const userId = process.env.CLUBKONNECT_USER_ID;
  if (!userId) throw new Error('CLUBKONNECT_USER_ID is not set in .env.');
  if (process.env.NODE_TEST_CONTEXT && !userId.startsWith('CKTEST')) throw new Error('Blocked: tests must never call the real ClubKonnect account.');
  const url = new URL(endpoint, BASE); url.searchParams.set('UserID', userId);
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { throw new Error(`ClubKonnect sent an unreadable list from ${endpoint}.`); }
  if (data.status && !data.MOBILE_NETWORK && !data.TV_ID && !data.EXAM_TYPE) throw new Error(`ClubKonnect: ${data.status}`);
  return data;
}

/** "1GB - Monthly (SME Data)" → { size: "1GB", validity: "30 days" } */
export function parsePlanName(name) {
  const m = /([\d.]+)\s*(MB|GB|TB)/i.exec(name);
  const size = m ? `${+m[1]}${m[2].toUpperCase()}` : null;
  let v = (/-\s*([^(]+?)\s*(\(|$)/.exec(name)?.[1] || '').trim();
  const words = { daily: '1 day', weekly: '7 days', monthly: '30 days', yearly: '365 days', annual: '365 days' };
  v = words[v.toLowerCase()] || v.replace(/\bdays?\b/i, m2 => m2.toLowerCase());
  // "2.5GB 2-day Plan - 2 days" or "150GB Month Plan - 60 days": keep only the last "N days" (or "N months").
  const d = [...name.matchAll(/(\d+)\s*days?\b/gi)].pop(), mo = /(\d+)\s*months?\b/i.exec(name);
  if (d && /plan|-/i.test(v)) v = `${+d[1]} day${+d[1] === 1 ? '' : 's'}`;
  else if (!/^\d+ days?$/.test(v) && mo) v = `${+mo[1] * 30} days`;
  return { size, validity: v.slice(0, 30) || '—' };
}
const planType = (dataType, name) => (/sme/i.test(dataType) ? 'SME' : /corporate/i.test(name) ? 'Corporate' : 'Gifting');

/** Selling price in kobo: cost + markup %, at least cost + minimum profit, rounded up to the next ₦5. */
export function sellingPrice(costNaira, { markupPercent, minProfit }) {
  const target = Math.max(costNaira * (1 + markupPercent / 100), costNaira + minProfit);
  return Math.ceil(target / 5) * 5 * 100;
}

/**
 * @param {{ markupPercent: number, minProfit: number, updatePrices: boolean }} opts
 *   updatePrices: also re-price plans you already have (otherwise only new plans get the markup price, and existing
 *   ones are only raised if they would sell below cost).
 */
export async function syncFromClubKonnect({ markupPercent = 5, minProfit = 10, updatePrices = false } = {}) {
  const [plansData, cableData, waecData, jambData, epinData, betData] = await Promise.all([
    list('APIDatabundlePlansV2.asp'), list('APICableTVPackagesV2.asp'), list('APIWAECPackagesV2.asp').catch(() => null), list('APIJAMBPackagesV2.asp').catch(() => null),
    list('APIEPINDiscountV2.asp').catch(() => null), list('APIBettingCompaniesV2.asp').catch(() => null),
  ]);
  const opts = { markupPercent, minProfit };
  const summary = { plansAdded: 0, plansUpdated: 0, plansHidden: 0, cablePackages: 0, exams: [] };

  tx(() => {
    /* ---- Data plans ---- */
    const seen = new Set();
    for (const [key, groups] of Object.entries(plansData.MOBILE_NETWORK || {})) {
      const network = NETWORK_KEYS[key];
      if (!network) continue;
      for (const g of groups) for (const p of g.PRODUCT || []) {
        const { size, validity } = parsePlanName(p.PRODUCT_NAME);
        const cost = Number(p.PRODUCT_AMOUNT);
        if (!size || !(cost > 0) || !p.PRODUCT_CODE) continue;
        const code = String(p.PRODUCT_CODE);
        seen.add(`${network}|${code}`);
        const costKobo = Math.round(cost * 100), price = sellingPrice(cost, opts);
        const existing = get('SELECT * FROM plans WHERE network = ? AND provider_code = ?', network, code);
        if (existing?.pg_plan_id) {
          // Bought from Pairgate first: its price follows Pairgate's cost; just keep ClubKonnect's cost for the backup.
          run('UPDATE plans SET ck_cost_kobo = ?, provider_name = ? WHERE id = ?', costKobo, p.PRODUCT_NAME, existing.id);
          summary.plansUpdated++;
        } else if (existing) {
          const newPrice = updatePrices || existing.price_kobo <= costKobo ? price : existing.price_kobo;
          run('UPDATE plans SET cost_kobo = ?, price_kobo = ?, size = ?, validity = ?, type = ?, provider_name = ? WHERE id = ?',
            costKobo, newPrice, size, validity, planType(p.DATA_TYPE, p.PRODUCT_NAME), p.PRODUCT_NAME, existing.id);
          summary.plansUpdated++;
        } else {
          const hide = pairgateCatalog(network) ? 1 : 0; // Pairgate's next sync shows it if Pairgate sells the same plan
          run('INSERT INTO plans (id, network, type, size, price_kobo, validity, active, provider_code, cost_kobo, provider_name, hidden_by_pg) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
            newId('p'), network, planType(p.DATA_TYPE, p.PRODUCT_NAME), size, price, validity, hide ? 0 : 1, code, costKobo, p.PRODUCT_NAME, hide);
          summary.plansAdded++;
        }
      }
    }
    // Plans ClubKonnect no longer sells, and your own plans without a code, can't be delivered: hide them.
    for (const p of all('SELECT id, network, provider_code, pg_plan_id, hm_plan_id, active FROM plans')) {
      const gone = p.provider_code && !seen.has(`${p.network}|${p.provider_code}`);
      if (gone && p.pg_plan_id) { run('UPDATE plans SET provider_code = NULL, ck_cost_kobo = NULL WHERE id = ?', p.id); continue; } // Pairgate still sells it: just no backup
      if ((!p.provider_code && !p.pg_plan_id && !p.hm_plan_id || gone) && p.active) {
        run('UPDATE plans SET active = 0 WHERE id = ?', p.id); summary.plansHidden++;
      }
    }

    /* ---- Cable TV ---- */
    const providersSynced = new Set();
    for (const [key, groups] of Object.entries(cableData.TV_ID || {})) {
      const tv = TV_KEYS[key];
      if (!tv) continue; // e.g. Showmax: not offered in Master VTU
      const pkgs = groups.flatMap(g => g.PRODUCT || []).filter(x => Number(x.PACKAGE_AMOUNT) > 0 && Number(x.PACKAGE_AMOUNT) <= 200_000);
      if (!pkgs.length) continue;
      if (!providersSynced.has(tv)) { run('DELETE FROM cable_packages WHERE provider = ?', tv); providersSynced.add(tv); }
      pkgs.forEach((x, i) => {
        const face = Math.round(Number(x.PACKAGE_AMOUNT) * 100);
        const cost = Math.round(Number(x.PRODUCT_DISCOUNT_AMOUNT || x.PACKAGE_AMOUNT) * 100);
        const name = String(x.PACKAGE_NAME).replace(/\s*-\s*N[\d,]+(\.\d+)?\s*$/i, '').trim().slice(0, 60);
        run('INSERT OR REPLACE INTO cable_packages (provider, name, code, cost_kobo, price_kobo, sort) VALUES (?,?,?,?,?,?)', tv, name, String(x.PACKAGE_ID), cost, face, i);
        summary.cablePackages++;
      });
    }
    // Old saved cable price edits were for the built-in package names: drop them.
    if (providersSynced.size) run(`DELETE FROM settings WHERE key = 'cablePrices'`);

    /* ---- Exam PINs ---- */
    const exams = [], costs = {};
    const waec = waecData?.EXAM_TYPE?.find(x => x.PRODUCT_CODE === 'waecdirect');
    if (waec) { exams.push('waec'); costs.waec = Number(waec.PRODUCT_AMOUNT); }
    summary.exams = exams;
    const save = (key, value) => run(`INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?,?,?,?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`, key, JSON.stringify(value), now(), 'clubkonnect-sync');
    // JAMB types and costs are added right after by refreshCkExtras (src/internet.js); keep what it found last time.
    const prevExams = JSON.parse(get(`SELECT value FROM settings WHERE key = 'providerExams'`)?.value || '[]');
    const prevCosts = JSON.parse(get(`SELECT value FROM settings WHERE key = 'examCosts'`)?.value || '{}');
    for (const id of ['jamb', 'jambmock']) if (jambData?.EXAM_TYPE?.length && prevExams.includes(id)) { exams.push(id); if (prevCosts[id]) costs[id] = prevCosts[id]; }
    save('providerExams', exams);
    save('examCosts', costs);
    // Make sure no exam PIN sells below cost.
    const saved = get(`SELECT value FROM settings WHERE key = 'examPrices'`);
    const prices = saved ? JSON.parse(saved.value) : {};
    for (const [id, cost] of Object.entries(costs)) {
      const target = sellingPrice(cost, opts) / 100;
      if (updatePrices || !(prices[id] > cost)) prices[id] = target;
    }
    save('examPrices', prices);

    /* ---- Recharge cards: what ClubKonnect charges per ₦1 of card value (card prices follow automatically) ---- */
    const rates = {};
    for (const [key, items] of Object.entries(epinData?.MOBILE_NETWORK || {})) {
      const network = NETWORK_KEYS[key], r = Number(items?.[0]?.PRODUCT_DISCOUNT_AMOUNT);
      if (network && r > 0.5 && r <= 1) rates[network] = r;
    }
    if (Object.keys(rates).length) { save('rechargeRates', rates); summary.rechargeRates = rates; }

    /* ---- Betting companies: codes, names, rates and limits ---- */
    const betList = Array.isArray(betData) ? betData : (betData?.BETTING_COMPANY || betData?.BETTING_TYPE || betData?.PRODUCT || Object.values(betData || {}).find(Array.isArray) || []);
    const companies = betList.map(x => ({
      code: String(x.PRODUCT_CODE || x.ID || x.CODE || '').trim(), name: String(x.PRODUCT_DESCRIPTION || x.PRODUCT_NAME || x.NAME || '').trim(),
      rate: Number(x.PRODUCT_DISCOUNT_AMOUNT) > 0.5 && Number(x.PRODUCT_DISCOUNT_AMOUNT) <= 1 ? Number(x.PRODUCT_DISCOUNT_AMOUNT) : 1,
      min: Number(x.MINAMOUNT) > 0 ? Number(x.MINAMOUNT) : 100, max: Number(x.MAXAMOUNT) > 0 ? Number(x.MAXAMOUNT) : 5000,
    })).filter(c => c.code && c.name);
    if (companies.length) { save('bettingCompanies', companies); summary.bettingCompanies = companies.length; }
    save('clubkonnectSync', { at: now(), markupPercent, minProfit, ...summary });
  });

  reloadSettings();
  return summary;
}

export const lastSync = () => { const r = get(`SELECT value FROM settings WHERE key = 'clubkonnectSync'`); return r ? JSON.parse(r.value) : null; };
