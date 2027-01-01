// ClubKonnect provider: sync, orders (completed / received-then-completed / rejected / still processing),
// background completion of pending orders, tokens and PINs. ClubKonnect itself is faked; no real account is used.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-gsb-'));
Object.assign(process.env, {
  DB_FILE: path.join(tmp, 'gsb.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'owner@gsb.test', BACKUP_KEEP: '0',
  REQUIRE_EMAIL_VERIFICATION: 'true', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '', WELCOME_BONUS: '0',
  VTU_PROVIDER: 'clubkonnect', CLUBKONNECT_USER_ID: 'CKTEST1', CLUBKONNECT_API_KEY: 'test-ck-key', CLUBKONNECT_POLL_MS: '5,5,5',
  GSUBZ_API_KEY: 'GSTEST-key', GSUBZ_ENABLED: 'false', GSUBZ_POLL_MS: '5,5', HUSMODATA_API_KEY: 'HMTEST-key', HUSMODATA_ENABLED: 'false', HUSMODATA_POLL_MS: '5,5', DATAGIFT_API_KEY: '', PAIRGATE_API_KEY: '',
  GEMINI_API_KEY: '', GROQ_API_KEY: '', ANTHROPIC_API_KEY: '',
});
const realLog = console.log, realErr = console.error, realWarn = console.warn;
console.log = (...a) => { if (!String(a[0]).includes('[mail]')) realLog(...a); };
console.error = (...a) => { if (!/^\[(purchase|pending)\]/.test(String(a[0]))) realErr(...a); };
console.warn = () => {};
/* ---------- Fake ClubKonnect ---------- */
const realFetch = globalThis.fetch;
const calls = [];
const orders = new Map();
let nextBuy = null;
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
  if (ckVerifyDown && ep.startsWith('APIVerify')) return json({}, 500);
  if (ep === 'APIVerifyElectricityV1.asp') return json({ customer_name: p.MeterNo.startsWith('000') ? 'INVALID_METERNO' : 'ADEBAYO OGUNLEYE' });
  if (ep === 'APIVerifyCableTVV1.asp') return json({ customer_name: 'CHIOMA EZE' });
  if (ep === 'APIVerifyBettingV1.asp') return json({ customer_name: p.CustomerID === '999' ? 'Error, Invalid Customer ID' : 'BALOGUN SUNDAY (BKwise)' });
  if (ep === 'APIBettingCompaniesV2.asp') return json({ BETTING_COMPANY: [{ PRODUCT_CODE: 'BET9JA', PRODUCT_DESCRIPTION: 'Bet9ja', PRODUCT_DISCOUNT_AMOUNT: '0.9995', MINAMOUNT: '100', MAXAMOUNT: '5000' }, { PRODUCT_CODE: 'prd-sporty-bet', PRODUCT_DESCRIPTION: 'Sporty Bet', PRODUCT_DISCOUNT_AMOUNT: '0.9995', MINAMOUNT: '100', MAXAMOUNT: '5000' }] });
  if (ep === 'APIQueryV1.asp') return json(orders.get(p.RequestID) || { status: 'INVALID_REQUESTID' });
  // purchases
  const reply = nextBuy ? nextBuy(p, ep) : { orderid: 'O' + p.RequestID, statuscode: '200', status: 'ORDER_COMPLETED' };
  return json(reply);
};
let ckVerifyDown = false;

