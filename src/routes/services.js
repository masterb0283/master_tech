import { failReason } from '../failReason.js';
import { Router } from 'express';
import config from '../config.js';
import { all, get, run, tx } from '../db.js';
import provider from '../providers/index.js';
import { requireAuth, requireVerified, verifySecret, rateLimit } from '../security.js';
import { debitWallet, getTxn, getUser, publicTxn, publicUser } from '../ledger.js';
import { sendReceipt } from '../alerts.js';
import { agentPrice, airtimePayKobo, electricityFeeKobo, awardForPurchase, cableCostKobo } from '../rewards.js';
import { NETWORKS, DISCOS, CABLE, EXAMS } from '../catalog.js';
import { bettingCompany } from '../betting.js';
import { internetReady, smileCatalog, smilePlan } from '../internet.js';
import { RECHARGE_VALUES, RECHARGE_MAX_QTY, rechargeCostKobo, rechargePriceKobo, rechargeNetworkOn, rechargeSecret } from '../recharge.js';
import { HttpError, ProviderError, bad, isPhone, normalizePhone, maskPhone, newId, now, parseAmount, toKobo, toNaira } from '../util.js';
import { notify } from '../notify.js';
import { tgAlert } from '../telegram.js';
import { planPaused, noteRefusedEverywhere, noteDelivered } from '../planPause.js';
import { promoDiscount, recordPromoUse } from '../promos.js';
import { findDeal, recordDealUse } from '../deals.js';
import { pointsDiscount, spendPoints, returnPointsForTxn } from '../checkin.js';
import { REPEATABLE, createSchedule, listSchedules } from '../schedules.js';
import { BULK_MAX, parseNumbers, createJob, processJobs, publicJob } from '../bulk.js';
import { planSms, sendSms, smsCreditAlert } from '../sms.js';
import { planBoost } from '../boost.js';
import { planOtp } from '../otp.js';
import { pxOtpPurchase } from '../providers/peyflex.js';
import { fsBuy } from '../providers/fivesim.js';
import { gsBuy } from '../providers/gsubzNumbers.js';
import { watchRetry, serviceWorks, linkFor } from '../retryAlerts.js';
import { szBoostOrder, szAccountOrder, sizzleReady as sizzleReadyNow } from '../providers/sizzle.js';
import { planAccount } from '../accounts.js';
import { bgBoostOrder, bigisubReady } from '../providers/bigisub.js';
import { verifyPasskeyApproval } from './passkeys.js';
import { SITE_SERVICES, siteById, siteCanSell } from '../sites.js';
import { KINDS, shopOn, findProduct, requirementValues, shopBuy } from '../shop.js';

const router = Router();
router.use(requireAuth);
const verifyLimit = rateLimit({ name: 'verify', windowMs: 60_000, max: 30 });
const buyLimit = rateLimit({ name: 'buy', windowMs: 60_000, max: 20 });

const fmtDate = iso => new Date(iso).toLocaleDateString('en-NG', { day: 'numeric', month: 'short', year: 'numeric' });

function phoneOf(v) { const p = normalizePhone(v); if (!isPhone(p)) throw bad('Enter a valid 11-digit Nigerian number.', 'phone'); return p; }

/** What the suppliers need to know about a data plan. */
const planArgs = (p, paidKobo) => ({ id: p.id, size: p.size, type: p.type, code: p.provider_code, pgPlanId: p.pg_plan_id, pgCostKobo: p.pg_cost_kobo ?? null, hmPlanId: p.hm_plan_id, hmNetwork: p.hm_network, hmCostKobo: p.hm_cost_kobo ?? null, anCode: p.an_code, anCostKobo: p.an_cost_kobo ?? null, gsService: p.gs_service, gsPlan: p.gs_plan, gsCostKobo: p.gs_cost_kobo ?? null, dgPlanId: p.dg_plan_id, dgNetwork: p.dg_network, dgCostKobo: p.dg_cost_kobo ?? null, vaPlanId: p.va_plan_id, vaCostKobo: p.va_cost_kobo ?? null, ckCostKobo: p.ck_cost_kobo ?? null, paidKobo });
/** "7 days" → 7, "1 month" → 30, "weekly" → 7; null when it can't tell. */
export function validityDays(v) {
  const s = String(v || '').toLowerCase(), n = parseFloat(s);
  if (/hour|hr/.test(s)) return Number.isFinite(n) ? n / 24 : null;
  if (/day/.test(s)) return Number.isFinite(n) ? n : /^day/.test(s) ? 1 : null;
  if (/week/.test(s)) return (Number.isFinite(n) ? n : 1) * 7;
  if (/month/.test(s)) return (Number.isFinite(n) ? n : 1) * 30;
  if (/year/.test(s)) return (Number.isFinite(n) ? n : 1) * 365;
  return null;
}
const SPECIAL_PLAN = /night|nite|weekend|social|youtube|tiktok|whatsapp|instagram|facebook|awoof|\+/i;
/** Same network and size, at least as long, normal all-day data: the plans that can stand in for one that is down. Cheapest first. */
export function rescuePlans(plan) {
  const days = validityDays(plan.validity);
  if (days == null) return [];
  return all('SELECT * FROM plans WHERE active = 1 AND network = ? AND size = ? AND id <> ?', plan.network, plan.size, plan.id)
    .filter(p => { const d = validityDays(p.validity); return d != null && d >= days && !planPaused(p) && ![p.provider_name, p.pg_name, p.hm_name, p.gs_name, p.dg_name].some(n => n && SPECIAL_PLAN.test(n)); })
    .sort((a, b) => (a.cost_kobo ?? 1e12) - (b.cost_kobo ?? 1e12))
    .slice(0, 3);
}
function discoOf(v) { const d = DISCOS.find(x => x.id === v); if (!d) throw bad('Choose a distribution company.', 'disco'); return d; }
function meterOf(v) { const m = String(v || '').trim(); if (!/^\d{11,13}$/.test(m)) throw bad('Meter numbers are 11 to 13 digits.', 'meter'); return m; }
function iucOf(v) { const s = String(v || '').trim(); if (!/^\d{10,11}$/.test(s)) throw bad('Smartcard/IUC numbers are 10 or 11 digits.', 'iuc'); return s; }
function cableOf(v) { if (!CABLE[v]) throw bad('Choose a TV provider.', 'provider'); return v; }
function meterType(v) { return v === 'postpaid' ? 'postpaid' : 'prepaid'; }

/* ---------------- Customer verification ---------------- */
router.post('/verify/meter', verifyLimit, async (req, res) => {
  const disco = discoOf(req.body?.disco), meter = meterOf(req.body?.meter), type = meterType(req.body?.type);
  res.json(await provider.verifyMeter({ disco: disco.id, meter, type }));
});
function bettingOf(b) {
  const co = bettingCompany(String(b?.company || ''));
  if (!co) throw bad('Choose a betting company.', 'company');
  if (typeof provider.fundBetting !== 'function') throw new HttpError(503, 'Betting top-ups are not available right now.', { code: 'SERVICE_OFF' });
  const customerId = String(b?.customerId || '').trim();
  if (!/^[A-Za-z0-9_-]{3,30}$/.test(customerId)) throw bad('Enter your betting customer ID (user ID) as shown in your betting account.', 'customerId');
  return { co, customerId };
}
function smileOf(b) {
  if (!internetReady() || typeof provider.buySmile !== 'function') throw new HttpError(503, 'Internet subscriptions are not available right now.', { code: 'SERVICE_OFF' });
  if (String(b?.provider || 'smile') !== 'smile') throw bad('Choose an internet provider.', 'provider');
  const account = String(b?.account || '').replace(/\s+/g, '');
  if (!/^\d{6,15}$/.test(account)) throw bad('Enter your Smile account ID (the number on your Smile router or SIM pack).', 'account');
  return account;
}
router.post('/verify/smile', verifyLimit, async (req, res) => {
  const account = smileOf(req.body);
  res.json(await provider.verifySmile({ account }));
});
router.post('/verify/betting', verifyLimit, async (req, res) => {
  const { co, customerId } = bettingOf(req.body);
  res.json(await provider.verifyBetting({ company: co.code, customerId }));
});
router.post('/verify/smartcard', verifyLimit, async (req, res) => {
  const prov = cableOf(req.body?.provider), iuc = iucOf(req.body?.iuc);
  res.json(await provider.verifySmartcard({ provider: prov, iuc, packages: CABLE[prov] }));
});

