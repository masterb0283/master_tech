// Gsubz, Datagift and VTUAgent as extra data suppliers, the same way as AirtimeNigeria: each plan already sold through Pairgate or
// Husmodata is linked to the same plan at the supplier (network, size, days, type). The plan's cost becomes the
// cheapest of all linked suppliers and its price follows (your markup; admin-set prices are kept unless they would lose
// money). Supplier-only and special plans (night, social, promo…) are never added. Runs after every Pairgate sync.
import { all, get, run, tx } from '../db.js';
import { now } from '../util.js';
import { husmodataOn } from './husmodata.js';
import { anOn } from './airtimenigeria.js';
import { gsubzOn, gsubzPlans } from './gsubz.js';
import { datagiftOn, datagiftPlans } from './datagift.js';
import { vtuagentOn, vtuagentPlans, vaOffersFrom } from './vtuagent.js';
import { sizeOf, daysOf, sameType, priceFor, pricing } from './pairgateSync.js';
import { sensibleSize, offersFrom } from './husmodataSync.js';

/** The plan's cost from every supplier linked to it right now (and switched on): the cheapest wins. */
export function cheapestCost(p) {
  return Math.min(...[
    p.pg_plan_id ? p.pg_cost_kobo : null,
    husmodataOn() && p.hm_plan_id ? p.hm_cost_kobo : null,
    anOn() && p.an_code ? p.an_cost_kobo : null,
    gsubzOn() && p.gs_plan ? p.gs_cost_kobo : null,
    datagiftOn() && p.dg_plan_id ? p.dg_cost_kobo : null,
    vtuagentOn() && p.va_plan_id ? p.va_cost_kobo : null,
  ].filter(c => c > 0));
}
function reprice(id, opts) {
  const p = get('SELECT * FROM plans WHERE id = ?', id), cost = cheapestCost(p);
  if (Number.isFinite(cost)) run('UPDATE plans SET cost_kobo = ?, price_kobo = ? WHERE id = ?', cost, priceFor(p, cost, opts), id);
}

// Bundles that only work for some apps, at night, on some days…: never stand in for a normal plan.
const SPECIAL = /social|tiktok|youtube|instagram|whatsapp|facebook|night|nite|weekend|promo|xtra|bonus|router|mifi|broadband|voice|mins?\b|minutes|\+/i;

/* ---------------- Gsubz ---------------- */
// Gsubz's data services and the plan type each is (Glo "SME" is Glo's own data, sold where we sell Awoof or Gifting).
export const GS_SERVICES = {
  mtn_sme: ['MTN', ['SME']], mtn_gifting: ['MTN', ['Gifting']],
  airtel_sme: ['Airtel', ['SME']], airtel_cg: ['Airtel', ['CG']], airtel_gifting: ['Airtel', ['Gifting']],
  glo_data: ['Glo', ['CG']], glo_sme: ['Glo', ['Awoof', 'Gifting']],
};
/** Gsubz's plans of one service as offers (normal plans only), priced at its API price. */
export function gsOffersFrom(service, list) {
  const [network, types] = GS_SERVICES[service] || [];
  if (!network) return [];
  const out = [];
  for (const p of list || []) {
    const name = String(p.displayName || '').replace(/\s+/g, ' ').trim();
    const costKobo = Math.round(Number(p.api_price ?? p.price) * 100);
    if (!(costKobo > 0) || p.value == null || SPECIAL.test(name)) continue;
    const size = sensibleSize(sizeOf(name), costKobo), days = daysOf(name);
    if (!size || !days) continue;
    out.push({ network, types, key: `${service}|${p.value}`, service, plan: String(p.value), size, days, costKobo, name: `${name} (${service})`.slice(0, 60) });
  }
  return out;
}

/* ---------------- Datagift (Husmodata's website script) ---------------- */
export function dgOffersFrom(dataplans) {
  return offersFrom(dataplans).filter(o => !o.note && !SPECIAL.test(o.name))
    .map(o => ({ network: o.network, types: [o.type], key: o.planId, planId: o.planId, dgNetwork: o.hmNetwork, size: o.size, days: o.days, costKobo: o.costKobo, name: o.name }));
}

