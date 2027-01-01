// Admin API. Every route needs an unlocked admin session (see security.requireAdmin),
// and every change is written to the audit log.
import express, { Router } from 'express';
import config from '../config.js';
import { get, all, run, tx, seedPlans } from '../db.js';
import { reminderStats } from '../engage.js';
import { waitingRetries, tellWaiting, tellForTxn, toldTxnIds, retryMessage, retryMessageFrom, DEFAULT_RETRY_MSG } from '../retryAlerts.js';
import { requireAdmin, requireOwner, isOwner, destroyAllSessions, rateLimit } from '../security.js';
import { creditWallet, debitWallet, getTxn, getUser, publicTxn } from '../ledger.js';
import { NETWORKS, PLAN_TYPES, SERVICES, DISCOS, CABLE, EXAMS } from '../catalog.js';
import { queryTxns, sendTxnCSV } from './account.js';
import { currentSettings, defaultSettings, updateSettings, resetSettings } from '../settings.js';
import { audit } from '../audit.js';
import { confirmPayment, paystackEnabled, paystackPayouts } from '../paystack.js';
import { loanStatus, savingsSummary, savingsTotals } from '../extras.js';
import { awardForPurchase, reverseForTxn, rewardsSummary, rewardsTotals } from '../rewards.js';
import provider from '../providers/index.js';
import { bettingCompanies } from '../betting.js';
import pairgate, { pairgateReady } from '../providers/pairgate.js';
import { syncPairgate, lastPairgateSync, pairgatePlans, pricing as pairgatePricing } from '../providers/pairgateSync.js';
import { husmodataReady, husmodataOn } from '../providers/husmodata.js';
import { closeAccount } from '../closeAccount.js';
import { lastHusmodataSync } from '../providers/husmodataSync.js';
import { lastLinkSync } from '../providers/linkSync.js';
import { gsubzReady, gsubzOn } from '../providers/gsubz.js';
import { datagiftReady, datagiftOn } from '../providers/datagift.js';
import { vtuagentReady, vtuagentOn } from '../providers/vtuagent.js';
import { syncFromClubKonnect, lastSync } from '../providers/clubkonnectSync.js';
import { refreshCkExtras } from '../internet.js';
import { checkPendingOrders } from '../pending.js';
import { moneyReport, moneyNow } from '../finance.js';
import { mailIsLive, mailSaleUpdate, mailTicketReply } from '../mailer.js';
import { asSiteOf } from '../sites.js';
import { publicTicket } from './support.js';
import { checkProviderBalance, sendDailyReport } from '../alerts.js';
import { dueForReminder, sendWinbacks, remindersWaiting, reminderPreview, skipReminders, getTemplates, saveTemplates, templateSample, checkWording, DEFAULT_TEMPLATES } from '../winback.js';
import { checkPrices, lastPriceCheck } from '../priceGuard.js';
import { emailBackup, backupPassword } from '../backupMail.js';
import { publicSale } from './sell.js';
import { readinessChecks } from '../readiness.js';
import { HttpError, bad, isEmail, isPhone, normalizePhone, cleanName, likeEscape, newId, now, parseAmount, toCSV, toKobo, toNaira } from '../util.js';
import { notify } from '../notify.js';
import { publicTelegram, startLink, finishLink, updateTelegram, unlinkTelegram, testTelegram } from '../telegram.js';
import { inbox } from '../inbox.js';
import { listPromos, savePromo, cleanCode } from '../promos.js';
import { listDeals, saveDeal, setDealActive, notifyDeal } from '../deals.js';
import { getCheckinSettings, saveCheckinSettings, checkinStats, returnPointsForTxn } from '../checkin.js';
import { adminWithdrawalRoutes } from './withdraw.js';
import { analyticsReport } from '../analytics.js';
import { seasonCalendar, saveSeasonSettings } from '../seasonal.js';

const router = Router();
const SVC_SQL = SERVICES.map(s => "'" + s + "'").join(','); // purchase services, for counting real orders
router.use(requireAdmin);
router.use(rateLimit({ name: 'admin', windowMs: 60_000, max: 240 }));

/* ---------------- Overview ---------------- */
// Customers waiting to be told a service works again; "Tell them now" after a top-up or a fix.
router.get('/retry-alerts', (_req, res) => res.json({ waiting: waitingRetries(), message: retryMessage(), defaultMessage: DEFAULT_RETRY_MSG }));
router.post('/retry-alerts/tell', (req, res) => {
  const service = req.body?.service ? String(req.body.service).slice(0, 30) : null;
  const m = retryMessageFrom(req.body);
  if (m.error) throw new HttpError(400, m.error);
  const sent = tellWaiting(service, m.msg);
  audit(req, 'retry.tell', service || 'all', { sent });
  res.json({ sent, waiting: waitingRetries() });
});

// Why customers deleted their own accounts (no personal details are kept with the reason).
router.get('/deletions', (_req, res) => {
  const since = new Date(Date.now() - 90 * 864e5).toISOString();
  const counts = all(`SELECT reason, COUNT(*) AS n, SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS recent
    FROM account_deletions GROUP BY reason ORDER BY n DESC`, since);
  const list = all('SELECT reason, detail, tier, created_at AS at FROM account_deletions ORDER BY created_at DESC LIMIT 100');
  res.json({ total: counts.reduce((s, c) => s + c.n, 0), recent: counts.reduce((s, c) => s + (c.recent || 0), 0), counts, list });
});

// Data expiry reminders: sent, renewed after, due soon.
router.get('/expiry-reminders', (req, res) => res.json(reminderStats(Math.min(90, Math.max(1, Number(req.query.days) || 30)))));

router.get('/overview', (_req, res) => {
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const svcList = SERVICES.map(s => `'${s}'`).join(',');
  const sales = get(`SELECT COALESCE(SUM(total_kobo),0) AS s, COUNT(*) AS n FROM transactions WHERE direction='debit' AND status='success' AND service IN (${svcList})`);
  const todays = get(`SELECT COALESCE(SUM(total_kobo),0) AS s, COUNT(*) AS n FROM transactions WHERE direction='debit' AND status='success' AND service IN (${svcList}) AND created_at >= ?`, today.toISOString());
  const bySvc = Object.fromEntries(SERVICES.map(s => [s, 0]));
  for (const r of all(`SELECT service, SUM(total_kobo) AS s FROM transactions WHERE direction='debit' AND status='success' AND service IN (${svcList}) GROUP BY service`)) bySvc[r.service] = toNaira(r.s);
  res.json({
    customers: get(`SELECT COUNT(*) AS n FROM users WHERE status <> 'deleted'`).n,
    newToday: get('SELECT COUNT(*) AS n FROM users WHERE created_at >= ?', today.toISOString()).n,
    unverified: get(`SELECT COUNT(*) AS n FROM users WHERE email_verified_at IS NULL AND phone_verified_at IS NULL AND status <> 'deleted'`).n,
    suspended: get(`SELECT COUNT(*) AS n FROM users WHERE status = 'suspended'`).n,
    totalSales: toNaira(sales.s), orders: sales.n,
    todaySales: toNaira(todays.s), todayOrders: todays.n,
    walletTotal: toNaira(get('SELECT COALESCE(SUM(wallet_kobo),0) AS s FROM users').s),
    failedOrders: get(`SELECT COUNT(*) AS n FROM transactions WHERE status='failed'`).n,
    pendingOrders: get(`SELECT COUNT(*) AS n FROM transactions WHERE status='pending' AND service <> 'withdrawal'`).n,
    retryWaiting: waitingRetries(),
    reminders: (({ totals, dueSoon }) => ({ ...totals, dueSoon }))(reminderStats(7)),
    pendingSales: get(`SELECT COUNT(*) AS n FROM airtime_sales WHERE status IN ('pending','approved')`).n,
    openTickets: get(`SELECT COUNT(*) AS n FROM tickets WHERE status = 'open'`).n,
    pendingWithdrawals: get(`SELECT COUNT(*) AS n FROM withdrawals WHERE status = 'pending'`).n,
    remindersWaiting: config.alerts.winback && config.alerts.winbackApproval ? dueForReminder(config.alerts.winbackDays || 3, 100_000).length : 0,
    savings: savingsTotals(),
    rewards: rewardsTotals(),
    bySvc,
    status: { maintenance: config.maintenance, signupsOpen: config.signupsOpen, services: config.services, demoMode: config.demoMode, provider: config.provider },
    recent: queryTxns({}, null, 8).map(t => publicTxn(t, { withUser: true })),
  });
});

adminWithdrawalRoutes(router, audit); // /admin/withdrawals
router.get('/analytics', (req, res) => res.json(analyticsReport(req.query.days)));

