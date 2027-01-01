// Husmodata as the third data supplier: matched to Pairgate's plans, the cheaper supplier tried first, backups only
// without a loss, unknown outcomes never sent twice. Husmodata, Pairgate and ClubKonnect are all faked.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-hm-'));
Object.assign(process.env, {
  DB_FILE: path.join(tmp, 'hm.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'owner@hm.test', BACKUP_KEEP: '0',
  REQUIRE_EMAIL_VERIFICATION: 'true', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '', WELCOME_BONUS: '0',
  VTU_PROVIDER: 'clubkonnect', CLUBKONNECT_USER_ID: 'CKTEST1', CLUBKONNECT_API_KEY: 'test-ck-key', CLUBKONNECT_POLL_MS: '5,5,5',
  PAIRGATE_API_KEY: 'PGTEST-key', PAIRGATE_ENABLED: 'true', PAIRGATE_NETWORKS: 'MTN', PAIRGATE_MIN_GAP_MS: '0', PAIRGATE_SYNC_GAP_MS: '0', PAIRGATE_POLL_MS: '5,5,5',
  HUSMODATA_API_KEY: 'HMTEST-key', HUSMODATA_ENABLED: 'true', HUSMODATA_POLL_MS: '5,5,5',
  GEMINI_API_KEY: '', GROQ_API_KEY: '', ANTHROPIC_API_KEY: '', TELEGRAM_BOT_TOKEN: '',
});
const realLog = console.log, realErr = console.error, realWarn = console.warn;
console.log = (...a) => { if (!String(a[0]).includes('[mail]')) realLog(...a); };
console.error = (...a) => { if (!/^\[(purchase|pending)\]/.test(String(a[0]))) realErr(...a); };
console.warn = (...a) => { if (process.env.DBG || !/^\[(pairgate|husmodata|data)\]/.test(String(a[0]))) realWarn(...a); };

/* ---------- Fakes ---------- */
const realFetch = globalThis.fetch;
const ckCalls = [], pgCalls = [], hmCalls = [];
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json' } });
const CK_PLANS = { MOBILE_NETWORK: { MTN: [{ ID: '01', PRODUCT: [
  { PRODUCT_CODE: '10', PRODUCT_ID: '1000.00', PRODUCT_NAME: '1GB - Monthly (SME Data)', PRODUCT_AMOUNT: '563.00', DATA_TYPE: 'SME' },
] }] } };
const PG_PLANS = { SME: [{ plan_id: '15', name: '1GB (SME)', price: 415, duration: 30 }], CG: [{ plan_id: '99', name: '2GB (CG)', price: 800, duration: 30 }], GIFTING: [], AWOOF: [] };
const hmPlan = (id, type, size, days, amount) => ({ id: id + 1000, dataplan_id: String(id), network: 1, plan_type: type, plan_network: 'MTN', month_validate: `--- ${days}`, plan: size, plan_amount: amount });
// Husmodata's real shape: each network's plans grouped by type, with "ALL" repeating them.
const MTN = [
  hmPlan(201, 'SME', '1.0GB', '30days', '380.0'),               // cheaper than Pairgate's ₦415 → orders go here
  hmPlan(204, 'SME2', '1.0GB', '30 days', '395.0'),             // same plan, dearer → ignored
  hmPlan(202, 'CORPORATE GIFTING', '2.0GB', '30 days', '900.0'), // dearer than Pairgate's ₦800 → Pairgate first
  hmPlan(203, 'AWOOF GIFTING', '500.0MB', '1 days', '100.0'),   // Pairgate doesn't sell it → added
  { ...hmPlan(205, 'SME', '1.0GB', '30days Night Plan', '150.0') }, // a night plan: never stands in for the normal 1GB
];
const HM_PLANS = {
  MTN_PLAN: { SME: MTN.filter(p => /SME/.test(p.plan_type)), GIFTING: MTN.filter(p => /GIFTING/.test(p.plan_type)), ALL: MTN },
  GLO_PLAN: { ALL: [{ ...hmPlan(301, 'GIFTING', '1.0GB', '30 days', '200.0'), network: 2 }] }, // Glo isn't on Pairgate here → ignored
};
let hmWallet = 4321; // Husmodata wallet (₦)
let hmMode = 'ok'; // ok | refuse | down | down-but-placed | processing
const hmHistory = []; // newest first, like Husmodata's GET /api/data/
const hmStatus = new Map();
let seq = 0;
async function hmFetch(url, opts = {}) {
  const u = new URL(String(url));
  assert.equal(u.hostname, 'husmodata.com');
  assert.equal(opts.headers.Authorization, 'Token HMTEST-key');
  const body = opts.body ? JSON.parse(opts.body) : null;
  hmCalls.push({ method: opts.method, path: u.pathname, body });
  if (u.pathname === '/api/user/') return json({ user: { wallet_balance: hmWallet, user_type: 'API' }, Dataplans: HM_PLANS });
  if (opts.method === 'POST' && u.pathname === '/api/data/') {
    if (hmMode === 'down') throw new TypeError('fetch failed');
    if (hmMode === 'down-but-placed') { // Husmodata took the order but its answer never arrived
      const id = 5000 + (++seq);
      hmStatus.set(String(id), 'successful');
      hmHistory.unshift({ id, mobile_number: body.mobile_number, plan: body.plan, Status: 'successful', plan_amount: '380.0', create_date: new Date().toISOString() });
      return new Response('Bad gateway', { status: 502 });
    }
    if (hmMode === 'refuse') return json({ error: ['Insufficient balance'] }, 400);
    if (hmMode === 'refuse-number') return json({ error: ['Invalid mobile number for this network'] }, 400);
    if (hmMode === 'bad-plan') return json({ error: ['MTN plan ID is not valid.'] }, 400);
    const id = 5000 + (++seq);
    hmStatus.set(String(id), hmMode === 'processing' ? 'processing' : 'successful');
    return json({ id, network: body.network, mobile_number: body.mobile_number, plan: body.plan, Status: hmStatus.get(String(id)), plan_amount: '380.0', Ported_number: true });
  }
  if (opts.method === 'GET' && u.pathname === '/api/data/') return json({ count: hmHistory.length, next: null, previous: null, results: hmHistory });
  const m = /^\/api\/data\/(\d+)$/.exec(u.pathname);
  if (m) return hmStatus.has(m[1]) ? json({ id: Number(m[1]), Status: hmStatus.get(m[1]), plan_amount: '380.0' }) : json({ detail: 'Not found.' }, 404);
  return json({ detail: 'unknown' }, 404);
}
globalThis.fetch = async (url, opts = {}) => {
  const u = new URL(String(url));
  if (u.hostname === 'husmodata.com') throw new Error('Husmodata must be reached only through its replaceable fetch');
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
    if (u.pathname === '/api/v1/data/purchase') return json({ code: 200, status: 'success', data: { status: true, reference_code: 'TRXHM' + (++seq), amount: 415 } });
    if (u.pathname === '/api/v1/transaction/status') return json({ code: 200, status: 'success', data: { status: 'successful', amount: 415 } });
  }
  return realFetch(url, opts);
};

