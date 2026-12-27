// Deals and promo codes on every service, and price protection for every supplier (not only ClubKonnect).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-allsvc-'));
Object.assign(process.env, {
  VTU_PROVIDER: 'mock', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '', PAYSTACK_SECRET_KEY: '', // tests never use the real VTU provider
  DB_FILE: path.join(tmp, 'd.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'owner@as.test', BACKUP_KEEP: '0',
  REQUIRE_EMAIL_VERIFICATION: 'false', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '', TELEGRAM_BOT_TOKEN: '', VAPID_PUBLIC_KEY: '', VAPID_PRIVATE_KEY: '',
  WELCOME_BONUS: '0', REFERRAL_BONUS: '0', GEMINI_API_KEY: '', GROQ_API_KEY: '', ANTHROPIC_API_KEY: '', AIRTIME_DISCOUNT: '0', PRICE_GUARD: 'raise', PRICE_MIN_PROFIT: '10',
});
const realLog = console.log, realErr = console.error;
console.log = (...a) => { if (!String(a[0]).includes('[mail]')) realLog(...a); };
console.error = (...a) => { if (!/^\[purchase\]/.test(String(a[0]))) realErr(...a); };
const { app } = await import('../server.js');
const { run, get } = await import('../src/db.js');
const config = (await import('../src/config.js')).default;
const provider = (await import('../src/providers/index.js')).default;
provider.airtimeCashback = { MTN: 0.03, Glo: 0.08, Airtel: 0.03, '9mobile': 0.07 }; // the real ClubKonnect margins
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
const owner = client(), ada = client();
const inHours = h => new Date(Date.now() + h * 3600_000).toISOString();
let plan;
before(async () => {
  await new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api`; r(); }); });
  for (const [c, name, email, phone] of [[owner, 'Shop Owner', 'owner@as.test', '08011111111'], [ada, 'Ada Okafor', 'ada@as.test', '08031234567']]) {
    await c('/auth/signup', { method: 'POST', body: { name, email, phone, password: 'Secret123!', agree: true } });
    await c('/me/pin', { method: 'POST', body: { pin: '2580' } });
    await c('/wallet/fund', { method: 'POST', body: { amount: '20000' } });
  }
  plan = (await ada('/catalog')).data.plans.find(p => p.network === 'MTN' && p.size === '1GB' && p.type === 'SME');
  const s = await owner('/admin-auth/start', { method: 'POST', body: { password: 'Secret123!' } });
  await owner('/admin-auth/confirm', { method: 'POST', body: { code: s.data.devCode } });
});

test('deals can be set on every service; services without a list take an "all orders" deal', async () => {
  for (const service of ['betting', 'recharge', 'internet', 'sms', 'boost', 'otp', 'accounts']) {
    const r = await owner('/admin/deals', { method: 'POST', body: { title: `${service} deal`, service, kind: 'fixed', value: 1, endsAt: inHours(2) } });
    assert.ok(r.data.id, `${service}: ${JSON.stringify(r.data).slice(0, 200)}`);
    await owner(`/admin/deals/${r.data.id}/active`, { method: 'POST', body: { active: false } });
  }
  assert.equal((await owner('/admin/deals', { method: 'POST', body: { title: 'x', service: 'recharge', target: 'Nokia', kind: 'fixed', value: 1, endsAt: inHours(2) } })).data.field, 'target');
  const ok = await owner('/admin/deals', { method: 'POST', body: { title: 'MTN recharge', service: 'recharge', target: 'MTN', kind: 'fixed', value: 1, endsAt: inHours(2) } });
  assert.ok(ok.data.id, 'a network target for recharge cards');
  await owner(`/admin/deals/${ok.data.id}/active`, { method: 'POST', body: { active: false } });
});

test('a Bulk SMS deal is previewed and applied at checkout, never below cost', async () => {
  const d = await owner('/admin/deals', { method: 'POST', body: { title: 'SMS ₦5 off', service: 'sms', kind: 'fixed', value: 5, endsAt: inHours(2) } });
  const order = { service: 'sms', sender: 'MasterVTU', numbers: '08031234567, 08051234567, 08061234567, 08071234567', message: 'Church meeting holds on Sunday by 4pm. God bless.' };
  const chk = await ada('/deal/check', { method: 'POST', body: order });
  assert.ok(chk.data.deal, JSON.stringify(chk.data));
  // 4 numbers × ₦7.50 = ₦30 at a cost of 4 × ₦6.98 = ₦27.92: the deal is cut to keep ₦1 profit
  assert.equal(chk.data.deal.discount, 1.08);
  const buy = await ada('/purchase', { method: 'POST', body: { ...order, pin: '2580' } });
  assert.equal(buy.status, 200, JSON.stringify(buy.data));
  assert.equal(buy.data.transaction.total, 28.92, 'charged what the preview showed');
  await owner(`/admin/deals/${d.data.id}/active`, { method: 'POST', body: { active: false } });
});

test('price protection, alert mode: prices under any supplier’s cost are reported, not changed', async () => {
  const { guardAllPrices } = await import('../src/priceGuard.js');
  run('UPDATE plans SET cost_kobo = ?, pg_cost_kobo = ? WHERE id = ?', 59000, 59000, plan.id); // Pairgate now charges ₦590 for a ₦560 plan
  const r = guardAllPrices({ mode: 'alert', email: false });
  assert.ok(r.losing.some(x => x.name === 'MTN 1GB SME' && x.price === 56000 && x.cost === 59000), JSON.stringify(r.losing));
  assert.equal(r.raised.length, 0);
  assert.equal(get('SELECT price_kobo FROM plans WHERE id = ?', plan.id).price_kobo, 56000, 'unchanged');
});

test('price protection, raise mode: data plans, exams, cable and Bulk SMS are raised above cost', async () => {
  const { guardAllPrices } = await import('../src/priceGuard.js');
  run(`INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('examCosts', ?, datetime('now'))`, JSON.stringify({ waec: 3950 }));
  run(`INSERT OR REPLACE INTO cable_packages (provider, name, code, cost_kobo, price_kobo, sort) VALUES ('DStv', 'Test Pack', 'test-pack', 500000, 490000, 0)`);
  run(`INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('fees', ?, datetime('now'))`, JSON.stringify({ smsPrice: 6.5, smsCost: 6.98 }));
  const { reloadSettings } = await import('../src/settings.js');
  reloadSettings();
  const r = guardAllPrices({ mode: 'raise', email: false });
  const names = r.raised.map(x => x.name);
  for (const n of ['MTN 1GB SME', 'WAEC Result Checker', 'DStv Test Pack', 'Bulk SMS (per page)']) assert.ok(names.includes(n), `${n} raised: ${JSON.stringify(names)}`);
  assert.equal(get('SELECT price_kobo FROM plans WHERE id = ?', plan.id).price_kobo, 60000, '₦590 cost + ₦10, rounded up to ₦5 → ₦600');
  assert.equal(JSON.parse(get(`SELECT value FROM settings WHERE key = 'examPrices'`).value).waec, 3960);
  assert.equal(JSON.parse(get(`SELECT value FROM settings WHERE key = 'cablePrices'`).value).DStv['Test Pack'], 5010);
  assert.equal(config.fees.smsPrice, 7.48, 'SMS price live at once');
  assert.equal(config.fees.smsCost, 6.98);
  const cat = (await ada('/catalog')).data;
  assert.equal(cat.plans.find(p => p.id === plan.id).price, 600, 'customers see the new price');
  assert.equal(guardAllPrices({ mode: 'raise', email: false }).raised.length, 0, 'nothing left to fix');
  run(`DELETE FROM cable_packages WHERE code = 'test-pack'`);
});

test('checkout: a plan whose cost just went above its price is re-priced and the customer is told first', async () => {
  run('UPDATE plans SET cost_kobo = ?, price_kobo = ? WHERE id = ?', 61000, 60000, plan.id); // cost changed after the daily check
  const before = (await ada('/wallet')).data.balance;
  const r = await ada('/purchase', { method: 'POST', body: { service: 'data', planId: plan.id, phone: '08031234567', pin: '2580' } });
  assert.equal(r.status, 409, JSON.stringify(r.data));
  assert.equal(r.data.code, 'PRICE_CHANGED');
  assert.match(r.data.error, /₦620/);
  assert.equal((await ada('/wallet')).data.balance, before, 'nothing charged');
  const again = await ada('/purchase', { method: 'POST', body: { service: 'data', planId: plan.id, phone: '08031234567', pin: '2580' } });
  assert.equal(again.status, 200, JSON.stringify(again.data));
  assert.equal(again.data.transaction.total, 620);
});

test('checkout: never charges more than the price the app showed', async () => {
  run('UPDATE plans SET cost_kobo = ?, price_kobo = ? WHERE id = ?', 50000, 65000, plan.id); // the price went up after the page loaded
  const before = (await ada('/wallet')).data.balance;
  const r = await ada('/purchase', { method: 'POST', body: { service: 'data', planId: plan.id, phone: '08031234567', price: 620, pin: '2580' } });
  assert.equal(r.status, 409, JSON.stringify(r.data));
  assert.equal(r.data.code, 'PRICE_CHANGED');
  assert.match(r.data.error, /₦650/);
  assert.equal((await ada('/wallet')).data.balance, before, 'nothing charged');
  const ok = await ada('/purchase', { method: 'POST', body: { service: 'data', planId: plan.id, phone: '08031234567', price: 650, pin: '2580' } });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal(ok.data.transaction.total, 650);
  run('UPDATE plans SET price_kobo = ? WHERE id = ?', 60000, plan.id);
  const cheaper = await ada('/purchase', { method: 'POST', body: { service: 'data', planId: plan.id, phone: '08031234567', price: 650, pin: '2580' } });
  assert.equal(cheaper.data.transaction.total, 600, 'a lower price is simply charged');
});
