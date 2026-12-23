// Husmodata as a third data supplier. Each Pairgate plan is matched to the same Husmodata plan (network, size, days,
// type); its cost becomes the cheaper of the two and its price follows (your markup; admin-set prices are kept unless
// they would lose money). Husmodata plans Pairgate doesn't sell (e.g. cheap 9mobile Awoof) are added as their own plans.
// Runs right after every Pairgate sync. With Husmodata switched off (HUSMODATA_ENABLED) every link is undone.
import { all, get, run, tx } from '../db.js';
import { newId, now } from '../util.js';
import { NETWORKS } from '../catalog.js';
import { husmodataOn, husmodataPlans } from './husmodata.js';
import { sizeOf, daysOf, sameType, validityOf, priceFor, pricing, pairgateSells } from './pairgateSync.js';

const NET_KEYS = { MTN_PLAN: 'MTN', GLO_PLAN: 'Glo', AIRTEL_PLAN: 'Airtel', '9MOBILE_PLAN': '9mobile' };
// SME2 and DATA SHARE are SME-style data; "CORPORATE GIFTING" is what Pairgate calls CG.
export const hmType = t => {
  const s = String(t || '').toLowerCase();
  if (s.includes('awoof')) return 'Awoof';
  if (s.includes('corporate') || s === 'cg') return 'CG';
  if (s.includes('sme') || s.includes('share')) return 'SME';
  return 'Gifting';
};
export const hmDays = v => {
  const s = String(v || '').toLowerCase();
  const m = /(\d+)\s*month/.exec(s), w = /(\d+)\s*week/.exec(s);
  if (m) return +m[1] * 30;
  if (w) return +w[1] * 7;
  return daysOf(s.replace(/^[\s-]+/, ''));
};
const save = value => run(`INSERT INTO settings (key, value, updated_at, updated_by) VALUES ('husmodataSync',?,?,'husmodata')
  ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`, JSON.stringify(value), now());
export const lastHusmodataSync = () => { try { return JSON.parse(get(`SELECT value FROM settings WHERE key = 'husmodataSync'`)?.value || 'null'); } catch { return null; } };

const isHmOnly = p => !p.provider_code && !p.pg_plan_id && p.hm_plan_id;
/** Undo one plan's Husmodata link: a Husmodata-only plan is switched off, a linked plan goes back to Pairgate's cost. */
function unlink(p, opts) {
  if (isHmOnly(p)) { if (p.active) run('UPDATE plans SET active = 0 WHERE id = ?', p.id); return; }
  const cost = p.pg_cost_kobo ?? p.ck_cost_kobo ?? p.cost_kobo;
  run('UPDATE plans SET hm_plan_id = NULL, hm_network = NULL, hm_cost_kobo = NULL, hm_name = NULL, cost_kobo = ?, price_kobo = ? WHERE id = ?',
    cost, cost != null ? priceFor(p, cost, opts) : p.price_kobo, p.id);
}

/** Extra words in a validity like "--1days Night Plan" ("Night Plan"): such plans are special and never stand in for a
 * normal plan of the same size. */
const rawNote = v => String(v || '').replace(/^[\s-]+/, '').replace(/\d+\s*(days?|weeks?|months?)\b/i, '').replace(/[()[\]\-–,]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 30);
// Plans that don't work on an ordinary prepaid phone line: never sold.
/** Husmodata sometimes mislabels a size (MTN "2.5MB" for ₦725 is really 2.5GB). A size whose price makes no sense
 *  is corrected when the other unit fits normal prices, otherwise the plan is skipped (null). Normal: ₦15–₦4,000 per GB. */
export function sensibleSize(size, costKobo) {
  const m = /^([\d.]+)(MB|GB|TB)$/.exec(String(size || '')); if (!m) return size;
  const n = Number(m[1]), naira = costKobo / 100;
  const perGb = { MB: naira / (n / 1024), GB: naira / n, TB: naira / (n * 1024) }[m[2]];
  const ok = v => v >= 15 && v <= 4000; // night / social bundles can be very cheap per GB
  if (ok(perGb) || !(n > 0)) return size;
  if (m[2] === 'MB' && ok(naira / n)) return `${n}GB`;         // "2.5MB" for ₦725 → 2.5GB
  if (m[2] === 'GB' && ok(naira / (n / 1024))) return `${n}MB`; // "500GB" for ₦150 → 500MB
  // Small plans (under 1GB) cost more per GB: allow up to ₦20,000/GB for them before calling it wrong.
  if (m[2] === 'MB' && n < 1024 && perGb <= 20_000) return size;
  return null;
}
export const HM_SYNC_VERSION = 2; // raise to re-sync once after a deploy that changes how plans are read
export const hmUnsellable = v => /postpaid|router|mifi|modem|ultra/i.test(String(v || ''));
// Notes that are only labels, not a different kind of plan.
const LABEL = /^(weekly|monthly|daily|weekly plan|monthly plan|daily plan|c\.? ?g|direct data|xtra special tariff|special|data|plan)$/i;
export const hmNote = v => { const n = rawNote(v); return !/[a-z]{2}/i.test(n) || LABEL.test(n.replace(/\.$/, '')) ? '' : n; };
/** Husmodata's plans as offers, the cheapest per network, size, days, type and note. Husmodata groups each network's
 * plans by type ({ SME: [...], GIFTING: [...], ALL: [...] }); a plain list works too. */
