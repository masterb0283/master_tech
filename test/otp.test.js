// Virtual numbers through Peyflex (fake Peyflex: tests never call the real one), and every supplier's balance on
// Admin › Money.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-otp-'));
Object.assign(process.env, {
  VTU_PROVIDER: 'mock', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '', PAYSTACK_SECRET_KEY: '',
  DB_FILE: path.join(tmp, 'o.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'owner@otp.test', BACKUP_KEEP: '0', PUBLIC_URL: 'https://shop.example.test',
  REQUIRE_EMAIL_VERIFICATION: 'false', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '', TELEGRAM_BOT_TOKEN: '',
  WELCOME_BONUS: '0', REFERRAL_BONUS: '0', GEMINI_API_KEY: '', GROQ_API_KEY: '', ANTHROPIC_API_KEY: '',
  PEYFLEX_API_KEY: 'test-peyflex-key', FIVESIM_API_KEY: '', GSUBZ_API_KEY: '', BIGISUB_API_KEY: 'test-bigisub-key', SIZZLE_API_KEY: '', HUSMODATA_API_KEY: '', BULKSMS_API_TOKEN: '', OTP_MARKUP: '20', OTP_MIN_PROFIT: '150',
});
const realLog = console.log, realErr = console.error;
console.log = (...a) => { if (!String(a[0]).includes('[mail]')) realLog(...a); };
console.error = (...a) => { if (!/^\[(purchase|otp)\]/.test(String(a[0]))) realErr(...a); };
const { app } = await import('../server.js');
const { get, run } = await import('../src/db.js');
const { setPeyflexFetch } = await import('../src/providers/peyflex.js');
const { setBigisubFetch } = await import('../src/providers/bigisub.js');
const { checkOtpOrders, otpPriceKobo, _resetOtpCache } = await import('../src/otp.js');
const { moneyNow } = await import('../src/finance.js');

let server, base, price = 1812;
const calls = [];
let statusReply = () => ({ status: 'SUCCESS', activation_status: 'waiting' });
let cancelReply = () => ({ status: 200, body: { status: 'SUCCESS', message: 'Cancelled and refunded' } });
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
before(async () => {
  setPeyflexFetch(async (url, opts) => {
    const u = new URL(url); calls.push({ path: u.pathname + u.search, method: opts.method, body: opts.body ? JSON.parse(opts.body) : null, auth: opts.headers.Authorization });
    if (u.pathname === '/api/otp/services/') return json(200, { status: 'SUCCESS', services: [{ id: 2, name: 'WhatsApp', icon: 'fa-brands fa-whatsapp', icon_color: '#25D366', is_featured: true, price_ngn: 788, validity_minutes: 18 }, { id: 30, name: '1688', icon: 'fa-brands fa-alipay', icon_color: '#FF6A00', is_featured: false, price_ngn: 644, validity_minutes: 18 }] });
    if (u.pathname === '/api/otp/countries/') return json(200, { status: 'SUCCESS', service_id: 2, countries: [{ id: 8, name: 'India', flag: '🇮🇳', iso: 'IN', price_ngn: 2804 }, { id: 19, name: 'Nigeria', flag: '🇳🇬', iso: 'NG', price_ngn: 1812 }] });
    if (u.pathname === '/api/otp/price/') return json(200, { status: 'SUCCESS', price_ngn: price, country_name: 'Nigeria', service_name: 'WhatsApp', validity_minutes: 18 });
    if (u.pathname === '/api/otp/purchase/') return json(200, { status: 'SUCCESS', reference: 'OTP-' + (calls.filter(c => c.path === '/api/otp/purchase/').length), phone_number: '+2348099990000', charged: price });
    if (u.pathname.startsWith('/api/otp/status/')) return json(200, statusReply(u.pathname.split('/')[4]));
    if (u.pathname.startsWith('/api/otp/cancel/')) { const r = cancelReply(); return json(r.status, r.body); }
    if (u.pathname === '/api/wallet/balance/') return json(200, { user_id: 1, email: 'x', wallet_credit: '1396.25' });
    return json(404, { detail: 'nope' });
  });
  setBigisubFetch(async url => (new URL(url).pathname === '/api/v2/financial/wallet/balance/' ? json(200, { success: true, data: { balance: '100.00', pending_amount: '0.00' } }) : json(404, {})));
  _resetOtpCache();
  await new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api`; r(); }); });
});
after(() => { setPeyflexFetch(null); setBigisubFetch(null); server.close(); console.log = realLog; console.error = realErr; try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows */ } });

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
const buy = body => ada('/purchase', { method: 'POST', body: { service: 'otp', pin: '2580', serviceId: 2, countryId: 19, ...body } });

test('setup', async () => {
  await ada('/auth/signup', { method: 'POST', body: { name: 'Ada Obi', email: 'ada@otp.test', phone: '08031110001', password: 'Secret123!', agree: true } });
  await ada('/me/pin', { method: 'POST', body: { pin: '2580' } });
  await ada('/wallet/fund', { method: 'POST', body: { amount: '20000' } });
  adaId = (await ada('/me')).data.user.id;
});

test('price: Peyflex + 20%, at least ₦150 profit, rounded up to ₦10', () => {
  assert.equal(otpPriceKobo(1812), 218000); // 1812 × 1.2 = ₦2,174.40, rounded up to ₦2,180
  assert.equal(otpPriceKobo(500), 65000, 'cheap numbers: at least ₦150 profit (₦500 + ₦150)');
});

test('apps and countries come with our prices; Nigeria first', async () => {
  const r = await ada('/otp');
  assert.equal(r.data.ready, true);
  assert.equal(r.data.services[0].name, 'WhatsApp', 'featured apps first');
  const c = await ada('/otp/countries?service=2');
  assert.equal(c.data.countries[0].iso, 'NG');
  assert.equal(c.data.countries[0].price, otpPriceKobo(1812) / 100);
  assert.ok(calls.every(x => x.auth === 'Token test-peyflex-key'));
  assert.equal((await ada('/bootstrap')).data.config.otpReady, true);
});

test('buying a number: paid from the wallet, number shown, code arrives later', async () => {
  const w0 = wallet(), p = otpPriceKobo(1812);
  const r = await buy({ price: p / 100 });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(wallet(), w0 - p);
  assert.deepEqual(calls.find(c => c.path === '/api/otp/purchase/').body, { service_id: 2, country_id: 19 });
  const row = get('SELECT * FROM otp_orders WHERE user_id = ?', adaId);
  assert.equal(row.number, '+2348099990000'); assert.equal(row.px_ref, 'OTP-1'); assert.equal(row.status, 'waiting');
  assert.equal(get('SELECT cost_kobo FROM transactions WHERE ref = ?', row.ref).cost_kobo, 181200);
  // Still waiting…
  let o = (await ada('/otp/orders/' + row.ref)).data.order;
  assert.equal(o.status, 'waiting'); assert.equal(o.code, null);
  // …then the SMS comes in.
  statusReply = () => ({ status: 'SUCCESS', activation_status: 'received', sms: 'Your WhatsApp code: 482-913. Don\'t share it', code: '482913' });
  o = (await ada('/otp/orders/' + row.ref)).data.order;
  assert.equal(o.status, 'received'); assert.equal(o.code, '482913');
  assert.equal((await ada(`/otp/orders/${row.ref}/cancel`, { method: 'POST', body: {} })).status, 409, 'a number that got its code can’t be cancelled');
  statusReply = () => ({ status: 'SUCCESS', activation_status: 'waiting' });
});

test('the price went up since the customer looked: nothing is charged, they are told', async () => {
  const w0 = wallet();
  price = 2500;
  const r = await buy({ price: otpPriceKobo(1812) / 100 });
  assert.equal(r.status, 409); assert.equal(r.data.code, 'PRICE_CHANGED');
  assert.equal(wallet(), w0);
  price = 1812;
});

test('the customer cancels a waiting number: Peyflex is told and the wallet refunded once', async () => {
  const w0 = wallet();
  assert.equal((await buy({})).status, 200);
  const ref = get(`SELECT ref FROM otp_orders WHERE px_ref = 'OTP-2'`).ref;
  const r = await ada(`/otp/orders/${ref}/cancel`, { method: 'POST', body: {} });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.order.status, 'cancelled');
  assert.equal(wallet(), w0);
  assert.ok(calls.some(c => c.path === '/api/otp/cancel/OTP-2/' && c.method === 'POST'));
  assert.equal((await ada(`/otp/orders/${ref}/cancel`, { method: 'POST', body: {} })).status, 409);
  assert.equal(wallet(), w0, 'refunded only once');
});

test('time up with no code: the checker cancels it and refunds', async () => {
  const w0 = wallet();
  assert.equal((await buy({})).status, 200);
  const ref = get(`SELECT ref FROM otp_orders WHERE px_ref = 'OTP-3'`).ref;
  run('UPDATE otp_orders SET expires_at = ? WHERE ref = ?', new Date(Date.now() - 1000).toISOString(), ref);
  await checkOtpOrders();
  assert.equal(get('SELECT status FROM otp_orders WHERE ref = ?', ref).status, 'cancelled');
  assert.equal(wallet(), w0);
  assert.equal(get('SELECT status FROM transactions WHERE ref = ?', ref).status, 'refunded', 'no longer counted as a sale');
});

test('Peyflex says the number expired on its side: refunded', async () => {
  const w0 = wallet();
  assert.equal((await buy({})).status, 200);
  statusReply = () => ({ status: 'EXPIRED', message: 'No SMS received' });
  await checkOtpOrders();
  assert.equal(get(`SELECT status FROM otp_orders WHERE px_ref = 'OTP-4'`).status, 'expired');
  assert.equal(wallet(), w0);
  statusReply = () => ({ status: 'SUCCESS', activation_status: 'waiting' });
});

test('Peyflex refuses to cancel yet: the number keeps waiting and nothing is refunded', async () => {
  assert.equal((await buy({})).status, 200);
  const w0 = wallet();
  cancelReply = () => ({ status: 400, body: { status: 'FAILED', message: 'Please wait 2 minutes before cancelling' } });
  const ref = get(`SELECT ref FROM otp_orders WHERE px_ref = 'OTP-5'`).ref;
  const r = await ada(`/otp/orders/${ref}/cancel`, { method: 'POST', body: {} });
  assert.equal(r.status, 409); assert.match(r.data.error, /wait 2 minutes/);
  assert.equal(get('SELECT status FROM otp_orders WHERE ref = ?', ref).status, 'waiting');
  assert.equal(wallet(), w0);
});

test('Admin › Money shows every supplier’s balance', async () => {
  const m = await moneyNow();
  const by = Object.fromEntries(m.suppliers.map(s => [s.name, s]));
  assert.equal(by.Peyflex.balance, 1396.25); assert.equal(by.Peyflex.use, 'Virtual numbers');
  assert.equal(by.Bigisub.balance, 100);
  assert.ok(!by.Husmodata, 'no key, not shown');
});
