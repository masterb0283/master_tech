// Fund betting: customers top up their account at a betting company (Bet9ja, SportyBet, 1xBet…) from the wallet.
// ClubKonnect checks the customer ID first, then funds it. It allows ₦100 to ₦5,000 per top-up and gives only a tiny
// discount (0.05%), so the store earns from a small service fee per top-up (fees.bettingFee, Admin › Settings).
// The company list (with each company's code, rate and limits) is refreshed by "Sync from ClubKonnect".
import config from './config.js';

// Built-in list from ClubKonnect's APIBettingCompaniesV2 (code, name). Replaced by the synced list when available.
export const DEFAULT_BETTING_COMPANIES = [
  ['BET9JA', 'Bet9ja'], ['prd-sporty-bet', 'SportyBet'], ['product-1x-bet', '1xBet'], ['product-bet-king', 'BetKing'],
  ['product-bet-way', 'BetWay'], ['product-nairabet', 'NairaBet'], ['product-m-sport', 'MSport'], ['product-betpawa', 'BetPawa'],
  ['product-bang-bet', 'BangBet'], ['prd-livescore-bet', 'LiveScoreBet'], ['product-bet-land', 'BetLand'], ['product-naija-bet', 'NaijaBet'],
  ['product-ilotbet', 'iLOTBet'],
].map(([code, name]) => ({ code, name, rate: 0.9995, min: 100, max: 5000 }));

export const bettingCompanies = () => (Array.isArray(config.bettingCompanies) && config.bettingCompanies.length ? config.bettingCompanies : DEFAULT_BETTING_COMPANIES);
export const bettingCompany = code => bettingCompanies().find(c => c.code === code) || null;

/** For the app: companies, limits and the service fee. */
export function publicBetting() {
  const list = bettingCompanies();
  return {
    companies: list.map(c => ({ code: c.code, name: c.name, min: c.min, max: c.max })),
    min: Math.min(...list.map(c => c.min)), max: Math.max(...list.map(c => c.max)), fee: Number(config.fees.bettingFee) || 0,
  };
}
