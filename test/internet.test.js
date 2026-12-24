// Smile internet: the account is checked first, plans sell at face value, airtime has limits, failures refund.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-internet-'));
Object.assign(process.env, {
  VTU_PROVIDER: 'mock', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '', PAYSTACK_SECRET_KEY: '', // tests never use the real VTU provider
  DB_FILE: path.join(tmp, 'n.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'owner@net.test', BACKUP_KEEP: '0',
  REQUIRE_EMAIL_VERIFICATION: 'true', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '',
  WELCOME_BONUS: '0', REFERRAL_BONUS: '0', GEMINI_API_KEY: '', GROQ_API_KEY: '', ANTHROPIC_API_KEY: '',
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
before(async () => {
  await new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api`; r(); }); });
  for (const [c, name, email, phone] of [[owner, 'Shop Owner', 'owner@net.test', '08011111111'], [ada, 'Ada Okafor', 'ada@net.test', '08031234567']]) {
    const s = await c('/auth/signup', { method: 'POST', body: { name, email, phone, password: 'Secret123!', agree: true } });
    await c('/auth/verify', { method: 'POST', body: { code: s.data.verification.devCode } });
    await c('/me/pin', { method: 'POST', body: { pin: '2580' } });
  }
  await ada('/wallet/fund', { method: 'POST', body: { amount: '10000' } });
});
const { parseSmileList, parseSmileName, applyJambList } = await import('../src/internet.js');
const { run } = await import('../src/db.js');
const { reloadSettings } = await import('../src/settings.js');

// A trimmed copy of ClubKonnect's APISmilePackagesV2 reply.
const SMILE = { MOBILE_NETWORK: { 'smile-direct': [{ ID: 'smile-direct', PRODUCT: [
  { PACKAGE_ID: 'airtime', PACKAGE_NAME: 'Buy Airtime', PACKAGE_AMOUNT: '0.00', PRODUCT_DISCOUNT: '0.07', PRODUCT_TYPE: 'airtime', MINAMOUNT: 100, MAXAMOUNT: 50000 },
  { PACKAGE_ID: '758', PACKAGE_NAME: 'Freedom Mobile Plan for 30days - 5,000 Naira', PACKAGE_AMOUNT: '5000.00', PRODUCT_DISCOUNT_AMOUNT: '1500', PRODUCT_DISCOUNT: '0.07', PRODUCT_TYPE: 'data' },
  { PACKAGE_ID: '843', PACKAGE_NAME: 'SmileMINI 1GB for 1days - 450 Naira', PACKAGE_AMOUNT: '450.00', PRODUCT_DISCOUNT: '0.07', PRODUCT_TYPE: 'data' },
  { PACKAGE_ID: '900', PACKAGE_NAME: 'SmileVoice ONLY 65 for 30days - 500 Naira', PACKAGE_AMOUNT: '500.00', PRODUCT_DISCOUNT: '0.07', PRODUCT_TYPE: 'voice' },
] }] } };
const net = body => ada('/purchase', { method: 'POST', body: { service: 'internet', provider: 'smile', account: '1402000123', plan: '843', pin: '2580', ...body } });

test('the Smile list is read into plans (cheapest first) and airtime limits; cost is the price minus 7%', () => {
  assert.deepEqual(parseSmileName('SmileMINI 1GB for 1days - 450 Naira'), { name: 'SmileMINI 1GB', validity: '1 day' });
  const c = parseSmileList(SMILE);
  assert.deepEqual(c.plans.map(p => p.code), ['843', '900', '758']);
  assert.deepEqual(c.plans[0], { code: '843', name: 'SmileMINI 1GB', type: 'data', validity: '1 day', price: 450, cost: 418.5 });
  assert.equal(c.plans[1].type, 'voice');
  assert.deepEqual(c.airtime, { min: 100, max: 50000, rate: 0.07 });
});

test('until the plans are loaded, internet is hidden and can’t be bought', async () => {
  assert.equal((await ada('/catalog')).data.internet, null);
  assert.equal((await ada('/bootstrap')).data.config.internetReady, false);
  assert.equal((await net({})).data.code, 'SERVICE_OFF');
});

test('with plans loaded: account checked first, plan sold at face value, cost recorded, account saved', async () => {
  run(`INSERT INTO settings (key, value, updated_at) VALUES ('internet', ?, '2026-01-01')`, JSON.stringify({ smile: parseSmileList(SMILE) }));
  reloadSettings();
  const cat = (await ada('/catalog')).data.internet;
  assert.equal(cat.providers[0].plans.length, 3);
  assert.ok(!('cost' in cat.providers[0].plans[0]), 'costs stay private');
  assert.equal((await ada('/bootstrap')).data.config.internetReady, true);
  assert.equal((await ada('/verify/smile', { method: 'POST', body: { account: '0001234567' } })).status, 404);
  assert.equal((await ada('/verify/smile', { method: 'POST', body: { account: 'abc' } })).data.field, 'account');
  const w = (await me(ada)).wallet;
  assert.equal((await net({ account: '0001234567' })).status, 404);
  assert.equal((await me(ada)).wallet, w, 'nothing charged for an unknown account');
  const r = await net({ saveBeneficiary: true });
  assert.equal(r.status, 200);
  assert.equal(r.data.transaction.total, 450);
  assert.ok(r.data.transaction.fields.some(([k, v]) => k === 'Plan' && v === 'SmileMINI 1GB · 1 day'));
  assert.equal((await me(ada)).wallet, w - 450);
  assert.ok((await me(ada)).beneficiaries.some(b => b.kind === 'internet' && b.number === '1402000123'));
  assert.equal((await net({ plan: 'nope' })).data.field, 'plan');
});

test('Smile airtime: limits checked; a failed order is refunded', async () => {
  assert.equal((await net({ plan: 'airtime', amount: '50' })).data.field, 'amount');
  assert.equal((await net({ plan: 'airtime', amount: '1000' })).data.transaction.total, 1000);
  const w = (await me(ada)).wallet;
  config.mockFailureRate = 1;
  const r = await net({});
  config.mockFailureRate = 0;
  assert.equal(r.status, 502);
  assert.equal((await me(ada)).wallet, w);
});

test('JAMB e-PIN types follow what ClubKonnect sells, and prices stay above cost', async () => {
  const exams = applyJambList({ EXAM_TYPE: [{ PRODUCT_CODE: 'utme-mock', PRODUCT_AMOUNT: '8700.00' }, { PRODUCT_CODE: 'utme-no-mock', PRODUCT_AMOUNT: '7200.00' }] }, 'test');
  assert.ok(exams.includes('jamb') && exams.includes('jambmock'));
  reloadSettings();
  assert.ok(config.examCosts.jambmock === 8700);
  const after2 = applyJambList({ EXAM_TYPE: [{ PRODUCT_CODE: 'utme-no-mock', PRODUCT_AMOUNT: '7200.00' }] }, 'test');
  assert.ok(after2.includes('jamb') && !after2.includes('jambmock'), 'dropped when ClubKonnect stops selling it');
});

test('admins can switch internet off', async () => {
  const s = await owner('/admin-auth/start', { method: 'POST', body: { password: 'Secret123!' } });
  await owner('/admin-auth/confirm', { method: 'POST', body: { code: s.data.devCode } });
  await owner('/admin/settings', { method: 'PATCH', body: { services: { internet: false } } });
  assert.equal((await net({})).data.code, 'SERVICE_OFF');
  assert.equal((await ada('/catalog')).data.internet, null);
});
