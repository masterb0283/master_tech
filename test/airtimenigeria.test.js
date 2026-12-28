// AirtimeNigeria as the fourth data supplier: linked to Pairgate's plans, first only when it's the cheapest, never paid
// more than the customer paid (max_amount), a refusal goes to the next supplier, an unknown outcome waits for its
// delivery report (secret callback URL). AirtimeNigeria, Pairgate and ClubKonnect are all faked.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-an-'));
Object.assign(process.env, {
  DB_FILE: path.join(tmp, 'an.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'owner@an.test', BACKUP_KEEP: '0', DATA_MARKUP: '',
  REQUIRE_EMAIL_VERIFICATION: 'true', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '', WELCOME_BONUS: '0',
  VTU_PROVIDER: 'clubkonnect', CLUBKONNECT_USER_ID: 'CKTEST1', CLUBKONNECT_API_KEY: 'test-ck-key', CLUBKONNECT_POLL_MS: '5,5,5',
  PAIRGATE_API_KEY: 'PGTEST-key', PAIRGATE_ENABLED: 'true', PAIRGATE_NETWORKS: 'MTN', PAIRGATE_MIN_GAP_MS: '0', PAIRGATE_SYNC_GAP_MS: '0', PAIRGATE_POLL_MS: '5,5,5',
  HUSMODATA_API_KEY: '', AIRTIMENIGERIA_API_KEY: 'ANTEST-key', AIRTIMENIGERIA_ENABLED: 'true',
  GEMINI_API_KEY: '', GROQ_API_KEY: '', ANTHROPIC_API_KEY: '', TELEGRAM_BOT_TOKEN: '',
});
const realLog = console.log, realErr = console.error, realWarn = console.warn;
console.log = (...a) => { if (!String(a[0]).includes('[mail]')) realLog(...a); };
console.error = (...a) => { if (!/^\[(purchase|pending)\]/.test(String(a[0]))) realErr(...a); };
console.warn = (...a) => { if (!/^\[(pairgate|airtimenigeria|data)\]/.test(String(a[0]))) realWarn(...a); };

/* ---------- Fakes ---------- */
const realFetch = globalThis.fetch;
const ckCalls = [], pgCalls = [], anCalls = [];
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json' } });
const CK_PLANS = { MOBILE_NETWORK: { MTN: [{ ID: '01', PRODUCT: [
  { PRODUCT_CODE: '10', PRODUCT_ID: '1000.00', PRODUCT_NAME: '1GB - Monthly (SME Data)', PRODUCT_AMOUNT: '563.00', DATA_TYPE: 'SME' },
] }] } };
const PG_PLANS = { SME: [{ plan_id: '15', name: '1GB (SME)', price: 415, duration: 30 }], CG: [{ plan_id: '99', name: '2GB (CG)', price: 800, duration: 30 }], GIFTING: [], AWOOF: [] };
const anPlan = (code, summary, validity, price) => ({ network_operator: 'mtn', plan_summary: summary, package_code: code, plan_id: 1, validity, regular_price: price, agent_price: price, dealer_price: price, currency: 'NGN' });
const AN_PLANS = [
  anPlan('mtn_sme_1gb', 'MTN: 1GB|SME|30days', '30 days', 400),            // cheaper than Pairgate's ₦415 → AirtimeNigeria first
  anPlan('mtn_cg_2gb', 'MTN: 2GB|CG|30days', '30 days', 820),              // dearer than Pairgate's ₦800 → linked as a backup only
  anPlan('mtn_tiktok_1gb', 'MTN: 1GB|Tiktok|30days', '30 days', 100),      // app-only bundle: never stands in for normal data
  anPlan('mtn_big', 'MTN: 75GB|DIRECT|30days', '30 days', 14700),          // Pairgate doesn't sell it here: not added
];
let anMode = 'ok'; // ok | refuse | down | failed | processing
async function anFetch(url, opts = {}) {
  const u = new URL(String(url));
  assert.equal(u.hostname, 'www.airtimenigeria.com');
  assert.equal(opts.headers.Authorization, 'Bearer ANTEST-key');
  const body = opts.body ? JSON.parse(opts.body) : null;
  anCalls.push({ method: opts.method, path: u.pathname, body });
  if (u.pathname === '/api/v1/balance') return json({ success: true, universal_wallet: { balance: 1000, currency: 'NGN' } });
  if (u.pathname === '/api/v1/data/plans') return json({ success: true, status: 'success', data: AN_PLANS });
  if (u.pathname === '/api/v1/data' && opts.method === 'POST') {
    if (anMode === 'down') throw new TypeError('fetch failed');
    if (anMode === 'refuse') return json({ success: false, status: 'failed', message: `Request Dropped (Price Difference Alert). The max_amount you set is ₦${body.max_amount}.` });
    return json({ success: true, status: 'success', message: 'Order Processed Successfully', details: {
      reference: 'an-' + anCalls.length, customer_reference: body.customer_reference, package: 'MTN: 1GB|SME|30days', recipients: '2348031112222',
      delivery_status: anMode === 'failed' ? 'FAILED' : anMode === 'processing' ? 'PROCESSING' : 'SUCCESS', gateway_response: anMode === 'failed' ? 'Line not eligible' : 'You have successfully gifted 1GB', unit_cost: 400, total_cost: 400, currency: 'NGN' } });
  }
  return json({ message: 'unknown' }, 404);
}
globalThis.fetch = async (url, opts = {}) => {
  const u = new URL(String(url));
  if (u.hostname === 'www.airtimenigeria.com') throw new Error('AirtimeNigeria must be reached only through its replaceable fetch');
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
    const body = opts.body ? JSON.parse(opts.body) : null;
    pgCalls.push({ path: u.pathname, body });
    if (u.pathname === '/api/v1/wallet/balance') return json({ code: 200, status: 'success', data: { balance: 2500, currency: 'NGN' } });
    if (u.pathname === '/api/v1/data-plans') return json({ code: 200, status: 'success', data: { MTN: PG_PLANS[u.searchParams.get('plan_type')] || [] } });
    if (u.pathname === '/api/v1/data/purchase') return json({ code: 200, status: 'success', data: { status: true, reference_code: 'TRXAN' + pgCalls.length, amount: 415 } });
    if (u.pathname === '/api/v1/transaction/status') return json({ code: 200, status: 'success', data: { status: 'successful', amount: 415 } });
  }
  return realFetch(url, opts);
};

