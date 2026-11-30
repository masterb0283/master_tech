// Production hardening: money safety under failures and races, brute-force limits, go-live checks.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-hard-'));
Object.assign(process.env, {
  VTU_PROVIDER: 'mock', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '', PAYSTACK_SECRET_KEY: '', // tests never use the real VTU provider
  DB_FILE: path.join(tmp, 'hard.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'owner@hard.test', BACKUP_KEEP: '0',
  REQUIRE_EMAIL_VERIFICATION: 'true', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '', PAYMENT_WEBHOOK_SECRET: 'hard-secret', WELCOME_BONUS: '1000', WELCOME_GIFT_REFERRALS: '0',
});
const realLog = console.log, realErr = console.error;
console.log = (...a) => { if (!String(a[0]).includes('[mail]')) realLog(...a); };
console.error = (...a) => { if (!String(a[0]).startsWith('[purchase]')) realErr(...a); };

const { app } = await import('../server.js');
const config = (await import('../src/config.js')).default;
const provider = (await import('../src/providers/index.js')).default;
const { readinessChecks } = await import('../src/readiness.js');

let server, base;
after(() => { server.close(); console.log = realLog; console.error = realErr; try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows */ } });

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
  await c('/wallet/fund', { method: 'POST', body: { amount: '20000' } });
  return verified.data.user;
}
async function unlock(c) {
  const s = await c('/admin-auth/start', { method: 'POST', body: { password: 'Secret123!' } });
  await c('/admin-auth/confirm', { method: 'POST', body: { code: s.data.devCode } });
}