/* ---------------- Order builders ----------------
   Prices are ALWAYS computed here from the catalog/database — never trusted from the client. */
/** Airtime price and real cost (kobo) for this customer, network and amount. */
function airtimeQuote(user, network, amount) {
  const face = toKobo(amount), cb = provider.airtimeCashbackFor?.(network, amount) ?? null;
  const costKobo = Math.round(face * (1 - (cb || 0)));
  return { costKobo, payKobo: airtimePayKobo(user, face, cb == null ? null : costKobo, provider.airtimeMinMargin?.(amount) || 0) };
}

const builders = {
  data(b, user) {
    const plan = get('SELECT * FROM plans WHERE id = ? AND active = 1', String(b.planId || ''));
    if (!plan) throw bad('That plan is no longer available. Please pick another.', 'plan');
    if (planPaused(plan)) throw bad('This plan is down at the network right now. Please pick another plan, or try again in an hour.', 'plan');
    const phone = phoneOf(b.phone);
    const planName = (plan.pg_plan_id ? plan.pg_name : plan.provider_name || (plan.hm_plan_id && /night|nite|weekend|social|bundle|airtime|youtube|tiktok|whatsapp|instagram|\+/i.test(plan.hm_name || '') ? plan.hm_name : null)) || `${plan.size} ${plan.type}`;
    const paidKobo = agentPrice(user, 'data', plan.price_kobo, plan.cost_kobo);
    // The app sends the price it showed: never charge more than that without telling the customer first.
    if (b.price != null && b.price !== '' && Number.isFinite(Number(b.price)) && paidKobo > Math.round(Number(b.price) * 100)) {
      throw new HttpError(409, `The price of this plan has just changed to ₦${toNaira(paidKobo).toLocaleString()}. Please check and try again.`, { code: 'PRICE_CHANGED' });
    }
    return {
      title: `${plan.network} ${planName}`, amountKobo: paidKobo, feeKobo: 0,
      fields: [['Network', plan.network], ['Plan', planName], ['Validity', plan.validity], ['Phone number', phone]],
      again: `app/data?net=${encodeURIComponent(plan.network)}&phone=${phone}`,
      beneficiary: { kind: 'phone', number: phone, network: plan.network, provider: plan.network, label: maskPhone(phone) },
      costKobo: plan.cost_kobo ?? null, // what the plan costs you at the provider
      ownerTotal: o => agentPrice(o, 'data', plan.price_kobo, plan.cost_kobo), // a store order: what the store owner pays
      dealKey: { target: plan.network, planId: plan.id },
      fulfil: async ref => {
        try { const r = await provider.buyData({ network: plan.network, phone, plan: planArgs(plan, paidKobo), ref }); noteDelivered(plan.id); return { providerRef: r.providerRef, cost: r.cost }; }
        catch (err) {
          if (err?.definite !== true) throw err; // unknown outcome: it may still arrive, never send a second plan
          // Every supplier of this plan refused it: deliver the same data from another plan of the same size (same
          // network, same or longer validity), if one fits the owner's "save the order" limit. Otherwise it fails (refunded).
          for (const alt of rescuePlans(plan)) {
            try {
              const r = await provider.buyData({ network: alt.network, phone, plan: { ...planArgs(alt, paidKobo), rescue: true }, ref });
              const label = `${alt.network} ${alt.size} ${alt.type} (${alt.validity})`;
              console.warn(`[data] ${ref}: ${plan.network} ${plan.size} ${plan.type} refused everywhere (${err.message}); delivered as ${label}.`);
              tgAlert('failedOrders', `↪️ ${plan.network} ${plan.size} ${plan.type} was down: delivered as ${alt.size} ${alt.type}`, [`Ref ${ref} · ${maskPhone(phone)}`, `Every supplier refused the ${plan.type} plan (${String(err.message).slice(0, 120)}), so the customer got ${label} instead of a failed order.`], 'admin/transactions');
              return { providerRef: r.providerRef, cost: r.cost, fields: [['Delivered as', label]] };
            } catch (e2) {
              if (e2?.definite !== true) throw e2; // may still arrive: stop here
              console.warn(`[data] ${ref}: rescue with ${alt.size} ${alt.type} refused (${e2.message}).`);
            }
          }
          noteRefusedEverywhere(plan, err); // twice within an hour: the plan is hidden for an hour
          throw err;
        }
      },
    };
  },

  airtime(b, user) {
    const network = String(b.network || '');
    if (!NETWORKS[network]) throw bad('Choose a network.', 'network');
    const phone = phoneOf(b.phone);
    const amount = parseAmount(b.amount);
    const min = provider.minAirtime || 50;
    if (!(amount >= min && amount <= 50_000)) throw bad(`Enter an amount between ₦${min} and ₦50,000.`, 'amount');
    // The provider charges the airtime value and pays its cashback afterwards: real cost = value − cashback.
    const { costKobo, payKobo } = airtimeQuote(user, network, amount);
    return {
      title: `${network} airtime ₦${amount.toLocaleString()}`, amountKobo: payKobo, feeKobo: 0,
      fields: [['Network', network], ['Phone number', phone], ['Airtime value', `₦${amount.toLocaleString()}`]],
      again: `app/airtime?net=${encodeURIComponent(network)}&phone=${phone}&amount=${amount}`,
      beneficiary: { kind: 'phone', number: phone, network, provider: network, label: maskPhone(phone) },
      costKobo,
      ownerTotal: o => airtimeQuote(o, network, amount).payKobo,
      dealKey: { target: network },
      fulfil: async ref => { const r = await provider.buyAirtime({ network, phone, amount, ref, paidKobo: payKobo }); return { providerRef: r.providerRef, cost: r.cost }; },
    };
  },

  async electricity(b, user) {
    const disco = discoOf(b.disco), meter = meterOf(b.meter), type = meterType(b.type);
    const amount = parseAmount(b.amount);
    if (!(amount >= 1000 && amount <= 500_000)) throw bad('Enter an amount from ₦1,000 to ₦500,000.', 'amount');
    const customer = await provider.verifyMeter({ disco: disco.id, meter, type });
    return {
      title: `${disco.name} · ${type}`, amountKobo: toKobo(amount), feeKobo: electricityFeeKobo(user),
      fields: [['DisCo', disco.name], ['Meter type', type[0].toUpperCase() + type.slice(1)], ['Meter number', meter], ['Customer', customer.name]],
      again: `app/electricity?disco=${disco.id}&type=${type}&meter=${meter}`,
      beneficiary: { kind: 'meter', number: meter, provider: disco.id, extra: type, label: `${disco.short} · ${meter.slice(-4)}` },
      costKobo: toKobo(amount),
      ownerTotal: o => toKobo(amount) + electricityFeeKobo(o),
      dealKey: { target: disco.id },
      fulfil: async ref => {
        const r = await provider.payElectricity({ disco: disco.id, type, meter, amount, phone: user.phone, ref });
        return {
          providerRef: r.providerRef, cost: r.cost,
          fields: r.token ? (Number.isFinite(r.units) ? [['Units', `${r.units} kWh`]] : []) : [['Status', 'Bill payment posted']],
          secret: r.token ? { label: 'Electricity token', values: [r.token] } : null,
        };
      },
    };
  },

  async cable(b, user) {
    const prov = cableOf(b.provider), iuc = iucOf(b.iuc);
    const pkg = CABLE[prov].find(p => p[0] === b.package);
    if (!pkg) throw bad('Choose a package.', 'package');
    const customer = await provider.verifySmartcard({ provider: prov, iuc, packages: CABLE[prov] });
    return {
      title: `${prov} ${pkg[0]}`, amountKobo: agentPrice(user, 'cable', toKobo(pkg[1]), cableCostKobo(prov, pkg[2])), feeKobo: toKobo(config.fees.cableFee),
      fields: [['Provider', prov], ['Package', `${pkg[0]} · 1 month`], ['Smartcard', iuc], ['Customer', customer.name]],
      again: `app/cable?provider=${encodeURIComponent(prov)}&iuc=${iuc}`,
      beneficiary: { kind: 'iuc', number: iuc, provider: prov, label: `${prov} · ${iuc.slice(-4)}` },
      costKobo: (pkg[2] && get('SELECT cost_kobo FROM cable_packages WHERE provider = ? AND code = ?', prov, pkg[2])?.cost_kobo) ?? null,
      dealKey: { target: prov },
      ownerTotal: o => agentPrice(o, 'cable', toKobo(pkg[1]), cableCostKobo(prov, pkg[2])) + toKobo(config.fees.cableFee),
      fulfil: async ref => {
        const r = await provider.payCable({ provider: prov, iuc, packageName: pkg[0], packageCode: pkg[2], phone: user.phone, ref, paidKobo: agentPrice(user, 'cable', toKobo(pkg[1]), cableCostKobo(prov, pkg[2])) });
        return { providerRef: r.providerRef, cost: r.cost, fields: r.activeUntil ? [['Active until', fmtDate(r.activeUntil)]] : [] };
      },
    };
  },

  exam(b, user) {
    const exam = EXAMS.find(x => x.id === b.exam);
    if (!exam) throw bad('Choose an exam.', 'exam');
    if (provider.supportsExam && !provider.supportsExam(exam.id)) throw new HttpError(503, `${exam.short} PINs are not available right now.`, { code: 'SERVICE_OFF' });
    const quantity = parseInt(b.quantity, 10);
    const max = exam.jamb ? 1 : 10;
    if (!(quantity >= 1 && quantity <= max)) throw bad(`Quantity must be between 1 and ${max}.`, 'quantity');
    const fields = [['Exam', exam.name], ['Quantity', String(quantity)]];
    let profileCode = null;
    if (exam.jamb) {
      profileCode = String(b.profileCode || '').trim();
      if (!/^\d{10}$/.test(profileCode)) throw bad('Enter your 10-digit JAMB profile code.', 'profile');
      fields.push(['Profile code', profileCode]);
    }
    return {
      title: `${exam.short} ${exam.jamb ? 'e-PIN' : 'PIN'}${quantity > 1 ? ' × ' + quantity : ''}`,
      amountKobo: agentPrice(user, 'exam', toKobo(exam.price), (config.examCosts?.[exam.id] || 0) * 100 || null) * quantity, feeKobo: 0, fields, again: `app/exam?exam=${exam.id}`,
      costKobo: config.examCosts?.[exam.id] ? toKobo(config.examCosts[exam.id]) * quantity : null,
      ownerTotal: o => agentPrice(o, 'exam', toKobo(exam.price), (config.examCosts?.[exam.id] || 0) * 100 || null) * quantity,
      dealKey: { target: exam.id },
      fulfil: async ref => {
        const r = await provider.buyExamPins({ exam, quantity, profileCode, phone: user.phone, ref, paidKobo: agentPrice(user, 'exam', toKobo(exam.price), (config.examCosts?.[exam.id] || 0) * 100 || null) * quantity });
        return { providerRef: r.providerRef, cost: r.cost, secret: { label: quantity > 1 ? `${exam.short} PINs` : `${exam.short} PIN`, values: r.pins.map(p => `PIN ${p.pin} · S/N ${p.serial}`) } };
      },
    };
  },

  async betting(b, user) {
    const { co, customerId } = bettingOf(b);
    const amount = parseAmount(b.amount);
    if (!(amount >= co.min && amount <= co.max)) throw bad(`Enter an amount from ₦${co.min.toLocaleString()} to ₦${co.max.toLocaleString()}.`, 'amount');
    const customer = await provider.verifyBetting({ company: co.code, customerId }); // never fund an unknown account
    return {
      dealKey: { target: co.code },
      title: `${co.name} top-up ₦${amount.toLocaleString()}`, amountKobo: toKobo(amount), feeKobo: toKobo(Number(config.fees.bettingFee) || 0),
      fields: [['Betting company', co.name], ['Customer ID', customerId], ['Account name', customer.name], ['Amount', `₦${amount.toLocaleString()}`]],
      again: `app/betting?company=${encodeURIComponent(co.code)}&id=${encodeURIComponent(customerId)}`,
      beneficiary: { kind: 'betting', number: customerId, provider: co.code, label: `${co.name} · ${customerId}` },
      costKobo: Math.round(toKobo(amount) * (co.rate || 1)),
      fulfil: async ref => { const r = await provider.fundBetting({ company: co.code, customerId, amount, phone: user.phone, ref }); return { providerRef: r.providerRef, cost: r.cost }; },
    };
  },

  // Internet subscription (Smile): a plan from the synced list, or Smile airtime. Sold at face value.
  async internet(b, user) {
    const account = smileOf(b);
    const cat = smileCatalog();
    let title, amountKobo, costKobo, label, code = null, amount = null, ownerTotal = () => amountKobo;
    if (String(b.plan || '') === 'airtime') {
      const a = cat.airtime;
      amount = parseAmount(b.amount);
      if (!a) throw bad('Smile airtime is not available right now.', 'plan');
      if (!(amount >= a.min && amount <= a.max)) throw bad(`Enter an amount from ₦${a.min.toLocaleString()} to ₦${a.max.toLocaleString()}.`, 'amount');
      title = `Smile airtime ₦${amount.toLocaleString()}`; label = 'Airtime';
      amountKobo = toKobo(amount); costKobo = Math.round(amountKobo * (1 - (a.rate || 0)));
    } else {
      const p = smilePlan(b.plan);
      if (!p) throw bad('Choose a plan.', 'plan');
      code = p.code;
      title = `Smile ${p.name}`; label = p.validity ? `${p.name} · ${p.validity}` : p.name;
      costKobo = toKobo(p.cost);
      amountKobo = agentPrice(user, 'internet', toKobo(p.price), costKobo);
      ownerTotal = o => agentPrice(o, 'internet', toKobo(p.price), costKobo);
    }
    const customer = await provider.verifySmile({ account }); // never pay into an unknown account
    return {
      dealKey: { target: null },
      title, amountKobo, feeKobo: 0,
      fields: [['Provider', 'Smile'], ['Plan', label], ['Account ID', account], ['Customer', customer.name]],
      again: `app/internet?account=${account}`,
      beneficiary: { kind: 'internet', number: account, provider: 'smile', label: `Smile · ${account.slice(-4)}` },
      costKobo, ownerTotal,
      fulfil: async ref => { const r = await provider.buySmile({ account, code, amount, ref }); return { providerRef: r.providerRef, cost: r.cost }; },
    };
  },

  // Bulk SMS: one message to up to 500 numbers. The message is saved before sending so it can be looked up later.
  sms(b, user) {
    const p = planSms(user, b);
    const n = p.numbers.length;
    return {
      dealKey: { target: null },
      title: `SMS to ${n} number${n === 1 ? '' : 's'}`, amountKobo: p.amountKobo, feeKobo: 0,
      fields: [['Sender name', p.sender], ['Numbers', String(n)], ['Pages', String(p.pages)], ['Message', p.message.length > 80 ? p.message.slice(0, 77) + '...' : p.message]],
      again: 'app/sms',
      costKobo: p.costKobo,
      fulfil: async ref => {
        run(`INSERT INTO sms_messages (ref, user_id, sender, numbers, body, pages, recipients, created_at, supplier) VALUES (?,?,?,?,?,?,?,?,?)`,
          ref, user.id, p.sender, JSON.stringify(p.numbers), p.message, p.pages, n, now(), p.via);
        let r;
        try { r = await sendSms({ sender: p.sender, numbers: p.numbers, message: p.message, ref, via: p.via }); }
        catch (err) { if (err.smsCredits) smsCreditAlert(err.message); throw err; }
        run('UPDATE sms_messages SET message_id = ?, unsent = ?, supplier = ?, failed_count = ? WHERE ref = ?', r.messageId, r.unsent?.length ? JSON.stringify(r.unsent) : null, r.via || p.via, r.failedCount ?? null, ref);
        return { providerRef: r.messageId, cost: r.cost };
      },
    };
  },

  // Game top-ups and gift cards (Gsubz, src/shop.js): codes are shown on the receipt; a top-up goes straight to the
  // player's account. Unclear outcomes stay pending and are looked up by our reference (src/pending.js).
  games: (b, user) => shopOrder('games', b, user),
  giftcards: (b, user) => shopOrder('giftcards', b, user),

  // Buy accounts (Sizzle): the login details are emailed to the address the customer chose. Refunds for anything
  // cancelled or not delivered come later from checkAccountOrders (src/accounts.js).
  async accounts(b, user) {
    const p = await planAccount(b, user);
    const each = p.priceKobo / p.quantity;
    return {
      dealKey: { target: null },
      title: `${p.svc.group} account${p.quantity > 1 ? ` × ${p.quantity}` : ''}`, amountKobo: p.priceKobo, feeKobo: 0,
      fields: [['Account', p.svc.name.slice(0, 90)], ['Quantity', String(p.quantity)], ['Price each', `₦${(each / 100).toLocaleString()}`], ['Sent to', p.email]],
      again: `app/accounts?group=${encodeURIComponent(p.svc.group)}`,
      costKobo: p.costKobo,
      fulfil: async ref => {
        run(`INSERT INTO account_orders (ref, user_id, service_id, service_name, grp, quantity, email, instant, created_at) VALUES (?,?,?,?,?,?,?,?,?)`,
          ref, user.id, p.svc.id, p.svc.name, p.svc.group, p.quantity, p.email, p.svc.instant ? 1 : 0, now());
        const delivery = p.svc.instant ? 'By email, usually within minutes (check spam too)' : 'By email once found: can take a day or more';
        if (!sizzleReadyNow()) { // demo / mock setup
          run(`UPDATE account_orders SET order_id = ?, status = 'completed' WHERE ref = ?`, 'DEMO-' + ref, ref);
          return { providerRef: 'DEMO-' + ref, cost: p.costKobo / 100, fields: [['Delivery', delivery]] };
        }
        const r = await szAccountOrder({ serviceId: p.svc.id, quantity: p.quantity, email: p.email });
        run(`UPDATE account_orders SET order_id = ? WHERE ref = ?`, r.orderId, ref);
        return { providerRef: r.orderId, cost: null, fields: [['Delivery', delivery]] };
      },
    };
  },

  // Social Boost: likes/followers/views… through Bigisub. Delivery takes time; refunds for undelivered parts come
  // later from checkBoostOrders (src/boost.js).
  async boost(b, user) {
    const p = await planBoost(b);
    return {
      dealKey: { target: null },
      title: `${p.platformLabel} boost × ${p.quantity.toLocaleString()}`, amountKobo: p.priceKobo, feeKobo: 0,
      fields: [['Platform', p.platformLabel], ['Service', p.svc.name.slice(0, 90)], ['Quantity', p.quantity.toLocaleString()], ['Link', p.link.slice(0, 80)]],
      again: `app/boost?platform=${encodeURIComponent(p.svc.platform)}`,
      costKobo: p.costKobo,
      fulfil: async ref => {
        run(`INSERT INTO boost_orders (ref, user_id, service_id, service_name, platform, link, quantity, created_at, supplier) VALUES (?,?,?,?,?,?,?,?,?)`,
          ref, user.id, p.svc.id, p.svc.name, p.svc.platform, p.link, p.quantity, now(), p.svc.supplier || 'bigisub');
        if (p.svc.supplier === 'demo') { // demo / mock setup
          if (/fail/i.test(p.link)) throw new ProviderError('Simulated: boost rejected.', { definite: true });
          run(`UPDATE boost_orders SET order_id = ?, status = 'processing' WHERE ref = ?`, 'DEMO-' + ref, ref);
          return { providerRef: 'DEMO-' + ref, cost: p.costKobo / 100 };
        }
        const r = p.svc.supplier === 'sizzle' ? await szBoostOrder({ serviceId: p.svc.id, link: p.link, quantity: p.quantity })
          : await bgBoostOrder({ serviceId: Number(p.svc.id), link: p.link, quantity: p.quantity });
        run('UPDATE boost_orders SET order_id = ?, status = ? WHERE ref = ?', r.orderId, r.status || 'pending', ref);
        return { providerRef: r.orderId, cost: r.cost, fields: [['Delivery', 'Starts within minutes; big orders can take a few days']] };
      },
    };
  },

  // Virtual number for one verification code (Gsubz, 5SIM or Peyflex). Waiting numbers are followed by src/otp.js, which
  // cancels and refunds them if no code arrives in time.
  async otp(b, user) {
    const p = await planOtp(b);
    return {
      dealKey: { target: null },
      title: `${p.svc.name} number · ${p.cty.name}`, amountKobo: p.priceKobo, feeKobo: 0,
      fields: [['App', p.svc.name], ['Country', `${p.cty.flag} ${p.cty.name}`.trim()], ['Valid for', `${p.minutes} minutes`]],
      again: `app/numbers?service=${encodeURIComponent(p.svc.id)}`, watchKey: p.svc.id,
      costKobo: p.costKobo,
      fulfil: async ref => {
        const expires = new Date(Date.now() + p.minutes * 60_000).toISOString();
        run(`INSERT INTO otp_orders (ref, user_id, service_id, service_name, country_id, country_name, flag, status, expires_at, created_at, supplier) VALUES (?,?,?,?,?,?,?,'waiting',?,?,?)`,
          ref, user.id, p.svc.id, p.svc.name, p.cty.id, p.cty.name, p.cty.flag, expires, now(), ['fivesim', 'gsubz'].includes(p.via) ? p.via : 'peyflex');
        if (p.via === 'demo') { // demo / mock setup
          run('UPDATE otp_orders SET px_ref = ?, number = ? WHERE ref = ?', 'DEMO-' + ref, '+2348012345678', ref);
          return { providerRef: 'DEMO-' + ref, cost: p.costKobo / 100, fields: [['Number', '+2348012345678']] };
        }
        if (p.via === 'gsubz') run('UPDATE otp_orders SET px_ref = ? WHERE ref = ?', ref, ref); // Gsubz knows it by our reference: followed even if it doesn't answer now
        let o;
        try { o = p.via === 'gsubz' ? await gsBuy(p.svc.id, p.cty.id, ref) : p.via === 'fivesim' ? await fsBuy(p.svc.id, p.cty.id, p.operator) : await pxOtpPurchase(Number(p.svc.id), Number(p.cty.id)); } // Peyflex ids are numbers
        catch (err) { if (err?.definite === true) run(`UPDATE otp_orders SET status = 'failed', checked_at = ? WHERE ref = ?`, now(), ref); throw err; }
        const exp = o.expiresAt && !Number.isNaN(Date.parse(o.expiresAt)) ? new Date(o.expiresAt).toISOString() : expires;
        run('UPDATE otp_orders SET px_ref = ?, number = ?, expires_at = ?, raw = ? WHERE ref = ?', o.ref, o.number, exp, JSON.stringify(o.raw).slice(0, 2000), ref);
        return { providerRef: o.ref, cost: o.charged, fields: o.number ? [['Number', o.number]] : [] };
      },
    };
  },

  recharge(b) {
    const network = String(b.network || '');
    if (!NETWORKS[network]) throw bad('Choose a network.', 'network');
    if (!rechargeNetworkOn(network)) throw new HttpError(503, `${network} recharge cards are not available right now.`, { code: 'SERVICE_OFF' });
    if (typeof provider.buyRechargePins !== 'function') throw new HttpError(503, 'Recharge cards are not available right now.', { code: 'SERVICE_OFF' });
    const value = Number(b.value);
    if (!RECHARGE_VALUES.includes(value)) throw bad(`Choose a card value: ${RECHARGE_VALUES.map(v => '₦' + v).join(', ')}.`, 'value');
    const quantity = Number(b.quantity);
    if (!(Number.isInteger(quantity) && quantity >= 1 && quantity <= RECHARGE_MAX_QTY)) throw bad(`Quantity must be between 1 and ${RECHARGE_MAX_QTY}.`, 'quantity');
    return {
      dealKey: { target: network },
      title: `${network} ₦${value} recharge card${quantity > 1 ? 's × ' + quantity : ''}`,
      amountKobo: rechargePriceKobo(network, value) * quantity, feeKobo: 0,
      fields: [['Network', network], ['Card value', `₦${value}`], ['Quantity', String(quantity)]],
      again: `app/recharge?net=${encodeURIComponent(network)}&value=${value}&qty=${quantity}`,
      costKobo: rechargeCostKobo(network, value) * quantity,
      fulfil: async ref => {
        const r = await provider.buyRechargePins({ network, value, quantity, ref });
        return { providerRef: r.providerRef, cost: r.cost, secret: rechargeSecret(network, value, r.pins) };
      },
    };
  },
};