const an = await import('../src/providers/airtimenigeria.js');
an.setAirtimeNigeriaFetch(anFetch);
const { app } = await import('../server.js');
const { checkPendingOrders } = await import('../src/pending.js');
const { get } = await import('../src/db.js');

let server, base;
after(() => { server.close(); an.setAirtimeNigeriaFetch(null); globalThis.fetch = realFetch; console.log = realLog; console.error = realErr; console.warn = realWarn; try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows */ } });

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
const byAn = code => get('SELECT * FROM plans WHERE an_code = ?', code);
const sync = async () => (await owner('/admin/pairgate/sync', { method: 'POST', body: {} })).data.summary;
const buy = planId => owner('/purchase', { method: 'POST', body: { pin: '2580', service: 'data', planId, phone: '08031112222' } });
const anBuys = () => anCalls.filter(c => c.method === 'POST');
const pgBuys = () => pgCalls.filter(c => c.path === '/api/v1/data/purchase').length;
const wallet = () => get("SELECT wallet_kobo FROM users WHERE email = 'owner@an.test'").wallet_kobo;
const txn = ref => get('SELECT status, total_kobo FROM transactions WHERE ref = ?', ref);
const via = ref => get('SELECT provider, provider_ref FROM provider_orders WHERE ref = ?', ref);
const report = (token, body) => realFetch(`${base}/webhooks/airtimenigeria/${token}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

before(async () => {
  await new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api`; r(); }); });
  const s = await owner('/auth/signup', { method: 'POST', body: { name: 'Shop Owner', email: 'owner@an.test', phone: '08031234567', password: 'Secret123!', agree: true } });
  const u = (await owner('/auth/verify', { method: 'POST', body: { code: s.data.verification.devCode } })).data.user;
  await owner('/me/pin', { method: 'POST', body: { pin: '2580' } });
  const a = await owner('/admin-auth/start', { method: 'POST', body: { password: 'Secret123!' } });
  await owner('/admin-auth/confirm', { method: 'POST', body: { code: a.data.devCode } });
  await owner(`/admin/users/${u.id}/wallet`, { method: 'POST', body: { direction: 'credit', amount: '20000', note: 'Test float' } });
  await owner('/admin/provider/sync', { method: 'POST', body: { markupPercent: 5, minProfit: 10 } });
});