const owner = client(), cust = client();
let custUser;
before(async () => {
  await new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api`; r(); }); });
  await verifiedUser(owner, 'Shop Owner', 'owner@hard.test', '08031111111');
  custUser = await verifiedUser(cust, 'Cust Omer', 'cust@hard.test', '08051111111');
  await unlock(owner);
});

test('a provider timeout leaves the order pending (no automatic refund); admin can confirm it', async () => {
  const orig = provider.buyAirtime;
  provider.buyAirtime = async () => { throw new Error('socket hang up'); }; // unknown outcome
  const before = (await cust('/me')).data.user.wallet;
  const r = await cust('/purchase', { method: 'POST', body: { service: 'airtime', network: 'MTN', phone: '08051111111', amount: '1000', pin: '2580' } });
  provider.buyAirtime = orig;
  assert.equal(r.status, 202);
  assert.equal(r.data.pending, true);
  assert.equal(r.data.transaction.status, 'pending');
  assert.ok(r.data.user.wallet < before, 'money stays reserved, not refunded');

  const pending = (await owner('/admin/transactions?status=pending')).data.transactions;
  assert.equal(pending.length, 1, 'status filter finds pending orders in SQL');
  const done = await owner(`/admin/transactions/${pending[0].id}/complete`, { method: 'POST', body: {} });
  assert.equal(done.data.transaction.status, 'success');
  assert.equal((await owner(`/admin/transactions/${pending[0].id}/complete`, { method: 'POST', body: {} })).status, 400, 'cannot complete twice');
});

test('a definite provider rejection still refunds immediately', async () => {
  config.mockFailureRate = 1;
  const before = (await cust('/me')).data.user.wallet;
  const r = await cust('/purchase', { method: 'POST', body: { service: 'airtime', network: 'MTN', phone: '+2348051111111', amount: '500', pin: '2580' } });
  config.mockFailureRate = 0;
  assert.equal(r.data.code, 'PROVIDER_FAILED');
  assert.equal(r.data.user.wallet, before);
});

test('purchase forms accept +234 phone numbers', async () => {
  const r = await cust('/purchase', { method: 'POST', body: { service: 'airtime', network: 'MTN', phone: '+234 805 111 1111', amount: '100', pin: '2580' } });
  assert.equal(r.status, 200);
  assert.ok(r.data.transaction.fields.some(([k, v]) => k === 'Phone number' && v === '08051111111'));
});

test('parallel wrong-PIN guesses cannot get past the 5-attempt limit', async () => {
  const guess = (p) => cust('/purchase', { method: 'POST', body: { service: 'airtime', network: 'MTN', phone: '08051111111', amount: '100', pin: p } });
  const results = await Promise.all(Array.from({ length: 12 }, (_, i) => guess(String(1000 + i * 7).padStart(4, '0'))));
  const checked = results.filter(r => r.data.code === 'BAD_PIN').length;
  assert.ok(checked <= 4, `at most 4 "wrong PIN" answers before the lock (got ${checked})`);
  assert.ok(results.some(r => r.data.code === 'PIN_LOCKED'));
  assert.equal((await guess('2580')).data.code, 'PIN_LOCKED', 'even the right PIN is refused while locked');
  await owner(`/admin/users/${custUser.id}/reset-pin`, { method: 'POST', body: {} });
  await cust('/me/pin', { method: 'POST', body: { pin: '2580', current: 'Secret123!' } });
});

test('the same payment notification arriving many times at once credits exactly once', async () => {
  const me = (await cust('/me')).data.user;
  const payload = JSON.stringify({ event: 'transfer.success', reference: 'GW-RACE-1', accountNumber: me.accountNumber, amount: 7000 });
  const sig = crypto.createHmac('sha256', 'hard-secret').update(payload).digest('hex');
  const send = () => fetch(base + '/webhooks/payment', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-MT-Signature': sig }, body: payload });
  const res = await Promise.all(Array.from({ length: 8 }, send));
  assert.ok(res.every(r => r.status === 200), 'no server errors');
  assert.equal((await cust('/me')).data.user.wallet, me.wallet + 7000);
  // A malformed (non-ASCII) signature is a clean 401, not a crash.
  const weird = await fetch(base + '/webhooks/payment', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-MT-Signature': 'é'.repeat(64) }, body: payload });
  assert.equal(weird.status, 401);
});

test('an account is locked after 10 wrong passwords, even from different places', async () => {
  const c = client();
  const s = await c('/auth/signup', { method: 'POST', body: { name: 'Lock Me', email: 'lock@hard.test', phone: '08071111111', password: 'Secret123!', agree: true } });
  await c('/auth/verify', { method: 'POST', body: { code: s.data.verification.devCode } });
  for (let i = 0; i < 10; i++) await client()('/auth/login', { method: 'POST', body: { id: 'lock@hard.test', password: 'wrong-' + i } });
  const r = await client()('/auth/login', { method: 'POST', body: { id: 'lock@hard.test', password: 'Secret123!' } });
  assert.equal(r.status, 429);
});

test('a password reset by email also verifies an unverified email and pays the bonus', async () => {
  // Accounts created before sign-ups waited for the code (or marked unverified by an admin) can still be unverified.
  const c = client();
  const s = await c('/auth/signup', { method: 'POST', body: { name: 'Res Etter', email: 'reset@hard.test', phone: '08091111111', password: 'Secret123!', agree: true } });
  await c('/auth/verify', { method: 'POST', body: { code: s.data.verification.devCode } });
  const { run } = await import('../src/db.js');
  run('UPDATE users SET email_verified_at = NULL, bonus_paid = 0, wallet_kobo = 0 WHERE email = ?', 'reset@hard.test');
  const f = await client()('/auth/forgot', { method: 'POST', body: { id: 'reset@hard.test' } });
  const token = new URL(f.data.devResetLink.replace('#reset?', '?')).searchParams.get('token');
  assert.equal((await client()('/auth/reset', { method: 'POST', body: { token, password: 'NewSecret456!' } })).status, 200);
  const l = client();
  const me = (await l('/auth/login', { method: 'POST', body: { id: 'reset@hard.test', password: 'NewSecret456!' } })).data.user;
  assert.equal(me.emailVerified, true);
  assert.equal(me.wallet, 1000);
});

test('bad requests get clean 4xx answers', async () => {
  const bad = await fetch(base + '/auth/login', { method: 'POST', headers: { 'X-MT-Client': 'web', 'Content-Type': 'application/json' }, body: '{not json' });
  assert.equal(bad.status, 400);
  const big = await fetch(base + '/auth/login', { method: 'POST', headers: { 'X-MT-Client': 'web', 'Content-Type': 'application/json' }, body: JSON.stringify({ x: 'a'.repeat(200_000) }) });
  assert.equal(big.status, 413);
});

test('go-live checks block unsafe production settings', () => {
  const saved = { demoMode: config.demoMode, provider: config.provider, isProd: config.isProd };
  Object.assign(config, { demoMode: false, provider: 'mock', isProd: true });
  const r = readinessChecks();
  Object.assign(config, saved);
  assert.ok(r.blockers.some(b => /mock/.test(b)), 'mock provider with real money is blocked');
  assert.ok(r.blockers.some(b => /email service/.test(b)), 'verification without an email service is blocked');
});

test('times are Nigerian time', () => {
  assert.equal(process.env.TZ, 'Africa/Lagos');
  assert.equal(new Date('2026-01-01T23:30:00Z').getDate(), 2, '23:30 UTC is already the next day in Lagos');
});
