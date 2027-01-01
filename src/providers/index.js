import config from '../config.js';
import mock from './mock.js';
import template from './template.js';
import clubkonnect, { checkParts } from './clubkonnect.js';
import { hmAirtimeOn, hmBuyAirtime, hmAirtimeStatus, gsAirtimeOn, gsBuyAirtime } from './airtimeBackup.js';
import { hmBillsOn, hmPayElectricity, hmPayCable, hmBuyExamPins, hmBillStatus, hmVerifyMeter, hmVerifyIuc } from './husmodataBills.js';
import { gsubzBillsOn, gsPayElectricity, gsPayCable, gsBuyExamPins, gsBillStatus, gsVerify, GS_DISCO, GS_CABLE } from './gsubzBills.js';
import pairgate, { pairgateReady } from './pairgate.js';
import { all, get, run } from '../db.js';
import { now } from '../util.js';
import { tgAlert } from '../telegram.js';
import { ProviderError } from '../util.js';
import { husmodataOn, husmodataBuyData, husmodataStatus, husmodataFind, husmodataBalance } from './husmodata.js';
import { anOn, anBuyData, anStatus } from './airtimenigeria.js';
import { gsubzOn, gsubzBuyData, gsubzStatus, gsubzBalance } from './gsubz.js';
import { datagiftOn, datagiftBuyData, datagiftStatus, datagiftFind, datagiftBalance } from './datagift.js';
import { walletNaira, walletSpent, forgetWallet } from './wallets.js';
import { syncHusmodata } from './husmodataSync.js';
import { vtuagentOn, vtuagentBuyData, vtuagentStatus, vtuagentBalance } from './vtuagent.js';

// Husmodata says a linked plan ID "is not valid" (it changed or removed the plan since the morning sync): that ID is
// skipped for 3 hours, and Husmodata's plan list is loaded again now (at most once an hour) so the link is put right.
const HM_BAD_PLAN = /plan\s*(id)?\s*(is\s*)?(not\s*valid|invalid|does\s*not\s*exist|not\s*found|not\s*available)|invalid\s*plan/i;
const hmBadPlans = new Map(); // Husmodata plan id → skip until (ms)
let hmResyncAt = 0;
export function hmPlanRefused(plan, message) {
  if (!plan?.hmPlanId || !HM_BAD_PLAN.test(String(message || ''))) return false;
  hmBadPlans.set(String(plan.hmPlanId), Date.now() + 3 * 3600_000);
  if (Date.now() - hmResyncAt > 3600_000) {
    hmResyncAt = Date.now();
    syncHusmodata().then(s => {
      console.warn(`[husmodata] plan list reloaded after a refused plan ID: ${s.linked ?? 0} relinked, ${s.unlinked ?? 0} unlinked.`);
      tgAlert('failedOrders', '🔄 Husmodata changed its plans: reloaded', [`Husmodata refused plan ID ${plan.hmPlanId} (${String(message).slice(0, 100)}).`, `Its plan list was loaded again: ${s.linked ?? 0} plans relinked, ${s.unlinked ?? 0} unlinked. That ID is skipped for 3 hours.`], 'admin/plans');
    }).catch(err => console.error('[husmodata] reload after a refused plan ID failed:', err.message));
  }
  return true;
}
export const resetHmBadPlans = () => { hmBadPlans.clear(); hmResyncAt = 0; };
const hmPlanOk = plan => !(hmBadPlans.get(String(plan.hmPlanId)) > Date.now());

const lowWalletNoticed = new Map(); // supplier -> when the owner was last told its wallet is too low for orders
// A supplier refusing because its wallet (our money with them) is empty, not because of the number or the plan.
const NO_FUNDS = /insufficient\s*(fund|bal)|low\s*(wallet\s*)?balance|not\s*enough\s*(fund|bal|money)|wallet\s*(is\s*)?(too\s*)?low|top\s*up\s*your\s*(wallet|account)/i;
function lowWalletAlert(s, bal, network, plan) {
  if (Date.now() - (lowWalletNoticed.get(s.who) || 0) < 30 * 60_000) return;
  lowWalletNoticed.set(s.who, Date.now());
  tgAlert('lowBalance', `💳 ${s.name} wallet is too low for orders: ${bal}`, [`Data orders it would deliver go to the next supplier (or ClubKonnect) until you top it up, even at a small loss (up to ₦${config.lowWalletMaxLoss || 0}, Admin › Settings).`, `Last one: ${network} ${plan.size}${s.cost != null ? ` (₦${s.cost / 100})` : ''}.`], 'admin/money');
}