test('AirtimeNigeria is linked to the same normal plans; the cheapest cost sets the price; special and extra plans are not added', async () => {
  const s = await sync();
  assert.deepEqual([s.airtimenigeria.linked, s.airtimenigeria.cheapest], [2, 1], JSON.stringify(s.airtimenigeria));
  const one = byAn('mtn_sme_1gb');
  assert.deepEqual([one.pg_plan_id, one.pg_cost_kobo, one.an_cost_kobo, one.cost_kobo, one.price_kobo], ['15', 41500, 40000, 40000, 42000], '₦400 + 5% → ₦420');
  const two = byAn('mtn_cg_2gb');
  assert.deepEqual([two.pg_plan_id, two.cost_kobo, two.price_kobo], ['99', 80000, 84000], 'Pairgate is cheaper here: its cost stays');
  assert.equal(byAn('mtn_tiktok_1gb'), undefined);
  assert.equal(byAn('mtn_big'), undefined);
  assert.equal(get(`SELECT COUNT(*) AS n FROM plans WHERE active = 1 AND network = 'MTN' AND an_code IS NULL AND pg_plan_id IS NULL`).n, 0, 'nothing new for customers');
  const again = await sync();
  assert.deepEqual([again.airtimenigeria.linked, again.airtimenigeria.unlinked], [2, 0], 'a second run keeps the same links');
  assert.equal(byAn('mtn_sme_1gb').id, one.id);
});

test('an order goes to AirtimeNigeria when it is the cheapest, never paying more than the customer paid plus the allowed small loss', async () => {
  anMode = 'ok';
  const id = byAn('mtn_sme_1gb').id, pg0 = pgBuys(), w0 = wallet();
  const r = await buy(id);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const sent = anBuys().at(-1).body;
  // paid ₦420 + the ₦30 small loss allowed by default (Admin › Store switches)
  assert.deepEqual([sent.package_code, sent.phone, sent.max_amount, sent.process_type, sent.customer_reference], ['mtn_sme_1gb', '08031112222', '450', 'instant', r.data.transaction.ref]);
  assert.ok(sent.callback_url.endsWith(`/api/webhooks/airtimenigeria/${an.anCallbackToken()}`));
  assert.equal(pgBuys(), pg0, 'Pairgate not used');
  assert.equal(via(r.data.transaction.ref).provider, 'airtimenigeria');
  assert.equal(w0 - wallet(), 42000);
});

test('a refusal (e.g. its price went above what the customer paid) goes to Pairgate; a dearer AirtimeNigeria is only a backup', async () => {
  anMode = 'refuse';
  const pg0 = pgBuys();
  const r = await buy(byAn('mtn_sme_1gb').id);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(pgBuys(), pg0 + 1, 'Pairgate (₦415 ≤ ₦420 paid) delivered it');
  assert.equal(via(r.data.transaction.ref).provider, 'pairgate');
  anMode = 'ok';
  const n0 = anBuys().length;
  const r2 = await buy(byAn('mtn_cg_2gb').id);
  assert.equal(r2.status, 200);
  assert.equal(anBuys().length, n0, 'Pairgate is cheaper for 2GB: AirtimeNigeria not called');
});

test('a failed delivery in the reply is refunded or sent elsewhere at once', async () => {
  anMode = 'failed';
  const pg0 = pgBuys();
  const r = await buy(byAn('mtn_sme_1gb').id);
  assert.equal(r.status, 200);
  assert.equal(pgBuys(), pg0 + 1, 'Pairgate delivered it instead');
  anMode = 'ok';
});

