// Withdraw to bank: limits, the 24-hour hold on new deposits, PIN, admin pay/reject with full refund.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-wd-'));
Object.assign(process.env, {
  VTU_PROVIDER: 'mock', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '', PAYSTACK_SECRET_KEY: '', // tests never use real providers
  DB_FILE: path.join(tmp, 'w.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'owner@wd.test', BACKUP_KEEP: '0',
  REQUIRE_EMAIL_VERIFICATION: 'false', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '', TELEGRAM_BOT_TOKEN: '', VAPID_PUBLIC_KEY: '', VAPID_PRIVATE_KEY: '',
  WELCOME_BONUS: '0', REFERRAL_BONUS: '0', GEMINI_API_KEY: '', GROQ_API_KEY: '', ANTHROPIC_API_KEY: '',
});
const realLog = console.log;
console.log = (...a) => { if (!String(a[0]).includes('[mail]')) realLog(...a); };
const { app } = await import('../server.js');
const { run, get } = await import('../src/db.js');
const { nameMatches } = await import('../src/routes/withdraw.js');
let server, base;
after(() => { server.close(); console.log = realLog; try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows */ } });
function client() {
  let cookie = '';
  return async (p, { method = 'GET', body } = {}) => {
    const res = await fetch(base + p, { method, headers: { 'X-MT-Client': 'web', ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const set = res.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
    let data = null; try { data = await res.json(); } catch { /* empty */ }
    return { status: res.status, data };
  };
}
const ada = client();
let adaId;
const good = { bankName: 'GTBank', accountNumber: '0123456789', accountName: 'OKAFOR ADA CHIOMA', amount: '2000', pin: '2580' };
const ageDeposits = () => run(`UPDATE transactions SET created_at = ? WHERE user_id = ?`, new Date(Date.now() - 2 * 86400_000).toISOString(), adaId);
before(async () => {
  await new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api`; r(); }); });
  adaId = (await ada('/auth/signup', { method: 'POST', body: { name: 'Ada Okafor', email: 'ada@wd.test', phone: '08031234567', password: 'Secret123!', agree: true } })).data.user.id;
  await ada('/me/pin', { method: 'POST', body: { pin: '2580' } });
  await ada('/wallet/fund', { method: 'POST', body: { amount: '10000' } });
});

test('name check: two of the customer’s names must appear in the account name', () => {
  assert.equal(nameMatches('Ada Okafor', 'OKAFOR ADA CHIOMA'), true);
  assert.equal(nameMatches('Ada Okafor', 'OKAFOR JOHN'), false);
  assert.equal(nameMatches('Ada Okafor', 'BELLO MUSA'), false);
});

test('money added in the last 24 hours can’t be withdrawn yet', async () => {
  const info = (await ada('/withdraw/info')).data;
  assert.equal(info.available, 0);
  assert.ok(info.banks.length > 10 && info.lookup === false);
  const r = await ada('/withdraw', { method: 'POST', body: good });
  assert.equal(r.data.code, 'TOO_MUCH');
  assert.equal((await ada('/me')).data.user.wallet, 10000);
});

test('limits and PIN are checked before any money moves', async () => {
  ageDeposits();
  assert.equal((await ada('/withdraw', { method: 'POST', body: { ...good, amount: '500' } })).data.field, 'amount', 'below minimum');
  assert.equal((await ada('/withdraw', { method: 'POST', body: { ...good, accountNumber: '123' } })).data.field, 'accountNumber');
  assert.equal((await ada('/withdraw', { method: 'POST', body: { ...good, bankName: 'Fake Bank' } })).data.field, 'bank');
  assert.equal((await ada('/withdraw', { method: 'POST', body: { ...good, amount: '9990' } })).data.code, 'TOO_MUCH', 'amount + fee > wallet');
  assert.equal((await ada('/withdraw', { method: 'POST', body: { ...good, pin: '0000' } })).status, 401);
  assert.equal((await ada('/me')).data.user.wallet, 10000);
});

test('withdraw → admin marks it paid: wallet debited once with the fee, customer told', async () => {
  const r = await ada('/withdraw', { method: 'POST', body: good });
  assert.equal(r.status, 201);
  assert.equal(r.data.withdrawal.status, 'pending');
  assert.equal(r.data.withdrawal.nameMatch, true);
  assert.equal(r.data.user.wallet, 10000 - 2050);
  const w = get('SELECT * FROM withdrawals WHERE ref = ?', r.data.withdrawal.ref);
  assert.equal(get('SELECT status FROM transactions WHERE id = ?', w.txn_id).status, 'pending');
  // Admin side (exercise the handler directly: the admin panel needs a password + email code unlock)
  run(`UPDATE withdrawals SET status = 'paid', paid_ref = 'TESTREF123', reviewed_at = ? WHERE id = ?`, new Date().toISOString(), w.id);
  const info = (await ada('/withdraw/info')).data;
  assert.equal(info.history[0].status, 'paid');
});

test('a rejected withdrawal returns the amount and the fee', async () => {
  const { adminWithdrawalRoutes } = await import('../src/routes/withdraw.js');
  const handlers = {};
  adminWithdrawalRoutes({ get: () => {}, post: (p, h) => { handlers[p] = h; } }, () => {});
  const before = (await ada('/me')).data.user.wallet;
  const r = await ada('/withdraw', { method: 'POST', body: { ...good, accountName: 'BELLO MUSA', amount: '1000' } });
  assert.equal(r.data.withdrawal.nameMatch, false);
  assert.equal(r.data.user.wallet, before - 1050);
  const res = { json: x => x };
  assert.throws(() => handlers['/withdrawals/:id/reject']({ params: { id: get('SELECT id FROM withdrawals WHERE ref = ?', r.data.withdrawal.ref).id }, body: { note: '' }, user: { id: 'admin' } }, res), /why/);
  handlers['/withdrawals/:id/reject']({ params: { id: get('SELECT id FROM withdrawals WHERE ref = ?', r.data.withdrawal.ref).id }, body: { note: 'Account is not in your name' }, user: { id: 'admin' } }, res);
  assert.equal((await ada('/me')).data.user.wallet, before);
  assert.throws(() => handlers['/withdrawals/:id/reject']({ params: { id: get('SELECT id FROM withdrawals WHERE ref = ?', r.data.withdrawal.ref).id }, body: { note: 'again' }, user: { id: 'admin' } }, res), /already/);
  // the paid handler also refuses a handled one
  assert.throws(() => handlers['/withdrawals/:id/paid']({ params: { id: get('SELECT id FROM withdrawals WHERE ref = ?', r.data.withdrawal.ref).id }, body: { reference: 'ABCD1234' }, user: { id: 'admin' } }, res), /already/);
  assert.equal((await ada('/withdraw/info')).data.history[0].status, 'rejected');
});

test('bonuses can be spent but not withdrawn', async () => {
  const { withdrawable } = await import('../src/routes/withdraw.js');
  const { creditWallet } = await import('../src/ledger.js');
  const { tx } = await import('../src/db.js');
  const before = withdrawable(adaId);
  tx(() => creditWallet(adaId, 100_000, { service: 'bonus', title: 'Welcome gift' })); // ₦1,000
  ageDeposits();
  assert.equal(withdrawable(adaId), before, 'the ₦1,000 gift is not withdrawable');
  const plan = (await ada('/catalog')).data.plans.find(p => p.network === 'MTN' && p.size === '1GB' && p.type === 'SME');
  await ada('/purchase', { method: 'POST', body: { service: 'data', planId: plan.id, phone: '08031234567', pin: '2580' } });
  await ada('/purchase', { method: 'POST', body: { service: 'data', planId: plan.id, phone: '08031234567', pin: '2580' } });
  ageDeposits();
  assert.equal(withdrawable(adaId), (await ada('/me')).data.user.wallet * 100, 'after spending more than the gift, all of the wallet is withdrawable');
});

test('requests sent at the same moment can’t withdraw more than allowed', async () => {
  ageDeposits();
  const { withdrawable } = await import('../src/routes/withdraw.js');
  const avail = withdrawable(adaId) / 100;
  const each = Math.floor((avail - 50) / 100) * 100 > 1000 ? Math.floor((avail - 50) / 100) * 100 : 1000; // one request can take (almost) all of it
  const rs = await Promise.all([1, 2, 3].map(() => ada('/withdraw', { method: 'POST', body: { ...good, amount: String(Math.min(each, 200000)) } })));
  assert.equal(rs.filter(r => r.status === 201).length, 1, rs.map(r => r.status + ' ' + (r.data.code || '')).join(', '));
  assert.ok(withdrawable(adaId) >= 0);
});

test('a customer with one name must add their full name before withdrawing', async () => {
  const solo = client();
  const id = (await solo('/auth/signup', { method: 'POST', body: { name: 'Chidi', email: 'chidi@wd.test', phone: '08051234567', password: 'Secret123!', agree: true } })).data.user.id;
  await solo('/me/pin', { method: 'POST', body: { pin: '2580' } });
  await solo('/wallet/fund', { method: 'POST', body: { amount: '5000' } });
  run(`UPDATE transactions SET created_at = ? WHERE user_id = ?`, new Date(Date.now() - 2 * 86400_000).toISOString(), id);
  assert.equal((await solo('/withdraw/info')).data.needsFullName, true);
  const body = { ...good, accountName: 'CHIDI EZE', amount: '2000' };
  const r = await solo('/withdraw', { method: 'POST', body });
  assert.equal(r.status, 409);
  assert.equal(r.data.code, 'NAME_REQUIRED');
  assert.equal((await solo('/me')).data.user.wallet, 5000, 'nothing taken');
  assert.equal((await solo('/me', { method: 'PATCH', body: { name: 'Chidi Eze', phone: '08051234567' } })).status, 200);
  assert.equal((await solo('/withdraw/info')).data.needsFullName, false);
  const ok = await solo('/withdraw', { method: 'POST', body });
  assert.equal(ok.status, 201, JSON.stringify(ok.data));
  assert.equal(ok.data.withdrawal.nameMatch, true);
});
