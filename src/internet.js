// Internet subscriptions: renew a Smile home/office internet account (data plans, voice bundles or airtime) from the
// wallet. It works like cable TV: the customer enters their Smile account ID, we check the name, they choose a plan.
// ClubKonnect sells Smile at face value minus a discount (about 7%), which is the store's profit. Customers pay the
// plan's face value. The plan list (codes, names, prices, discount) comes from ClubKonnect and is refreshed once a day
// (src/alerts.js) and by "Sync from ClubKonnect"; until it has been loaded once, the service stays hidden.
// Spectranet: ClubKonnect lists it but currently has no packages, so it isn't offered.
import config from './config.js';
import { run, get } from './db.js';
import { list, sellingPrice } from './providers/clubkonnectSync.js';
import { reloadSettings } from './settings.js';
import { EXAMS } from './catalog.js';
import { now } from './util.js';

export const ISP = { smile: { id: 'smile', name: 'Smile', color: '#E4007C' } };

const save = (key, value, by) => run(`INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?,?,?,?)
  ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`, key, JSON.stringify(value), now(), by);
const loadJson = key => { try { return JSON.parse(get('SELECT value FROM settings WHERE key = ?', key)?.value || 'null'); } catch { return null; } };

/** "SmileMINI 1GB for 1days - 450 Naira" → { name: "SmileMINI 1GB", validity: "1 day" } */
export function parseSmileName(raw) {
  const s = String(raw || '').replace(/\s*-\s*[\d,]+(\.\d+)?\s*Naira\s*$/i, '').trim();
  const m = /\s+for\s+(\d+)\s*days?\b/i.exec(s);
  const days = m ? +m[1] : null;
  const name = (m ? s.slice(0, m.index) + s.slice(m.index + m[0].length) : s).replace(/\s{2,}/g, ' ').trim();
  return { name: name.slice(0, 60), validity: days ? (days === 1 ? '1 day' : `${days} days`) : '' };
}

/** ClubKonnect's Smile list → { plans: [{code, name, type, validity, price, cost}], airtime: {min, max, rate} | null } */
export function parseSmileList(data) {
  const groups = Object.values(data?.MOBILE_NETWORK || {}).flat();
  const items = groups.flatMap(g => g?.PRODUCT || []);
  const plans = [];
  let airtime = null;
  for (const x of items) {
    const rate = Number(x.PRODUCT_DISCOUNT);
    const d = rate > 0 && rate < 0.5 ? rate : 0; // "0.07" = 7% off the face value
    const type = String(x.PRODUCT_TYPE || '').toLowerCase();
    if (type === 'airtime' || x.PACKAGE_ID === 'airtime') {
      airtime = { min: Math.max(100, Number(x.MINAMOUNT) || 100), max: Math.min(50_000, Number(x.MAXAMOUNT) || 50_000), rate: d };
      continue;
    }
    const price = Number(x.PACKAGE_AMOUNT);
    if (!x.PACKAGE_ID || !(price > 0 && price <= 500_000)) continue;
    const { name, validity } = parseSmileName(x.PACKAGE_NAME);
    plans.push({ code: String(x.PACKAGE_ID), name, type: type === 'voice' ? 'voice' : 'data', validity, price, cost: Math.round(price * (1 - d) * 100) / 100 });
  }
  plans.sort((a, b) => a.price - b.price);
  return { plans, airtime };
}

/** The saved Smile catalog, or null when it hasn't been loaded (or the service can't be sold). */
export function smileCatalog() {
  const c = config.internet?.smile;
  return c && (c.plans?.length || c.airtime) ? c : null;
}
export const internetReady = () => config.services.internet !== false && !!smileCatalog();

/** For the app: what can be bought. */
export function publicInternet() {
  if (!internetReady()) return null;
  const c = smileCatalog();
  return {
    providers: [{
      id: 'smile', name: 'Smile', color: ISP.smile.color,
      plans: (c.plans || []).map(p => ({ code: p.code, name: p.name, type: p.type, validity: p.validity, price: p.price })),
      airtime: c.airtime ? { min: c.airtime.min, max: c.airtime.max } : null,
    }],
  };
}

export const smilePlan = code => smileCatalog()?.plans?.find(p => p.code === String(code)) || null;

/**
 * Daily refresh of the ClubKonnect lists that aren't part of the price check: Smile plans and the JAMB e-PIN types.
 * Never throws; returns a short summary.
 */
export async function refreshCkExtras() {
  if (config.provider !== 'clubkonnect') return { skipped: 'Only with ClubKonnect.' };
  const out = {};
  const [smile, jamb] = await Promise.all([list('APISmilePackagesV2.asp').catch(e => ({ error: e.message })), list('APIJAMBPackagesV2.asp').catch(e => ({ error: e.message }))]);
  if (!smile.error) {
    const c = parseSmileList(smile);
    if (c.plans.length || c.airtime) { save('internet', { smile: { ...c, at: now() } }, 'clubkonnect'); out.smilePlans = c.plans.length; }
  } else out.smileError = smile.error;
  if (!jamb.error && Array.isArray(jamb.EXAM_TYPE)) out.exams = applyJambList(jamb, 'clubkonnect');
  else if (jamb.error) out.jambError = jamb.error;
  reloadSettings();
  return out;
}

const JAMB_TYPES = { jamb: 'utme-no-mock', jambmock: 'utme-mock' };
/** Marks which JAMB e-PINs ClubKonnect sells now, saves their costs and keeps their prices above cost. */
export function applyJambList(jambData, by) {
  const exams = new Set(loadJson('providerExams') || ['waec']);
  const costs = loadJson('examCosts') || {};
  const prices = loadJson('examPrices') || {};
  const minProfit = Number(config.alerts?.priceMinProfit) || 10;
  for (const [id, code] of Object.entries(JAMB_TYPES)) {
    const row = jambData.EXAM_TYPE.find(x => x.PRODUCT_CODE === code);
    const cost = Number(row?.PRODUCT_AMOUNT);
    if (!(cost > 0)) { exams.delete(id); delete costs[id]; continue; }
    exams.add(id); costs[id] = cost;
    const price = prices[id] ?? EXAMS.find(e => e.id === id)?.price ?? 0;
    if (price < cost + minProfit) prices[id] = Math.max(sellingPrice(cost, { markupPercent: 5, minProfit }) / 100, Math.ceil((cost + minProfit) / 50) * 50);
  }
  save('providerExams', [...exams], by);
  save('examCosts', costs, by);
  save('examPrices', prices, by);
  return [...exams];
}
