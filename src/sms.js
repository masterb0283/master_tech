// Bulk SMS: customers send a text message to many numbers, paid from their wallet, through BulkSMSNigeria
// (https://www.bulksmsnigeria.com/api, v2). The API token lives only in the BULKSMS_API_TOKEN variable.
//   - Without a token the service is off (with VTU_PROVIDER=mock it is simulated, for the demo and tests).
//   - Price = pages × numbers × fees.smsPrice (Admin › Settings). A page is 160 characters (153 when longer).
//   - Sender names: the shop's own (SMS_DEFAULT_SENDER, e.g. MasterVTU) or a name the customer asked for and an
//     admin approved (after registering it on the BulkSMSNigeria dashboard).
//   - Anti-scam: banks/networks/government names can't be sender names, messages asking for BVN/PIN/OTP/passwords
//     or saying an account is blocked are refused, link shorteners are refused, and new accounts have a daily cap.
import config from './config.js';
import { all, get, run, tx } from './db.js';
import { creditWallet } from './ledger.js';
import { reverseForTxn } from './rewards.js';
import { notify } from './notify.js';
import { tgAlert } from './telegram.js';
import { HttpError, ProviderError, bad, newId, now } from './util.js';
import { parseNumbers } from './bulk.js';
import { bigisubReady, bgSendSms, bgSmsJob, bigisubBalance } from './providers/bigisub.js';
import { gsubzSmsOn, gsubzSenderOk, gsSendSms, GSUBZ_SMS_MAX_CHARS } from './providers/gsubzSms.js';
import { gsubzBalance, gsubzReady } from './providers/gsubz.js';
import { termiiReady, termiiSenderOk, termiiSenderCount, termiiPickSender, tmSendSms, tmSmsReport, termiiBalance } from './providers/termii.js';

export const SMS_MAX_NUMBERS = 500;  // per message (one API call)
export const SMS_MAX_PAGES = 6;      // 918 characters
export const SMS_DAILY_NEW = 100;    // numbers per day for new accounts
export const SMS_DAILY = 3000;       // numbers per day for everyone else

/** The supplier for sender names Termii hasn't approved: SMS_PROVIDER=bigisub|bulksmsnigeria|gsubz, else Gsubz (₦5 a page,
 *  the cheapest) when it can take this sender name and message, then BulkSMSNigeria, then Bigisub. */
const gsubzFits = (sender, message) => gsubzSmsOn() && (sender == null || gsubzSenderOk(sender)) && (message == null || smsLength(message) <= GSUBZ_SMS_MAX_CHARS);
const backupVia = () => (config.sms.token ? 'bulksmsnigeria' : bigisubReady() ? 'bigisub' : null);
const otherVia = (sender, message) => {
  const want = String(config.sms.provider || '').toLowerCase();
  if (want === 'bigisub' && bigisubReady()) return 'bigisub';
  if (want === 'bulksmsnigeria' && config.sms.token) return 'bulksmsnigeria';
  return gsubzFits(sender, message) ? 'gsubz' : backupVia();
};
/** Termii is used first (unless SMS_PROVIDER names another company) once it has at least one approved sender name. */
const termiiFirst = () => termiiSenderCount() > 0 && ['', 'termii'].includes(String(config.sms.provider || '').toLowerCase());
/** What one page costs us through this company (kobo), for the profit shown before the supplier answers. */
export const smsCostKoboVia = via => (via === 'gsubz' ? Math.round(Number(config.gsubz.smsCost ?? 5) * 100) : smsCostKobo());
/** The main SMS company: termii | bulksmsnigeria | bigisub | null. */
export const smsVia = () => (termiiFirst() ? 'termii' : otherVia());
/** The company that sends a message from this sender name: Termii when it has approved the name, else the other one. */
export const smsRouteFor = (sender, message) => (termiiFirst() && termiiSenderOk(sender) ? 'termii' : otherVia(sender, message));
const isMock = () => !smsVia() && config.provider === 'mock';
/** On when there is an API key (or in the demo/mock setup) and the service isn't paused in Admin. */
export const smsReady = () => !!smsVia() || isMock();
export const smsMode = () => (['bigisub', 'termii', 'gsubz'].includes(smsVia()) ? 'live' : config.sms.token ? (config.sms.sandbox ? 'sandbox' : 'live') : isMock() ? 'demo' : 'off');

