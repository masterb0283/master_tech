// Sign-up codes by SMS: the customer chooses email or SMS; either one verifies the account. No real SMS is sent
// (demo/mock mode returns the code instead).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-smscode-'));
Object.assign(process.env, {
  VTU_PROVIDER: 'mock', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '', PAYSTACK_SECRET_KEY: '',
  TERMII_API_KEY: '', BULKSMS_API_TOKEN: '', BIGISUB_API_KEY: '', SMS_PROVIDER: '',
  DB_FILE: path.join(tmp, 'sms.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'boss@sms.test', BACKUP_KEEP: '0',
  REQUIRE_EMAIL_VERIFICATION: 'true', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '', SIGNUP_SMS: 'true',
});
const realLog = console.log;
console.log = (...a) => { if (!String(a[0]).includes('[mail]')) realLog(...a); };

const { app } = await import('../server.js');
let server, base;
before(() => new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api`; r(); }); }));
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
const signup = (c, name, email, phone, extra = {}) => c('/auth/signup', { method: 'POST', body: { name, email, phone, password: 'Secret123!', agree: true, ...extra } });

test('the site tells the app that SMS codes are available', async () => {
  const r = await client()('/bootstrap');
  assert.equal(r.status, 200);
  assert.equal(r.data.config.signupSms, true);
});

test('a customer can get the sign-up code by SMS; the phone then counts as verified', async () => {
  const { get } = await import('../src/db.js');
  const c = client();
  const r = await signup(c, 'Bola Ade', 'bola@sms.test', '08031112222', { via: 'sms' });
  assert.equal(r.status, 201);
  assert.equal(r.data.pending, true);
  assert.equal(r.data.verification.via, 'sms');
  assert.ok(!r.data.verification.phone.includes('1112'), 'the number is masked');
  assert.match(r.data.verification.devCode, /^\d{6}$/);
  assert.equal(get('SELECT COUNT(*) AS n FROM code_sms WHERE phone = ?', '08031112222').n, 1, 'the SMS is counted');
  const st = await c('/auth/signup/pending');
  assert.equal(st.data.pending.via, 'sms', 'the code screen remembers it went by SMS');

  const ok = await c('/auth/verify', { method: 'POST', body: { code: r.data.verification.devCode } });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.user.emailVerified, true, 'the account counts as verified');
  assert.equal(ok.data.user.phoneVerified, true);
  assert.equal(ok.data.user.emailConfirmed, false, 'the email itself is not confirmed');
  const u = get('SELECT * FROM users WHERE email = ?', 'bola@sms.test');
  assert.ok(u.phone_verified_at);
  assert.equal(u.email_verified_at, null);
  assert.equal((await c('/wallet/fund', { method: 'POST', body: { amount: '1000' } })).data?.code === 'UNVERIFIED', false, 'not blocked as unverified');
});

test('email stays the default, and the customer can switch the channel while waiting', async () => {
  const c = client();
  const r = await signup(c, 'Chidi Eze', 'chidi@sms.test', '08033334444');
  assert.equal(r.data.verification.via, 'email');
  const soon = await c('/auth/verify/channel', { method: 'POST', body: { via: 'sms' } });
  assert.equal(soon.status, 429, 'a short wait before switching');

  const { run, get } = await import('../src/db.js');
  run("UPDATE pending_signups SET sends = '[]' WHERE email = ?", 'chidi@sms.test'); // as if the wait had passed
  const sw = await c('/auth/verify/channel', { method: 'POST', body: { via: 'sms' } });
  assert.equal(sw.status, 200);
  assert.equal(sw.data.verification.via, 'sms');
  assert.equal(get('SELECT via FROM pending_signups WHERE email = ?', 'chidi@sms.test').via, 'sms');
  const ok = await c('/auth/verify', { method: 'POST', body: { code: sw.data.verification.devCode } });
  assert.equal(ok.status, 200);
  assert.ok(get('SELECT phone_verified_at FROM users WHERE email = ?', 'chidi@sms.test').phone_verified_at);
});

test('SMS codes are limited per number per day', async () => {
  const { run } = await import('../src/db.js');
  const t = new Date().toISOString();
  for (let i = 0; i < 4; i++) run('INSERT INTO code_sms (phone, sent_at) VALUES (?,?)', '08035556666', t);
  const r = await signup(client(), 'Dayo Bello', 'dayo@sms.test', '08035556666', { via: 'sms' });
  assert.equal(r.status, 429);
  assert.equal(r.data.code, 'SMS_LIMIT');
  const e = await signup(client(), 'Dayo Bello', 'dayo@sms.test', '08035556666', { via: 'email' });
  assert.equal(e.status, 201, 'email still works');
});

test('a single name or username is enough to sign up; one letter is not', async () => {
  const ok = await signup(client(), 'adaking', 'adaking@sms.test', '08037771111');
  assert.equal(ok.status, 201, JSON.stringify(ok.data));
  const bad = await signup(client(), 'A', 'a1@sms.test', '08037771112');
  assert.equal(bad.status, 400);
  assert.equal(bad.data.field, 'name');
});

test('a customer verified by SMS can confirm their email later from Profile', async () => {
  const { get } = await import('../src/db.js');
  const c = client();
  const r = await signup(c, 'Efe Oke', 'efe@sms.test', '08036660001', { via: 'sms' });
  const v = await c('/auth/verify', { method: 'POST', body: { code: r.data.verification.devCode } });
  assert.equal(v.data.user.emailConfirmed, false);
  const s = await c('/auth/email/confirm/send', { method: 'POST', body: {} });
  assert.equal(s.status, 200, JSON.stringify(s.data));
  assert.equal(s.data.verification.email, 'efe@sms.test');
  assert.match(s.data.verification.devCode, /^\d{6}$/);
  assert.equal((await c('/auth/email/confirm/send', { method: 'POST', body: {} })).status, 429, 'a short wait between codes');
  assert.equal((await c('/auth/email/confirm', { method: 'POST', body: { code: '000000' === s.data.verification.devCode ? '111111' : '000000' } })).status, 400);
  const ok = await c('/auth/email/confirm', { method: 'POST', body: { code: s.data.verification.devCode } });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal(ok.data.user.emailConfirmed, true);
  const u = get('SELECT email_verified_at, phone_verified_at FROM users WHERE email = ?', 'efe@sms.test');
  assert.ok(u.email_verified_at && u.phone_verified_at, 'both confirmed');
  assert.equal((await client()('/auth/email/confirm/send', { method: 'POST', body: {} })).status, 401, 'needs login');
});

test('password reset for an account verified by SMS goes to the phone, not the unconfirmed email', async () => {
  const { get } = await import('../src/db.js');
  const c = client();
  const r = await signup(c, 'Gbenga', 'gbenga-typo@sms.test', '08036660002', { via: 'sms' });
  await c('/auth/verify', { method: 'POST', body: { code: r.data.verification.devCode } });
  const f = await client()('/auth/forgot', { method: 'POST', body: { id: 'gbenga-typo@sms.test' } });
  assert.equal(f.status, 200, JSON.stringify(f.data));
  assert.match(f.data.message, /by SMS to 0803•••0002/);
  const token = new URL(f.data.devResetLink.replace('/#reset?', '/reset?')).searchParams.get('token');
  const done = await client()('/auth/reset', { method: 'POST', body: { token, password: 'NewSecret123!' } });
  assert.equal(done.status, 200, JSON.stringify(done.data));
  assert.equal(get('SELECT email_verified_at FROM users WHERE email = ?', 'gbenga-typo@sms.test').email_verified_at, null, 'an SMS link does not confirm the email');
});

test('the owner email can never be verified by SMS (admin rights come with the email)', async () => {
  const c = client();
  const r = await signup(c, 'Not Boss', 'boss@sms.test', '08036660009', { via: 'sms' });
  assert.equal(r.status, 201);
  assert.equal(r.data.verification.via, 'email', 'forced to email');
  const { run } = await import('../src/db.js');
  run("UPDATE pending_signups SET sends = '[]' WHERE email = ?", 'boss@sms.test');
  const sw = await c('/auth/verify/channel', { method: 'POST', body: { via: 'sms' } });
  assert.equal(sw.status, 400);
  assert.equal(sw.data.code, 'EMAIL_ONLY');
});