test('no answer: the order waits for AirtimeNigeria’s delivery report; a fake report address is refused', async () => {
  anMode = 'down';
  const pg0 = pgBuys(), w0 = wallet();
  const r = await buy(byAn('mtn_sme_1gb').id);
  const ref = r.data.transaction?.ref || r.data.ref;
  assert.ok(ref, JSON.stringify(r.data));
  assert.equal(pgBuys(), pg0, 'never sent to a second supplier while the first may still deliver');
  assert.equal(txn(ref).status, 'pending');
  assert.equal((await report('0'.repeat(32), { customer_reference: ref, delivery_status: 'failed' })).status, 404);
  await checkPendingOrders({ minAgeMs: 0 });
  assert.equal(txn(ref).status, 'pending', 'no report yet: still waiting');
  assert.equal((await report(an.anCallbackToken(), { reference: 'an-x', customer_reference: ref, delivery_status: 'failed', gateway_response: 'Not delivered' })).status, 200);
  await checkPendingOrders({ minAgeMs: 0 });
  assert.notEqual(txn(ref).status, 'pending');
  assert.equal(wallet(), w0, 'refunded');

  const r2 = await buy(byAn('mtn_sme_1gb').id);
  const ref2 = r2.data.transaction?.ref || r2.data.ref;
  await report(an.anCallbackToken(), { customer_reference: ref2, data: { recipient: '2348031112222', status: 'success', delivery_status: 'success' } });
  await checkPendingOrders({ minAgeMs: 0 });
  assert.equal(txn(ref2).status, 'success');
  anMode = 'ok';
});

test('accepted but still delivering: never shown as successful; its delivery report finishes it at once (delivered → success, failed → refunded)', async () => {
  anMode = 'processing';
  const pg0 = pgBuys(), w0 = wallet();
  const r = await buy(byAn('mtn_sme_1gb').id);
  const ref = r.data.transaction?.ref || r.data.ref;
  assert.equal(txn(ref).status, 'pending', JSON.stringify(r.data));
  assert.equal(pgBuys(), pg0, 'not sent to a second supplier');
  assert.equal(via(ref).provider, 'airtimenigeria');
  await checkPendingOrders({ minAgeMs: 0 });
  assert.equal(txn(ref).status, 'pending', 'no delivery report yet');
  assert.equal((await report(an.anCallbackToken(), { customer_reference: ref, delivery_status: 'success' })).status, 200);
  for (let i = 0; i < 50 && txn(ref).status === 'pending'; i++) await new Promise(res => setTimeout(res, 20));
  assert.equal(txn(ref).status, 'success', 'finished by the report, without waiting for the 2-minute check');
  assert.equal(get('SELECT cost_kobo FROM transactions WHERE ref = ?', ref).cost_kobo, 40000, 'its cost is kept, so the profit shows');

  const r2 = await buy(byAn('mtn_sme_1gb').id);
  const ref2 = r2.data.transaction?.ref || r2.data.ref;
  assert.equal(txn(ref2).status, 'pending');
  const w1 = wallet();
  await report(an.anCallbackToken(), { customer_reference: ref2, delivery_status: 'failed', gateway_response: 'Number not eligible' });
  for (let i = 0; i < 50 && txn(ref2).status === 'pending'; i++) await new Promise(res => setTimeout(res, 20));
  assert.notEqual(txn(ref2).status, 'pending');
  assert.equal(wallet(), w1 + txn(ref2).total_kobo, 'refunded automatically');
  assert.ok(w0 > wallet());
  anMode = 'ok';
});

test('a late failure report never refunds an order already shown as successful by itself', async () => {
  anMode = 'ok';
  const r = await buy(byAn('mtn_sme_1gb').id);
  const ref = r.data.transaction.ref, w0 = wallet();
  assert.equal((await report(an.anCallbackToken(), { customer_reference: ref, delivery_status: 'failed' })).status, 200);
  assert.equal(txn(ref).status, 'success');
  assert.equal(wallet(), w0);
});

test('the owner sees the AirtimeNigeria balance', async () => {
  assert.equal(await an.anBalance(), 1000);
});
