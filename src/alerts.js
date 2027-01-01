// Emails that keep the owner informed and give customers receipts:
//   - Low VTU-provider balance: when the ClubKonnect wallet drops below the alert level, the owner is emailed
//     (at most once every 6 hours while it stays low), so orders don't start failing unnoticed.
//   - Daily summary: each morning (from 7am) yesterday's sales, profit, money in, new customers and problems.
//   - Customer receipts: after a successful purchase or wallet top-up (customers can switch them off in Settings).
// Settings: Admin › Settings › Alerts & emails (config.alerts).
import { sendWinbacks } from './winback.js';
import config from './config.js';
import { get, run } from './db.js';
import provider from './providers/index.js';
import { moneyReport } from './finance.js';
import { mailLowBalance, mailDailyReport, mailReceipt } from './mailer.js';
import { publicTxn } from './ledger.js';
import { now } from './util.js';
import { checkPrices, guardAllPrices } from './priceGuard.js';
import pairgate, { pairgateReady } from './providers/pairgate.js';
import { syncPairgate, lastPairgateSync, pricing } from './providers/pairgateSync.js';
import { husmodataOn } from './providers/husmodata.js';
import { syncHusmodata, lastHusmodataSync, HM_SYNC_VERSION } from './providers/husmodataSync.js';
let hmTriedAt = 0, pgTriedAt = 0, anTriedAt = 0;
const linkTriedAt = { gsubz: 0, datagift: 0, vtuagent: 0 };
import { emailBackup } from './backupMail.js';
import { tgAlert } from './telegram.js';
import { inbox } from './inbox.js';
import { asSiteOf } from './sites.js';
import { payDueReferralBonuses } from './gift.js';
import { sendDailyNotice } from './dailyNotice.js';
import { checkBoostOrders, boostCatalog } from './boost.js';
import { checkSmsMessages } from './sms.js';
import { refreshTermiiSenders } from './providers/termii.js';
import { anOn } from './providers/airtimenigeria.js';
import { syncAirtimeNigeria, lastAnSync, AN_SYNC_VERSION } from './providers/airtimenigeriaSync.js';
import { syncLinked, lastLinkSync } from './providers/linkSync.js';
import { gsubzOn, gsubzBalance } from './providers/gsubz.js';
import { vtuagentOn, vtuagentBalance } from './providers/vtuagent.js';
import { datagiftOn, datagiftAlertBalance } from './providers/datagift.js';
import { husmodataBalance } from './providers/husmodata.js';
import { checkAccountOrders } from './accounts.js';
import { refreshCkExtras } from './internet.js';
import { checkPriceAlerts } from './priceAlerts.js';
import { emailSeasonalWishes, sendSeasonalWishes } from './seasonal.js';
import { sendExpiryReminders } from './engage.js';
import { expireGifts } from './giftLinks.js';

const STATE_KEY = 'alertState';
const getState = () => { try { return JSON.parse(get('SELECT value FROM settings WHERE key = ?', STATE_KEY)?.value || '{}'); } catch { return {}; } };
const setState = patch => run(`INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?,?,?,?)
  ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`, STATE_KEY, JSON.stringify({ ...getState(), ...patch }), now(), 'alerts');

/** Checks the VTU provider balance; emails the owner if it is below the alert level. Returns what happened. */
export async function checkProviderBalance({ force = false } = {}) {
  const limit = Number(config.alerts.lowBalance) || 0;
  if (!limit || typeof provider.balance !== 'function' || !config.adminEmail) return { checked: false };
  let balance;
  try { balance = await provider.balance(); } catch (err) { return { checked: false, error: err.message }; }
  const state = getState();
  setState({ lastBalance: balance, lastBalanceAt: now() });
  if (balance >= limit) {
    if (state.lowSince || state.lowAlertAt) setState({ lowSince: null, lowAlertAt: null }); // topped up: alert again as soon as it drops
    return { checked: true, balance, low: false };
  }
  const recently = state.lowAlertAt && Date.now() - Date.parse(state.lowAlertAt) < 6 * 3600_000;
  if (recently && !force) return { checked: true, balance, low: true, alerted: false };
  await mailLowBalance(config.adminEmail, { balance, limit, provider: provider.name });
  tgAlert('lowBalance', `⚠️ Low ${provider.name} balance: ₦${Number(balance).toLocaleString('en-NG')}`, [`Below your alert level of ₦${Number(limit).toLocaleString('en-NG')}. Top it up soon or orders will fail.`], 'admin/money');
  setState({ lowAlertAt: now(), lowSince: state.lowSince || now() });
  return { checked: true, balance, low: true, alerted: true };
}

