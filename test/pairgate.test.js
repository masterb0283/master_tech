// Pairgate as the cheaper data supplier with ClubKonnect as the backup. Both are faked; no real account is used.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-pg-'));
Object.assign(process.env, {
  DB_FILE: path.join(tmp, 'pg.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'owner@pg.test', BACKUP_KEEP: '0',
  REQUIRE_EMAIL_VERIFICATION: 'true', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '', WELCOME_BONUS: '0',
  VTU_PROVIDER: 'clubkonnect', CLUBKONNECT_USER_ID: 'CKTEST1', CLUBKONNECT_API_KEY: 'test-ck-key', CLUBKONNECT_POLL_MS: '5,5,5',
  PAIRGATE_API_KEY: 'PGTEST-key', PAIRGATE_ENABLED: 'true', PAIRGATE_NETWORKS: 'MTN', PAIRGATE_MIN_GAP_MS: '0', PAIRGATE_POLL_MS: '5,5,5',
  GEMINI_API_KEY: '', GROQ_API_KEY: '', ANTHROPIC_API_KEY: '', TELEGRAM_BOT_TOKEN: '',
});
const realLog = console.log, realErr = console.error, realWarn = console.warn;
console.log = (...a) => { if (!String(a[0]).includes('[mail]')) realLog(...a); };
console.error = (...a) => { if (!/^\[(purchase|pending)\]/.test(String(a[0]))) realErr(...a); };
console.warn = (...a) => { if (!String(a[0]).startsWith('[pairgate]')) realWarn(...a); };

/* ---------- Fakes ---------- */
const realFetch = globalThis.fetch;
const ckCalls = [], pgCalls = [];
const CK_PLANS = { MOBILE_NETWORK: { MTN: [{ ID: '01', PRODUCT: [
  { PRODUCT_CODE: '4', PRODUCT_ID: '1000', PRODUCT_NAME: '1GB - Weekly (SME Data)', PRODUCT_AMOUNT: '410.00', DATA_TYPE: 'SME' },
  { PRODUCT_CODE: '10', PRODUCT_ID: '1000.00', PRODUCT_NAME: '1GB - Monthly (SME Data)', PRODUCT_AMOUNT: '563.00', DATA_TYPE: 'SME' },
] }] } };
const PG_PLANS = { CG: [{ plan_id: '15', name: '1GB (CG)', price: 415, duration: 30 }, { plan_id: '99', name: '1GB CG', price: 420, duration: 7 }], SME: [] };
let pgMode = 'ok';               // ok | refuse | processing | down | busy-once
const pgStatus = new Map();      // reference_code -> status
let seq = 0;
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json' } });
globalThis.fetch = async (url, opts = {}) => {
  const u = new URL(String(url));
  if (u.hostname === 'www.nellobytesystems.com') {
    const p = Object.fromEntries(u.searchParams), ep = u.pathname.slice(1);
    ckCalls.push({ ep, p });
    if (ep === 'APIDatabundlePlansV2.asp') return json(CK_PLANS);
    if (ep === 'APICableTVPackagesV2.asp') return json({ TV_ID: {} });
    if (/Packages|Discount|Companies/.test(ep)) return json({});
    if (ep === 'APIWalletBalanceV1.asp') return json({ balance: '5000' });
    if (ep === 'APIQueryV1.asp') return json({ status: 'INVALID_REQUESTID' });
    return json({ orderid: 'CK' + p.RequestID, statuscode: '200', status: 'ORDER_COMPLETED', amountcharged: '563' });
  }
  if (u.hostname === 'pairgate.com') {
    assert.equal(opts.headers.Authorization, 'Bearer PGTEST-key');
    const body = opts.body ? JSON.parse(opts.body) : null;
    pgCalls.push({ path: u.pathname, q: Object.fromEntries(u.searchParams), body });
    if (u.pathname === '/api/v1/wallet/balance') return json({ code: 200, status: 'success', data: { balance: 2500, currency: 'NGN' } });
    if (u.pathname === '/api/v1/data-plans') return json({ code: 200, status: 'success', data: { MTN: PG_PLANS[u.searchParams.get('plan_type')] || [] } });
    if (u.pathname === '/api/v1/data/purchase' || u.pathname === '/api/v1/airtime/purchase') {
      if (pgMode === 'down') throw new TypeError('fetch failed');
      if (pgMode === 'busy-once') { pgMode = 'ok'; return json({ code: 429, status: 'error', message: 'Please wait 0 seconds before retrying.' }, 429); }
      if (pgMode === 'refuse') return json({ code: 422, status: 'error', message: 'Insufficient balance' }, 422);
      const code = 'TRXDATA' + (++seq);
      pgStatus.set(code, pgMode === 'processing' ? 'processing' : 'successful');
      return json({ code: 200, status: 'success', data: { status: true, message: 'Data purchase successful & processing.', reference_code: code, amount: 415, recipient: body.recipient } });
    }
    if (u.pathname === '/api/v1/transaction/status') {
      const s = pgStatus.get(u.searchParams.get('reference_code'));
      if (!s) return json({ code: 404, status: 'error', message: 'Transaction not found' }, 404);
      return json({ code: 200, status: 'success', data: { status: s, amount: 415, type: 'data' } });
    }
  }
  return realFetch(url, opts);
};

const { app } = await import('../server.js');
const { checkPendingOrders } = await import('../src/pending.js');
const { get } = await import('../src/db.js');

let server, base;
after(() => { server.close(); globalThis.fetch = realFetch; console.log = realLog; console.error = realErr; console.warn = realWarn; try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows */ } });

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
let monthly, weekly;
const buy = planId => owner('/purchase', { method: 'POST', body: { pin: '2580', service: 'data', planId, phone: '08031112222' } });
const ckDataCalls = () => ckCalls.filter(c => c.ep === 'APIDatabundleV1.asp').length;
const pgBuys = () => pgCalls.filter(c => c.path === '/api/v1/data/purchase').length;

