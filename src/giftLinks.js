// Gift by link: a customer pays now for data or airtime and gets a link to send to a friend (birthdays, promotions).
// The friend opens the link, enters their own number, and the gift is delivered to it. No account needed to claim.
//   - The money leaves the sender's wallet at once, recorded as one order with status 'held' ("waiting for your friend").
//   - On claim, that same order is delivered (it becomes success, or pending while the network confirms, and the usual
//     checker finishes or refunds it). If the network refuses the number, the friend can try another number (3 tries).
//   - Not claimed within GIFT_DAYS days, or cancelled by the sender: the full amount goes back to the sender's wallet.
// The link holds a random token; only its hash is stored, so the database alone can't be used to claim gifts.
import crypto from 'node:crypto';
import config from './config.js';
import { all, get, run, tx } from './db.js';
import { debitWallet, getTxn, getUser } from './ledger.js';
import { agentPrice, airtimeDiscount, awardForPurchase } from './rewards.js';
import { NETWORKS } from './catalog.js';
import { inbox } from './inbox.js';
import { sendReceipt } from './alerts.js';
import { HttpError, bad, isPhone, maskPhone, newId, normalizePhone, now, parseAmount, toKobo } from './util.js';
import provider from './providers/index.js';
import { tgAlert } from './telegram.js';

export const GIFT_DAYS = 7;
export const GIFT_TRIES = 3;
export const GIFT_OPEN_MAX = 20; // unclaimed links per customer at a time

// Table: gift_links (src/db.js).

const hash = t => crypto.createHash('sha256').update(String(t)).digest('hex');
const naira = k => '₦' + (k / 100).toLocaleString('en-NG', { maximumFractionDigits: 2 });
const firstName = n => String(n || '').trim().split(/\s+/)[0] || 'A friend';
// /g/<token>: a real page address, so WhatsApp's preview can say who sent what (server.js); the app then opens #gift/<token>.
const linkFor = token => `${config.publicUrl}/g/${token}`;
const cleanMessage = m => String(m ?? '').replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s{2,}/g, ' ').trim().slice(0, 140);

/** The sender's view of their links. */
export function myGifts(userId) {
  return all('SELECT g.*, t.status AS txn_status FROM gift_links g LEFT JOIN transactions t ON t.id = g.txn_id WHERE g.user_id = ? ORDER BY g.created_at DESC LIMIT 30', userId).map(g => ({
    id: g.id, label: g.label, service: g.service, status: ['failed', 'refunded'].includes(g.txn_status) ? 'refunded' : g.status === 'claiming' ? 'open' : g.status, message: g.message || '',
    createdAt: g.created_at, expiresAt: g.expires_at, claimedAt: g.claimed_at, claimedBy: g.claim_phone ? maskPhone(g.claim_phone) : null,
    amount: (getTxn(g.txn_id)?.total_kobo || 0) / 100,
  }));
}

/** Creates a gift: takes the money from the wallet and returns the link. PIN already checked by the caller. */
export function createGift(user, b) {
  const service = b?.service === 'airtime' ? 'airtime' : b?.service === 'data' ? 'data' : null;
  if (!service) throw bad('Choose data or airtime.', 'service');
  if (config.services[service] === false) throw new HttpError(503, 'This service is temporarily unavailable.', { code: 'SERVICE_OFF' });
  const message = cleanMessage(b.message);
  let label, payKobo, planId = null, network = null, amountKobo = null;
  if (service === 'data') {
    const plan = get('SELECT * FROM plans WHERE id = ? AND active = 1', String(b.planId || ''));
    if (!plan) throw bad('Choose a data plan.', 'plan');
    planId = plan.id; network = plan.network;
    label = `${plan.network} ${plan.size} data${plan.validity ? ` (${String(plan.validity).replace(/^1 days\b/i, '1 day')})` : ''}`;
    payKobo = agentPrice(user, 'data', plan.price_kobo, plan.cost_kobo);
  } else {
    const amount = parseAmount(b.amount), min = Math.max(100, provider.minAirtime || 50);
    if (!(amount >= min && amount <= 20_000)) throw bad(`Enter an amount from ₦${min.toLocaleString()} to ₦20,000.`, 'amount');
    amountKobo = toKobo(amount);
    label = `₦${amount.toLocaleString()} airtime (any network)`;
    payKobo = Math.round(amountKobo * (1 - airtimeDiscount(user)));
  }
  const open = get(`SELECT COUNT(*) AS n FROM gift_links WHERE user_id = ? AND status IN ('open','claiming')`, user.id).n;
  if (open >= GIFT_OPEN_MAX) throw bad(`You have ${open} gifts waiting to be claimed. Cancel some or wait for them to be claimed first.`, 'service');
  const token = crypto.randomBytes(18).toString('base64url');
  const expires = new Date(Date.now() + GIFT_DAYS * 86400_000).toISOString();
  const id = tx(() => {
    const txnId = debitWallet(user.id, {
      amountKobo: payKobo, service, title: `Gift: ${label}`, status: 'held',
      fields: [['Gift', label], ['Claim by', new Date(expires).toLocaleDateString('en-NG', { day: 'numeric', month: 'short', year: 'numeric' })], ['Note', 'Waiting for your friend to claim it. Not claimed in time? The full amount comes back to your wallet.']],
      again: 'app/gift',
    });
    if (!txnId) return null;
    const gid = newId('g');
    run(`INSERT INTO gift_links (id, token_hash, user_id, txn_id, service, plan_id, network, amount_kobo, label, message, status, expires_at, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?, 'open', ?, ?)`, gid, hash(token), user.id, txnId, service, planId, network, amountKobo, label, message || null, expires, now());
    return gid;
  });
  if (!id) throw new HttpError(402, 'Insufficient wallet balance.', { code: 'INSUFFICIENT', extra: { balance: getUser(user.id).wallet_kobo / 100, total: payKobo / 100 } });
  return { id, link: linkFor(token), label, total: payKobo / 100, expiresAt: expires };
}

