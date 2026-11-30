// Airtime to cash: customers are only paid after an admin confirms the airtime, and never twice.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-sell-'));
Object.assign(process.env, {
  VTU_PROVIDER: 'mock', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '', PAYSTACK_SECRET_KEY: '', // tests never use the real VTU provider
  DB_FILE: path.join(tmp, 'sell.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'owner@sell.test', BACKUP_KEEP: '0',
  REQUIRE_EMAIL_VERIFICATION: 'true', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '', WELCOME_BONUS: '0',
  SELL_AIRTIME_MTN: '08030000000', SELL_AIRTIME_MTN_RATE: '0.8', SELL_AIRTIME_AIRTEL: '', SELL_AIRTIME_GLO: '', SELL_AIRTIME_9MOBILE: '',
  SELL_AIRTIME_MIN: '500', SELL_AIRTIME_MAX: '20000', SELL_AIRTIME_DAILY_LIMIT: '30000',
});
const realLog = console.log;
console.log = (...a) => { if (!String(a[0]).includes('[mail]')) realLog(...a); };

const { app } = await import('../server.js');
let server, base;
after(() => { server.close(); console.log = realLog; try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows */ } });

function client() {
  let cookie = '';
  return async (p, { method = 'GET', body } = {}) => {
    const res = await fetch(base + p, {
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
async function verifiedUser(c, name, email, phone) {
  const r = await c('/auth/signup', { method: 'POST', body: { name, email, phone, password: 'Secret123!', agree: true } });
  const verified = await c('/auth/verify', { method: 'POST', body: { code: r.data.verification.devCode } });
  await c('/me/pin', { method: 'POST', body: { pin: '2580' } });
  return verified.data.user;
}
const owner = client(), cust = client(), other = client();
const sell = (c, body) => c('/sell-airtime', { method: 'POST', body: { network: 'MTN', phone: '08061234567', amount: '1000', pin: '2580', simName: c === other ? 'Other Person' : 'CHIDI OKEKE', ...body } });
const simCheck = (id, result = 'matched', note = '') => owner(`/admin/airtime-sales/${id}/sim-check`, { method: 'POST', body: { result, note } });
const wallet = async c => (await c('/me')).data.user.wallet;

before(async () => {
  await new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api`; r(); }); });
  await verifiedUser(owner, 'Shop Owner', 'owner@sell.test', '08031111111');
  await verifiedUser(cust, 'Chidi Okeke', 'chidi@sell.test', '08061234567');
  await verifiedUser(other, 'Other Person', 'other@sell.test', '08062222222');
  const s = await owner('/admin-auth/start', { method: 'POST', body: { password: 'Secret123!' } });
  await owner('/admin-auth/confirm', { method: 'POST', body: { code: s.data.devCode } });
});

test('customers see where to send airtime and the rate; only configured networks are open', async () => {
  const r = await cust('/sell-airtime');
  assert.equal(r.status, 200);
  assert.equal(r.data.settings.enabled, true);
  assert.deepEqual(Object.keys(r.data.settings.networks), ['MTN']);
  assert.equal(r.data.settings.networks.MTN.number, '08030000000');
  assert.equal(r.data.settings.networks.MTN.rate, 0.8);
  assert.match(r.data.settings.networks.MTN.code, /\*600\*/);
  assert.equal((await sell(cust, { network: 'Airtel', phone: '08021234567' })).status, 400, 'closed network');
});

test('bad requests are refused: wrong PIN, wrong network number, our own number, out-of-range amount', async () => {
  assert.equal((await sell(cust, { pin: '1111' })).data.code, 'BAD_PIN');
  assert.equal((await sell(cust, { phone: '08021234567' })).data.field, 'phone', 'Airtel number on MTN');
  assert.equal((await sell(cust, { phone: '08030000000' })).data.field, 'phone', 'the receiving number itself');
  assert.equal((await sell(cust, { amount: '100' })).data.field, 'amount');
  assert.equal((await sell(cust, { amount: '25000' })).data.field, 'amount');
  assert.equal((await sell(cust, { method: 'bank', bankName: 'GTBank', accountNumber: '0123456789', accountName: 'Somebody Else' })).data.field, 'accountName', 'payout only to own name');
  assert.equal((await sell(cust, { simName: '' })).data.field, 'simName', 'SIM name is required');
  assert.equal((await sell(cust, { simName: 'Musa Bello' })).data.field, 'simName', 'SIM must be in the customer’s own name');
});

test('a SIM name that turns out not to match blocks payment; the admin must say what they found', async () => {
  const r = await sell(cust, { amount: '900' });
  const id = r.data.sale.id;
  assert.equal((await simCheck(id, 'bogus')).status, 400);
  assert.equal((await simCheck(id, 'mismatch')).data.field, 'note', 'a mismatch needs a note');
  const m = await simCheck(id, 'mismatch', 'Lookup shows MUSA BELLO');
  assert.equal(m.data.sale.simCheck, 'mismatch');
  assert.equal(m.data.sale.simCheckedBy, 'Shop Owner');
  assert.match((await owner(`/admin/airtime-sales/${id}/approve`, { method: 'POST', body: {} })).data.error, /didn’t match/);
  assert.equal((await owner(`/admin/airtime-sales/${id}/reject`, { method: 'POST', body: { reason: 'SIM not registered in your name' } })).data.sale.status, 'rejected');
  assert.equal((await simCheck(id)).status, 400, 'no re-checking a closed sale');
});

test('wallet payout: nothing is paid until approved, then exactly once (even with parallel clicks)', async () => {
  const before = await wallet(cust);
  const r = await sell(cust, {});
  assert.equal(r.status, 201);
  assert.equal(r.data.sale.status, 'pending');
  assert.equal(r.data.sale.payout, 800);
  assert.equal(await wallet(cust), before, 'no money before review');
  assert.equal((await sell(cust, {})).data.code, 'DUPLICATE', 'same sale twice');

  const queue = (await owner('/admin/airtime-sales?status=pending')).data;
  assert.equal(queue.sales.length, 1);
  assert.equal(queue.sales[0].userName, 'Chidi Okeke');

  const id = r.data.sale.id;
  assert.equal(queue.sales[0].simName, 'CHIDI OKEKE');
  assert.equal(queue.sales[0].simNameMatch, true);
  assert.equal((await owner(`/admin/airtime-sales/${id}/approve`, { method: 'POST', body: {} })).data.code, 'SIM_NOT_VERIFIED', 'SIM name must be verified first');
  assert.equal((await simCheck(id)).data.sale.simCheck, 'matched');
  const results = await Promise.all(Array.from({ length: 6 }, () => owner(`/admin/airtime-sales/${id}/approve`, { method: 'POST', body: {} })));
  assert.equal(results.filter(x => x.status === 200).length, 1, 'only one approval goes through');
  assert.equal(await wallet(cust), before + 800);
  const mine = (await cust('/sell-airtime')).data.requests.find(s => s.id === id);
  assert.equal(mine.status, 'paid');
  const credit = (await cust('/transactions?service=sellairtime')).data.transactions;
  assert.equal(credit.length, 1);
  assert.equal(credit[0].total, 800);
});

test('approving a smaller amount than claimed pays only for what arrived', async () => {
  const before = await wallet(cust);
  const r = await sell(cust, { amount: '2000' });
  await simCheck(r.data.sale.id);
  assert.equal((await owner(`/admin/airtime-sales/${r.data.sale.id}/approve`, { method: 'POST', body: { received: '5000' } })).status, 400, 'cannot exceed the claim');
  const ok = await owner(`/admin/airtime-sales/${r.data.sale.id}/approve`, { method: 'POST', body: { received: '1500' } });
  assert.equal(ok.data.sale.payout, 1200);
  assert.equal(await wallet(cust), before + 1200);
});

test('bank payout: approve, then mark paid with the transfer reference; the wallet is untouched', async () => {
  const before = await wallet(cust);
  const r = await sell(cust, { amount: '5000', method: 'bank', bankName: 'Opay', accountNumber: '8061234567', accountName: 'OKEKE CHIDI EMMANUEL' });
  assert.equal(r.status, 201);
  const id = r.data.sale.id;
  assert.equal((await owner(`/admin/airtime-sales/${id}/paid`, { method: 'POST', body: {} })).status, 400, 'must be approved first');
  await simCheck(id);
  const a =await owner(`/admin/airtime-sales/${id}/approve`, { method: 'POST', body: {} });
  assert.equal(a.data.sale.status, 'approved');
  assert.equal(a.data.sale.nameMatch, true);
  const p = await owner(`/admin/airtime-sales/${id}/paid`, { method: 'POST', body: { payoutRef: 'OPAY-123' } });
  assert.equal(p.data.sale.status, 'paid');
  assert.equal(p.data.sale.payoutRef, 'OPAY-123');
  assert.equal((await owner(`/admin/airtime-sales/${id}/paid`, { method: 'POST', body: {} })).status, 400, 'cannot pay twice');
  assert.equal(await wallet(cust), before);
  assert.equal((await cust('/sell-airtime')).data.lastBank.accountNumber, '8061234567', 'bank details are remembered');
});

test('rejecting needs a reason and pays nothing; customers can cancel their own pending requests only', async () => {
  const before = await wallet(cust);
  const r = await sell(cust, { amount: '700' });
  const id = r.data.sale.id;
  assert.equal((await owner(`/admin/airtime-sales/${id}/reject`, { method: 'POST', body: {} })).status, 400);
  const rej = await owner(`/admin/airtime-sales/${id}/reject`, { method: 'POST', body: { reason: 'Airtime not received' } });
  assert.equal(rej.data.sale.status, 'rejected');
  assert.equal((await owner(`/admin/airtime-sales/${id}/approve`, { method: 'POST', body: {} })).status, 400, 'rejected stays rejected');
  assert.equal(await wallet(cust), before);

  const c = await sell(cust, { amount: '600' });
  assert.equal((await other(`/sell-airtime/${c.data.sale.id}/cancel`, { method: 'POST', body: {} })).status, 404, 'not someone else’s');
  assert.equal((await cust(`/sell-airtime/${c.data.sale.id}/cancel`, { method: 'POST', body: {} })).data.sale.status, 'cancelled');
  assert.equal((await owner(`/admin/airtime-sales/${c.data.sale.id}/approve`, { method: 'POST', body: {} })).status, 400);
});

test('the daily limit counts everything not rejected or cancelled', async () => {
  // Used so far today: 1000 + 2000 + 5000 = 8000 of 30000.
  const r1 = await sell(other, { phone: '08062222222', amount: '20000' });
  assert.equal(r1.status, 201);
  const r2 = await sell(other, { phone: '08062222222', amount: '15000' });
  assert.equal(r2.data.code, 'DAILY_LIMIT');
});

test('admins control the feature: rates, numbers and switching networks on or off', async () => {
  assert.equal((await owner('/admin/settings', { method: 'PATCH', body: { sellAirtime: { networks: { Glo: { enabled: true } } } } })).status, 400, 'needs a number first');
  assert.equal((await owner('/admin/settings', { method: 'PATCH', body: { sellAirtime: { networks: { Glo: { number: '08031234567' } } } } })).status, 400, 'MTN number for Glo');
  const ok = await owner('/admin/settings', { method: 'PATCH', body: { sellAirtime: { networks: { Glo: { enabled: true, number: '08051234567', rate: 0.65 }, MTN: { rate: 0.85 } } } } });
  assert.equal(ok.status, 200);
  const s = (await cust('/sell-airtime')).data.settings;
  assert.deepEqual(Object.keys(s.networks).sort(), ['Glo', 'MTN']);
  assert.equal(s.networks.MTN.rate, 0.85);
  assert.equal(s.networks.MTN.number, '08030000000', 'unchanged fields are kept');
  await owner('/admin/settings', { method: 'PATCH', body: { sellAirtime: { enabled: false } } });
  assert.equal((await sell(cust, { amount: '900' })).data.code, 'SERVICE_OFF');
  const audit = (await owner('/admin/audit?q=sale.')).data.entries.map(e => e.action);
  assert.ok(audit.includes('sale.approve') && audit.includes('sale.paid') && audit.includes('sale.reject'));
});
