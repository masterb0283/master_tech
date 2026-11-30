// Email verification, admin panel security (step-up unlock, audit log) and admin controls.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-sec-'));
Object.assign(process.env, {
  VTU_PROVIDER: 'mock', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '', PAYSTACK_SECRET_KEY: '', // tests never use the real VTU provider
  DB_FILE: path.join(tmp, 'sec.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'ada@sec.test', BACKUP_KEEP: '0',
  REQUIRE_EMAIL_VERIFICATION: 'true', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '', WELCOME_BONUS: '1000', WELCOME_GIFT_REFERRALS: '0', REFERRAL_BONUS: '200',
});
const realLog = console.log;
console.log = (...a) => { if (!String(a[0]).includes('[mail]')) realLog(...a); }; // keep test output tidy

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

const admin = client(), cust = client();
let adminCode = '', custCode = '', custId = '';

test('sign-up details are not saved as an account until the email code is entered; bonuses wait for verification', async () => {
  const { get } = await import('../src/db.js');
  const r = await signup(admin, 'Ada Okafor', 'ada@sec.test', '08031234567');
  assert.equal(r.status, 201);
  assert.equal(r.data.user, null, 'no account yet');
  assert.equal(r.data.pending, true);
  assert.match(r.data.verification.devCode, /^\d{6}$/);
  adminCode = r.data.verification.devCode;
  assert.equal(get('SELECT COUNT(*) AS n FROM users WHERE email = ?', 'ada@sec.test').n, 0, 'nothing saved in users');
  assert.equal((await client()('/auth/login', { method: 'POST', body: { id: 'ada@sec.test', password: 'Secret123!' } })).status, 401, 'cannot log in before verifying');
  assert.equal((await admin('/wallet/fund', { method: 'POST', body: { amount: '5000' } })).status, 401, 'no session before verifying');
  assert.equal((await admin('/auth/signup/pending')).data.pending.email, 'ada@sec.test', 'the code screen can be resumed after a reload');

  const wrong = await admin('/auth/verify', { method: 'POST', body: { code: adminCode === '000000' ? '111111' : '000000' } });
  assert.equal(wrong.status, 400);
  assert.equal(wrong.data.code, 'BAD_CODE');
  assert.equal((await admin('/auth/verify/resend', { method: 'POST', body: {} })).status, 429, 'resend has a cooldown');

  const ok = await admin('/auth/verify', { method: 'POST', body: { code: adminCode } });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.user.emailVerified, true);
  assert.equal(ok.data.user.wallet, 1000, 'welcome bonus paid on verification');
  assert.equal((await admin('/wallet/fund', { method: 'POST', body: { amount: '5000' } })).status, 200);
});

test('a used code cannot be reused, and five wrong codes kill a code', async () => {
  const me = (await admin('/me')).data.user;
  const r = await signup(cust, 'Bola Ade', 'bola@sec.test', '08051234567', { ref: me.referralCode });
  custCode = r.data.verification.devCode;
  for (let i = 0; i < 5; i++) await cust('/auth/verify', { method: 'POST', body: { code: custCode === '999999' ? '888888' : '999999' } });
  const dead = await cust('/auth/verify', { method: 'POST', body: { code: custCode } });
  assert.equal(dead.data.code, 'CODE_EXPIRED');
});

test('resending a code works after the cooldown; the referrer is NOT paid on verification (only after the friend buys)', async () => {
  const before = (await admin('/me')).data.user.wallet;
  // Skip the 60-second cooldown by back-dating the last code.
  const { run } = await import('../src/db.js');
  run('UPDATE pending_signups SET sends = ? WHERE email = ?', JSON.stringify([Date.now() - 120_000]), 'bola@sec.test');
  const re = await cust('/auth/verify/resend', { method: 'POST', body: {} });
  assert.equal(re.status, 200);
  const ok = await cust('/auth/verify', { method: 'POST', body: { code: re.data.verification.devCode } });
  assert.equal(ok.status, 200);
  custId = ok.data.user.id;
  assert.equal((await admin('/me')).data.user.wallet, before, 'referral bonus waits for the friend’s purchases');
});