/* ---------------- Transaction PIN check with lockout ---------------- */
const MAX_PIN_TRIES = 5;
function pinLockedError(until) {
  const mins = Math.max(1, Math.ceil((Date.parse(until) - Date.now()) / 60000));
  return new HttpError(423, `Too many wrong PIN attempts. Try again in ${mins} minute${mins === 1 ? '' : 's'}.`, { code: 'PIN_LOCKED' });
}
export async function checkPin(user, pin) {
  // Fingerprint / Face ID instead of the PIN. A PIN lock (too many wrong PINs) still applies; a failed fingerprint
  // doesn't use up PIN attempts (the phone itself limits fingerprint tries).
  if (pin && typeof pin === 'object' && pin.passkey) {
    const lock = get('SELECT pin_locked_until FROM users WHERE id = ?', user.id)?.pin_locked_until;
    if (lock && lock > now()) throw pinLockedError(lock);
    await verifyPasskeyApproval(user, pin.passkey);
    return;
  }
  const fresh = get('SELECT pin_hash FROM users WHERE id = ?', user.id);
  if (!fresh.pin_hash) throw new HttpError(409, 'Set your transaction PIN first.', { code: 'NO_PIN' });
  // Reserve an attempt atomically BEFORE checking the PIN, so many parallel requests can't sneak past the limit.
  const slot = get(`UPDATE users SET pin_attempts = pin_attempts + 1
                    WHERE id = ? AND (pin_locked_until IS NULL OR pin_locked_until <= ?) RETURNING pin_attempts`, user.id, now());
  if (!slot) throw pinLockedError(get('SELECT pin_locked_until FROM users WHERE id = ?', user.id).pin_locked_until);
  if (slot.pin_attempts > MAX_PIN_TRIES) {
    const until = new Date(Date.now() + 15 * 60_000).toISOString();
    run('UPDATE users SET pin_attempts = 0, pin_locked_until = ? WHERE id = ?', until, user.id);
    throw pinLockedError(until);
  }
  const ok = /^\d{4}$/.test(String(pin || '')) && (await verifySecret(String(pin), fresh.pin_hash));
  if (ok) { run('UPDATE users SET pin_attempts = 0, pin_locked_until = NULL WHERE id = ?', user.id); return; }
  if (slot.pin_attempts >= MAX_PIN_TRIES) {
    run('UPDATE users SET pin_attempts = 0, pin_locked_until = ? WHERE id = ?', new Date(Date.now() + 15 * 60_000).toISOString(), user.id);
    throw new HttpError(423, 'Too many wrong PIN attempts. Purchases are locked for 15 minutes.', { code: 'PIN_LOCKED' });
  }
  const left = MAX_PIN_TRIES - slot.pin_attempts;
  throw new HttpError(401, `Incorrect PIN. ${left} attempt${left === 1 ? '' : 's'} left.`, { code: 'BAD_PIN', field: 'pin' });
}