/* ---------------- Message text ---------------- */
const GSM = '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà';
const GSM_EXT = '^{}\\[~]|€';

/** Makes the text safe for a normal SMS: smart quotes/dashes become plain ones, accents are dropped
 *  (ọ → o, é → e), emoji and other symbols are removed. The same rules run in the app for the preview. */
export function cleanMessage(text) {
  let s = String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[‘’‚‛′`]/g, "'").replace(/[“”„‟″]/g, '"')
    .replace(/[‐‑‒–—―−]/g, '-').replace(/…/g, '...').replace(/[  -​  　\t]/g, ' ')
    .replace(/₦/g, 'N')
    .normalize('NFD').replace(/[̀-ͯ]/g, '');
  s = [...s].filter(ch => GSM.includes(ch) || GSM_EXT.includes(ch)).join('');
  return s.replace(/[ ]{2,}/g, ' ').replace(/ +([.,!?;:])/g, '$1').replace(/\n{3,}/g, '\n\n').trim();
}
export const smsLength = s => [...s].reduce((n, ch) => n + (GSM_EXT.includes(ch) ? 2 : 1), 0);
export const smsPages = s => { const n = smsLength(s); return n <= 160 ? 1 : Math.ceil(n / 153); };

const SCAM = [
  [/\b(bvn|otp|cvv|pin|pins|password|passcode|passwords)\b/i, 'Messages can’t mention BVN, PIN, OTP, CVV or passwords. This keeps people safe from scams.'],
  [/\b(atm|debit|credit)\s*card\s*(number|details|no)\b|\bcard\s*(number|details)\b/i, 'Messages can’t ask for card details.'],
  [/\b(account|wallet|card|line|sim|bvn|nin)\b.{0,30}\b(blocked|suspended|restricted|deactivated|frozen|barred)\b/i, 'Messages saying an account or line is blocked are not allowed, because scammers use them.'],
  [/\b(bit\.ly|tinyurl\.com|t\.co|cutt\.ly|is\.gd|shorturl\.at|rb\.gy|tiny\.cc|ow\.ly|rebrand\.ly)\b/i, 'Short links (like bit.ly) are not allowed. Use your full website address.'],
];
export function checkMessage(text) {
  const s = cleanMessage(text);
  if (smsLength(s) < 2) throw bad('Type your message.', 'message');
  if (smsPages(s) > SMS_MAX_PAGES) throw bad(`Your message is too long. Keep it under ${153 * SMS_MAX_PAGES} characters (${SMS_MAX_PAGES} pages).`, 'message');
  for (const [re, why] of SCAM) if (re.test(s)) throw bad(why, 'message');
  return s;
}

/* ---------------- Sender names ---------------- */
// Names nobody may send as: banks, fintechs, networks, government, exam bodies, payment companies and us.
const PROTECTED = ['bank', 'gtb', 'gtco', 'guaranty', 'access', 'zenith', 'uba', 'firstbank', 'fbn', 'fidelity', 'union', 'sterling', 'wema', 'alat', 'polaris',
  'ecobank', 'fcmb', 'stanbic', 'keystone', 'jaiz', 'providus', 'heritage', 'unity', 'titan', 'globus', 'suntrust', 'taj', 'lotus', 'parallex', 'premium',
  'opay', 'palmpay', 'moniepoint', 'kuda', 'carbon', 'fairmoney', 'vfd', 'paga', 'chipper', 'paystack', 'flutterwave', 'interswitch', 'quickteller',
  'remita', 'nibss', 'verve', 'visa', 'mastercard', 'cbn', 'efcc', 'icpc', 'ncc', 'firs', 'inec', 'nimc', 'npf', 'police', 'army', 'navy', 'dss', 'customs',
  'immigration', 'frsc', 'jamb', 'waec', 'neco', 'nabteb', 'mtn', 'airtel', 'glo', 'globacom', '9mobile', 'etisalat', 'dstv', 'gotv', 'multichoice',
  'startimes', 'bet9ja', 'sportybet', 'betking', '1xbet', 'nairabet', 'mastervtu', 'master vtu', 'whatsapp', 'facebook', 'google', 'apple', 'binance', 'lottery'];
const squash = s => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');
export function checkSender(v) {
  const s = String(v ?? '').trim().replace(/\s+/g, ' ');
  if (!/^[A-Za-z0-9 ]{3,11}$/.test(s) || !/[A-Za-z]/.test(s)) throw bad('Sender names are 3 to 11 letters or numbers (at least one letter), for example MYSHOP.', 'sender');
  const q = squash(s);
  if (PROTECTED.some(p => q.includes(squash(p)))) throw bad('That name looks like a bank, network, government office or other company. Please use your own business name.', 'sender');
  return s;
}
/** Sender names the customer can use now: the shop's own, then their approved names. */
export function sendersFor(userId) {
  const own = all(`SELECT sender FROM sms_senders WHERE user_id = ? AND status = 'approved' ORDER BY sender`, userId).map(r => r.sender);
  return [...(config.sms.defaultSender ? [config.sms.defaultSender] : []), ...own];
}
export const publicSender = r => ({ id: r.id, sender: r.sender, purpose: r.purpose, status: r.status, note: r.note || '', createdAt: r.created_at, decidedAt: r.decided_at });

export function requestSender(userId, { sender, purpose }) {
  const s = checkSender(sender);
  const p = String(purpose ?? '').trim().replace(/\s+/g, ' ');
  if (p.length < 10 || p.length > 200) throw bad('Tell us what the messages are for (10 to 200 characters), for example “Church meeting reminders”.', 'purpose');
  if (get(`SELECT 1 FROM sms_senders WHERE user_id = ? AND lower(sender) = lower(?) AND status IN ('pending','approved')`, userId, s)) throw bad('You have already asked for this name.', 'sender');
  if (get(`SELECT COUNT(*) AS n FROM sms_senders WHERE user_id = ? AND status = 'pending'`, userId).n >= 3) throw bad('You have 3 names waiting for approval. Please wait for them first.', 'sender');
  const id = newId('sid');
  run(`INSERT INTO sms_senders (id, user_id, sender, purpose, status, created_at) VALUES (?,?,?,?,'pending',?)`, id, userId, s, p, now());
  return get('SELECT * FROM sms_senders WHERE id = ?', id);
}

/* ---------------- Limits and price ---------------- */
/** Numbers sent in the last 24 hours (refunded messages don't count). */
export function sentToday(userId) {
  return get(`SELECT COALESCE(SUM(m.recipients), 0) AS n FROM sms_messages m JOIN transactions t ON t.ref = m.ref
              WHERE m.user_id = ? AND m.created_at >= ? AND t.status <> 'failed'`, userId, new Date(Date.now() - 86_400_000).toISOString()).n;
}
/** New accounts (under 7 days old and under ₦5,000 bought) get a small daily cap, so a fresh account can't spam. */
export function dailyLimit(user) {
  const young = Date.now() - Date.parse(user.created_at) < 7 * 86_400_000;
  const spent = get(`SELECT COALESCE(SUM(total_kobo), 0) AS k FROM transactions WHERE user_id = ? AND direction = 'debit' AND status = 'success' AND service <> 'sms'`, user.id).k;
  return young && spent < 500_000 ? SMS_DAILY_NEW : SMS_DAILY;
}
export const smsPriceKobo = () => Math.round(Number(config.fees.smsPrice) * 100);
export const smsCostKobo = () => Math.round(Number(config.fees.smsCost) * 100);

/** Checks a send request and works out the price. Throws a friendly error for anything wrong. */
export function planSms(user, b) {
  if (!smsReady()) throw new HttpError(503, 'Bulk SMS is not available right now.', { code: 'SERVICE_OFF' });
  // Customers type their own sender name (checked: 3–11 letters/numbers, not a bank, network, government office…).
  // Empty = the shop's own name. Approved names and the shop's name are always allowed.
  const senders = sendersFor(user.id);
  let sender = String(b.sender ?? '').trim().replace(/\s+/g, ' ');
  if (!sender && senders.length) sender = senders[0];
  if (!senders.includes(sender)) sender = checkSender(sender);
  const message = checkMessage(b.message);
  const via = isMock() ? 'demo' : smsRouteFor(sender, message);
  if (!via) {
    const ok = senders.find(s => termiiSenderOk(s));
    throw bad(`The sender name “${sender}” isn’t approved for sending yet.${ok ? ` Leave the sender name empty to send as ${ok}.` : ''}`, 'sender');
  }
  const { numbers, invalid } = parseNumbers(b.numbers);
  if (invalid.length) throw bad(`These don’t look like Nigerian phone numbers: ${invalid.slice(0, 5).join(', ')}${invalid.length > 5 ? '…' : ''}`, 'numbers');
  if (!numbers.length) throw bad('Add at least one phone number.', 'numbers');
  if (numbers.length > SMS_MAX_NUMBERS) throw bad(`Up to ${SMS_MAX_NUMBERS} numbers per message. Split the list and send again.`, 'numbers');
  const pages = smsPages(message);
  const left = Math.max(0, dailyLimit(user) - sentToday(user.id));
  if (numbers.length > left) throw bad(left ? `You can send to ${left} more number${left === 1 ? '' : 's'} today. New accounts have a daily limit that grows as you use Master VTU.` : 'You’ve reached today’s SMS limit. Please try again tomorrow.', 'numbers');
  const n = numbers.length;
  return { via, sender, numbers: numbers.map(x => x.phone), message, pages, amountKobo: smsPriceKobo() * pages * n, costKobo: smsCostKoboVia(via) * pages * n };
}

/* ---------------- BulkSMSNigeria API ---------------- */
let fetcher = (...a) => fetch(...a), fakeFetch = false; // replaceable in tests
export const setSmsFetch = fn => { fakeFetch = !!fn; fetcher = fn || ((...a) => fetch(...a)); };
const base = () => (config.sms.sandbox ? 'https://www.bulksmsnigeria.com/api/sandbox/v2' : 'https://www.bulksmsnigeria.com/api/v2');
const intl = p => '234' + p.slice(1); // 08031234567 → 2348031234567

async function call(method, path, body, { timeoutMs = 60_000 } = {}) {
  // Safety lock: automated tests may only use a fake fetch, never the real BulkSMSNigeria account.
  if (process.env.NODE_TEST_CONTEXT && !fakeFetch) throw new ProviderError('Blocked: tests must never call the real BulkSMSNigeria account.', { definite: true });
  let res, text;
  try {
    res = await fetcher(base() + path, {
      method, signal: AbortSignal.timeout(timeoutMs),
      headers: { Authorization: `Bearer ${config.sms.token}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    text = await res.text();
  } catch (err) {
    throw new ProviderError(`BulkSMSNigeria unreachable: ${err.message}`, { definite: false });
  }
  let data = null; try { data = JSON.parse(text); } catch { /* not JSON */ }
  const why = data?.error?.message || data?.message || `HTTP ${res.status}`;
  const code = data?.code || data?.error?.code || '';
  if (res.status === 429 || res.status >= 500) throw new ProviderError(`BulkSMSNigeria busy (${res.status}): ${why}`, { definite: false });
  if (res.status === 401) throw new ProviderError('BulkSMSNigeria rejected the API token. Check BULKSMS_API_TOKEN on Railway.', { definite: true });
  if (res.status === 402 || code === 'BSNG-3001') throw new ProviderError('BulkSMSNigeria balance is too low. Top up your BulkSMSNigeria wallet.', { definite: true });
  if (res.status === 403) throw new ProviderError(`BulkSMSNigeria refused it (sender name not registered there, or API access off): ${why}`, { definite: true });
  if (res.status >= 400 || data?.status === 'error') throw new ProviderError(`BulkSMSNigeria: ${why}${code ? ` (${code})` : ''}`, { definite: true });
  if (!data) throw new ProviderError(`BulkSMSNigeria sent an unreadable reply (${res.status}).`, { definite: false });
  return data;
}