/* ---------------- Celebrations (greeting card + wishes) ---------------- */
// Nigeria's year by default; from 26 Dec (after Christmas) the coming year.
const seasonYear = v => { const y = Math.trunc(Number(v)); if (y >= 2000 && y <= 2100) return y; const d = new Date(Date.now() + 3600_000).toISOString(); return Number(d.slice(0, 4)) + (d.slice(5, 10) >= '12-26' ? 1 : 0); };
router.get('/seasons', (req, res) => { const y = seasonYear(req.query.year); res.json({ year: y, list: seasonCalendar(y) }); });
router.post('/seasons', (req, res) => {
  saveSeasonSettings(req.body || {}, req.user?.email || 'admin');
  audit(req, 'seasons.update', JSON.stringify(req.body || {}).slice(0, 200));
  const y = seasonYear(req.body?.year);
  res.json({ year: y, list: seasonCalendar(y) });
});

/* ---------------- Customer reviews (shown on the home page) ---------------- */
router.get('/reviews', (_req, res) => res.json({ reviews: all('SELECT * FROM reviews ORDER BY created_at DESC') }));
router.post('/reviews', (req, res) => {
  const b = req.body || {};
  const name = String(b.name || '').trim().slice(0, 60), text = String(b.text || '').trim().slice(0, 400), location = String(b.location || '').trim().slice(0, 60);
  const rating = Math.round(Number(b.rating));
  if (name.length < 2) throw bad('Enter the customer’s name.', 'name');
  if (text.length < 10) throw bad('Enter what they said (at least 10 characters).', 'text');
  if (!(rating >= 1 && rating <= 5)) throw bad('Choose 1 to 5 stars.', 'rating');
  run('INSERT INTO reviews (id, name, location, text, rating, active, created_at) VALUES (?,?,?,?,?,1,?)', newId('rv'), name, location || null, text, rating, now());
  audit(req, 'review.add', name);
  res.json({ reviews: all('SELECT * FROM reviews ORDER BY created_at DESC') });
});
router.patch('/reviews/:id', (req, res) => {
  const active = req.body?.active ? 1 : 0;
  const r = get('SELECT text FROM reviews WHERE id = ?', req.params.id);
  if (!r) throw bad('That review no longer exists.');
  if (active && /^\[Private feedback\]/.test(r.text)) throw bad('Private feedback can’t be published.');
  run('UPDATE reviews SET active = ? WHERE id = ?', active, req.params.id);
  audit(req, active ? 'review.approve' : 'review.hide', req.params.id);
  res.json({ reviews: all('SELECT * FROM reviews ORDER BY created_at DESC') });
});
router.delete('/reviews/:id', (req, res) => {
  run('DELETE FROM reviews WHERE id = ?', req.params.id);
  audit(req, 'review.delete', req.params.id);
  res.json({ reviews: all('SELECT * FROM reviews ORDER BY created_at DESC') });
});

/* ---------------- Today's deals ---------------- */
const dealTargets = () => ({ data: Object.keys(NETWORKS), airtime: Object.keys(NETWORKS), electricity: DISCOS.map(d => d.id), cable: Object.keys(CABLE), exam: EXAMS.map(e => e.id),
  betting: (() => { try { return bettingCompanies().map(c => c.code); } catch { return []; } })(), recharge: Object.keys(NETWORKS), internet: [], sms: [], boost: [], otp: [], accounts: [] });
router.get('/deals', (_req, res) => res.json({ deals: listDeals() }));
router.get('/checkin', (_req, res) => res.json({ settings: getCheckinSettings(), stats: checkinStats() }));
router.put('/checkin', (req, res) => {
  const settings = saveCheckinSettings(req.body || {});
  audit(req, 'checkin.settings', 'checkin', settings);
  res.json({ settings, stats: checkinStats() });
});
router.post('/deals', (req, res) => {
  const id = saveDeal(req.body || {}, { targets: dealTargets() });
  audit(req, 'deal.save', id, req.body || {});
  res.json({ id, deals: listDeals() });
});
router.post('/deals/:id/active', (req, res) => {
  setDealActive(req.params.id, !!req.body?.active);
  audit(req, 'deal.active', req.params.id, { active: !!req.body?.active });
  res.json({ deals: listDeals() });
});
router.post('/deals/:id/notify', (req, res) => {
  const sent = notifyDeal(req.params.id);
  audit(req, 'deal.notify', req.params.id, { sent });
  res.json({ sent, deals: listDeals() });
});

/* ---------------- Promo codes ---------------- */
router.get('/promos', (_req, res) => res.json({ promos: listPromos() }));
router.post('/promos', (req, res) => {
  const code = savePromo(req.body || {});
  audit(req, 'promo.save', code, req.body || {});
  res.json({ promos: listPromos() });
});
router.post('/promos/:code/active', (req, res) => {
  run('UPDATE promos SET active = ? WHERE code = ?', req.body?.active ? 1 : 0, cleanCode(req.params.code));
  audit(req, 'promo.active', cleanCode(req.params.code), { active: !!req.body?.active });
  res.json({ promos: listPromos() });
});

/* ---------------- Support requests ---------------- */
router.get('/support', (req, res) => {
  const status = ['open', 'answered', 'closed'].includes(req.query.status) ? req.query.status : null;
  const rows = all(`SELECT * FROM tickets ${status ? 'WHERE status = ?' : ''} ORDER BY CASE status WHEN 'open' THEN 0 ELSE 1 END, created_at DESC LIMIT 200`, ...(status ? [status] : []));
  res.json({
    tickets: rows.map(t => publicTicket(t, { withUser: true })),
    counts: Object.fromEntries(['open', 'answered', 'closed'].map(k => [k, get('SELECT COUNT(*) AS n FROM tickets WHERE status = ?', k).n])),
  });
});

/** Reply to a request: { reply, close } — the customer is emailed the reply. Or { reopen: true }. */
router.post('/support/:id/reply', (req, res) => {
  const t = get('SELECT * FROM tickets WHERE id = ?', req.params.id);
  if (!t) throw new HttpError(404, 'Request not found.');
  if (req.body?.reopen === true) {
    run(`UPDATE tickets SET status = 'open', updated_at = ? WHERE id = ?`, now(), t.id);
    audit(req, 'support.reopen', t.ref);
    return res.json({ ticket: publicTicket(get('SELECT * FROM tickets WHERE id = ?', t.id), { withUser: true }) });
  }
  const reply = String(req.body?.reply || '').trim();
  if (reply.length < 2) throw bad('Write a reply.', 'reply');
  if (reply.length > 2000) throw bad('Keep the reply under 2,000 characters.', 'reply');
  const status = req.body?.close === false ? 'answered' : 'closed';
  run(`UPDATE tickets SET reply = ?, status = ?, replied_by = ?, replied_at = ?, updated_at = ? WHERE id = ?`, reply, status, req.user.id, now(), now(), t.id);
  audit(req, 'support.reply', t.ref, { status });
  const fresh = publicTicket(get('SELECT * FROM tickets WHERE id = ?', t.id), { withUser: true });
  const u = getUser(t.user_id);
  if (u?.email && (u.email_verified_at || !u.phone_verified_at)) asSiteOf(u, () => mailTicketReply(u.email, u.name.split(' ')[0], fresh).catch(() => {})); // not to an unconfirmed email of an SMS-verified account
  inbox(t.user_id, { title: `Support replied to ${fresh.ref}`, body: reply.slice(0, 200), link: 'app/support', kind: 'support' });
  res.json({ ticket: fresh });
});

/* ---------------- Telegram alerts (owner only: the alerts go to whoever links their chat) ---------------- */
router.get('/telegram', (_req, res) => res.json({ telegram: publicTelegram() }));
router.post('/telegram/link', requireOwner, async (req, res) => {
  try { res.json(await startLink()); } catch (err) { throw new HttpError(400, err.message); }
});
router.post('/telegram/check', requireOwner, async (req, res) => {
  let r; try { r = await finishLink(); } catch (err) { throw new HttpError(400, err.message); }
  if (r.linked) audit(req, 'telegram.link', r.chatName);
  res.json({ ...r, telegram: publicTelegram() });
});
router.patch('/telegram', requireOwner, (req, res) => {
  try { updateTelegram(req.body || {}); } catch (err) { throw bad(err.message, 'depositMin'); }
  audit(req, 'telegram.settings', null, req.body || {});
  res.json({ telegram: publicTelegram() });
});
router.post('/telegram/test', requireOwner, async (req, res) => {
  try { await testTelegram(); } catch (err) { throw new HttpError(400, err.message); }
  res.json({ ok: true });
});
router.delete('/telegram', requireOwner, (req, res) => { unlinkTelegram(); audit(req, 'telegram.unlink'); res.json({ telegram: publicTelegram() }); });

/* ---------------- Poster picture: the owner's own photo instead of our family illustration ----------------
   Sent as the raw image (the app shrinks it first). Only real JPEG/PNG/WebP files up to 2 MB. */
