// Recharge card printing: prices (cost + at least ₦3 profit), validation, no referral commission, admin controls.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-recharge-'));
Object.assign(process.env, {
  VTU_PROVIDER: 'mock', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '', PAYSTACK_SECRET_KEY: '', // tests never use the real VTU provider
  DB_FILE: path.join(tmp, 'rc.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'owner@rc.test', BACKUP_KEEP: '0',
  REQUIRE_EMAIL_VERIFICATION: 'true', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '',
  WELCOME_BONUS: '0', REFERRAL_BONUS: '0', RECHARGE_PROFIT: '',
  GEMINI_API_KEY: '', GROQ_API_KEY: '', ANTHROPIC_API_KEY: '',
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
const buy = (c, body) => c('/purchase', { method: 'POST', body: { service: 'recharge', pin: '2580', ...body } });

const owner = client(), ada = client(), bola = client();
before(async () => {
  await new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api`; r(); }); });
  await verifiedUser(owner, 'Shop Owner', 'owner@rc.test', '08011111111');
  const adaUser = await verifiedUser(ada, 'Ada Okafor', 'ada@rc.test', '08031234567', { fund: 20000 });
  await verifiedUser(bola, 'Bola Ade', 'bola@rc.test', '08051234567', { fund: 20000, ref: adaUser.referralCode });
  const s = await owner('/admin-auth/start', { method: 'POST', body: { password: 'Secret123!' } });
  await owner('/admin-auth/confirm', { method: 'POST', body: { code: s.data.devCode } });
});

test('every card costs the provider price plus at least ₦3, for everyone', async () => {
  const r = (await ada('/catalog')).data.recharge;
  assert.deepEqual(r.values, [100, 200, 500]);
  assert.deepEqual(r.prices.MTN, { 100: 102, 200: 201, 500: 498 }, 'MTN cost 99% + ₦3');
  assert.deepEqual(r.prices['9mobile'], { 100: 98, 200: 193, 500: 478 }, '9mobile cost 95% + ₦3');
  assert.equal(r.maxQuantity, 100);
  assert.ok((await fetch(base + '/catalog').then(x => x.json())).recharge, 'visitors see card prices too');
});

test('buying cards: charged per card, PINs ready to print, cost recorded for the money report', async () => {
  const w = (await me(bola)).wallet;
  const r = await buy(bola, { network: 'MTN', value: 100, quantity: 5 });
  assert.equal(r.status, 200);
  const t = r.data.transaction;
  assert.equal(t.total, 510);
  assert.equal((await me(bola)).wallet, w - 510);
  assert.equal(t.secret.cards.length, 5);
  assert.equal(t.secret.values.length, 5);
  assert.ok(t.secret.cards.every(c => c.network === 'MTN' && c.value === 100 && /^\d{16}$/.test(c.pin) && c.serial));
  const { get } = await import('../src/db.js');
  assert.equal(get('SELECT cost_kobo FROM transactions WHERE id = ?', t.id).cost_kobo, 49500, '5 × ₦99');
});

test('no referral commission or cashback on cards, so the ₦3 profit stays yours', async () => {
  const before = (await me(ada)).rewards;
  await buy(bola, { network: 'Glo', value: 500, quantity: 2 });
  assert.equal((await me(ada)).rewards, before, 'referrer earns nothing on cards');
  assert.equal((await me(bola)).rewards, 0, 'no cashback on cards');
});

test('bad orders are refused before any money moves', async () => {
  const w = (await me(ada)).wallet;
  assert.equal((await buy(ada, { network: 'MTN', value: 300, quantity: 1 })).data.field, 'value');
  assert.equal((await buy(ada, { network: 'MTN', value: 100, quantity: 101 })).data.field, 'quantity');
  assert.equal((await buy(ada, { network: 'MTN', value: 100, quantity: 0 })).data.field, 'quantity');
  assert.equal((await buy(ada, { network: 'MTN', value: 100, quantity: 2.5 })).data.field, 'quantity');
  assert.equal((await buy(ada, { network: 'Etisalat', value: 100, quantity: 1 })).data.field, 'network');
  assert.equal((await buy(ada, { network: 'MTN', value: 100, quantity: 1, pin: '0000' })).status, 401);
  assert.equal((await me(ada)).wallet, w);
});

test('a failed delivery refunds the wallet', async () => {
  const w = (await me(ada)).wallet;
  config.mockFailureRate = 1;
  const r = await buy(ada, { network: 'Airtel', value: 200, quantity: 3 });
  config.mockFailureRate = 0;
  assert.equal(r.status, 502);
  assert.equal((await me(ada)).wallet, w);
});

test('admin sets the profit per card (never below ₦3) and which networks are sold', async () => {
  assert.equal((await owner('/admin/settings', { method: 'PATCH', body: { recharge: { profit: 2 } } })).status, 400, 'below ₦3 refused');
  assert.equal((await owner('/admin/settings', { method: 'PATCH', body: { recharge: { profit: 5, networks: { '9mobile': false } } } })).status, 200);
  const r = (await ada('/catalog')).data.recharge;
  assert.equal(r.prices.MTN[100], 104, '₦99 + ₦5');
  assert.ok(!r.networks.includes('9mobile'));
  assert.equal((await buy(ada, { network: '9mobile', value: 100, quantity: 1 })).status, 503);
  assert.equal((await owner('/admin/settings')).data.settings.recharge.profit, 5);
  assert.equal((await owner('/admin/settings', { method: 'PATCH', body: { services: { recharge: false } } })).status, 200);
  assert.equal((await buy(ada, { network: 'MTN', value: 100, quantity: 1 })).data.code, 'SERVICE_OFF');
  await owner('/admin/settings', { method: 'PATCH', body: { services: { recharge: true }, recharge: { profit: 3, networks: { '9mobile': true } } } });
});
