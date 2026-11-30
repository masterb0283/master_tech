// Money summary: money in, sales vs cost, giveaways, profit, and what customers still hold.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-money-'));
Object.assign(process.env, {
  VTU_PROVIDER: 'mock', WELCOME_GIFT_REFERRALS: '0', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '',
  DB_FILE: path.join(tmp, 'm.db'), DEMO_MODE: 'false', ADMIN_EMAIL: 'owner@m.test', BACKUP_KEEP: '0',
  REQUIRE_EMAIL_VERIFICATION: 'false', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '',
  WELCOME_BONUS: '50', REFERRAL_BONUS: '0', AIRTIME_DISCOUNT: '0.02',
  PAYSTACK_SECRET_KEY: 'sk_test_money', PAYSTACK_PUBLIC_KEY: '', PAYSTACK_WEBHOOK_SECRET: '',
  FUNDING_FEE_PERCENT: '1.5', FUNDING_FEE_FLAT: '100', FUNDING_FEE_WAIVE_BELOW: '2500', FUNDING_FEE_CAP: '2000',
  GEMINI_API_KEY: '', GROQ_API_KEY: '', ANTHROPIC_API_KEY: '',
});
const realLog = console.log;
console.log = (...a) => { if (!String(a[0]).includes('[mail]')) realLog(...a); };

const realFetch = globalThis.fetch;
const results = new Map();
globalThis.fetch = async (url, opts = {}) => {
  const u = new URL(String(url));
  if (u.hostname !== 'api.paystack.co') return realFetch(url, opts);
  if (u.pathname === '/transaction/initialize') { const b = JSON.parse(opts.body); return new Response(JSON.stringify({ status: true, data: { authorization_url: 'https://x', access_code: 'a', reference: b.reference } })); }
  if (u.pathname === '/balance') return new Response(JSON.stringify({ status: true, data: [{ currency: 'NGN', balance: 123400 }] }));
  const m = /^\/transaction\/verify\/(.+)$/.exec(u.pathname);
  if (m) return new Response(JSON.stringify({ status: true, data: results.get(decodeURIComponent(m[1])) }));
  return new Response('{}', { status: 404 });
};

const { app } = await import('../server.js');
const { run, get } = await import('../src/db.js');
let server, base;
after(() => { server.close(); globalThis.fetch = realFetch; console.log = realLog; try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows */ } });

function client() {
  let cookie = '';
  return async (p, { method = 'GET', body } = {}) => {
    const res = await realFetch(base + p, { method, headers: { 'X-MT-Client': 'web', ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const set = res.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
    let data = null; try { data = await res.json(); } catch { /* empty */ }
    return { status: res.status, data };
  };
}
const owner = client(), ada = client();

before(async () => {
  await new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api`; r(); }); });
  for (const [c, name, email, phone] of [[owner, 'Shop Owner', 'owner@m.test', '08011111111'], [ada, 'Ada Okafor', 'ada@m.test', '08031234567']]) {
    await c('/auth/signup', { method: 'POST', body: { name, email, phone, password: 'Secret123!', agree: true } });
    await c('/me/pin', { method: 'POST', body: { pin: '2580' } });
  }
  // Admin unlock: with demo mode off the code is only emailed (console here), so read it from the database the test owns.
  const s = await owner('/admin-auth/start', { method: 'POST', body: { password: 'Secret123!' } });
  assert.equal(s.status, 200);
});

test('profit = sales − cost + (funding charges − Paystack fees) − cashback − bonuses; wallets are money owed', async () => {
  // Ada funds ₦5,000 through Paystack: pays ₦5,175, Paystack keeps ₦77.63.
  const i = await ada('/wallet/paystack/init', { method: 'POST', body: { amount: '5000' } });
  results.set(i.data.reference, { status: 'success', reference: i.data.reference, amount: 517500, currency: 'NGN', fees: 7763, channel: 'card' });
  assert.equal((await ada('/wallet/paystack/verify', { method: 'POST', body: { reference: i.data.reference } })).data.status, 'success');
  // A data plan that costs ₦500 and sells for ₦560; airtime ₦1,000 (customer pays ₦980; mock provider cost = ₦1,000).
  const plan = get(`SELECT * FROM plans WHERE network = 'MTN' AND size = '1GB' AND type = 'SME'`);
  run('UPDATE plans SET cost_kobo = 50000 WHERE id = ?', plan.id);
  assert.equal((await ada('/purchase', { method: 'POST', body: { service: 'data', planId: plan.id, phone: '08031234567', pin: '2580' } })).status, 200);
  assert.equal((await ada('/purchase', { method: 'POST', body: { service: 'airtime', network: 'MTN', phone: '08031234567', amount: '1000', pin: '2580' } })).status, 200);

  // Unlock the admin panel with the emailed code (the test can read the hashed code's plain value only via the console mail, so use the dev path).
  const code = get(`SELECT id FROM codes ORDER BY created_at DESC LIMIT 1`);
  assert.ok(code, 'an admin code was issued');
  run(`UPDATE sessions SET admin_until = ? WHERE user_id = (SELECT id FROM users WHERE email = 'owner@m.test')`, new Date(Date.now() + 15 * 60_000).toISOString());

  const r = await owner('/admin/money?period=today');
  assert.equal(r.status, 200);
  const { report, now } = r.data;
  assert.deepEqual(report.moneyIn, { payments: 1, customersPaid: 5175, paystackFees: 77.63, received: 5097.37, creditedToWallets: 5000, fundingCharges: 175 });
  assert.equal(report.sales.orders, 2);
  assert.equal(report.sales.revenue, 560 + 980);
  assert.equal(report.sales.cost, 500 + 1000);
  assert.equal(report.sales.bySvc.data.profit, 60);
  assert.equal(report.sales.bySvc.airtime.profit, -20, 'airtime discount larger than the (mock) margin shows as a loss');
  assert.equal(report.givenAway.bonuses, 100, 'two ₦50 welcome bonuses');
  assert.equal(report.givenAway.rewards, 5.6, '1% cashback on the ₦560 data');
  // 40 (sales) + 97.37 (175 − 77.63) − 5.6 (cashback) − 100 (bonuses) = 31.77
  assert.equal(report.profit, 31.77);
  assert.equal(report.days.length, 1);
  assert.equal(now.owed.wallets, 50 + 50 + 5000 - 560 - 980, 'what customers can still spend');
  assert.equal(now.paystackBalance, 1234);
  const csv = await realFetch(base + '/admin/money.csv?period=today', { headers: { 'X-MT-Client': 'web', Cookie: '' } });
  assert.equal(csv.status, 401, 'export needs an admin');
});
