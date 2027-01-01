// ClubKonnect provider: sync, orders (completed / received-then-completed / rejected / still processing),
// background completion of pending orders, tokens and PINs. ClubKonnect itself is faked; no real account is used.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-ck-'));
Object.assign(process.env, {
  DB_FILE: path.join(tmp, 'ck.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'owner@ck.test', BACKUP_KEEP: '0',
  REQUIRE_EMAIL_VERIFICATION: 'true', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '', WELCOME_BONUS: '0',
  VTU_PROVIDER: 'clubkonnect', CLUBKONNECT_USER_ID: 'CKTEST1', CLUBKONNECT_API_KEY: 'test-ck-key', CLUBKONNECT_POLL_MS: '5,5,5',
  GEMINI_API_KEY: '', GROQ_API_KEY: '', ANTHROPIC_API_KEY: '',
});
const realLog = console.log, realErr = console.error;
console.log = (...a) => { if (!String(a[0]).includes('[mail]')) realLog(...a); };
console.error = (...a) => { if (!/^\[(purchase|pending)\]/.test(String(a[0]))) realErr(...a); };

/* ---------- Fake ClubKonnect ---------- */
const realFetch = globalThis.fetch;
const calls = [];
const orders = new Map(); // RequestID -> reply for APIQueryV1
let nextBuy = null;       // (params) => reply for the next purchase call
const PLANS = { MOBILE_NETWORK: {
  MTN: [{ ID: '01', PRODUCT: [
    { PRODUCT_CODE: '4', PRODUCT_ID: '1000', PRODUCT_NAME: '1GB - Weekly (SME Data)', PRODUCT_AMOUNT: '410.00', DATA_TYPE: 'SME' },
    { PRODUCT_CODE: '10', PRODUCT_ID: '1000.00', PRODUCT_NAME: '1GB - Monthly (SME Data)', PRODUCT_AMOUNT: '563.00', DATA_TYPE: 'SME' },
  ] }],
  Airtel: [{ ID: '04', PRODUCT: [{ PRODUCT_CODE: '14', PRODUCT_ID: '499.91', PRODUCT_NAME: '1GB - 1 day (Awoof Data)', PRODUCT_AMOUNT: '499.91', DATA_TYPE: 'DIRECT' }] }],
  m_9mobile: [{ ID: '03', PRODUCT: [{ PRODUCT_CODE: '4', PRODUCT_ID: '500', PRODUCT_NAME: '500 MB - 30 days (SME Data)', PRODUCT_AMOUNT: '246.00', DATA_TYPE: 'SME' }] }],
} };
const CABLE_LIST = { TV_ID: {
  DStv: [{ ID: 'dstv', PRODUCT: [{ PACKAGE_ID: 'dstv-starter36', PACKAGE_NAME: 'Dstv Starter E36 - N6,000', PACKAGE_AMOUNT: '6000.00', PRODUCT_DISCOUNT_AMOUNT: '5940' },
    { PACKAGE_ID: 'dstv-boxoffice', PACKAGE_NAME: 'DSTV Box Office', PACKAGE_AMOUNT: '1200000.00' }] }],
  GOtv: [{ ID: 'gotv', PRODUCT: [{ PACKAGE_ID: 'gotv-easy', PACKAGE_NAME: 'Gotv Easy', PACKAGE_AMOUNT: '4000.00', PRODUCT_DISCOUNT_AMOUNT: '3960' }] }],
  Showmax: [{ ID: 'showmax', PRODUCT: [{ PACKAGE_ID: 'x', PACKAGE_NAME: 'X', PACKAGE_AMOUNT: '100.00' }] }],
} };
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'text/html' } });
globalThis.fetch = async (url, opts) => {
  const u = new URL(String(url));
  if (u.hostname !== 'www.nellobytesystems.com') return realFetch(url, opts);
  const p = Object.fromEntries(u.searchParams);
  const ep = u.pathname.slice(1);
  calls.push({ ep, p });
  if (ep === 'APIDatabundlePlansV2.asp') return json(PLANS);
  if (ep === 'APICableTVPackagesV2.asp') return json(CABLE_LIST);
  if (ep === 'APIWAECPackagesV2.asp') return json({ EXAM_TYPE: [{ PRODUCT_CODE: 'waecdirect', PRODUCT_DESCRIPTION: 'WAEC Result Checker PIN', PRODUCT_AMOUNT: '5350.00' }] });
  if (ep === 'APIJAMBPackagesV2.asp') return json({ EXAM_TYPE: [] });
  if (ep === 'APIEPINDiscountV2.asp') return json({ MOBILE_NETWORK: { MTN: [{ ID: '01', PRODUCT_DISCOUNT_AMOUNT: '0.97', PRODUCT_DISCOUNT: '3%' }], Glo: [{ ID: '02', PRODUCT_DISCOUNT_AMOUNT: '0.98', PRODUCT_DISCOUNT: '2%' }] } });
  if (ep === 'APIWalletBalanceV1.asp') return json({ date: 'x', id: 'CKTEST1', balance: '12,345.50' }); // real replies use thousands commas
  if (ep === 'APIVerifyElectricityV1.asp') return json({ customer_name: p.MeterNo.startsWith('000') ? 'INVALID_METERNO' : 'ADEBAYO OGUNLEYE' });
  if (ep === 'APIVerifyCableTVV1.asp') return json({ customer_name: 'CHIOMA EZE' });
  if (ep === 'APIVerifyBettingV1.asp') return json({ customer_name: p.CustomerID === '999' ? 'Error, Invalid Customer ID' : 'BALOGUN SUNDAY (BKwise)' });
  if (ep === 'APIBettingCompaniesV2.asp') return json({ BETTING_COMPANY: [{ PRODUCT_CODE: 'BET9JA', PRODUCT_DESCRIPTION: 'Bet9ja', PRODUCT_DISCOUNT_AMOUNT: '0.9995', MINAMOUNT: '100', MAXAMOUNT: '5000' }, { PRODUCT_CODE: 'prd-sporty-bet', PRODUCT_DESCRIPTION: 'Sporty Bet', PRODUCT_DISCOUNT_AMOUNT: '0.9995', MINAMOUNT: '100', MAXAMOUNT: '5000' }] });
  if (ep === 'APIQueryV1.asp') return json(orders.get(p.RequestID) || { status: 'INVALID_REQUESTID' });
  // purchases
  const reply = nextBuy ? nextBuy(p, ep) : { orderid: 'O' + p.RequestID, statuscode: '200', status: 'ORDER_COMPLETED' };
  return json(reply);
};