/** Pairgate (data supplier): alerts the owner when its balance is low, at most every 6 hours. */
export async function checkPairgateBalance() {
  const limit = Math.min(Number(config.alerts.lowBalance) || 0, 2000) || 1000; // Pairgate holds less than ClubKonnect
  if (!config.pairgate.enabled || !pairgateReady() || !config.adminEmail) return { checked: false };
  let balance;
  try { balance = await pairgate.balance(); } catch (err) { return { checked: false, error: err.message }; }
  const state = getState();
  if (balance >= limit) { if (state.pgLowAlertAt) setState({ pgLowAlertAt: null }); return { checked: true, balance, low: false }; }
  if (state.pgLowAlertAt && Date.now() - Date.parse(state.pgLowAlertAt) < 6 * 3600_000) return { checked: true, balance, low: true, alerted: false };
  await mailLowBalance(config.adminEmail, { balance, limit, provider: 'Pairgate' }).catch(() => {});
  tgAlert('lowBalance', `⚠️ Low Pairgate balance: ₦${Number(balance).toLocaleString('en-NG')}`, ['Top up Pairgate. Until then, data orders go to ClubKonnect (they still work, but cost you more).'], 'admin/money');
  setState({ pgLowAlertAt: now() });
  return { checked: true, balance, low: true, alerted: true };
}

/**
 * The other data suppliers (Husmodata, Gsubz, Datagift): alerts the owner when a switched-on supplier's balance is low,
 * at most every 6 hours each. With an empty wallet its orders go to the next supplier, or fail.
 */
export async function checkDataSupplierBalances() {
  const limit = Math.min(Number(config.alerts.lowBalance) || 0, 2000) || 1000;
  const list = [['husmodata', 'Husmodata', husmodataOn, husmodataBalance], ['gsubz', 'Gsubz', gsubzOn, gsubzBalance], ['datagift', 'Datagift', datagiftOn, datagiftAlertBalance], ['vtuagent', 'VTUAgent', vtuagentOn, vtuagentBalance]];
  const out = {};
  for (const [who, name, on, balanceOf] of list) {
    if (!on()) continue;
    let balance;
    try { balance = await balanceOf(); } catch (err) { out[who] = { checked: false, error: err.message }; continue; }
    if (balance == null) continue;
    const key = `${who}LowAlertAt`, state = getState();
    if (balance >= limit) { if (state[key]) setState({ [key]: null }); out[who] = { checked: true, balance, low: false }; continue; }
    if (state[key] && Date.now() - Date.parse(state[key]) < 6 * 3600_000) { out[who] = { checked: true, balance, low: true, alerted: false }; continue; }
    if (config.adminEmail) await mailLowBalance(config.adminEmail, { balance, limit, provider: name }).catch(() => {});
    tgAlert('lowBalance', `⚠️ Low ${name} balance: ₦${Number(balance).toLocaleString('en-NG')}`, [`Top up ${name}. Until then, data orders it can't pay for go to your next supplier, or fail and are refunded.`], 'admin/money');
    setState({ [key]: now() });
    out[who] = { checked: true, balance, low: true, alerted: true };
  }
  return out;
}

