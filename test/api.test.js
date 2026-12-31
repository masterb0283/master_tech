// End-to-end API tests: `npm test`
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-test-'));
process.env.DB_FILE = path.join(tmp, 'test.db');
process.env.DEMO_MODE = 'true';
process.env.WELCOME_GIFT_REFERRALS = '0'; // these tests expect the welcome gift straight away
process.env.PAYMENT_WEBHOOK_SECRET = 'test-secret';
process.env.ADMIN_EMAIL = 'ada@test.com'; // the store owner
process.env.BACKUP_KEEP = '0';
process.env.REQUIRE_EMAIL_VERIFICATION = 'false'; // covered separately in security.test.js
process.env.MAIL_PROVIDER = 'console'; // tests never send real email
process.env.BREVO_API_KEY = ''; process.env.RESEND_API_KEY = '';
process.env.WELCOME_BONUS = '1000'; process.env.PAYSTACK_SECRET_KEY = '';
process.env.VTU_PROVIDER = 'mock'; process.env.CLUBKONNECT_USER_ID = ''; process.env.CLUBKONNECT_API_KEY = ''; // tests never use the real VTU provider

const { app } = await import('../server.js');
const config = (await import('../src/config.js')).default;

let server, base;
before(() => new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api`; r(); }); }));
after(() => { server.close(); try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows may hold the WAL file */ } });

function client() {
  let cookie = '';
  return async (p, { method = 'GET', body, headers = {} } = {}) => {
    const res = await fetch(base + p, {
      method,
      headers: { 'X-MT-Client': 'web', ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const text = await res.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, data };
  };
}

const ada = client(), bola = client();
let planId;

test('signup creates the first user as admin with welcome bonus', async () => {
  const r = await ada('/auth/signup', { method: 'POST', body: { name: 'Ada Okafor', email: 'ada@test.com', phone: '08031234567', password: 'Secret123!', agree: true } });
  assert.equal(r.status, 201);
  assert.equal(r.data.user.role, 'admin');
  assert.equal(r.data.user.wallet, config.fees.welcomeBonus);
  assert.match(r.data.user.accountNumber, /^90\d{8}$/);
});

test('referral pays the referrer only after the friend buys enough, once; duplicate email rejected', async () => {
  const me = (await ada('/me')).data.user;
  const r = await bola('/auth/signup', { method: 'POST', body: { name: 'Bola Ade', email: 'bola@test.com', phone: '08051234567', password: 'Secret123!', agree: true, ref: me.referralCode } });
  assert.equal(r.status, 201);
  assert.equal(r.data.user.role, 'user');
  assert.equal((await ada('/me')).data.user.wallet, me.wallet, 'nothing paid at sign-up');
  assert.equal((await ada('/referrals')).data.referred[0].bonusPaid, false);
  await bola('/me/pin', { method: 'POST', body: { pin: '2580' } });
  await bola('/wallet/fund', { method: 'POST', body: { amount: '5000' } });
  const plan = (await bola('/catalog')).data.plans.find(p => p.network === 'MTN' && p.size === '1GB' && p.type === 'SME'); // ₦560
  const buyPlan = () => bola('/purchase', { method: 'POST', body: { service: 'data', planId: plan.id, phone: '08051234567', pin: '2580' } });
  await buyPlan();
  assert.equal((await ada('/me')).data.user.wallet, me.wallet, '₦560 bought: below the ₦1,000 minimum');
  await buyPlan();
  assert.equal((await ada('/me')).data.user.wallet, me.wallet + config.fees.referralBonus, 'paid once ₦1,000 is reached');
  await buyPlan();
  assert.equal((await ada('/me')).data.user.wallet, me.wallet + config.fees.referralBonus, 'never twice');
  assert.equal((await ada('/referrals')).data.referred[0].bonusPaid, true);
  const dup = await client()('/auth/signup', { method: 'POST', body: { name: 'Xavi Yusuf', email: 'bola@test.com', phone: '08091234567', password: 'Secret123!', agree: true } });
  assert.equal(dup.status, 409);
  assert.equal(dup.data.field, 'email');
});

test('requests without the client header are blocked (CSRF)', async () => {
  const r = await fetch(base + '/auth/logout', { method: 'POST' });
  assert.equal(r.status, 403);
});

test('purchase requires a PIN, rejects wrong PIN, and charges the server price', async () => {
  planId = (await ada('/catalog')).data.plans.find(p => p.network === 'MTN').id;
  const plan = (await ada('/catalog')).data.plans.find(p => p.id === planId);
  const noPin = await ada('/purchase', { method: 'POST', body: { service: 'data', planId, phone: '08031234567', pin: '2580' } });
  assert.equal(noPin.data.code, 'NO_PIN');
  assert.equal((await ada('/me/pin', { method: 'POST', body: { pin: '1111' } })).status, 400); // weak
  assert.equal((await ada('/me/pin', { method: 'POST', body: { pin: '2580' } })).status, 200);
  const bad = await ada('/purchase', { method: 'POST', body: { service: 'data', planId, phone: '08031234567', pin: '9999' } });
  assert.equal(bad.status, 401);
  assert.equal(bad.data.code, 'BAD_PIN');
  const before = (await ada('/me')).data.user.wallet;
  const tampered = await ada('/purchase', { method: 'POST', body: { service: 'data', planId, phone: '08031234567', pin: '2580', price: 1 } });
  assert.equal(tampered.status, 409, 'a client "price" can never lower the charge: below the real price the order is refused');
  assert.equal(tampered.data.code, 'PRICE_CHANGED');
  assert.equal((await ada('/me')).data.user.wallet, before, 'nothing charged');
  const ok = await ada('/purchase', { method: 'POST', body: { service: 'data', planId, phone: '08031234567', pin: '2580', price: plan.price, saveBeneficiary: true } });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.transaction.status, 'success');
  assert.equal(ok.data.transaction.total, plan.price); // the server price
  assert.equal(ok.data.user.wallet, before - plan.price);
  assert.equal(ok.data.user.beneficiaries.length, 1);
});

test('insufficient balance is rejected without charging', async () => {
  const before = (await ada('/me')).data.user.wallet;
  const r = await ada('/purchase', { method: 'POST', body: { service: 'electricity', disco: 'ikedc', type: 'prepaid', meter: '45012345678', amount: '500000', pin: '2580' } });
  assert.equal(r.status, 402);
  assert.equal(r.data.code, 'INSUFFICIENT');
  assert.equal((await ada('/me')).data.user.wallet, before);
});

test('electricity returns a token after funding', async () => {
  await ada('/wallet/fund', { method: 'POST', body: { amount: '10000' } });
  const r = await ada('/purchase', { method: 'POST', body: { service: 'electricity', disco: 'ikedc', type: 'prepaid', meter: '45012345678', amount: '2000', pin: '2580' } });
  assert.equal(r.status, 200);
  assert.match(r.data.transaction.secret.values[0], /^\d{4}(-\d{4}){4}$/);
  assert.equal(r.data.transaction.total, 2000 + config.fees.electricityFee);
});

test('provider failure refunds the wallet automatically', async () => {
  config.mockFailureRate = 1;
  const before = (await ada('/me')).data.user.wallet;
  const r = await ada('/purchase', { method: 'POST', body: { service: 'airtime', network: 'MTN', phone: '08031234567', amount: '500', pin: '2580' } });
  config.mockFailureRate = 0;
  assert.equal(r.status, 502);
  assert.equal(r.data.code, 'PROVIDER_FAILED');
  assert.equal(r.data.transaction.status, 'failed');
  assert.equal(r.data.user.wallet, before);
  assert.match(r.data.reason, /MTN/, 'the customer is told why');
  const { getTxn } = await import('../src/ledger.js');
  const { publicTxn } = await import('../src/ledger.js');
  const t = publicTxn(getTxn(r.data.transaction.id), { withUser: true });
  assert.ok(t.failError, 'admin sees what the supplier said');
  assert.equal(t.failReason, r.data.reason);
});

test('payment webhook credits once (idempotent) and checks the signature', async () => {
  const me = (await bola('/me')).data.user;
  const payload = JSON.stringify({ event: 'transfer.success', reference: 'GW-123', accountNumber: me.accountNumber, amount: 2500 });
  const sig = crypto.createHmac('sha256', 'test-secret').update(payload).digest('hex');
  const send = s => fetch(base + '/webhooks/payment', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-MT-Signature': s }, body: payload });
  assert.equal((await send('bad')).status, 401);
  assert.equal((await send(sig)).status, 200);
  assert.equal((await (await send(sig)).json()).duplicate, true);
  assert.equal((await bola('/me')).data.user.wallet, me.wallet + 2500);
});

test('admin routes are protected and admin can refund', async () => {
  assert.equal((await bola('/admin/overview')).status, 403);
  assert.equal((await ada('/admin/overview')).data.code, 'ADMIN_LOCKED');
  const start = await ada('/admin-auth/start', { method: 'POST', body: { password: 'Secret123!' } });
  assert.equal((await ada('/admin-auth/confirm', { method: 'POST', body: { code: start.data.devCode } })).status, 200);
  const ov = await ada('/admin/overview');
  assert.equal(ov.status, 200);
  assert.equal(ov.data.customers, 2);
  const txn = (await ada('/admin/transactions?service=data')).data.transactions[0];
  const before = (await ada('/me')).data.user.wallet;
  assert.equal((await ada(`/admin/transactions/${txn.id}/refund`, { method: 'POST', body: {} })).status, 200);
  assert.equal((await ada('/me')).data.user.wallet, before + txn.total);
  assert.equal((await ada(`/admin/transactions/${txn.id}/refund`, { method: 'POST', body: {} })).status, 400); // no double refund
});

test('password reset flow (demo link) signs out old sessions', async () => {
  const f = await client()('/auth/forgot', { method: 'POST', body: { email: 'bola@test.com' } });
  const token = new URL(f.data.devResetLink.replace('#reset?', '?')).searchParams.get('token');
  assert.equal((await client()('/auth/reset', { method: 'POST', body: { token, password: 'NewSecret456!' } })).status, 200);
  assert.equal((await bola('/me')).status, 401);
  assert.equal((await client()('/auth/login', { method: 'POST', body: { id: 'bola@test.com', password: 'NewSecret456!' } })).status, 200);
});

test('a malformed address is a plain 404 page, and never a server error on the API', async () => {
  const page = await fetch(base.replace(/\/api$/, '') + '/%ZZ');
  assert.equal(page.status, 404); assert.match(page.headers.get('content-type'), /text\/html/);
  assert.ok((await fetch(base + '/%ZZ')).status < 500);
});

test('password reset says plainly when no account matches, and where the link went when one does', async () => {
  const c = client();
  const noEmail = await c('/auth/forgot', { method: 'POST', body: { id: 'nobody-here@test.com' } });
  assert.equal(noEmail.status, 404); assert.equal(noEmail.data.code, 'NO_ACCOUNT'); assert.match(noEmail.data.error, /email address.*create a new account/);
  const noPhone = await c('/auth/forgot', { method: 'POST', body: { id: '0809 999 8877' } });
  assert.equal(noPhone.status, 404); assert.match(noPhone.data.error, /phone number/);
  const ok = await c('/auth/forgot', { method: 'POST', body: { id: 'BOLA@test.com' } });
  assert.equal(ok.status, 200); assert.equal(ok.data.sentTo, 'bo••@test.com'); assert.match(ok.data.message, /bo••@test\.com/);
});

test('the owner refunds a pending order while the supplier is still answering: never refunded twice', async () => {
  const { get } = await import('../src/db.js');
  const start = await ada('/admin-auth/start', { method: 'POST', body: { password: 'Secret123!' } });
  if (start.data?.devCode) await ada('/admin-auth/confirm', { method: 'POST', body: { code: start.data.devCode } });
  await ada('/wallet/fund', { method: 'POST', body: { amount: '5000' } });
  const refundDuringFlight = async () => {
    for (let i = 0; i < 40; i++) {
      const t = get(`SELECT id FROM transactions WHERE status = 'pending' AND service = 'airtime' ORDER BY created_at DESC LIMIT 1`);
      if (t) { assert.equal((await ada(`/admin/transactions/${t.id}/refund`, { method: 'POST', body: {} })).status, 200); return t.id; }
      await new Promise(r => setTimeout(r, 20));
    }
    throw new Error('no pending order seen');
  };
  for (const failRate of [1, 0]) { // the supplier then refuses / then delivers
    config.mockFailureRate = failRate;
    const before = (await ada('/me')).data.user.wallet;
    const buying = ada('/purchase', { method: 'POST', body: { service: 'airtime', network: 'MTN', phone: '08031234567', amount: '300', pin: '2580' } });
    const id = await refundDuringFlight();
    await buying;
    config.mockFailureRate = 0;
    assert.equal((await ada('/me')).data.user.wallet, before, `refunded exactly once (supplier ${failRate ? 'refused' : 'delivered'})`);
    assert.equal(get('SELECT status FROM transactions WHERE id = ?', id).status, 'failed', 'the owner’s decision stands');
  }
});