/** Sends one message to the numbers. Returns { messageId, cost (₦), via (the company that sent it), failedCount? }. */
export async function sendSms({ sender, numbers, message, ref, via = smsRouteFor(sender, message) }) {
  if (via === 'gsubz') {
    try { return { ...(await gsSendSms({ sender, numbers, message, ref })), via: 'gsubz' }; }
    catch (err) {
      const next = backupVia();
      // Gsubz surely didn't send it (its wallet, its wording rules…): the next company sends it, the customer never sees it.
      if (err?.definite !== true || !next) throw err;
      console.warn(`[sms] ${ref}: Gsubz refused (${err.message}); sending through ${next}.`);
      if (err.lowBalance) smsCreditAlert(`Gsubz: ${err.message}`);
      return { ...(await sendSms({ sender, numbers, message, ref, via: next })), via: next };
    }
  }
  return { ...(await sendOne({ sender, numbers, message, ref, via })), via };
}
async function sendOne({ sender, numbers, message, ref, via }) {
  if (isMock() || via === 'demo') {
    if (/FAILTEST/.test(message)) throw new ProviderError('Simulated: message rejected.', { definite: true });
    if (/SLOWTEST/.test(message)) throw new ProviderError('Simulated: no answer.', { definite: false });
    return { messageId: 'DEMO-' + ref, cost: (smsCostKobo() * smsPages(message) * numbers.length) / 100 };
  }
  if (via === 'termii') return tmSendSms({ sender, numbers, message });
  if (via === 'bigisub') return bgSendSms({ sender, numbers, message });
  const d = await call('POST', '/sms', { from: sender, to: numbers.map(intl).join(','), body: message, gateway: 'direct-refund', customer_reference: ref });
  const messageId = d?.data?.message_id;
  if (!messageId) throw new ProviderError('BulkSMSNigeria accepted the message but sent no message ID.', { definite: false });
  return { messageId: String(messageId), cost: Number(d.data.cost) || null };
}