/** Gives the money back to the sender (unclaimed, cancelled, or can't be delivered). Must run inside tx(). */
function refundGift(g, why) {
  if (!run(`UPDATE gift_links SET status = 'refunded' WHERE id = ? AND status IN ('open','claiming')`, g.id).changes) return false;
  const t = getTxn(g.txn_id);
  if (!t || t.status !== 'held') return true;
  run('UPDATE users SET wallet_kobo = wallet_kobo + ? WHERE id = ?', t.total_kobo, t.user_id);
  const fields = [...JSON.parse(t.fields).filter(([k]) => k !== 'Note'), ['Note', `${why} Amount refunded to your wallet`]];
  run(`UPDATE transactions SET status = 'refunded', fields = ?, balance_after_kobo = balance_before_kobo WHERE id = ?`, JSON.stringify(fields), t.id);
  return true;
}

export function cancelGift(user, id) {
  const g = get('SELECT * FROM gift_links WHERE id = ? AND user_id = ?', String(id), user.id);
  if (!g) throw new HttpError(404, 'Gift not found.');
  if (g.status !== 'open') throw new HttpError(409, g.status === 'claiming' ? 'Your friend is claiming this gift right now.' : 'This gift can’t be cancelled any more.', { code: 'GIFT_CLOSED' });
  tx(() => refundGift(g, 'You cancelled this gift.'));
}

/** What the friend sees before claiming. */
export function giftInfo(token) {
  const g = get('SELECT * FROM gift_links WHERE token_hash = ?', hash(token));
  if (!g) throw new HttpError(404, 'This gift link is not valid. Check that you copied all of it.', { code: 'GIFT_NOT_FOUND' });
  const sender = get('SELECT name FROM users WHERE id = ?', g.user_id);
  const expired = g.status === 'open' && g.expires_at <= now();
  return {
    from: firstName(sender?.name), label: g.label, service: g.service, network: g.network, message: g.message || '',
    status: expired ? 'expired' : g.status === 'claiming' ? 'open' : g.status, expiresAt: g.expires_at,
    claimedBy: g.claim_phone ? maskPhone(g.claim_phone) : null,
  };
}

