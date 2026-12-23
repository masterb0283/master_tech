// Earn: cashback, referral commission, agent prices; paid once, taken back on refund, admin-controlled.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-rewards-'));
Object.assign(process.env, {
  VTU_PROVIDER: 'mock', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '', PAYSTACK_SECRET_KEY: '', // tests never use the real VTU provider
  DB_FILE: path.join(tmp, 'r.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'owner@r.test', BACKUP_KEEP: '0',
  REQUIRE_EMAIL_VERIFICATION: 'true', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '',
  WELCOME_BONUS: '0', REFERRAL_BONUS: '0', AIRTIME_DISCOUNT: '0.02', ELECTRICITY_FEE: '100',
});
const realLog = console.log;
console.log = (...a) => { if (!String(a[0]).includes('[mail]')) realLog(...a); };

const { app } = await import('../server.js');
const config = (await import('../src/config.js')).default;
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
async function verifiedUser(c, name, email, phone, { fund = 0, ref } = {}) {
  const s = await c('/auth/signup', { method: 'POST', body: { name, email, phone, password: 'Secret123!', agree: true, ...(ref ? { ref } : {}) } });
  const verified = await c('/auth/verify', { method: 'POST', body: { code: s.data.verification.devCode } });
  await c('/me/pin', { method: 'POST', body: { pin: '2580' } });
  if (fund) await c('/wallet/fund', { method: 'POST', body: { amount: String(fund) } });
  return verified.data.user;
}
const me = async c => (await c('/me')).data.user;

const owner = client(), ada = client(), bola = client(), agent = client();
let plan, adaUser, bolaUser, agentUser;
const buyData = c => c('/purchase', { method: 'POST', body: { service: 'data', planId: plan.id, phone: '08031234567', pin: '2580' } });

before(async () => {
  await new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api`; r(); }); });
  await verifiedUser(owner, 'Shop Owner', 'owner@r.test', '08011111111');
  adaUser = await verifiedUser(ada, 'Ada Okafor', 'ada@r.test', '08031234567', { fund: 20000 });
  bolaUser = await verifiedUser(bola, 'Bola Ade', 'bola@r.test', '08051234567', { fund: 20000, ref: adaUser.referralCode });
  agentUser = await verifiedUser(agent, 'Agent Musa', 'musa@r.test', '08061234567', { fund: 20000 });
  plan = (await ada('/catalog')).data.plans.find(p => p.network === 'MTN' && p.size === '10GB' && p.type === 'SME'); // ₦5,600
  const s = await owner('/admin-auth/start', { method: 'POST', body: { password: 'Secret123!' } });
  await owner('/admin-auth/confirm', { method: 'POST', body: { code: s.data.devCode } });
});

test('cashback: a successful purchase earns rewards; a failed one earns nothing', async () => {
  const r = await buyData(ada);
  assert.equal(r.status, 200);
  assert.equal((await me(ada)).rewards, 56, '1% of ₦5,600');
  config.mockFailureRate = 1;
  await buyData(ada);
  config.mockFailureRate = 0;
  assert.equal((await me(ada)).rewards, 56, 'failed order: no cashback');
  const h = (await ada('/rewards')).data.rewards.history;
  assert.equal(h.length, 1);
  assert.equal(h[0].kind, 'cashback');
});

test('referral commission: the referrer earns on every purchase their referral makes', async () => {
  await buyData(bola);
  await buyData(bola);
  assert.equal((await me(bola)).rewards, 112, 'Bola’s own cashback');
  assert.equal((await me(ada)).rewards, 56 + 28 + 28, 'Ada earns 0.5% of each of Bola’s purchases');
  const r = (await ada('/rewards')).data;
  assert.equal(r.rewards.commissionEarned, 56);
  assert.equal(r.referred, 1);
});

test('refunds take back the cashback and commission that order earned', async () => {
  const t = (await bola('/transactions?service=data')).data.transactions[0];
  const ref = await owner(`/admin/transactions/${t.id}/refund`, { method: 'POST', body: {} });
  assert.equal(ref.status, 200);
  assert.equal((await me(bola)).rewards, 56);
  assert.equal((await me(ada)).rewards, 56 + 28);
});

test('rewards move to the wallet once they reach the minimum', async () => {
  const before = await me(ada);
  config.rewards.minRedeem = 50;
  const r = await ada('/rewards/redeem', { method: 'POST', body: {} });
  assert.equal(r.data.amount, 84);
  assert.equal(r.data.user.wallet, before.wallet + 84);
  assert.equal(r.data.user.rewards, 0);
  assert.equal((await ada('/rewards/redeem', { method: 'POST', body: {} })).data.code, 'TOO_LITTLE');
  config.rewards.minRedeem = 1000;
  assert.equal((await bola('/rewards/redeem', { method: 'POST', body: {} })).data.code, 'TOO_LITTLE', '₦56 is below ₦1,000');
  config.rewards.minRedeem = 100;
});

test('agents pay a one-off fee, then buy cheaper and earn no cashback', async () => {
  assert.equal((await agent('/agent/upgrade', { method: 'POST', body: { pin: '1111' } })).data.code, 'BAD_PIN');
  const w0 = (await me(agent)).wallet;
  const up = await agent('/agent/upgrade', { method: 'POST', body: { pin: '2580' } });
  assert.equal(up.data.user.tier, 'agent');
  assert.equal(up.data.user.wallet, w0 - 1000);
  assert.equal((await agent('/agent/upgrade', { method: 'POST', body: { pin: '2580' } })).data.code, 'ALREADY_AGENT');

  const d = await buyData(agent);
  assert.equal(d.data.transaction.total, 5320, '5% off ₦5,600');
  const a = await agent('/purchase', { method: 'POST', body: { service: 'airtime', network: 'MTN', phone: '08061234567', amount: '1000', pin: '2580' } });
  assert.equal(a.data.transaction.total, 975, '2.5% off airtime for agents (customers get 2%)');
  const c = await agent('/purchase', { method: 'POST', body: { service: 'cable', provider: 'GOtv', package: 'Jinja', iuc: '1234567890', pin: '2580' } });
  assert.equal(c.data.transaction.amount, 3861, '1% off ₦3,900');
  assert.equal((await me(agent)).rewards, 0, 'agents get prices, not cashback');
  const custAirtime = await ada('/purchase', { method: 'POST', body: { service: 'airtime', network: 'MTN', phone: '08031234567', amount: '1000', pin: '2580' } });
  assert.equal(custAirtime.data.transaction.total, 980, 'customers keep the normal 2%');
});

test('admins control rates and agents; bad values are refused', async () => {
  assert.equal((await owner('/admin/settings', { method: 'PATCH', body: { rewards: { cashback: { data: 0.5 } } } })).status, 400, 'cashback too high');
  assert.equal((await owner('/admin/settings', { method: 'PATCH', body: { rewards: { agent: { discounts: { data: 0.9 } } } } })).status, 400);
  assert.equal((await owner('/admin/settings', { method: 'PATCH', body: { rewards: { cashback: { data: 0.02 }, referralCommission: 0 } } })).status, 200);
  const r0 = (await me(bola)).rewards;
  await buyData(bola);
  assert.equal((await me(bola)).rewards, r0 + 112, 'new 2% rate');
  assert.equal((await owner(`/admin/users/${bolaUser.id}`, { method: 'PATCH', body: { tier: 'agent' } })).data.user.tier, 'agent', 'admin can make an agent for free');
  assert.equal((await buyData(bola)).data.transaction.total, 5320);
  const ov = (await owner('/admin/overview')).data.rewards;
  assert.equal(ov.agents, 2);
  assert.ok(ov.outstanding > 0);
  await bola('/wallet/fund', { method: 'POST', body: { amount: '20000' } });
  await owner('/admin/settings', { method: 'PATCH', body: { rewards: { enabled: false } } });
  assert.equal((await buyData(bola)).data.transaction.total, 5600, 'rewards off: agents pay normal prices');
  assert.equal((await agent('/agent/upgrade', { method: 'POST', body: { pin: '2580' } })).data.code, 'SERVICE_OFF');
  void agentUser;
});

test('cashback and commission never take more than the order earned (deals, thin margins)', async () => {
  const { run, get } = await import('../src/db.js');
  // Earlier tests turn rewards off and make Bola an agent: start from the normal settings.
  Object.assign(config.rewards, { enabled: true, referralCommission: 0.005 }); config.rewards.cashback.data = 0.01;
  run("UPDATE users SET tier = 'customer' WHERE id = ?", bolaUser.id);
  await bola('/wallet/fund', { method: 'POST', body: { amount: '20000' } });
  const before = { ada: (await me(ada)).rewards, bola: (await me(bola)).rewards };
  const keep = get('SELECT cost_kobo FROM plans WHERE id = ?', plan.id).cost_kobo;
  run('UPDATE plans SET cost_kobo = ? WHERE id = ?', plan.price * 100 - 3000, plan.id); // only ₦30 profit on ₦5,600
  try {
    assert.equal((await buyData(bola)).status, 200);
    const gotB = (await me(bola)).rewards - before.bola, gotA = (await me(ada)).rewards - before.ada;
    assert.equal(gotB, 29, 'cashback cut from ₦56 to the ₦29 profit left after keeping ₦1');
    assert.equal(gotA, 0, 'nothing left for commission');
    run('UPDATE plans SET cost_kobo = ? WHERE id = ?', plan.price * 100 - 50, plan.id); // under ₦1 profit
    assert.equal((await buyData(bola)).status, 200);
    assert.equal((await me(bola)).rewards - before.bola, 29, 'no cashback at all');
  } finally { run('UPDATE plans SET cost_kobo = ? WHERE id = ?', keep, plan.id); }
});
