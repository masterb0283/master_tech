// Virtual numbers through Gsubz (a fake Gsubz: tests never call the real account). Naira prices + our markup; the
// country-first Gsubz list is turned into our app-first page; our order reference is Gsubz's requestID.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-gsnum-'));
Object.assign(process.env, {
  VTU_PROVIDER: 'mock', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '', PAYSTACK_SECRET_KEY: '',
  DB_FILE: path.join(tmp, 'g.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'owner@gsnum.test', BACKUP_KEEP: '0',
  REQUIRE_EMAIL_VERIFICATION: 'false', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '', TELEGRAM_BOT_TOKEN: '',
  WELCOME_BONUS: '0', REFERRAL_BONUS: '0', GEMINI_API_KEY: '', GROQ_API_KEY: '', ANTHROPIC_API_KEY: '',
  GSUBZ_API_KEY: 'test-gsubz-key', GSUBZ_ENABLED: 'false', FIVESIM_API_KEY: 'test-5sim-key', PEYFLEX_API_KEY: '',
  BIGISUB_API_KEY: '', HUSMODATA_API_KEY: '', DATAGIFT_API_KEY: '', BULKSMS_API_TOKEN: '', OTP_MARKUP: '20', OTP_MIN_PROFIT: '150',
});
const realLog = console.log, realErr = console.error;
console.log = (...a) => { if (!String(a[0]).includes('[mail]')) realLog(...a); };
console.error = (...a) => { if (!/^\[(purchase|otp)\]/.test(String(a[0]))) realErr(...a); };
const { app } = await import('../server.js');
const { get, run } = await import('../src/db.js');
const { setGsubzFetch } = await import('../src/providers/gsubz.js');
const { setFiveSimFetch } = await import('../src/providers/fivesim.js');
const { otpPriceKobo, otpVia, checkOtpOrders, _resetOtpCache } = await import('../src/otp.js');

const COUNTRIES = [{ countryID: '16', name: 'United Kingdom', iso: 'gb', fromPrice: 300 }, { countryID: '19', name: 'Nigeria', iso: 'ng', fromPrice: 500 }, { countryID: '7', name: 'Empty Land', iso: 'el', fromPrice: 0 }];
const APPS = {
  16: [{ serviceCode: 'wa', name: 'WhatsApp', price: 2280, stock: 320, popular: true }, { serviceCode: 'tg', name: 'Telegram', price: 900, stock: 0, popular: true }],
  19: [{ serviceCode: 'wa', name: 'WhatsApp', price: 1500, stock: 50, popular: true }, { serviceCode: 'zz', name: 'Some Shop', price: 400, stock: null, popular: false }],
};
let server, base;
const calls = [];
const order = (extra = {}) => ({ orderID: 81, transactionID: 'VN1', requestID: lastRef, type: 'otp', country: 'Nigeria', service: 'WhatsApp', phone: '+2348100000009',
  orderStatus: 'waiting', refundReason: null, messages: [], expiresAt: new Date(Date.now() + 20 * 60_000).toISOString(), canCancel: true, amountPaid: 1500, ...extra });
let lastRef = null, buyReply = null, current = {}, cancelReply = null, ordersMode = 'ok', busyLeft = 0, downCountry = null;
const reply = (status, body) => new Response(JSON.stringify(body), { status });
before(async () => {
  setFiveSimFetch(async () => { throw new Error('5SIM must not be used when Gsubz sells the numbers'); });
  setGsubzFetch(async (url, opts) => {
    const u = new URL(url), body = Object.fromEntries(new URLSearchParams(opts.body || ''));
    calls.push({ path: u.pathname, q: u.search, body, auth: opts.headers.Authorization });
    const p = u.pathname.replace('/api', '');
    if (busyLeft > 0 && /^\/virtual-numbers\/(countries|services)\/$/.test(p)) { busyLeft--; return reply(429, { code: 429, status: 'failed', api_response: 'You sent too many requests in a short time. Please wait a minute and try again.' }); }
    if (p === '/virtual-numbers/countries/') return reply(200, { code: 200, status: 'successful', type: 'otp', countries: COUNTRIES });
    if (p === '/virtual-numbers/services/') {
      const c = u.searchParams.get('countryID'), q = (u.searchParams.get('q') || '').toLowerCase();
      if (c === downCountry) return reply(502, { status: 'failed', api_response: 'Bad gateway' });
      if (!APPS[c]) return reply(404, { code: 404, status: 'failed', description: 'CONTENT_NOT_FOUND', api_response: 'No numbers are available for that country right now.' });
      return reply(200, { code: 200, status: 'successful', type: 'otp', countryID: c, services: APPS[c].filter(s => !q || s.name.toLowerCase().includes(q)) });
    }
    if (p === '/virtual-numbers/buy/') {
      lastRef = body.requestID;
      if (buyReply) return buyReply();
      current = {};
      return reply(200, { code: 200, status: 'successful', ...order() });
    }
    if (p === '/virtual-numbers/orders/') {
      if (ordersMode === 'down') throw new Error('connect ETIMEDOUT');
      if (ordersMode === 'missing') return reply(404, { code: 404, status: 'failed', description: 'CONTENT_NOT_FOUND', api_response: 'No virtual number order found for that reference.' });
      return reply(200, { code: 200, status: 'successful', orders: [order(current)] });
    }
    if (p === '/virtual-numbers/manage/') {
      if (body.action === 'cancel') return cancelReply ? cancelReply() : reply(200, { code: 200, status: 'successful', action: 'cancel', order: order({ orderStatus: 'refunded', refundReason: 'CANCELLED', amountPaid: 0 }) });
      return reply(200, { code: 200, status: 'successful', action: body.action });
    }
    if (p === '/balance/') return reply(200, { balance: 5000 });
    return reply(404, { status: 'failed', description: 'CONTENT_NOT_FOUND' });
  });
  _resetOtpCache();
  await new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api`; r(); }); });
});
after(() => { setGsubzFetch(null); setFiveSimFetch(null); server.close(); console.log = realLog; console.error = realErr; try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows */ } });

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
const ngPrice = otpPriceKobo(1500); // ₦1,500 + 20% = ₦1,800
const buy = body => ada('/purchase', { method: 'POST', body: { service: 'otp', pin: '2580', serviceId: 'wa', countryId: '19', price: ngPrice / 100, ...body } });
const latest = () => get('SELECT * FROM otp_orders WHERE user_id = ? ORDER BY created_at DESC, rowid DESC', adaId);

test('setup: Gsubz sells the numbers when its key is set (even with 5SIM set up)', async () => {
  await ada('/auth/signup', { method: 'POST', body: { name: 'Ada Obi', email: 'ada@gsnum.test', phone: '08031110009', password: 'Secret123!', agree: true } });
  await ada('/me/pin', { method: 'POST', body: { pin: '2580' } });
  await ada('/wallet/fund', { method: 'POST', body: { amount: '20000' } });
  adaId = (await ada('/me')).data.user.id;
  assert.equal(otpVia(), 'gsubz');
});

test('apps and countries: Gsubz’s country-first list becomes app-first, out of stock left out, Nigeria first', async () => {
  const r = await ada('/otp');
  assert.equal(r.data.ready, true);
  const ids = r.data.services.map(s => s.id);
  assert.deepEqual(ids, ['wa', 'zz'], 'WhatsApp (well known) first; Telegram has no stock anywhere');
  assert.equal(r.data.services[0].icon, 'fa-brands fa-whatsapp');
  assert.equal(r.data.services[0].from, ngPrice / 100, 'cheapest country price with our markup');
  const c = (await ada('/otp/countries?service=wa')).data.countries;
  assert.deepEqual(c.map(x => x.id), ['19', '16']);
  assert.equal(c[0].flag, '🇳🇬');
  assert.equal(c[0].price, ngPrice / 100);
  assert.equal(c[1].price, otpPriceKobo(2280) / 100);
});

test('Gsubz says “too many requests” while the list is built: we wait and ask again, nothing goes missing', async () => {
  (await import('../src/otp.js'))._resetOtpCache();
  busyLeft = 2; // the country list, then one country, are refused once each
  const r = await ada('/otp');
  assert.equal(busyLeft, 0);
  assert.deepEqual(r.data.services.map(s => s.id), ['wa', 'zz']);
  assert.deepEqual((await ada('/otp/countries?service=wa')).data.countries.map(x => x.id), ['19', '16'], 'every country still listed');
});

test('buying: our reference goes to Gsubz, the code arrives, the number is closed', async () => {
  const w0 = wallet();
  const r = await buy();
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(wallet(), w0 - ngPrice);
  const b = calls.find(c => c.path === '/api/virtual-numbers/buy/');
  assert.deepEqual([b.body.countryID, b.body.serviceCode, b.body.type, b.body.requestID], ['19', 'wa', 'otp', r.data.transaction.ref]);
  assert.equal(b.auth, 'Bearer test-gsubz-key');
  const row = latest();
  assert.equal(row.supplier, 'gsubz'); assert.equal(row.px_ref, r.data.transaction.ref); assert.equal(row.number, '+2348100000009');
  // The admin receipt names Gsubz, not the main VTU supplier.
  const { publicTxn } = await import('../src/ledger.js');
  assert.equal(publicTxn(get('SELECT * FROM transactions WHERE ref = ?', row.ref), { withUser: true }).supplier, 'Gsubz');
  current = { orderStatus: 'received', messages: [{ code: '123456', text: '', from: '', receivedAt: new Date().toISOString() }] };
  const o = (await ada(`/otp/orders/${row.ref}`)).data.order;
  assert.equal(o.status, 'received'); assert.equal(o.code, '123456');
  assert.ok(calls.some(c => c.path === '/api/virtual-numbers/manage/' && c.body.action === 'finish' && c.body.requestID === row.ref));
});

test('the customer cancels a waiting number: Gsubz is told and the wallet refunded', async () => {
  const w0 = wallet();
  const r = await buy();
  const c = await ada(`/otp/orders/${r.data.transaction.ref}/cancel`, { method: 'POST' });
  assert.equal(c.data.order.status, 'cancelled');
  assert.equal(wallet(), w0);
  assert.ok(calls.some(x => x.body.action === 'cancel' && x.body.requestID === r.data.transaction.ref));
});

test('too early to cancel: the number keeps waiting and the customer is told', async () => {
  const w0 = wallet();
  const r = await buy();
  cancelReply = () => reply(406, { code: 406, status: 'failed', description: 'ACTION_NOT_ALLOWED', api_response: 'You can cancel 2 minutes after buying.' });
  const c = await ada(`/otp/orders/${r.data.transaction.ref}/cancel`, { method: 'POST' });
  cancelReply = null;
  assert.equal(c.status, 409);
  assert.match(c.data.error, /2 minutes/);
  assert.equal(latest().status, 'waiting');
  assert.equal(wallet(), w0 - ngPrice);
  await ada(`/otp/orders/${r.data.transaction.ref}/cancel`, { method: 'POST' }); // tidy up
});

test('Gsubz refunds a number with no code (expired): the checker refunds the customer', async () => {
  const w0 = wallet();
  await buy();
  current = { orderStatus: 'refunded', refundReason: 'EXPIRED', amountPaid: 0 };
  await checkOtpOrders();
  assert.equal(latest().status, 'expired');
  assert.equal(wallet(), w0);
  current = {};
});

test('out of stock or low Gsubz wallet: nothing sold, money back at once', async () => {
  for (const [code, d] of [[406, 'OUT_OF_STOCK'], [402, 'INSUFFICIENT_BALANCE']]) {
    buyReply = () => reply(code, { code, status: 'failed', description: d, api_response: d });
    const w0 = wallet();
    const r = await buy();
    assert.equal(r.status, 502, JSON.stringify(r.data));
    assert.equal(r.data.transaction.status, 'failed');
    assert.equal(wallet(), w0);
  }
  buyReply = null;
});

test('no answer from Gsubz: we look the order up by our reference before deciding', async () => {
  buyReply = () => { throw new Error('socket hang up'); };
  current = {};
  const w0 = wallet();
  const r = await buy();
  buyReply = null;
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(latest().number, '+2348100000009', 'found by requestID');
  assert.equal(wallet(), w0 - ngPrice);
});

test('Gsubz silent while buying and looking up: pending, then settled once Gsubz shows the number', async () => {
  const w0 = wallet();
  buyReply = () => { throw new Error('socket hang up'); }; ordersMode = 'down';
  const r = await buy();
  buyReply = null; ordersMode = 'ok';
  assert.equal(r.status, 202, JSON.stringify(r.data));
  assert.equal(wallet(), w0 - ngPrice, 'money held while we find out');
  const ref = r.data.transaction.ref;
  assert.equal(latest().px_ref, ref, 'followed by our reference');
  current = {};
  await checkOtpOrders();
  assert.equal(get('SELECT status FROM transactions WHERE ref = ?', ref).status, 'success');
  assert.equal(latest().number, '+2348100000009');
  await ada(`/otp/orders/${ref}/cancel`, { method: 'POST' }); // tidy up
});

test('Gsubz never sold it: after a few minutes the held money comes back and the order fails', async () => {
  const w0 = wallet();
  buyReply = () => { throw new Error('socket hang up'); }; ordersMode = 'down';
  const r = await buy();
  buyReply = null; ordersMode = 'missing';
  const ref = r.data.transaction.ref;
  await checkOtpOrders();
  assert.equal(get('SELECT status FROM transactions WHERE ref = ?', ref).status, 'pending', 'too soon to decide');
  run('UPDATE otp_orders SET created_at = ? WHERE ref = ?', new Date(Date.now() - 6 * 60_000).toISOString(), ref);
  await checkOtpOrders();
  ordersMode = 'ok';
  assert.equal(get('SELECT status FROM transactions WHERE ref = ?', ref).status, 'failed');
  assert.equal(get('SELECT status FROM otp_orders WHERE ref = ?', ref).status, 'failed');
  assert.equal(wallet(), w0);
  await checkOtpOrders();
  assert.equal(wallet(), w0, 'refunded once');
});

test('a clear refusal closes the number order at once', async () => {
  buyReply = () => reply(406, { code: 406, status: 'failed', description: 'OUT_OF_STOCK', api_response: 'OUT_OF_STOCK' });
  await buy();
  buyReply = null;
  assert.equal(latest().status, 'failed');
});

test('countries are ranked by how often a code really arrived for our customers', async () => {
  _resetOtpCache();
  // Clear earlier orders from this file, then: Ghana (16) got 4 of 5 codes, Nigeria (19) got 0 of 4.
  run(`DELETE FROM otp_orders WHERE CAST(service_id AS TEXT) = 'wa'`);
  const at = new Date(Date.now() - 5 * 86400_000).toISOString();
  const add = (cty, status, code) => run(`INSERT INTO otp_orders (ref, user_id, service_id, service_name, country_id, country_name, status, code, expires_at, created_at, supplier)
    VALUES (?,?,?,?,?,?,?,?,?,?,'gsubz')`, 'R' + Math.random().toString(36).slice(2), adaId, 'wa', 'WhatsApp', cty, 'X', status, code, at, at);
  for (let i = 0; i < 4; i++) add('16', 'received', '1234');
  add('16', 'expired', null);
  for (let i = 0; i < 4; i++) add('19', 'expired', null);
  add('19', 'waiting', null); add('19', 'failed', null); // still waiting / never sold: not counted
  const list = (await ada('/otp/countries?service=wa')).data.countries;
  assert.deepEqual(list.map(c => [c.id, c.tier, c.got, c.tried]), [['16', 'good', 4, 5], ['19', 'poor', 0, 4]]);
  run(`DELETE FROM otp_orders WHERE CAST(service_id AS TEXT) = 'wa' AND country_name = 'X'`);
  _resetOtpCache();
  assert.ok((await ada('/otp/countries?service=wa')).data.countries.every(c => c.tier === 'new' && c.got === undefined), 'no history: no rating');
});

test('a country that didn’t answer is asked again on its own later, not the whole list', async () => {
  const { _gsIndexState } = await import('../src/providers/gsubzNumbers.js');
  _resetOtpCache(); downCountry = '16';
  await ada('/otp');
  assert.deepEqual(_gsIndexState().missing, ['16']);
  assert.deepEqual((await ada('/otp/countries?service=wa')).data.countries.map(c => c.id), ['19'], 'Ghana not listed yet');
  downCountry = null; _gsIndexState().setRetryNow(); calls.length = 0;
  await ada('/otp/countries?service=zz'); await new Promise(r => setTimeout(r, 50)); // a customer opens another app
  const asked = calls.filter(c => /virtual-numbers\/(countries|services)/.test(c.path)).map(c => new URL('http://x' + c.q).searchParams.get('countryID'));
  assert.deepEqual(asked, ['16'], 'only the missing country is asked again');
  assert.deepEqual(_gsIndexState().missing, []);
  _resetOtpCache(); // the countries list is cached in otp.js too
  assert.deepEqual((await ada('/otp/countries?service=wa')).data.countries.map(c => c.id).sort(), ['16', '19']);
});

test('Gsubz busy while pricing a number: a clear “try again”, nothing charged, no supplier name', async () => {
  const w0 = wallet();
  busyLeft = 99;
  const r = await buy();
  busyLeft = 0;
  assert.equal(r.status, 503); assert.match(r.data.error, /busy right now\. Nothing was charged/); assert.doesNotMatch(r.data.error, /gsubz/i);
  assert.equal(wallet(), w0);
});
