// VTUAgent as an extra data supplier: linked to the Pairgate catalog (normal plans only), the cheapest supplier tried
// first, a fresh reference of ours sent with every attempt and used to look orders up, clear refusals moved to a
// backup, unknown outcomes never sent twice, a low wallet skipped. Every supplier is faked.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-va-'));
Object.assign(process.env, {
  DB_FILE: path.join(tmp, 'va.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'owner@va.test', BACKUP_KEEP: '0',
  REQUIRE_EMAIL_VERIFICATION: 'true', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '', WELCOME_BONUS: '0',
  VTU_PROVIDER: 'clubkonnect', CLUBKONNECT_USER_ID: 'CKTEST1', CLUBKONNECT_API_KEY: 'test-ck-key', CLUBKONNECT_POLL_MS: '5,5,5',
  PAIRGATE_API_KEY: 'PGTEST-key', PAIRGATE_ENABLED: 'true', PAIRGATE_NETWORKS: 'MTN', PAIRGATE_MIN_GAP_MS: '0', PAIRGATE_SYNC_GAP_MS: '0', PAIRGATE_POLL_MS: '5,5,5',
  HUSMODATA_API_KEY: '', HUSMODATA_ENABLED: 'false', AIRTIMENIGERIA_API_KEY: '', AIRTIMENIGERIA_ENABLED: 'false',
  GSUBZ_API_KEY: '', GSUBZ_ENABLED: 'false', DATAGIFT_API_KEY: '', DATAGIFT_ENABLED: 'false',
  VTUAGENT_API_KEY: 'VATEST-key', VTUAGENT_ENABLED: 'true',
  GEMINI_API_KEY: '', GROQ_API_KEY: '', ANTHROPIC_API_KEY: '', TELEGRAM_BOT_TOKEN: '',
});
const realLog = console.log, realErr = console.error, realWarn = console.warn;
console.log = (...a) => { if (!String(a[0]).includes('[mail]')) realLog(...a); };
console.error = (...a) => { if (!/^\[(purchase|pending)\]/.test(String(a[0]))) realErr(...a); };
console.warn = (...a) => { if (process.env.DBG || !/^\[(pairgate|vtuagent|data)\]/.test(String(a[0]))) realWarn(...a); };

/* ---------- Fakes ---------- */
const realFetch = globalThis.fetch;
const ckCalls = [], pgCalls = [], vaCalls = [];
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json' } });
const CK_PLANS = { MOBILE_NETWORK: { MTN: [{ ID: '01', PRODUCT: [
  { PRODUCT_CODE: '10', PRODUCT_ID: '1000.00', PRODUCT_NAME: '1GB - Monthly (SME Data)', PRODUCT_AMOUNT: '563.00', DATA_TYPE: 'SME' },
] }] } };
const PG_PLANS = {
  SME: [{ plan_id: '15', name: '1GB (SME)', price: 415, duration: 30 }],
  CG: [{ plan_id: '99', name: '2GB (CG)', price: 800, duration: 30 }],
  GIFTING: [{ plan_id: '50', name: '10GB (GIFTING)', price: 3000, duration: 7 }], AWOOF: [],
};
const VA_PLANS = [
  { id: 1, plan_id: 'mtn-ds-1gb-30-daily', network: 'mtn', name: 'MTN DATASHARE', plan_name: 'GET 1GB for 30 Days', price: '400.00', validity: '30 days', is_active: true },
  { id: 2, plan_id: 'mtn-g-10gb-weekly', network: 'mtn', name: 'MTN GIFTING', plan_name: 'Weekly Plan 3000 -  Data - 10.0 GB (7.0 Days) [WEB]', price: '2916.01', validity: '', is_active: true },
  { id: 3, plan_id: 'mtn-cg-2gb', network: 'mtn', name: 'MTN CORPORATE', plan_name: '2GB [CG] for 30 days', price: '900.00', validity: '', is_active: true }, // dearer than Pairgate
  { id: 4, plan_id: 'mtn-social', network: 'mtn', name: 'MTN GIFTING', plan_name: 'Social Plan 500 -  Data - 1.0 GB (30 Days) [WEB]', price: '100.00', validity: '', is_active: true },
  { id: 5, plan_id: 'mtn-router', network: 'mtn', name: 'MTN ROUTER PLANS', plan_name: 'Router 10GB 30 Days', price: '50.00', validity: '', is_active: true },
  { id: 6, plan_id: null, network: 'mtn', name: 'MTN GIFTING', plan_name: '1GB Monthly', price: '10.00', validity: '', is_active: true },
];
let vaMode = 'ok'; // ok | failed | pending | down | duplicate | error500
let vaBalance = 10000;
const vaOrders = new Map(); // request_ref → status
async function vaFetch(url, opts = {}) {
  const u = new URL(String(url));
  assert.equal(u.hostname, 'api.vtuagent.com');
  assert.equal(opts.headers.Authorization, 'Bearer VATEST-key');
  const body = opts.body ? JSON.parse(opts.body) : null;
  vaCalls.push({ method: opts.method, path: u.pathname, body });
  if (u.pathname === '/v1/balance') return json({ status: 'successful', data: { balance: vaBalance.toFixed(2), commission_balance: '0.00', currency: 'NGN' } });
  if (u.pathname === '/v1/data/plans') return json({ status: 'success', message: 'ok', data: VA_PLANS });
  if (u.pathname === '/v1/data/purchase') {
    assert.ok(body.request_ref.length <= 50);
    if (vaMode === 'down') throw new TypeError('fetch failed');
    if (vaMode === 'duplicate') return json({ status: 'error', status_code: 400, message: 'duplicate request_ref' }, 400);
    if (vaMode === 'error500') { vaOrders.set(body.request_ref, 'successful'); return json({ status: 'error', status_code: 500, message: 'internal error' }, 500); }
    if (vaMode === 'failed') { vaOrders.set(body.request_ref, 'failed'); return json({ status: 'failed', status_code: 424, message: 'Transaction failed, wallet refunded' }, 424); }
    if (vaMode === 'pending') { vaOrders.set(body.request_ref, 'pending'); return json({ status: 'pending', status_code: 202, message: 'processing', reference: body.request_ref }, 202); }
    vaOrders.set(body.request_ref, 'successful');
    return json({ status: 'successful', status_code: 200, message: 'Data purchase successful', reference: body.request_ref, platform_reference: 'VA' + vaCalls.length, data: { amount: 400, phone: body.phone, plan: body.plan_id } });
  }
  if (u.pathname === '/v1/transaction/status') {
    const st = vaOrders.get(body.request_ref);
    if (!st) return json({ status: 'error', status_code: 404, message: 'not found' }, 404);
    const code = { successful: 200, pending: 202, failed: 424 }[st];
    return json({ status: st, status_code: code, data: { transaction_type: 'DATA', amount: 400 } }, code);
  }
  return json({ message: 'unknown' }, 404);
}
globalThis.fetch = async (url, opts = {}) => {
  const u = new URL(String(url));
  if (u.hostname === 'api.vtuagent.com') throw new Error('VTUAgent must be reached only through its replaceable fetch');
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
    if (u.pathname === '/api/v1/data/purchase') return json({ code: 200, status: 'success', data: { status: true, reference_code: 'TRXVA' + pgCalls.length, amount: 415 } });
    if (u.pathname === '/api/v1/transaction/status') return json({ code: 200, status: 'success', data: { status: 'successful', amount: 415 } });
  }
  return realFetch(url, opts);
};