const SUPPLIERS = {
  gsubz: {
    on: gsubzOn, setting: 'gsubzSync', linkCol: 'gs_plan', version: 1,
    keyOf: p => (p.gs_plan ? `${p.gs_service}|${p.gs_plan}` : null),
    load: async () => {
      const out = [], errors = [];
      for (const s of Object.keys(GS_SERVICES)) {
        try { out.push(...gsOffersFrom(s, await gsubzPlans(s))); } catch (err) { errors.push(err.message); }
      }
      if (!out.length && errors.length) throw new Error(errors[0]);
      return out;
    },
    link: (id, o) => run('UPDATE plans SET gs_service = ?, gs_plan = ?, gs_cost_kobo = ?, gs_name = ? WHERE id = ?', o.service, o.plan, o.costKobo, o.name, id),
    unlink: id => run('UPDATE plans SET gs_service = NULL, gs_plan = NULL, gs_cost_kobo = NULL, gs_name = NULL WHERE id = ?', id),
  },
  datagift: {
    on: datagiftOn, setting: 'datagiftSync', linkCol: 'dg_plan_id', version: 1,
    keyOf: p => p.dg_plan_id || null,
    load: async () => dgOffersFrom(await datagiftPlans()),
    link: (id, o) => run('UPDATE plans SET dg_plan_id = ?, dg_network = ?, dg_cost_kobo = ?, dg_name = ? WHERE id = ?', o.planId, o.dgNetwork, o.costKobo, o.name, id),
    unlink: id => run('UPDATE plans SET dg_plan_id = NULL, dg_network = NULL, dg_cost_kobo = NULL, dg_name = NULL WHERE id = ?', id),
  },
  vtuagent: {
    on: vtuagentOn, setting: 'vtuagentSync', linkCol: 'va_plan_id', version: 1,
    keyOf: p => p.va_plan_id || null,
    load: async () => vaOffersFrom(await vtuagentPlans(), { special: SPECIAL, sensibleSize }),
    link: (id, o) => run('UPDATE plans SET va_plan_id = ?, va_cost_kobo = ?, va_name = ? WHERE id = ?', o.planId, o.costKobo, o.name, id),
    unlink: id => run('UPDATE plans SET va_plan_id = NULL, va_cost_kobo = NULL, va_name = NULL WHERE id = ?', id),
  },
};
export const lastLinkSync = who => { try { return JSON.parse(get('SELECT value FROM settings WHERE key = ?', SUPPLIERS[who].setting)?.value || 'null'); } catch { return null; } };
const save = (who, value) => run(`INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?,?,?,?)
  ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`, SUPPLIERS[who].setting, JSON.stringify(value), now(), who);
/** The supplier is switched on, or still has links to undo. */
export const linkSyncWanted = who => SUPPLIERS[who].on() || !!get(`SELECT 1 FROM plans WHERE ${SUPPLIERS[who].linkCol} IS NOT NULL LIMIT 1`);

const running = {};
/** Links (or, switched off, unlinks) one supplier's plans. A second call while one runs waits for the same run. */
export const syncLinked = who => (running[who] ||= syncNow(who).finally(() => { running[who] = null; }));
async function syncNow(who) {
  const S = SUPPLIERS[who], opts = pricing(), at = now();
  const linked = all(`SELECT * FROM plans WHERE ${S.linkCol} IS NOT NULL`);
  if (!S.on()) {
    tx(() => { for (const p of linked) { S.unlink(p.id); reprice(p.id, opts); } });
    const summary = { at, v: S.version, off: true, unlinked: linked.length };
    save(who, summary);
    return summary;
  }
  const offers = await S.load();
  const summary = { at, v: S.version, offers: offers.length, linked: 0, cheapest: 0, unlinked: 0 };
  const touched = [];
  tx(() => {
    const kept = new Set();
    // Normal plans sold today through Pairgate or Husmodata (special ones are left alone).
    const rows = all('SELECT * FROM plans WHERE active = 1 AND (pg_plan_id IS NOT NULL OR hm_plan_id IS NOT NULL)')
      .filter(p => !SPECIAL.test(`${p.pg_name || ''} ${p.hm_name || ''}`));
    for (const o of offers.sort((a, b) => a.costKobo - b.costKobo)) {
      const row = rows.filter(p => !kept.has(p.id) && p.network === o.network && sizeOf(p.size) === o.size && daysOf(p.validity) === o.days && o.types.some(t => sameType(p.type, t)))
        .sort((a, b) => (S.keyOf(b) === o.key) - (S.keyOf(a) === o.key) || a.cost_kobo - b.cost_kobo)[0];
      if (!row) continue;
      kept.add(row.id);
      S.link(row.id, o);
      touched.push(row.id);
      summary.linked++;
      if (o.costKobo < (row.cost_kobo ?? Infinity)) summary.cheapest++;
    }
    for (const p of linked) if (!kept.has(p.id)) { S.unlink(p.id); touched.push(p.id); summary.unlinked++; }
  });
  tx(() => { for (const id of touched) reprice(id, opts); });
  save(who, summary);
  return summary;
}