/* ---------- Fake Gsubz ---------- */
const gsCalls = [];
let gsPay = null;              // (fields) => reply for POST /pay/ (or throws for "no answer")
const gsOrders = new Map();    // requestID -> reply for POST /verify/
// The two shapes Gsubz really sends (checked live): TV { plan_name, list }, exams { PlanName, plans }.
const GS_PLANS = {
  gotv: { phoneName: 'phone', plan_name: 'variation_code', list: [{ value: 'gotv-smallie', price: 1900, display_name: 'Gotv Smallie' }, { value: 'gotv-easy-m', price: 3950, display_name: 'Gotv Easy - N3,950' }] },
  dstv: { plan_name: 'variation_code', list: [{ value: 'dstv3', price: 44500, display_name: 'DStv Premium - N44,500' }] },
  waec: { service: 'WAEC Result Pin', PlanName: 'exam_board', fixedPrice: true, plans: [{ displayName: 'WAEC Result Checker Pin', value: 'WAEC', price: '3500', api_price: '3450.00' }] },
};
const gsFetch = async (url, opts) => {
  const u = new URL(String(url));
  const f = opts?.body ? Object.fromEntries(new URLSearchParams(String(opts.body))) : {};
  gsCalls.push({ path: u.pathname, f, q: Object.fromEntries(u.searchParams) });
  const J = (o, status = 200) => new Response(JSON.stringify(o), { status });
  if (u.pathname === '/api/plans/') return J(GS_PLANS[u.searchParams.get('service')] || { plans: [] });
  if (u.pathname === '/api/verify-customer/') return J({ code: 200, status: 'successful', description: 'CUSTOMER_FOUND', content: { customerName: 'GSUBZ NAME OK', address: 'Lagos' } });
  if (u.pathname === '/api/verify/') return J(gsOrders.get(f.requestID) || { code: '404', status: 'TRANSACTION_FAILED', description: 'CONTENT_NOT_FOUND' }, 200);
  if (u.pathname === '/api/pay/') { const r = gsPay(f); return J(r, r.code && Number(r.code) >= 400 ? Number(r.code) : 200); }
  return J({ status: 'failed' }, 404);
};

const { app } = await import('../server.js');
const { checkPendingOrders } = await import('../src/pending.js');
const { setGsubzFetch } = await import('../src/providers/gsubz.js');
const { gsPins, gsToken } = await import('../src/providers/gsubzBills.js');
const { get } = await import('../src/db.js');
setGsubzFetch(gsFetch);

/* ---------- Fake Husmodata (shapes as read live) ---------- */
const { setHusmodataFetch } = await import('../src/providers/husmodata.js');
const { hmPins, hmToken } = await import('../src/providers/husmodataBills.js');
const hmCalls = [];
let hmPost = () => ({ status: 400, body: { error: ['Insufficient balance'] } }); // (list, body) => { status, body }; refuses unless a test says otherwise
const hmOrders = new Map();  // "list/id" -> body
setHusmodataFetch(async (url, opts) => {
  const u = new URL(String(url));
  const p = u.pathname.replace(/^\/api/, '');
  const body = opts?.body ? JSON.parse(opts.body) : null;
  hmCalls.push({ method: opts?.method || 'GET', p, q: Object.fromEntries(u.searchParams), body });
  const J = (o, status = 200) => new Response(JSON.stringify(o), { status });
  if (p === '/cable/') return J({ GOTVPLAN: [{ id: 16, cableplan_id: '16', cable: 'GOTV', package: 'GOEASY', plan_amount: '3950' }], DSTVPLAN: [{ id: 6, cableplan_id: '6', cable: 'DSTV', package: 'STARTER E36', plan_amount: '6000' }], STARTIME: [], cablename: [{ id: 1, name: 'GOTV' }, { id: 2, name: 'DSTV' }, { id: 3, name: 'STARTIME' }] });
  if (p === '/user/') return J({ user: { wallet_balance: 50000 }, Exam: [{ exam_name: 'WAEC', amount: 3400 }, { exam_name: 'NECO', amount: 2180 }], Dataplans: {}, topuppercentage: [{ network: 1, percent: 97 }, { network: 2, percent: 93 }, { network: 3, percent: 95 }, { network: 4, percent: 99.5 }] });
  if (p === '/validatemeter') return J({ invalid: false, name: 'HUSMO NAME OK', address: 'Abuja' });
  if (p === '/validateiuc') return J({ invalid: false, name: 'HUSMO IUC OK' });
  const m = /^\/(billpayment|cablesub|epin|topup)\/(\w+)?$/.exec(p);
  if (m && (opts?.method || 'GET') === 'POST') { const r = hmPost(m[1], body); return J(r.body, r.status || 200); }
  if (m && m[2]) { const o = hmOrders.get(`${m[1]}/${m[2]}`); return o ? J(o) : J({ detail: 'Not found.' }, 404); }
  return J({ detail: 'Not found.' }, 404);
});
const GS_REFUSED = () => ({ code: 402, status: 'failed', description: 'INSUFFICIENT_BALANCE', api_response: 'Insufficient balance' });