const { setVtuagentFetch, vaDays, vaSize } = await import('../src/providers/vtuagent.js');
setVtuagentFetch(vaFetch);
const { app } = await import('../server.js');
const { checkPendingOrders } = await import('../src/pending.js');
const { forgetWallet } = await import('../src/providers/wallets.js');
const { get, run } = await import('../src/db.js');

let server, base;
after(() => { server.close(); setVtuagentFetch(null); globalThis.fetch = realFetch; console.log = realLog; console.error = realErr; console.warn = realWarn; try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows */ } });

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
const vaBuys = () => vaCalls.filter(c => c.path === '/v1/data/purchase').length;
const pgBuys = () => pgCalls.filter(c => c.path === '/api/v1/data/purchase').length;
const via = ref => get('SELECT provider, provider_ref FROM provider_orders WHERE ref = ?', ref);
const txn = ref => get('SELECT status, cost_kobo FROM transactions WHERE ref = ?', ref);
const wallet = () => get("SELECT wallet_kobo FROM users WHERE email = 'owner@va.test'").wallet_kobo;
const age = (ref, mins) => run('UPDATE transactions SET created_at = ? WHERE ref = ?', new Date(Date.now() - mins * 60_000).toISOString(), ref);

before(async () => {
  await new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api`; r(); }); });
  const s = await owner('/auth/signup', { method: 'POST', body: { name: 'Shop Owner', email: 'owner@va.test', phone: '08031234567', password: 'Secret123!', agree: true } });
  const u = (await owner('/auth/verify', { method: 'POST', body: { code: s.data.verification.devCode } })).data.user;
  await owner('/me/pin', { method: 'POST', body: { pin: '2580' } });
  const a = await owner('/admin-auth/start', { method: 'POST', body: { password: 'Secret123!' } });
  await owner('/admin-auth/confirm', { method: 'POST', body: { code: a.data.devCode } });
  await owner(`/admin/users/${u.id}/wallet`, { method: 'POST', body: { direction: 'credit', amount: '20000', note: 'Test float' } });
  await owner('/admin/provider/sync', { method: 'POST', body: { markupPercent: 5, minProfit: 10 } });
});

test('VTUAgent names are read for size and days', () => {
  assert.deepEqual([vaDays('Weekly Plan 3000 -  Data - 10.0 GB (7.0 Days) [WEB]'), vaSize('Weekly Plan 3000 -  Data - 10.0 GB (7.0 Days) [WEB]')], [7, '10GB']);
  assert.deepEqual([vaDays('8GB 2-Day Plan'), vaDays('GET 1GB for 30 Days'), vaDays('11GB Weekly'), vaDays('1GB+5mins Daily'), vaDays('150GB 2-Month'), vaDays('Awoof Plan 1.5GB 1Day')], [2, 30, 7, 1, 60, 1]);
  assert.deepEqual([vaSize('5.000 GB - 30 Days'), vaSize('Daily Plan 75 -  Data - 75.0 MB (1.0 Day)')], ['5GB', '75MB']);
});

test('VTUAgent is linked to the same normal plans (never social, router or unbuyable ones); the cheapest sets the cost', async () => {
  const s = await sync();
  assert.deepEqual([s.vtuagent.offers, s.vtuagent.linked], [3, 3], JSON.stringify(s.vtuagent));
  const sme = byPg('15');
  assert.deepEqual([sme.va_plan_id, sme.va_cost_kobo, sme.cost_kobo, sme.price_kobo], ['mtn-ds-1gb-30-daily', 40000, 40000, 42000], 'VTUAgent ₦400 beats Pairgate ₦415: ₦400 + 5% → ₦420');
  const g = byPg('50');
  assert.deepEqual([g.va_plan_id, g.va_cost_kobo, g.cost_kobo], ['mtn-g-10gb-weekly', 291601, 291601]);
  const cg = byPg('99');
  assert.deepEqual([cg.va_plan_id, cg.cost_kobo], ['mtn-cg-2gb', 80000], 'linked, but Pairgate stays the cheaper one');
  assert.equal(get("SELECT COUNT(*) AS n FROM plans WHERE va_plan_id IN ('mtn-social','mtn-router')").n, 0);
});

test('an order goes to VTUAgent when it is the cheapest, with a fresh reference of ours that is kept for look-ups', async () => {
  vaMode = 'ok';
  const pg0 = pgBuys();
  const r = await buy(byPg('15').id);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const ref = r.data.transaction.ref;
  const call = vaCalls.findLast(c => c.path === '/v1/data/purchase');
  assert.equal(call.body.plan_id, 'mtn-ds-1gb-30-daily');
  assert.equal(call.body.phone, '08031112222');
  assert.ok(call.body.request_ref.startsWith(ref + '-'));
  assert.equal(pgBuys(), pg0, 'nobody else was asked');
  assert.deepEqual([via(ref).provider, via(ref).provider_ref], ['vtuagent', call.body.request_ref]);
  assert.deepEqual([txn(ref).status, txn(ref).cost_kobo], ['success', 40000]);
  assert.equal(vaCalls.filter(c => c.path === '/v1/balance').length >= 1, true, 'its wallet was checked first');
});

test('VTUAgent clearly fails an order (424, its wallet refunded): Pairgate delivers it', async () => {
  vaMode = 'failed';
  const pg0 = pgBuys();
  const r = await buy(byPg('15').id); // paid ₦420; Pairgate ₦415
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(pgBuys(), pg0 + 1);
  assert.equal(via(r.data.transaction.ref).provider, 'pairgate');
  vaMode = 'ok';
});

test('VTUAgent still processing (202): pending, never sent to Pairgate; the background check finishes it', async () => {
  vaMode = 'pending';
  const pg0 = pgBuys(), w0 = wallet();
  const r = await buy(byPg('15').id);
  assert.equal(r.status, 202, JSON.stringify(r.data));
  const ref = r.data.transaction.ref;
  assert.equal(pgBuys(), pg0);
  assert.equal(via(ref).provider, 'vtuagent');
  vaOrders.set(via(ref).provider_ref, 'successful');
  age(ref, 3);
  await checkPendingOrders({ ref });
  assert.equal(txn(ref).status, 'success');
  assert.equal(w0 - wallet(), 42000, 'charged once');
  vaMode = 'ok';
});

test('no answer from VTUAgent and never found there: waits, then refunds after 30 minutes', async () => {
  vaMode = 'down';
  const pg0 = pgBuys(), w0 = wallet();
  const r = await buy(byPg('15').id);
  assert.equal(r.status, 202, JSON.stringify(r.data));
  const ref = r.data.transaction.ref;
  assert.equal(pgBuys(), pg0, 'an unknown outcome is never sent anywhere else');
  assert.ok(via(ref).provider_ref.startsWith(ref + '-'), 'the reference we sent is kept');
  age(ref, 5);
  await checkPendingOrders({ ref });
  assert.equal(txn(ref).status, 'pending', 'not found yet: still waiting');
  age(ref, 31);
  await checkPendingOrders({ ref });
  assert.equal(txn(ref).status, 'failed');
  assert.equal(wallet(), w0, 'refunded');
  vaMode = 'ok';
});

test('a server error or a "duplicate reference" reply is not a refusal: the order waits for a look-up', async () => {
  for (const mode of ['error500', 'duplicate']) {
    vaMode = mode;
    const pg0 = pgBuys();
    const r = await buy(byPg('15').id);
    assert.equal(r.status, 202, `${mode}: ${JSON.stringify(r.data)}`);
    assert.equal(pgBuys(), pg0);
    const ref = r.data.transaction.ref;
    if (mode === 'error500') { age(ref, 3); await checkPendingOrders({ ref }); assert.equal(txn(ref).status, 'success', 'it had gone through'); }
    else run("UPDATE transactions SET status = 'failed' WHERE ref = ?", ref); // leave nothing pending for later tests
  }
  vaMode = 'ok';
});

test('VTUAgent wallet too low: not sent to it at all, Pairgate delivers straight away', async () => {
  vaBalance = 100; forgetWallet('vtuagent');
  const va0 = vaBuys(), pg0 = pgBuys();
  const r = await buy(byPg('15').id);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual([vaBuys(), pgBuys()], [va0, pg0 + 1]);
  vaBalance = 10000; forgetWallet('vtuagent');
});

test('VTUAgent switched off: its links are undone and the cost goes back to Pairgate', async () => {
  const { default: config } = await import('../src/config.js');
  config.vtuagent.enabled = false;
  try {
    const s = await sync();
    assert.equal(s.vtuagent.off, true);
    const sme = byPg('15');
    assert.deepEqual([sme.va_plan_id, sme.cost_kobo], [null, 41500]);
  } finally { config.vtuagent.enabled = true; }
});