const DELIVERED = ['delivrd', 'delivered', 'success'];
const FAILED = ['undeliv', 'undelivered', 'expired', 'rejectd', 'rejected', 'failed', 'dnd', 'blocked', 'invalid'];
const stateOf = s => { const v = String(s || '').toLowerCase(); return DELIVERED.includes(v) ? 'delivered' : FAILED.some(f => v.includes(f)) ? 'failed' : 'pending'; };

/** Delivery report for one sent message: { summary: {total, delivered, pending, failed}, items: [{phone, state}] }. */
export async function deliveryReport(row) {
  const numbers = JSON.parse(row.numbers);
  if (!row.message_id) return { summary: { total: numbers.length, delivered: 0, pending: numbers.length, failed: 0 }, items: numbers.map(phone => ({ phone, state: 'pending' })) };
  let reports;
  const via = row.supplier || smsVia();
  if (isMock() || via === 'demo') {
    reports = numbers.map(p => ({ recipient: intl(p), delivery_status: 'delivrd' }));
  } else if (via === 'termii') {
    reports = [...(await tmSmsReport(row.message_id)).map(r => ({ recipient: r.phone, delivery_status: r.status })),
      ...JSON.parse(row.unsent || '[]').map(p => ({ recipient: p, delivery_status: 'failed' }))];
  } else if (via === 'gsubz') {
    // Gsubz says how many numbers failed, not which: the rest count as sent.
    const failed = Math.min(numbers.length, row.failed_count || 0);
    return { summary: { total: numbers.length, delivered: numbers.length - failed, pending: 0, failed }, items: numbers.map(phone => ({ phone, state: 'sent' })), counted: true };
  } else if (via === 'bigisub') {
    reports = (await bgSmsJob(row.message_id)).map(r => ({ recipient: r.phone, delivery_status: r.status === 'sent' ? 'delivered' : r.status }));
  } else {
    reports = [];
    for (let page = 1; page <= 5; page++) {
      const d = await call('GET', `/delivery-reports?message_id=${encodeURIComponent(row.message_id)}&page=${page}&per_page=1000`, null, { timeoutMs: 20_000 });
      reports.push(...(d?.data?.reports || []));
      if (!(d?.data?.pagination?.last_page > page)) break;
    }
  }
  const byPhone = new Map(reports.map(r => [String(r.recipient || '').replace(/^\+?234/, '0'), stateOf(r.delivery_status)]));
  const items = numbers.map(phone => ({ phone, state: byPhone.get(phone) || 'pending' }));
  const count = st => items.filter(i => i.state === st).length;
  return { summary: { total: items.length, delivered: count('delivered'), pending: count('pending'), failed: count('failed') }, items };
}