/* ---------------- Purchase ---------------- */
/**
 * Places an order: re-prices it, checks the PIN, reserves the money, asks the provider to deliver.
 * Used by the app (POST /purchase) and by USSD emergency data. Returns { status, body } for the reply.
 * `pinChecked: true` when the caller has already verified the PIN.
 */
export async function performPurchase(user, b, opts = {}) {
  try { return await purchaseOnce(user, b || {}, opts); }
  catch (err) {
    // Paused or unavailable on our side (no money was taken): offer to tell them when it works again.
    if (!opts.quiet && !opts.noRetry && err?.status === 503 && ['SERVICE_OFF', 'MAINTENANCE'].includes(err.code) && b?.service) {
      const watched = watchRetry({ userId: user.id, service: String(b.service), target: b.network || null, title: SVC_NAMES[b.service] || 'Your order', link: linkFor(String(b.service)), reason: err.message });
      if (watched && !/notify you/.test(err.message)) err.message = `${err.message} We’ll notify you when it’s working again.`;
    }
    throw err;
  }
}
const SVC_NAMES = { data: 'Data', airtime: 'Airtime', electricity: 'Electricity', cable: 'Cable TV', exam: 'Exam PIN', betting: 'Betting top-up', internet: 'Internet', recharge: 'Recharge card', sms: 'Bulk SMS', boost: 'Social Boost', otp: 'Virtual number', accounts: 'Account', games: 'Game top-up', giftcards: 'Gift card' };