export function offersFrom(dataplans) {
  const best = new Map(), seen = new Set();
  for (const [key, groups] of Object.entries(dataplans || {})) {
    const network = NET_KEYS[String(key).toUpperCase()];
    if (!network || !groups) continue;
    const lists = Array.isArray(groups) ? [groups] : Object.values(groups).filter(Array.isArray);
    for (const p of lists.flat()) {
      const costKobo = Math.round(Number(p.plan_amount) * 100), size = sensibleSize(sizeOf(p.plan), costKobo), days = hmDays(p.month_validate);
      const planId = String(p.dataplan_id ?? p.id ?? '');
      if (!(costKobo > 0) || !size || !days || !planId || !(Number(p.network) > 0) || seen.has(planId) || hmUnsellable(`${p.month_validate} ${p.plan} ${p.plan_type}`)) continue;
      seen.add(planId);
      const note = hmNote(p.month_validate);
      const offer = { network, planId, hmNetwork: Number(p.network), size, days, note, type: hmType(p.plan_type), costKobo,
        name: (note ? `${size} ${note}` : `${size} ${String(p.plan_type || '').trim()}`).slice(0, 60) };
      const k = `${network}|${size}|${days}|${offer.type}|${note.toLowerCase()}`;
      if (!best.has(k) || best.get(k).costKobo > costKobo) best.set(k, offer);
    }
  }
  return [...best.values()];
}

let running = null;
export const syncHusmodata = () => (running ||= syncNow().finally(() => { running = null; }));
async function syncNow() {
  const opts = pricing(), at = now();
  if (!husmodataOn()) {
    const linked = all('SELECT * FROM plans WHERE hm_plan_id IS NOT NULL');
    tx(() => { for (const p of linked) unlink(p, opts); });
    const summary = { at, off: true, unlinked: linked.length };
    save(summary);
    return summary;
  }
  const offers = offersFrom(await husmodataPlans());
  const summary = { at, v: HM_SYNC_VERSION, offers: offers.length, linked: 0, added: 0, cheaper: 0, unlinked: 0, networks: {} };
  tx(() => {
    for (const network of Object.keys(NETWORKS)) {
      const mine = offers.filter(o => o.network === network);
      const linkedHere = all('SELECT * FROM plans WHERE network = ? AND hm_plan_id IS NOT NULL', network);
      // Husmodata is matched only against Pairgate's catalog: without Pairgate on this network, undo its links.
      if (!pairgateSells(network)) { for (const p of linkedHere) unlink(p, opts); summary.unlinked += linkedHere.length; continue; }
      if (!mine.length) continue; // Husmodata sent nothing for this network: keep everything as it is
      const kept = new Set(), s = { offers: mine.length, linked: 0, added: 0, cheaper: 0 };
      // Cheapest first, so the cheapest Husmodata plan gets the best-matching Pairgate plan.
      for (const o of mine.sort((a, b) => a.costKobo - b.costKobo)) {
        const fits = p => !kept.has(p.id) && o.size === sizeOf(p.size) && o.days === daysOf(p.validity) && sameType(p.type, o.type);
        // Special plans (night, weekend…) are only ever their own Husmodata plans.
        let row = o.note ? null : all('SELECT * FROM plans WHERE network = ? AND active = 1 AND pg_plan_id IS NOT NULL', network).filter(fits)
          .sort((a, b) => (b.hm_plan_id === o.planId) - (a.hm_plan_id === o.planId) || (a.pg_cost_kobo ?? 1e12) - (b.pg_cost_kobo ?? 1e12))[0];
        if (row) {
          const cost = Math.min(o.costKobo, row.pg_cost_kobo ?? o.costKobo);
          run('UPDATE plans SET hm_plan_id = ?, hm_network = ?, hm_cost_kobo = ?, hm_name = ?, cost_kobo = ?, price_kobo = ? WHERE id = ?',
            o.planId, o.hmNetwork, o.costKobo, o.name, cost, priceFor(row, cost, opts), row.id);
          if (row.hm_plan_id !== o.planId) s.linked++;
          if (o.costKobo < (row.pg_cost_kobo ?? Infinity)) s.cheaper++;
          kept.add(row.id);
          continue;
        }
        // Pairgate doesn't sell it: a Husmodata-only plan (the same one as last time if it exists).
        row = all('SELECT * FROM plans WHERE network = ? AND provider_code IS NULL AND pg_plan_id IS NULL AND hm_plan_id IS NOT NULL', network)
          .filter(p => fits(p) && (p.hm_name || '') === o.name)
          .sort((a, b) => (b.hm_plan_id === o.planId) - (a.hm_plan_id === o.planId) || b.active - a.active)[0];
        if (row) {
          run('UPDATE plans SET hm_plan_id = ?, hm_network = ?, hm_cost_kobo = ?, hm_name = ?, cost_kobo = ?, price_kobo = ?, validity = ?, active = 1 WHERE id = ?',
            o.planId, o.hmNetwork, o.costKobo, o.name, o.costKobo, priceFor(row, o.costKobo, opts), validityOf(o.days), row.id);
          kept.add(row.id);
          continue;
        }
        const id = newId('p');
        run(`INSERT INTO plans (id, network, type, size, price_kobo, validity, active, cost_kobo, hm_plan_id, hm_network, hm_cost_kobo, hm_name)
          VALUES (?,?,?,?,?,?,1,?,?,?,?,?)`, id, network, o.type, o.size, priceFor(null, o.costKobo, opts), validityOf(o.days),
        o.costKobo, o.planId, o.hmNetwork, o.costKobo, o.name);
        kept.add(id); s.added++;
      }
      // Links Husmodata no longer offers (or now covered by a Pairgate plan) are undone.
      for (const p of linkedHere) if (!kept.has(p.id)) { unlink(p, opts); summary.unlinked++; }
      for (const k of ['linked', 'added', 'cheaper']) summary[k] += s[k];
      summary.networks[network] = s;
    }
  });
  save(summary);
  return summary;
}
