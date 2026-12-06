// My Business (agents): access, selling prices, report figures, customers, follow-ups, CSV and price list.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-biz-'));
Object.assign(process.env, {
  VTU_PROVIDER: 'mock', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '', PAYSTACK_SECRET_KEY: '', // tests never use the real VTU provider
  DB_FILE: path.join(tmp, 'b.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'owner@bz.test', BACKUP_KEEP: '0',
  REQUIRE_EMAIL_VERIFICATION: 'false', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '', TELEGRAM_BOT_TOKEN: '', VAPID_PUBLIC_KEY: '', VAPID_PRIVATE_KEY: '',
  WELCOME_BONUS: '0', REFERRAL_BONUS: '0', GEMINI_API_KEY: '', GROQ_API_KEY: '', ANTHROPIC_API_KEY: '', AIRTIME_DISCOUNT: '0',
});
const realLog = console.log;
console.log = (...a) => { if (!String(a[0]).includes('[mail]')) realLog(...a); };
const { app } = await import('../server.js');
const { run, get } = await import('../src/db.js');
let server, base, root;
after(() => { server.close(); console.log = realLog; try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows */ } });

function client() {
  const jar = {};
  return async (p, { method = 'GET', body, raw } = {}) => {
    const cookie = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
    const res = await fetch(base + p, { method, headers: { 'X-MT-Client': 'web', ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
    for (const c of res.headers.getSetCookie?.() || []) { const [kv] = c.split(';'); const [k, v] = kv.split('='); jar[k] = v; }
    if (raw) return { status: res.status, type: res.headers.get('content-type'), text: await res.text() };
    let data = null; try { data = await res.json(); } catch { /* empty */ }
    return { status: res.status, data };
  };
}
const agent = client(), cust = client();
let plan, agentId;
const buy = (c, body) => c('/purchase', { method: 'POST', body: { pin: '2580', ...body } });
before(async () => {
  await new Promise(r => { server = app.listen(0, () => { root = `http://127.0.0.1:${server.address().port}`; base = root + '/api'; r(); }); });
  for (const [c, name, email, phone] of [[agent, 'Kemi Stores', 'kemi@bz.test', '08031112222'], [cust, 'Tunde Ade', 'tunde@bz.test', '08051112222']]) {
    await c('/auth/signup', { method: 'POST', body: { name, email, phone, password: 'Secret123!', agree: true } });
    await c('/me/pin', { method: 'POST', body: { pin: '2580' } });
    await c('/wallet/fund', { method: 'POST', body: { amount: '20000' } });
  }
  agentId = (await agent('/me')).data.user.id;
  plan = (await agent('/catalog')).data.plans.find(p => p.network === 'MTN' && p.size === '1GB' && p.type === 'SME'); // ₦560
});

test('only agents get My Business; customers are pointed to Earn', async () => {
  const r = await cust('/business/report');
  assert.deepEqual([r.status, r.data.code], [403, 'NOT_AGENT']);
  assert.equal((await client()('/business/report')).status, 401);
  run(`UPDATE users SET tier = 'agent' WHERE id = ?`, agentId);
  assert.equal((await agent('/business/report')).status, 200);
});

test('selling prices: defaults, validation, saved per agent', async () => {
  const p = (await agent('/business/prices')).data.prices;
  assert.deepEqual(p.data, { kind: 'fixed', value: 50 });
  assert.deepEqual(p.airtime, { kind: 'percent', value: 0 });
  assert.equal((await agent('/business/prices', { method: 'PUT', body: { data: { kind: 'percent', value: 150 } } })).data.field, 'data');
  const s = await agent('/business/prices', { method: 'PUT', body: { data: { kind: 'fixed', value: 100 }, electricity: { kind: 'fixed', value: 200 } } });
  assert.deepEqual([s.data.prices.data.value, s.data.prices.electricity.value, s.data.prices.cable.value], [100, 200, 100], 'others keep their defaults');
});

test('report: paid, sales, profit, customers by name, by service and by day', async () => {
  // agent price for data is 5% off: ₦560 → ₦532
  await agent('/beneficiaries', { method: 'POST', body: { kind: 'phone', number: '08099990001', network: 'MTN', label: 'Mama Ngozi' } }).catch(() => {});
  const a = await buy(agent, { service: 'data', planId: plan.id, phone: '08099990001', saveBeneficiary: true });
  assert.equal(a.data.transaction.total, 532);
  await buy(agent, { service: 'data', planId: plan.id, phone: '08099990001' });
  const air = await buy(agent, { service: 'airtime', network: 'MTN', phone: '08099990002', amount: '1000' });
  const airPaid = air.data.transaction.total; // ₦975 with the 2.5% agent airtime rate
  const r = (await agent('/business/report?days=7')).data;
  assert.equal(r.days, 7);
  assert.equal(r.totals.orders, 3);
  assert.equal(r.totals.paid, 532 * 2 + airPaid);
  assert.equal(r.totals.sales, 632 * 2 + 1000, 'data at paid + ₦100, airtime at face value');
  assert.equal(r.totals.profit, 100 * 2 + (1000 - airPaid));
  assert.equal(r.totals.customers, 2);
  const top = r.customers[0];
  assert.deepEqual([top.number, top.orders, top.label], ['08099990001', 2, null], 'the automatic label (0809•••0001) is not a name');
  assert.deepEqual(r.services.map(s => s.service).sort(), ['airtime', 'data']);
  assert.equal(r.daily.length, 7);
  assert.equal(r.daily.at(-1).orders, 3, 'today');
  assert.equal((await agent('/business/report?days=13')).data.days, 30, 'unknown periods fall back to 30 days');
});

test('naming customers: saved with the agent’s numbers, shown in the report, validated', async () => {
  const n = await agent('/business/customer-name', { method: 'PUT', body: { kind: 'phone', number: '08099990001', name: '  Mama   Ngozi ' } });
  assert.equal(n.data.name, 'Mama Ngozi');
  await agent('/business/customer-name', { method: 'PUT', body: { kind: 'phone', number: '08099990002', name: 'Uncle Sam' } }); // not saved before: added
  const r = (await agent('/business/report?days=7')).data;
  assert.equal(r.customers.find(c => c.number === '08099990001').label, 'Mama Ngozi');
  assert.equal(r.customers.find(c => c.number === '08099990002').label, 'Uncle Sam');
  assert.equal((await agent('/business/customer-name', { method: 'PUT', body: { kind: 'phone', number: '08099990001', name: '0803•••1234' } })).status, 400);
  assert.equal((await agent('/business/customer-name', { method: 'PUT', body: { kind: 'card', number: '1', name: 'X' } })).status, 400);
  await agent('/business/customer-name', { method: 'PUT', body: { kind: 'phone', number: '08099990002', name: '' } });
  assert.equal((await agent('/business/report?days=7')).data.customers.find(c => c.number === '08099990002').label, null, 'cleared');
  assert.equal((await cust('/business/customer-name', { method: 'PUT', body: { kind: 'phone', number: '08099990001', name: 'X' } })).status, 403);
});

test('follow-ups: regular numbers that went quiet 7–60 days ago', async () => {
  const old = new Date(Date.now() - 12 * 86_400_000).toISOString();
  await buy(agent, { service: 'data', planId: plan.id, phone: '08099990003' });
  await buy(agent, { service: 'data', planId: plan.id, phone: '08099990003' });
  run(`UPDATE transactions SET created_at = ? WHERE user_id = ? AND fields LIKE '%08099990003%'`, old, agentId);
  const f = (await agent('/business/report')).data.followUps;
  assert.equal(f.length, 1);
  assert.deepEqual([f[0].number, f[0].orders, f[0].daysAgo], ['08099990003', 2, 12]);
  assert.equal((await agent('/business/report?days=7')).data.totals.orders, 3, 'old orders are outside the 7-day report');
});

test('CSV report and price list', async () => {
  const csv = await agent('/business/report.csv?days=30', { raw: true });
  assert.match(csv.type, /text\/csv/);
  const lines = csv.text.trim().split(/\r?\n/);
  assert.match(lines[0], /You paid.*You charge.*Profit/);
  assert.equal(lines.length, 1 + 5);
  const pl = (await agent('/business/price-list')).data;
  const p = pl.plans.find(x => x.id === plan.id);
  assert.deepEqual([p.pay, p.sell], [532, 635], '₦532 + ₦100 rounded up to the nearest ₦5');
  assert.equal((await cust('/business/price-list')).status, 403);
});
