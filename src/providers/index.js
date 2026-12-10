import config from '../config.js';
import mock from './mock.js';
import template from './template.js';
import clubkonnect from './clubkonnect.js';
import pairgate, { pairgateReady } from './pairgate.js';
import { get, run } from '../db.js';
import { now } from '../util.js';
import { tgAlert } from '../telegram.js';

const providers = { mock, template, clubkonnect };

const base = providers[config.provider];
if (!base) throw new Error(`Unknown VTU_PROVIDER "${config.provider}". Available: ${Object.keys(providers).join(', ')}`);

/** Pairgate handles data for this network right now (switched on, has a key, network chosen). */
/** Pairgate sells the small airtime top-ups (switched on and has a key). */
export const pairgateAirtime = () => config.pairgate.enabled && pairgateReady();
export const pairgateFor = network => config.pairgate.enabled && pairgateReady() && config.pairgate.networks.includes(network);
const remember = (ref, who, providerRef) => run(
  `INSERT INTO provider_orders (ref, provider, provider_ref, created_at) VALUES (?,?,?,?)
   ON CONFLICT(ref) DO UPDATE SET provider = excluded.provider, provider_ref = COALESCE(excluded.provider_ref, provider_orders.provider_ref)`,
  ref, who, providerRef ? String(providerRef) : null, now());

// The main provider, with data orders for chosen networks sent to Pairgate first.
// Object.create keeps the main provider's methods and `this` (e.g. ClubKonnect's airtimeCashback) unchanged.
const routes = {
  buyData: { enumerable: true, writable: true, configurable: true, value: async function buyData(args) {
    const { network, plan, ref } = args;
    if (pairgateFor(network) && plan.pgPlanId) {
      try {
        const r = await pairgate.buyData(args);
        remember(ref, 'pairgate', r.providerRef);
        return r;
      } catch (err) {
        if (err?.definite !== true) {
          // Unknown outcome: Pairgate may deliver it. Never send the same order to ClubKonnect too.
          remember(ref, 'pairgate', err?.providerRef);
          throw err;
        }
        // Pairgate clearly refused (low balance, plan gone, busy…): nothing was bought there, so use the backup.
        console.warn(`[pairgate] ${ref} refused (${err.message}); sending it to ${base.name} instead.`);
        tgAlert('failedOrders', `↪️ Pairgate refused a data order; ${base.name} delivered it instead`, [`${network} ${plan.size} · Ref ${ref}`, String(err.message).slice(0, 160)], 'admin/plans');
      }
    }
    return base.buyData.call(this, args);
  } },

  // Small airtime (below the main provider's minimum, e.g. ClubKonnect's ₦100) goes to Pairgate, which sells from ₦50.
  // ₦100 and up stays on the main provider: its airtime discount is bigger. No backup here: the main provider
  // can't sell such small amounts, so a Pairgate refusal is a normal failed order (refunded).
  buyAirtime: { enumerable: true, writable: true, configurable: true, value: async function buyAirtime(args) {
    const { amount, ref } = args;
    if (pairgateAirtime() && Number(amount) < (base.minAirtime || 0)) {
      try { const r = await pairgate.buyAirtime(args); remember(ref, 'pairgate', r.providerRef); return r; }
      catch (err) { remember(ref, 'pairgate', err?.providerRef); throw err; }
    }
    return base.buyAirtime.call(this, args);
  } },

  checkOrder: { enumerable: true, writable: true, configurable: true, value: async function checkOrder(ref) {
    const row = get('SELECT provider, provider_ref FROM provider_orders WHERE ref = ?', ref);
    if (row?.provider === 'pairgate') {
      // Without Pairgate's reference we can't look it up: leave it for an admin (it is never refunded blindly).
      if (!row.provider_ref) return { state: 'waiting', reason: 'Pairgate order without a reference: check it on Pairgate' };
      const r = await pairgate.checkOrder(row.provider_ref);
      return r.state === 'notfound' ? { state: 'waiting', reason: r.reason } : r; // Pairgate gave us this reference, so "not found" is not proof of failure
    }
    return base.checkOrder.call(this, ref);
  } },
};
// Only wrap what the main provider has (the mock provider, for example, has no order check).
for (const k of Object.keys(routes)) if (typeof base[k] !== 'function') delete routes[k];
// The lowest airtime customers can buy: Pairgate's ₦50 while it is on, else the main provider's own minimum.
routes.minAirtime = { enumerable: true, configurable: true, get: () => (pairgateAirtime() && typeof base.buyAirtime === 'function' ? Math.min(base.minAirtime || 50, pairgate.minAirtime) : base.minAirtime) };
const provider = Object.create(base, routes);

export default provider;