/** Yesterday's summary for the owner (once a day, from 7am; or straight away with force). */
export async function sendDailyReport({ force = false } = {}) {
  if (!config.adminEmail || (!config.alerts.dailyReport && !force)) return { sent: false };
  const today = new Date().toLocaleDateString('en-CA'); // YYYY-MM-DD, server time
  const state = getState();
  if (!force && (state.reportDate === today || new Date().getHours() < 7)) return { sent: false };
  const r = moneyReport({ period: 'yesterday' });
  const day = { from: r.period.from, to: r.period.to };
  const extra = {
    newCustomers: get('SELECT COUNT(*) AS n FROM users WHERE created_at >= ? AND created_at < ?', day.from, day.to).n,
    failedOrders: get(`SELECT COUNT(*) AS n FROM transactions WHERE status = 'failed' AND direction = 'debit' AND created_at >= ? AND created_at < ?`, day.from, day.to).n,
    pendingOrders: get(`SELECT COUNT(*) AS n FROM transactions WHERE status = 'pending' AND direction = 'debit' AND service <> 'withdrawal'`).n,
    pendingWithdrawals: get(`SELECT COUNT(*) AS n FROM withdrawals WHERE status = 'pending'`).n,
    openTickets: get(`SELECT COUNT(*) AS n FROM tickets WHERE status = 'open'`).n,
    airtimeQueue: get(`SELECT COUNT(*) AS n FROM airtime_sales WHERE status IN ('pending','approved')`).n,
    walletsOwed: get('SELECT COALESCE(SUM(wallet_kobo),0) AS s FROM users').s / 100,
    providerBalance: state.lastBalance ?? null,
  };
  await mailDailyReport(config.adminEmail, r, extra);
  tgAlert('dailySummary', `📊 ${r.period.label}: ₦${Number(r.profit).toLocaleString('en-NG')} profit`, [`${r.sales.orders} orders · ₦${Number(r.sales.revenue).toLocaleString('en-NG')} sales`, `${extra.newCustomers} new customers · ${extra.failedOrders} failed orders`, extra.pendingOrders ? `${extra.pendingOrders} orders still pending` : '', extra.pendingWithdrawals ? `${extra.pendingWithdrawals} withdrawals to pay` : '', extra.openTickets ? `${extra.openTickets} help requests waiting` : '', extra.providerBalance != null ? `ClubKonnect balance: ₦${Number(extra.providerBalance).toLocaleString('en-NG')}` : ''], 'admin/money');
  setState({ reportDate: today });
  return { sent: true };
}

/** Emails the customer a receipt for a successful purchase or top-up (never throws). */
export function sendReceipt(txnId) {
  try {
    const t = get('SELECT * FROM transactions WHERE id = ?', txnId);
    if (!t || t.status !== 'success') return;
    const amt = '₦' + (t.total_kobo / 100).toLocaleString('en-NG', { maximumFractionDigits: 2 });
    inbox(t.user_id, t.direction === 'credit'
      ? { title: `Wallet funded: +${amt}`, body: `${t.title} · Ref ${t.ref}`, link: 'app/history', kind: 'deposit' }
      : { title: `Successful: ${t.title}`, body: `${amt} · Ref ${t.ref}`, link: 'app/history', kind: 'order' });
    if (!config.alerts.receipts) return;
    const u = get('SELECT name, email, email_verified_at, email_receipts, site_id FROM users WHERE id = ?', t.user_id);
    if (!u?.email || !u.email_verified_at || u.email_receipts === 0) return;
    asSiteOf(u, () => mailReceipt(u.email, String(u.name).split(' ')[0], publicTxn(t)).catch(() => {})); // a store's customer: the store's name
  } catch (err) { console.error('[receipt]', err.message); }
}