async function purchaseOnce(user, b, { pinChecked = false, quiet = false, deals = false, noRetry = false, onDebit = null } = {}) {
  const build = Object.hasOwn(builders, String(b.service)) ? builders[b.service] : null;
  if (!build) throw bad('Unknown service.', 'service');
  if (config.maintenance && user.role !== 'admin') throw new HttpError(503, 'We’re doing quick maintenance. Purchases are paused for a few minutes.', { code: 'MAINTENANCE' });
  if (config.services[b.service] === false) throw new HttpError(503, 'This service is temporarily unavailable. Please try again later.', { code: 'SERVICE_OFF' });
  // A store's customer: only the store's services, only while the store is open, and no deals, promo codes or points
  // (those are yours). The owner's cost is worked out with the owner's own agent price.
  const site = user.site_id ? siteById(user.site_id) : null;
  if (user.site_id) {
    if (!siteCanSell(site)) throw new HttpError(403, 'This store is paused right now. Please try again later.', { code: 'STORE_PAUSED' });
    if (!SITE_SERVICES.includes(b.service)) throw new HttpError(403, 'This service isn’t available here.', { code: 'SERVICE_OFF' });
    deals = false; b = { ...b, promo: null, dealId: null, usePoints: false };
  }
  const order = await build(b, user);
  const owner = site ? getUser(site.owner_id) : null;
  if (site && (!owner || owner.status !== 'active' || typeof order.ownerTotal !== 'function')) throw new HttpError(403, 'This store is paused right now. Please try again later.', { code: 'STORE_PAUSED' });
  const siteCost = site ? order.ownerTotal(owner) : null;
  // Price protection at checkout: a data plan now selling under what it costs the supplier is re-priced first.
  if (b.service === 'data' && order.costKobo > 0 && order.amountKobo < order.costKobo) {
    const { guardPlanNow } = await import('../priceGuard.js');
    const to = guardPlanNow(b.planId);
    if (to) throw new HttpError(409, `The price of this plan has just changed to ₦${toNaira(to).toLocaleString()}. Please check and try again.`, { code: 'PRICE_CHANGED' });
  }
  // Today's deal: applied automatically to single purchases made in the app (not bulk orders or repeats).
  const dealArgs = () => ({ userId: user.id, service: b.service, ...order.dealKey, amountKobo: order.amountKobo, feeKobo: order.feeKobo, costKobo: order.costKobo ?? null });
  const deal = deals && order.dealKey ? findDeal(dealArgs()) : null;
  if (b.dealId && (!deal || deal.id !== b.dealId)) throw new HttpError(409, 'That deal has just ended or sold out, so the normal price applies. Please check the total and try again.', { code: 'DEAL_GONE' });
  if (deal && b.promo) throw bad('Promo codes can’t be combined with today’s deal. Remove the code to get the deal price.', 'promo');
  if (deal) {
    order.amountKobo -= deal.discountKobo;
    order.fields = [...order.fields, ['Deal', `${deal.title} (−₦${toNaira(deal.discountKobo).toLocaleString()})`]];
  }
  // Promo code: checked before the PIN so a bad code doesn't use up a PIN attempt.
  const promo = b.promo ? promoDiscount(b.promo, { userId: user.id, service: b.service, amountKobo: order.amountKobo, feeKobo: order.feeKobo || 0, costKobo: order.costKobo ?? null }) : null;
  if (promo) {
    order.amountKobo -= promo.discountKobo;
    order.fields = [...order.fields, ['Promo', `${promo.code} (−₦${toNaira(promo.discountKobo).toLocaleString()})`]];
  }
  // Check-in points: the customer chose to use them (single purchases only; capped, and never below cost + ₦1).
  const pts = deals && b.usePoints ? pointsDiscount(user, { amountKobo: order.amountKobo, feeKobo: order.feeKobo, costKobo: order.costKobo ?? null }) : null;
  if (pts) {
    order.amountKobo -= pts.discountKobo;
    order.fields = [...order.fields, ['Points', `${pts.points} point${pts.points === 1 ? '' : 's'} (−₦${toNaira(pts.discountKobo).toLocaleString()})`]];
  }
  if (!pinChecked) await checkPin(user, b.pin);

  const userId = user.id;
  const total = order.amountKobo + order.feeKobo;

  // 1) Reserve funds atomically (status: pending).
  const txnId = tx(() => {
    if (promo) promoDiscount(promo.code, { userId, service: b.service, amountKobo: order.amountKobo + promo.discountKobo, feeKobo: order.feeKobo || 0, costKobo: order.costKobo ?? null }); // re-check limits inside the transaction
    if (deal) { // re-check inside the transaction, so the last deal can't be used twice at the same moment
      const again = findDeal({ ...dealArgs(), amountKobo: order.amountKobo + deal.discountKobo });
      if (!again || again.id !== deal.id) throw new HttpError(409, 'That deal has just sold out, so the normal price applies. Please try again.', { code: 'DEAL_GONE' });
    }
    const id = debitWallet(userId, {
      amountKobo: order.amountKobo, feeKobo: order.feeKobo, service: b.service, title: order.title,
      fields: order.fields, again: order.again, status: 'pending',
    });
    if (id && promo) recordPromoUse(promo.code, userId, id, promo.discountKobo);
    if (id && deal) recordDealUse(deal.id, userId, id, deal.discountKobo);
    if (id && pts) spendPoints(userId, id, pts.points);
    if (id && onDebit) onDebit(getTxn(id)); // e.g. a bulk order notes which order this number became, in the same step
    return id;
  });
  if (!txnId) {
    const bal = getUser(userId).wallet_kobo;
    throw new HttpError(402, 'Insufficient wallet balance.', { code: 'INSUFFICIENT', extra: { balance: toNaira(bal), total: toNaira(total) } });
  }
  if (order.costKobo != null) run('UPDATE transactions SET cost_kobo = ? WHERE id = ?', order.costKobo, txnId);
  if (site) run('UPDATE transactions SET site_id = ?, site_cost_kobo = ? WHERE id = ?', site.id, Math.min(siteCost, total), txnId);
  const ref = getTxn(txnId).ref;

  // 2) Ask the provider to deliver.
  let result;
  try {
    result = await order.fulfil(ref);
  } catch (err) {
    if (err?.definite !== true) {
      // 3a) Outcome UNKNOWN (timeout / network / provider 5xx). The provider may already have delivered, so we must
      //     NOT refund automatically. The order stays pending until an admin confirms it with the provider.
      console.error(`[purchase] ${ref} outcome unknown, left pending:`, err?.message);
      tgAlert('failedOrders', `⏳ Order waiting for the provider: ${order.title}`, [`${user.name} · ₦${toNaira(total).toLocaleString('en-NG')} · Ref ${ref}`, 'It will finish or refund itself; check it if it stays pending.'], 'admin/transactions');
      tx(() => {
        const t = getTxn(txnId);
        run('UPDATE transactions SET fields = ? WHERE id = ?', JSON.stringify([...JSON.parse(t.fields), ['Note', 'Awaiting confirmation from the provider']]), txnId);
      });
      return { status: 202, body: {
        pending: true, message: 'Your order is processing. We’ll confirm it shortly. If it doesn’t go through, your money goes back to your wallet.',
        transaction: publicTxn(getTxn(txnId)), user: publicUser(getUser(userId)),
      } };
    }
    // 3b) The provider definitely rejected it → refund the wallet and mark the order failed, with a plain reason.
    console.error(`[purchase] ${ref} failed:`, err.message);
    const reason = failReason({ service: b.service, network: Object.fromEntries(order.fields || []).Network, message: err.message });
    tgAlert('failedOrders', `❌ Order failed (refunded): ${order.title}`, [`${user.name} · ₦${toNaira(total).toLocaleString('en-NG')} · Ref ${ref}`, String(err.message || '').slice(0, 200)], 'admin/transactions');
    const refunded = tx(() => {
      const t = getTxn(txnId);
      if (t.status !== 'pending') return false; // already settled (e.g. the owner tapped Fail & refund meanwhile): never refund twice
      const u = getUser(userId);
      run('UPDATE users SET wallet_kobo = ? WHERE id = ?', u.wallet_kobo + total, userId);
      const fields = [...JSON.parse(t.fields), ['Reason', reason], ['Note', 'Amount refunded to your wallet']];
      run(`UPDATE transactions SET status = 'failed', fields = ?, balance_after_kobo = balance_before_kobo, fail_error = ? WHERE id = ?`, JSON.stringify(fields), String(err.message || 'failed').slice(0, 300), txnId);
      returnPointsForTxn(txnId);
      return true;
    });
    if (!refunded) {
      run('UPDATE transactions SET fail_error = COALESCE(fail_error, ?) WHERE id = ?', String(err.message || 'failed').slice(0, 300), txnId);
      return { status: 502, body: { error: `${reason} Your money has been returned to your wallet.`, reason, code: 'PROVIDER_FAILED', transaction: publicTxn(getTxn(txnId)), user: publicUser(getUser(userId)) } };
    }
    notify(userId, 'orderRefunded', { title: order.title, amount: toNaira(total), ref, reason, balance: toNaira(getUser(userId).wallet_kobo) });
    const watched = !quiet && !noRetry && watchRetry({ userId, service: b.service, target: order.watchKey ?? order.dealKey?.target ?? null, title: order.title, link: order.again || linkFor(b.service), reason, refunded: true });
    return { status: 502, body: {
      error: `${reason} Your money has been returned to your wallet.${watched ? ' We’ll notify you when it’s working again.' : ''}`, reason, code: 'PROVIDER_FAILED', ...(watched ? { watched: true } : {}),
      transaction: publicTxn(getTxn(txnId)), user: publicUser(getUser(userId)),
    } };
  }

  // 3c) Success → finalise the record. (A provider reference that was already used is stored without the
  //     reference rather than failing the delivered order.)
  const pref = result.providerRef && !get('SELECT 1 FROM transactions WHERE provider_ref = ?', String(result.providerRef)) ? String(result.providerRef) : null;
  const settledMeanwhile = tx(() => {
    const t = getTxn(txnId);
    if (t.status !== 'pending') return t.status; // the owner already refunded it: keep that decision (and tell them below)
    run(`UPDATE transactions SET status = 'success', fields = ?, secret = ?, provider_ref = ? WHERE id = ?`,
      JSON.stringify([...JSON.parse(t.fields), ...(result.fields || []), ...(result.providerRef ? [['Provider ref', String(result.providerRef)]] : [])]),
      result.secret ? JSON.stringify(result.secret) : null, pref, txnId);
    if (Number.isFinite(Number(result.cost)) && Number(result.cost) > 0) run('UPDATE transactions SET cost_kobo = ? WHERE id = ?', toKobo(Number(result.cost)), txnId); // the provider's real charge
    awardForPurchase(txnId); // cashback for the buyer, commission for whoever referred them
    if (b.saveBeneficiary && order.beneficiary) {
      const x = order.beneficiary;
      run(`INSERT OR IGNORE INTO beneficiaries (id, user_id, kind, number, network, provider, extra, label, created_at) VALUES (?,?,?,?,?,?,?,?,?)`,
        newId('b'), userId, x.kind, x.number, x.network ?? null, x.provider ?? null, x.extra ?? null, x.label, now());
    }
    return null;
  });
  if (settledMeanwhile) {
    console.warn(`[purchase] ${ref} delivered by the supplier after it was marked ${settledMeanwhile}`);
    tgAlert('failedOrders', `⚠️ Delivered after you refunded it: ${order.title}`, [`${user.name} · ₦${toNaira(total).toLocaleString('en-NG')} · Ref ${ref}`, `The supplier delivered it${result.providerRef ? ` (their ref ${result.providerRef})` : ''}, but the order was already refunded. The customer got it free: decide whether to ask them.`], 'admin/transactions');
    return { status: 200, body: { transaction: publicTxn(getTxn(txnId)), user: publicUser(getUser(userId)) } };
  }
  if (!quiet) sendReceipt(txnId); // bulk orders send one summary instead of a receipt per number
  serviceWorks(b.service, order.watchKey ?? order.dealKey?.target ?? null, userId); // tells customers waiting to try again
  return { status: 200, body: { transaction: publicTxn(getTxn(txnId)), user: publicUser(getUser(userId)) } };
}