const PIC_MAGIC = { 'image/jpeg': [0xff, 0xd8, 0xff], 'image/png': [0x89, 0x50, 0x4e, 0x47], 'image/webp': [0x52, 0x49, 0x46, 0x46] };
router.put('/poster-picture', express.raw({ type: Object.keys(PIC_MAGIC), limit: '2mb' }), (req, res) => {
  const mime = String(req.get('content-type') || '').split(';')[0].trim().toLowerCase();
  const buf = Buffer.isBuffer(req.body) ? req.body : null;
  if (!PIC_MAGIC[mime] || !buf) throw bad('Choose a JPG, PNG or WebP picture.', 'picture');
  if (buf.length < 200) throw bad('That picture is empty or damaged.', 'picture');
  if (!PIC_MAGIC[mime].every((b, i) => buf[i] === b) || (mime === 'image/webp' && buf.subarray(8, 12).toString('latin1') !== 'WEBP')) throw bad('That file isn’t a valid picture.', 'picture');
  const at = now();
  run(`INSERT INTO site_images (key, mime, data, updated_at) VALUES ('poster', ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET mime = excluded.mime, data = excluded.data, updated_at = excluded.updated_at`, mime, buf, at);
  audit(req, 'poster.picture', null, { bytes: buf.length });
  res.json({ picture: at });
});
router.delete('/poster-picture', (req, res) => {
  run(`DELETE FROM site_images WHERE key = 'poster'`);
  audit(req, 'poster.picture.reset');
  res.json({ picture: null });
});

/* ---------------- Reminder emails waiting for approval (src/winback.js) ---------------- */
router.get('/reminders', (_req, res) => res.json({
  enabled: config.alerts.winback, approval: config.alerts.winbackApproval, days: config.alerts.winbackDays, newbieDays: config.alerts.newbieDays, mailLive: mailIsLive(),
  waiting: remindersWaiting(),
  recent: all(`SELECT name, email, winback_at AS at FROM users WHERE winback_at IS NOT NULL ORDER BY winback_at DESC LIMIT 15`),
}));
// The wording of the two kinds of reminder (bought before / never bought), with a sample of each.
const wordingOrBad = (w, label) => { try { return checkWording(w, label); } catch (err) { throw bad(err.message, err.field); } };
router.get('/reminders/templates', (_req, res) => res.json({ templates: getTemplates(), defaults: DEFAULT_TEMPLATES }));
router.post('/reminders/templates/preview', (req, res) => {
  const kind = req.body?.kind === 'newbie' ? 'newbie' : 'buyer';
  wordingOrBad(req.body);
  const m = templateSample(kind, req.body);
  res.json({ subject: m.subject, html: m.html });
});
router.put('/reminders/templates', (req, res) => {
  let t;
  try { t = saveTemplates(req.body?.templates); } catch (err) { throw bad(err.message, err.field); }
  audit(req, 'reminders.wording');
  res.json({ templates: t });
});
router.get('/reminders/:id/preview', (req, res) => {
  const p = reminderPreview(req.params.id);
  if (!p) throw new HttpError(404, 'Customer not found.');
  res.json(p);
});
// Preview with the admin's edited wording for this one customer (nothing is saved).
router.post('/reminders/:id/preview', (req, res) => {
  const p = reminderPreview(req.params.id, wordingOrBad(req.body));
  if (!p) throw new HttpError(404, 'Customer not found.');
  res.json(p);
});
const reminderIds = b => { const ids = b?.ids; if (!Array.isArray(ids) || !ids.length || ids.length > 1000 || ids.some(x => typeof x !== 'string')) throw bad('Choose at least one customer.', 'ids'); return ids; };
router.post('/reminders/send', async (req, res) => {
  const ids = reminderIds(req.body);
  if (!config.alerts.winback) throw new HttpError(400, 'Reminder emails are turned off in Settings › Alerts & emails.');
  const custom = req.body.custom ? wordingOrBad(req.body.custom) : null;
  if (custom && ids.length !== 1) throw bad('Edited wording can only be sent to one customer at a time.', 'ids');
  const r = await sendWinbacks({ ids, custom });
  audit(req, 'reminders.send', null, { asked: ids.length, sent: r.sent, edited: !!custom });
  res.json({ ...r, mailLive: mailIsLive() });
});
router.post('/reminders/skip', (req, res) => {
  const r = skipReminders(reminderIds(req.body));
  audit(req, 'reminders.skip', null, { skipped: r.skipped });
  res.json(r);
});

/* ---------------- Alerts: test them from the admin panel ---------------- */
router.post('/alerts/test', async (req, res) => {
  const what = req.body?.what;
  if (what === 'balance') return res.json({ result: await checkProviderBalance({ force: true }), to: config.adminEmail, mailLive: mailIsLive() });
  if (what === 'report') return res.json({ result: await sendDailyReport({ force: true }), to: config.adminEmail, mailLive: mailIsLive() });
  if (what === 'prices') { const result = await checkPrices({ mode: config.alerts.priceGuard === 'off' ? 'alert' : config.alerts.priceGuard }); audit(req, 'prices.check', null, { raised: result.raised?.length, hidden: result.hidden?.length }); return res.json({ result }); }
  if (what === 'backup') { const result = await emailBackup(); audit(req, 'backup.email', null, { sent: result.sent }); return res.json({ result, to: config.adminEmail, mailLive: mailIsLive() }); }
  throw bad('Choose what to test.', 'what');
});

/* ---------------- Store settings: fees, contacts, services on/off, maintenance, prices ---------------- */
router.get('/settings', (_req, res) => res.json({
  settings: currentSettings(), defaults: defaultSettings(),
  info: {
    demoMode: config.demoMode, provider: config.provider, requireEmailVerification: config.requireEmailVerification,
    mailProvider: config.mail.provider, mailLive: mailIsLive(), adminSessionMinutes: config.adminSessionMinutes,
    adminIps: config.adminIps, secureCookies: config.secureCookies, sessionDays: config.sessionDays, backupKeep: config.backupKeep,
    readiness: readinessChecks(),
    priceCheck: lastPriceCheck(), priceCheckAll: (() => { try { return JSON.parse(get(`SELECT value FROM settings WHERE key = 'priceGuardAll'`)?.value || 'null'); } catch { return null; } })(), backupPasswordSet: backupPassword().length >= 12,
    winback: { due: dueForReminder(config.alerts.winbackDays || 3, 100000).length, sent30: get(`SELECT COUNT(*) AS n FROM users WHERE winback_at >= ?`, new Date(Date.now() - 30 * 86_400_000).toISOString()).n,
      off: get(`SELECT COUNT(*) AS n FROM users WHERE email_reminders = 0 AND status = 'active'`).n },
    paystackWebhook: (() => { try { return JSON.parse(get(`SELECT value FROM settings WHERE key = 'paystackWebhook'`)?.value || 'null'); } catch { return null; } })(),
  },
}));
router.patch('/settings', (req, res) => {
  const { before, after } = updateSettings(req.body || {}, req.user.id);
  for (const key of Object.keys(after)) audit(req, 'settings.update', key, { before: before[key], after: after[key] });
  res.json({ settings: currentSettings() });
});
router.post('/settings/reset', (req, res) => {
  const keys = Array.isArray(req.body?.keys) ? req.body.keys.map(String) : null;
  resetSettings(keys);
  audit(req, 'settings.reset', keys ? keys.join(',') : 'all');
  res.json({ settings: currentSettings() });
});