const providers = { mock, template, clubkonnect };

const base = providers[config.provider];
if (!base) throw new Error(`Unknown VTU_PROVIDER "${config.provider}". Available: ${Object.keys(providers).join(', ')}`);

/** Pairgate sells the small airtime top-ups (switched on and has a key). */
export const pairgateAirtime = () => config.pairgate.enabled && pairgateReady();
/** Pairgate handles data for this network (switched on, has a key, network chosen). */
export const pairgateFor = network => config.pairgate.enabled && pairgateReady() && config.pairgate.networks.includes(network);
const remember = (ref, who, providerRef) => run(
  `INSERT INTO provider_orders (ref, provider, provider_ref, created_at) VALUES (?,?,?,?)
   ON CONFLICT(ref) DO UPDATE SET provider = excluded.provider, provider_ref = COALESCE(excluded.provider_ref, provider_orders.provider_ref)`,
  ref, who, providerRef ? String(providerRef) : null, now());

/**
 * Suppliers being slow on this network right now: a data order sent to them in the last 2 hours is still pending
 * after 10 minutes. New orders on that network try the other suppliers first (each only at a cost the customer's
 * price covers), so one slow supplier doesn't keep collecting orders that hang.
 */
export function slowSuppliers(network) {
  const t = Date.now();
  return new Set(all(`SELECT DISTINCT p.provider FROM transactions t JOIN provider_orders p ON p.ref = t.ref
    WHERE t.service = 'data' AND t.direction = 'debit' AND t.status = 'pending' AND t.created_at >= ? AND t.created_at <= ? AND t.fields LIKE ?`,
  new Date(t - 2 * 3600_000).toISOString(), new Date(t - 10 * 60_000).toISOString(), `%["Network","${network}"]%`).map(r => r.provider));
}
const slowNoticed = new Map(); // network:supplier → when the owner was last told (at most every 30 minutes)

// The main provider, with data orders sent to the cheapest linked supplier first (Husmodata or Pairgate), the other one
// and then ClubKonnect as backups — a backup only when it costs no more than the customer paid.
// Object.create keeps the main provider's methods and `this` (e.g. ClubKonnect's airtimeCashback) unchanged.
/**
 * An order at a supplier on Husmodata's website script (Datagift): by its id, or, when it never gave us one, found in
 * its order history by phone number and time. Not in the history 30 minutes later: it never took the order (refund).
 */
async function scriptOrder(row, ref, { name, status, find }) {
  if (row.provider_ref) return status(row.provider_ref);
  const t = get('SELECT created_at, fields FROM transactions WHERE ref = ?', ref);
  const phoneOf = fields => { try { return (JSON.parse(fields || '[]').find(x => x[0] === 'Phone number') || [])[1]; } catch { return null; } };
  const phone = phoneOf(t?.fields);
  if (!t || !phone) return { state: 'waiting', reason: `${name} order without a reference: check it on ${name}` };
  const taken = new Set(all('SELECT provider_ref FROM provider_orders WHERE provider = ? AND provider_ref IS NOT NULL', row.provider).map(r => r.provider_ref));
  const rivals = all(`SELECT t.created_at, t.fields FROM provider_orders p JOIN transactions t ON t.ref = p.ref
      WHERE p.provider = ? AND p.provider_ref IS NULL AND t.status = 'pending' AND p.ref <> ?`, row.provider, ref)
    .filter(x => phoneOf(x.fields) === phone).map(x => Date.parse(x.created_at));
  const f = await find(phone, t.created_at, taken, rivals);
  if (f.providerRef) run('UPDATE provider_orders SET provider_ref = ? WHERE ref = ?', f.providerRef, ref);
  if (f.state === 'missing') {
    return Date.now() - Date.parse(t.created_at) > 30 * 60_000
      ? { state: 'failed', reason: `${name} never received this order (not in its history)` }
      : { state: 'waiting', reason: `${name}: not in its history yet` };
  }
  return f;
}