const { app } = await import('../server.js');
const { checkPendingOrders } = await import('../src/pending.js');
const { parsePlanName, sellingPrice } = await import('../src/providers/clubkonnectSync.js');
const { parseCards, ckNumber } = await import('../src/providers/clubkonnect.js');

let server, base;
after(() => { server.close(); globalThis.fetch = realFetch; console.log = realLog; console.error = realErr; try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows */ } });

function client() {
  let cookie = '';
  return async (pth, { method = 'GET', body } = {}) => {
    const res = await realFetch(base + pth, {
      method,
      headers: { 'X-MT-Client': 'web', ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    let data = null; try { data = await res.json(); } catch { /* empty */ }
    return { status: res.status, data };
  };
}
const owner = client();
let ownerUser;
const me = async () => (await owner('/me')).data.user;
const buy = body => owner('/purchase', { method: 'POST', body: { pin: '2580', ...body } });

before(async () => {
  await new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api`; r(); }); });
  const s = await owner('/auth/signup', { method: 'POST', body: { name: 'Shop Owner', email: 'owner@ck.test', phone: '08031234567', password: 'Secret123!', agree: true } });
  ownerUser = (await owner('/auth/verify', { method: 'POST', body: { code: s.data.verification.devCode } })).data.user;
  await owner('/me/pin', { method: 'POST', body: { pin: '2580' } });
  const a = await owner('/admin-auth/start', { method: 'POST', body: { password: 'Secret123!' } });
  await owner('/admin-auth/confirm', { method: 'POST', body: { code: a.data.devCode } });
});

test('helpers: plan names, prices and PIN text are read correctly', () => {
  assert.deepEqual(parsePlanName('1GB - Monthly (SME Data)'), { size: '1GB', validity: '30 days' });
  assert.deepEqual(parsePlanName('500 MB - 30 days (SME Data)'), { size: '500MB', validity: '30 days' });
  assert.deepEqual(parsePlanName('1.5GB - 2 days (Awoof Data)'), { size: '1.5GB', validity: '2 days' });
  assert.equal(sellingPrice(563, { markupPercent: 5, minProfit: 10 }), 59500, '563 × 1.05 = 591.15 → ₦595');
  assert.equal(sellingPrice(94, { markupPercent: 5, minProfit: 10 }), 10500, 'small plans keep at least ₦10 profit');
  assert.deepEqual(parseCards('Serial No:WRN200343867, pin: 572871474684'), [{ serial: 'WRN200343867', pin: '572871474684' }]);
});

test('with a real provider, free demo top-ups are off', async () => {
  assert.equal((await owner('/wallet/fund', { method: 'POST', body: { amount: '5000' } })).data.code, 'DEMO_TOPUP_OFF');
  await owner(`/admin/users/${ownerUser.id}/wallet`, { method: 'POST', body: { direction: 'credit', amount: '50000', note: 'Test float' } });
  assert.equal((await me()).wallet, 50000);
});

test('sync loads real plans, prices with markup, cable packages and exams; old plans are hidden', async () => {
  const p = (await owner('/admin/provider')).data;
  assert.equal(p.active, 'clubkonnect');
  assert.equal(p.balance, 12345.5);
  const r = await owner('/admin/provider/sync', { method: 'POST', body: { markupPercent: 5, minProfit: 10 } });
  assert.equal(r.status, 200);
  assert.equal(r.data.summary.plansAdded, 4);
  assert.ok(r.data.summary.plansHidden > 30, 'built-in placeholder plans are hidden');
  const cat = (await owner('/catalog')).data;
  assert.equal(cat.plans.length, 4);
  const mtn = cat.plans.find(x => x.network === 'MTN' && x.validity === '30 days');
  assert.deepEqual([mtn.size, mtn.type, mtn.price], ['1GB', 'SME', 595]);
  assert.equal(cat.plans.find(x => x.network === 'Airtel').type, 'Gifting');
  assert.deepEqual(cat.cable.DStv.map(x => x[0]), ['Dstv Starter E36'], 'over-limit packages left out');
  assert.equal(cat.cable.GOtv[0][1], 4000);
  assert.deepEqual(cat.exams.map(e => e.id), ['waec'], 'NECO/NABTEB not sold by ClubKonnect; JAMB list empty');
  assert.equal(cat.exams[0].price, 5620, 'WAEC: ₦5,350 cost + 5% → ₦5,620');
  const admin = (await owner('/admin/plans')).data.plans.find(x => x.code === '10');
  assert.equal(admin.cost, 563);
});

test('airtime completed at once; data received then completed on the status check', async () => {
  nextBuy = null;
  const a = await buy({ service: 'airtime', network: 'Glo', phone: '08051234567', amount: '1000' });
  assert.equal(a.status, 200);
  const call = calls.findLast(c => c.ep === 'APIAirtimeV1.asp');
  assert.deepEqual([call.p.MobileNetwork, call.p.Amount, call.p.MobileNumber, call.p.UserID, call.p.APIKey], ['02', '1000', '08051234567', 'CKTEST1', 'test-ck-key']);
  assert.equal(call.p.RequestID, a.data.transaction.ref);

  const plan = (await owner('/catalog')).data.plans.find(x => x.network === 'MTN' && x.validity === '30 days');
  nextBuy = p => { orders.set(p.RequestID, { orderid: '777', statuscode: '200', status: 'ORDER_COMPLETED' }); return { orderid: '777', statuscode: '100', status: 'ORDER_RECEIVED' }; };
  const d = await buy({ service: 'data', planId: plan.id, phone: '08031234567' });
  assert.equal(d.status, 200);
  assert.equal(d.data.transaction.status, 'success');
  assert.equal(calls.findLast(c => c.ep === 'APIDatabundleV1.asp').p.DataPlan, '10', 'PRODUCT_CODE is sent as DataPlan');
  assert.ok(d.data.transaction.fields.some(([k, v]) => k === 'Provider ref' && v === '777'));
});

test('a rejected order is refunded straight away', async () => {
  const w = (await me()).wallet;
  nextBuy = () => ({ status: 'INVALID_RECIPIENT' });
  const r = await buy({ service: 'airtime', network: 'MTN', phone: '08031234567', amount: '500' });
  assert.equal(r.data.code, 'PROVIDER_FAILED');
  assert.equal((await me()).wallet, w);
});

test('an order still processing stays pending, then the background check completes or refunds it', async () => {
  const w = (await me()).wallet;
  nextBuy = () => ({ orderid: '900', statuscode: '300', status: 'ORDER_PROCESSING' });
  const r1 = await buy({ service: 'airtime', network: 'MTN', phone: '08031234567', amount: '1000' });
  const r2 = await buy({ service: 'airtime', network: 'Airtel', phone: '08021234567', amount: '2000' });
  assert.equal(r1.status, 202);
  assert.equal(r1.data.transaction.status, 'pending');
  assert.equal((await me()).wallet, w - 980 - 1960, 'money held while pending');
  orders.set(r1.data.transaction.ref, { orderid: '901', statuscode: '200', status: 'ORDER_COMPLETED' });
  orders.set(r2.data.transaction.ref, { orderid: '902', statuscode: '509', status: 'ORDER_CANCELLED', remark: 'Your account has been credited back for failed Txn' });
  const res = await checkPendingOrders({ minAgeMs: 0 });
  assert.deepEqual([res.completed, res.refunded], [1, 1]);
  assert.equal((await me()).wallet, w - 980, 'the cancelled one is refunded');
  const again = await checkPendingOrders({ minAgeMs: 0 });
  assert.equal(again.checked, 0, 'nothing left pending; nothing done twice');
  const t1 = (await owner(`/transactions/${r1.data.transaction.id}`)).data.transaction;
  assert.equal(t1.status, 'success');
});

test('electricity returns the token; WAEC returns the PIN; bad meters are caught before paying', async () => {
  nextBuy = (p, ep) => (ep === 'APIElectricityV1.asp'
    ? { orderid: '31', status: 'ORDER_COMPLETED', meterno: p.MeterNo, metertoken: '1234-5678-9012-3456-7890' }
    : { orderid: '32', status: 'ORDER_COMPLETED', carddetails: 'Serial No:WRN200343867, pin: 572871474684' });
  const e = await buy({ service: 'electricity', disco: 'ikedc', type: 'prepaid', meter: '45012345678', amount: '2000' });
  assert.equal(e.status, 200);
  assert.deepEqual(e.data.transaction.secret.values, ['1234-5678-9012-3456-7890']);
  const call = calls.findLast(c => c.ep === 'APIElectricityV1.asp');
  assert.deepEqual([call.p.ElectricCompany, call.p.MeterType], ['02', '01'], 'Ikeja = 02, prepaid = 01');
  const w = await buy({ service: 'exam', exam: 'waec', quantity: '1' });
  assert.equal(w.status, 200);
  assert.deepEqual(w.data.transaction.secret.values, ['PIN 572871474684 · S/N WRN200343867']);
  assert.equal((await buy({ service: 'exam', exam: 'neco', quantity: '1' })).data.code, 'SERVICE_OFF');
  const bad = await owner('/verify/meter', { method: 'POST', body: { disco: 'ikedc', meter: '00012345678', type: 'prepaid' } });
  assert.equal(bad.status, 404);
});

test('cable uses the synced package code; agent discounts never go below cost', async () => {
  nextBuy = null;
  const c = await buy({ service: 'cable', provider: 'GOtv', package: 'Gotv Easy', iuc: '1234567890' });
  assert.equal(c.status, 200);
  assert.equal(calls.findLast(c2 => c2.ep === 'APICableTVV1.asp').p.Package, 'gotv-easy');
  // Make the owner an agent with a huge data discount: the price stops at cost + ₦1.
  await owner(`/admin/users/${ownerUser.id}`, { method: 'PATCH', body: { tier: 'agent' } });
  await owner('/admin/settings', { method: 'PATCH', body: { rewards: { agent: { discounts: { data: 0.2 } } } } });
  const plan = (await owner('/catalog')).data.plans.find(x => x.network === 'MTN' && x.validity === '30 days');
  assert.equal(plan.price, 564, '₦595 − 20% would be ₦476, below the ₦563 cost');
  const d = await buy({ service: 'data', planId: plan.id, phone: '08031234567' });
  assert.equal(d.data.transaction.total, 564);
});

test('an order ClubKonnect has no record of is refunded, but only after 15 minutes', async () => {
  const { run } = await import('../src/db.js');
  nextBuy = () => ({ orderid: '950', statuscode: '300', status: 'ORDER_PROCESSING' });
  const w = (await me()).wallet;
  const r = await buy({ service: 'airtime', network: 'MTN', phone: '08031234567', amount: '100' });
  assert.equal(r.status, 202);
  orders.set(r.data.transaction.ref, { status: 'TRANSACTION_BEYOND_30_DAYS' });
  await checkPendingOrders({ minAgeMs: 0 });
  assert.equal((await owner(`/transactions/${r.data.transaction.id}`)).data.transaction.status, 'pending', 'too soon to decide');
  run('UPDATE transactions SET created_at = ? WHERE id = ?', new Date(Date.now() - 20 * 60_000).toISOString(), r.data.transaction.id);
  const res = await checkPendingOrders({ minAgeMs: 0 });
  assert.equal(res.refunded, 1);
  assert.equal((await me()).wallet, w, 'money back');
  assert.equal((await buy({ service: 'airtime', network: 'MTN', phone: '08031234567', amount: '50' })).data.field, 'amount', 'ClubKonnect minimum is ₦100');
});

test('recharge cards: PINs come back for printing, priced at ClubKonnect cost + ₦3; refusals refund; slow orders finish later', async () => {
  const card = (n, sno) => ({ transactionid: 'T' + n, mobilenetwork: 'MTN', amount: '100', batchno: '82057', sno, pin: '1481961368146992' + n });
  // After the sync, MTN cards cost 97% of face value, so a ₦100 card sells for ₦97 + ₦3 = ₦100.
  const cat = (await owner('/catalog')).data.recharge;
  assert.equal(cat.prices.MTN[100], 100);
  assert.equal(cat.prices.Glo[500], 493, '₦490 cost + ₦3');

  let w = (await me()).wallet;
  nextBuy = (p, ep) => (ep === 'APIEPINV1.asp' ? { ORDER_ID: '7001', TXN_EPIN: [card(1, '00000003802132581'), card(2, '00000003802132582'), card(3, '00000003802132583')] } : null);
  const r = await buy({ service: 'recharge', network: 'MTN', value: 100, quantity: 3 });
  assert.equal(r.status, 200);
  const sent = calls.filter(c => c.ep === 'APIEPINV1.asp').at(-1).p;
  assert.deepEqual([sent.MobileNetwork, sent.Value, sent.Quantity, sent.RequestID], ['01', '100', '3', r.data.transaction.ref]);
  assert.equal(r.data.transaction.secret.cards.length, 3);
  assert.deepEqual(r.data.transaction.secret.cards[0], { network: 'MTN', value: 100, pin: '14819613681469921', serial: '00000003802132581', batch: '82057' });
  assert.equal((await me()).wallet, w - 300);

  // ClubKonnect refuses (e.g. out of PINs): nothing charged, money back at once.
  w = (await me()).wallet;
  nextBuy = () => ({ status: 'PIN_NOT_AVAILABLE' });
  const bad = await buy({ service: 'recharge', network: 'MTN', value: 200, quantity: 1 });
  assert.equal(bad.status, 502);
  assert.equal((await me()).wallet, w);

  // Queued: stays pending, and the background check delivers the cards when they are ready.
  nextBuy = () => ({ status: 'REQUEST_QUEUED' });
  const slow = await buy({ service: 'recharge', network: 'MTN', value: 100, quantity: 2 });
  assert.equal(slow.status, 202);
  orders.set(slow.data.transaction.ref, { ORDER_ID: '7002', TXN_EPIN: [card(4, '1')] });
  await checkPendingOrders({ minAgeMs: 0 });
  assert.equal((await owner(`/transactions/${slow.data.transaction.id}`)).data.transaction.status, 'pending', 'only 1 of 2 cards: wait');
  orders.set(slow.data.transaction.ref, { ORDER_ID: '7002', TXN_EPIN: [card(4, '1'), card(5, '2')] });
  assert.equal((await checkPendingOrders({ minAgeMs: 0 })).completed, 1);
  const done = (await owner(`/transactions/${slow.data.transaction.id}`)).data.transaction;
  assert.equal(done.status, 'success');
  assert.deepEqual(done.secret.cards.map(c => c.pin), ['14819613681469924', '14819613681469925']);
  nextBuy = null;
});

test('betting: the ID is checked with ClubKonnect, then the right company, ID and amount are sent', async () => {
  const bad = await owner('/purchase', { method: 'POST', body: { service: 'betting', company: 'BET9JA', customerId: '999', amount: '500', pin: '2580' } });
  assert.equal(bad.status, 404, 'invalid ID refused before paying');
  nextBuy = null;
  const r = await owner('/purchase', { method: 'POST', body: { service: 'betting', company: 'BET9JA', customerId: '57025731', amount: '1000', pin: '2580' } });
  assert.equal(r.status, 200);
  const sent = calls.filter(c => c.ep === 'APIBettingV1.asp').at(-1).p;
  assert.deepEqual([sent.BettingCompany, sent.CustomerID, sent.Amount, sent.RequestID], ['BET9JA', '57025731', '1000', r.data.transaction.ref]);
  assert.ok(r.data.transaction.fields.some(([k, v]) => k === 'Account name' && /BALOGUN/.test(v)));
  const cat = (await owner('/catalog')).data.betting;
  assert.ok(cat.companies.some(c => c.code === 'prd-sporty-bet' && c.name === 'Sporty Bet'), 'company list from the sync');
});

test('price protection: raised costs never leave a plan selling at a loss; dropped plans are hidden', async () => {
  const { checkPrices } = await import('../src/priceGuard.js');
  const { get, run } = await import('../src/db.js');
  const planOf = code => get(`SELECT * FROM plans WHERE network = 'MTN' AND provider_code = ?`, code);
  const p10 = PLANS.MOBILE_NETWORK.MTN[0].PRODUCT.find(x => x.PRODUCT_CODE === '10');
  const before = planOf('10');
  const oldAmount = p10.PRODUCT_AMOUNT;

  // ClubKonnect raises its cost above our price: "alert" mode changes nothing but reports it.
  p10.PRODUCT_AMOUNT = String(before.price_kobo / 100 + 50);
  const a = await checkPrices({ mode: 'alert', email: false });
  assert.equal(a.losing.length, 1);
  assert.equal(planOf('10').price_kobo, before.price_kobo, 'alert mode: price unchanged');
  assert.equal(planOf('10').cost_kobo, Math.round(Number(p10.PRODUCT_AMOUNT) * 100), 'cost is still kept up to date');

  // "raise" mode fixes it: price ≥ cost + minimum profit.
  const r = await checkPrices({ mode: 'raise', email: false });
  assert.equal(r.raised.length, 1);
  const after = planOf('10');
  assert.ok(after.price_kobo >= after.cost_kobo + 1000, `price ${after.price_kobo} covers cost ${after.cost_kobo} + ₦10`);

  // A plan ClubKonnect stops selling is hidden.
  const groups = PLANS.MOBILE_NETWORK.MTN[0];
  const removed = groups.PRODUCT.splice(groups.PRODUCT.findIndex(x => x.PRODUCT_CODE === '4'), 1)[0];
  const h = await checkPrices({ mode: 'raise', email: false });
  assert.ok(h.hidden.some(n => /MTN/.test(n)));
  assert.equal(planOf('4').active, 0);
  // restore the fake catalogue for any later tests
  groups.PRODUCT.push(removed); p10.PRODUCT_AMOUNT = oldAmount;
  run(`UPDATE plans SET active = 1 WHERE provider_code = '4'`);
  const again = await checkPrices({ mode: 'raise', email: false });
  assert.equal(again.raised.length + again.losing.length, 0, 'nothing left to fix');
});

test('the ClubKonnect balance is read even with thousands commas', async () => {
  assert.equal(ckNumber('4,869.36'), 4869.36);
  assert.ok(Number.isNaN(ckNumber('')));
  const ck = (await import('../src/providers/clubkonnect.js')).default;
  assert.equal(await ck.balance(), 12345.5);
});

test('plan names with a "-day Plan - N days" or "Month Plan - N days" part keep just the days', () => {
  assert.deepEqual(parsePlanName('2.5GB 2-day Plan - 2 days'), { size: '2.5GB', validity: '2 days' });
  assert.deepEqual(parsePlanName('150GB - Month Plan - 60 days'), { size: '150GB', validity: '60 days' });
  assert.deepEqual(parsePlanName('1GB - Daily'), { size: '1GB', validity: '1 day' });
});

test('several WAEC PINs: a pending order is checked part by part, never refunded while PINs were bought', async () => {
  const { run } = await import('../src/db.js');
  const w0 = (await me()).wallet;
  // Part 1 is delivered, part 2 is still processing: the order stays pending.
  nextBuy = (p, ep) => (ep === 'APIWAECV1.asp' && p.RequestID.endsWith('-1')
    ? { orderid: 'W1', status: 'ORDER_COMPLETED', carddetails: 'Serial No:WRN1, pin: 111111111111' }
    : { orderid: 'W2', status: 'ORDER_PROCESSING' });
  const r = await buy({ service: 'exam', exam: 'waec', quantity: '2' });
  assert.equal(r.status, 202);
  const ref = r.data.transaction.ref;
  const paid = w0 - (await me()).wallet;
  assert.ok(paid > 0);
  orders.set(`${ref}-1`, { orderid: 'W1', status: 'ORDER_COMPLETED', carddetails: 'Serial No:WRN1, pin: 111111111111' });
  orders.set(`${ref}-2`, { orderid: 'W2', status: 'ORDER_PROCESSING' });
  // Long past the 15 minutes after which an order the supplier doesn't know is refunded (the plain ref is unknown).
  run('UPDATE transactions SET created_at = ? WHERE ref = ?', new Date(Date.now() - 20 * 60_000).toISOString(), ref);
  let res = await checkPendingOrders({ minAgeMs: 0, ref });
  assert.equal(res.refunded, 0, 'one PIN was bought: no blind refund');
  orders.set(`${ref}-2`, { orderid: 'W2', status: 'ORDER_COMPLETED', carddetails: 'Serial No:WRN2, pin: 222222222222' });
  res = await checkPendingOrders({ minAgeMs: 0, ref });
  assert.equal(res.completed, 1);
  const t = (await owner(`/transactions/${r.data.transaction.id}`)).data.transaction;
  assert.equal(t.status, 'success');
  assert.deepEqual(t.secret.values, ['PIN 111111111111 · S/N WRN1', 'PIN 222222222222 · S/N WRN2']);
  assert.equal(w0 - (await me()).wallet, paid, 'charged once, nothing refunded');

  // Neither part went through: refunded.
  nextBuy = () => ({ orderid: 'W3', status: 'ORDER_PROCESSING' });
  const r2 = await buy({ service: 'exam', exam: 'waec', quantity: '2' });
  assert.equal(r2.status, 202);
  orders.set(`${r2.data.transaction.ref}-1`, { orderid: 'W3', status: 'ORDER_CANCELLED' });
  res = await checkPendingOrders({ minAgeMs: 0, ref: r2.data.transaction.ref });
  assert.equal(res.refunded, 1);
  assert.equal(w0 - (await me()).wallet, paid);
});

test('prepaid electricity without a token stays pending until the token comes', async () => {
  nextBuy = (p, ep) => (ep === 'APIElectricityV1.asp' ? { orderid: '41', status: 'ORDER_COMPLETED' } : null);
  const e = await buy({ service: 'electricity', disco: 'ikedc', type: 'prepaid', meter: '45012345679', amount: '1500' });
  assert.equal(e.status, 202, 'paid but no token yet: pending, not "done" without a token');
  const ref = e.data.transaction.ref;
  orders.set(ref, { orderid: '41', status: 'ORDER_COMPLETED' });
  let res = await checkPendingOrders({ minAgeMs: 0, ref });
  assert.equal(res.completed, 0, 'still no token: keep waiting');
  orders.set(ref, { orderid: '41', status: 'ORDER_COMPLETED', metertoken: '5555-6666-7777-8888-9999' });
  res = await checkPendingOrders({ minAgeMs: 0, ref });
  assert.equal(res.completed, 1);
  const t = (await owner(`/transactions/${e.data.transaction.id}`)).data.transaction;
  assert.deepEqual(t.secret.values, ['5555-6666-7777-8888-9999']);
  nextBuy = null;
});