/* ---------------- Bulk buying ---------------- */
/** { service: 'data'|'airtime', numbers: "text", planId? , amount?, pin } → starts a background job. */
router.post('/bulk', buyLimit, requireVerified, async (req, res) => {
  const b = req.body || {};
  if (config.maintenance && req.user.role !== 'admin') throw new HttpError(503, 'We’re doing quick maintenance. Please try again shortly.', { code: 'MAINTENANCE' });
  if (!['data', 'airtime'].includes(b.service)) throw bad('Choose data or airtime.', 'service');
  if (config.services[b.service] === false) throw new HttpError(503, 'This service is temporarily unavailable.', { code: 'SERVICE_OFF' });
  const { numbers, invalid } = parseNumbers(b.numbers);
  if (invalid.length) throw bad(`These don’t look like valid numbers: ${invalid.slice(0, 5).join(', ')}${invalid.length > 5 ? '…' : ''}`, 'numbers');
  if (numbers.length < 2) throw bad('Add at least 2 numbers (use the normal page for one).', 'numbers');
  if (numbers.length > BULK_MAX) throw bad(`Up to ${BULK_MAX} numbers per bulk order.`, 'numbers');
  let spec, title, each;
  if (b.service === 'data') {
    const plan = get('SELECT * FROM plans WHERE id = ? AND active = 1', String(b.planId || ''));
    if (!plan) throw bad('Choose a data plan.', 'plan');
    spec = { planId: plan.id }; title = `${plan.network} ${plan.size} ${plan.type} × ${numbers.length}`;
    each = agentPrice(req.user, 'data', plan.price_kobo, plan.cost_kobo);
  } else {
    const amount = parseAmount(b.amount), min = provider.minAirtime || 50;
    if (!(amount >= min && amount <= 50_000)) throw bad(`Enter an amount between ₦${min} and ₦50,000.`, 'amount');
    if (numbers.some(n => !n.network)) throw bad('We couldn’t tell the network of some numbers. Remove them or buy them one by one.', 'numbers');
    spec = { amount }; title = `Airtime ₦${amount.toLocaleString()} × ${numbers.length}`;
    each = Math.max(...numbers.map(n => airtimeQuote(req.user, n.network, amount).payKobo));
  }
  const totalKobo = each * numbers.length;
  if (getUser(req.user.id).wallet_kobo < totalKobo) throw new HttpError(402, 'Insufficient wallet balance for all the numbers.', { code: 'INSUFFICIENT', extra: { balance: toNaira(getUser(req.user.id).wallet_kobo), total: toNaira(totalKobo) } });
  await checkPin(req.user, b.pin);
  const id = createJob(req.user.id, { service: b.service, title, spec, numbers });
  processJobs(performPurchase).catch(err => console.error('[bulk]', err.message));
  res.status(201).json({ job: publicJob(get('SELECT * FROM bulk_jobs WHERE id = ?', id)) });
});
router.get('/bulk', (req, res) => res.json({ jobs: all('SELECT * FROM bulk_jobs WHERE user_id = ? ORDER BY created_at DESC LIMIT 10', req.user.id).map(j => ({ ...publicJob(j), items: undefined })) }));
router.get('/bulk/:id', (req, res) => {
  const j = get('SELECT * FROM bulk_jobs WHERE id = ? AND user_id = ?', req.params.id, req.user.id);
  if (!j) throw new HttpError(404, 'Bulk order not found.');
  res.json({ job: publicJob(j) });
});

