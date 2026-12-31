// Gsubz and Datagift as extra data suppliers: linked to the Pairgate catalog, the cheapest supplier tried first, our
// own reference sent to Gsubz and used to look orders up, backups only without a loss, unknown outcomes never sent
// twice, low-balance alerts. Every supplier is faked.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-gd-'));
Object.assign(process.env, {
  DB_FILE: path.join(tmp, 'gd.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'owner@gd.test', BACKUP_KEEP: '0',
  REQUIRE_EMAIL_VERIFICATION: 'true', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '', WELCOME_BONUS: '0',
  VTU_PROVIDER: 'clubkonnect', CLUBKONNECT_USER_ID: 'CKTEST1', CLUBKONNECT_API_KEY: 'test-ck-key', CLUBKONNECT_POLL_MS: '5,5,5',
  PAIRGATE_API_KEY: 'PGTEST-key', PAIRGATE_ENABLED: 'true', PAIRGATE_NETWORKS: 'MTN', PAIRGATE_MIN_GAP_MS: '0', PAIRGATE_SYNC_GAP_MS: '0', PAIRGATE_POLL_MS: '5,5,5',
  HUSMODATA_API_KEY: '', HUSMODATA_ENABLED: 'false', AIRTIMENIGERIA_API_KEY: '', AIRTIMENIGERIA_ENABLED: 'false',
  GSUBZ_API_KEY: 'GSTEST-key', GSUBZ_ENABLED: 'true', DATAGIFT_API_KEY: 'DGTEST-key', DATAGIFT_ENABLED: 'true', DATAGIFT_POLL_MS: '5,5,5',
  ALERT_LOW_BALANCE: '5000',
  GEMINI_API_KEY: '', GROQ_API_KEY: '', ANTHROPIC_API_KEY: '', TELEGRAM_BOT_TOKEN: '',
});
const realLog = console.log, realErr = console.error, realWarn = console.warn;
console.log = (...a) => { if (!String(a[0]).includes('[mail]')) realLog(...a); };
console.error = (...a) => { if (!/^\[(purchase|pending)\]/.test(String(a[0]))) realErr(...a); };
console.warn = (...a) => { if (!/^\[(pairgate|gsubz|datagift|data)\]/.test(String(a[0]))) realWarn(...a); };

/* ---------- Fakes ---------- */
const realFetch = globalThis.fetch;
const ckCalls = [], pgCalls = [], gsCalls = [], dgCalls = [];
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json' } });
const CK_PLANS = { MOBILE_NETWORK: { MTN: [{ ID: '01', PRODUCT: [
  { PRODUCT_CODE: '10', PRODUCT_ID: '1000.00', PRODUCT_NAME: '1GB - Monthly (SME Data)', PRODUCT_AMOUNT: '563.00', DATA_TYPE: 'SME' },
] }] } };
const PG_PLANS = {
  SME: [{ plan_id: '15', name: '1GB (SME)', price: 415, duration: 30 }],
  CG: [{ plan_id: '99', name: '2GB (CG)', price: 800, duration: 30 }],
  GIFTING: [{ plan_id: '50', name: '1.5GB (GIFTING)', price: 600, duration: 2 }], AWOOF: [],
};

// Gsubz: public plan lists, POST /api/pay/ (form fields), POST /api/verify/ by our requestID, POST /api/balance/.
const GS_PLANS = {
  mtn_sme: [{ displayName: '1GB - 30days', value: '260', price: '410', api_price: '400.00' }],
  mtn_gifting: [
    { displayName: '1.5GB - 2days', value: '77', price: '582', api_price: '576.00' },
    { displayName: '1.2GB (All Social Media) - 7days', value: '78', price: '436', api_price: '431.51' }, // special: never linked
  ],
};
let gsMode = 'ok'; // ok | refuse | gateway | down
let gsBalance = 9000;
const gsOrders = new Map(); // requestID → { status, transactionID, amountPaid }
async function gsFetch(url, opts = {}) {
  const u = new URL(String(url));
  assert.equal(u.hostname, 'api.gsubz.com');
  const f = opts.body ? Object.fromEntries(new URLSearchParams(String(opts.body))) : {};
  gsCalls.push({ method: opts.method, path: u.pathname, f });
  if (u.pathname === '/api/plans/') return json({ service: u.searchParams.get('service'), plans: GS_PLANS[u.searchParams.get('service')] || [] });
  assert.equal(opts.headers.Authorization, 'Bearer GSTEST-key');
  assert.equal(f.api, 'GSTEST-key');
  if (u.pathname === '/api/balance/') return json({ balance: String(gsBalance) });
  if (u.pathname === '/api/verify/') {
    const o = gsOrders.get(f.requestID);
    if (!o) return json({ code: 404, status: 'TRANSACTION_FAILED', description: 'CONTENT_NOT_FOUND_API_OR_NOT_FOUND' }, 404);
    return json({ code: '200', status: o.status, description: o.status === 'successful' ? 'TRANSACTION_SUCCESSFUL' : 'TRANSACTION_FAILED', transaction_id: o.transactionID, amountPaid: o.amountPaid });
  }
  if (u.pathname === '/api/pay/') {
    if (gsMode === 'down') throw new TypeError('fetch failed');
    if (gsMode === 'refuse') return json({ code: 402, status: 'failed', description: 'INSUFFICIENT_BALANCE', api_response: 'Insufficient balance' }, 402);
    const o = { status: 'successful', transactionID: 7000 + gsOrders.size, amountPaid: Number(GS_PLANS.mtn_sme.concat(GS_PLANS.mtn_gifting).find(p => p.value === f.plan)?.api_price) };
    gsOrders.set(f.requestID, o); // it was placed…
    if (gsMode === 'gateway') return json({ code: 502, status: 'failed', description: 'GATEWAY_ERROR' }, 502); // …but no clear answer
    return json({ code: 200, status: 'successful', transactionID: o.transactionID, amount: 420, phone: f.phone, serviceID: f.serviceID, amountPaid: o.amountPaid });
  }
  return json({ error: 'unknown' }, 404);
}

// Datagift: Husmodata's website script.
const dgPlan = (id, type, size, days, amount) => ({ id: id + 1000, dataplan_id: String(id), network: 1, plan_type: type, plan_network: 'MTN', month_validate: `--- ${days}`, plan: size, plan_amount: amount });
const DG_PLANS = { MTN_PLAN: { ALL: [dgPlan(342, 'CORPORATE GIFTING', '2.0GB', '30 days', '760.0'), dgPlan(381, 'SME', '1.0GB', '30 days', '410.0')] } };
let dgSeq = 0, dgUserBlocked = false; // the real Datagift refuses /api/user/ to an API key; plans are at /api/network/
async function dgFetch(url, opts = {}) {
  const u = new URL(String(url));
  assert.equal(u.hostname, 'datagift.com.ng');
  assert.equal(opts.headers.Authorization, 'Token DGTEST-key');
  const body = opts.body ? JSON.parse(opts.body) : null;
  dgCalls.push({ method: opts.method, path: u.pathname, body });
  if (u.pathname === '/api/user/') return dgUserBlocked ? json({ detail: 'Authentication credentials were not provided.' }, 401) : json({ user: { wallet_balance: 800 }, Dataplans: DG_PLANS });
  if (u.pathname === '/api/network/') return json(DG_PLANS);
  if (dgUserBlocked && opts.method === 'GET' && u.pathname === '/api/data/' && u.searchParams.get('page') === '1')
    return json({ count: 2, next: null, results: [{ id: 1, balance_after: '9000.0', create_date: new Date(Date.now() - 3 * 3600_000).toISOString() }, { id: 2, Status: 'failed', balance_before: '4415.5', balance_after: '4350.5', create_date: new Date(Date.now() - 900_000).toISOString() }] });
  if (dgUserBlocked && opts.method === 'GET' && u.pathname === '/api/topup/') // the newest order is airtime
    return json({ count: 1, next: null, results: [{ id: 7, Status: 'successful', balance_before: '4415.5', balance_after: '4265.5', create_date: new Date(Date.now() - 300_000).toISOString() }] });
  if (opts.method === 'POST' && u.pathname === '/api/data/') return json({ id: 900 + (++dgSeq), Status: 'successful', plan_amount: body.plan === 342 ? '760.0' : '410.0' });
  return json({ detail: 'Not found.' }, 404);
}
globalThis.fetch = async (url, opts = {}) => {
  const u = new URL(String(url));
  if (u.hostname === 'api.gsubz.com' || u.hostname === 'datagift.com.ng') throw new Error('Gsubz/Datagift must be reached only through their replaceable fetch');
  if (u.hostname === 'www.nellobytesystems.com') {
    const p = Object.fromEntries(u.searchParams), ep = u.pathname.slice(1);
    ckCalls.push({ ep, p });
    if (ep === 'APIDatabundlePlansV2.asp') return json(CK_PLANS);
    if (ep === 'APICableTVPackagesV2.asp') return json({ TV_ID: {} });
    if (/Packages|Discount|Companies/.test(ep)) return json({});
    if (ep === 'APIWalletBalanceV1.asp') return json({ balance: '50000' });
    if (ep === 'APIQueryV1.asp') return json({ status: 'INVALID_REQUESTID' });
    return json({ orderid: 'CK' + p.RequestID, statuscode: '200', status: 'ORDER_COMPLETED', amountcharged: '563' });
  }
  if (u.hostname === 'pairgate.com') {
    const body = opts.body ? JSON.parse(opts.body) : null;
    pgCalls.push({ path: u.pathname, body });
    if (u.pathname === '/api/v1/wallet/balance') return json({ code: 200, status: 'success', data: { balance: 25000, currency: 'NGN' } });
    if (u.pathname === '/api/v1/data-plans') return json({ code: 200, status: 'success', data: { MTN: PG_PLANS[u.searchParams.get('plan_type')] || [] } });
    if (u.pathname === '/api/v1/data/purchase') return json({ code: 200, status: 'success', data: { status: true, reference_code: 'TRXGD' + pgCalls.length, amount: 415 } });
    if (u.pathname === '/api/v1/transaction/status') return json({ code: 200, status: 'success', data: { status: 'successful', amount: 415 } });
  }
  return realFetch(url, opts);
};

const { setGsubzFetch } = await import('../src/providers/gsubz.js');
const { setDatagiftFetch } = await import('../src/providers/datagift.js');
setGsubzFetch(gsFetch); setDatagiftFetch(dgFetch);
const { app } = await import('../server.js');
const { checkPendingOrders } = await import('../src/pending.js');
const { checkDataSupplierBalances } = await import('../src/alerts.js');
const { syncLinked } = await import('../src/providers/linkSync.js');
const { get, run } = await import('../src/db.js');
const { default: config } = await import('../src/config.js');

let server, base;
after(() => { server.close(); setGsubzFetch(null); setDatagiftFetch(null); globalThis.fetch = realFetch; console.log = realLog; console.error = realErr; console.warn = realWarn; try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows */ } });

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
const byPg = id => get('SELECT * FROM plans WHERE pg_plan_id = ?', id);
const sync = async () => (await owner('/admin/pairgate/sync', { method: 'POST', body: {} })).data.summary;
const buy = planId => owner('/purchase', { method: 'POST', body: { pin: '2580', service: 'data', planId, phone: '08031112222' } });
const gsBuys = () => gsCalls.filter(c => c.path === '/api/pay/').length;
const dgBuys = () => dgCalls.filter(c => c.method === 'POST').length;
const pgBuys = () => pgCalls.filter(c => c.path === '/api/v1/data/purchase').length;
const via = ref => get('SELECT provider, provider_ref FROM provider_orders WHERE ref = ?', ref);
const txn = ref => get('SELECT status, cost_kobo, total_kobo, user_id FROM transactions WHERE ref = ?', ref);
const wallet = () => get("SELECT wallet_kobo FROM users WHERE email = 'owner@gd.test'").wallet_kobo;

