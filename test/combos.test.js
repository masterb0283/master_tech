// Cheaper ways to the same data: "10GB (5GB × 2)" combos (two normal orders, one PIN), plans with a cheaper twin
// offered before payment, and plans at least 25% dearer than the same data elsewhere hidden from the lists.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-combo-'));
Object.assign(process.env, {
  VTU_PROVIDER: 'mock', MOCK_FAILURE_RATE: '0', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '', PAYSTACK_SECRET_KEY: '',
  DB_FILE: path.join(tmp, 'c.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'owner@combo.test', BACKUP_KEEP: '0',
  REQUIRE_EMAIL_VERIFICATION: 'false', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '', TELEGRAM_BOT_TOKEN: '', VAPID_PUBLIC_KEY: '', VAPID_PRIVATE_KEY: '',
  WELCOME_BONUS: '0', REFERRAL_BONUS: '0', GEMINI_API_KEY: '', GROQ_API_KEY: '', ANTHROPIC_API_KEY: '', PRICE_GUARD: 'off',
});
const realLog = console.log, realErr = console.error;
console.log = (...a) => { if (!String(a[0]).includes('[mail]')) realLog(...a); };
console.error = (...a) => { if (!/^\[purchase\]/.test(String(a[0]))) realErr(...a); };
const { app } = await import('../server.js');
const { run, all, get } = await import('../src/db.js');
const { planExtras } = await import('../src/planCombos.js');
let server, base;
after(() => { server.close(); console.log = realLog; console.error = realErr; try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows */ } });

function client() {
  const jar = {};
  return async (p, { method = 'GET', body } = {}) => {
    const cookie = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
    const res = await fetch(base + p, { method, headers: { 'X-MT-Client': 'web', ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
    for (const c of res.headers.getSetCookie?.() || []) { const [kv] = c.split(';'); const [k, v] = kv.split('='); jar[k] = v; }
    let data = null; try { data = await res.json(); } catch { /* empty */ }
    return { status: res.status, data };
  };
}
const ada = client();
const wallet = () => get("SELECT wallet_kobo FROM users WHERE email = 'ada@combo.test'").wallet_kobo / 100;
const orders = () => all("SELECT t.* FROM transactions t JOIN users u ON u.id = t.user_id WHERE u.email = 'ada@combo.test' AND t.service = 'data' ORDER BY t.rowid");
const buy = body => ada('/purchase', { method: 'POST', body: { service: 'data', phone: '08031234567', pin: '2580', ...body } });

before(async () => {
  await new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api`; r(); }); });
  run("UPDATE plans SET active = 0 WHERE network = 'MTN'");
  const add = (id, type, size, naira, validity = '30 days') => run('INSERT INTO plans (id, network, type, size, price_kobo, validity, active, cost_kobo) VALUES (?,?,?,?,?,?,1,?)', id, 'MTN', type, size, naira * 100, validity, Math.round(naira * 90));
  add('t-sme5', 'SME', '5GB', 1960);
  add('t-sme10', 'SME', '10GB', 7420);
  add('t-gift10', 'Gifting', '10GB', 4500);
  add('t-gift20', 'Gifting', '20GB', 7480);
  add('t-night', 'SME', '5GB', 900, '30 days Night'); // not plain data: never combined or compared
  await ada('/auth/signup', { method: 'POST', body: { name: 'Ada Okafor', email: 'ada@combo.test', phone: '08031234567', password: 'Secret123!', agree: true } });
  await ada('/me/pin', { method: 'POST', body: { pin: '2580' } });
  await ada('/wallet/fund', { method: 'POST', body: { amount: '20000' } });
});

test('planExtras: combos only for sizes on sale and when ₦100+ cheaper; twins and hiding', () => {
  const plans = [
    { id: 'a', network: 'MTN', type: 'SME', size: '5GB', price: 1960, validity: '30 days' },
    { id: 'b', network: 'MTN', type: 'SME', size: '10GB', price: 7420, validity: '30 days' },
    { id: 'c', network: 'MTN', type: 'Gifting', size: '10GB', price: 4500, validity: '30 days' },
    { id: 'd', network: 'MTN', type: 'Gifting', size: '2GB', price: 1500, validity: '30 days' },
    { id: 'e', network: 'MTN', type: 'Gifting', size: '1GB', price: 515, validity: '1 day' },
    { id: 'f', network: 'MTN', type: 'Gifting', size: '2GB', price: 750, validity: '2 days' },
    { id: 'g', network: 'Glo', type: 'CG', size: '10GB', price: 3000, validity: '30 days' },
  ];
  const combos = planExtras(plans);
  assert.deepEqual(combos.map(c => [c.id, c.size, c.price]), [['combo:a', '10GB', 3920]], 'no 2GB from 2 × 1GB daily; no other network mixed in');
  const by = id => plans.find(p => p.id === id);
  assert.deepEqual(by('b').cheaper, { id: 'combo:a', price: 3920, type: 'SME', size: '10GB', combo: true, each: '5GB' });
  assert.equal(by('b').dear, true, 'Gifting 10GB is 39% cheaper: SME 10GB is hidden');
  assert.equal(by('c').cheaper.id, 'combo:a');
  assert.equal(by('c').dear, undefined, 'the cheapest single plan is never hidden');
  assert.equal(by('d').cheaper, undefined);
  assert.equal(by('g').cheaper, undefined);
});

test('planExtras: Gifting is never hidden, an Awoof promo never hides a plan and is never doubled', () => {
  const plans = [
    { id: 'gift1', network: 'MTN', type: 'Gifting', size: '1GB', price: 1030, validity: '30 days' },
    { id: 'cg1', network: 'MTN', type: 'CG', size: '1GB', price: 490, validity: '30 days' },
    { id: 'sme2', network: '9mobile', type: 'SME', size: '2GB', price: 620, validity: '30 days' },
    { id: 'aw2', network: '9mobile', type: 'Awoof', size: '2GB', price: 415, validity: '30 days' },
    { id: 'aw5', network: '9mobile', type: 'Awoof', size: '5GB', price: 1025, validity: '30 days' },
    { id: 'g10', network: '9mobile', type: 'Gifting', size: '10GB', price: 3000, validity: '30 days' },
  ];
  const combos = planExtras(plans);
  const by = id => plans.find(p => p.id === id);
  assert.equal(by('gift1').cheaper.id, 'cg1', 'the cheaper CG is still offered…');
  assert.equal(by('gift1').dear, undefined, '…but Gifting stays in the list');
  assert.equal(by('sme2').cheaper.id, 'aw2');
  assert.equal(by('sme2').dear, undefined, 'only an Awoof promo is cheaper: SME 2GB stays');
  assert.deepEqual(combos, [], 'no "10GB (5GB × 2)" from Awoof');
});

test('planExtras: free minutes on top still count as the same data; a YouTube bonus doesn’t', () => {
  const plans = [
    { id: 'sme10', network: 'MTN', type: 'SME', size: '10GB', price: 7420, validity: '30 days' },
    { id: 'g10', network: 'MTN', type: 'Gifting', size: '10GB', price: 4500, validity: '30 days', providerName: '10GB + 10mins' },
    { id: 'cg1', network: 'MTN', type: 'CG', size: '1GB', price: 900, validity: '30 days' },
    { id: 'yt1', network: 'MTN', type: 'Gifting', size: '1GB', price: 300, validity: '30 days', providerName: '1GB + 1GB YouTube' },
  ];
  planExtras(plans);
  const by = id => plans.find(p => p.id === id);
  assert.equal(by('sme10').cheaper.id, 'g10');
  assert.equal(by('sme10').dear, true);
  assert.equal(by('cg1').cheaper, undefined, 'a YouTube bundle is not the same as plain data');
});

test('the catalog lists the combo, marks the dearer plans, and the price pages leave hidden plans out', async () => {
  const cat = (await ada('/catalog')).data;
  const combo = cat.combos.find(c => c.network === 'MTN');
  assert.deepEqual([combo.id, combo.size, combo.price, combo.combo.times, combo.combo.each], ['combo:t-sme5', '10GB', 3920, 2, '5GB']);
  const p = id => cat.plans.find(x => x.id === id);
  assert.equal(p('t-sme10').dear, true);
  assert.equal(p('t-sme10').cheaper.price, 3920);
  assert.equal(p('t-gift20').cheaper, undefined, '4 × 5GB isn’t offered (only two bundles)');
  assert.equal(p('t-night').cheaper, undefined);
  const html = await (await fetch(base.replace('/api', '') + '/mtn-data-plans')).text();
  assert.ok(html.includes('4,500') && !html.includes('7,420'), 'price page: Gifting 10GB shown, the hidden SME 10GB not');
});

test('a combo is two normal 5GB orders with one PIN: two receipts, the total of both taken', async () => {
  const w0 = wallet(), n0 = orders().length;
  const r = await buy({ planId: 't-sme5', price: 1960, times: 2 });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.more.length, 1);
  assert.equal(r.data.moreError, undefined);
  const made = orders().slice(n0);
  assert.equal(made.length, 2);
  assert.ok(made.every(t => t.status === 'success' && t.total_kobo === 196000));
  assert.notEqual(made[0].ref, made[1].ref);
  assert.equal(wallet(), w0 - 3920);
  assert.equal(r.data.user.wallet, w0 - 3920, 'the balance returned is after both');
});

test('a wrong PIN buys nothing; repeat, promo, points and odd counts are refused or ignored', async () => {
  const n0 = orders().length, w0 = wallet();
  assert.equal((await buy({ planId: 't-sme5', price: 1960, times: 2, pin: '1111' })).status >= 400, true);
  assert.equal((await buy({ planId: 't-sme5', price: 1960, times: 2, repeat: 'monthly' })).data.field, 'repeat');
  assert.equal((await buy({ planId: 't-sme5', price: 1960, times: 3 })).data.field, 'times');
  assert.equal((await ada('/purchase', { method: 'POST', body: { service: 'airtime', network: 'MTN', phone: '08031234567', amount: 100, pin: '2580', times: 2 } })).data.field, 'times');
  assert.equal(orders().length, n0);
  assert.equal(wallet(), w0);
});

test('money for only one bundle: one is bought, the second isn’t and isn’t charged', async () => {
  run("UPDATE users SET wallet_kobo = 250000 WHERE email = 'ada@combo.test'"); // ₦2,500
  const n0 = orders().length;
  const r = await buy({ planId: 't-sme5', price: 1960, times: 2 });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(orders().length, n0 + 1);
  assert.match(r.data.moreError, /Only one bundle was bought.*weren’t charged/);
  assert.equal(wallet(), 540);
});