/* ---------------- Money summary ---------------- */
router.get('/money', async (req, res) => {
  const q = { period: String(req.query.period || 'month'), from: req.query.from, to: req.query.to };
  res.json({ report: moneyReport(q), now: await moneyNow() });
});
router.get('/money.csv', (req, res) => {
  const r = moneyReport({ period: String(req.query.period || 'month'), from: req.query.from, to: req.query.to });
  audit(req, 'money.export', r.period.label);
  const rows = [['Date', 'Money in (after Paystack fees)', 'Orders', 'Sales', 'Cost at provider', 'Profit'],
    ...r.days.map(d => [d.date.slice(0, 10), d.moneyIn, d.orders, d.sales, d.cost, d.profit]),
    [], ['Period', r.period.label], ['Customers paid (Paystack)', r.moneyIn.customersPaid], ['Paystack fees', r.moneyIn.paystackFees],
    ['Sales', r.sales.revenue], ['Cost at provider', r.sales.cost], ['Cashback & commission', r.givenAway.rewards], ['Bonuses', r.givenAway.bonuses],
    ['Agent fees', r.otherIncome.agentFees], ['Profit', r.profit]];
  res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="master-tech-money-${new Date().toISOString().slice(0, 10)}.csv"` });
  res.send(toCSV(rows));
});

// Telegram customer bot: status, the daily send limit, and the one-time announcement to customers.
router.get('/tgbot', async (_req, res) => { const t = await import('../tgbot.js'); res.json(t.tgAdminStatus()); });
router.post('/tgbot', async (req, res) => {
  const t = await import('../tgbot.js');
  const r = t.setTgSendDaily(req.body?.sendDaily);
  audit(req, 'telegram.limit', 'Telegram daily send limit', { sendDaily: r.sendDaily });
  res.json(r);
});
router.post('/tgbot/announce', async (req, res) => {
  const t = await import('../tgbot.js');
  const r = t.announceTg(req.user.name);
  audit(req, 'telegram.announce', 'Told customers about the Telegram bot', r);
  res.json(r);
});
// Money links nobody has claimed yet: see them, and cancel a suspicious one (the sender is refunded).
router.get('/cashlinks', async (_req, res) => { const { openCashLinksAdmin } = await import('./transfer.js'); res.json({ links: openCashLinksAdmin() }); });
router.post('/cashlinks/:id/cancel', async (req, res) => {
  const { adminCancelCashLink } = await import('./transfer.js');
  const reason = String(req.body?.reason || '').trim().slice(0, 120);
  const l = adminCancelCashLink(req.params.id, reason);
  const u = getUser(l.user_id);
  audit(req, 'cashlink.cancel', `${u?.name} <${u?.email}>`, { amount: l.amount_kobo / 100, reason });
  res.json({ ok: true });
});

/* ---------------- VTU provider (ClubKonnect) ---------------- */
const ckConfigured = () => !!(process.env.CLUBKONNECT_USER_ID && process.env.CLUBKONNECT_API_KEY);
router.get('/provider', async (_req, res) => {
  let balance = null, balanceError = null;
  const ck = provider.name === 'clubkonnect' ? provider : (ckConfigured() ? (await import('../providers/clubkonnect.js')).default : null);
  if (ck) { try { balance = await ck.balance(); } catch (err) { balanceError = err.message; } }
  res.json({
    active: provider.name, clubkonnectConfigured: ckConfigured(), balance, balanceError, lastSync: lastSync(),
    pending: get(`SELECT COUNT(*) AS n FROM transactions WHERE status = 'pending' AND direction = 'debit' AND service <> 'withdrawal'`).n,
    belowCost: all('SELECT network, size, type, price_kobo, cost_kobo FROM plans WHERE active = 1 AND cost_kobo IS NOT NULL AND price_kobo <= cost_kobo').length,
  });
});
router.post('/provider/sync', async (req, res) => {
  if (!ckConfigured()) throw new HttpError(400, 'Add CLUBKONNECT_USER_ID and CLUBKONNECT_API_KEY to .env first.');
  const b = req.body || {};
  const markupPercent = Number(b.markupPercent ?? 5), minProfit = Number(b.minProfit ?? 10);
  if (!(markupPercent >= 0 && markupPercent <= 100)) throw bad('Markup must be 0–100%.', 'markupPercent');
  if (!(minProfit >= 0 && minProfit <= 10_000)) throw bad('Minimum profit must be ₦0–₦10,000.', 'minProfit');
  let summary;
  try { summary = await syncFromClubKonnect({ markupPercent, minProfit, updatePrices: !!b.updatePrices }); Object.assign(summary, await refreshCkExtras().catch(err => ({ extrasError: err.message }))); }
  catch (err) { throw new HttpError(502, `Couldn’t load from ClubKonnect: ${err.message}`); }
  audit(req, 'provider.sync', 'clubkonnect', { markupPercent, minProfit, updatePrices: !!b.updatePrices, ...summary });
  res.json({ summary, plans: all('SELECT * FROM plans').map(publicPlan) });
});
/* Pairgate: second supplier for data. Status, balance and the plan matching. */
router.get('/pairgate', async (req, res) => {
  let balance = null, balanceError = null;
  if (pairgateReady()) { try { balance = await pairgate.balance(); } catch (err) { balanceError = err.message; } }
  res.json({
    configured: pairgateReady(), enabled: config.pairgate.enabled, networks: config.pairgate.networks,
    balance, balanceError, lastSync: lastPairgateSync(), minProfit: pairgatePricing().minProfit,
    plans: pairgatePlans().map(p => ({ id: p.id, network: p.network, size: p.size, type: p.type, validity: p.validity, price: toNaira(p.price_kobo),
      ckCost: p.provider_code && p.ck_cost_kobo != null ? toNaira(p.ck_cost_kobo) : null, pgCost: p.pg_cost_kobo != null ? toNaira(p.pg_cost_kobo) : null, pgName: p.pg_name,
      hmCost: p.hm_plan_id && p.hm_cost_kobo != null ? toNaira(p.hm_cost_kobo) : null,
      gsCost: p.gs_plan && p.gs_cost_kobo != null ? toNaira(p.gs_cost_kobo) : null, dgCost: p.dg_plan_id && p.dg_cost_kobo != null ? toNaira(p.dg_cost_kobo) : null, vaCost: p.va_plan_id && p.va_cost_kobo != null ? toNaira(p.va_cost_kobo) : null, cost: toNaira(p.cost_kobo) })),
    husmodata: husmodataReady() ? { enabled: husmodataOn(), lastSync: lastHusmodataSync() } : null,
    extra: [gsubzReady() && { who: 'gsubz', name: 'Gsubz', enabled: gsubzOn(), lastSync: lastLinkSync('gsubz') }, datagiftReady() && { who: 'datagift', name: 'Datagift', enabled: datagiftOn(), lastSync: lastLinkSync('datagift') }, vtuagentReady() && { who: 'vtuagent', name: 'VTUAgent', enabled: vtuagentOn(), lastSync: lastLinkSync('vtuagent') }].filter(Boolean),
  });
});
router.post('/pairgate/sync', async (req, res) => {
  if (!pairgateReady()) throw new HttpError(400, 'Put PAIRGATE_API_KEY on the server first.');
  let summary;
  try { summary = await syncPairgate(); } catch (err) { throw new HttpError(502, `Couldn’t load from Pairgate: ${err.message}`); }
  audit(req, 'pairgate.sync', 'pairgate', summary);
  res.json({ summary });
});
router.post('/provider/check-pending', async (req, res) => {
  const r = await checkPendingOrders({ minAgeMs: 0 });
  audit(req, 'provider.check_pending', provider.name, r);
  res.json(r);
});

/* ---------------- Data plans ---------------- */
const publicPlan = p => ({ id: p.id, network: p.network, type: p.type, size: p.size, price: toNaira(p.price_kobo), validity: p.validity, active: !!p.active,
  cost: p.cost_kobo == null ? null : toNaira(p.cost_kobo), code: p.provider_code || null, providerName: p.provider_name || p.pg_name || null });
const planLabel = p => `${p.network} ${p.size} ${p.type}`;
const cleanSize = v => String(v || '').trim().toUpperCase().replace(/\s/g, '');
router.get('/plans', (_req, res) => res.json({ plans: all('SELECT * FROM plans').map(publicPlan) }));

router.post('/plans', (req, res) => {
  const { network, type } = req.body || {};
  const size = cleanSize(req.body?.size);
  const validity = String(req.body?.validity || '').trim();
  const price = parseAmount(req.body?.price);
  if (!NETWORKS[network]) throw bad('Choose a network.', 'network');
  if (!PLAN_TYPES.includes(type)) throw bad('Choose a plan type.', 'type');
  if (!/^\d+(\.\d+)?(MB|GB|TB)$/.test(size)) throw bad('Use a format like 500MB or 2.5GB.', 'size');
  if (!validity || validity.length > 30) throw bad('Enter validity, e.g. 30 days.', 'validity');
  if (!(price > 0 && price <= 1_000_000)) throw bad('Enter a valid price.', 'price');
  const id = newId('p');
  run('INSERT INTO plans (id, network, type, size, price_kobo, validity, active) VALUES (?,?,?,?,?,?,1)', id, network, type, size, toKobo(price), validity);
  const plan = publicPlan(get('SELECT * FROM plans WHERE id = ?', id));
  audit(req, 'plan.create', planLabel(plan), { price });
  res.status(201).json({ plan });
});

router.patch('/plans/:id', (req, res) => {
  const p = get('SELECT * FROM plans WHERE id = ?', req.params.id);
  if (!p) throw new HttpError(404, 'Plan not found.');
  const b = req.body || {}, changes = {};
  if (b.price !== undefined) {
    const price = parseAmount(b.price);
    if (!(price > 0 && price <= 1_000_000)) throw bad('Enter a valid price.', 'price');
    if (p.cost_kobo != null && toKobo(price) <= p.cost_kobo) throw bad('That is at or below what this plan costs you (₦' + toNaira(p.cost_kobo).toLocaleString() + '). Set a higher price.', 'price');
    run('UPDATE plans SET price_kobo = ?, price_manual = 1 WHERE id = ?', toKobo(price), p.id); changes.price = [toNaira(p.price_kobo), price];
  }
  if (b.active !== undefined) {
    if (b.active && p.cost_kobo != null && p.price_kobo <= p.cost_kobo) throw bad('Set a selling price above the provider cost before enabling this plan.', 'active');
    run('UPDATE plans SET active = ? WHERE id = ?', b.active ? 1 : 0, p.id); changes.active = [!!p.active, !!b.active];
  }
  if (b.size !== undefined) {
    const size = cleanSize(b.size);
    if (!/^\d+(\.\d+)?(MB|GB|TB)$/.test(size)) throw bad('Use a format like 500MB or 2.5GB.', 'size');
    run('UPDATE plans SET size = ? WHERE id = ?', size, p.id); changes.size = [p.size, size];
  }
  if (b.validity !== undefined) {
    const v = String(b.validity).trim();
    if (!v || v.length > 30) throw bad('Enter validity, e.g. 30 days.', 'validity');
    run('UPDATE plans SET validity = ? WHERE id = ?', v, p.id); changes.validity = [p.validity, v];
  }
  if (b.type !== undefined) {
    if (!PLAN_TYPES.includes(b.type)) throw bad('Choose a plan type.', 'type');
    run('UPDATE plans SET type = ? WHERE id = ?', b.type, p.id); changes.type = [p.type, b.type];
  }
  audit(req, 'plan.update', planLabel(p), changes);
  res.json({ plan: publicPlan(get('SELECT * FROM plans WHERE id = ?', p.id)) });
});

router.delete('/plans/:id', (req, res) => {
  const p = get('SELECT * FROM plans WHERE id = ?', req.params.id);
  if (!p) throw new HttpError(404, 'Plan not found.');
  run('DELETE FROM plans WHERE id = ?', p.id);
  audit(req, 'plan.delete', planLabel(p), { price: toNaira(p.price_kobo) });
  res.json({ ok: true });
});

/** Change many prices at once: by percent (e.g. +5) or fixed naira amount (e.g. -20), optionally filtered. */
router.post('/plans/bulk', (req, res) => {
  const b = req.body || {};
  const percent = b.percent !== undefined && b.percent !== '' ? Number(b.percent) : null;
  const amount = b.amount !== undefined && b.amount !== '' ? Number(b.amount) : null;
  if ((percent === null) === (amount === null)) throw bad('Enter either a percentage or a naira amount.', 'percent');
  if (percent !== null && !(Number.isFinite(percent) && percent >= -90 && percent <= 500)) throw bad('Percentage must be between -90 and 500.', 'percent');
  if (amount !== null && !(Number.isFinite(amount) && Math.abs(amount) <= 100_000)) throw bad('Amount is out of range.', 'amount');
  const where = [], params = [];
  if (b.network && b.network !== 'all') { if (!NETWORKS[b.network]) throw bad('Unknown network.', 'network'); where.push('network = ?'); params.push(b.network); }
  if (b.type && b.type !== 'all') { if (!PLAN_TYPES.includes(b.type)) throw bad('Unknown plan type.', 'type'); where.push('type = ?'); params.push(b.type); }
  const rows = all(`SELECT * FROM plans ${where.length ? 'WHERE ' + where.join(' AND ') : ''}`, ...params);
  if (!rows.length) throw bad('No plans match those filters.', 'network');
  tx(() => {
    for (const p of rows) {
      let k = percent !== null ? Math.round(p.price_kobo * (1 + percent / 100)) : p.price_kobo + Math.round(amount * 100);
      k = Math.max(100, Math.round(k / 100) * 100); // whole naira, at least ₦1
      if (p.cost_kobo != null) k = Math.max(k, p.cost_kobo + 100); // never below what the plan costs you
      run('UPDATE plans SET price_kobo = ?, price_manual = 1 WHERE id = ?', k, p.id);
    }
  });
  audit(req, 'plan.bulk_price', `${b.network || 'all'} / ${b.type || 'all'}`, { percent, amount, plans: rows.length });
  res.json({ plans: all('SELECT * FROM plans').map(publicPlan), changed: rows.length });
});

router.post('/plans/reset', (req, res) => {
  if (provider.name !== 'mock') throw new HttpError(400, 'Your plans come from ClubKonnect. Use “Sync from ClubKonnect” instead of resetting.');
  seedPlans({ replace: true });
  audit(req, 'plan.reset_all');
  res.json({ plans: all('SELECT * FROM plans').map(publicPlan) });
});

/* ---------------- Customers ---------------- */
function userRows(q, filter) {
  const like = '%' + likeEscape(String(q || '').slice(0, 80)) + '%';
  const extra = { agents: `AND u.tier = 'agent'`, admins: `AND u.role = 'admin'`, suspended: `AND u.status = 'suspended'`, unverified: 'AND u.email_verified_at IS NULL AND u.phone_verified_at IS NULL', deleted: `AND u.status = 'deleted'` }[filter] || '';
  const hideDeleted = filter === 'deleted' ? '' : `AND u.status <> 'deleted'`;
  return all(`SELECT u.*, (SELECT COUNT(*) FROM transactions t WHERE t.user_id = u.id AND t.direction = 'debit' AND t.service IN (${SVC_SQL})) AS orders
              FROM users u WHERE (u.name LIKE ? ESCAPE '\\' OR u.email LIKE ? ESCAPE '\\' OR u.phone LIKE ? ESCAPE '\\' OR u.account_number LIKE ? ESCAPE '\\') ${extra} ${hideDeleted}
              ORDER BY u.created_at DESC LIMIT 500`, like, like, like, like);
}
const adminUser = u => ({
  id: u.id, name: u.name, email: u.email, phone: u.phone, wallet: toNaira(u.wallet_kobo), role: u.role, status: u.status,
  orders: u.orders ?? 0, createdAt: u.created_at, lastLogin: u.last_login, emailVerified: !!(u.email_verified_at || u.phone_verified_at), phoneVerified: !!u.phone_verified_at,
  accountNumber: u.account_number, referralCode: u.referral_code, hasPin: !!u.pin_hash, idCheckedAt: u.id_checked_at || null,
  dva: u.dva_number ? { bank: u.dva_bank, number: u.dva_number } : u.dva_status ? { status: u.dva_status, error: u.dva_error } : null,
  pinLocked: !!(u.pin_locked_until && Date.parse(u.pin_locked_until) > Date.now()),
  isOwner: isOwner(u), tier: u.tier || 'customer', rewards: toNaira(u.rewards_kobo || 0),
  avatar: u.avatar_at ? `/api/avatar/${u.id}?v=${encodeURIComponent(u.avatar_at)}` : null,
});
const withOrders = u => ({ ...u, orders: get(`SELECT COUNT(*) AS n FROM transactions WHERE user_id = ? AND direction = 'debit' AND service IN (${SVC_SQL})`, u.id).n });
function targetUser(req) {
  const u = getUser(req.params.id);
  if (!u) throw new HttpError(404, 'User not found.');
  return u;
}
function notSelf(req, u, what) { if (u.id === req.user.id) throw new HttpError(400, `You can’t ${what} your own account.`); }
/** Other admins can't change the store owner's account in any way. */
function protectOwner(req, u) {
  if (isOwner(u) && !isOwner(req.user)) throw new HttpError(403, 'The store owner’s account can only be changed by the owner.', { code: 'OWNER_PROTECTED' });
}
const adminCount = () => get(`SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND status = 'active'`).n;

router.get('/users', (req, res) => res.json({ users: userRows(req.query.q, req.query.filter).map(adminUser) }));
router.get('/users.csv', (req, res) => {
  audit(req, 'users.export', null, { q: req.query.q || '', filter: req.query.filter || '' });
  res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="master-tech-customers-${new Date().toISOString().slice(0, 10)}.csv"` });
  res.send(toCSV([['Name', 'Email', 'Phone', 'Account no.', 'Wallet', 'Role', 'Status', 'Verified', 'Orders', 'Joined', 'Last login'],
    ...userRows(req.query.q, req.query.filter).map(u => [u.name, u.email, u.phone, u.account_number, toNaira(u.wallet_kobo), u.role, u.status, u.email_verified_at ? 'yes' : u.phone_verified_at ? 'yes (phone)' : 'no', u.orders, u.created_at, u.last_login || ''])]));
});

