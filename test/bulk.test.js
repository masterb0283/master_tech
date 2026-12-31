// Bulk buying: numbers parsed and checked, each bought in the background, failures refunded, one summary at the end.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-bulk-'));
Object.assign(process.env, {
  VTU_PROVIDER: 'mock', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '', PAYSTACK_SECRET_KEY: '', // tests never use the real VTU provider
  DB_FILE: path.join(tmp, 'b.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'owner@bk.test', BACKUP_KEEP: '0',
  REQUIRE_EMAIL_VERIFICATION: 'false', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '', TELEGRAM_BOT_TOKEN: '', VAPID_PUBLIC_KEY: '', VAPID_PRIVATE_KEY: '',
  WELCOME_BONUS: '0', REFERRAL_BONUS: '0', AIRTIME_DISCOUNT: '0.02', GEMINI_API_KEY: '', GROQ_API_KEY: '', ANTHROPIC_API_KEY: '',
});
const mails = [];
const realLog = console.log, realErr = console.error;
console.log = (...a) => { const t = a.join(' '); if (t.includes('[mail]')) mails.push(t); else realLog(...a); };
console.error = (...a) => { if (!/^\[(purchase|bulk)\]/.test(String(a[0]))) realErr(...a); };
const { app } = await import('../server.js');
const config = (await import('../src/config.js')).default;
const { parseNumbers } = await import('../src/bulk.js');
let server, base;
after(() => { server.close(); console.log = realLog; console.error = realErr; try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows */ } });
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
const waitDone = async id => { for (let i = 0; i < 100; i++) { const j = (await ada(`/bulk/${id}`)).data.job; if (j.status === 'done') return j; await new Promise(r => setTimeout(r, 200)); } throw new Error('bulk job did not finish'); };
before(async () => {
  await new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api`; r(); }); });
  await ada('/auth/signup', { method: 'POST', body: { name: 'Ada Okafor', email: 'ada@bk.test', phone: '08031234567', password: 'Secret123!', agree: true } });
  await ada('/me/pin', { method: 'POST', body: { pin: '2580' } });
  await ada('/wallet/fund', { method: 'POST', body: { amount: '10000' } });
  plan = (await ada('/catalog')).data.plans.find(p => p.network === 'MTN' && p.size === '1GB' && p.type === 'SME'); // ₦560
});

test('numbers: any separators, duplicates removed, invalid ones listed, networks detected', () => {
  const r = parseNumbers('08031234567, 0805 123 4567\n+2348031234567; 07012345678 12345');
  assert.deepEqual(r.numbers.map(n => [n.phone, n.network]), [['08031234567', 'MTN'], ['08051234567', 'Glo'], ['07012345678', 'Airtel']]);
  assert.equal(r.duplicates, 1);
  assert.deepEqual(r.invalid, ['12345']);
});

test('checks happen before any money moves: invalid numbers, too few, wallet short, wrong PIN', async () => {
  assert.equal((await ada('/bulk', { method: 'POST', body: { service: 'data', planId: plan.id, numbers: '08031234567 123', pin: '2580' } })).data.field, 'numbers');
  assert.equal((await ada('/bulk', { method: 'POST', body: { service: 'data', planId: plan.id, numbers: '08031234567', pin: '2580' } })).data.field, 'numbers', 'at least 2');
  const many = Array.from({ length: 20 }, (_, i) => '0803' + String(1000000 + i)).join('\n');
  assert.equal((await ada('/bulk', { method: 'POST', body: { service: 'data', planId: plan.id, numbers: many, pin: '2580' } })).data.code, 'INSUFFICIENT', '20 × ₦560 > ₦10,000');
  assert.equal((await ada('/bulk', { method: 'POST', body: { service: 'data', planId: plan.id, numbers: '08031234567 08031234568', pin: '0000' } })).status, 401);
  assert.equal((await ada('/me')).data.user.wallet, 10000);
});

test('bulk data: every number bought in the background, one summary, no flood of receipts', async () => {
  mails.length = 0;
  const r = await ada('/bulk', { method: 'POST', body: { service: 'data', planId: plan.id, numbers: '08031234567\n08031234568\n08031234569', pin: '2580' } });
  assert.equal(r.status, 201);
  const j = await waitDone(r.data.job.id);
  assert.deepEqual([j.total, j.ok, j.failed], [3, 3, 0]);
  assert.ok(j.items.every(i => i.status === 'delivered' && i.ref));
  assert.equal((await ada('/me')).data.user.wallet, 10000 - 3 * 560);
  assert.equal(mails.filter(m => /Subject: Receipt/.test(m)).length, 0, 'no receipt per number');
  assert.ok((await ada('/notifications')).data.notifications.some(n => /Bulk order finished: 3 of 3/.test(n.title)));
});

test('bulk airtime: networks detected per number; failures are refunded and reported', async () => {
  const w = (await ada('/me')).data.user.wallet;
  config.mockFailureRate = 1;
  const r = await ada('/bulk', { method: 'POST', body: { service: 'airtime', amount: '200', numbers: '08031234567, 08051234567', pin: '2580' } });
  const j = await waitDone(r.data.job.id);
  config.mockFailureRate = 0;
  assert.deepEqual([j.ok, j.failed], [0, 2]);
  assert.deepEqual(j.items.map(i => i.network), ['MTN', 'Glo']);
  assert.equal((await ada('/me')).data.user.wallet, w, 'all refunded');
  assert.equal((await ada('/bulk')).data.jobs.length, 2);
});

test('a restart mid-way never buys a number twice: the order it became decides its result', async () => {
  const { get, run, all } = await import('../src/db.js');
  const { createJob, processJobs } = await import('../src/bulk.js');
  const { performPurchase } = await import('../src/routes/services.js');
  await ada('/wallet/fund', { method: 'POST', body: { amount: '5000' } });
  const u = get(`SELECT id FROM users WHERE email = 'ada@bk.test'`);
  const id = createJob(u.id, { service: 'airtime', title: 'Airtime ₦100 × 3', spec: { amount: 100 }, numbers: [{ phone: '08031110001', network: 'MTN' }, { phone: '08031110002', network: 'MTN' }, { phone: '08031110003', network: 'MTN' }] });
  // As if the server stopped while buying: #0 had already been bought (its order exists), #1 never reached the payment.
  const bought = get(`SELECT ref FROM transactions WHERE user_id = ? AND direction = 'debit' AND status = 'success' ORDER BY created_at DESC LIMIT 1`, u.id).ref;
  run(`UPDATE bulk_items SET status = 'sending', ref = ? WHERE job_id = ? AND idx = 0`, bought, id);
  run(`UPDATE bulk_items SET status = 'sending' WHERE job_id = ? AND idx = 1`, id);
  run(`UPDATE bulk_jobs SET status = 'running' WHERE id = ?`, id);
  const n0 = get(`SELECT COUNT(*) AS n FROM transactions WHERE user_id = ? AND direction = 'debit'`, u.id).n;
  await processJobs(performPurchase);
  const items = all('SELECT idx, status, ref FROM bulk_items WHERE job_id = ? ORDER BY idx', id);
  assert.deepEqual(items.map(i => i.status), ['delivered', 'delivered', 'delivered']);
  assert.equal(items[0].ref, bought, 'kept the order it already became');
  assert.ok(items[1].ref && items[2].ref && items[1].ref !== bought);
  assert.equal(get(`SELECT COUNT(*) AS n FROM transactions WHERE user_id = ? AND direction = 'debit'`, u.id).n, n0 + 2, 'only the two numbers not yet bought were bought');
  const j = get('SELECT * FROM bulk_jobs WHERE id = ?', id);
  assert.equal(j.status, 'done'); assert.equal(j.done_count, 3); assert.equal(j.ok_count, 3);
});
