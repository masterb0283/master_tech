// AirtimeNigeria as the fourth data supplier: each plan already sold through Pairgate or Husmodata is linked to the
// same AirtimeNigeria plan (network, size, days, type). The plan's cost becomes the cheapest of the linked suppliers and
// its price follows (your markup; admin-set prices are kept unless they would lose money). AirtimeNigeria-only and
// special plans (TikTok, social, night, broadband…) are never added. Runs after every Pairgate + Husmodata sync.
import { all, get, run, tx } from '../db.js';
import { now } from '../util.js';
import { anOn, anPlans, NET } from './airtimenigeria.js';
import { cheapestCost } from './linkSync.js';
import { sizeOf, daysOf, sameType, priceFor, pricing } from './pairgateSync.js';
import { sensibleSize } from './husmodataSync.js';

export const AN_SYNC_VERSION = 1; // raise to re-sync once after a deploy that changes how plans are read
const save = value => run(`INSERT INTO settings (key, value, updated_at, updated_by) VALUES ('airtimenigeriaSync',?,?,'airtimenigeria')
  ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`, JSON.stringify(value), now());
export const lastAnSync = () => { try { return JSON.parse(get(`SELECT value FROM settings WHERE key = 'airtimenigeriaSync'`)?.value || 'null'); } catch { return null; } };

// Bundles that only work for some apps, at night, on routers…: never stand in for a normal plan.
const SPECIAL = /social|tiktok|youtube|instagram|whatsapp|facebook|night|nite|weekend|broadband|router|mifi|digital|voice|call|mins?\b|minutes|xtra|bonus|\+/i;
/** "MTN: 1GB|SME|30days" → SME; DIRECT → Gifting; EDS (Airtel) and CG → CG; AWO → Awoof; no word (Glo) → Gifting. */
export const anType = summary => {
  const parts = String(summary || '').split('|').map(s => s.trim().toUpperCase());
  if (parts.includes('AWO') || parts.includes('AWOOF')) return 'Awoof';
  if (parts.includes('SME')) return 'SME';
  if (parts.includes('CG') || parts.includes('EDS')) return 'CG';
  return 'Gifting';
};

/** AirtimeNigeria's plans as offers (normal plans only), the cheapest per network, size, days and type. */
export function anOffersFrom(list) {
  const best = new Map();
  for (const p of list || []) {
    const network = NET[String(p.network_operator || '').toLowerCase()];
    const costKobo = Math.round(Number(p.regular_price) * 100);
    const summary = String(p.plan_summary || '');
    if (!network || !(costKobo > 0) || !p.package_code || SPECIAL.test(summary.replace(/^[^:]*:/, '')) || String(p.currency || 'NGN').toUpperCase() !== 'NGN') continue;
    const size = sensibleSize(sizeOf(summary), costKobo), days = daysOf(String(p.validity || ''));
    if (!size || !days) continue;
    const offer = { network, code: String(p.package_code), size, days, type: anType(summary), costKobo, name: summary.slice(0, 60) };
    const k = `${network}|${size}|${days}|${offer.type}`;
    if (!best.has(k) || best.get(k).costKobo > costKobo) best.set(k, offer);
  }
  return [...best.values()];
}

/** The plan's cost from every supplier linked to it right now: the cheapest wins. */
// (AirtimeNigeria's own link counts here even while it is being linked, so anOn() isn't required for it.)
const cheapest = p => Math.min(cheapestCost({ ...p, an_code: null }), p.an_code && p.an_cost_kobo > 0 ? p.an_cost_kobo : Infinity);

let running = null;
export const syncAirtimeNigeria = () => (running ||= syncNow().finally(() => { running = null; }));
async function syncNow() {
  const opts = pricing(), at = now();
  const linked = all('SELECT * FROM plans WHERE an_code IS NOT NULL');
  const reprice = id => {
    const p = get('SELECT * FROM plans WHERE id = ?', id), cost = cheapest(p);
    if (Number.isFinite(cost)) run('UPDATE plans SET cost_kobo = ?, price_kobo = ? WHERE id = ?', cost, priceFor(p, cost, opts), id);
  };
  if (!anOn()) {
    tx(() => { for (const p of linked) { run('UPDATE plans SET an_code = NULL, an_cost_kobo = NULL, an_name = NULL WHERE id = ?', p.id); reprice(p.id); } });
    const summary = { at, v: AN_SYNC_VERSION, off: true, unlinked: linked.length };
    save(summary);
    return summary;
  }
  const offers = anOffersFrom(await anPlans());
  const summary = { at, v: AN_SYNC_VERSION, offers: offers.length, linked: 0, cheapest: 0, unlinked: 0 };
  tx(() => {
    const kept = new Set();
    // Normal plans sold today through Pairgate or Husmodata (special ones, e.g. "1GB + 1GB YouTube", are left alone).
    const rows = all('SELECT * FROM plans WHERE active = 1 AND (pg_plan_id IS NOT NULL OR hm_plan_id IS NOT NULL)')
      .filter(p => !SPECIAL.test(`${p.pg_name || ''} ${p.hm_name || ''}`));
    for (const o of offers.sort((a, b) => a.costKobo - b.costKobo)) {
      const row = rows.filter(p => !kept.has(p.id) && p.network === o.network && sizeOf(p.size) === o.size && daysOf(p.validity) === o.days && sameType(p.type, o.type))
        .sort((a, b) => (b.an_code === o.code) - (a.an_code === o.code) || a.cost_kobo - b.cost_kobo)[0];
      if (!row) continue;
      kept.add(row.id);
      run('UPDATE plans SET an_code = ?, an_cost_kobo = ?, an_name = ? WHERE id = ?', o.code, o.costKobo, o.name, row.id);
      reprice(row.id);
      summary.linked++;
      if (o.costKobo < cheapest({ ...row, an_code: null })) summary.cheapest++;
    }
    for (const p of linked) if (!kept.has(p.id)) { run('UPDATE plans SET an_code = NULL, an_cost_kobo = NULL, an_name = NULL WHERE id = ?', p.id); reprice(p.id); summary.unlinked++; }
  });
  save(summary);
  return summary;
}
