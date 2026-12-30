// Cheaper ways to get the same data, worked out from the plans on sale (prices as this customer pays them):
//   - "cheaper": for a plan, the cheapest other plan (or 2-bundle combo) on the same network with the same data and the
//     same validity, when it saves at least ₦100. The app offers to switch before payment.
//   - "dear": an SME / CG / Corporate plan with a single plan at least 25% cheaper (not an Awoof promo), so it is hidden
//     from the plan lists (e.g. MTN SME 10GB at ₦7,420 when Gifting 10GB is ₦4,500). Gifting and Awoof are never hidden:
//     Gifting works on every line (SME doesn't), and some customers need it. Nothing is switched off: it still sells by
//     direct link.
//   - combos: "10GB (5GB × 2)", two bundles of a plan bought together, shown when that is at least ₦100 cheaper than
//     every single plan with the same data and validity. They are two normal orders (own receipts, own refunds). Awoof
//     promos are never doubled (networks often allow one per number).
import config from './config.js';

const SAVE_MIN = 100; // ₦
export const sizeGB = s => {
  const m = /^([\d.]+)\s*(MB|GB|TB)$/i.exec(String(s || '').trim());
  if (!m) return 0;
  const v = parseFloat(m[1]), u = m[2].toUpperCase();
  return u === 'MB' ? v / 1000 : u === 'TB' ? v * 1000 : v;
};
export const planDays = p => {
  const m = /(\d+)\s*(day|week|month|year)/i.exec(`${p.validity || ''} ${p.providerName || ''}`);
  if (!m) return 30;
  const n = +m[1], u = m[2].toLowerCase();
  return u === 'week' ? n * 7 : u === 'month' ? n * 30 : u === 'year' ? n * 365 : n;
};
// Night, social-app and bonus bundles aren't the same thing as plain data, so they are never compared or combined.
// Free call minutes on top ("10GB + 10mins") still make it the same data, so they don't count.
const special = p => /night|nite|weekend|social|youtube|tiktok|whatsapp|instagram|facebook|opera|airtime|\+/i
  .test(`${p.size} ${p.providerName || ''} ${p.validity || ''}`.replace(/\s*\+\s*[\d.]+\s*(mins?|minutes)\b/gi, ''));
const key = (p, gb = sizeGB(p.size)) => `${p.network}|${Math.round(gb * 1000)}|${planDays(p)}`;
const isAwoof = p => /awoof/i.test(p.type);
const hideable = p => !/gift|awoof/i.test(p.type); // SME, CG, Corporate…
const label = gb => (gb >= 1 ? `${+gb.toFixed(2)}GB` : `${Math.round(gb * 1000)}MB`);

/** Adds `cheaper` / `dear` to the plans (in place) and returns the combos to offer. plans: public plans, price in ₦. */
export function planExtras(plans) {
  const plain = plans.filter(p => sizeGB(p.size) > 0 && !special(p));
  const singles = new Map(); // key -> plans
  for (const p of plain) { const k = key(p); if (!singles.has(k)) singles.set(k, []); singles.get(k).push(p); }
  for (const l of singles.values()) l.sort((a, b) => a.price - b.price);

  const combos = [];
  if (config.dataCombos !== false) {
    const best = new Map(); // key of the doubled size -> cheapest combo
    for (const b of plain) {
      const days = planDays(b);
      if (days < 7 || isAwoof(b)) continue; // daily bundles don't stack usefully; Awoof is often one per number
      const gb = sizeGB(b.size) * 2, k = key(b, gb), single = singles.get(k)?.[0];
      if (!single) continue; // only sizes that are on sale anyway ("10GB"), so the list doesn't fill with odd sizes
      const price = Math.round(b.price * 2 * 100) / 100;
      if (price > single.price - SAVE_MIN) continue;
      if (!best.has(k) || price < best.get(k).price) {
        best.set(k, { id: `combo:${b.id}`, combo: { planId: b.id, times: 2, each: b.size, eachPrice: b.price }, network: b.network, type: b.type,
          size: label(gb), validity: b.validity, price });
      }
    }
    combos.push(...best.values());
  }

  const comboAt = new Map(combos.map(c => [key(c), c]));
  for (const p of plain) {
    const k = key(p);
    const single = singles.get(k).find(x => x.id !== p.id);
    const combo = comboAt.get(k);
    const alt = [single, combo].filter(x => x && x.price <= p.price - SAVE_MIN).sort((a, b) => a.price - b.price)[0];
    if (!alt) continue;
    p.cheaper = { id: alt.id, price: alt.price, type: alt.type, size: alt.size, ...(alt.combo ? { combo: true, each: alt.combo.each } : {}) };
    const firm = singles.get(k).find(x => x.id !== p.id && !isAwoof(x)); // the cheapest non-promo twin
    if (config.hideDearPlans !== false && hideable(p) && firm && firm.price <= p.price * 0.75) p.dear = true;
  }
  return combos;
}
