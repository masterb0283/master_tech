// Plain reasons for a failed order, for the customer. Suppliers send short technical texts ("ORDER_ERROR",
// "Invalid recipient", "Insufficient wallet balance"...). The customer sees what went wrong and what to do, never the
// supplier's name or our own balance with them.
import { get } from './db.js';

const NET_SERVICES = new Set(['data', 'airtime', 'recharge']);

/** How many orders for this network failed in the last 20 minutes (a sign that the network itself is struggling). */
function recentFails(network) {
  if (!network) return 0;
  const since = new Date(Date.now() - 20 * 60_000).toISOString();
  return get(`SELECT COUNT(*) AS n FROM transactions WHERE status = 'failed' AND direction = 'debit' AND service IN ('data','airtime')
              AND title LIKE ? AND created_at >= ?`, `${network} %`, since)?.n || 0;
}

/**
 * @param {{ service: string, network?: string, message?: string }} o  network as in the catalogue (MTN, Airtel, Glo, 9mobile)
 * @returns {string} one or two short sentences
 */
export function failReason({ service, network = '', message = '' } = {}) {
  const m = String(message || '').toLowerCase();
  const net = network || 'The network';
  const isNet = NET_SERVICES.has(service) && !!network;

  if (/duplicate|same (order|request|transaction)|already (made|processed)|similar transaction|too (many|frequent)/.test(m))
    return 'This looks like a repeat of an order made a moment ago. Wait 2–3 minutes before buying the same thing for the same number again.';
  if (isNet && /invalid (phone|number|recipient|msisdn|mobile)|wrong number|not a valid|ported|does not belong|not (an? )?(mtn|airtel|glo|9mobile|etisalat)|msisdn/.test(m))
    return `The number doesn’t seem to be a working ${network} line (or it was moved to another network). Check the number and the network, then try again.`;
  if (isNet && /barred|blacklist|not eligible|ineligible|restricted|blocked (number|line|sim)|sim (is )?(not|in)active|inactive/.test(m))
    return `This ${network} line can’t receive it right now (it may be barred or not eligible for this plan). Try another plan or another number.`;
  if (isNet && /gateway|network (is )?(down|disabled|unavailable)|switch(ed)? off/.test(m))
    return `${net} network is having problems right now. Please wait a few minutes before trying again.`;
  if (/plan.*(not|un)available|invalid (plan|product|data ?plan|variation)|product.*(not|un)available|out of stock|not available|disabled|discontinued|no .*product code|no .*plan for|has no .*code/.test(m))
    return service === 'data'
      ? `This ${network ? network + ' ' : ''}plan isn’t available right now. Please choose another plan, or try again later.`
      : 'This isn’t available right now. Please try again later or choose another option.';
  // Our account at the supplier isn't allowed this product yet (e.g. Gsubz: "Chat Admin to get upgraded…").
  if (/get upgraded|upgrade your account|not (yet )?(enabled|activated) for (api|this)|chat admin/.test(m))
    return 'This isn’t available right now. Please try again later or choose another option.';
  if (/insufficient|low balance|wallet balance|wallet is too low|not enough (user )?(balance|fund)|top ?up your (wallet|account)|credit limit/.test(m))
    return 'We’re refilling stock for this service. Please try again in a few minutes.';
  if (isNet && (recentFails(network) >= 2 || /network|unavailable|downtime|down\b|congest|timeout|timed out|try again|busy|maintenance|unreachable|server error|service error|order_error|error/.test(m)))
    return `${net} network is having problems right now. Please wait a few minutes before trying again.`;
  if (isNet) return `${net} didn’t complete this order. This is usually a short network problem. Please wait a few minutes before trying again.`;
  return 'The service couldn’t complete this order right now. Please wait a few minutes before trying again.';
}