/* ---------------- Refunds for numbers the gateway couldn't send to ---------------- */
/** Refunds the failed share of a sent message (once). */
function refundSms(row, share, why) {
  let amt = 0;
  tx(() => {
    const r = get('SELECT m.*, t.id AS txn_id, t.status AS txn_status, t.total_kobo FROM sms_messages m JOIN transactions t ON t.ref = m.ref WHERE m.ref = ?', row.ref);
    if (!r || r.refunded_kobo > 0 || r.txn_status !== 'success') return;
    amt = Math.min(r.total_kobo, Math.max(0, Math.round(r.total_kobo * share)));
    if (amt <= 0) return;
    creditWallet(r.user_id, amt, { service: 'refund', title: 'Refund: SMS not sent', fields: [['Order', r.ref], ['Reason', why]] });
    run('UPDATE sms_messages SET refunded_kobo = ? WHERE ref = ?', amt, r.ref);
    if (amt === r.total_kobo) { run(`UPDATE transactions SET status = 'refunded' WHERE id = ?`, r.txn_id); reverseForTxn(r.txn_id); }
  });
  if (amt > 0) notify(row.user_id, 'orderRefunded', { title: 'SMS not sent', amount: amt / 100, ref: row.ref, balance: (get('SELECT wallet_kobo FROM users WHERE id = ?', row.user_id).wallet_kobo) / 100 });
  return amt;
}

