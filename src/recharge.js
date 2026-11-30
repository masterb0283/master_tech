// Recharge card printing: customers buy airtime PINs (₦100, ₦200, ₦500) to print and sell or give away.
// Price per card = what the provider charges (card value × its rate) + your profit per card, rounded up to the naira.
// The profit is at least ₦3 per card (Admin › Services & prices › Recharge cards), and no referral commission is paid
// on cards, so every card earns you at least that.
import config from './config.js';

export const RECHARGE_VALUES = [100, 200, 500];
export const RECHARGE_MAX_QTY = 100;
export const RECHARGE_MIN_PROFIT = 3;
// What ClubKonnect charges per ₦1 of card value (its EPIN discount). Updated by "Sync from ClubKonnect".
export const DEFAULT_RECHARGE_RATES = { MTN: 0.99, Glo: 0.98, Airtel: 0.98, '9mobile': 0.95 };
// How customers load a card on each network.
export const LOAD_CODES = { MTN: '*311*PIN#', Glo: '*123*PIN#', Airtel: '*126*PIN#', '9mobile': '*222*PIN#' };

const rateOf = network => config.recharge.rates?.[network] ?? DEFAULT_RECHARGE_RATES[network] ?? 1;

/** What one card costs you at the provider, in kobo. */
export const rechargeCostKobo = (network, value) => Math.round(value * rateOf(network) * 100);

/** What a customer pays for one card, in kobo (cost + profit, rounded up to the whole naira). */
export function rechargePriceKobo(network, value) {
  const profit = Math.max(RECHARGE_MIN_PROFIT, Number(config.recharge.profit) || 0);
  return Math.ceil((rechargeCostKobo(network, value) + profit * 100) / 100) * 100;
}

export const rechargeNetworkOn = network => config.recharge.networks?.[network] !== false;

/** The receipt part of a card order: one line per card for copying, plus the card details for printing. */
export function rechargeSecret(network, value, pins) {
  return {
    label: pins.length > 1 ? `${network} ₦${value} recharge PINs` : `${network} ₦${value} recharge PIN`,
    values: pins.map(p => (p.serial ? `PIN ${p.pin} · S/N ${p.serial}` : `PIN ${p.pin}`)),
    cards: pins.map(p => ({ network, value, pin: String(p.pin), serial: String(p.serial || ''), batch: String(p.batch || '') })),
  };
}

/** For the app: which networks are on, the card values, and the price of each card. */
export function publicRecharge() {
  const networks = Object.keys(DEFAULT_RECHARGE_RATES).filter(rechargeNetworkOn);
  return {
    networks, values: RECHARGE_VALUES, maxQuantity: RECHARGE_MAX_QTY, loadCodes: LOAD_CODES,
    prices: Object.fromEntries(networks.map(n => [n, Object.fromEntries(RECHARGE_VALUES.map(v => [v, rechargePriceKobo(n, v) / 100]))])),
  };
}