/* ---------------- Auto top-ups ---------------- */
router.get('/schedules', (req, res) => res.json({ schedules: listSchedules(req.user.id) }));
router.patch('/schedules/:id', (req, res) => {
  const status = req.body?.status;
  if (!['active', 'paused'].includes(status)) throw bad('Choose active or paused.', 'status');
  run(`UPDATE schedules SET status = ?, failures = CASE WHEN ? = 'active' THEN 0 ELSE failures END,
       next_run_at = CASE WHEN ? = 'active' AND next_run_at < ? THEN ? ELSE next_run_at END
       WHERE id = ? AND user_id = ? AND status <> 'deleted'`, status, status, status, now(), new Date(Date.now() + 5 * 60_000).toISOString(), req.params.id, req.user.id);
  res.json({ schedules: listSchedules(req.user.id) });
});
router.delete('/schedules/:id', (req, res) => {
  run(`UPDATE schedules SET status = 'deleted' WHERE id = ? AND user_id = ?`, req.params.id, req.user.id);
  res.json({ schedules: listSchedules(req.user.id) });
});

/** The order's price for checkout previews: same pricing as the order builders, without the meter/smartcard lookups. */
function quoteFor(user, b) {
  let q = null;
  if (b.service === 'data') {
    const plan = get('SELECT * FROM plans WHERE id = ? AND active = 1', String(b.planId || ''));
    if (plan) q = { target: plan.network, planId: plan.id, amountKobo: agentPrice(user, 'data', plan.price_kobo, plan.cost_kobo), costKobo: plan.cost_kobo ?? null };
  } else if (b.service === 'airtime') {
    const amount = parseAmount(b.amount);
    if (NETWORKS[b.network] && amount > 0) { const a = airtimeQuote(user, b.network, amount); q = { target: b.network, amountKobo: a.payKobo, costKobo: a.costKobo }; }
  } else if (b.service === 'electricity') {
    const amount = parseAmount(b.amount);
    if (DISCOS.some(d => d.id === b.disco) && amount > 0) q = { target: b.disco, amountKobo: toKobo(amount), feeKobo: electricityFeeKobo(user), costKobo: toKobo(amount) };
  } else if (b.service === 'cable') {
    const pkg = CABLE[b.provider]?.find(p => p[0] === b.package);
    if (pkg) q = { target: b.provider, amountKobo: agentPrice(user, 'cable', toKobo(pkg[1]), cableCostKobo(b.provider, pkg[2])), feeKobo: toKobo(config.fees.cableFee), costKobo: (pkg[2] && get('SELECT cost_kobo FROM cable_packages WHERE provider = ? AND code = ?', b.provider, pkg[2])?.cost_kobo) ?? null };
  } else if (b.service === 'exam') {
    const exam = EXAMS.find(x => x.id === b.exam), quantity = parseInt(b.quantity, 10) || 1;
    if (exam) q = { target: exam.id, amountKobo: agentPrice(user, 'exam', toKobo(exam.price), (config.examCosts?.[exam.id] || 0) * 100 || null) * quantity, costKobo: config.examCosts?.[exam.id] ? toKobo(config.examCosts[exam.id]) * quantity : null };
  }
  return q;
}
/** Preview today's deal at checkout. */
router.post('/deal/check', verifyLimit, async (req, res) => {
  const b = req.body || {}, q = await dealQuote(req.user, b);
  const d = q ? findDeal({ userId: req.user.id, service: b.service, ...q }) : null;
  res.json({ deal: d ? { id: d.id, title: d.title, discount: toNaira(d.discountKobo) } : null });
});
/** Preview how many check-in points this order can use (after any deal). */
router.post('/points/check', verifyLimit, async (req, res) => {
  const b = req.body || {}, q = await dealQuote(req.user, b);
  if (!q) return res.json({ points: null });
  const d = findDeal({ userId: req.user.id, service: b.service, ...q });
  // With a promo code applied (promos and deals don't mix), points come after the promo, as in the real order.
  let pr = null;
  if (b.promoCode && !d) { try { pr = promoDiscount(b.promoCode, { userId: req.user.id, service: b.service, amountKobo: q.amountKobo, feeKobo: q.feeKobo || 0, costKobo: q.costKobo ?? null }); } catch { pr = null; } }
  const p = pointsDiscount(req.user, { amountKobo: q.amountKobo - (d?.discountKobo || 0) - (pr?.discountKobo || 0), feeKobo: q.feeKobo || 0, costKobo: q.costKobo ?? null });
  res.json({ points: p ? { points: p.points, discount: toNaira(p.discountKobo) } : null });
});

/** Price, fee and cost of an order for the promo preview, without calling any provider (no account checks).
 *  The same numbers the real order uses, so the preview shows the discount the customer will really get. */