/** Follows sent messages (each at most every 10 minutes, for 3 days): when every number has a final state, refunds
 *  the numbers that failed (Bigisub, Termii and BulkSMSNigeria). A supplier can accept a message and fail it afterwards
 *  (e.g. Bigisub when its own SMS credit runs out, or numbers on DND). */
export async function checkSmsMessages({ limit = 30, force = false } = {}) {
  const followed = ['bigisub', 'termii', 'bulksmsnigeria', 'gsubz'].filter(v => v === 'bigisub' ? bigisubReady() : v === 'termii' ? termiiReady() : v === 'gsubz' ? gsubzReady() : !!config.sms.token);
  if (!followed.length) return 0;
  const since = new Date(Date.now() - 3 * 86_400_000).toISOString(), stale = new Date(Date.now() - (force ? 0 : 10 * 60_000)).toISOString();
  // Old rows (before the supplier was saved) were all sent through Bigisub when Bigisub was the SMS company.
  const rows = all(`SELECT * FROM sms_messages WHERE message_id IS NOT NULL AND settled_at IS NULL AND created_at >= ? AND COALESCE(checked_at, '') <= ?
    AND COALESCE(supplier, 'bigisub') IN (${followed.map(() => '?').join(',')}) ORDER BY checked_at LIMIT ?`, since, stale, ...followed, limit);
  let n = 0;
  for (const row of rows) {
    let states, why = '';
    try {
      if (row.supplier === 'gsubz') { // Gsubz said at once how many failed
        const f = Math.min(row.recipients, row.failed_count || 0);
        states = [...Array(row.recipients - f).fill('delivered'), ...Array(f).fill('failed')];
        if (f) why = 'Gsubz could not send to some numbers (e.g. numbers on DND)';
      } else if ((row.supplier || 'bigisub') !== 'bigisub') { // Termii, BulkSMSNigeria: from their delivery reports
        const rep = await deliveryReport(row);
        states = rep.items.map(i => i.state);
        if (rep.summary.failed) why = 'The network did not deliver to some numbers (e.g. numbers on DND)';
      } else {
        const job = await bgSmsJob(row.message_id, { full: true });
        states = job.recipients.map(r => stateOf(r.status === 'sent' ? 'delivered' : r.status));
        why = job.error || '';
      }
    } catch (err) { console.error('[sms] status', row.ref, err.message); run('UPDATE sms_messages SET checked_at = ? WHERE ref = ?', now(), row.ref); continue; }
    run('UPDATE sms_messages SET checked_at = ? WHERE ref = ?', now(), row.ref);
    if (!states.length || states.includes('pending')) continue;
    n++;
    const failed = states.filter(s => s === 'failed').length;
    if (failed) {
      refundSms(row, failed / row.recipients, why || 'The network did not accept the message');
      if (/credit/i.test(why)) smsCreditAlert(why);
    }
    run('UPDATE sms_messages SET settled_at = ? WHERE ref = ?', now(), row.ref);
  }
  return n;
}
let lastCreditAlert = 0;
/** Tells the owner (at most every 3 hours) that the SMS supplier has run out of SMS credit. */
export function smsCreditAlert(why) {
  if (Date.now() - lastCreditAlert < 3 * 3600_000) return;
  lastCreditAlert = Date.now();
  const termii = /termii/i.test(why || ''), gsubz = /gsubz/i.test(why || '');
  if (gsubz) return tgAlert('lowBalance', '💳 Gsubz wallet too low for Bulk SMS', [why, 'Messages go through BulkSMSNigeria (₦6.98 a page instead of ₦5) until you fund your Gsubz wallet.'], 'admin/money');
  tgAlert('failedOrders', '⚠️ Bulk SMS not sending', [termii ? why : `Bigisub: ${why || 'out of SMS credits'}`,
    termii ? 'Customers are refunded automatically. Fund your Termii wallet, or pause Bulk SMS in Admin › Settings.' : 'Customers are refunded automatically. Ask Bigisub support to top up their SMS route, or pause Bulk SMS in Admin › Settings.'], 'admin/settings');
}