/** The friend claims the gift for their number. Returns { status: 'delivered' | 'processing', ... }. */
export async function claimGift(token, body) {
  const g = get('SELECT * FROM gift_links WHERE token_hash = ?', hash(token));
  if (!g) throw new HttpError(404, 'This gift link is not valid.', { code: 'GIFT_NOT_FOUND' });
  if (g.status === 'claimed') throw new HttpError(409, 'This gift has already been claimed.', { code: 'GIFT_CLAIMED' });
  if (g.status === 'refunded') throw new HttpError(410, 'This gift is no longer available. It was cancelled or not claimed in time.', { code: 'GIFT_GONE' });
  if (g.expires_at <= now()) throw new HttpError(410, 'This gift has expired.', { code: 'GIFT_GONE' });
  const phone = normalizePhone(body?.phone);
  if (!isPhone(phone)) throw bad('Enter a valid 11-digit Nigerian number.', 'phone');
  const network = g.service === 'data' ? g.network : String(body?.network || '');
  if (g.service === 'airtime' && !NETWORKS[network]) throw bad('Choose your network.', 'network');
  if (config.services[g.service] === false) throw new HttpError(503, 'This service is paused for a short while. Your gift is safe: please try again later.', { code: 'SERVICE_OFF' });
  if (config.maintenance) throw new HttpError(503, 'We’re doing quick maintenance. Please try again in a few minutes.', { code: 'MAINTENANCE' });
  // Lock it for this claim (only one claim at a time can get past here).
  if (!run(`UPDATE gift_links SET status = 'claiming', claiming_at = ?, claim_phone = ? WHERE id = ? AND status = 'open' AND expires_at > ?`, now(), phone, g.id, now()).changes) {
    throw new HttpError(409, 'Someone is claiming this gift right now, or it was just claimed.', { code: 'GIFT_BUSY' });
  }
  const sender = getUser(g.user_id);
  const { builders } = await import('./routes/services.js');
  let order;
  try {
    order = await builders[g.service]({ planId: g.plan_id, network, phone, amount: String((g.amount_kobo || 0) / 100) }, sender);
  } catch (err) {
    // e.g. the plan was withdrawn: it can never be delivered, so the sender gets the money back.
    tx(() => refundGift(g, 'This gift couldn’t be delivered (the plan is no longer sold).'));
    inbox(g.user_id, { title: '🎁 Your gift was refunded', body: `${g.label} couldn’t be delivered because the plan is no longer sold. The money is back in your wallet.`, link: 'app/history' });
    throw new HttpError(410, 'Sorry, this gift can’t be delivered any more. The sender has been refunded.', { code: 'GIFT_GONE', extra: { reason: err.message } });
  }
  const t = getTxn(g.txn_id);
  // Never deliver data at a loss: the price was fixed when the gift was paid for, and the plan may cost more now.
  // (Airtime is priced like a normal airtime top-up, at the same discount.)
  if (g.service === 'data' && order.costKobo != null && order.costKobo > t.total_kobo) {
    tx(() => refundGift(g, 'This gift couldn’t be delivered at the price paid.'));
    inbox(g.user_id, { title: '🎁 Your gift was refunded', body: `${g.label} now costs more than you paid, so it couldn’t be delivered. The money is back in your wallet.`, link: 'app/history' });
    throw new HttpError(410, 'Sorry, this gift can’t be delivered any more. The sender has been refunded.', { code: 'GIFT_GONE' });
  }
  run(`UPDATE transactions SET fields = ? WHERE id = ?`, JSON.stringify([['Gift', g.label], ...order.fields, ['Claimed', 'By link']]), t.id);
  if (order.costKobo != null) run('UPDATE transactions SET cost_kobo = ? WHERE id = ?', order.costKobo, t.id);
  run(`UPDATE transactions SET status = 'pending' WHERE id = ? AND status = 'held'`, t.id);
  let result;
  try {
    result = await order.fulfil(t.ref);
  } catch (err) {
    if (err?.definite !== true) {
      // Unknown outcome: the pending checker finishes it (or refunds the sender). The gift counts as claimed.
      run(`UPDATE gift_links SET status = 'claimed', claimed_at = ? WHERE id = ?`, now(), g.id);
      inbox(g.user_id, { title: '🎁 Your gift is being delivered', body: `${g.label} was claimed by ${maskPhone(phone)}. The network is confirming it now.`, link: 'app/history' });
      return { status: 'processing', label: g.label, phone: maskPhone(phone) };
    }
    // Refused (wrong number or network): let the friend try again, up to GIFT_TRIES times, then refund the sender.
    const tries = g.tries + 1;
    const gone = tx(() => {
      // Settled while the network was answering (e.g. the owner refunded it): keep that, never put it back on hold.
      const st = getTxn(t.id).status;
      if (st !== 'pending') { run(`UPDATE gift_links SET status = ? WHERE id = ?`, st === 'success' ? 'claimed' : 'refunded', g.id); return 'settled'; }
      run(`UPDATE transactions SET status = 'held', fields = ? WHERE id = ?`, t.fields, t.id);
      run(`UPDATE gift_links SET status = 'open', tries = ?, claim_phone = NULL, claiming_at = NULL WHERE id = ?`, tries, g.id);
      return tries >= GIFT_TRIES ? refundGift({ ...g, status: 'open' }, `The network refused it ${GIFT_TRIES} times.`) : false;
    });
    if (gone === 'settled') throw new HttpError(410, 'This gift is no longer available.', { code: 'GIFT_GONE' });
    if (gone) {
      inbox(g.user_id, { title: '🎁 Your gift was refunded', body: `${g.label} couldn’t be delivered after ${GIFT_TRIES} tries. The money is back in your wallet.`, link: 'app/history' });
      throw new HttpError(410, 'The network refused this number too many times, so the gift was returned to the sender.', { code: 'GIFT_GONE' });
    }
    throw new HttpError(502, `The network couldn’t deliver to ${maskPhone(phone)}. Check the number${g.service === 'data' ? ` (it must be ${/^(MTN|Airtel)/.test(g.network) ? "an" : "a"} ${g.network} line)` : ' and network'} and try again.`, { code: 'GIFT_RETRY', field: 'phone' });
  }
  const settledMeanwhile = tx(() => {
    const cur = getTxn(t.id);
    // The owner refunded it while the network was answering: keep the refund (and tell them below).
    if (cur.status !== 'pending') { run(`UPDATE gift_links SET status = 'claimed', claimed_at = ? WHERE id = ?`, now(), g.id); return cur.status; }
    const pref = result.providerRef && !get('SELECT 1 FROM transactions WHERE provider_ref = ?', String(result.providerRef)) ? String(result.providerRef) : null;
    run(`UPDATE transactions SET status = 'success', fields = ?, provider_ref = ? WHERE id = ?`,
      JSON.stringify([...JSON.parse(cur.fields), ...(result.fields || []), ...(result.providerRef ? [['Provider ref', String(result.providerRef)]] : [])]), pref, t.id);
    if (Number(result.cost) > 0) run('UPDATE transactions SET cost_kobo = ? WHERE id = ?', toKobo(Number(result.cost)), t.id);
    run(`UPDATE gift_links SET status = 'claimed', claimed_at = ? WHERE id = ?`, now(), g.id);
    awardForPurchase(t.id);
    return null;
  });
  if (settledMeanwhile) {
    console.warn(`[gift] ${t.ref} delivered after it was marked ${settledMeanwhile}`);
    tgAlert('failedOrders', `⚠️ Delivered after you refunded it: Gift ${g.label}`, [`${sender?.name || g.user_id} · Ref ${t.ref}`, 'The network delivered the gift, but the order was already refunded. The sender got it free: decide whether to ask them.'], 'admin/transactions');
    return { status: 'delivered', label: g.label, phone: maskPhone(phone) };
  }
  sendReceipt(t.id);
  inbox(g.user_id, { title: '🎁 Your gift was claimed', body: `${g.label} was delivered to ${maskPhone(phone)}.`, link: 'app/gift' });
  return { status: 'delivered', label: g.label, phone: maskPhone(phone) };
}

