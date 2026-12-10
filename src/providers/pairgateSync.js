// Matches your data plans to Pairgate's plans: same network, same size, same number of days.
// A plan is linked only when Pairgate is cheaper than what the plan costs on ClubKonnect (or that cost is unknown).
// Linked plans are bought from Pairgate when it is switched on (PAIRGATE_ENABLED=true); ClubKonnect stays the backup.
// Your selling prices are not changed, and plans.cost_kobo keeps the ClubKonnect cost, so the price guard still
// protects you if an order has to fall back to ClubKonnect.
import config from '../config.js';
import { all, get, run, tx } from '../db.js';
import { now } from '../util.js';
import { listPlans, pairgateReady } from './pairgate.js';

const sizeOf = name => { const m = /([\d.]+)\s*(MB|GB|TB)/i.exec(String(name)); return m ? `${+m[1]}${m[2].toUpperCase()}` : null; };
const daysOf = v => {
  const s = String(v || '').toLowerCase(), m = /(\d+)\s*day/.exec(s);
  if (m) return +m[1];
  return { daily: 1, weekly: 7, monthly: 30, '1 week': 7, '1 month': 30, '2 weeks': 14 }[s.trim()] ?? null;
};
const save = value => run(`INSERT INTO settings (key, value, updated_at, updated_by) VALUES ('pairgateSync',?,?,'pairgate')
  ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`, JSON.stringify(value), now());
export const lastPairgateSync = () => { try { return JSON.parse(get(`SELECT value FROM settings WHERE key = 'pairgateSync'`)?.value || 'null'); } catch { return null; } };

/** Fetches Pairgate's plans and links the cheaper ones. Returns a summary. */
export async function syncPairgate() {
  if (!pairgateReady()) throw new Error('Pairgate is not set up: put PAIRGATE_API_KEY on the server.');
  const at = now(), errors = [], summary = { at, linked: 0, unlinked: 0, networks: {} };
  for (const network of config.pairgate.networks) {
    const offers = [];
    let ok = 0;
    for (const type of config.pairgate.planTypes) {
      try { offers.push(...(await listPlans(network, type)).map(p => ({ ...p, type, size: sizeOf(p.name) }))); ok++; }
      catch (err) { errors.push(err.message); }
    }
    if (!ok) { summary.networks[network] = { error: true }; continue; } // couldn't read this network: keep its old links
    const plans = all('SELECT id, size, validity, cost_kobo FROM plans WHERE network = ? AND active = 1', network);
    let linked = 0, saving = 0;
    tx(() => {
      for (const p of plans) {
        const days = daysOf(p.validity);
        const best = offers.filter(o => o.size && o.size === p.size && days && o.days === days).sort((a, b) => a.price - b.price)[0];
        const pgKobo = best ? Math.round(best.price * 100) : null;
        if (best && (p.cost_kobo == null || pgKobo < p.cost_kobo)) {
          run('UPDATE plans SET pg_plan_id = ?, pg_cost_kobo = ?, pg_name = ? WHERE id = ?', best.planId, pgKobo, `${best.name} · ${best.type} · ${best.days}d`, p.id);
          linked++; if (p.cost_kobo != null) saving += p.cost_kobo - pgKobo;
        } else if (get('SELECT pg_plan_id FROM plans WHERE id = ?', p.id)?.pg_plan_id) {
          run('UPDATE plans SET pg_plan_id = NULL, pg_cost_kobo = NULL, pg_name = NULL WHERE id = ?', p.id);
          summary.unlinked++;
        }
      }
    });
    summary.linked += linked;
    summary.networks[network] = { plans: plans.length, linked, offers: offers.length, avgSaving: linked ? Math.round(saving / linked) / 100 : 0 };
  }
  if (errors.length) summary.errors = errors.slice(0, 5);
  save(summary);
  return summary;
}

/** Linked plans for the admin panel. */
export const pairgatePlans = () => all(`SELECT id, network, size, type, validity, price_kobo, cost_kobo, pg_plan_id, pg_cost_kobo, pg_name
  FROM plans WHERE active = 1 AND pg_plan_id IS NOT NULL ORDER BY network, pg_cost_kobo`);