/** Once a day: the price check (from 6am) and the encrypted backup email (from 1am). */
export async function dailyJobs() {
  const today = new Date().toLocaleDateString('en-CA'), hour = new Date().getHours(), state = getState();
  // Pairgate key added but plans never matched yet: match them now instead of waiting for the morning.
  if (pairgateReady() && !(lastPairgateSync()?.version >= 5)) await syncPairgate().catch(err => console.error('[pairgate]', err.message));
  // The data markup was changed (DATA_MARKUP): re-price every plan now, at most once an hour if Pairgate can't be reached.
  const ps = lastPairgateSync();
  if (pairgateReady() && ps && ps.markupPercent !== pricing().markupPercent && Date.now() - pgTriedAt > 3600_000) {
    pgTriedAt = Date.now();
    await syncPairgate().catch(err => console.error('[pairgate]', err.message));
  }
  // Husmodata just switched on (or off): link (or unlink) its plans now, at most once an hour if Husmodata can't be reached.
  const hs = lastHusmodataSync();
  if (pairgateReady() && (husmodataOn() ? !hs?.offers || (hs.v || 0) < HM_SYNC_VERSION : hs && !hs.off) && Date.now() - hmTriedAt > 3600_000) {
    hmTriedAt = Date.now();
    await syncHusmodata().catch(err => console.error('[husmodata]', err.message));
  }
  // AirtimeNigeria just switched on (or off), or its sync changed: link (or unlink) its plans now, at most once an hour.
  const as = lastAnSync();
  if (pairgateReady() && (anOn() ? !as?.offers || (as.v || 0) < AN_SYNC_VERSION : as && !as.off) && Date.now() - anTriedAt > 3600_000) {
    anTriedAt = Date.now();
    await syncAirtimeNigeria().catch(err => console.error('[airtimenigeria]', err.message));
  }
  // Gsubz or Datagift just switched on (or off): link (or unlink) their plans now, at most once an hour.
  for (const [who, on] of [['gsubz', gsubzOn], ['datagift', datagiftOn], ['vtuagent', vtuagentOn]]) {
    const ls = lastLinkSync(who);
    if (pairgateReady() && (on() ? !ls?.offers : ls && !ls.off) && Date.now() - linkTriedAt[who] > 3600_000) {
      linkTriedAt[who] = Date.now();
      await syncLinked(who).catch(err => console.error(`[${who}]`, err.message));
    }
  }
  // Smile internet plans and JAMB e-PIN types: once a day (and soon after start-up the first time).
  if (config.provider === 'clubkonnect' && state.ckExtrasDate !== today && (hour >= 5 || !state.ckExtrasDate)) {
    setState({ ckExtrasDate: today });
    await refreshCkExtras().catch(err => console.error('[ck-extras]', err.message));
  }
  if (config.alerts.priceGuard !== 'off' && hour >= 6 && state.priceDate !== today) {
    setState({ priceDate: today });
    await checkPrices().catch(err => console.error('[prices]', err.message));
    if (pairgateReady()) await syncPairgate().catch(err => console.error('[pairgate]', err.message));
    // After every supplier has updated its costs: no price anywhere below cost + the minimum profit.
    try { guardAllPrices(); } catch (err) { console.error('[prices]', err.message); }
  }
  if (config.alerts.emailBackup && hour >= 1 && state.backupDate !== today) {
    setState({ backupDate: today });
    const r = await emailBackup().catch(err => ({ sent: false, reason: err.message }));
    if (!r.sent) { console.error('[backup-email] not sent:', r.reason); tgAlert('system', '⚠️ Nightly backup was not sent', [String(r.reason || 'Unknown reason')], 'admin/settings'); }
  }
}

let timer = null;
/** Runs the balance check and the daily summary every 10 minutes (and once shortly after start-up). */
export function startAlerts() {
  if (timer) return;
  const tick = () => {
    checkProviderBalance().catch(() => {});
    checkPairgateBalance().catch(() => {});
    checkDataSupplierBalances().catch(() => {});
    sendDailyReport().catch(err => console.error('[alerts]', err.message));
    dailyJobs().catch(err => console.error('[daily]', err.message));
    sendWinbacks().catch(err => console.error('[winback]', err.message));
    try { payDueReferralBonuses(); } catch (err) { console.error('[referrals]', err.message); }
    try { sendDailyNotice(); } catch (err) { console.error('[daily-notice]', err.message); }
    try { checkPriceAlerts(); } catch (err) { console.error('[price-alerts]', err.message); }
    try { expireGifts(); } catch (err) { console.error('[gifts]', err.message); }
    import('./routes/transfer.js').then(m => m.expireCashLinks()).catch(err => console.error('[money-links]', err.message)); // lazy: transfer → services → alerts
    try { sendSeasonalWishes(); } catch (err) { console.error('[season]', err.message); } // e.g. Christmas wishes on 25 Dec
    emailSeasonalWishes().catch(err => console.error('[season] email', err.message)); // and by email
    try { sendExpiryReminders(); } catch (err) { console.error('[expiry]', err.message); } // 'your data runs out tomorrow'
    import('./payLinks.js').then(m => m.recoverPayOrders()).catch(err => console.error('[pay-link]', err.message)); // lazy: payLinks → paystack → alerts
    checkBoostOrders().catch(err => console.error('[boost]', err.message)); // refunds for cancelled / partly delivered boosts
    refreshTermiiSenders().catch(err => console.error('[termii] senders', err.message)); // approved sender names
    checkSmsMessages().catch(err => console.error('[sms]', err.message)); // refunds for SMS the gateway failed to send
    checkAccountOrders().catch(err => console.error('[accounts]', err.message)); // refunds for accounts not delivered
    boostCatalog().catch(() => {}); // keeps the Social Boost list fresh (hourly)
  };
  setTimeout(() => refreshTermiiSenders().catch(() => {}), 3_000).unref();
  setTimeout(tick, 30_000).unref();
  timer = setInterval(tick, 10 * 60_000);
  timer.unref();
}
