// Gsubz Bulk SMS (https://gsubz.com/api_doc/, POST /api/sms/): ₦5 per page per number, cheaper than BulkSMSNigeria.
// Uses the same GSUBZ_API_KEY as data. Off by default (its delivery was slow, 31 Dec 2026): GSUBZ_SMS=true turns it on.
//   - Sender names: 3 to 11 letters only (no numbers or spaces). Other names go through the next SMS company.
//   - Messages up to 905 characters. Gsubz refuses some wording (bank/brand names, long digit strings…): such a message
//     goes through the next SMS company instead, so the customer isn't failed for it.
//   - Gsubz reports how many numbers failed (refunded to our Gsubz wallet), not which: the customer is refunded that share.
//   - status "successful" = sent; status "failed" or a 4xx = surely not sent (nothing charged); anything else = unknown.
import config from '../config.js';
import { ProviderError } from '../util.js';
import { gsubzCall, gsubzReady } from './gsubz.js';

export const GSUBZ_SMS_MAX_CHARS = 905;
export const gsubzSmsOn = () => gsubzReady() && config.gsubz.sms !== false;
export const gsubzSenderOk = s => /^[A-Za-z]{3,11}$/.test(String(s || ''));

export async function gsSendSms({ sender, numbers, message, ref }) {
  let r;
  try {
    r = await gsubzCall('POST', '/sms/', { from: sender, to: numbers.join(','), msg: message, requestID: String(ref).slice(0, 32) }, { timeoutMs: 60_000 });
  } catch (err) {
    if (err instanceof ProviderError) throw err;
    throw new ProviderError(`Gsubz SMS unreachable: ${err.message}`, { definite: false });
  }
  const b = r.body || {};
  const why = String(b.api_response || b.description || b.message || r.text || `HTTP ${r.http}`).slice(0, 200);
  const code = String(b.description || '');
  if (/^success/i.test(String(b.status || '')) || (Number(b.sent) > 0 && !/fail/i.test(String(b.status || '')))) {
    const failed = (Number(b.failed) || 0) + (Number(b.skipped) || 0);
    const cost = Number(b.amountPaid ?? b.amount);
    return { messageId: String(b.transactionID || b.reference || ref), cost: Number.isFinite(cost) && cost > 0 ? cost : null, failedCount: Math.min(numbers.length, failed) };
  }
  if (r.http === 429 || (r.http >= 500 && code !== 'GATEWAY_ERROR')) throw new ProviderError(`Gsubz SMS busy (${r.http}): ${why}`, { definite: false });
  if (String(b.status).toLowerCase() === 'failed' || code === 'GATEWAY_ERROR' || (r.http >= 400 && r.http < 500)) {
    throw new ProviderError(`Gsubz SMS: ${why}${code && !why.includes(code) ? ` (${code})` : ''}`, { definite: true, lowBalance: r.http === 402 || /INSUFFICIENT/i.test(code) });
  }
  throw new ProviderError(`Gsubz SMS sent an unclear reply (${r.http}): ${why}`, { definite: false });
}