/** Your BulkSMSNigeria balance in ₦ (null when unknown). */
export async function smsBalance() {
  if (isMock()) return null;
  if (smsVia() === 'termii') return termiiBalance();
  if (smsVia() === 'bigisub') return bigisubBalance();
  if (smsVia() === 'gsubz') return gsubzBalance();
  if (!config.sms.token) return null;
  const d = await call('GET', '/balance', null, { timeoutMs: 15_000 });
  const v = Number(d?.balance?.total_balance ?? d?.data?.balance);
  return Number.isFinite(v) ? v : null;
}

/* ---------------- Phone groups, templates, drafts ---------------- */
export const SAVED_KINDS = ['group', 'template', 'draft'];
export const SAVED_MAX = 50; // of each kind per customer
export const publicSaved = r => r && ({
  id: r.id, kind: r.kind, name: r.name, sender: r.sender || '', body: r.body || '',
  numbers: r.numbers ? JSON.parse(r.numbers) : [], updatedAt: r.updated_at, createdAt: r.created_at,
});
/** Checks a group / template / draft and returns the columns to store. */
export function cleanSaved(kind, b) {
  if (!SAVED_KINDS.includes(kind)) throw bad('Unknown type.', 'kind');
  const name = String(b.name ?? '').trim().replace(/\s+/g, ' ').slice(0, 60);
  const out = { name, sender: null, numbers: null, body: null };
  if (kind !== 'draft' && name.length < 2) throw bad('Give it a name (at least 2 characters).', 'name');
  if (kind === 'group' || kind === 'draft') {
    const { numbers, invalid } = parseNumbers(b.numbers);
    if (invalid.length) throw bad(`These don’t look like Nigerian phone numbers: ${invalid.slice(0, 5).join(', ')}${invalid.length > 5 ? '…' : ''}`, 'numbers');
    if (kind === 'group' && !numbers.length) throw bad('Add at least one phone number.', 'numbers');
    if (numbers.length > SMS_MAX_NUMBERS) throw bad(`Up to ${SMS_MAX_NUMBERS} numbers per ${kind}.`, 'numbers');
    out.numbers = JSON.stringify(numbers.map(n => n.phone));
  }
  if (kind === 'template' || kind === 'draft') {
    const body = cleanMessage(b.body);
    if (kind === 'template' && smsLength(body) < 2) throw bad('Type the message.', 'body');
    if (smsPages(body) > SMS_MAX_PAGES) throw bad(`Keep it under ${153 * SMS_MAX_PAGES} characters.`, 'body');
    out.body = body;
  }
  if (kind === 'draft') {
    out.sender = String(b.sender ?? '').trim().slice(0, 11) || null;
    if (!out.body && out.numbers === '[]') throw bad('There is nothing to save yet.', 'body');
    if (!out.name) out.name = (out.body || 'Draft').slice(0, 40);
  }
  return out;
}