router.get('/users/:id', (req, res) => {
  const u = targetUser(req);
  const spent = get(`SELECT COALESCE(SUM(total_kobo),0) AS s FROM transactions WHERE user_id = ? AND direction='debit' AND status='success' AND service IN (${SVC_SQL})`, u.id).s;
  const funded = get(`SELECT COALESCE(SUM(total_kobo),0) AS s FROM transactions WHERE user_id = ? AND service='funding'`, u.id).s;
  res.json({
    user: adminUser(withOrders(u)),
    stats: { spent: toNaira(spent), funded: toNaira(funded), referrals: get('SELECT COUNT(*) AS n FROM users WHERE referred_by = ?', u.id).n, sessions: get('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ? AND expires_at > ?', u.id, now()).n },
    referredBy: u.referred_by ? get('SELECT name, email FROM users WHERE id = ?', u.referred_by) : null,
    loan: loanStatus(u.id), // private rules: only admins see the months, spend and limit
    savings: savingsSummary(u.id),
    rewards: rewardsSummary(u.id),
    transactions: queryTxns({}, u.id, 30).map(t => publicTxn(t)),
    sessions: all('SELECT created_at AS createdAt, expires_at AS expiresAt, ip, user_agent AS userAgent FROM sessions WHERE user_id = ? AND expires_at > ? ORDER BY created_at DESC LIMIT 10', u.id, now()),
  });
});