test('admin panel stays locked until password + emailed code; non-admins cannot unlock', async () => {
  assert.equal((await admin('/admin/overview')).data.code, 'ADMIN_LOCKED');
  assert.equal((await cust('/admin-auth/start', { method: 'POST', body: { password: 'Secret123!' } })).status, 403);
  assert.equal((await cust('/admin/overview')).status, 403);

  assert.equal((await admin('/admin-auth/start', { method: 'POST', body: { password: 'wrong-password' } })).status, 401);
  const start = await admin('/admin-auth/start', { method: 'POST', body: { password: 'Secret123!' } });
  assert.equal(start.status, 200);
  assert.match(start.data.email, /•/, 'email is masked');
  const bad = start.data.devCode === '123456' ? '654321' : '123456';
  assert.equal((await admin('/admin-auth/confirm', { method: 'POST', body: { code: bad } })).status, 400);
  assert.equal((await admin('/admin-auth/confirm', { method: 'POST', body: { code: start.data.devCode } })).status, 200);
  assert.equal((await admin('/admin/overview')).status, 200);
  assert.equal((await admin('/admin-auth/status')).data.unlocked, true);
});

test('admin settings control the live store and are validated', async () => {
  const off = await admin('/admin/settings', { method: 'PATCH', body: { services: { data: false }, fees: { welcomeBonus: 1500 }, announcement: 'Promo: 10% off MTN today' } });
  assert.equal(off.status, 200);
  const boot = (await client()('/bootstrap')).data;
  assert.equal(boot.config.services.data, false);
  assert.equal(boot.config.fees.welcomeBonus, 1500);
  assert.equal(boot.config.announcement, 'Promo: 10% off MTN today');

  assert.equal((await cust('/me/pin', { method: 'POST', body: { pin: '2580' } })).status, 200);
  const plan = boot.catalog.plans[0];
  const blocked = await cust('/purchase', { method: 'POST', body: { service: 'data', planId: plan.id, phone: '08051234567', pin: '2580' } });
  assert.equal(blocked.data.code, 'SERVICE_OFF');

  assert.equal((await admin('/admin/settings', { method: 'PATCH', body: { examPrices: { waec: 4200 } } })).status, 200);
  assert.equal((await client()('/catalog')).data.exams.find(e => e.id === 'waec').price, 4200);

  assert.equal((await admin('/admin/settings', { method: 'PATCH', body: { maintenance: true, services: { data: true } } })).status, 200);
  const maint = await cust('/purchase', { method: 'POST', body: { service: 'data', planId: plan.id, phone: '08051234567', pin: '2580' } });
  assert.equal(maint.data.code, 'MAINTENANCE');
  assert.equal((await admin('/admin/settings', { method: 'PATCH', body: { maintenance: false } })).status, 200);

  assert.equal((await admin('/admin/settings', { method: 'PATCH', body: { fees: { airtimeDiscount: 5 } } })).status, 400, 'out-of-range values are rejected');
  assert.equal((await admin('/admin/settings', { method: 'PATCH', body: { signupsOpen: false } })).status, 200);
  assert.equal((await signup(client(), 'Chi Obi', 'chi@sec.test', '08071234567')).data.code, 'SIGNUPS_CLOSED');
  await admin('/admin/settings', { method: 'PATCH', body: { signupsOpen: true } });
});

