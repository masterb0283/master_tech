// Auto top-ups: created from a purchase, run when due, skipped when the wallet is short, paused after 3 failures.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-sched-'));
Object.assign(process.env, {
  VTU_PROVIDER: 'mock', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '', PAYSTACK_SECRET_KEY: '', // tests never use the real VTU provider
  DB_FILE: path.join(tmp, 's.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'owner@sc.test', BACKUP_KEEP: '0',
  REQUIRE_EMAIL_VERIFICATION: 'false', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '', TELEGRAM_BOT_TOKEN: '', VAPID_PUBLIC_KEY: '', VAPID_PRIVATE_KEY: '',
  WELCOME_BONUS: '0', REFERRAL_BONUS: '0', GEMINI_API_KEY: '', GROQ_API_KEY: '', ANTHROPIC_API_KEY: '',
});
const realLog = console.log;
console.log = (...a) => { if (!String(a[0]).includes('[mail]')) realLog(...a); };
const { app } = await import('../server.js');
const { runDueSchedules, nextRun } = await import('../src/schedules.js');
const { performPurchase } = await import('../src/routes/services.js');
const { run } = await import('../src/db.js');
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
let plan;
const makeDue = () => run(`UPDATE schedules SET next_run_at = ?`, new Date(Date.now() - 1000).toISOString());
before(async () => {
  await new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api`; r(); }); });
  await ada('/auth/signup', { method: 'POST', body: { name: 'Ada Okafor', email: 'ada@sc.test', phone: '08031234567', password: 'Secret123!', agree: true } });
  await ada('/me/pin', { method: 'POST', body: { pin: '2580' } });
  await ada('/wallet/fund', { method: 'POST', body: { amount: '1200' } });
  plan = (await ada('/catalog')).data.plans.find(p => p.network === 'MTN' && p.size === '1GB' && p.type === 'SME'); // ₦560
});

test('next dates: weekly is +7 days; monthly keeps the day (or the month’s last day)', () => {
  assert.equal(nextRun('2026-01-01T09:00:00.000Z', 'weekly'), '2026-01-08T09:00:00.000Z');
  assert.equal(new Date(nextRun('2026-01-31T09:00:00.000Z', 'monthly')).getUTCDate(), 28, '31 Jan → 28 Feb');
});

test('a purchase with "repeat" creates an auto top-up; exam PINs can’t repeat', async () => {
  assert.equal((await ada('/purchase', { method: 'POST', body: { service: 'exam', exam: 'waec', quantity: 1, pin: '2580', repeat: 'monthly' } })).data.field, 'repeat');
  const r = await ada('/purchase', { method: 'POST', body: { service: 'data', planId: plan.id, phone: '08031234567', pin: '2580', repeat: 'monthly' } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.schedule, { every: 'monthly' });
  const s = (await ada('/schedules')).data.schedules;
  assert.equal(s.length, 1);
  assert.equal(s[0].status, 'active');
  assert.ok(Date.parse(s[0].nextRunAt) > Date.now() + 25 * 86_400_000, 'next month');
});

test('when due it buys again at the current price; when the wallet is short it skips; 3 failures pause it', async () => {
  const before = (await ada('/me')).data.user.wallet; // ₦640 left
  makeDue();
  assert.equal(await runDueSchedules(performPurchase), 1);
  assert.equal((await ada('/me')).data.user.wallet, before - 560, 'bought again');
  assert.equal((await ada('/schedules')).data.schedules[0].lastResult, 'Delivered');
  assert.equal(await runDueSchedules(performPurchase), 0, 'not due again yet');

  for (let i = 1; i <= 3; i++) { makeDue(); await runDueSchedules(performPurchase); } // only ₦80 left
  const s = (await ada('/schedules')).data.schedules[0];
  assert.equal(s.status, 'paused');
  assert.match(s.lastResult, /not enough money/);
  assert.ok((await ada('/notifications')).data.notifications.some(n => /Auto top-up paused/.test(n.title)));
});

test('customers pause, switch on and delete their auto top-ups', async () => {
  const id = (await ada('/schedules')).data.schedules[0].id;
  assert.equal((await ada(`/schedules/${id}`, { method: 'PATCH', body: { status: 'active' } })).data.schedules[0].status, 'active');
  assert.equal((await ada(`/schedules/${id}`, { method: 'PATCH', body: { status: 'paused' } })).data.schedules[0].status, 'paused');
  assert.equal((await ada(`/schedules/${id}`, { method: 'DELETE' })).data.schedules.length, 0);
});

test('after the server was offline for weeks, a weekly top-up buys once, not once per missed week', async () => {
  await ada('/wallet/fund', { method: 'POST', body: { amount: '5000' } });
  const r = await ada('/purchase', { method: 'POST', body: { service: 'airtime', network: 'MTN', phone: '08031234567', amount: '100', pin: '2580', repeat: 'weekly' } });
  assert.deepEqual(r.data.schedule, { every: 'weekly' }, JSON.stringify(r.data.scheduleError));
  const id = (await ada('/schedules')).data.schedules[0].id; // newest first
  run(`UPDATE schedules SET next_run_at = ? WHERE id = ?`, new Date(Date.now() - 22 * 86400_000).toISOString(), id); // 3 weeks missed
  const w = (await ada('/me')).data.user.wallet;
  await runDueSchedules(performPurchase);
  await runDueSchedules(performPurchase);
  assert.equal((await ada('/me')).data.user.wallet, w - 98, 'bought once');
  const s = (await ada('/schedules')).data.schedules.find(x => x.id === id);
  assert.ok(Date.parse(s.nextRunAt) > Date.now(), 'next date is in the future');
});