router.patch('/users/:id', (req, res) => {
  const u = targetUser(req);
  protectOwner(req, u);
  const b = req.body || {}, changes = {};
  if (b.status !== undefined) {
    notSelf(req, u, 'suspend');
    if (!['active', 'suspended'].includes(b.status)) throw bad('Invalid status.', 'status');
    if (b.status === 'suspended' && u.role === 'admin' && adminCount() <= 1) throw new HttpError(400, 'You can’t suspend the last admin.');
    run('UPDATE users SET status = ? WHERE id = ?', b.status, u.id);
    if (b.status === 'suspended') destroyAllSessions(u.id);
    changes.status = [u.status, b.status];
    if (b.status !== u.status) notify(u.id, 'accountStatus', { suspended: b.status === 'suspended' });
  }
  if (b.role !== undefined) {
    if (!isOwner(req.user)) throw new HttpError(403, 'Only the store owner can make or remove admins.', { code: 'OWNER_ONLY' });
    notSelf(req, u, 'change the role of');
    if (!['admin', 'user'].includes(b.role)) throw bad('Invalid role.', 'role');
    if (b.role === 'user' && u.role === 'admin' && adminCount() <= 1) throw new HttpError(400, 'You can’t remove the last admin.');
    run('UPDATE users SET role = ? WHERE id = ?', b.role, u.id);
    if (b.role !== u.role) run('UPDATE sessions SET admin_until = NULL WHERE user_id = ?', u.id);
    changes.role = [u.role, b.role];
  }
  if (b.tier !== undefined) {
    if (!['customer', 'agent'].includes(b.tier)) throw bad('Invalid account type.', 'tier');
    run('UPDATE users SET tier = ? WHERE id = ?', b.tier, u.id); changes.tier = [u.tier, b.tier];
  }
  if (b.name !== undefined) {
    const name = cleanName(b.name);
    if (name.length < 2 || name.length > 80 || !/\p{L}/u.test(name)) throw bad('Enter a name or username (at least 2 letters).', 'name');
    run('UPDATE users SET name = ? WHERE id = ?', name, u.id); changes.name = [u.name, name];
  }
  if (b.phone !== undefined) {
    const phone = normalizePhone(b.phone);
    if (!isPhone(phone)) throw bad('Enter a valid 11-digit number.', 'phone');
    if (get('SELECT 1 FROM users WHERE phone = ? AND id <> ?', phone, u.id)) throw new HttpError(409, 'This number belongs to another account.', { field: 'phone' });
    run('UPDATE users SET phone = ? WHERE id = ?', phone, u.id); changes.phone = [u.phone, phone];
  }
  if (b.emailVerified !== undefined) {
    if (!b.emailVerified) notSelf(req, u, 'unverify');
    run('UPDATE users SET email_verified_at = ?, phone_verified_at = ? WHERE id = ?', b.emailVerified ? (u.email_verified_at || (u.phone_verified_at ? null : now())) : null, b.emailVerified ? u.phone_verified_at : null, u.id);
    changes.emailVerified = [!!(u.email_verified_at || u.phone_verified_at), !!b.emailVerified];
  }
  audit(req, 'user.update', `${u.name} <${u.email}>`, changes);
  res.json({ user: adminUser(withOrders(getUser(u.id))) });
});

router.post('/users/:id/logout', (req, res) => {
  const u = targetUser(req);
  protectOwner(req, u);
  notSelf(req, u, 'force sign-out');
  destroyAllSessions(u.id);
  audit(req, 'user.force_logout', `${u.name} <${u.email}>`);
  res.json({ ok: true });
});

// The owner saw this customer's ID (e.g. on WhatsApp): normal withdrawal and Send money limits. Or undo it.
router.post('/users/:id/id-check', (req, res) => {
  const u = targetUser(req);
  const on = req.body?.checked !== false;
  run('UPDATE users SET id_checked_at = ? WHERE id = ?', on ? now() : null, u.id);
  audit(req, on ? 'user.id_checked' : 'user.id_unchecked', `${u.name} <${u.email}>`);
  res.json({ user: adminUser(withOrders(getUser(u.id))) });
});

router.post('/users/:id/reset-pin', (req, res) => {
  const u = targetUser(req);
  protectOwner(req, u);
  run('UPDATE users SET pin_hash = NULL, pin_attempts = 0, pin_locked_until = NULL WHERE id = ?', u.id);
  audit(req, 'user.reset_pin', `${u.name} <${u.email}>`);
  res.json({ user: adminUser(withOrders(getUser(u.id))) });
});

router.post('/users/:id/wallet', (req, res) => {
  const u = targetUser(req);
  protectOwner(req, u);
  const direction = req.body?.direction === 'debit' ? 'debit' : 'credit';
  const amount = parseAmount(req.body?.amount);
  const note = String(req.body?.note || '').trim().slice(0, 140);
  if (!(amount > 0 && amount <= 10_000_000)) throw bad('Enter an amount.', 'amount');
  if (!note) throw bad('Add a reason for the audit trail.', 'note');
  const fields = [['Reason', note], ['By', req.user.name]];
  const id = tx(() => direction === 'credit'
    ? creditWallet(u.id, toKobo(amount), { service: 'admin', title: 'Wallet credit', fields })
    : debitWallet(u.id, { amountKobo: toKobo(amount), service: 'admin', title: 'Wallet debit', fields }));
  if (!id) throw bad('Amount is more than the wallet balance.', 'amount');
  audit(req, `wallet.${direction}`, `${u.name} <${u.email}>`, { amount, note, ref: getTxn(id).ref });
  notify(u.id, 'walletAdjusted', { credit: direction === 'credit', amount, note, ref: getTxn(id).ref, balance: toNaira(getUser(u.id).wallet_kobo) });
  res.json({ transaction: publicTxn(getTxn(id), { withUser: true }), wallet: toNaira(getUser(u.id).wallet_kobo) });
});

/**
 * Delete (close) a customer account: { confirm: true, removeBalance?: true, note? }.
 * Orders and payments are financial records, so they stay; everything that identifies the person is wiped and the
 * account can never be used again. Money left in the wallet/rewards must be removed explicitly (it is recorded).
 */
router.post('/users/:id/delete', async (req, res) => {
  let u = targetUser(req);
  protectOwner(req, u);
  notSelf(req, u, 'delete');
  if (isOwner(u)) throw new HttpError(400, 'The store owner’s account can’t be deleted.');
  if (u.role === 'admin') throw new HttpError(400, 'Remove admin access first, then delete the account.');
  if (u.status === 'deleted') throw new HttpError(400, 'This account is already deleted.');
  if (req.body?.confirm !== true) throw bad('Confirm the deletion.', 'confirm');
  const busy = get(`SELECT COUNT(*) AS n FROM transactions WHERE user_id = ? AND status = 'pending'`, u.id).n
    + get(`SELECT COUNT(*) AS n FROM airtime_sales WHERE user_id = ? AND status IN ('pending','approved')`, u.id).n
    + get(`SELECT COUNT(*) AS n FROM savings WHERE user_id = ? AND status = 'active'`, u.id).n;
  if (busy) throw new HttpError(409, 'This customer has orders, airtime sales or investments still in progress. Finish or refund them first.', { code: 'BUSY' });
  // Money links nobody has claimed yet go back to the wallet first, so they are part of the balance below.
  const { closeCashLinksFor } = await import('./transfer.js');
  if (closeCashLinksFor(u.id)) u = getUser(u.id);
  const money = u.wallet_kobo + (u.rewards_kobo || 0);
  if (money > 0 && req.body?.removeBalance !== true) {
    throw new HttpError(409, `This account still holds ₦${toNaira(money).toLocaleString()}. Refund it to the customer first, or confirm removing the balance.`, { code: 'HAS_BALANCE', extra: { balance: toNaira(money) } });
  }
  const before = { name: u.name, email: u.email, phone: u.phone, wallet: toNaira(u.wallet_kobo), rewards: toNaira(u.rewards_kobo || 0) };
  const note = String(req.body?.note || '').trim().slice(0, 140);
  closeAccount(u, { by: req.user.name, note });
  audit(req, 'user.delete', `${before.name} <${before.email}>`, { ...before, note });
  res.json({ ok: true });
});

/* ---------------- Admins (owner approves who is an admin) ---------------- */
router.get('/admins', (req, res) => {
  res.json({
    ownerEmail: config.adminEmail || null,
    youAreOwner: isOwner(req.user),
    admins: all(`SELECT * FROM users WHERE role = 'admin' ORDER BY created_at`).map(u => adminUser(withOrders(u))),
    invites: all('SELECT email, created_at AS createdAt FROM admin_invites ORDER BY created_at DESC'),
  });
});

/** Approve an email as admin. Existing accounts are promoted now; new emails become admin when they sign up. */
router.post('/admins', requireOwner, (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  if (!isEmail(email)) throw bad('Enter a valid email address.', 'email');
  const u = get('SELECT * FROM users WHERE email = ?', email);
  if (u) {
    if (u.role === 'admin') throw new HttpError(409, 'This account is already an admin.', { field: 'email' });
    run(`UPDATE users SET role = 'admin' WHERE id = ?`, u.id);
    audit(req, 'admin.grant', `${u.name} <${u.email}>`);
    return res.status(201).json({ promoted: true, name: u.name });
  }
  if (get('SELECT 1 FROM admin_invites WHERE email = ?', email)) throw new HttpError(409, 'This email is already approved.', { field: 'email' });
  run('INSERT INTO admin_invites (email, invited_by, created_at) VALUES (?,?,?)', email, req.user.id, now());
  audit(req, 'admin.invite', email);
  res.status(201).json({ invited: true });
});

