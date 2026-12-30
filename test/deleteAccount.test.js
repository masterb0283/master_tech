// Customers can delete their own account (Google Play requires it): password (or PIN) + "DELETE", only with an empty
// wallet and nothing in progress. Personal details are wiped; past orders stay as records. A public page explains it.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-del-'));
Object.assign(process.env, {
  VTU_PROVIDER: 'mock', MOCK_FAILURE_RATE: '0', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '', PAYSTACK_SECRET_KEY: '',
  DB_FILE: path.join(tmp, 'd.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'owner@del.test', BACKUP_KEEP: '0',
  REQUIRE_EMAIL_VERIFICATION: 'false', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '', TELEGRAM_BOT_TOKEN: '', VAPID_PUBLIC_KEY: '', VAPID_PRIVATE_KEY: '',
  WELCOME_BONUS: '0', REFERRAL_BONUS: '0', GEMINI_API_KEY: '', GROQ_API_KEY: '', ANTHROPIC_API_KEY: '',
});
const realLog = console.log;
console.log = (...a) => { if (!String(a[0]).includes('[mail]')) realLog(...a); };
const { app } = await import('../server.js');
const { run, get } = await import('../src/db.js');
let server, base;
after(() => { server.close(); console.log = realLog; try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows */ } });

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
const row = () => get("SELECT * FROM users WHERE id = (SELECT user_id FROM transactions WHERE title LIKE '%MTN%' LIMIT 1)");

before(async () => {
  await new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api`; r(); }); });
  await ada('/auth/signup', { method: 'POST', body: { name: 'Ada Okafor', email: 'ada@del.test', phone: '08031234567', password: 'Secret123!', agree: true } });
  await ada('/me/pin', { method: 'POST', body: { pin: '2580' } });
  await ada('/wallet/fund', { method: 'POST', body: { amount: '1000' } });
  const plan = (await ada('/catalog')).data.plans.find(p => p.network === 'MTN' && p.price < 900);
  const r = await ada('/purchase', { method: 'POST', body: { service: 'data', planId: plan.id, phone: '08031234567', price: plan.price, pin: '2580' } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
});

const why = { reason: 'Prices are too high' };
test('it needs a reason, DELETE typed, the right password or PIN, and an empty wallet', async () => {
  assert.equal((await ada('/me/delete', { method: 'POST', body: { password: 'Secret123!', confirm: 'DELETE' } })).data.field, 'reason');
  assert.equal((await ada('/me/delete', { method: 'POST', body: { reason: 'Other', password: 'Secret123!', confirm: 'DELETE' } })).data.field, 'detail');
  assert.equal((await ada('/me/delete', { method: 'POST', body: { ...why, password: 'Secret123!' } })).data.field, 'confirm');
  assert.equal((await ada('/me/delete', { method: 'POST', body: { ...why, password: 'wrong-one', confirm: 'DELETE' } })).data.field, 'password');
  assert.equal((await ada('/me/delete', { method: 'POST', body: { ...why, pin: '1111', confirm: 'DELETE' } })).data.field, 'password');
  const r = await ada('/me/delete', { method: 'POST', body: { ...why, password: 'Secret123!', confirm: 'delete' } });
  assert.equal(r.status, 409);
  assert.equal(r.data.code, 'HAS_BALANCE');
  assert.match(r.data.error, /Withdraw it to your bank or spend it first/);
  assert.equal(get("SELECT status FROM users WHERE email = 'ada@del.test'").status, 'active');
});

test('with an empty wallet it deletes: details wiped, can’t log in, past orders kept', async () => {
  run("UPDATE users SET wallet_kobo = 0 WHERE email = 'ada@del.test'");
  const r = await ada('/me/delete', { method: 'POST', body: { reason: 'Other', detail: 'Moving abroad', pin: '2580', password: '2580', confirm: 'DELETE' } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const u = row();
  const why = get('SELECT reason, detail FROM account_deletions WHERE user_id = ?', u.id);
  assert.deepEqual({ ...why }, { reason: 'Other', detail: 'Moving abroad' }, 'the reason is kept for the owner');
  assert.equal(u.status, 'deleted');
  assert.equal(u.name, 'Deleted customer');
  assert.match(u.email, /@deleted\.invalid$/);
  assert.equal(u.pin_hash, null);
  assert.equal(get('SELECT COUNT(*) AS n FROM transactions WHERE user_id = ?', u.id).n > 0, true, 'order records stay');
  assert.equal(get('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?', u.id).n, 0);
  assert.equal((await ada('/me')).status, 401, 'signed out everywhere');
  const login = await client()('/auth/login', { method: 'POST', body: { id: 'ada@del.test', password: 'Secret123!' } });
  assert.equal(login.status, 401);
});

test('the public page explains how to delete an account, and the privacy policy links to it', async () => {
  const site = base.replace('/api', '');
  const page = await fetch(site + '/delete-account');
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.ok(html.includes('Delete my account') && html.includes('What is kept'));
  assert.ok((await (await fetch(site + '/privacy')).text()).includes('/delete-account'));
  assert.ok((await (await fetch(site + '/sitemap.xml')).text()).includes('/delete-account'));
});

test('the owner sees why customers left, without their details', async () => {
  const owner = client();
  const s = await owner('/auth/signup', { method: 'POST', body: { name: 'Shop Owner', email: 'owner@del.test', phone: '08039990000', password: 'Secret123!', agree: true } });
  if (s.data?.verification?.devCode) await owner('/auth/verify', { method: 'POST', body: { code: s.data.verification.devCode } });
  const a = await owner('/admin-auth/start', { method: 'POST', body: { password: 'Secret123!' } });
  await owner('/admin-auth/confirm', { method: 'POST', body: { code: a.data.devCode } });
  const r = await owner('/admin/deletions');
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.total, 1);
  assert.deepEqual(r.data.counts.map(c => [c.reason, c.n]), [['Other', 1]]);
  assert.equal(r.data.list[0].detail, 'Moving abroad');
  assert.ok(!JSON.stringify(r.data).includes('ada@del.test'), 'no email in the list');
  assert.equal((await ada('/admin/deletions')).status, 401);
});
