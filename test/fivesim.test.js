// Virtual numbers through 5SIM (a fake 5SIM: tests never call the real account). Dollar prices become naira at
// FIVESIM_NGN_RATE, then our usual markup; the best operator per country is bought; codes, cancels and refunds.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-5sim-'));
Object.assign(process.env, {
  VTU_PROVIDER: 'mock', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '', PAYSTACK_SECRET_KEY: '',
  DB_FILE: path.join(tmp, 'f.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'owner@5sim.test', BACKUP_KEEP: '0',
  REQUIRE_EMAIL_VERIFICATION: 'false', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '', TELEGRAM_BOT_TOKEN: '',
  WELCOME_BONUS: '0', REFERRAL_BONUS: '0', GEMINI_API_KEY: '', GROQ_API_KEY: '', ANTHROPIC_API_KEY: '',
  FIVESIM_API_KEY: 'test-5sim-key', FIVESIM_NGN_RATE: '1600', GSUBZ_API_KEY: '', PEYFLEX_API_KEY: '', BIGISUB_API_KEY: '', HUSMODATA_API_KEY: '', BULKSMS_API_TOKEN: '',
  OTP_MARKUP: '20', OTP_MIN_PROFIT: '150',
});
const realLog = console.log, realErr = console.error;
console.log = (...a) => { if (!String(a[0]).includes('[mail]')) realLog(...a); };
console.error = (...a) => { if (!/^\[(purchase|otp)\]/.test(String(a[0]))) realErr(...a); };
const { app } = await import('../server.js');
const { get } = await import('../src/db.js');
const { setFiveSimFetch, bestOperator } = await import('../src/providers/fivesim.js');
const { otpPriceKobo, otpVia, checkOtpOrders, _resetOtpCache } = await import('../src/otp.js');

const WA = {
  nigeria: { virtual34: { cost: 0.2769, count: 1000, rate: 0 }, virtual2: { cost: 0.2, count: 0, rate: 50 } },
  usa: { virtual28: { cost: 1.9231, count: 10, rate: 9 }, virtual8: { cost: 1.8, count: 40, rate: 24 }, virtual51: { cost: 0.9, count: 0, rate: 30 } },
  england: { ee: { cost: 0.9, count: 0 } },
};
const calls = [];
let buyReply = () => ({ status: 200, body: { id: 555, phone: '+2348100000001', product: 'whatsapp', price: 0.2769, status: 'RECEIVED', expires: new Date(Date.now() + 20 * 60_000).toISOString(), sms: [] } });
let check = { status: 'RECEIVED', sms: [] };
const reply = (status, body) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
let server, base;
before(async () => {
  setFiveSimFetch(async (url, opts) => {
    const u = new URL(url); calls.push({ path: u.pathname + u.search, auth: opts.headers.Authorization });
    const p = u.pathname.replace('/v1', '');
    if (p === '/guest/prices') {
      const prod = u.searchParams.get('product'), cty = u.searchParams.get('country');
      if (prod !== 'whatsapp') return reply(200, { [prod]: {} });
      return reply(200, cty ? { [cty]: { whatsapp: WA[cty] } } : { whatsapp: WA });
    }
    if (p === '/guest/countries') return reply(200, { nigeria: { iso: { ng: 1 }, text_en: 'Nigeria' }, usa: { iso: { us: 1 }, text_en: 'USA' }, england: { iso: { gb: 1 }, text_en: 'England' } });
    if (p.startsWith('/user/buy/activation/')) { const r = buyReply(p); return reply(r.status, r.body); }
    if (p.startsWith('/user/check/')) return reply(200, { id: Number(p.split('/')[3]), phone: '+2348100000001', ...check });
    if (p.startsWith('/user/cancel/')) return reply(200, { id: Number(p.split('/')[3]), status: 'CANCELED', sms: [] });
    if (p.startsWith('/user/finish/')) return reply(200, { status: 'FINISHED' });
    if (p === '/user/profile') return reply(200, { id: 1, balance: 2.5 });
    return reply(404, 'not found');
  });
  _resetOtpCache();
  await new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api`; r(); }); });
});
after(() => { setFiveSimFetch(null); server.close(); console.log = realLog; console.error = realErr; try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows */ } });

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
const ngPrice = otpPriceKobo(Math.ceil(0.2769 * 1600)); // $0.2769 → ₦444 → + ₦150 profit → ₦600
const buy = body => ada('/purchase', { method: 'POST', body: { service: 'otp', pin: '2580', serviceId: 'whatsapp', countryId: 'nigeria', price: ngPrice / 100, ...body } });

test('setup', async () => {
  await ada('/auth/signup', { method: 'POST', body: { name: 'Ada Obi', email: 'ada@5sim.test', phone: '08031110002', password: 'Secret123!', agree: true } });
  await ada('/me/pin', { method: 'POST', body: { pin: '2580' } });
  await ada('/wallet/fund', { method: 'POST', body: { amount: '20000' } });
  adaId = (await ada('/me')).data.user.id;
  assert.equal(otpVia(), 'fivesim');
});

test('best operator: in stock, success rate 20%+ preferred, then cheapest', () => {
  assert.equal(bestOperator(WA.usa).op, 'virtual8', 'virtual28 is cheaper-ish but has a poor success rate; virtual51 is out of stock');
  assert.equal(bestOperator(WA.nigeria).op, 'virtual34', 'no operator in stock with a good rate: the cheapest in stock');
  assert.equal(bestOperator(WA.england), null, 'nothing in stock');
});

test('apps and countries: dollar prices in naira with our markup; out-of-stock left out; Nigeria first', async () => {
  const r = await ada('/otp');
  assert.equal(r.data.ready, true);
  assert.deepEqual(r.data.services.map(s => s.id), ['whatsapp'], 'apps without numbers are hidden');
  const c = (await ada('/otp/countries?service=whatsapp')).data.countries;
  assert.deepEqual(c.map(x => x.id), ['nigeria', 'usa']);
  assert.equal(c[0].flag, '🇳🇬');
  assert.equal(c[0].price, ngPrice / 100);
  assert.equal(c[1].price, otpPriceKobo(Math.ceil(1.8 * 1600)) / 100);
  assert.ok(calls.every(x => x.auth === 'Bearer test-5sim-key'));
});

test('buying: the chosen operator is bought, the code arrives, and the order is closed at 5SIM', async () => {
  const w0 = wallet();
  const r = await buy();
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(wallet(), w0 - ngPrice);
  assert.ok(calls.some(c => c.path === '/v1/user/buy/activation/nigeria/virtual34/whatsapp'));
  const row = get('SELECT * FROM otp_orders WHERE user_id = ? ORDER BY created_at DESC', adaId);
  assert.equal(row.supplier, 'fivesim'); assert.equal(row.px_ref, '555'); assert.equal(row.number, '+2348100000001');
  check = { status: 'RECEIVED', sms: [{ text: 'Your WhatsApp code 123-456', code: '123456' }] };
  const o = (await ada(`/otp/orders/${row.ref}`)).data.order;
  assert.equal(o.status, 'received'); assert.equal(o.code, '123456');
  assert.ok(calls.some(c => c.path === '/v1/user/finish/555'));
  check = { status: 'RECEIVED', sms: [] };
});

test('the customer cancels a waiting number: 5SIM is told and the wallet refunded', async () => {
  const w0 = wallet();
  const r = await buy();
  const ref = r.data.transaction.ref;
  const c = await ada(`/otp/orders/${ref}/cancel`, { method: 'POST' });
  assert.equal(c.data.order.status, 'cancelled');
  assert.equal(wallet(), w0);
  assert.ok(calls.some(x => x.path === '/v1/user/cancel/555'));
});

test('5SIM says it timed out or was banned: refunded by the checker', async () => {
  const w0 = wallet();
  await buy();
  check = { status: 'TIMEOUT', sms: [] };
  await checkOtpOrders();
  assert.equal(wallet(), w0);
  check = { status: 'RECEIVED', sms: [] };
});

test('no numbers left / 5SIM balance too low (plain-text answers): nothing sold, money back at once', async () => {
  for (const text of ['no free phones', 'not enough user balance']) {
    buyReply = () => ({ status: 200, body: text });
    const w0 = wallet();
    const r = await buy();
    assert.equal(r.status, 502, JSON.stringify(r.data));
    assert.equal(r.data.transaction.status, 'failed');
    assert.equal(wallet(), w0);
  }
});

test('Admin › Money shows the 5SIM balance in naira', async () => {
  const { moneyNow } = await import('../src/finance.js');
  const m = await moneyNow();
  const row = JSON.stringify(m);
  assert.ok(row.includes('5SIM'));
  assert.ok(row.includes('4000'), '$2.50 × ₦1,600');
});
