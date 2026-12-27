// Loans (private rules, monthly consistency) and Save & Earn (locked savings with a fixed profit).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-extras-'));
Object.assign(process.env, {
  VTU_PROVIDER: 'mock', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '', PAYSTACK_SECRET_KEY: '', // tests never use the real VTU provider
  DB_FILE: path.join(tmp, 'x.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'owner@x.test', BACKUP_KEEP: '0',
  REQUIRE_EMAIL_VERIFICATION: 'true', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '', WELCOME_BONUS: '0',
  SAVINGS_ENABLED: 'true', SAVINGS_MIN: '1000', SAVINGS_MAX: '500000',
});
const realLog = console.log;
console.log = (...a) => { if (!String(a[0]).includes('[mail]')) realLog(...a); };

const { app } = await import('../server.js');
const { run, get } = await import('../src/db.js');
const { loanStatus, refundRetiredReserves } = await import('../src/extras.js');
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
async function verifiedUser(c, name, email, phone, fund) {
  const s = await c('/auth/signup', { method: 'POST', body: { name, email, phone, password: 'Secret123!', agree: true } });
  const verified = await c('/auth/verify', { method: 'POST', body: { code: s.data.verification.devCode } });
  await c('/me/pin', { method: 'POST', body: { pin: '2580' } });
  if (fund) await c('/wallet/fund', { method: 'POST', body: { amount: String(fund) } });
  return verified.data.user;
}
const wallet = async c => (await c('/me')).data.user.wallet;

const ada = client(), bola = client(), owner = client();
let adaUser;
before(async () => {
  await new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api`; r(); }); });
  await verifiedUser(owner, 'Shop Owner', 'owner@x.test', '08011111111');
  adaUser = await verifiedUser(ada, 'Ada Okafor', 'ada@x.test', '08031234567', 50000);
  await verifiedUser(bola, 'Bola Ade', 'bola@x.test', '08051234567', 5000);
  const s = await owner('/admin-auth/start', { method: 'POST', body: { password: 'Secret123!' } });
  await owner('/admin-auth/confirm', { method: 'POST', body: { code: s.data.devCode } });
});

/* ---------------- Loans ---------------- */
function pastPurchase(n, monthsAgo, naira) {
  const d = new Date(); d.setHours(12, 0, 0, 0); d.setDate(15); d.setMonth(d.getMonth() - monthsAgo);
  run(`INSERT INTO transactions (id, ref, user_id, service, title, amount_kobo, fee_kobo, total_kobo, direction, status, fields, balance_before_kobo, balance_after_kobo, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, 't_old' + n, 'MTOLD' + n, adaUser.id, 'data', 'old order', naira * 100, 0, naira * 100, 'debit', 'success', '[]', 0, 0, d.toISOString());
}

test('loan: customers only learn whether they qualify, never the rules or amounts', async () => {
  await ada('/purchase', { method: 'POST', body: { service: 'airtime', network: 'MTN', phone: '08031234567', amount: '1000', pin: '2580' } });
  assert.deepEqual((await ada('/loan')).data, { loan: { eligible: false } });
});

test('loan: eligibility needs a purchase in EACH of the last 3 calendar months; the limit is 10% of spend', async () => {
  pastPurchase(1, 1, 2000);
  pastPurchase(2, 3, 2000);
  let l = loanStatus(adaUser.id);
  assert.deepEqual(l.months.map(m => m.active), [true, false, true], 'oldest first');
  assert.equal(l.eligible, false, 'a gap month means not consistent');
  pastPurchase(3, 2, 1000);
  l = loanStatus(adaUser.id);
  assert.equal(l.eligible, true);
  assert.equal(l.totalSpent, 980 + 5000);
  assert.equal(l.loanLimit, 598);
  assert.deepEqual((await ada('/loan')).data, { loan: { eligible: true } });
  const admin = (await owner(`/admin/users/${adaUser.id}`)).data;
  assert.equal(admin.loan.loanLimit, 598, 'admins see the details');
});

/* ---------------- Save & Earn ---------------- */
const save = (c, body) => c('/savings', { method: 'POST', body: { amount: '10000', days: 90, pin: '2580', ...body } });

test('invest: the terms must be accepted before the first plan, and acceptance is remembered', async () => {
  assert.equal((await ada('/savings')).data.termsAccepted, false);
  const blocked = await save(ada, {});
  assert.equal(blocked.status, 409);
  assert.equal(blocked.data.code, 'TERMS_REQUIRED');
  assert.equal((await ada('/savings/terms', { method: 'POST', body: {} })).status, 400, 'must actually agree');
  assert.equal((await ada('/savings/terms', { method: 'POST', body: { agree: 'yes' } })).status, 400, 'agree must be true');
  const ok = await ada('/savings/terms', { method: 'POST', body: { agree: true } });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.termsAccepted, true);
  assert.equal((await ada('/savings')).data.termsAccepted, true, 'remembered');
  assert.equal((await bola('/savings')).data.termsAccepted, false, 'per customer');
  await bola('/savings/terms', { method: 'POST', body: { agree: true } });
});

test('savings: plans and rates are shown; bad input is refused before the PIN is checked', async () => {
  const d = (await ada('/savings')).data;
  assert.equal(d.settings.enabled, true);
  assert.deepEqual(d.settings.plans.map(p => [p.days, p.rate, p.label]), [[30, 0.005, '1 month'], [90, 0.02, '3 months'], [180, 0.05, '6 months'], [365, 0.12, '1 year']]);
  assert.equal((await save(ada, { amount: '500', pin: '0000' })).data.field, 'amount', 'below the minimum (no PIN attempt used)');
  assert.equal((await save(ada, { days: 45, pin: '0000' })).data.field, 'days', 'not an offered period');
  assert.equal((await save(ada, { pin: '1111' })).data.code, 'BAD_PIN');
  assert.equal((await save(bola, { amount: '9000' })).data.code, 'INSUFFICIENT');
});

test('savings: money leaves the wallet now and comes back with the profit when the period ends, exactly once', async () => {
  const w0 = await wallet(ada);
  const r = await save(ada, {});
  assert.equal(r.status, 201);
  assert.equal(r.data.saving.interest, 200, '2% of ₦10,000 for 3 months');
  assert.equal(r.data.saving.total, 10200);
  assert.equal(r.data.user.wallet, w0 - 10000);
  const { nextPayout, ...sum } = r.data.summary;
  assert.deepEqual(sum, { active: 1, saved: 10000, pendingProfit: 200, earned: 0, totalPlans: 1, investedEver: 10000, paidBack: 0 });
  assert.equal(nextPayout.amount, 10200, 'investment dashboard: next payout');

  run('UPDATE savings SET matures_at = ? WHERE id = ?', new Date(Date.now() - 1000).toISOString(), r.data.saving.id); // period over
  await Promise.all([ada('/savings'), ada('/savings'), ada('/savings')]);
  assert.equal(await wallet(ada), w0 + 200, 'paid back once, with profit');
  const s = (await ada('/savings')).data;
  assert.equal(s.savings[0].status, 'paid');
  assert.equal(s.summary.earned, 200);
  const credits = (await ada('/transactions?service=savings')).data.transactions.filter(t => t.direction === 'credit');
  assert.equal(credits.length, 1);
  assert.equal(credits[0].total, 10200);
});

test('savings: early withdrawal returns the amount without the profit; only the owner can withdraw, once', async () => {
  const w0 = await wallet(ada);
  const r = await save(ada, { amount: '5000', days: 365 });
  assert.equal(r.data.saving.interest, 600);
  const id = r.data.saving.id;
  assert.equal((await bola(`/savings/${id}/withdraw`, { method: 'POST', body: { pin: '2580' } })).status, 404, 'not someone else’s');
  assert.equal((await ada(`/savings/${id}/withdraw`, { method: 'POST', body: { pin: '1111' } })).data.code, 'BAD_PIN');
  const out = await ada(`/savings/${id}/withdraw`, { method: 'POST', body: { pin: '2580' } });
  assert.equal(out.data.saving.status, 'withdrawn');
  assert.equal(out.data.saving.payout, 5000);
  assert.equal(await wallet(ada), w0, 'principal back, no profit');
  assert.equal((await ada(`/savings/${id}/withdraw`, { method: 'POST', body: { pin: '2580' } })).data.code, 'CLOSED');
});

test('savings: admins set the periods and rates; running plans keep the rate they started with', async () => {
  const r = await save(ada, { amount: '2000', days: 30 });
  assert.equal((await owner('/admin/settings', { method: 'PATCH', body: { savings: { plans: [{ days: 30, rate: 0.01 }, { days: 30, rate: 0.02 }] } } })).status, 400, 'duplicate periods');
  assert.equal((await owner('/admin/settings', { method: 'PATCH', body: { savings: { plans: [{ days: 60, rate: 0.9 }] } } })).status, 400, 'rate too high');
  const ok = await owner('/admin/settings', { method: 'PATCH', body: { savings: { plans: [{ days: 60, rate: 0.03 }, { days: 30, rate: 0.01 }] } } });
  assert.equal(ok.status, 200);
  const d = (await ada('/savings')).data;
  assert.deepEqual(d.settings.plans.map(p => [p.days, p.rate]), [[30, 0.01], [60, 0.03]], 'sorted by length');
  assert.equal(d.savings.find(s => s.id === r.data.saving.id).interest, 10, 'the running plan keeps 0.5%');
  const ov = (await owner('/admin/overview')).data.savings;
  assert.equal(ov.held, 2000);
  assert.equal(ov.profitOwed, 10);
  await owner('/admin/settings', { method: 'PATCH', body: { savings: { enabled: false } } });
  assert.equal((await save(ada, { days: 30 })).data.code, 'SERVICE_OFF');
  // Paused: no new plans, but customers with a running plan keep the link to it and it still pays out.
  assert.match((await save(ada, { days: 30 })).data.error, /New Invest & Earn plans are paused/);
  assert.equal((await ada('/me')).data.user.investing, true, 'Invest & Earn stays in reach');
  assert.equal((await bola('/me')).data.user.investing, false);
  const paused = (await ada('/savings')).data;
  assert.equal(paused.settings.enabled, false);
  assert.ok(paused.savings.some(x => x.id === r.data.saving.id && x.status === 'active'), 'running plan still listed');
  await owner('/admin/settings', { method: 'PATCH', body: { savings: { enabled: true, allowEarlyWithdrawal: false } } });
  assert.equal((await ada(`/savings/${r.data.saving.id}/withdraw`, { method: 'POST', body: { pin: '2580' } })).data.code, 'LOCKED');
});

test('spending stats count real purchases only (not savings)', async () => {
  const d = (await ada('/dashboard')).data;
  assert.equal(d.monthSpent, 980, 'only the airtime purchase this month');
  assert.equal(d.monthOrders, 1);
});

test('money left in the retired emergency-data feature is refunded to the wallet once', async () => {
  const w0 = await wallet(bola);
  const bolaId = get('SELECT id FROM users WHERE email = ?', 'bola@x.test').id;
  run('UPDATE users SET reserve_kobo = 56000 WHERE id = ?', bolaId);
  run(`INSERT INTO data_reserves (user_id, plan_id, network, phone, label, amount_kobo, created_at) VALUES (?,?,?,?,?,?,?)`, bolaId, 'p_x', 'Glo', '08051234567', 'Glo 1GB', 56000, new Date().toISOString());
  refundRetiredReserves(); refundRetiredReserves();
  assert.equal(await wallet(bola), w0 + 560);
  assert.equal(get('SELECT reserve_kobo FROM users WHERE id = ?', bolaId).reserve_kobo, 0);
});