before(async () => {
  await new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api`; r(); }); });
  const s = await owner('/auth/signup', { method: 'POST', body: { name: 'Shop Owner', email: 'owner@pg.test', phone: '08031234567', password: 'Secret123!', agree: true } });
  const u = (await owner('/auth/verify', { method: 'POST', body: { code: s.data.verification.devCode } })).data.user;
  await owner('/me/pin', { method: 'POST', body: { pin: '2580' } });
  const a = await owner('/admin-auth/start', { method: 'POST', body: { password: 'Secret123!' } });
  await owner('/admin-auth/confirm', { method: 'POST', body: { code: a.data.devCode } });
  await owner(`/admin/users/${u.id}/wallet`, { method: 'POST', body: { direction: 'credit', amount: '20000', note: 'Test float' } });
  await owner('/admin/provider/sync', { method: 'POST', body: { markupPercent: 5, minProfit: 10 } });
  const plans = (await owner('/admin/plans')).data.plans;
  monthly = plans.find(p => p.code === '10').id; weekly = plans.find(p => p.code === '4').id;
});

test('plan matching links only same size + same days, and only when Pairgate is cheaper', async () => {
  const r = await owner('/admin/pairgate/sync', { method: 'POST', body: {} });
  assert.equal(r.status, 200);
  assert.equal(r.data.summary.linked, 1);
  const p = (await owner('/admin/pairgate')).data;
  assert.equal(p.enabled, true); assert.equal(p.balance, 2500);
  assert.deepEqual(p.plans.map(x => [x.id, x.ckCost, x.pgCost]), [[monthly, 563, 415]], '1GB 30 days linked; 7-day Pairgate plan (₦420) is dearer than ClubKonnect’s ₦410, so not linked');
  assert.equal(get('SELECT cost_kobo FROM plans WHERE id = ?', monthly).cost_kobo, 56300, 'the ClubKonnect cost is kept for the price guard');
});

test('a linked plan is bought from Pairgate; the real Pairgate cost is recorded', async () => {
  pgMode = 'ok';
  const ck0 = ckDataCalls();
  const r = await buy(monthly);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const call = pgCalls.findLast(c => c.path === '/api/v1/data/purchase');
  assert.deepEqual(call.body, { provider_id: 'mtn', plan_id: '15', recipient: '08031112222', reference: r.data.transaction.ref });
  assert.equal(ckDataCalls(), ck0, 'ClubKonnect not used');
  const t = get('SELECT status, cost_kobo, provider_ref FROM transactions WHERE ref = ?', r.data.transaction.ref);
  assert.deepEqual([t.status, t.cost_kobo, t.provider_ref.startsWith('TRXDATA')], ['success', 41500, true]);
});

test('Pairgate briefly busy (429): waits and places the order once', async () => {
  pgMode = 'busy-once';
  const n = pgBuys();
  const r = await buy(monthly);
  assert.equal(r.status, 200);
  assert.equal(pgBuys() - n, 2, 'the refused request, then the real one');
});

test('Pairgate refuses (e.g. low balance): ClubKonnect delivers, the customer still gets data', async () => {
  pgMode = 'refuse';
  const ck0 = ckDataCalls();
  const r = await buy(monthly);
  assert.equal(r.status, 200);
  assert.equal(ckDataCalls(), ck0 + 1);
  assert.equal(get('SELECT status FROM transactions WHERE ref = ?', r.data.transaction.ref).status, 'success');
});

test('Pairgate unreachable: the order stays pending and is NOT sent to ClubKonnect too', async () => {
  pgMode = 'down';
  const ck0 = ckDataCalls();
  const r = await buy(monthly);
  assert.equal(r.status, 202);
  assert.equal(ckDataCalls(), ck0, 'no double delivery');
  assert.equal(get('SELECT provider FROM provider_orders WHERE ref = ?', r.data.transaction.ref).provider, 'pairgate');
  const res = await checkPendingOrders({ minAgeMs: 0 });
  assert.equal(get('SELECT status FROM transactions WHERE ref = ?', r.data.transaction.ref).status, 'pending', 'without Pairgate’s reference it waits for an admin, never refunded blindly');
  assert.equal(res.refunded, 0);
});

test('Pairgate still processing: pending, then finished by the background check', async () => {
  pgMode = 'processing';
  const ck0 = ckDataCalls();
  const r = await buy(monthly);
  assert.equal(r.status, 202);
  assert.equal(ckDataCalls(), ck0);
  const code = get('SELECT provider_ref FROM provider_orders WHERE ref = ?', r.data.transaction.ref).provider_ref;
  pgStatus.set(code, 'successful');
  await checkPendingOrders({ minAgeMs: 0 });
  assert.equal(get('SELECT status FROM transactions WHERE ref = ?', r.data.transaction.ref).status, 'success');
});

test('Pairgate reports failed after processing: refunded by the background check', async () => {
  pgMode = 'processing';
  const r = await buy(monthly);
  const code = get('SELECT provider_ref FROM provider_orders WHERE ref = ?', r.data.transaction.ref).provider_ref;
  pgStatus.set(code, 'failed');
  const res = await checkPendingOrders({ minAgeMs: 0 });
  assert.ok(res.refunded >= 1);
  assert.equal(get('SELECT status FROM transactions WHERE ref = ?', r.data.transaction.ref).status, 'failed');
});

test('a plan with no cheaper Pairgate match goes straight to ClubKonnect', async () => {
  pgMode = 'ok';
  const n = pgBuys(), ck0 = ckDataCalls();
  const r = await buy(weekly);
  assert.equal(r.status, 200);
  assert.equal(pgBuys(), n); assert.equal(ckDataCalls(), ck0 + 1);
});

test('admin sees which supplier delivered each order, with cost and profit (customers never do)', async () => {
  const list = (await owner('/admin/transactions?service=data')).data.transactions;
  const viaPg = list.find(t => t.supplier === 'Pairgate' && t.status === 'success');
  const viaCk = list.find(t => t.supplier === 'ClubKonnect' && t.status === 'success');
  assert.ok(viaPg && viaCk, 'both suppliers appear');
  assert.equal(viaPg.cost, 415);
  assert.equal(viaPg.profit, viaPg.total - 415);
  const mine = (await owner('/transactions')).data;
  const rows = mine.transactions || mine.items || [];
  assert.ok(rows.length && rows.every(t => t.supplier === undefined && t.cost === undefined), 'not in the customer view');
});

test('Admin › Money shows the Pairgate balance next to ClubKonnect', async () => {
  const m = (await owner('/admin/money')).data;
  const now = m.now || m;
  assert.equal(now.providerBalance, 5000);
  assert.deepEqual(now.pairgate, { balance: 2500, error: null, enabled: true });
});

test('airtime: ₦50–₦99 goes to Pairgate (ClubKonnect’s minimum is ₦100); ₦100 and up stays on ClubKonnect', async () => {
  pgMode = 'ok';
  assert.equal((await owner('/bootstrap')).data.config.airtimeMin, 50, 'customers can now buy from ₦50');
  const ck0 = ckCalls.filter(c => c.ep === 'APIAirtimeV1.asp').length;
  const small = await owner('/purchase', { method: 'POST', body: { pin: '2580', service: 'airtime', network: 'MTN', phone: '08031112222', amount: '50' } });
  assert.equal(small.status, 200, JSON.stringify(small.data));
  const call = pgCalls.findLast(c => c.path === '/api/v1/airtime/purchase');
  assert.deepEqual(call.body, { provider_id: 'mtn', amount: 50, recipient: '08031112222', reference: small.data.transaction.ref });
  const t = get('SELECT status, cost_kobo FROM transactions WHERE ref = ?', small.data.transaction.ref);
  assert.deepEqual([t.status, t.cost_kobo], ['success', 4900], '₦50 less Pairgate’s 2% = ₦49');
  const big = await owner('/purchase', { method: 'POST', body: { pin: '2580', service: 'airtime', network: 'MTN', phone: '08031112222', amount: '100' } });
  assert.equal(big.status, 200);
  assert.equal(ckCalls.filter(c => c.ep === 'APIAirtimeV1.asp').length, ck0 + 1, '₦100 went to ClubKonnect');
  assert.equal(pgCalls.filter(c => c.path === '/api/v1/airtime/purchase').length, 1);
});

test('airtime below ₦50 is still refused', async () => {
  const r = await owner('/purchase', { method: 'POST', body: { pin: '2580', service: 'airtime', network: 'MTN', phone: '08031112222', amount: '40' } });
  assert.equal(r.status, 400);
  assert.match(r.data.error, /₦50/);
});
