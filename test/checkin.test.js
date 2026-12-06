// Daily check-in: who can collect, once a day, streak ladder, points at checkout (capped, never below cost),
// points back when an order fails or is refunded, admin settings, and the dashboard's spending summary.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-checkin-'));
Object.assign(process.env, {
  VTU_PROVIDER: 'mock', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '', PAYSTACK_SECRET_KEY: '', // tests never use the real VTU provider
  DB_FILE: path.join(tmp, 'c.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'owner@ck.test', BACKUP_KEEP: '0',
  REQUIRE_EMAIL_VERIFICATION: 'false', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '', TELEGRAM_BOT_TOKEN: '', VAPID_PUBLIC_KEY: '', VAPID_PRIVATE_KEY: '',
  WELCOME_BONUS: '0', REFERRAL_BONUS: '0', GEMINI_API_KEY: '', GROQ_API_KEY: '', ANTHROPIC_API_KEY: '', AIRTIME_DISCOUNT: '0.02',
});
const realLog = console.log, realErr = console.error;
console.log = (...a) => { if (!String(a[0]).includes('[mail]')) realLog(...a); };
console.error = (...a) => { if (!/^\[purchase\]/.test(String(a[0]))) realErr(...a); };
const { app } = await import('../server.js');
const { run, get } = await import('../src/db.js');
const config = (await import('../src/config.js')).default;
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
let plan, adaId;
const lagos = off => new Date(Date.now() + 3600_000 + off * 86_400_000).toISOString().slice(0, 10);
before(async () => {
  await new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api`; r(); }); });
  for (const [c, name, email, phone] of [[owner, 'Shop Owner', 'owner@ck.test', '08011111111'], [ada, 'Ada Okafor', 'ada@ck.test', '08031234567']]) {
    await c('/auth/signup', { method: 'POST', body: { name, email, phone, password: 'Secret123!', agree: true } });
    await c('/me/pin', { method: 'POST', body: { pin: '2580' } });
    await c('/wallet/fund', { method: 'POST', body: { amount: '20000' } });
  }
  adaId = (await ada('/me')).data.user.id;
  plan = (await ada('/catalog')).data.plans.find(p => p.network === 'MTN' && p.size === '1GB' && p.type === 'SME'); // ₦560
  const s = await owner('/admin-auth/start', { method: 'POST', body: { password: 'Secret123!' } });
  await owner('/admin-auth/confirm', { method: 'POST', body: { code: s.data.devCode } });
});

test('only customers who bought recently can check in; once a day', async () => {
  const st = (await ada('/checkin')).data;
  assert.deepEqual([st.enabled, st.eligible, st.points, st.streak, st.nextPoints], [true, false, 0, 0, 1]);
  assert.equal((await ada('/checkin', { method: 'POST' })).data.code, 'NEED_PURCHASE');
  await ada('/purchase', { method: 'POST', body: { service: 'data', planId: plan.id, phone: '08031234567', pin: '2580' } });
  const r = await ada('/checkin', { method: 'POST' });
  assert.equal(r.status, 200);
  assert.deepEqual([r.data.earned, r.data.points, r.data.streak, r.data.checkedToday, r.data.user.points], [1, 1, 1, true, 1]);
  assert.equal((await ada('/checkin', { method: 'POST' })).data.code, 'ALREADY');
});

test('streak ladder: day 3 gives 3, day 7 gives 10, a missed day starts again', async () => {
  // pretend Ada checked in yesterday on day 2 of her streak
  run('UPDATE users SET last_checkin = ?, streak = 2 WHERE id = ?', lagos(-1), adaId);
  run(`DELETE FROM points_ledger WHERE user_id = ? AND kind = 'checkin'`, adaId);
  assert.equal((await ada('/checkin')).data.nextPoints, 3);
  assert.equal((await ada('/checkin', { method: 'POST' })).data.earned, 3);
  run('UPDATE users SET last_checkin = ?, streak = 6 WHERE id = ?', lagos(-1), adaId);
  run(`DELETE FROM points_ledger WHERE user_id = ? AND kind = 'checkin'`, adaId);
  const d7 = (await ada('/checkin', { method: 'POST' })).data;
  assert.deepEqual([d7.earned, d7.streak, d7.dayInWeek], [10, 7, 7]);
  run('UPDATE users SET last_checkin = ?, streak = 7 WHERE id = ?', lagos(-1), adaId);
  run(`DELETE FROM points_ledger WHERE user_id = ? AND kind = 'checkin'`, adaId);
  assert.deepEqual([(await ada('/checkin', { method: 'POST' })).data.earned, (await ada('/checkin')).data.dayInWeek], [1, 1], 'day 8 starts a new week');
  run('UPDATE users SET last_checkin = ?, streak = 5 WHERE id = ?', lagos(-3), adaId);
  run(`DELETE FROM points_ledger WHERE user_id = ? AND kind = 'checkin'`, adaId);
  assert.equal((await ada('/checkin')).data.streak, 0, 'missed days break the streak');
  assert.deepEqual([(await ada('/checkin', { method: 'POST' })).data.streak], [1]);
});

test('points at checkout: preview, capped at ₦50 / 10%, spent once, back when the order fails', async () => {
  run('UPDATE users SET points = 80 WHERE id = ?', adaId);
  const chk = await ada('/points/check', { method: 'POST', body: { service: 'data', planId: plan.id } });
  assert.deepEqual(chk.data.points, { points: 50, discount: 50 }, '10% of ₦560 = ₦56, capped at ₦50');
  assert.equal((await ada('/points/check', { method: 'POST', body: { service: 'airtime', network: 'MTN', amount: 200 } })).data.points, null, 'no airtime margin with the test provider, so no points');

  config.mockFailureRate = 1;
  const fail = await ada('/purchase', { method: 'POST', body: { service: 'data', planId: plan.id, phone: '08031234567', pin: '2580', usePoints: true } });
  config.mockFailureRate = 0;
  assert.equal(fail.status, 502);
  assert.equal((await ada('/me')).data.user.points, 80, 'points came back with the refund');

  const w = (await ada('/me')).data.user.wallet;
  const r = await ada('/purchase', { method: 'POST', body: { service: 'data', planId: plan.id, phone: '08031234567', pin: '2580', usePoints: true } });
  assert.equal(r.data.transaction.total, 510);
  assert.ok(r.data.transaction.fields.some(([k, v]) => k === 'Points' && /50 points/.test(v)));
  assert.deepEqual([(await ada('/me')).data.user.points, (await ada('/me')).data.user.wallet], [30, w - 510]);
  // without usePoints nothing is taken
  assert.equal((await ada('/purchase', { method: 'POST', body: { service: 'data', planId: plan.id, phone: '08031234567', pin: '2580' } })).data.transaction.total, 560);

  // admin refund gives the points back too
  const t = get('SELECT id FROM transactions WHERE ref = ?', r.data.transaction.ref);
  await owner(`/admin/transactions/${t.id}/refund`, { method: 'POST' });
  assert.equal((await ada('/me')).data.user.points, 80);
  await owner(`/admin/transactions/${t.id}/refund`, { method: 'POST' });
  assert.equal((await ada('/me')).data.user.points, 80, 'only once');
});

test('never below cost: the cap shrinks to keep ₦1 profit', async () => {
  run('UPDATE plans SET cost_kobo = 55000 WHERE id = ?', plan.id); // costs ₦550
  assert.deepEqual((await ada('/points/check', { method: 'POST', body: { service: 'data', planId: plan.id } })).data.points, { points: 9, discount: 9 });
  run('UPDATE plans SET cost_kobo = NULL WHERE id = ?', plan.id);
});

test('admin settings and stats; switched off = no check-in and no points at checkout', async () => {
  assert.equal((await ada('/admin/checkin')).status, 403);
  const g = (await owner('/admin/checkin')).data;
  assert.deepEqual(g.settings.ladder, [1, 1, 3, 1, 1, 1, 10]);
  assert.ok(g.stats.heldPoints >= 80);
  assert.equal((await owner('/admin/checkin', { method: 'PUT', body: { ...g.settings, ladder: [1, 2, 3] } })).data.field, 'day1');
  assert.equal((await owner('/admin/checkin', { method: 'PUT', body: { ...g.settings, maxPct: 80 } })).data.field, 'maxPct');
  const s = await owner('/admin/checkin', { method: 'PUT', body: { ...g.settings, ladder: [2, 2, 5, 2, 2, 2, 20], pointValue: 0.5 } });
  assert.deepEqual([s.data.settings.ladder[6], s.data.settings.pointValue], [20, 0.5]);
  assert.deepEqual((await ada('/points/check', { method: 'POST', body: { service: 'data', planId: plan.id } })).data.points, { points: 80, discount: 40 }, '80 points × ₦0.50');
  await owner('/admin/checkin', { method: 'PUT', body: { ...s.data.settings, enabled: false } });
  assert.equal((await ada('/points/check', { method: 'POST', body: { service: 'data', planId: plan.id } })).data.points, null);
  run('UPDATE users SET last_checkin = NULL WHERE id = ?', adaId);
  assert.equal((await ada('/checkin', { method: 'POST' })).status, 400);
  await owner('/admin/checkin', { method: 'PUT', body: { ...s.data.settings, enabled: true, ladder: [1, 1, 3, 1, 1, 1, 10], pointValue: 1 } });
});

test('dashboard: spending by service and money saved this month', async () => {
  await ada('/purchase', { method: 'POST', body: { service: 'airtime', network: 'MTN', phone: '08031234567', amount: '1000', pin: '2580' } }); // 2% off = ₦20 saved
  const d = (await ada('/dashboard')).data;
  const data = d.monthByService.find(s => s.service === 'data'), air = d.monthByService.find(s => s.service === 'airtime');
  assert.equal(air.total, 980);
  assert.ok(data.orders >= 2, JSON.stringify(d.monthByService));
  assert.ok(d.monthSaved >= 20, `saved ${d.monthSaved}`);
  assert.ok(d.checkin && typeof d.checkin.points === 'number');
});
