// Social Boost and Bulk SMS through Bigisub, with a fake Bigisub (tests never call the real one).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-boost-'));
Object.assign(process.env, {
  VTU_PROVIDER: 'mock', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '', PAYSTACK_SECRET_KEY: '',
  DB_FILE: path.join(tmp, 'b.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'owner@boost.test', BACKUP_KEEP: '0', PUBLIC_URL: 'https://shop.example.test',
  REQUIRE_EMAIL_VERIFICATION: 'false', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '', TELEGRAM_BOT_TOKEN: '',
  WELCOME_BONUS: '0', REFERRAL_BONUS: '0', GEMINI_API_KEY: '', GROQ_API_KEY: '', ANTHROPIC_API_KEY: '',
  BIGISUB_API_KEY: 'test-bigisub-key', SIZZLE_API_KEY: '', BULKSMS_API_TOKEN: '', SMS_PROVIDER: '', BOOST_MARKUP: '30', BOOST_MIN_CHARGE: '100',
});
const realLog = console.log, realErr = console.error;
console.log = (...a) => { if (!String(a[0]).includes('[mail]')) realLog(...a); };
console.error = (...a) => { if (!/^\[(purchase|boost)\]/.test(String(a[0]))) realErr(...a); };
const { app } = await import('../server.js');
const { get, run } = await import('../src/db.js');
const { setBigisubFetch } = await import('../src/providers/bigisub.js');
const { checkBoostOrders, _setBoostCache, boostPrice } = await import('../src/boost.js');
const { smsVia, smsReady } = await import('../src/sms.js');

let server, base;
const calls = [];
let orderReply = () => ({ status: 201, body: { success: true, data: { order: { tran_id: 'SOCL_1', status: 'pending', total_amount: 50 } } } });
let statusReply = {};
const SERVICES = [
  { id: 11814, name: 'Instagram Likes | Real Accounts 🚀', platform: 'instagram', category: 'Instagram Likes', price: '0.50', price_display: { amount: 495, unit: 'per 1000', per_unit_price: 0.5 }, pricing_model: 'per_1000', min_quantity: 100, max_quantity: 100000, is_active: true, service_type: 'Default', requires_custom_text: false },
  { id: 9801, name: 'Instagram Custom Comments', platform: 'instagram', category: 'Instagram Comments', price_display: { amount: 9000 }, pricing_model: 'per_1000', min_quantity: 10, max_quantity: 1000, is_active: true, service_type: 'Custom Comments', requires_custom_text: true },
  { id: 500, name: 'TikTok Followers', platform: 'tiktok', category: 'TikTok Followers', price_display: { amount: 2500 }, pricing_model: 'per_1000', min_quantity: 100, max_quantity: 20000, is_active: true },
  { id: 501, name: 'Old service', platform: 'tiktok', category: 'TikTok Views', price_display: { amount: 10 }, pricing_model: 'per_1000', min_quantity: 100, max_quantity: 20000, is_active: false },
];
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
before(async () => {
  setBigisubFetch(async (url, opts) => {
    const u = new URL(url); calls.push({ path: u.pathname + u.search, method: opts.method, body: opts.body ? JSON.parse(opts.body) : null, auth: opts.headers.Authorization });
    if (u.pathname === '/api/v2/marketinghub/services/') return json(200, u.searchParams.get('page') === '1' ? { count: 4, next: 'https://api.bigisub.ng/api/v2/marketinghub/services/?page=2', results: SERVICES.slice(0, 2) } : { count: 4, next: null, results: SERVICES.slice(2) });
    if (u.pathname === '/api/v2/marketinghub/order/create/') { const r = orderReply(); return json(r.status, r.body); }
    if (u.pathname === '/api/v2/marketinghub/order/status/') return json(200, { success: true, data: { order: { tran_id: u.searchParams.get('order_id'), ...(statusReply[u.searchParams.get('order_id')] || { status: 'processing' }) } } });
    if (u.pathname === '/api/v2/communications/sms/send/') return json(201, { success: true, data: { job_id: 'JOB9', total_cost: 13, total_recipients: 2, status: 'processing' } });
    if (u.pathname.startsWith('/api/v2/communications/sms/job/')) return json(200, { success: true, data: { status: 'completed', recipients: [{ phone_number: '08031234567', status: 'delivered' }, { phone_number: '08031234568', status: 'failed' }] } });
    if (u.pathname === '/api/v2/financial/wallet/balance/') return json(200, { success: true, data: { balance: '1500.00', pending_amount: '100.00' } });
    return json(404, { detail: 'nope' });
  });
  _setBoostCache(null);
  await new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api`; r(); }); });
});
after(() => { setBigisubFetch(null); server.close(); console.log = realLog; console.error = realErr; try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows */ } });

function client() {
  let cookie = '';
  return async (p, { method = 'GET', body } = {}) => {
    const res = await fetch(base + p, { method, headers: { 'X-MT-Client': 'web', ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const set = res.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
    let data = null; try { data = await res.json(); } catch { /* empty */ }
    return { status: res.status, data };
  };
}
const ada = client();
let adaId;
const wallet = () => get('SELECT wallet_kobo FROM users WHERE id = ?', adaId).wallet_kobo;
const boost = body => ada('/purchase', { method: 'POST', body: { service: 'boost', pin: '2580', ...body } });

test('setup: a customer with a PIN and ₦5,000', async () => {
  await ada('/auth/signup', { method: 'POST', body: { name: 'Ada Obi', email: 'ada@boost.test', phone: '08031110001', password: 'Secret123!', agree: true } });
  await ada('/me/pin', { method: 'POST', body: { pin: '2580' } });
  await ada('/wallet/fund', { method: 'POST', body: { amount: '5000' } });
  adaId = (await ada('/me')).data.user.id;
  assert.equal(wallet(), 500000);
});

test('the Social Boost list: only link + quantity services, our price on top, every page loaded', async () => {
  const r = await ada('/boost');
  assert.equal(r.status, 200);
  assert.equal(r.data.ready, true);
  assert.equal(r.data.minCharge, 100);
  const ids = r.data.platforms.flatMap(p => p.services.map(s => s.id));
  assert.deepEqual(ids.sort(), ['11814', '500'], 'custom-comment and inactive services are left out');
  assert.equal(r.data.platforms[0].id, 'instagram');
  const likes = r.data.platforms[0].services[0];
  assert.equal(likes.per1000, 643.5, '₦495 + 30%');
  assert.ok(!/🚀/.test(likes.name));
  assert.ok(calls.every(c => c.auth === 'Token test-bigisub-key'));
  assert.equal((await ada('/bootstrap')).data.config.boostReady, true);
});

test('price: markup, ₦100 minimum, never below cost', () => {
  const svc = { costPer1000Kobo: 49500 };
  assert.deepEqual(boostPrice(svc, 1000), { costKobo: 49500, priceKobo: 64350 });
  assert.deepEqual(boostPrice(svc, 100), { costKobo: 4950, priceKobo: 10000 }, 'small orders pay the ₦100 minimum');
});

test('a boost order is paid from the wallet and placed with Bigisub', async () => {
  const w0 = wallet();
  const r = await boost({ serviceId: 11814, link: 'https://www.instagram.com/p/abc123/', quantity: '1000' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(wallet(), w0 - 64350);
  const sent = calls.find(c => c.path === '/api/v2/marketinghub/order/create/');
  assert.deepEqual(sent.body, { service_id: 11814, link: 'https://www.instagram.com/p/abc123/', quantity: 1000 });
  const row = get('SELECT * FROM boost_orders WHERE user_id = ?', adaId);
  assert.equal(row.order_id, 'SOCL_1');
  const t = get('SELECT * FROM transactions WHERE ref = ?', row.ref);
  assert.equal(t.status, 'success'); assert.equal(t.cost_kobo, 5000, 'the cost Bigisub reports is kept for profit reports');
  const list = await ada('/boost');
  assert.equal(list.data.orders.length, 1);
});

test('wrong link, quantity out of range or unknown service: refused before any money moves', async () => {
  const w0 = wallet();
  assert.equal((await boost({ serviceId: 11814, link: 'https://www.tiktok.com/@ada', quantity: '1000' })).data.field, 'link');
  assert.equal((await boost({ serviceId: 11814, link: 'instagram.com/p/x', quantity: '1000' })).data.field, 'link');
  assert.equal((await boost({ serviceId: 11814, link: 'https://instagram.com/p/x', quantity: '50' })).data.field, 'quantity');
  assert.equal((await boost({ serviceId: 9801, link: 'https://instagram.com/p/x', quantity: '50' })).data.field, 'service');
  assert.equal(wallet(), w0);
});

test('Bigisub refuses the order: the wallet is refunded at once', async () => {
  orderReply = () => ({ status: 400, body: { success: false, message: 'Invalid link' } });
  const w0 = wallet();
  const r = await boost({ serviceId: 500, link: 'https://www.tiktok.com/@ada', quantity: '200' });
  assert.equal(r.status, 502);
  assert.equal(wallet(), w0);
  orderReply = () => ({ status: 201, body: { success: true, data: { order: { tran_id: 'SOCL_2', status: 'pending' } } } });
});

test('cancelled orders are refunded in full, partial ones for the undelivered part, each only once', async () => {
  assert.equal((await boost({ serviceId: 500, link: 'https://www.tiktok.com/@ada', quantity: '1000' })).status, 200); // ₦3,250
  const w0 = wallet();
  statusReply = { SOCL_1: { status: 'partial', remains: 250 }, SOCL_2: { status: 'cancelled' } };
  await checkBoostOrders({ force: true });
  assert.equal(wallet(), w0 + Math.round(64350 * 250 / 1000) + 325000);
  assert.equal(get(`SELECT status FROM boost_orders WHERE order_id = 'SOCL_2'`).status, 'cancelled');
  assert.equal(get(`SELECT t.status FROM transactions t JOIN boost_orders b ON b.ref = t.ref WHERE b.order_id = 'SOCL_2'`).status, 'refunded', 'fully refunded: no longer a sale');
  assert.equal(get(`SELECT t.status FROM transactions t JOIN boost_orders b ON b.ref = t.ref WHERE b.order_id = 'SOCL_1'`).status, 'success', 'part refunded: still a (smaller) sale');
  await checkBoostOrders({ force: true });
  assert.equal(wallet(), w0 + Math.round(64350 * 250 / 1000) + 325000, 'finished orders are not checked or refunded again');
  const refunds = get(`SELECT COUNT(*) AS n FROM transactions WHERE user_id = ? AND service = 'refund'`, adaId).n;
  assert.equal(refunds, 2);
});

test('Bulk SMS goes through Bigisub when there is no BulkSMSNigeria token', async () => {
  assert.equal(smsVia(), 'bigisub'); assert.equal(smsReady(), true);
  const r = await ada('/purchase', { method: 'POST', body: { service: 'sms', pin: '2580', sender: 'MasterVTU', numbers: '08031234567, 08031234568', message: 'Hello from the test' } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const sent = calls.find(c => c.path === '/api/v2/communications/sms/send/');
  assert.deepEqual(sent.body, { recipients: ['08031234567', '08031234568'], message: 'Hello from the test', sender_name: 'MasterVTU' });
  const ref = get(`SELECT ref FROM sms_messages WHERE user_id = ?`, adaId).ref;
  assert.equal(get('SELECT message_id FROM sms_messages WHERE ref = ?', ref).message_id, 'JOB9');
  const rep = await ada('/sms/report/' + ref);
  assert.deepEqual(rep.data.report.summary, { total: 2, delivered: 1, pending: 0, failed: 1 });
});

test('the smallest quantity is raised so every order is worth at least ₦25 to Bigisub', async () => {
  const { boostMinQty } = await import('../src/boost.js');
  assert.equal(boostMinQty({ min: 10, max: 5000, costPer1000Kobo: 100_000 }), 25, '₦1,000 per 1,000 → 25 needed for ₦25');
  assert.equal(boostMinQty({ min: 100, max: 5000, costPer1000Kobo: 100_000 }), 100, 'own minimum already enough');
  assert.equal(boostMinQty({ min: 10, max: 20, costPer1000Kobo: 100_000 }), 20, 'never above the maximum');
  const q = boostMinQty({ min: 10, max: 5000, costPer1000Kobo: 1_100 }); // ₦11 per 1,000 (the failed order)
  assert.ok(q * 1_100 / 1000 >= 2500);
});