/** Remove admin access (or cancel an approval that hasn't been used yet). The owner can't be removed. */
router.delete('/admins/:email', requireOwner, (req, res) => {
  const email = String(req.params.email || '').trim().toLowerCase();
  if (config.adminEmail && email === config.adminEmail) throw new HttpError(400, 'The store owner is always an admin.');
  const invite = get('SELECT 1 FROM admin_invites WHERE email = ?', email);
  if (invite) {
    run('DELETE FROM admin_invites WHERE email = ?', email);
    audit(req, 'admin.invite_cancel', email);
    return res.json({ ok: true });
  }
  const u = get(`SELECT * FROM users WHERE email = ? AND role = 'admin'`, email);
  if (!u) throw new HttpError(404, 'No admin or approval found for that email.');
  run(`UPDATE users SET role = 'user' WHERE id = ?`, u.id);
  run('UPDATE sessions SET admin_until = NULL WHERE user_id = ?', u.id);
  audit(req, 'admin.revoke', `${u.name} <${u.email}>`);
  res.json({ ok: true });
});

/* ---------------- Transactions ---------------- */
const adminTxns = (q, limit) => queryTxns(q, null, limit);
/* ---------------- Paystack payments started but not confirmed yet (card/transfer still processing, page closed…) ----------------
 * The 5-minute checker confirms them by itself (src/paystack.js reconcilePayments); this list lets the owner see them and
 * check one at once, e.g. when a customer says "I paid but my wallet wasn't credited". */
const pendingPayments = () => all(`SELECT p.reference, p.amount_kobo, p.fee_kobo, p.total_kobo, p.created_at, u.id AS user_id, u.name, u.phone, u.email
  FROM payments p JOIN users u ON u.id = p.user_id WHERE p.status = 'initialized' AND p.created_at >= ? ORDER BY p.created_at DESC LIMIT 100`,
  new Date(Date.now() - 3 * 86_400_000).toISOString()).map(p => ({
  reference: p.reference, amount: p.amount_kobo / 100, fee: p.fee_kobo / 100, total: p.total_kobo / 100, createdAt: p.created_at,
  kind: p.reference.startsWith('MTP') ? 'Payment link' : 'Wallet top-up', user: { id: p.user_id, name: p.name, phone: p.phone, email: p.email },
}));
/* ---------------- Paystack settlements: the money Paystack holds for the owner and pays into their bank ----------------
 * Read-only questions to Paystack (balance + recent settlements), next to what customers paid in through Paystack. */
router.get('/paystack/settlements', async (_req, res) => res.json(await paystackPayouts()));
router.get('/payments/pending', (_req, res) => res.json({ payments: pendingPayments(), enabled: paystackEnabled() }));
router.post('/payments/:ref/check', async (req, res) => {
  const ref = String(req.params.ref || '');
  if (!/^[A-Za-z0-9_-]{6,64}$/.test(ref)) throw new HttpError(400, 'Invalid reference.');
  let r;
  try { r = await confirmPayment(ref); } catch (err) { throw new HttpError(502, `Couldn’t reach Paystack: ${err.message}`); }
  audit(req, 'payment.check', `${ref} → ${r.status}${r.credited ? ' (credited)' : ''}`);
  res.json({ status: r.status, credited: !!r.credited, payments: pendingPayments() });
});

router.get('/transactions', (req, res) => {
  const rows = adminTxns(req.query, 300);
  const told = toldTxnIds(rows.filter(t => t.status === 'failed').map(t => t.id));
  res.json({ transactions: rows.map(t => ({ ...publicTxn(t, { withUser: true }), ...(told.has(t.id) ? { toldAvailable: true } : {}) })) });
});
// A failed order: tell the customer it's available now (after a top-up or a fix).
router.post('/transactions/:id/tell-available', (req, res) => {
  const t = get('SELECT * FROM transactions WHERE id = ?', String(req.params.id));
  if (!t) throw new HttpError(404, 'Order not found.');
  const u = get('SELECT status FROM users WHERE id = ?', t.user_id);
  if (!u || u.status !== 'active') throw new HttpError(409, 'This customer’s account isn’t active.');
  const m = retryMessageFrom(req.body);
  if (m.error) throw new HttpError(400, m.error);
  const r = tellForTxn(t, m.msg);
  if (!r.ok) throw new HttpError(409, r.error);
  audit(req, 'retry.tellTxn', t.ref);
  res.json({ ok: true });
});
router.get('/transactions.csv', (req, res) => {
  audit(req, 'transactions.export', null, { q: req.query.q || '', service: req.query.service || '' });
  sendTxnCSV(res, adminTxns(req.query, 50_000), `master-tech-all-transactions-${new Date().toISOString().slice(0, 10)}.csv`, true);
});

router.post('/transactions/:id/refund', (req, res) => {
  const result = tx(() => {
    const t = getTxn(req.params.id);
    if (!t) throw new HttpError(404, 'Transaction not found.');
    if (t.direction !== 'debit' || !['success', 'pending'].includes(t.status) || !SERVICES.includes(t.service)) throw new HttpError(400, 'Only successful or pending purchases can be refunded.');
    // Social Boost / virtual numbers may already have had part (or all) refunded automatically: only the rest goes back,
    // and the order is marked fully refunded so the automatic checker never refunds it again.
    const partTable = { boost: 'boost_orders', otp: 'otp_orders', accounts: 'account_orders' }[t.service];
    const already = partTable ? (get(`SELECT refunded_kobo FROM ${partTable} WHERE ref = ?`, t.ref)?.refunded_kobo || 0) : 0;
    const amount = t.total_kobo - already;
    if (amount <= 0) throw new HttpError(409, 'This order was already refunded in full automatically.');
    if (partTable) run(`UPDATE ${partTable} SET refunded_kobo = ? WHERE ref = ?`, t.total_kobo, t.ref);
    run(`UPDATE transactions SET status = ? WHERE id = ?`, t.status === 'pending' ? 'failed' : 'refunded', t.id);
    reverseForTxn(t.id); // take back cashback / referral commission earned on this order
    returnPointsForTxn(t.id); // give back check-in points used on it
    const id = creditWallet(t.user_id, amount, { service: 'refund', title: `Refund · ${t.title}`, fields: [['Original ref', t.ref], ['By', req.user.name], ...(already ? [['Already refunded', `₦${toNaira(already).toLocaleString()}`]] : [])] });
    return { id, t, amount };
  });
  audit(req, 'transaction.refund', result.t.ref, { amount: toNaira(result.amount), title: result.t.title, wasStatus: result.t.status });
  notify(result.t.user_id, 'orderRefunded', { title: result.t.title, amount: toNaira(result.amount), ref: result.t.ref, balance: toNaira(getUser(result.t.user_id).wallet_kobo) });
  res.json({ transaction: publicTxn(getTxn(result.id), { withUser: true }) });
});

/** A pending order the provider has confirmed as delivered: mark it successful (no money moves). */
router.post('/transactions/:id/complete', (req, res) => {
  const note = String(req.body?.note || '').trim().slice(0, 200);
  const t = tx(() => {
    const t = getTxn(req.params.id);
    if (!t) throw new HttpError(404, 'Transaction not found.');
    if (t.status !== 'pending' || t.direction !== 'debit' || !SERVICES.includes(t.service)) throw new HttpError(400, t.service === 'withdrawal' ? 'Handle withdrawals in Admin › Withdrawals.' : 'Only pending orders can be marked as delivered.');
    const fields = JSON.parse(t.fields).filter(([k]) => k !== 'Note');
    fields.push(['Note', note ? `Confirmed delivered: ${note}` : 'Confirmed delivered']);
    run(`UPDATE transactions SET status = 'success', fields = ? WHERE id = ?`, JSON.stringify(fields), t.id);
    awardForPurchase(t.id);
    return t;
  });
  audit(req, 'transaction.complete', t.ref, { title: t.title, amount: toNaira(t.total_kobo), note });
  res.json({ transaction: publicTxn(getTxn(t.id), { withUser: true }) });
});

/* ---------------- Airtime to cash ----------------
   pending  → approve → wallet: credited at once, status 'paid'
                        bank:   status 'approved' (you send the transfer) → mark paid → 'paid'
   pending / approved → reject → 'rejected' (nothing paid)
   Every step checks the current status inside a transaction, so nothing can be paid twice. */
const SALE_SELECT = `SELECT s.*, u.name AS user_name, u.email AS user_email, u.phone AS user_phone, r.name AS reviewer_name, c.name AS sim_checker_name,
    (SELECT COUNT(*) FROM airtime_sales p WHERE p.user_id = s.user_id AND p.status = 'paid' AND p.id <> s.id) AS prior_paid
  FROM airtime_sales s JOIN users u ON u.id = s.user_id LEFT JOIN users r ON r.id = s.reviewed_by LEFT JOIN users c ON c.id = s.sim_checked_by`;