/** Refunds unclaimed gifts after GIFT_DAYS and frees claims that were interrupted (e.g. a restart mid-claim). */
export function expireGifts() {
  const t = now();
  const stale = new Date(Date.now() - 30 * 60_000).toISOString();
  run(`UPDATE gift_links SET status = 'open', claim_phone = NULL, claiming_at = NULL WHERE status = 'claiming' AND claiming_at < ?
       AND txn_id IN (SELECT id FROM transactions WHERE status = 'held')`, stale);
  // Interrupted after the order was sent: the order's own state decides (the pending checker finishes or refunds it).
  run(`UPDATE gift_links SET status = 'claimed', claimed_at = COALESCE(claimed_at, ?) WHERE status = 'claiming' AND claiming_at < ?
       AND txn_id IN (SELECT id FROM transactions WHERE status IN ('success', 'pending'))`, t, stale);
  run(`UPDATE gift_links SET status = 'refunded' WHERE status = 'claiming' AND claiming_at < ?
       AND txn_id IN (SELECT id FROM transactions WHERE status IN ('failed', 'refunded'))`, stale);
  let n = 0;
  for (const g of all(`SELECT * FROM gift_links WHERE status = 'open' AND expires_at <= ? LIMIT 500`, t)) {
    if (tx(() => refundGift(g, `Not claimed within ${GIFT_DAYS} days.`))) {
      n++;
      const total = getTxn(g.txn_id)?.total_kobo || 0;
      inbox(g.user_id, { title: '🎁 Unclaimed gift refunded', body: `${g.label} wasn’t claimed within ${GIFT_DAYS} days, so ${naira(total)} is back in your wallet.`, link: 'app/history' });
    }
  }
  return n;
}