before(async () => {
  await new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api`; r(); }); });
  const s = await owner('/auth/signup', { method: 'POST', body: { name: 'Shop Owner', email: 'owner@gd.test', phone: '08031234567', password: 'Secret123!', agree: true } });
  const u = (await owner('/auth/verify', { method: 'POST', body: { code: s.data.verification.devCode } })).data.user;
  await owner('/me/pin', { method: 'POST', body: { pin: '2580' } });
  const a = await owner('/admin-auth/start', { method: 'POST', body: { password: 'Secret123!' } });
  await owner('/admin-auth/confirm', { method: 'POST', body: { code: a.data.devCode } });
  await owner(`/admin/users/${u.id}/wallet`, { method: 'POST', body: { direction: 'credit', amount: '20000', note: 'Test float' } });
  await owner('/admin/provider/sync', { method: 'POST', body: { markupPercent: 5, minProfit: 10 } });
});

test('Gsubz and Datagift are linked to the same plans; the cheapest supplier sets the cost and price', async () => {
  const s = await sync();
  assert.deepEqual([s.gsubz.offers, s.gsubz.linked], [2, 2], JSON.stringify(s.gsubz));
  assert.deepEqual([s.datagift.offers, s.datagift.linked], [2, 2], JSON.stringify(s.datagift));
  const sme = byPg('15');
  assert.deepEqual([sme.gs_service, sme.gs_plan, sme.gs_cost_kobo, sme.dg_plan_id, sme.dg_cost_kobo, sme.cost_kobo, sme.price_kobo],
    ['mtn_sme', '260', 40000, '381', 41000, 40000, 42000], 'Gsubz ₦400 is the cheapest (Datagift ₦410, Pairgate ₦415): ₦400 + 5% → ₦420');
  const cg = byPg('99');
  assert.deepEqual([cg.dg_plan_id, cg.dg_network, cg.gs_plan, cg.cost_kobo], ['342', 1, null, 76000], 'Datagift CG 2GB ₦760 beats Pairgate ₦800');
  const gift = byPg('50');
  assert.deepEqual([gift.gs_service, gift.gs_plan, gift.cost_kobo], ['mtn_gifting', '77', 57600]);
  assert.equal(get("SELECT COUNT(*) AS n FROM plans WHERE gs_plan = '78'").n, 0, 'the social-media plan never stands in for a normal plan');
  const again = await sync();
  assert.deepEqual([again.gsubz.linked, again.gsubz.unlinked, again.datagift.unlinked], [2, 0, 0], 'a second run keeps the same links');
});

test('an order goes to Gsubz with our own reference, and its real cost is recorded', async () => {
  gsMode = 'ok';
  const pg0 = pgBuys(), dg0 = dgBuys();
  const r = await buy(byPg('15').id);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const ref = r.data.transaction.ref;
  const call = gsCalls.findLast(c => c.path === '/api/pay/');
  assert.deepEqual([call.f.serviceID, call.f.plan, call.f.phone, call.f.requestID, call.f.amount], ['mtn_sme', '260', '08031112222', ref, '']);
  assert.deepEqual([pgBuys(), dgBuys()], [pg0, dg0], 'nobody else was asked');
  assert.equal(via(ref).provider, 'gsubz');
  assert.deepEqual([txn(ref).status, txn(ref).cost_kobo], ['success', 40000]);
});

test('…and to Datagift for the CG 2GB, where it is the cheapest', async () => {
  const gs0 = gsBuys();
  const r = await buy(byPg('99').id);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(gsBuys(), gs0);
  assert.deepEqual(dgCalls.findLast(c => c.method === 'POST').body, { network: 1, mobile_number: '08031112222', plan: 342, Ported_number: true });
  assert.equal(via(r.data.transaction.ref).provider, 'datagift');
  assert.equal(txn(r.data.transaction.ref).status, 'success');
});

test('Gsubz refuses (empty wallet): the next cheapest supplier delivers, without a loss', async () => {
  (await import('../src/providers/wallets.js')).forgetWallet(); // this fake Datagift wallet never goes down after a purchase
  gsMode = 'refuse';
  const r = await buy(byPg('15').id);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(via(r.data.transaction.ref).provider, 'datagift', 'Datagift ₦410 ≤ the ₦420 paid');
  assert.equal(txn(r.data.transaction.ref).status, 'success');
  gsMode = 'ok';
});

test('Gsubz gives no clear answer: the order waits (never sent elsewhere) and is completed by looking up our reference', async () => {
  gsMode = 'gateway';
  const dg0 = dgBuys(), pg0 = pgBuys();
  const r = await buy(byPg('15').id);
  const ref = r.data.transaction?.ref || get("SELECT ref FROM transactions WHERE service = 'data' ORDER BY rowid DESC LIMIT 1").ref;
  assert.equal(txn(ref).status, 'pending', JSON.stringify(r.data));
  assert.deepEqual([dgBuys(), pgBuys()], [dg0, pg0], 'an unknown outcome is never sent to a second supplier');
  assert.equal(via(ref).provider, 'gsubz');
  run('UPDATE transactions SET created_at = ? WHERE ref = ?', new Date(Date.now() - 3 * 60_000).toISOString(), ref);
  await checkPendingOrders({ ref });
  assert.equal(txn(ref).status, 'success', 'Gsubz had it: delivered');
  assert.equal(gsCalls.findLast(c => c.path === '/api/verify/').f.requestID, ref);
  gsMode = 'ok';
});

test('Gsubz has no record of an unanswered order: refunded after 15 minutes, not before', async () => {
  gsMode = 'down'; // the request never reached Gsubz
  const before = wallet();
  const r = await buy(byPg('15').id);
  const ref = r.data.transaction?.ref || get("SELECT ref FROM transactions WHERE service = 'data' ORDER BY rowid DESC LIMIT 1").ref;
  assert.equal(txn(ref).status, 'pending');
  const paid = txn(ref).total_kobo;
  run('UPDATE transactions SET created_at = ? WHERE ref = ?', new Date(Date.now() - 5 * 60_000).toISOString(), ref);
  await checkPendingOrders({ ref });
  assert.equal(txn(ref).status, 'pending', 'too early to give up');
  run('UPDATE transactions SET created_at = ? WHERE ref = ?', new Date(Date.now() - 20 * 60_000).toISOString(), ref);
  await checkPendingOrders({ ref });
  assert.equal(txn(ref).status, 'failed');
  assert.equal(wallet(), before, `refunded ₦${paid / 100}`);
  gsMode = 'ok';
});

test('the owner is warned when a supplier’s wallet runs low, once, and sees its balance on Money', async () => {
  gsBalance = 450;
  const first = await checkDataSupplierBalances();
  assert.deepEqual([first.gsubz.low, first.gsubz.alerted, first.datagift.low], [true, true, true]);
  const second = await checkDataSupplierBalances();
  assert.equal(second.gsubz.alerted, false, 'not again within 6 hours');
  const money = (await owner('/admin/money')).data;
  const names = (money.suppliers || []).map(s => s.name);
  if (money.suppliers) {
    assert.ok(names.includes('Gsubz') && names.includes('Datagift'), names.join(','));
    assert.equal(money.suppliers.find(s => s.name === 'Gsubz').balance, 450);
  }
  gsBalance = 9000;
});

test('Datagift as it really is (no /api/user/ for an API key): plans come from /api/network/ and orders still go there', async () => {
  dgUserBlocked = true;
  (await import('../src/providers/wallets.js')).forgetWallet();
  try {
    const s = await syncLinked('datagift');
    assert.equal(s.error, undefined, JSON.stringify(s));
    assert.equal(byPg('99').dg_plan_id, '342', 'the CG 2GB stays linked');
    assert.ok(dgCalls.some(c => c.path === '/api/network/'));
    const r = await buy(byPg('99').id);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(via(r.data.transaction.ref).provider, 'datagift', 'an unknown balance doesn’t stop orders');
    const b = await checkDataSupplierBalances();
    assert.deepEqual([b.datagift.balance, b.datagift.low], [4265.5, false], 'the newest order of any kind (here airtime); a failed one counts as refunded');
    const money = (await owner('/admin/money')).data;
    const dg = (money.suppliers || money.now?.suppliers || []).find(s => s.name === 'Datagift');
    assert.ok(dg, 'Datagift is on the Money page'); assert.equal(dg.balance, 4265.5); assert.match(dg.note, /After its last order/);
  } finally { dgUserBlocked = false; }
});

test('switched off, a supplier’s links are undone and the cost goes back to the next cheapest', async () => {
  config.gsubz.enabled = false;
  const s = await syncLinked('gsubz');
  assert.equal(s.off, true);
  const sme = byPg('15');
  assert.deepEqual([sme.gs_plan, sme.cost_kobo], [null, 41000], 'Datagift ₦410 now');
  const gs0 = gsBuys();
  const r = await buy(sme.id);
  assert.equal(r.status, 200);
  assert.equal(gsBuys(), gs0, 'no orders go to a switched-off supplier');
  config.gsubz.enabled = true;
});