const { setHusmodataFetch } = await import('../src/providers/husmodata.js');
setHusmodataFetch(hmFetch);
const { app } = await import('../server.js');
const { checkPendingOrders } = await import('../src/pending.js');
const { get, run } = await import('../src/db.js');
const { default: config } = await import('../src/config.js');

let server, base;
after(() => { server.close(); setHusmodataFetch(null); globalThis.fetch = realFetch; console.log = realLog; console.error = realErr; console.warn = realWarn; try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows */ } });

function client() {
  let cookie = '';
  return async (pth, { method = 'GET', body, ip } = {}) => {
    const res = await realFetch(base + pth, {
      method,
      headers: { 'X-MT-Client': 'web', ...(ip ? { 'X-Forwarded-For': ip } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    let data = null; try { data = await res.json(); } catch { /* empty */ }
    return { status: res.status, data };
  };
}
const owner = client();
let monthly;
const plan = id => get('SELECT * FROM plans WHERE id = ?', id);
const byHm = id => get('SELECT * FROM plans WHERE hm_plan_id = ?', id);
const sync = async () => (await owner('/admin/pairgate/sync', { method: 'POST', body: {} })).data.summary;
let buyIp = null; // the last tests buy from other addresses, so the 20-a-minute purchase limit isn't reached
const buy = planId => owner('/purchase', { method: 'POST', body: { pin: '2580', service: 'data', planId, phone: '08031112222' }, ip: buyIp && `10.9.${buyIp[0]}.${++buyIp[1]}` });
const hmBuys = () => hmCalls.filter(c => c.method === 'POST').length;
const pgBuys = () => pgCalls.filter(c => c.path === '/api/v1/data/purchase').length;
const ckBuys = () => ckCalls.filter(c => c.ep === 'APIDatabundleV1.asp').length;
const wallet = () => get("SELECT wallet_kobo FROM users WHERE email = 'owner@hm.test'").wallet_kobo;
const via = ref => get('SELECT provider, provider_ref FROM provider_orders WHERE ref = ?', ref);

before(async () => {
  await new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api`; r(); }); });
  const s = await owner('/auth/signup', { method: 'POST', body: { name: 'Shop Owner', email: 'owner@hm.test', phone: '08031234567', password: 'Secret123!', agree: true } });
  const u = (await owner('/auth/verify', { method: 'POST', body: { code: s.data.verification.devCode } })).data.user;
  await owner('/me/pin', { method: 'POST', body: { pin: '2580' } });
  const a = await owner('/admin-auth/start', { method: 'POST', body: { password: 'Secret123!' } });
  await owner('/admin-auth/confirm', { method: 'POST', body: { code: a.data.devCode } });
  await owner(`/admin/users/${u.id}/wallet`, { method: 'POST', body: { direction: 'credit', amount: '20000', note: 'Test float' } });
  await owner('/admin/provider/sync', { method: 'POST', body: { markupPercent: 5, minProfit: 10 } });
  monthly = (await owner('/admin/plans')).data.plans.find(p => p.code === '10').id;
});

test('Husmodata is matched to Pairgate’s plans: the cheaper cost sets the price; Husmodata-only plans are added', async () => {
  const s = await sync();
  assert.deepEqual([s.husmodata.linked, s.husmodata.cheaper, s.husmodata.added], [2, 1, 2], JSON.stringify(s.husmodata));
  const m = plan(monthly);
  assert.deepEqual([m.pg_plan_id, m.hm_plan_id, m.hm_network, m.hm_cost_kobo, m.pg_cost_kobo, m.cost_kobo, m.price_kobo], ['15', '201', 1, 38000, 41500, 38000, 40000],
    'the cheaper SME 1GB (₦380, not SME2 ₦395) is linked; ₦380 + 5% → ₦400');
  const cg = byHm('202');
  assert.deepEqual([cg.pg_plan_id, cg.cost_kobo, cg.price_kobo], ['99', 80000, 84000], 'Pairgate is cheaper here: its cost stays');
  const aw = byHm('203');
  assert.deepEqual([aw.network, aw.type, aw.size, aw.validity, aw.cost_kobo, aw.price_kobo, aw.active, aw.pg_plan_id, aw.provider_code], ['MTN', 'Awoof', '500MB', '1 day', 10000, 11000, 1, null, null]);
  assert.equal(byHm('204'), undefined);
  const night = byHm('205');
  assert.deepEqual([night.size, night.hm_name, night.pg_plan_id, night.cost_kobo, night.active], ['1GB', '1GB Night Plan', null, 15000, 1], 'its own plan, not linked to the normal 1GB');
  assert.equal(byHm('301'), undefined, 'Glo isn’t on Pairgate: Husmodata isn’t matched there');
  const cat = (await owner('/catalog')).data.plans.filter(p => p.network === 'MTN');
  assert.equal(cat.length, 4, 'customers see one plan per offer, no duplicates');
  assert.equal(cat.find(p => p.id === night.id).providerName, '1GB Night Plan', 'the app shows it under Night');
  const again = await sync();
  assert.deepEqual([again.husmodata.linked, again.husmodata.added], [0, 0], 'a second run changes nothing');
});

test('admin sees both suppliers’ costs and the profit on the cheaper one', async () => {
  const p = (await owner('/admin/pairgate')).data;
  assert.equal(p.husmodata.enabled, true);
  const m = p.plans.find(x => x.id === monthly);
  assert.deepEqual([m.pgCost, m.hmCost, m.cost, m.price], [415, 380, 380, 400]);
  assert.ok(p.plans.some(x => x.hmCost === 100 && x.pgCost == null), 'the Husmodata-only plan is listed');
  const money = (await owner('/admin/money')).data;
  const hm = (money.suppliers || []).find(x => x.name === 'Husmodata');
  if (hm) assert.equal(hm.balance, 4321);
});

test('an order goes to the cheapest supplier: Husmodata for the SME 1GB, with the real cost recorded', async () => {
  hmMode = 'ok';
  const pg0 = pgBuys(), ck0 = ckBuys();
  const r = await buy(monthly);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const call = hmCalls.findLast(c => c.method === 'POST');
  assert.deepEqual(call.body, { network: 1, mobile_number: '08031112222', plan: 201, Ported_number: true });
  assert.deepEqual([pgBuys(), ckBuys()], [pg0, ck0], 'nobody else was asked');
  assert.equal(via(r.data.transaction.ref).provider, 'husmodata');
  const t = get('SELECT status, cost_kobo FROM transactions WHERE ref = ?', r.data.transaction.ref);
  assert.deepEqual([t.status, t.cost_kobo], ['success', 38000]);
});

test('…and Pairgate for the CG 2GB, where Pairgate is cheaper', async () => {
  const hm0 = hmBuys();
  const r = await buy(byHm('202').id);
  assert.equal(r.status, 200);
  assert.equal(hmBuys(), hm0);
  assert.equal(via(r.data.transaction.ref).provider, 'pairgate');
});

test('Husmodata refuses (the number) and every backup costs more than the allowed small loss: refunded', async () => {
  hmMode = 'refuse-number';
  const keep = config.backupMaxLoss, keepLow = config.lowWalletMaxLoss;
  const set = await owner('/admin/settings', { method: 'PATCH', body: { backupMaxLoss: 10 } }); // the owner changes it in Admin
  assert.equal(set.status, 200, JSON.stringify(set.data));
  assert.equal(set.data.settings.backupMaxLoss, 10);
  assert.equal(config.backupMaxLoss, 10);
  assert.equal((await owner('/admin/settings', { method: 'PATCH', body: { backupMaxLoss: 900 } })).status, 400, 'capped at ₦500');
  config.lowWalletMaxLoss = 0; // "save the order" limit off (after saving settings, which reloads them): only the small backup loss applies
  const pg0 = pgBuys(), ck0 = ckBuys(), w0 = wallet();
  const r = await buy(monthly); // paid ₦400; Pairgate ₦415 (₦15 more than paid, over the ₦10 allowed), ClubKonnect ₦563
  await owner('/admin/settings', { method: 'PATCH', body: { backupMaxLoss: keep } }); config.lowWalletMaxLoss = keepLow;
  assert.ok(r.status >= 400 || r.data?.transaction?.status === 'failed', JSON.stringify(r.data));
  assert.deepEqual([pgBuys(), ckBuys()], [pg0, ck0]);
  assert.equal(wallet(), w0, 'refunded');
});

test('Husmodata\u2019s wallet is empty: a backup delivers straight away even above the small loss (its own, larger limit)', async () => {
  hmMode = 'refuse'; // "Insufficient balance"
  const keep = config.backupMaxLoss, keepLow = config.lowWalletMaxLoss;
  await owner('/admin/settings', { method: 'PATCH', body: { backupMaxLoss: 10 } }); // Pairgate is ₦15 more than paid
  const set = await owner('/admin/settings', { method: 'PATCH', body: { lowWalletMaxLoss: 50 } });
  assert.equal(set.data.settings.lowWalletMaxLoss, 50);
  assert.equal((await owner('/admin/settings', { method: 'PATCH', body: { lowWalletMaxLoss: 5000 } })).status, 400, 'capped at ₦2,000');
  const pg0 = pgBuys(), w0 = wallet();
  const r = await buy(monthly);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(pgBuys(), pg0 + 1, 'Pairgate delivered it');
  assert.equal(via(r.data.transaction.ref).provider, 'pairgate');
  assert.equal(r.data.transaction.status, 'success');
  assert.ok(wallet() < w0, 'the customer paid for it');
  // Set to ₦0: an empty wallet is then treated like any refusal (only the small loss is allowed).
  await owner('/admin/settings', { method: 'PATCH', body: { lowWalletMaxLoss: 0 } });
  const pg1 = pgBuys(), w1 = wallet();
  const r2 = await buy(monthly);
  assert.ok(r2.status >= 400 || r2.data?.transaction?.status === 'failed', JSON.stringify(r2.data));
  assert.equal(pgBuys(), pg1); assert.equal(wallet(), w1, 'refunded');
  await owner('/admin/settings', { method: 'PATCH', body: { backupMaxLoss: keep, lowWalletMaxLoss: keepLow } });
});

test('Husmodata refuses and Pairgate costs a little more than paid (within ₦30): Pairgate delivers, small loss', async () => {
  hmMode = 'refuse';
  const pg0 = pgBuys(), ck0 = ckBuys();
  const r = await buy(monthly); // paid ₦400; Pairgate ₦415
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(pgBuys(), pg0 + 1);
  assert.equal(ckBuys(), ck0, 'ClubKonnect (₦163 more) is not used');
  assert.equal(via(r.data.transaction.ref).provider, 'pairgate');
});

test('Husmodata refuses and Pairgate costs no more than the customer paid: Pairgate delivers', async () => {
  await owner(`/admin/plans/${monthly}`, { method: 'PATCH', body: { price: 500 } });
  hmMode = 'refuse';
  const pg0 = pgBuys();
  const r = await buy(monthly);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(pgBuys(), pg0 + 1);
  assert.equal(via(r.data.transaction.ref).provider, 'pairgate');
});

test('Husmodata wallet too low for the order: not sent to it at all, Pairgate delivers straight away', async () => {
  const { forgetWallet } = await import('../src/providers/wallets.js');
  forgetWallet(); hmWallet = 200; hmMode = 'down'; // if it were sent to Husmodata the order would hang (pending)
  const hm0 = hmBuys(), pg0 = pgBuys();
  const r = await buy(monthly); // Husmodata ₦380 > its ₦200 wallet
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(hmBuys(), hm0, 'nothing sent to Husmodata');
  assert.equal(pgBuys(), pg0 + 1);
  assert.equal(via(r.data.transaction.ref).provider, 'pairgate');
  forgetWallet(); hmWallet = 4321;
});

test('Husmodata unreachable: pending, and NOT sent to Pairgate or ClubKonnect too', async () => {
  hmMode = 'down';
  const pg0 = pgBuys(), ck0 = ckBuys();
  const r = await buy(monthly);
  assert.equal(r.status, 202);
  assert.deepEqual([pgBuys(), ckBuys()], [pg0, ck0], 'no double delivery');
  assert.equal(via(r.data.transaction.ref).provider, 'husmodata');
  const res = await checkPendingOrders({ minAgeMs: 0 });
  assert.equal(get('SELECT status FROM transactions WHERE ref = ?', r.data.transaction.ref).status, 'pending', 'never refunded blindly');
  assert.equal(res.refunded, 0);
});

test('no answer from Husmodata but it took the order: found in its history and finished', async () => {
  hmMode = 'down-but-placed';
  const pg0 = pgBuys();
  const r = await buy(monthly);
  assert.equal(r.status, 202);
  assert.equal(pgBuys(), pg0, 'not sent anywhere else');
  await checkPendingOrders({ minAgeMs: 0 });
  assert.equal(get('SELECT status FROM transactions WHERE ref = ?', r.data.transaction.ref).status, 'success');
  assert.match(via(r.data.transaction.ref).provider_ref, /^50\d\d$/, 'the reference from the history is kept');
});

test('no answer and not in Husmodata’s history: waits 30 minutes, then refunds', async () => {
  hmMode = 'down';
  const r = await buy(monthly);
  const ref = r.data.transaction.ref;
  await checkPendingOrders({ minAgeMs: 0 });
  assert.equal(get('SELECT status FROM transactions WHERE ref = ?', ref).status, 'pending', 'too early to tell');
  run('UPDATE transactions SET created_at = ? WHERE ref = ?', new Date(Date.now() - 31 * 60_000).toISOString(), ref);
  await checkPendingOrders({ minAgeMs: 0 });
  assert.equal(get('SELECT status FROM transactions WHERE ref = ?', ref).status, 'failed', 'Husmodata never had it: refunded');
});

test('Husmodata still processing: pending, then finished (or refunded) by the background check', async () => {
  hmMode = 'processing';
  const a = await buy(monthly), b = await buy(monthly);
  assert.deepEqual([a.status, b.status], [202, 202]);
  hmStatus.set(via(a.data.transaction.ref).provider_ref, 'successful');
  hmStatus.set(via(b.data.transaction.ref).provider_ref, 'failed');
  await checkPendingOrders({ minAgeMs: 0 });
  assert.equal(get('SELECT status FROM transactions WHERE ref = ?', a.data.transaction.ref).status, 'success');
  assert.equal(get('SELECT status FROM transactions WHERE ref = ?', b.data.transaction.ref).status, 'failed');
});

test('a supplier with an order hanging over 10 minutes goes last for that network, until it is finished', async () => {
  const { slowSuppliers } = await import('../src/providers/index.js');
  const p0 = plan(monthly).price_kobo;
  run('UPDATE plans SET price_kobo = 45000 WHERE id = ?', monthly); // paid ₦450: Pairgate's ₦415 is covered
  try {
    hmMode = 'processing';
    const stuck = await buy(monthly);
    assert.equal(stuck.status, 202);
    const ref = stuck.data.transaction.ref;
    assert.equal(via(ref).provider, 'husmodata');
    assert.equal(slowSuppliers('MTN').size, 0, 'just sent: not slow yet');
    run('UPDATE transactions SET created_at = ? WHERE ref = ?', new Date(Date.now() - 15 * 60_000).toISOString(), ref);
    assert.deepEqual([...slowSuppliers('MTN')], ['husmodata']);
    assert.equal(slowSuppliers('Glo').size, 0, 'only the network with the hanging order');

    hmMode = 'ok';
    const hm0 = hmBuys(), pg0 = pgBuys();
    const next = await buy(monthly);
    assert.equal(next.status, 200, JSON.stringify(next.data));
    assert.equal(via(next.data.transaction.ref).provider, 'pairgate', 'sent to the other supplier first');
    assert.deepEqual([hmBuys(), pgBuys()], [hm0, pg0 + 1]);

    // When the other supplier would cost more than the customer paid (+ the small allowed loss), the slow one is still used.
    run('UPDATE plans SET price_kobo = 38000 WHERE id = ?', monthly);
    const third = await buy(monthly);
    assert.equal(third.status, 200, JSON.stringify(third.data));
    assert.equal(via(third.data.transaction.ref).provider, 'husmodata');

    // Checked while still processing (the owner is told once): it stays pending, nothing refunded.
    await checkPendingOrders({ minAgeMs: 0 });
    await checkPendingOrders({ minAgeMs: 0 });
    assert.equal(get('SELECT status FROM transactions WHERE ref = ?', ref).status, 'pending');
    // The hanging order is delivered: back to normal.
    hmStatus.set(via(ref).provider_ref, 'successful');
    await checkPendingOrders({ minAgeMs: 0 });
    assert.equal(get('SELECT status FROM transactions WHERE ref = ?', ref).status, 'success');
    assert.equal(slowSuppliers('MTN').size, 0);
  } finally { run('UPDATE plans SET price_kobo = ? WHERE id = ?', p0, monthly); }
});

test('a Husmodata-only plan that Husmodata refuses is refunded (nobody else sells it)', async () => {
  hmMode = 'refuse';
  const pg0 = pgBuys(), ck0 = ckBuys(), w0 = wallet();
  const r = await buy(byHm('203').id);
  assert.ok(r.status >= 400, JSON.stringify(r.data));
  assert.deepEqual([pgBuys(), ckBuys(), wallet()], [pg0, ck0, w0]);
});

test('Husmodata switched off: links undone, its own plans hidden, orders back on Pairgate; on again restores', async () => {
  hmMode = 'ok';
  config.husmodata.enabled = false;
  try {
    const s = await sync();
    assert.equal(s.husmodata.off, true);
    const m = plan(monthly);
    assert.deepEqual([m.hm_plan_id, m.cost_kobo], [null, 41500]);
    assert.equal(get("SELECT active FROM plans WHERE hm_plan_id = '203'").active, 0);
    const hm0 = hmBuys();
    const r = await buy(monthly);
    assert.equal(r.status, 200);
    assert.equal(hmBuys(), hm0, 'Husmodata is never used while switched off');
    assert.equal(via(r.data.transaction.ref).provider, 'pairgate');
  } finally { config.husmodata.enabled = true; }
  const s = await sync();
  assert.equal(s.husmodata.added, 0, 'the same Husmodata-only plan comes back (no duplicate)');
  assert.equal(byHm('203').active, 1);
  assert.equal(plan(monthly).hm_plan_id, '201');
});

test('every supplier refuses a plan: the same data comes from another plan of the same size (same or longer validity), within the “save the order” limit', async () => {
  // MTN 7GB SME (7 days) only at Husmodata; MTN 7GB CG (30 days) only at Pairgate, ₦60 dearer; a 7GB night plan must never stand in.
  run(`INSERT INTO plans (id, network, type, size, price_kobo, validity, active, cost_kobo, hm_plan_id, hm_network, hm_cost_kobo, provider_name) VALUES ('p_r_sme','MTN','SME','7GB',200000,'7 days',1,196000,'9901',1,196000,NULL)`);
  run(`INSERT INTO plans (id, network, type, size, price_kobo, validity, active, cost_kobo, pg_plan_id, pg_cost_kobo, pg_name) VALUES ('p_r_cg','MTN','CG','7GB',210000,'30 days',1,206000,'PG-R1',206000,'7GB CG')`);
  run(`INSERT INTO plans (id, network, type, size, price_kobo, validity, active, cost_kobo, pg_plan_id, pg_cost_kobo, pg_name) VALUES ('p_r_night','MTN','Gifting','7GB',50000,'30 days',1,40000,'PG-R2',40000,'7GB Night plan')`);
  hmMode = 'refuse-number'; // e.g. "main and backup gateways cannot handle this data transfer"
  const pg0 = pgBuys(), w0 = wallet();
  const r = await buy('p_r_sme');
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.transaction.status, 'success');
  assert.deepEqual(r.data.transaction.fields.find(f => f[0] === 'Delivered as'), ['Delivered as', 'MTN 7GB CG (30 days)']);
  assert.equal(pgBuys(), pg0 + 1);
  assert.equal(pgCalls.filter(c => c.path === '/api/v1/data/purchase').at(-1).body.plan_id, 'PG-R1', 'the CG plan, never the night plan');
  assert.equal(w0 - wallet(), 200000, 'the customer paid the SME price, nothing more');
  // Over the limit (₦60 dearer, limit ₦30): it fails and is refunded.
  const keepLow = config.lowWalletMaxLoss; config.lowWalletMaxLoss = 30;
  const w1 = wallet(), pg1 = pgBuys();
  const r2 = await buy('p_r_sme');
  config.lowWalletMaxLoss = keepLow; hmMode = 'ok';
  assert.ok(r2.status >= 400 || r2.data?.transaction?.status === 'failed', JSON.stringify(r2.data));
  assert.equal(pgBuys(), pg1); assert.equal(wallet(), w1, 'refunded');
  run(`UPDATE plans SET active = 0 WHERE id IN ('p_r_sme','p_r_cg','p_r_night')`);
});

test('Husmodata says the plan ID is not valid: its plan list is reloaded, and that ID is skipped for the next orders', async () => {
  const { resetHmBadPlans } = await import('../src/providers/index.js');
  const { syncHusmodata } = await import('../src/providers/husmodataSync.js');
  app.set('trust proxy', 1); buyIp = [1, 0];
  resetHmBadPlans();
  hmMode = 'bad-plan';
  const lists0 = hmCalls.filter(c => c.path === '/api/user/').length;
  const r = await buy(monthly); // Husmodata refuses the ID; Pairgate (₦15 over, within the small loss) delivers
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(via(r.data.transaction.ref).provider, 'pairgate');
  await syncHusmodata(); // the reload started in the background
  assert.ok(hmCalls.filter(c => c.path === '/api/user/').length > lists0, 'Husmodata plan list loaded again');
  const hm0 = hmBuys();
  const r2 = await buy(monthly);
  assert.equal(r2.status, 200);
  assert.equal(hmBuys(), hm0, 'the refused ID is not sent to Husmodata again for now');
  assert.equal(via(r2.data.transaction.ref).provider, 'pairgate');
  resetHmBadPlans(); hmMode = 'ok';
  const r3 = await buy(monthly);
  assert.equal(via(r3.data.transaction.ref).provider, 'husmodata', 'used again once the skip ends');
});

test('a plan every supplier refuses twice within an hour is hidden for an hour, then comes back', async () => {
  const { resetPlanPause } = await import('../src/planPause.js');
  resetPlanPause();
  run(`INSERT INTO plans (id, network, type, size, price_kobo, validity, active, cost_kobo, hm_plan_id, hm_network, hm_cost_kobo) VALUES ('p_pause','MTN','SME','9GB',300000,'30 days',1,290000,'9902',1,290000)`);
  const shown = async () => (await owner('/catalog')).data.plans.some(p => p.id === 'p_pause');
  assert.equal(await shown(), true);
  hmMode = 'refuse-number';
  const w0 = wallet();
  const a = await buy('p_pause');
  assert.ok(a.status >= 400 || a.data?.transaction?.status === 'failed', JSON.stringify(a.data));
  assert.equal(await shown(), true, 'one refusal: still on sale');
  const b = await buy('p_pause');
  assert.ok(b.status >= 400 || b.data?.transaction?.status === 'failed');
  assert.equal(wallet(), w0, 'both refunded');
  assert.ok(Date.parse(plan('p_pause').paused_until) > Date.now() + 50 * 60_000, 'paused for about an hour');
  assert.equal(await shown(), false, 'hidden from customers');
  const hm0 = hmBuys();
  const c = await buy('p_pause');
  assert.equal(c.status, 400);
  assert.match(c.data.error || c.data.message || JSON.stringify(c.data), /down at the network/);
  assert.equal(hmBuys(), hm0, 'nothing sent to any supplier');
  assert.equal(wallet(), w0, 'nothing charged');
  run("UPDATE plans SET paused_until = ? WHERE id = 'p_pause'", new Date(Date.now() - 1000).toISOString()); // the hour is over
  assert.equal(await shown(), true, 'back on sale');
  hmMode = 'ok';
  run("UPDATE plans SET active = 0 WHERE id = 'p_pause'");
});

test('refusals because a supplier wallet is empty never hide a plan', async () => {
  const { resetPlanPause } = await import('../src/planPause.js');
  resetPlanPause();
  run(`INSERT INTO plans (id, network, type, size, price_kobo, validity, active, cost_kobo, hm_plan_id, hm_network, hm_cost_kobo) VALUES ('p_nofund','MTN','SME','11GB',300000,'30 days',1,290000,'9903',1,290000)`);
  hmMode = 'refuse'; // "Insufficient balance"
  await buy('p_nofund'); await buy('p_nofund'); await buy('p_nofund');
  assert.equal(plan('p_nofund').paused_until, null);
  hmMode = 'ok'; buyIp = null; app.set('trust proxy', false);
  run("UPDATE plans SET active = 0 WHERE id = 'p_nofund'");
});
