// Pairgate is the data catalog: every Pairgate plan is offered to customers, priced from Pairgate's cost plus your
// markup. A ClubKonnect plan with the same size, days and type is kept as the backup for that plan; ClubKonnect plans
// Pairgate doesn't sell are hidden on Pairgate networks (and shown again if Pairgate is switched off for a network).
import config from '../config.js';
import { all, get, run, tx } from '../db.js';
import { newId, now } from '../util.js';
import { NETWORKS } from '../catalog.js';
import { listPlans, pairgateReady } from './pairgate.js';
import { sellingPrice, lastSync } from './clubkonnectSync.js';
import { husmodataOn } from './husmodata.js';
import { syncHusmodata } from './husmodataSync.js';
import { anOn } from './airtimenigeria.js';

export const sizeOf = name => { const m = /([\d.]+)\s*(MB|GB|TB)/i.exec(String(name)); return m ? `${+m[1]}${m[2].toUpperCase()}` : null; };
const sizeLabel = name => sizeOf(name) || String(name || '').trim().slice(0, 40);
export const daysOf = v => {
  if (typeof v === 'number' || /^\s*\d+\s*$/.test(String(v ?? ''))) return Number(v) > 0 ? Number(v) : null; // Pairgate: duration 30
  const s = String(v || '').toLowerCase(), m = /(\d+)\s*day/.exec(s);
  if (m) return +m[1];
  return { daily: 1, weekly: 7, monthly: 30, '1 week': 7, '1 month': 30, '2 weeks': 14 }[s.trim()] ?? null;
};
const appType = type => {
  const t = String(type || '').trim().toLowerCase();
  if (t === 'sme') return 'SME';
  if (t.includes('awoof')) return 'Awoof';
  if (t === 'cg' || t.includes('corporate')) return 'CG';
  return 'Gifting';
};
// ClubKonnect calls corporate gifting "Corporate"; Pairgate calls it "CG".
// "300MB (AWOOF)" → "300MB": the plan type is shown separately.
const cleanName = name => String(name || '').replace(/\s*\((?:SME|GIFTING|CG|AWOOF|CORPORATE[^)]*|CG[ _]LITE)\)\s*$/i, '').trim().slice(0, 60);
export const sameType = (a, b) => (a === 'Corporate' ? 'CG' : a) === (b === 'Corporate' ? 'CG' : b);
export const validityOf = d => d ? `${d} day${d === 1 ? '' : 's'}` : '—';
const save = value => run(`INSERT INTO settings (key, value, updated_at, updated_by) VALUES ('pairgateSync',?,?,'pairgate')
  ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`, JSON.stringify(value), now());
// Pairgate allows only a few plan lists a minute ("Too Many Attempts"). The sync runs in the background, so it goes
// slowly: a pause before each list, and a throttled list is retried after waiting out Pairgate's one-minute window.
const GAP_MS = Number(process.env.PAIRGATE_SYNC_GAP_MS ?? 6000);
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function patientList(network, type) {
  for (let attempt = 0; ; attempt++) {
    await sleep(GAP_MS);
    try { return await listPlans(network, type); }
    catch (err) {
      if (attempt >= 3 || !/too many|wait|429/i.test(err.message)) throw err;
      await sleep(GAP_MS * (attempt ? 10 : 5)); // 30 s, then 60 s, 60 s
    }
  }
}
export const lastPairgateSync = () => { try { return JSON.parse(get(`SELECT value FROM settings WHERE key = 'pairgateSync'`)?.value || 'null'); } catch { return null; } };

/** Pairgate sells this network's data right now (switched on, has a key, network chosen). */
export const pairgateSells = network => config.pairgate.enabled && pairgateReady() && config.pairgate.networks.includes(network);

/** Your markup (DATA_MARKUP on the server, else the one of the last ClubKonnect sync) and the minimum profit per order. */
export const pricing = () => ({ markupPercent: config.alerts.dataMarkup ?? lastSync()?.markupPercent ?? 5, minProfit: Number(config.alerts.priceMinProfit) || 10 });

/** The selling price for a plan that costs costKobo: your markup, but an admin-set price is kept unless it would lose money. */
export function priceFor(row, costKobo, opts) {
  const auto = sellingPrice(costKobo / 100, opts), floor = costKobo + Math.round(opts.minProfit * 100);
  if (!row?.price_manual) return auto;
  return row.price_kobo >= floor ? row.price_kobo : Math.max(auto, Math.ceil(floor / 500) * 500);
}

