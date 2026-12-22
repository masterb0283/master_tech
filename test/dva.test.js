// Dedicated bank accounts (Paystack DVA): one account per verified customer, transfers credited once, only after
// Paystack confirms them, only to the account's owner. Paystack itself is faked.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-dva-'));
Object.assign(process.env, {
  VTU_PROVIDER: 'mock', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '',
  DB_FILE: path.join(tmp, 'dva.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'owner@dva.test', BACKUP_KEEP: '0',
  REQUIRE_EMAIL_VERIFICATION: 'true', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '', WELCOME_BONUS: '0',
  PAYSTACK_SECRET_KEY: 'sk_test_fake123', PAYSTACK_PUBLIC_KEY: 'pk_test_fake', PAYSTACK_WEBHOOK_SECRET: 'whsec_testsecret',
  DVA_ENABLED: 'true', DVA_BANK: 'wema-bank', DVA_FEE_PERCENT: '1', DVA_FEE_CAP: '300', DVA_FEE_MIN: '0',
  TELEGRAM_BOT_TOKEN: '',
});
const realLog = console.log, realErr = console.error, realWarn = console.warn;
console.log = (...a) => { if (!/\[(mail|paystack)\]/.test(String(a[0]))) realLog(...a); };
console.error = (...a) => { if (!/^\[(paystack|dva)\]/.test(String(a[0]))) realErr(...a); };
console.warn = (...a) => { if (!/^\[dva\]/.test(String(a[0]))) realWarn(...a); };

/* ---------- Fake Paystack ---------- */
const realFetch = globalThis.fetch;
const calls = [];
const customers = new Map(); // email -> customer
const accounts = new Map();  // customer_code -> account
const txns = new Map();      // reference -> verify data
let dvaMode = 'ok';          // ok | needs_id | down-once
let seq = 0;
const ok = data => new Response(JSON.stringify({ status: true, message: 'ok', data }));
const no = (message, status = 400) => new Response(JSON.stringify({ status: false, message }), { status });
globalThis.fetch = async (url, opts = {}) => {
  const u = new URL(String(url));
  if (u.hostname !== 'api.paystack.co') return realFetch(url, opts);
  assert.equal(opts.headers.Authorization, 'Bearer sk_test_fake123');
  const body = opts.body ? JSON.parse(opts.body) : null;
  calls.push({ method: opts.method || 'GET', path: u.pathname, q: Object.fromEntries(u.searchParams), body });
  if (u.pathname === '/customer' && opts.method === 'POST') {
    let c = customers.get(body.email);
    if (!c) { c = { id: ++seq, customer_code: 'CUS_' + seq, email: body.email, first_name: body.first_name, last_name: body.last_name, phone: body.phone }; customers.set(body.email, c); }
    return ok(c);
  }
  if (u.pathname.startsWith('/customer/') && opts.method === 'PUT') return ok({});
  if (u.pathname.startsWith('/customer/')) { const c = [...customers.values()].find(x => x.customer_code === decodeURIComponent(u.pathname.split('/')[2])); return c ? ok(c) : no('Customer not found', 404); }
  if (u.pathname.startsWith('/dedicated_account/') && opts.method === 'DELETE') return ok({ active: false });
  if (u.pathname === '/dedicated_account' && opts.method === 'POST') {
    if (dvaMode === 'needs_id') return no('Customer needs to be validated before a dedicated account can be created');
    if (dvaMode === 'down-once') { dvaMode = 'ok'; return no('Service unavailable', 503); }
    const c = [...customers.values()].find(x => x.customer_code === body.customer);
    const a = { id: 700 + seq, bank: { name: 'Wema Bank', slug: body.preferred_bank }, account_name: `MASTERVTU/${c.first_name} ${c.last_name}`.toUpperCase(), account_number: String(9900000000 + seq * 7), active: true, customer: c };
    accounts.set(c.customer_code, a);
    return ok(a);
  }
  if (u.pathname === '/dedicated_account') return ok([...accounts.values()].filter(a => String(a.customer.id) === u.searchParams.get('customer')));
  const m = /^\/transaction\/verify\/(.+)$/.exec(u.pathname);
  if (m) { const t = txns.get(decodeURIComponent(m[1])); return t ? ok(t) : no('Transaction reference not found', 404); }
  if (u.pathname === '/transaction') return ok([...txns.values()]);
  return no('not found', 404);
};

const { app } = await import('../server.js');
const { provisionDvas, sweepDvaTransfers, dvaFeeKobo } = await import('../src/dva.js');
const { get } = await import('../src/db.js');
let server, base;
after(() => { server.close(); globalThis.fetch = realFetch; console.log = realLog; console.error = realErr; console.warn = realWarn; try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows */ } });

function client() {
  let cookie = '';
  return async (p, { method = 'GET', body, headers = {}, raw } = {}) => {
    const res = await realFetch(base + p, {
      method,
      headers: { 'X-MT-Client': 'web', ...(body || raw ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers },
      body: raw ?? (body ? JSON.stringify(body) : undefined),
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    let data = null; try { data = await res.json(); } catch { /* empty */ }
    return { status: res.status, data };
  };
}
async function signup(c, name, email, phone, verify = true) {
  const s = await c('/auth/signup', { method: 'POST', body: { name, email, phone, password: 'Secret123!', agree: true } });
  if (!s.data?.verification) throw new Error('signup: ' + s.status + ' ' + JSON.stringify(s.data));
  if (verify) await c('/auth/verify', { method: 'POST', body: { code: s.data.verification.devCode } });
}
const sign = (raw, t = Math.floor(Date.now() / 1000)) => `t=${t},v1=k1:${crypto.createHmac('sha512', 'whsec_testsecret').update(`${t}.${raw}`).digest('hex')}`;
const hook = async (event, data) => { const raw = JSON.stringify({ event, data }); return realFetch(base + '/webhooks/paystack', { method: 'POST', headers: { 'Content-Type': 'application/json', 'paystack-signature': sign(raw) }, body: raw }); };
const ada = client(), bola = client(), cee = client();
const me = async c => (await c('/me')).data.user;
const transfer = (ref, user, amountKobo, extra = {}) => txns.set(ref, {
  status: 'success', reference: ref, amount: amountKobo, currency: 'NGN', channel: 'dedicated_nuban',
  customer: { customer_code: user.dva_customer }, authorization: { receiver_bank_account_number: user.dva_number, sender_name: 'ADA OKAFOR', sender_bank: 'GTBank' }, ...extra,
});
const row = email => get('SELECT * FROM users WHERE email = ?', email);

before(async () => {
  await new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api`; r(); }); });
  await signup(ada, 'Ada Okafor', 'ada@dva.test', '08031234567');
  await signup(bola, 'Bola Ade Lawal', 'bola@dva.test', '08051234567');
  await signup(cee, 'Cee Unverified', 'cee@dva.test', '08071234567', false);
});

test('the charge is 1%, capped at ₦300', () => {
  assert.equal(dvaFeeKobo(100_000), 1000);      // ₦1,000 → ₦10
  assert.equal(dvaFeeKobo(15_050), 200);        // ₦150.50 → ₦1.51 → ₦2 (rounded up)
  assert.equal(dvaFeeKobo(10_000_000), 30_000); // ₦100,000 → capped ₦300
});

test('every verified customer gets their own account the name and phone go to Paystack', async () => {
  const r = await provisionDvas({ limit: 10 });
  assert.deepEqual([r.created, r.tried], [2, 2]);
  const a = row('ada@dva.test'), b = row('bola@dva.test');
  assert.ok(a.dva_number && b.dva_number && a.dva_number !== b.dva_number);
  assert.equal(a.dva_bank, 'Wema Bank');
  const c = calls.find(x => x.path === '/customer' && x.body.email === 'ada@dva.test');
  assert.deepEqual([c.body.first_name, c.body.last_name, c.body.phone], ['Ada', 'Okafor', '+2348031234567']);
  assert.equal(calls.find(x => x.path === '/customer' && x.body.email === 'bola@dva.test').body.last_name, 'Ade Lawal', 'middle names stay with the last name');
  assert.equal(calls.filter(x => x.path === '/dedicated_account' && x.method === 'POST').every(x => x.body.preferred_bank === 'wema-bank'), true);
  const u = await me(ada);
  assert.deepEqual(u.bank, { status: 'active', bank: 'Wema Bank', number: a.dva_number, name: a.dva_name });
  const again = await provisionDvas({ limit: 10 });
  assert.equal(again.tried, 0, 'never created twice');
});

test('a transfer is credited once, minus the charge, with a receipt-style record', async () => {
  const a = row('ada@dva.test'), w0 = (await me(ada)).wallet;
  transfer('DVA-REF-1', a, 500_000); // ₦5,000
  const r1 = await hook('charge.success', { reference: 'DVA-REF-1', channel: 'dedicated_nuban' });
  assert.equal(r1.status, 200);
  assert.equal((await me(ada)).wallet, w0 + 4950, '₦5,000 − ₦50');
  await hook('charge.success', { reference: 'DVA-REF-1', channel: 'dedicated_nuban' });
  await sweepDvaTransfers();
  assert.equal((await me(ada)).wallet, w0 + 4950, 'the webhook again and the sweep credit nothing more');
  const t = get(`SELECT * FROM transactions WHERE provider_ref = 'DVA-REF-1'`);
  assert.deepEqual([t.service, t.title, t.status, t.amount_kobo], ['funding', 'Bank transfer', 'success', 495_000]);
  assert.match(t.fields, /ADA OKAFOR · GTBank/);
});

test('the webhook’s own claims are never trusted: only what Paystack confirms is credited', async () => {
  const a = row('ada@dva.test'), w0 = (await me(ada)).wallet;
  await hook('charge.success', { reference: 'FAKE-REF', channel: 'dedicated_nuban', amount: 99_999_999 });
  txns.set('PENDING-REF', { status: 'ongoing', reference: 'PENDING-REF', amount: 100_000, channel: 'dedicated_nuban', customer: { customer_code: a.dva_customer } });
  await hook('charge.success', { reference: 'PENDING-REF', channel: 'dedicated_nuban' });
  transfer('CARD-REF', a, 100_000, { channel: 'card' });
  await hook('charge.success', { reference: 'CARD-REF', channel: 'dedicated_nuban' });
  assert.equal((await me(ada)).wallet, w0);
  const raw = JSON.stringify({ event: 'charge.success', data: { reference: 'DVA-REF-X', channel: 'dedicated_nuban' } });
  const bad = await realFetch(base + '/webhooks/paystack', { method: 'POST', headers: { 'Content-Type': 'application/json', 'paystack-signature': 't=1,v1=k1:00' }, body: raw });
  assert.equal(bad.status, 401);
});

test('money goes to the account’s owner only', async () => {
  const b = row('bola@dva.test'), a0 = (await me(ada)).wallet, b0 = (await me(bola)).wallet;
  transfer('DVA-REF-2', b, 200_000);
  await hook('charge.success', { reference: 'DVA-REF-2', channel: 'dedicated_nuban' });
  assert.equal((await me(bola)).wallet, b0 + 1980);
  assert.equal((await me(ada)).wallet, a0);
  txns.set('DVA-REF-3', { status: 'success', reference: 'DVA-REF-3', amount: 100_000, currency: 'NGN', channel: 'dedicated_nuban', customer: { customer_code: 'CUS_nobody' }, authorization: { receiver_bank_account_number: '0000000000' } });
  await hook('charge.success', { reference: 'DVA-REF-3', channel: 'dedicated_nuban' });
  assert.equal(get(`SELECT COUNT(*) AS n FROM dva_payments WHERE reference = 'DVA-REF-3'`).n, 0, 'an unknown account is never credited to anyone');
});

test('a transfer whose webhook never arrived is caught by the sweep', async () => {
  const a = row('ada@dva.test'), w0 = (await me(ada)).wallet;
  transfer('DVA-REF-4', a, 1_000_000); // ₦10,000 → ₦100 charge
  const r = await sweepDvaTransfers();
  assert.ok(r.credited >= 1);
  assert.equal((await me(ada)).wallet, w0 + 9900);
});

test('Paystack busy: the account is created on the customer’s next visit to the Wallet page', async () => {
  await signup(cee, 'Cee Unverified', 'cee2@dva.test', '08081234567');
  dvaMode = 'down-once';
  await provisionDvas({ limit: 10 });
  assert.equal(row('cee2@dva.test').dva_status, 'failed');
  const r = await cee('/wallet/dva');
  assert.equal(r.status, 200);
  assert.equal(r.data.bank.status, 'active');
  assert.equal(r.data.bank.number, row('cee2@dva.test').dva_number);
});

test('Paystack wants an identity check: marked, not retried in a loop, shown to the admin', async () => {
  const d = client();
  await signup(d, 'Dayo Ade', 'dayo@dva.test', '08091234567');
  dvaMode = 'needs_id';
  await provisionDvas({ limit: 10 });
  const u = row('dayo@dva.test');
  assert.deepEqual([u.dva_status, u.dva_number], ['needs_id', null]);
  const n = calls.length;
  await provisionDvas({ limit: 10 });
  assert.equal(calls.length, n, 'not asked again automatically');
  assert.equal((await d('/wallet/dva')).data.bank.status, 'needs_id');
  dvaMode = 'ok';
});

test('a deleted customer’s account is closed at Paystack, and a late transfer to it is held, not credited', async () => {
  const a = row('ada@dva.test');
  const { run } = await import('../src/db.js');
  const { closeDva, creditDvaTransfer } = await import('../src/dva.js');
  run(`UPDATE users SET status = 'deleted' WHERE id = ?`, a.id);
  transfer('DVA-LATE', a, 300_000);
  const r = await creditDvaTransfer('DVA-LATE');
  assert.deepEqual([r.credited, r.reason], [false, 'deleted account']);
  assert.equal(get(`SELECT COUNT(*) AS n FROM transactions WHERE provider_ref = 'DVA-LATE'`).n, 0);
  await closeDva(row('ada@dva.test'));
  assert.ok(calls.some(c => c.method === 'DELETE' && c.path.startsWith('/dedicated_account/')), 'deactivated at Paystack');
  assert.equal(row('ada@dva.test').dva_status, 'closed');
});

test('the bootstrap tells the app about bank transfers and the charge', async () => {
  const r = await ada('/bootstrap');
  assert.deepEqual(r.data.config.dva, { percent: 1, cap: 300, min: 0 });
});
