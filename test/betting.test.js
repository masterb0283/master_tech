// Fund betting: the customer ID is checked first, amounts are ₦100–₦5,000, a service fee is added, failures refund.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-betting-'));
Object.assign(process.env, {
  VTU_PROVIDER: 'mock', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '', PAYSTACK_SECRET_KEY: '', // tests never use the real VTU provider
  DB_FILE: path.join(tmp, 'b.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'owner@bet.test', BACKUP_KEEP: '0',
  REQUIRE_EMAIL_VERIFICATION: 'true', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '',
  WELCOME_BONUS: '0', REFERRAL_BONUS: '0', BETTING_FEE: '20', GEMINI_API_KEY: '', GROQ_API_KEY: '', ANTHROPIC_API_KEY: '',
});
const realLog = console.log, realErr = console.error;
console.log = (...a) => { if (!String(a[0]).includes('[mail]')) realLog(...a); };
console.error = (...a) => { if (!String(a[0]).startsWith('[purchase]')) realErr(...a); };
const { app } = await import('../server.js');
const config = (await import('../src/config.js')).default;
let server, base;
after(() => { server.close(); console.log = realLog; console.error = realErr; try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows */ } });

function client() {
  let cookie = '';
  return async (p, { method = 'GET', body } = {}) => {
    const res = await fetch(base + p, { method, headers: { 'X-MT-Client': 'web', ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const set = res.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
    let data = null; try { data = await res.json(); } catch { /* empty */ }
    return { status: res.status, data };
  };
}
const ada = client(), owner = client();
const me = async c => (await c('/me')).data.user;
const bet = body => ada('/purchase', { method: 'POST', body: { service: 'betting', company: 'BET9JA', customerId: '57025731', amount: '1000', pin: '2580', ...body } });
before(async () => {
  await new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api`; r(); }); });
  for (const [c, name, email, phone] of [[owner, 'Shop Owner', 'owner@bet.test', '08011111111'], [ada, 'Ada Okafor', 'ada@bet.test', '08031234567']]) {
    const s = await c('/auth/signup', { method: 'POST', body: { name, email, phone, password: 'Secret123!', agree: true } });
    await c('/auth/verify', { method: 'POST', body: { code: s.data.verification.devCode } });
    await c('/me/pin', { method: 'POST', body: { pin: '2580' } });
  }
  await ada('/wallet/fund', { method: 'POST', body: { amount: '10000' } });
});

test('the catalog lists the betting companies, limits and fee', async () => {
  const b = (await ada('/catalog')).data.betting;
  assert.ok(b.companies.some(c => c.code === 'BET9JA' && c.name === 'Bet9ja'));
  assert.ok(b.companies.length >= 10);
  assert.deepEqual([b.min, b.max, b.fee], [100, 5000, 20]);
});

test('customer IDs are checked before paying; unknown IDs are refused and nothing is charged', async () => {
  const v = await ada('/verify/betting', { method: 'POST', body: { company: 'BET9JA', customerId: '57025731' } });
  assert.equal(v.status, 200);
  assert.ok(v.data.name);
  assert.equal((await ada('/verify/betting', { method: 'POST', body: { company: 'NOPE', customerId: '57025731' } })).data.field, 'company');
  const w = (await me(ada)).wallet;
  const r = await bet({ customerId: '000123' });
  assert.equal(r.status, 404);
  assert.equal((await me(ada)).wallet, w, 'nothing charged for an unknown account');
});

test('a top-up charges amount + fee, records the account name, and saves the ID if asked', async () => {
  const w = (await me(ada)).wallet;
  const r = await bet({ saveBeneficiary: true });
  assert.equal(r.status, 200);
  assert.equal(r.data.transaction.total, 1020);
  assert.ok(r.data.transaction.fields.some(([k]) => k === 'Account name'));
  assert.equal((await me(ada)).wallet, w - 1020);
  assert.ok((await me(ada)).beneficiaries.some(b => b.kind === 'betting' && b.number === '57025731'));
});

test('amounts outside ₦100–₦5,000 are refused; failures refund in full', async () => {
  assert.equal((await bet({ amount: '50' })).data.field, 'amount');
  assert.equal((await bet({ amount: '5001' })).data.field, 'amount');
  const w = (await me(ada)).wallet;
  config.mockFailureRate = 1;
  const r = await bet({});
  config.mockFailureRate = 0;
  assert.equal(r.status, 502);
  assert.equal((await me(ada)).wallet, w, 'refunded, fee included');
});

test('admins can change the fee and switch betting off', async () => {
  const s = await owner('/admin-auth/start', { method: 'POST', body: { password: 'Secret123!' } });
  await owner('/admin-auth/confirm', { method: 'POST', body: { code: s.data.devCode } });
  assert.equal((await owner('/admin/settings', { method: 'PATCH', body: { fees: { bettingFee: 50 } } })).status, 200);
  assert.equal((await bet({ amount: '500' })).data.transaction.total, 550);
  await owner('/admin/settings', { method: 'PATCH', body: { services: { betting: false } } });
  assert.equal((await bet({})).data.code, 'SERVICE_OFF');
});
