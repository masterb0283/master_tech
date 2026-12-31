// Lower money-out limits for customers whose identity the owner hasn't checked (no BVN/NIN check is built in yet).
// Withdrawals to bank and Send money (transfers, request payments, money links) are capped at
// config.idLimits.withdrawDaily / transferDaily a day until an admin marks the customer "ID checked" in
// Admin › Customers (after seeing their ID, e.g. on WhatsApp). Checked customers get the normal limits.
// This limits how much a stolen card or a taken-over account can cash out in a day.
import config from './config.js';

export const idChecked = u => !!u?.id_checked_at;

/** Withdrawal limits for this customer (₦): { max per withdrawal, daily, checked }. */
export function withdrawLimits(u) {
  const c = config.withdraw, low = Number(config.idLimits?.withdrawDaily) || 0;
  if (idChecked(u) || !(low > 0) || low >= c.daily) return { max: c.max, daily: c.daily, checked: idChecked(u) };
  return { max: Math.min(c.max, low), daily: low, checked: false };
}

/** Send money limits for this customer (₦): { max per transfer, daily, checked }. */
export function transferLimits(u) {
  const t = config.transfer, low = Number(config.idLimits?.transferDaily) || 0;
  if (idChecked(u) || !(low > 0) || low >= t.daily) return { max: t.max, daily: t.daily, checked: idChecked(u) };
  return { max: Math.min(t.max, low), daily: low, checked: false };
}

/** Added to a daily-limit message for a customer who isn't checked yet. */
export const raiseHint = u => (idChecked(u) ? '' : ' To raise your limit, contact support to verify your identity.');