let server, base;
after(() => { server.close(); setGsubzFetch(null); setHusmodataFetch(null); globalThis.fetch = realFetch; console.log = realLog; console.error = realErr; console.warn = realWarn; try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows */ } });
function client() {
  let cookie = '';
  return async (pth, { method = 'GET', body } = {}) => {
    const res = await realFetch(base + pth, { method, headers: { 'X-MT-Client': 'web', ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const set = res.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
    let data = null; try { data = await res.json(); } catch { /* empty */ }
    return { status: res.status, data };
  };
}
const owner = client();
let ownerUser;
const me = async () => (await owner('/me')).data.user;
const buy = body => owner('/purchase', { method: 'POST', body: { pin: '2580', ...body } });
const REFUSED = () => ({ orderid: '', status: 'INSUFFICIENT_BALANCE' }); // ClubKonnect wallet empty: nothing bought
const ok = (extra = {}) => ({ code: 200, status: 'successful', transactionID: 9000 + gsCalls.length, amountPaid: '1', api_response: 'Done', ...extra });

before(async () => {
  await new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api`; r(); }); });
  const s = await owner('/auth/signup', { method: 'POST', body: { name: 'Shop Owner', email: 'owner@gsb.test', phone: '08031234567', password: 'Secret123!', agree: true } });
  ownerUser = (await owner('/auth/verify', { method: 'POST', body: { code: s.data.verification.devCode } })).data.user;
  await owner('/me/pin', { method: 'POST', body: { pin: '2580' } });
  const a = await owner('/admin-auth/start', { method: 'POST', body: { password: 'Secret123!' } });
  await owner('/admin-auth/confirm', { method: 'POST', body: { code: a.data.devCode } });
  await owner(`/admin/users/${ownerUser.id}/wallet`, { method: 'POST', body: { direction: 'credit', amount: '100000', note: 'Test float' } });
  assert.equal((await owner('/admin/provider/sync', { method: 'POST', body: { markupPercent: 5, minProfit: 10 } })).status, 200);
});

test('reply text: PINs and tokens are read from Gsubz replies', () => {
  assert.deepEqual(gsPins('968686868685<=>WRN2056666666'), [{ pin: '968686868685', serial: 'WRN2056666666' }]);
  assert.deepEqual(gsPins('WRN2056666666<=>968686868685'), [{ pin: '968686868685', serial: 'WRN2056666666' }]);
  assert.equal(gsToken({ api_response: 'Token: 1234 5678 9012 3456 7890, Units: 20.5' }), '12345678901234567890');
  assert.equal(gsToken({ token: '1111-2222-3333-4444-5555' }), '1111-2222-3333-4444-5555');
  assert.equal(gsToken({ api_response: 'Successful' }), '');
});

test('electricity: ClubKonnect refuses, Gsubz delivers the token with the same reference', async () => {
  nextBuy = (p, ep) => (ep === 'APIElectricityV1.asp' ? REFUSED() : null);
  gsPay = () => ok({ amountPaid: '1985', api_response: 'Token: 1234 5678 9012 3456 7890 Units: 25.3' });
  const w = (await me()).wallet;
  const e = await buy({ service: 'electricity', disco: 'ikedc', type: 'prepaid', meter: '45012345678', amount: '2000' });
  assert.equal(e.status, 200, JSON.stringify(e.data));
  assert.deepEqual(e.data.transaction.secret.values, ['12345678901234567890']);
  const pay = gsCalls.findLast(c => c.path === '/api/pay/').f;
  assert.deepEqual([pay.serviceID, pay.customerID, pay.amount, pay.variation_code, pay.requestID], ['ikeja-electric', '45012345678', '2000', 'prepaid', e.data.transaction.ref]);
  assert.equal(get('SELECT provider FROM provider_orders WHERE ref = ?', e.data.transaction.ref).provider, 'gsubz');
  assert.ok((await me()).wallet < w, 'charged once');
});

test('all refuse: refunded, and the order is not left marked as a backup', async () => {
  nextBuy = (p, ep) => (ep === 'APIElectricityV1.asp' ? REFUSED() : null);
  gsPay = () => ({ code: 402, status: 'failed', description: 'INSUFFICIENT_BALANCE', api_response: 'Insufficient balance' });
  const w = (await me()).wallet;
  const e = await buy({ service: 'electricity', disco: 'ikedc', type: 'postpaid', meter: '45012345678', amount: '1000' });
  assert.notEqual(e.status, 200);
  assert.equal((await me()).wallet, w, 'money back');
  const t = get(`SELECT ref, status FROM transactions WHERE service = 'electricity' ORDER BY created_at DESC, rowid DESC LIMIT 1`);
  assert.equal(t.status, 'failed');
  assert.equal(get('SELECT provider FROM provider_orders WHERE ref = ?', t.ref), undefined);
});

test('no answer from Gsubz: pending, then finished with the token by the background check', async () => {
  nextBuy = (p, ep) => (ep === 'APIElectricityV1.asp' ? REFUSED() : null);
  gsPay = () => ({ code: 502, status: 'failed', description: 'GATEWAY_ERROR' });
  const e = await buy({ service: 'electricity', disco: 'ekedc', type: 'prepaid', meter: '45012345670', amount: '1500' });
  assert.equal(e.status, 202, 'may have gone through: held, not refunded, not sent anywhere else');
  const ref = e.data.transaction.ref;
  gsOrders.set(ref, { code: '200', status: 'success', description: 'TRANSACTION_SUCCESSFUL', transaction_id: 77, amount: '1500', token: '5555-6666-7777-8888-9999' });
  const res = await checkPendingOrders({ minAgeMs: 0, ref });
  assert.equal(res.completed, 1);
  assert.deepEqual((await owner(`/transactions/${e.data.transaction.id}`)).data.transaction.secret.values, ['5555-6666-7777-8888-9999']);
});

test('cable: only the same package at Gsubz, and never above what the customer paid', async () => {
  nextBuy = (p, ep) => (ep === 'APICableTVV1.asp' ? REFUSED() : null);
  gsPay = () => ok({ amountPaid: '3950', api_response: 'Your GOtv subscription was successful.' });
  const c = await buy({ service: 'cable', provider: 'GOtv', package: 'Gotv Easy', iuc: '1234567890' });
  assert.equal(c.status, 200, JSON.stringify(c.data));
  const pay = gsCalls.findLast(c2 => c2.path === '/api/pay/').f;
  assert.deepEqual([pay.serviceID, pay.variation_code, pay.customerID, pay.amount], ['gotv', 'gotv-easy-m', '1234567890', '']);
  // No Gsubz package with this name: not bought there, refunded.
  const before = gsCalls.filter(x => x.path === '/api/pay/').length, w = (await me()).wallet;
  const d = await buy({ service: 'cable', provider: 'DStv', package: 'Dstv Starter E36 - N6,000', iuc: '1234567890' });
  assert.notEqual(d.status, 200);
  assert.equal(gsCalls.filter(x => x.path === '/api/pay/').length, before, 'no Gsubz order');
  assert.equal((await me()).wallet, w);
});

test('WAEC: two PINs from Gsubz, one order each', async () => {
  nextBuy = (p, ep) => (ep === 'APIWAECV1.asp' ? REFUSED() : null);
  let n = 0;
  gsPay = () => ok({ amountPaid: '3450', api_response: `96868686868${++n}<=>WRN205666666${n}` });
  const r = await buy({ service: 'exam', exam: 'waec', quantity: '2' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.data.transaction.secret.values, ['PIN 968686868681 · S/N WRN2056666661', 'PIN 968686868682 · S/N WRN2056666662']);
  const last = gsCalls.filter(c => c.path === '/api/pay/').slice(-2);
  assert.deepEqual([last[0].f.serviceID, last[0].f.exam_board], ['waec', 'WAEC'], 'the product field Gsubz names (exam_board)');
  const refs = last.map(c => c.f.requestID);
  assert.deepEqual(refs, [`${r.data.transaction.ref}-1`, `${r.data.transaction.ref}-2`]);
});

test('meter check: ClubKonnect unreachable, Gsubz finds the customer', async () => {
  ckVerifyDown = true;
  try {
    const v = await owner('/verify/meter', { method: 'POST', body: { disco: 'ikedc', meter: '45012345678', type: 'prepaid' } });
    assert.equal(v.status, 200);
    assert.equal(v.data.name, 'GSUBZ NAME OK');
  } finally { ckVerifyDown = false; nextBuy = null; }
});

test('Husmodata reply text: tokens and PINs', () => {
  assert.equal(hmToken({ token: 'Token : 1234-5678-9012-3456-7890' }), '1234-5678-9012-3456-7890');
  assert.equal(hmToken({ Status: 'successful' }), '');
  assert.deepEqual(hmPins({ pin: 'Serial No:WRN123456, pin: 123456789012' }), [{ pin: '123456789012', serial: 'WRN123456' }]);
});

test('Husmodata: used after ClubKonnect and Gsubz refuse (electricity, cable, WAEC)', async () => {
  gsPay = GS_REFUSED;
  nextBuy = (p, ep) => (ep === 'APIElectricityV1.asp' ? REFUSED() : null);
  hmPost = (list, b) => ({ body: { id: 501, Status: 'successful', paid_amount: '1990', token: 'Token: 4444-3333-2222-1111-0000', ...b } });
  const e = await buy({ service: 'electricity', disco: 'aedc', type: 'prepaid', meter: '45012345671', amount: '2000' });
  assert.equal(e.status, 200, JSON.stringify(e.data));
  assert.deepEqual(e.data.transaction.secret.values, ['4444-3333-2222-1111-0000']);
  assert.deepEqual(hmCalls.findLast(c => c.p === '/billpayment/').body, { disco_name: 3, amount: 2000, meter_number: '45012345671', MeterType: 1 });
  assert.equal(get('SELECT provider FROM provider_orders WHERE ref = ?', e.data.transaction.ref).provider, 'husmodata');

  // Cable: "Gotv Easy" is Husmodata's GOEASY (id 16), ₦3,950, not above the price paid.
  nextBuy = (p, ep) => (ep === 'APICableTVV1.asp' ? REFUSED() : null);
  hmPost = (list, b) => ({ body: { id: 502, Status: 'successful', paid_amount: '3950', ...b } });
  const c = await buy({ service: 'cable', provider: 'GOtv', package: 'Gotv Easy', iuc: '1234567890' });
  assert.equal(c.status, 200, JSON.stringify(c.data));
  assert.deepEqual(hmCalls.findLast(x => x.p === '/cablesub/').body, { cablename: 1, cableplan: 16, smart_card_number: '1234567890' });

  // WAEC: one order for 2 PINs.
  nextBuy = (p, ep) => (ep === 'APIWAECV1.asp' ? REFUSED() : null);
  hmPost = (list, b) => ({ body: { id: 503, Status: 'successful', pin: 'Serial No:WRN1111, pin: 111122223333\nSerial No:WRN2222, pin: 444455556666', ...b } });
  const w = await buy({ service: 'exam', exam: 'waec', quantity: '2' });
  assert.equal(w.status, 200, JSON.stringify(w.data));
  assert.deepEqual(w.data.transaction.secret.values, ['PIN 111122223333 · S/N WRN1111', 'PIN 444455556666 · S/N WRN2222']);
  assert.deepEqual(hmCalls.findLast(x => x.p === '/epin/').body, { exam_name: 'WAEC', quantity: 2 });
});

test('Husmodata: no clear answer stays pending and is finished by its id; no id is never refunded blindly', async () => {
  gsPay = GS_REFUSED;
  nextBuy = (p, ep) => (ep === 'APIElectricityV1.asp' ? REFUSED() : null);
  hmPost = () => ({ body: { id: 601, Status: 'processing' } });
  const e = await buy({ service: 'electricity', disco: 'ikedc', type: 'prepaid', meter: '45012345672', amount: '1200' });
  assert.equal(e.status, 202);
  hmOrders.set('billpayment/601', { id: 601, Status: 'successful', token: '9999-8888-7777-6666-5555' });
  let res = await checkPendingOrders({ minAgeMs: 0, ref: e.data.transaction.ref });
  assert.equal(res.completed, 1);
  assert.deepEqual((await owner(`/transactions/${e.data.transaction.id}`)).data.transaction.secret.values, ['9999-8888-7777-6666-5555']);

  hmPost = () => ({ status: 502, body: null });
  const e2 = await buy({ service: 'electricity', disco: 'ikedc', type: 'postpaid', meter: '45012345672', amount: '1200' });
  assert.equal(e2.status, 202, 'a server error may still have gone through');
  const { run } = await import('../src/db.js');
  run('UPDATE transactions SET created_at = ? WHERE ref = ?', new Date(Date.now() - 60 * 60_000).toISOString(), e2.data.transaction.ref);
  res = await checkPendingOrders({ minAgeMs: 0, ref: e2.data.transaction.ref });
  assert.equal(res.refunded, 0, 'left for the owner to check on Husmodata');
  nextBuy = null;
  hmPost = () => ({ status: 400, body: { error: ['Insufficient balance'] } });
});

test('airtime: ClubKonnect refuses → Husmodata (at a cost under the price paid), else Gsubz with our reference', async () => {
  nextBuy = (p, ep) => (ep === 'APIAirtimeV1.asp' ? REFUSED() : null);
  gsPay = GS_REFUSED;
  hmPost = (list, b) => ({ body: { id: 701, Status: 'successful', paid_amount: String(b.amount * 0.97), ...b } });
  const w0 = (await me()).wallet;
  const a = await buy({ service: 'airtime', network: 'MTN', phone: '08031234567', amount: '1000' });
  assert.equal(a.status, 200, JSON.stringify(a.data));
  const paid = w0 - (await me()).wallet;
  assert.deepEqual(hmCalls.findLast(c => c.p === '/topup/').body, { network: 1, amount: 1000, mobile_number: '08031234567', Ported_number: true, airtime_type: 'VTU' });
  assert.equal(get('SELECT provider FROM provider_orders WHERE ref = ?', a.data.transaction.ref).provider, 'husmodata');
  assert.ok(970 <= paid, `Husmodata charges ₦970, the customer paid ₦${paid}: no loss`);

  // Airtel: Husmodata charges 99.5% (more than the customer pays) → skipped; Gsubz delivers and its rate is learnt.
  const before = hmCalls.filter(c => c.p === '/topup/').length;
  gsPay = f => ok({ amountPaid: String(f.amount), initialBalance: '10000', finalBalance: String(10000 - Number(f.amount) * 0.97) }); // "paid" = face value; the wallet shows the real charge
  const b = await buy({ service: 'airtime', network: 'Airtel', phone: '08021234567', amount: '500' });
  assert.equal(b.status, 200, JSON.stringify(b.data));
  assert.equal(hmCalls.filter(c => c.p === '/topup/').length, before, 'Husmodata not used at a loss');
  const gp = gsCalls.findLast(c => c.path === '/api/pay/').f;
  assert.deepEqual([gp.serviceID, gp.amount, gp.phone, gp.requestID], ['airtel', '500', '08021234567', b.data.transaction.ref]);
  const { gsAirtimeRate } = await import('../src/providers/airtimeBackup.js');
  assert.equal(gsAirtimeRate('Airtel'), 0.97);

  // Once Gsubz's rate is known to be above the price paid, it isn't used: refunded instead.
  const { run } = await import('../src/db.js');
  run(`UPDATE settings SET value = '1' WHERE key = 'gsubz:airtime-rate:Airtel'`);
  const w1 = (await me()).wallet, n = gsCalls.filter(c => c.path === '/api/pay/').length;
  const c = await buy({ service: 'airtime', network: 'Airtel', phone: '08021234567', amount: '500' });
  assert.notEqual(c.status, 200);
  assert.equal(gsCalls.filter(x => x.path === '/api/pay/').length, n, 'no Gsubz order at a loss');
  assert.equal((await me()).wallet, w1, 'refunded');
  nextBuy = null; hmPost = () => ({ status: 400, body: { error: ['Insufficient balance'] } });
});

test('airtime by Husmodata with no clear answer: pending, finished by its id', async () => {
  nextBuy = (p, ep) => (ep === 'APIAirtimeV1.asp' ? REFUSED() : null);
  hmPost = () => ({ body: { id: 702, Status: 'processing' } });
  const a = await buy({ service: 'airtime', network: 'Glo', phone: '08051234567', amount: '200' });
  assert.equal(a.status, 202);
  hmOrders.set('topup/702', { id: 702, Status: 'successful', paid_amount: '186' });
  const res = await checkPendingOrders({ minAgeMs: 0, ref: a.data.transaction.ref });
  assert.equal(res.completed, 1);
  nextBuy = null; hmPost = () => ({ status: 400, body: { error: ['Insufficient balance'] } });
});