const getSale = id => get(`${SALE_SELECT} WHERE s.id = ?`, id);
const saleLabel = s => `${s.network} ₦${toNaira(s.amount_kobo).toLocaleString()} · ${s.user_name || s.user_id}`;
function notifySale(s) {
  mailSaleUpdate(s.user_email, s.user_name, s).catch(() => {});
  const amt = '₦' + toNaira(s.payout_kobo).toLocaleString();
  const t = { paid: `Airtime sale paid: ${amt}`, approved: `Airtime received: ${amt} on its way`, rejected: 'Airtime sale declined' }[s.status];
  if (t) inbox(s.user_id, { title: t, body: `${s.network} ₦${toNaira(s.amount_kobo).toLocaleString()} · Ref ${s.ref}${s.status === 'rejected' && s.note ? ' · ' + s.note : ''}`, link: 'app/sell', kind: 'sale' });
}

router.get('/airtime-sales', (req, res) => {
  const where = [], params = [];
  const status = String(req.query.status || '');
  if (status === 'open') where.push(`s.status IN ('pending','approved')`);
  else if (['pending', 'approved', 'paid', 'rejected', 'cancelled'].includes(status)) { where.push('s.status = ?'); params.push(status); }
  if (req.query.q) {
    const like = '%' + likeEscape(String(req.query.q).slice(0, 80)) + '%';
    where.push(`(s.ref LIKE ? ESCAPE '\\' OR s.sender_phone LIKE ? ESCAPE '\\' OR u.name LIKE ? ESCAPE '\\' OR u.email LIKE ? ESCAPE '\\')`);
    params.push(like, like, like, like);
  }
  const rows = all(`${SALE_SELECT} ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY s.created_at DESC LIMIT 300`, ...params);
  const sum = st => get(`SELECT COUNT(*) AS n, COALESCE(SUM(payout_kobo),0) AS p FROM airtime_sales WHERE status = ?`, st);
  const paid = get(`SELECT COALESCE(SUM(COALESCE(received_kobo, amount_kobo)),0) AS a, COALESCE(SUM(payout_kobo),0) AS p FROM airtime_sales WHERE status = 'paid'`);
  res.json({
    sales: rows.map(s => publicSale(s, { admin: true })),
    totals: {
      pending: sum('pending').n, toTransfer: sum('approved').n, toTransferAmount: toNaira(sum('approved').p),
      airtimeReceived: toNaira(paid.a), paidOut: toNaira(paid.p), margin: toNaira(paid.a - paid.p),
    },
  });
});

/**
 * Record the result of checking who the sending SIM is registered to (by a KYC/NIN phone lookup, a name enquiry
 * on the number in a bank app, or a call). A sale can only be approved after the name is confirmed to match.
 */
router.post('/airtime-sales/:id/sim-check', (req, res) => {
  const result = req.body?.result;
  const note = String(req.body?.note || '').trim().slice(0, 200);
  if (!['matched', 'mismatch'].includes(result)) throw bad('Choose whether the SIM name matches.', 'result');
  if (result === 'mismatch' && !note) throw bad('Write the name you found (or why it doesn’t match).', 'note');
  tx(() => {
    const s = getSale(req.params.id);
    if (!s) throw new HttpError(404, 'Request not found.');
    if (s.status !== 'pending') throw new HttpError(400, `This request is already ${s.status}.`);
    run('UPDATE airtime_sales SET sim_check = ?, sim_check_note = ?, sim_checked_by = ?, sim_checked_at = ? WHERE id = ?', result, note || null, req.user.id, now(), s.id);
  });
  const s = getSale(req.params.id);
  audit(req, 'sale.sim_check', saleLabel(s), { ref: s.ref, result, simName: s.sim_name, sender: s.sender_phone, note });
  res.json({ sale: publicSale(s, { admin: true }) });
});

/** The airtime arrived. `received` (₦) can be lower than claimed if the customer sent less; the payout follows it. */
router.post('/airtime-sales/:id/approve', (req, res) => {
  const note = String(req.body?.note || '').trim().slice(0, 200);
  const result = tx(() => {
    const s = getSale(req.params.id);
    if (!s) throw new HttpError(404, 'Request not found.');
    if (s.status !== 'pending') throw new HttpError(400, `This request is already ${s.status}.`, { code: 'ALREADY_REVIEWED' });
    if (s.sim_name && s.sim_check !== 'matched') {
      throw new HttpError(400, s.sim_check === 'mismatch' ? 'The SIM name didn’t match. Decline this sale, or re-check the SIM.' : 'Verify the name registered on the SIM before approving.', { code: 'SIM_NOT_VERIFIED' });
    }
    const claimed = toNaira(s.amount_kobo);
    const received = req.body?.received === undefined || req.body?.received === '' ? claimed : parseAmount(req.body.received);
    if (!(received > 0 && received <= claimed)) throw bad(`Enter the amount that arrived (₦1 to ₦${claimed.toLocaleString()}).`, 'received');
    const receivedKobo = toKobo(received);
    const payoutKobo = Math.floor(receivedKobo * s.rate);
    let txnId = null, status = 'approved', paidAt = null;
    if (s.method === 'wallet') {
      txnId = creditWallet(s.user_id, payoutKobo, {
        service: 'sellairtime', title: `${s.network} airtime sold ₦${received.toLocaleString()}`,
        fields: [['Network', s.network], ['Sent from', s.sender_phone], ['Airtime received', `₦${received.toLocaleString()}`], ['Rate', `${Math.round(s.rate * 1000) / 10}%`], ['Sale ref', s.ref]],
      });
      status = 'paid'; paidAt = now();
    }
    run(`UPDATE airtime_sales SET status = ?, received_kobo = ?, payout_kobo = ?, txn_id = ?, note = ?, reviewed_by = ?, reviewed_at = ?, paid_at = ? WHERE id = ?`,
      status, receivedKobo, payoutKobo, txnId, note || null, req.user.id, now(), paidAt, s.id);
    return { s, received };
  });
  const s = getSale(req.params.id);
  audit(req, 'sale.approve', saleLabel(s), { ref: s.ref, received: result.received, payout: toNaira(s.payout_kobo), method: s.method, note });
  notifySale(s);
  res.json({ sale: publicSale(s, { admin: true }) });
});

/** Bank payouts: record that you've sent the transfer. */
router.post('/airtime-sales/:id/paid', (req, res) => {
  const payoutRef = String(req.body?.payoutRef || '').trim().slice(0, 80);
  tx(() => {
    const s = getSale(req.params.id);
    if (!s) throw new HttpError(404, 'Request not found.');
    if (s.method !== 'bank' || s.status !== 'approved') throw new HttpError(400, 'Only approved bank payouts can be marked as paid.');
    run(`UPDATE airtime_sales SET status = 'paid', payout_ref = ?, paid_at = ? WHERE id = ?`, payoutRef || null, now(), s.id);
  });
  const s = getSale(req.params.id);
  audit(req, 'sale.paid', saleLabel(s), { ref: s.ref, payout: toNaira(s.payout_kobo), bank: s.bank_name, account: s.account_number, payoutRef });
  notifySale(s);
  res.json({ sale: publicSale(s, { admin: true }) });
});

router.post('/airtime-sales/:id/reject', (req, res) => {
  const reason = String(req.body?.reason || '').trim().slice(0, 200);
  if (!reason) throw bad('Tell the customer why (they’ll see it).', 'reason');
  tx(() => {
    const s = getSale(req.params.id);
    if (!s) throw new HttpError(404, 'Request not found.');
    if (!['pending', 'approved'].includes(s.status)) throw new HttpError(400, `This request is already ${s.status}.`);
    run(`UPDATE airtime_sales SET status = 'rejected', note = ?, reviewed_by = ?, reviewed_at = ? WHERE id = ?`, reason, req.user.id, now(), s.id);
  });
  const s = getSale(req.params.id);
  audit(req, 'sale.reject', saleLabel(s), { ref: s.ref, reason });
  notifySale(s);
  res.json({ sale: publicSale(s, { admin: true }) });
});

/* ---------------- Audit log ---------------- */
router.get('/audit', (req, res) => {
  const like = '%' + likeEscape(String(req.query.q || '').slice(0, 80)) + '%';
  const rows = all(`SELECT * FROM audit_log WHERE action LIKE ? ESCAPE '\\' OR COALESCE(target,'') LIKE ? ESCAPE '\\' OR COALESCE(admin_name,'') LIKE ? ESCAPE '\\'
                    ORDER BY created_at DESC LIMIT 300`, like, like, like);
  res.json({ entries: rows.map(r => ({ id: r.id, adminName: r.admin_name, action: r.action, target: r.target, details: JSON.parse(r.details || '{}'), ip: r.ip, createdAt: r.created_at })) });
});

export default router;