/** Shows the ClubKonnect plans of a network again and hides its Pairgate-only plans (Pairgate switched off there). */
function handBack(network) {
  let n = 0;
  n += run('UPDATE plans SET active = 1, hidden_by_pg = 0 WHERE network = ? AND hidden_by_pg = 1 AND provider_code IS NOT NULL', network).changes;
  n += run('UPDATE plans SET active = 0, hidden_by_pg = 1 WHERE network = ? AND active = 1 AND provider_code IS NULL AND pg_plan_id IS NOT NULL', network).changes;
  // Linked plans go back to ClubKonnect's cost (the price guard re-checks their prices against it).
  run('UPDATE plans SET cost_kobo = ck_cost_kobo WHERE network = ? AND provider_code IS NOT NULL AND pg_plan_id IS NOT NULL AND ck_cost_kobo IS NOT NULL', network);
  return n;
}

/** Fetches Pairgate's plans and makes them the data catalog for the Pairgate networks. Takes a few minutes (Pairgate's
 * rate limit); a second call while one is running (morning job + admin button) waits for the same run. */
let running = null;
export const syncPairgate = () => (running ||= syncNow().then(async summary => {
  // Husmodata is matched against the fresh Pairgate catalog (or its links undone when it's switched off).
  if (husmodataOn() || get('SELECT 1 FROM plans WHERE hm_plan_id IS NOT NULL LIMIT 1')) {
    summary.husmodata = await syncHusmodata().catch(err => ({ error: err.message }));
  }
  // AirtimeNigeria last: its cost is weighed against the fresh Pairgate and Husmodata costs.
  if (anOn() || get('SELECT 1 FROM plans WHERE an_code IS NOT NULL LIMIT 1')) {
    const { syncAirtimeNigeria } = await import('./airtimenigeriaSync.js');
    summary.airtimenigeria = await syncAirtimeNigeria().catch(err => ({ error: err.message }));
  }
  // Gsubz and Datagift: linked to the fresh catalog too (or their links undone when switched off).
  const { syncLinked, linkSyncWanted } = await import('./linkSync.js');
  for (const who of ['gsubz', 'datagift', 'vtuagent']) if (linkSyncWanted(who)) summary[who] = await syncLinked(who).catch(err => ({ error: err.message }));
  return summary;
}).finally(() => { running = null; }));
async function syncNow() {
  if (!pairgateReady()) throw new Error('Pairgate is not set up: put PAIRGATE_API_KEY on the server.');
  const opts = pricing();
  const at = now(), errors = [], summary = { version: 5, at, markupPercent: opts.markupPercent, linked: 0, added: 0, repriced: 0, hidden: 0, unlinked: 0, plans: 0, networks: {} };
  for (const network of Object.keys(NETWORKS)) {
    if (!pairgateSells(network)) { const n = tx(() => handBack(network)); if (n) summary.networks[network] = { handedBack: n }; continue; }
    const offersById = new Map();
    let ok = 0;
    for (const type of config.pairgate.planTypes) {
      try {
        for (const p of await patientList(network, type)) {
          if (!(Number(p.price) > 0)) continue;
          offersById.set(String(p.planId), { ...p, name: cleanName(p.name), planId: String(p.planId), type: appType(type), size: sizeOf(p.name), days: daysOf(p.days) });
        }
        ok++;
      } catch (err) { errors.push(err.message); }
    }
    const offers = [...offersById.values()];
    // Couldn't read this network (or Pairgate sells nothing there): keep everything as it is.
    if (!ok || !offers.length) { summary.networks[network] = { error: true }; continue; }
    // Only when every plan type loaded can we tell which plans Pairgate stopped selling.
    const complete = ok === config.pairgate.planTypes.length;
    const s = { complete, offers: offers.length, linked: 0, added: 0, repriced: 0, hidden: 0, unlinked: 0 };
    tx(() => {
      const kept = new Set();
      for (const offer of offers) {
        const pgKobo = Math.round(Number(offer.price) * 100);
        let row = get('SELECT * FROM plans WHERE network = ? AND pg_plan_id = ?', network, offer.planId);
        if (row?.provider_code && !sameType(row.type, offer.type)) {
          // An older link joined plans of different types (e.g. ClubKonnect "SME" to Pairgate "CG"): split them, so
          // customers see the type they really get. The ClubKonnect plan goes back to its own cost (and is hidden below).
          run('UPDATE plans SET pg_plan_id = NULL, pg_cost_kobo = NULL, pg_name = NULL, cost_kobo = COALESCE(ck_cost_kobo, cost_kobo) WHERE id = ?', row.id);
          row = null;
        }
        if (!row) {
          // A ClubKonnect plan with the same size, days and type becomes this plan's backup.
          row = all('SELECT * FROM plans WHERE network = ? AND provider_code IS NOT NULL AND pg_plan_id IS NULL', network)
            .filter(p => !kept.has(p.id) && offer.size && offer.size === sizeOf(p.size) && offer.days && offer.days === daysOf(p.validity) && sameType(p.type, offer.type))
            .sort((a, b) => (a.cost_kobo ?? 1e12) - (b.cost_kobo ?? 1e12))[0];
          if (row) {
            run('UPDATE plans SET pg_plan_id = ?, ck_cost_kobo = cost_kobo, active = CASE WHEN hidden_by_pg = 1 THEN 1 ELSE active END, hidden_by_pg = 0 WHERE id = ?', offer.planId, row.id);
            row = get('SELECT * FROM plans WHERE id = ?', row.id);
            s.linked++;
          }
        }
        if (!row) {
          const id = newId('p');
          run(`INSERT INTO plans (id, network, type, size, price_kobo, validity, active, cost_kobo, pg_plan_id, pg_cost_kobo, pg_name)
            VALUES (?,?,?,?,?,?,1,?,?,?,?)`, id, network, offer.type, sizeLabel(offer.name), priceFor(null, pgKobo, opts),
          validityOf(offer.days), pgKobo, offer.planId, pgKobo, offer.name);
          kept.add(id); s.added++;
          continue;
        }
        kept.add(row.id);
        // A plan Husmodata sells for less costs Husmodata's price (that's where its orders go first).
        const cost = husmodataOn() && row.hm_plan_id && row.hm_cost_kobo > 0 ? Math.min(pgKobo, row.hm_cost_kobo) : pgKobo;
        const price = priceFor(row, cost, opts);
        if (price !== row.price_kobo) s.repriced++;
        // A Pairgate-only plan hidden when Pairgate was switched off comes back.
        const back = !row.provider_code && row.hidden_by_pg ? ', active = 1, hidden_by_pg = 0' : '';
        // Pairgate-only plans follow Pairgate's validity text; linked plans keep the ClubKonnect wording.
        const vText = row.provider_code ? row.validity : validityOf(offer.days);
        run(`UPDATE plans SET pg_cost_kobo = ?, pg_name = ?, cost_kobo = ?, price_kobo = ?, validity = ?${back} WHERE id = ?`, pgKobo, offer.name, cost, price, vText, row.id);
      }
      // Plans Pairgate doesn't sell (any more): ClubKonnect-only plans are hidden; Pairgate-only plans are switched off.
      if (complete) for (const p of all('SELECT * FROM plans WHERE network = ?', network)) {
        if (kept.has(p.id)) continue;
        if (p.pg_plan_id) {
          if (p.provider_code) run('UPDATE plans SET pg_plan_id = NULL, pg_cost_kobo = NULL, pg_name = NULL, cost_kobo = COALESCE(ck_cost_kobo, cost_kobo) WHERE id = ?', p.id);
          else run('UPDATE plans SET pg_plan_id = NULL, pg_cost_kobo = NULL, active = 0 WHERE id = ?', p.id);
          s.unlinked++;
        }
        if (p.active && p.provider_code) { run('UPDATE plans SET active = 0, hidden_by_pg = 1 WHERE id = ?', p.id); s.hidden++; }
      }
    });
    for (const k of ['linked', 'added', 'repriced', 'hidden', 'unlinked']) summary[k] += s[k];
    summary.networks[network] = s;
  }
  summary.plans = get('SELECT COUNT(*) AS n FROM plans WHERE active = 1 AND pg_plan_id IS NOT NULL').n;
  if (errors.length) summary.errors = errors.slice(0, 5);
  save(summary);
  return summary;
}

/** Pairgate plans for the admin panel. */
export const pairgatePlans = () => all(`SELECT id, network, size, type, validity, price_kobo, cost_kobo, ck_cost_kobo, provider_code, pg_plan_id, pg_cost_kobo, pg_name, hm_plan_id, hm_cost_kobo, gs_plan, gs_cost_kobo, dg_plan_id, dg_cost_kobo, va_plan_id, va_cost_kobo
  FROM plans WHERE active = 1 AND (pg_plan_id IS NOT NULL OR hm_plan_id IS NOT NULL) ORDER BY network, cost_kobo`);