test('admin user controls, with protection for the last admin', async () => {
  const me = (await admin('/me')).data.user;
  assert.equal((await admin(`/admin/users/${me.id}`, { method: 'PATCH', body: { role: 'user' } })).status, 400, 'cannot demote yourself');
  assert.equal((await admin(`/admin/users/${me.id}`, { method: 'PATCH', body: { status: 'suspended' } })).status, 400);

  const detail = await admin(`/admin/users/${custId}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.data.user.emailVerified, true);

  assert.equal((await admin(`/admin/users/${custId}/reset-pin`, { method: 'POST', body: {} })).data.user.hasPin, false);
  assert.equal((await admin(`/admin/users/${custId}/logout`, { method: 'POST', body: {} })).status, 200);
  assert.equal((await cust('/me')).status, 401, 'customer was signed out everywhere');

  const promote = await admin(`/admin/users/${custId}`, { method: 'PATCH', body: { role: 'admin' } });
  assert.equal(promote.data.user.role, 'admin');
  await admin(`/admin/users/${custId}`, { method: 'PATCH', body: { role: 'user' } });
});

test('bulk price change and audit trail', async () => {
  const before = (await admin('/admin/plans')).data.plans.filter(p => p.network === 'Glo');
  const r = await admin('/admin/plans/bulk', { method: 'POST', body: { network: 'Glo', percent: 10 } });
  assert.equal(r.status, 200);
  assert.equal(r.data.changed, before.length);
  for (const p of before) assert.equal(r.data.plans.find(x => x.id === p.id).price, Math.round(p.price * 1.1));

  const log = (await admin('/admin/audit')).data.entries.map(e => e.action);
  for (const a of ['admin.unlock', 'admin.unlock_failed', 'settings.update', 'user.reset_pin', 'user.force_logout', 'user.update', 'plan.bulk_price']) {
    assert.ok(log.includes(a), `audit log has ${a}`);
  }
  const entry = (await admin('/admin/audit')).data.entries.find(e => e.action === 'admin.unlock_failed');
  assert.ok(!JSON.stringify(entry).includes('wrong-password'), 'passwords are never logged');
});

test('only the owner approves admins; signing up first or an unapproved email never gives admin', async () => {
  // A random sign-up is never admin.
  const rando = client();
  const r = await signup(rando, 'Rand Om', 'rando@sec.test', '08061234567');
  const rv = await rando('/auth/verify', { method: 'POST', body: { code: r.data.verification.devCode } });
  assert.equal(rv.data.user.role, 'user');

  // Owner pre-approves an email; that person becomes admin when they sign up.
  assert.equal((await admin('/admin/admins', { method: 'POST', body: { email: 'Helper@Sec.test' } })).data.invited, true);
  const helper = client();
  const h = await signup(helper, 'Hel Per', 'helper@sec.test', '08091234567');
  assert.equal((await helper('/admin-auth/start', { method: 'POST', body: { password: 'Secret123!' } })).status, 401, 'approved admin has no account until the email is verified');
  const hv = await helper('/auth/verify', { method: 'POST', body: { code: h.data.verification.devCode } });
  assert.equal(hv.data.user.role, 'admin');
  const st = await helper('/admin-auth/start', { method: 'POST', body: { password: 'Secret123!' } });
  assert.equal((await helper('/admin-auth/confirm', { method: 'POST', body: { code: st.data.devCode } })).status, 200);

  // The helper admin can work, but cannot approve admins or touch the owner.
  assert.equal((await helper('/admin/overview')).status, 200);
  const ownerId = (await admin('/me')).data.user.id;
  const randoId = rv.data.user.id;
  assert.equal((await helper('/admin/admins', { method: 'POST', body: { email: 'rando@sec.test' } })).data.code, 'OWNER_ONLY');
  assert.equal((await helper(`/admin/users/${randoId}`, { method: 'PATCH', body: { role: 'admin' } })).data.code, 'OWNER_ONLY');
  assert.equal((await helper(`/admin/users/${ownerId}`, { method: 'PATCH', body: { status: 'suspended' } })).data.code, 'OWNER_PROTECTED');
  assert.equal((await helper(`/admin/users/${ownerId}/logout`, { method: 'POST', body: {} })).data.code, 'OWNER_PROTECTED');
  assert.equal((await helper(`/admin/users/${ownerId}/wallet`, { method: 'POST', body: { direction: 'debit', amount: '1', note: 'x' } })).data.code, 'OWNER_PROTECTED');

  // The owner can't be removed; the owner can remove the helper, who loses access immediately.
  assert.equal((await admin('/admin/admins/ada@sec.test', { method: 'DELETE' })).status, 400);
  const list = (await admin('/admin/admins')).data;
  assert.equal(list.youAreOwner, true);
  assert.deepEqual(list.admins.map(a => a.email).sort(), ['ada@sec.test', 'helper@sec.test']);
  assert.equal((await admin('/admin/admins/helper@sec.test', { method: 'DELETE' })).status, 200);
  assert.equal((await helper('/admin/overview')).status, 403);
});

test('a mistyped email can be corrected on the code screen without filling the form again', async () => {
  const { get } = await import('../src/db.js');
  const c = client();
  const s = await signup(c, 'Typo Person', 'typo@sec.tset', '08021234567');
  const oldCode = s.data.verification.devCode;
  assert.equal((await c('/auth/verify/email', { method: 'POST', body: { email: 'not-an-email' } })).status, 400);
  assert.equal((await c('/auth/verify/email', { method: 'POST', body: { email: 'ada@sec.test' } })).status, 409, 'cannot take a registered email');
  const ch = await c('/auth/verify/email', { method: 'POST', body: { email: 'Typo@Sec.test' } });
  assert.equal(ch.status, 200);
  assert.equal(ch.data.verification.email, 'typo@sec.test');
  if (oldCode !== ch.data.verification.devCode) {
    assert.equal((await c('/auth/verify', { method: 'POST', body: { code: oldCode } })).status, 400, 'the code sent to the wrong email no longer works');
  }
  const ok = await c('/auth/verify', { method: 'POST', body: { code: ch.data.verification.devCode } });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.user.email, 'typo@sec.test');
  assert.equal(ok.data.user.name, 'Typo Person', 'the other details were kept');
  assert.equal(get('SELECT COUNT(*) AS n FROM pending_signups WHERE email IN (?, ?)', 'typo@sec.tset', 'typo@sec.test').n, 0, 'pending details are removed once the account exists');
  assert.equal((await client()('/auth/login', { method: 'POST', body: { id: '08021234567', password: 'Secret123!' } })).status, 200);
});

test('an unfinished sign-up never blocks the email or number, and can be cancelled', async () => {
  const { get, run } = await import('../src/db.js');
  const first = client();
  await signup(first, 'Half Done', 'half@sec.test', '08041234567');
  // Same details again (e.g. from another phone): allowed, and replaces the unfinished one.
  const again = client();
  const s = await signup(again, 'Half Done', 'half@sec.test', '08041234567');
  assert.equal(s.status, 201);
  assert.equal(get('SELECT COUNT(*) AS n FROM pending_signups WHERE email = ?', 'half@sec.test').n, 1);
  assert.equal((await first('/auth/verify', { method: 'POST', body: { code: '123456' } })).data.code, 'SIGNUP_EXPIRED');
  // "Start again" clears it.
  assert.equal((await again('/auth/signup/cancel', { method: 'POST', body: {} })).status, 200);
  assert.equal(get('SELECT COUNT(*) AS n FROM pending_signups WHERE email = ?', 'half@sec.test').n, 0);
  // Unfinished sign-ups are deleted after an hour.
  const late = client();
  await signup(late, 'Too Late', 'late@sec.test', '08081234567');
  run('UPDATE pending_signups SET expires_at = ? WHERE email = ?', new Date(Date.now() - 1000).toISOString(), 'late@sec.test');
  assert.equal((await late('/auth/verify', { method: 'POST', body: { code: '123456' } })).data.code, 'SIGNUP_EXPIRED');
  await signup(client(), 'Some One', 'someone@sec.test', '08001234567'); // any sign-up clears expired rows
  assert.equal(get('SELECT COUNT(*) AS n FROM pending_signups WHERE email = ?', 'late@sec.test').n, 0);
});

test('locking the admin panel takes effect immediately', async () => {
  assert.equal((await admin('/admin-auth/lock', { method: 'POST', body: {} })).status, 200);
  assert.equal((await admin('/admin/overview')).data.code, 'ADMIN_LOCKED');
});