function promoQuote(user, b) {
  const q = quoteFor(user, b);
  if (q) return q;
  if (b.service === 'recharge') { const o = builders.recharge(b); return { amountKobo: o.amountKobo, feeKobo: 0, costKobo: o.costKobo ?? null }; }
  if (b.service === 'betting') {
    const co = bettingCompany(String(b.company || '')), amount = parseAmount(b.amount);
    return co && amount > 0 ? { amountKobo: toKobo(amount), feeKobo: toKobo(Number(config.fees.bettingFee) || 0), costKobo: Math.round(toKobo(amount) * (co.rate || 1)) } : null;
  }
  if (b.service === 'internet') {
    const cat = smileCatalog();
    if (String(b.plan || '') === 'airtime') { const a = cat.airtime, amount = parseAmount(b.amount); return a && amount > 0 ? { amountKobo: toKobo(amount), feeKobo: 0, costKobo: Math.round(toKobo(amount) * (1 - (a.rate || 0))) } : null; }
    const p = smilePlan(b.plan); if (!p) return null;
    const costKobo = toKobo(p.cost); return { amountKobo: agentPrice(user, 'internet', toKobo(p.price), costKobo), feeKobo: 0, costKobo };
  }
  return null;
}
/** Price, fee, cost and deal target of any order for the checkout previews (deals, promo codes, points).
 *  Uses the same pricing as the real order. Social Boost, virtual numbers, Buy accounts and Bulk SMS are priced by
 *  their order builders (live supplier prices); bills that need an account check skip that check here. */
const BUILDER_QUOTE = ['sms', 'boost', 'otp', 'accounts', 'games', 'giftcards'];
/** A game top-up or gift card order (priced from Gsubz's live product list). */
async function shopOrder(kind, b) {
  if (!shopOn(kind)) throw new HttpError(503, `${KINDS[kind].label}s are not available right now.`, { code: 'SERVICE_OFF' });
  const { item, line, product } = await findProduct(kind, b.itemId, b.productID);
  if (product.inStock === false) throw bad('That item is out of stock right now. Please choose another.', 'productID');
  const values = requirementValues(line, b.fields || {});
  const fields = [[kind === 'games' ? 'Game' : 'Gift card', item.name], ['Item', product.name.slice(0, 90)]];
  if (line.name && item.lines.length > 1) fields.push(['Region', line.region || line.name]);
  for (const q of line.requirements) if (values[q.field]) fields.push([q.label.slice(0, 40), values[q.field]]);
  return {
    dealKey: { target: null },
    title: `${item.name} · ${product.name}`.slice(0, 80), amountKobo: product.price * 100, feeKobo: 0,
    fields, again: `app/${kind}?id=${item.id}`, costKobo: product.costKobo,
    fulfil: async ref => {
      run(`INSERT INTO provider_orders (ref, provider, provider_ref, created_at) VALUES (?,?,NULL,?) ON CONFLICT(ref) DO UPDATE SET provider = excluded.provider`, ref, `gsubz-${kind}`, now());
      const r = await shopBuy(kind, { productId: product.id, values, ref });
      return { providerRef: r.providerRef, cost: r.cost, secret: r.secret || undefined, fields: r.playerName ? [['Player', r.playerName]] : undefined };
    },
  };
}
async function dealQuote(user, b) {
  const q = quoteFor(user, b);
  if (q) return q;
  if (BUILDER_QUOTE.includes(b.service)) {
    try { const o = await builders[b.service](b, user); return { target: o.dealKey?.target ?? null, amountKobo: o.amountKobo, feeKobo: o.feeKobo || 0, costKobo: o.costKobo ?? null }; } catch { return null; }
  }
  let p = null; try { p = promoQuote(user, b); } catch { p = null; }
  if (!p) return null;
  const target = b.service === 'betting' ? String(b.company || '') : b.service === 'recharge' ? String(b.network || '') : null;
  return { target, ...p };
}
/** Preview a promo code at checkout: { promoCode, service, ...the order } (older apps: { code, service, amount }). */
router.post('/promo/check', verifyLimit, async (req, res) => {
  const b = req.body || {};
  // The app sends the whole order (as for deals and points), so the preview knows the real price and cost.
  let q = null; try { q = await dealQuote(req.user, b); } catch { q = null; }
  const amountKobo = q?.amountKobo ?? Math.round(Number(b.orderAmount ?? b.amount) * 100);
  if (!(amountKobo > 0)) throw bad('Enter the order amount.', 'amount');
  const p = promoDiscount(b.promoCode ?? b.code, { userId: req.user.id, service: String(b.service || ''), amountKobo, feeKobo: q?.feeKobo || 0, costKobo: q?.costKobo ?? null });
  if (!p) throw bad('Enter a promo code.', 'promo');
  res.json({ code: p.code, discount: toNaira(p.discountKobo), label: p.label });
});

router.post('/purchase', buyLimit, requireVerified, async (req, res) => {
  const repeat = req.body?.repeat;
  if (repeat && (!['weekly', 'monthly'].includes(repeat) || !REPEATABLE.includes(req.body?.service))) throw bad('Only data, airtime, cable TV and electricity can repeat automatically.', 'repeat');
  // "10GB (5GB × 2)": two bundles of the same data plan, one PIN confirmation. They are two normal orders, each with
  // its own receipt, checks and refund. No deal, promo code, points or repeat (those are for single orders).
  const times = req.body?.times == null ? 1 : Number(req.body.times);
  if (times !== 1) {
    if (times !== 2 || req.body?.service !== 'data') throw bad('Only a data plan can be bought as two bundles.', 'times');
    if (repeat) throw bad('Two-bundle orders can’t repeat automatically.', 'repeat');
    const b = { ...req.body, times: undefined, promo: null, dealId: null, usePoints: false };
    const first = await performPurchase(req.user, b);
    if (first.status !== 200 && first.status !== 202) return res.status(first.status).json(first.body);
    let second;
    try { second = await performPurchase(getUser(req.user.id), b, { pinChecked: true }); } catch (err) { second = { status: err.status || 500, body: { error: err.message } }; }
    const ok = second.status === 200 || second.status === 202;
    return res.status(first.status).json({
      ...first.body, user: second.body?.user || first.body.user,
      more: second.body?.transaction ? [second.body.transaction] : [],
      // A failed second order was refunded already (its message says so); one that never started cost nothing.
      ...(ok ? {} : { moreError: `Only one bundle was bought. The second: ${second.body?.error || 'please try again'}${second.body?.transaction ? '' : ' You weren’t charged for it.'}` }),
    });
  }
  const r = await performPurchase(req.user, req.body, { deals: true });
  if (repeat && (r.status === 200 || r.status === 202) && r.body.transaction) {
    try {
      const t = get('SELECT * FROM transactions WHERE ref = ?', r.body.transaction.ref);
      createSchedule(req.user.id, req.body, t, repeat);
      r.body.schedule = { every: repeat };
    } catch (err) { r.body.scheduleError = err.message; }
  }
  res.status(r.status).json(r.body);
});

export { builders };

/**
 * "Others pay → agents pay" examples for the agent package, from today's real prices (the same rules checkout uses,
 * so an agent never pays below cost + ₦1). Only rows where the agent price is really lower. [{ label, normal, agent }] (₦).
 */
export function agentExamples() {
  const agent = { tier: 'agent' }, out = [];
  const add = (label, normalKobo, agentKobo) => { if (agentKobo < normalKobo) out.push({ label, normal: normalKobo / 100, agent: agentKobo / 100 }); };
  for (const network of ['MTN', 'Airtel', 'Glo', '9mobile']) {
    const p = all(`SELECT * FROM plans WHERE network = ? AND active = 1 AND size IN ('1GB', '1.0GB') ORDER BY price_kobo`, network)
      .find(x => (validityDays(x.validity) ?? 0) >= 28 && (validityDays(x.validity) ?? 99) <= 31);
    if (p) add(`${network} 1GB data (30 days)`, p.price_kobo, agentPrice(agent, 'data', p.price_kobo, p.cost_kobo ?? null));
  }
  try { add('MTN airtime ₦1,000', airtimeQuote(null, 'MTN', 1000).payKobo, airtimeQuote(agent, 'MTN', 1000).payKobo); } catch { /* airtime off */ }
  const gotv = CABLE.GOtv?.[0];
  if (gotv) add(`GOtv ${gotv[0]} (1 month)`, toKobo(gotv[1]), agentPrice(agent, 'cable', toKobo(gotv[1]), cableCostKobo('GOtv', gotv[2])));
  const waec = EXAMS.find(e => e.id === 'waec');
  if (waec) add('WAEC PIN', toKobo(waec.price), agentPrice(agent, 'exam', toKobo(waec.price), (config.examCosts?.waec || 0) * 100 || null));
  add('Electricity service fee', electricityFeeKobo(null), electricityFeeKobo(agent));
  return out;
}
export default router;