/** This month's Bulk SMS totals for the dashboard (refunded messages don't count). */
export function monthStats(userId) {
  const d = new Date(); const start = new Date(d.getFullYear(), d.getMonth(), 1).toISOString();
  const r = get(`SELECT COUNT(*) AS messages, COALESCE(SUM(m.recipients), 0) AS numbers, COALESCE(SUM(m.recipients * m.pages), 0) AS pages, COALESCE(SUM(t.total_kobo), 0) AS spent
                FROM sms_messages m JOIN transactions t ON t.ref = m.ref WHERE m.user_id = ? AND m.created_at >= ? AND t.status <> 'failed'`, userId, start);
  const all_ = get(`SELECT COUNT(*) AS messages FROM sms_messages m JOIN transactions t ON t.ref = m.ref WHERE m.user_id = ? AND t.status <> 'failed'`, userId);
  return { messages: r.messages, numbers: r.numbers, pages: r.pages, spent: r.spent / 100, allTime: all_.messages };
}

export const publicSms = r => r && ({
  ref: r.ref, sender: r.sender, message: r.body, pages: r.pages, recipients: r.recipients, status: r.status, total: r.total_kobo / 100, createdAt: r.created_at, refunded: (r.refunded_kobo || 0) / 100,
});

/* ---------------- Verification codes by SMS (sign-up, password reset) ---------------- */
/* Sign-up codes. Termii first (cheapest per SMS), from any sender name Termii has approved: SMS_CODE_SENDER if set and
   approved, else the default sender, else the first approved one. Then BulkSMSNigeria, then Bigisub, if Termii fails. */
export async function sendCodeSms(phone, message) {
  if (isMock()) { console.log(`[sms-code] demo, not sent: ${message}`); return { via: 'demo' }; }
  const tmSender = termiiPickSender(process.env.SMS_CODE_SENDER, config.sms.defaultSender);
  const routes = [tmSender ? ['termii', tmSender] : null, config.sms.token ? ['bulksmsnigeria', config.sms.defaultSender] : null, bigisubReady() ? ['bigisub', config.sms.defaultSender] : null].filter(Boolean);
  if (!routes.length) throw new ProviderError('No SMS company is set up.', { definite: true });
  let last = null;
  for (const [via, sender] of routes) {
    try {
      await sendSms({ sender, numbers: [phone], message, ref: 'code-' + Date.now(), via });
      console.log(`[sms-code] sent via ${via} (sender ${sender})`);
      return { via };
    } catch (err) { last = err; console.error(`[sms-code] ${via} failed:`, err.message); }
  }
  throw last;
}
export const smsCodesReady = () => isMock() || !!termiiPickSender() || !!config.sms.token || bigisubReady();