/**
 * A bill (electricity, cable, WAEC) through the main provider; if it clearly refuses (nothing bought: empty wallet,
 * service down), through the backups in turn (Gsubz, then Husmodata). Each backup is marked as the order's supplier
 * before it is sent, so a lost answer is looked up there, never refunded on an earlier refusal. A backup that clearly
 * refuses (or can't sell it at the price paid) hands on to the next; every one refusing: the customer is refunded with
 * ClubKonnect's reason. A backup with no clear answer stops the chain (the order stays pending with it).
 */
async function billWithBackup(ref, what, primary, backups, mainName = 'ClubKonnect') {
  try { return await primary(); } catch (err) {
    if (!err?.definite) throw err;
    for (const b of backups.filter(x => x.on())) {
      remember(ref, b.who, null);
      try {
        const r = await b.run();
        remember(ref, b.who, r.providerRef);
        tgAlert('failedOrders', `🔁 ${what} delivered by ${b.name} (backup)`, [`Ref ${ref}`, `${mainName} refused: ${String(err.message).slice(0, 120)}`, `Top up ${mainName} if its wallet is low.`], 'admin/transactions');
        return r;
      } catch (e2) {
        if (e2?.definite) { run('DELETE FROM provider_orders WHERE ref = ? AND provider = ?', ref, b.who); if (!e2.skip) console.warn(`[${b.who} bills]`, e2.message); continue; }
        remember(ref, b.who, e2?.providerRef);
        throw e2;
      }
    }
    throw err;
  }
}
const billBackups = (gs, hm) => [{ who: 'gsubz', name: 'Gsubz', on: gsubzBillsOn, run: gs }, { who: 'husmodata', name: 'Husmodata', on: hmBillsOn, run: hm }];

