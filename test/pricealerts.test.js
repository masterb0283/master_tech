// Price alerts: a customer asks to be told when a data plan reaches their price; one notification when it does.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-palert-'));
Object.assign(process.env, {
  VTU_PROVIDER: 'mock', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '', PAYSTACK_SECRET_KEY: '',
  DB_FILE: path.join(tmp, 'p.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'owner@pa.test', BACKUP_KEEP: '0',
  REQUIRE_EMAIL_VERIFICATION: 'true', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '',
  WELCOME_BONUS: '0', REFERRAL_BONUS: '0', GEMINI_API_KEY: '', GROQ_API_KEY: '', ANTHROPIC_API_KEY: '',
});
const realLog = console.log;
console.log = (...a) => { if (!String(a[0]).includes('[mail]')) realLog(...a); };
const { app } = await import('../server.js');
const { get, run, all } = await import('../src/db.js');
const { checkPriceAlerts } = await import('../src/priceAlerts.js');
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
const ada = client(), bola = client();
let plan;
before(async () => {
  await new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api`; r(); }); });
  for (const [c, name, email, phone] of [[ada, 'Ada Okafor', 'ada@pa.test', '08031234567'], [bola, 'Bola Ade', 'bola@pa.test', '08031234568']]) {
    const s = await c('/auth/signup', { method: 'POST', body: { name, email, phone, password: 'Secret123!', agree: true } });
    await c('/auth/verify', { method: 'POST', body: { code: s.data.verification.devCode } });
  }
  plan = get(`SELECT * FROM plans WHERE active = 1 AND price_kobo >= 50000 ORDER BY price_kobo LIMIT 1`);
});

test('an alert needs a real plan and a price below today’s', async () => {
  assert.equal((await ada('/price-alerts', { method: 'POST', body: { planId: 'nope', target: 100 } })).data.field, 'planId');
  assert.equal((await ada('/price-alerts', { method: 'POST', body: { planId: plan.id, target: 'abc' } })).data.field, 'target');
  const r = await ada('/price-alerts', { method: 'POST', body: { planId: plan.id, target: plan.price_kobo / 100 } });
  assert.equal(r.data.code, 'ALREADY_CHEAPER');
  assert.equal((await ada('/price-alerts', { method: 'GET' })).data.alerts.length, 0);
});

test('one notification when the price reaches the target, then the alert ends', async () => {
  const target = Math.floor(plan.price_kobo / 100) - 50;
  const r = await ada('/price-alerts', { method: 'POST', body: { planId: plan.id, target } });
  assert.equal(r.status, 200);
  assert.equal(r.data.alerts[0].target, target);
  assert.equal(r.data.alerts[0].now, plan.price_kobo / 100);
  assert.equal(checkPriceAlerts(), 0, 'not cheaper yet');
  run('UPDATE plans SET price_kobo = ? WHERE id = ?', target * 100 - 100, plan.id);
  assert.equal(checkPriceAlerts(), 1);
  assert.equal(checkPriceAlerts(), 0, 'only once');
  const n = all(`SELECT * FROM notifications WHERE user_id = (SELECT id FROM users WHERE email = 'ada@pa.test') AND title LIKE '%is now%'`);
  assert.equal(n.length, 1);
  const a = (await ada('/price-alerts')).data.alerts[0];
  assert.ok(a.done && a.donePrice === target - 1);
  run('UPDATE plans SET price_kobo = ? WHERE id = ?', plan.price_kobo, plan.id);
});

test('customers only see and delete their own alerts; at most 10 open', async () => {
  const mine = (await ada('/price-alerts')).data.alerts[0];
  assert.equal((await bola('/price-alerts')).data.alerts.length, 0);
  await bola(`/price-alerts/${mine.id}`, { method: 'DELETE' });
  assert.equal((await ada('/price-alerts')).data.alerts.length, 1, 'someone else can’t delete it');
  const plans = all(`SELECT * FROM plans WHERE active = 1 AND price_kobo >= 20000 LIMIT 12`);
  let last;
  for (const p of plans) last = await bola('/price-alerts', { method: 'POST', body: { planId: p.id, target: 1 } });
  assert.equal(plans.length > 10 ? last.data.field : 'target', 'target');
  assert.ok((await bola('/price-alerts')).data.alerts.length <= 10);
  assert.equal((await ada(`/price-alerts/${mine.id}`, { method: 'DELETE' })).data.alerts.length, 0);
});