const routes = {
  payElectricity: { enumerable: true, writable: true, configurable: true, value: async function payElectricity(args) {
    return billWithBackup(args.ref, 'Electricity', () => base.payElectricity.call(this, args), billBackups(() => gsPayElectricity(args), () => hmPayElectricity(args)));
  } },
  payCable: { enumerable: true, writable: true, configurable: true, value: async function payCable(args) {
    return billWithBackup(args.ref, `${args.provider} ${args.packageName}`, () => base.payCable.call(this, args), billBackups(() => gsPayCable(args), () => hmPayCable(args)));
  } },
  buyExamPins: { enumerable: true, writable: true, configurable: true, value: async function buyExamPins(args) {
    return billWithBackup(args.ref, `${args.exam.short} PIN`, () => base.buyExamPins.call(this, args), billBackups(() => gsBuyExamPins(args), () => hmBuyExamPins(args)));
  } },
  // Meter / smartcard check: ClubKonnect can't be reached → ask Gsubz, so a customer can still pay.
  verifyMeter: { enumerable: true, writable: true, configurable: true, value: async function verifyMeter(args) {
    try { return await base.verifyMeter.call(this, args); } catch (err) {
      if (err?.status !== 503) throw err;
      const v = (gsubzBillsOn() && GS_DISCO[args.disco] ? await gsVerify(GS_DISCO[args.disco], args.meter, args.type === 'postpaid' ? 'postpaid' : 'prepaid').catch(() => null) : null)
        || (hmBillsOn() ? await hmVerifyMeter(args.disco, args.meter, args.type).catch(() => null) : null);
      if (!v) throw err;
      return v;
    }
  } },
  verifySmartcard: { enumerable: true, writable: true, configurable: true, value: async function verifySmartcard(args) {
    try { return await base.verifySmartcard.call(this, args); } catch (err) {
      if (err?.status !== 503) throw err;
      const v = (gsubzBillsOn() && GS_CABLE[args.provider] ? await gsVerify(GS_CABLE[args.provider], args.iuc).catch(() => null) : null)
        || (hmBillsOn() ? await hmVerifyIuc(args.provider, args.iuc).catch(() => null) : null);
      if (!v) throw err;
      return { name: v.name, currentPackage: args.packages?.[0]?.[0] || '', dueDate: null };
    }
  } },
  buyData: { enumerable: true, writable: true, configurable: true, value: async function buyData(args) {
    const { network, plan, ref } = args;
    // The suppliers that sell this plan, cheapest first. Husmodata wins a tie (it's usually the cheaper one).
    const paid = plan.paidKobo;
    const room = Math.round((config.backupMaxLoss || 0) * 100); // a backup may cost up to this much more than paid (kobo)
    // The cheapest supplier refused or is out of money (or this is a same-size rescue plan): the order must still go
    // through, so a backup may cost more, up to the owner's "save the order" limit. A refused order costs nothing, so
    // trying more suppliers is free; only a delivery can cost more.
    const lowRoom = Math.max(room, Math.round((config.lowWalletMaxLoss || 0) * 100));
    let lowWallet = !!plan.rescue;
    const roomNow = () => (lowWallet ? lowRoom : room);
    const chain = [];
    if (husmodataOn() && plan.hmPlanId && plan.hmNetwork && hmPlanOk(plan)) chain.push({ who: 'husmodata', name: 'Husmodata', cost: plan.hmCostKobo ?? null, wallet: husmodataBalance, buy: () => husmodataBuyData(args) });
    if (pairgateFor(network) && plan.pgPlanId) chain.push({ who: 'pairgate', name: 'Pairgate', cost: plan.pgCostKobo ?? null, buy: () => pairgate.buyData(args) });
    if (gsubzOn() && plan.gsService && plan.gsPlan) chain.push({ who: 'gsubz', name: 'Gsubz', cost: plan.gsCostKobo ?? null, wallet: gsubzBalance, buy: () => gsubzBuyData(args) });
    if (datagiftOn() && plan.dgPlanId && plan.dgNetwork) chain.push({ who: 'datagift', name: 'Datagift', cost: plan.dgCostKobo ?? null, wallet: datagiftBalance, buy: () => datagiftBuyData(args) });
    if (vtuagentOn() && plan.vaPlanId) chain.push({ who: 'vtuagent', name: 'VTUAgent', cost: plan.vaCostKobo ?? null, wallet: vtuagentBalance, buy: () => vtuagentBuyData(args) });
    if (anOn() && plan.anCode) chain.push({ who: 'airtimenigeria', name: 'AirtimeNigeria', cost: plan.anCostKobo ?? null, buy: () => anBuyData({ ...args, roomKobo: roomNow() }) });
    // On a tie: Gsubz (orders can be looked up by our own reference), Husmodata, Pairgate, Datagift, then AirtimeNigeria
    // (it has no status lookup, so it's only first when cheaper).
    const rank = { gsubz: 0, husmodata: 1, pairgate: 2, datagift: 3, vtuagent: 4, airtimenigeria: 5 };
    chain.sort((a, b) => (a.cost ?? 1e12) - (b.cost ?? 1e12) || rank[a.who] - rank[b.who]);
    const cheapest = chain[0];
    // A supplier with orders hanging on this network goes last (it is still used if no one else can take the order).
    if (chain.length > 1) {
      const slow = slowSuppliers(network);
      const fast = chain.filter(s => !slow.has(s.who) && (s === cheapest || (s.cost != null && paid != null && s.cost <= paid + room)));
      if (slow.size && fast.length && slow.has(cheapest.who)) {
        chain.splice(0, chain.length, ...fast, ...chain.filter(s => !fast.includes(s)));
        const key = `${network}:${cheapest.who}`;
        console.warn(`[data] ${ref}: ${cheapest.name} has ${network} orders hanging; trying ${chain[0].name} first.`);
        if (!(Date.now() - (slowNoticed.get(key) || 0) < 30 * 60_000)) {
          slowNoticed.set(key, Date.now());
          tgAlert('failedOrders', `🐢 ${cheapest.name} is slow on ${network} data`, [`An order sent to it is still pending after 10 minutes, so new ${network} data orders go to ${chain[0].name} first for now.`, 'This stops by itself once its pending orders are delivered or refunded.'], 'admin/transactions');
        }
      }
    }
    let lastErr = null, lastWho = null;
    for (const [i, s] of chain.entries()) {
      // A backup is used only if it costs no more than the customer paid plus the small loss allowed (Admin › Store switches).
      if ((s !== cheapest || plan.rescue) && (s.cost == null || paid == null || s.cost > paid + roomNow())) {
        console.warn(`[data] ${ref}: not sent to ${s.name}: it costs ₦${(s.cost ?? 0) / 100} there, the customer paid ₦${(paid ?? 0) / 100} (backup allowed up to ₦${roomNow() / 100} more).`);
        continue;
      }
      // Its wallet can't pay for this order: skip it (nothing is sent), so the next supplier delivers it straight away.
      if (s.wallet && s.cost != null) {
        const bal = await walletNaira(s.who, s.wallet);
        if (bal != null && Math.round(bal * 100) < s.cost) {
          console.warn(`[data] ${ref}: not sent to ${s.name}: its wallet has ₦${bal}, this order costs ₦${s.cost / 100} there.`);
          lastErr = new ProviderError(`${s.name} wallet is too low (₦${bal}) for this order (₦${s.cost / 100}).`, { definite: true });
          lastErr.skipped = true; // nothing was sent to it (the low-wallet alert below says why, once per 30 minutes)
          lastWho = s; lowWallet = true;
          lowWalletAlert(s, `₦${Number(bal).toLocaleString('en-NG')}`, network, plan);
          continue;
        }
      }
      try {
        const r = await s.buy();
        remember(ref, s.who, r.providerRef);
        walletSpent(s.who, Number(r.cost) > 0 ? Math.round(Number(r.cost) * 100) : s.cost);
        const real = Number(r.cost) > 0 ? Math.round(Number(r.cost) * 100) : null; // what the supplier really charged
        if (i === 0 && real != null && paid != null && real > paid) tgAlert('failedOrders', `💸 ${s.name} charged more than the customer paid`, [`${network} ${plan.size} · Ref ${ref}`, `Small loss: ₦${(real - paid) / 100} (its price went up; the customer still got their data). Sync plans to update prices.`], 'admin/plans');
        if (lastWho && lastErr?.skipped && s.cost != null && paid != null && s.cost > paid) tgAlert('lowBalance', `↪️ ${lastWho.name} wallet is low; ${s.name} delivered a data order instead`, [`${network} ${plan.size} · Ref ${ref}`, `Small loss: ₦${(s.cost - paid) / 100} (the customer still got their data). Top up ${lastWho.name} to stop the loss.`], 'admin/money');
        if (lastWho && !lastErr?.skipped) tgAlert('failedOrders', `↪️ ${lastWho.name} refused a data order; ${s.name} delivered it instead`, [`${network} ${plan.size} · Ref ${ref}`, String(lastErr?.message).slice(0, 160), ...(s.cost > paid ? [`Small loss: ₦${(s.cost - paid) / 100} (the customer still got their data)`] : [])], 'admin/plans');
        return r;
      } catch (err) {
        forgetWallet(s.who); // read its wallet again for the next order
        if (err?.definite !== true) {
          // Unknown outcome: this supplier may still deliver it. Never send the same order anywhere else.
          remember(ref, s.who, err?.providerRef);
          if (Number(err?.cost) > 0) run('UPDATE transactions SET cost_kobo = ? WHERE ref = ? AND cost_kobo IS NULL', Math.round(Number(err.cost) * 100), ref);
          throw err;
        }
        console.warn(`[${s.who}] ${ref} refused (${err.message}).`);
        if (s.who === 'husmodata') hmPlanRefused(plan, err.message);
        lastErr = err; lastWho = s; lowWallet = true;
        if (NO_FUNDS.test(String(err.message || ''))) { lowWallet = true; lastErr.skipped = true; lowWalletAlert(s, 'not enough for orders', network, plan); }
      }
    }
    if (!chain.length) {
      if (plan.rescue && !(plan.code && plan.ckCostKobo != null && paid != null && plan.ckCostKobo <= paid + lowRoom)) throw new ProviderError('No supplier can deliver this plan for the price paid.', { definite: true });
      return base.buyData.call(this, args);
    }
    // Every linked supplier clearly refused: nothing was bought anywhere, so try the main provider (ClubKonnect), but
    // only if it sells the same plan for no more than the customer paid. Otherwise it's a failed order (refunded).
    const ckCost = plan.ckCostKobo;
    if (!lastErr || !plan.code || (ckCost != null && paid != null && ckCost > paid + roomNow())) {
      remember(ref, (lastWho || chain[0]).who, lastErr?.providerRef);
      if (plan.code && lastErr) console.warn(`[data] ${ref} not sent to ${base.name}: it costs ₦${ckCost / 100} there, the customer paid ₦${paid / 100}.`);
      throw lastErr || new ProviderError('No supplier can deliver this plan for the price paid. You were not charged.', { definite: true });
    }
    console.warn(`[data] ${ref} refused by ${lastWho.name} (${lastErr.message}); sending it to ${base.name} instead.`);
    if (!lastErr.skipped) tgAlert('failedOrders', `↪️ ${lastWho.name} refused a data order; ${base.name} delivered it instead`, [`${network} ${plan.size} · Ref ${ref}`, String(lastErr.message).slice(0, 160), ...(ckCost != null && paid != null && ckCost > paid ? [`Small loss: ₦${(ckCost - paid) / 100} (the customer still got their data)`] : [])], 'admin/plans');
    return base.buyData.call(this, args);
  } },

  // Small airtime (below the main provider's minimum, e.g. ClubKonnect's ₦100) goes to Pairgate, which sells from ₦50.
  // ₦100 and up stays on the main provider: its airtime discount is bigger (ClubKonnect 3/8/3/7% vs Pairgate
  // 2/4/2/4% on MTN/Glo/Airtel/9mobile). Backups when the main one clearly refuses: Husmodata, then Gsubz (₦100+),
  // each only at a cost no more than the customer paid (see airtimeBackup.js).
  buyAirtime: { enumerable: true, writable: true, configurable: true, value: async function buyAirtime(args) {
    const { amount, ref, network } = args;
    const backups = [{ who: 'husmodata', name: 'Husmodata', on: hmAirtimeOn, run: () => hmBuyAirtime(args) }, { who: 'gsubz', name: 'Gsubz', on: gsAirtimeOn, run: () => gsBuyAirtime(args) }];
    const what = `${network} airtime ₦${Number(amount).toLocaleString('en-NG')}`;
    if (pairgateAirtime() && Number(amount) < (base.minAirtime || 0)) {
      return billWithBackup(ref, what, async () => {
        try { const r = await pairgate.buyAirtime(args); remember(ref, 'pairgate', r.providerRef); return r; }
        catch (err) { if (err?.definite) run(`DELETE FROM provider_orders WHERE ref = ? AND provider = 'pairgate'`, ref); else remember(ref, 'pairgate', err?.providerRef); throw err; }
      }, backups, 'Pairgate');
    }
    return billWithBackup(ref, what, () => base.buyAirtime.call(this, args), backups);
  } },

  checkOrder: { enumerable: true, writable: true, configurable: true, value: async function checkOrder(ref, opts) {
    const row = get('SELECT provider, provider_ref FROM provider_orders WHERE ref = ?', ref);
    if (row?.provider === 'pairgate') {
      // Without Pairgate's reference we can't look it up: leave it for an admin (it is never refunded blindly).
      if (!row.provider_ref) return { state: 'waiting', reason: 'Pairgate order without a reference: check it on Pairgate' };
      const r = await pairgate.checkOrder(row.provider_ref);
      return r.state === 'notfound' ? { state: 'waiting', reason: r.reason } : r; // Pairgate gave us this reference, so "not found" is not proof of failure
    }
    if (row?.provider === 'airtimenigeria') {
      return anStatus(ref, get('SELECT created_at FROM transactions WHERE ref = ?', ref)?.created_at);
    }
    if (row?.provider === 'gsubz') { // looked up by our own reference
      const svc = get('SELECT service FROM transactions WHERE ref = ?', ref)?.service;
      if (svc === 'electricity' || svc === 'cable' || svc === 'exam') {
        return opts?.parts > 1 ? checkParts({ checkOrder: r => gsBillStatus(r, svc) }, ref, opts.parts) : gsBillStatus(ref, svc);
      }
      return gsubzStatus(ref);
    }
    if (row?.provider === 'gsubz-games' || row?.provider === 'gsubz-giftcards') { const { shopOrderStatus } = await import('../shop.js'); return shopOrderStatus(row.provider.slice(6), ref); }
    if (row?.provider === 'vtuagent') { // looked up by the reference we sent (kept as provider_ref)
      if (!row.provider_ref) return { state: 'waiting', reason: 'VTUAgent order without a reference: check it on VTUAgent' };
      return vtuagentStatus(row.provider_ref, ref);
    }
    if (row?.provider === 'datagift') return scriptOrder(row, ref, { name: 'Datagift', status: datagiftStatus, find: datagiftFind });
    if (row?.provider === 'husmodata') {
      const svc = get('SELECT service FROM transactions WHERE ref = ?', ref)?.service;
      if (svc === 'electricity' || svc === 'cable' || svc === 'exam') return hmBillStatus(row.provider_ref, svc); // one order, by Husmodata's id
      if (svc === 'airtime') return hmAirtimeStatus(row.provider_ref);
      if (!row.provider_ref) {
        // No reference (Husmodata didn't answer): look for the order in Husmodata's history by phone number and time.
        const t = get('SELECT created_at, fields FROM transactions WHERE ref = ?', ref);
        let phone = null; try { phone = (JSON.parse(t?.fields || '[]').find(f => f[0] === 'Phone number') || [])[1]; } catch { /* old row */ }
        if (!t || !phone) return { state: 'waiting', reason: 'Husmodata order without a reference: check it on Husmodata' };
        const taken = new Set(all(`SELECT provider_ref FROM provider_orders WHERE provider = 'husmodata' AND provider_ref IS NOT NULL`).map(r => r.provider_ref));
        const phoneOf = fields => { try { return (JSON.parse(fields || '[]').find(x => x[0] === 'Phone number') || [])[1]; } catch { return null; } };
        const rivals = all(`SELECT t.created_at, t.fields FROM provider_orders p JOIN transactions t ON t.ref = p.ref
            WHERE p.provider = 'husmodata' AND p.provider_ref IS NULL AND t.status = 'pending' AND p.ref <> ?`, ref)
          .filter(x => phoneOf(x.fields) === phone).map(x => Date.parse(x.created_at));
        const f = await husmodataFind(phone, t.created_at, taken, rivals);
        if (f.providerRef) run('UPDATE provider_orders SET provider_ref = ? WHERE ref = ?', f.providerRef, ref);
        // Not in the history 30 minutes later: Husmodata never took the order, so the customer is refunded.
        if (f.state === 'missing') {
          return Date.now() - Date.parse(t.created_at) > 30 * 60_000
            ? { state: 'failed', reason: 'Husmodata never received this order (not in its history)' }
            : { state: 'waiting', reason: 'Husmodata: not in its history yet' };
        }
        return f;
      }
      return husmodataStatus(row.provider_ref);
    }
    return base.checkOrder.call(this, ref, opts);
  } },
};
// Only wrap what the main provider has (the mock provider, for example, has no order check).
for (const k of Object.keys(routes)) if (typeof base[k] !== 'function') delete routes[k];
// The lowest airtime customers can buy: Pairgate's ₦50 while it is on, else the main provider's own minimum.
// The airtime discount of the supplier that will deliver this amount (₦50–₦99 go to Pairgate, which gives less).
// null when that supplier's rates aren't known (e.g. the mock provider).
const smallAirtime = amount => pairgateAirtime() && typeof base.buyAirtime === 'function' && Number(amount) < (base.minAirtime || 0);
// ₦50–₦99 airtime (Pairgate) keeps at least 1% of the face value as profit, since Pairgate's own discount is small.
routes.airtimeMinMargin = { enumerable: true, configurable: true, value: amount => (smallAirtime(amount) ? 0.01 : 0) };
// For the app's price display: below `below`, the discount is at most maxDiscount[network].
routes.airtimeSmallRule = { enumerable: true, configurable: true, value: () => (smallAirtime(0)
  ? { below: base.minAirtime, maxDiscount: Object.fromEntries(Object.entries(pairgate.airtimeCashback).map(([n, c]) => [n, Math.max(0, Math.round((c - 0.01) * 10000) / 10000)])) }
  : null) };
routes.airtimeCashbackFor = { enumerable: true, configurable: true, value: function airtimeCashbackFor(network, amount) {
  const table = smallAirtime(amount) ? pairgate.airtimeCashback : this.airtimeCashback;
  return table ? table[network] || 0 : null;
} };
routes.minAirtime = { enumerable: true, configurable: true, get: () => (pairgateAirtime() && typeof base.buyAirtime === 'function' ? Math.min(base.minAirtime || 50, pairgate.minAirtime) : base.minAirtime) };
const provider = Object.create(base, routes);

export default provider;
