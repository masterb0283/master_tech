// Admins can delete (close) customer accounts: personal details wiped, login impossible, money records kept.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-delete-'));
Object.assign(process.env, {
  VTU_PROVIDER: 'mock', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '', PAYSTACK_SECRET_KEY: '', // tests never use the real VTU provider
  DB_FILE: path.join(tmp, 'd.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'owner@del.test', BACKUP_KEEP: '0',
  REQUIRE_EMAIL_VERIFICATION: 'true', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '',
  WELCOME_BONUS: '0', REFERRAL_BONUS: '0', GEMINI_API_KEY: '', GROQ_API_KEY: '', ANTHROPIC_API_KEY: '',
});
const realLog = console.log;
console.log = (...a) => { if (!String(a[0]).includes('[mail]')) realLog(...a); };
const { app } = await import('../server.js');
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
async function verifiedUser(c, name, email, phone, fund = 0) {
  const s = await c('/auth/signup', { method: 'POST', body: { name, email, phone, password: 'Secret123!', agree: true } });
  await c('/auth/verify', { method: 'POST', body: { code: s.data.verification.devCode } });
  await c('/me/pin', { method: 'POST', body: { pin: '2580' } });
  if (fund) await c('/wallet/fund', { method: 'POST', body: { amount: String(fund) } });
  return (await c('/me')).data.user;
}
const owner = client(), ada = client(), bola = client();
let adaUser, bolaUser, ownerUser;
before(async () => {
  await new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api`; r(); }); });
  ownerUser = await verifiedUser(owner, 'Shop Owner', 'owner@del.test', '08011111111');
  adaUser = await verifiedUser(ada, 'Ada Okafor', 'ada@del.test', '08031234567', 5000);
  bolaUser = await verifiedUser(bola, 'Bola Ade', 'bola@del.test', '08051234567');
  const plan = (await ada('/catalog')).data.plans[0];
  await ada('/purchase', { method: 'POST', body: { service: 'data', planId: plan.id, phone: '08031234567', pin: '2580' } });
  const s = await owner('/admin-auth/start', { method: 'POST', body: { password: 'Secret123!' } });
  await owner('/admin-auth/confirm', { method: 'POST', body: { code: s.data.devCode } });
});

test('only admins can delete; never the owner or yourself; confirmation is required', async () => {
  assert.equal((await ada(`/admin/users/${bolaUser.id}/delete`, { method: 'POST', body: { confirm: true } })).status, 403);
  assert.equal((await owner(`/admin/users/${ownerUser.id}/delete`, { method: 'POST', body: { confirm: true } })).status, 400);
  assert.equal((await owner(`/admin/users/${bolaUser.id}/delete`, { method: 'POST', body: {} })).status, 400, 'must confirm');
});

test('money left in the account must be removed explicitly (and it is recorded)', async () => {
  const r = await owner(`/admin/users/${adaUser.id}/delete`, { method: 'POST', body: { confirm: true } });
  assert.equal(r.data.code, 'HAS_BALANCE');
  assert.equal((await ada('/me')).status, 200, 'nothing changed');
  const ok = await owner(`/admin/users/${adaUser.id}/delete`, { method: 'POST', body: { confirm: true, removeBalance: true, note: 'Customer asked' } });
  assert.equal(ok.status, 200);
  assert.equal((await ada('/me')).status, 401, 'signed out everywhere');
  const login = await client()('/auth/login', { method: 'POST', body: { id: 'ada@del.test', password: 'Secret123!' } });
  assert.equal(login.status, 401, 'can never log in again');
});

test('personal details are wiped; orders stay; the email can sign up again; deleted accounts are hidden from the list', async () => {
  const list = (await owner('/admin/users')).data.users;
  assert.ok(!list.some(u => u.id === adaUser.id), 'hidden from the normal list');
  const del = (await owner('/admin/users?filter=deleted')).data.users;
  const d = del.find(u => u.id === adaUser.id);
  assert.equal(d.name, 'Deleted customer');
  assert.doesNotMatch(JSON.stringify(d), /ada@del\.test|08031234567/, 'email and phone wiped');
  assert.equal(d.wallet, 0);
  const detail = (await owner(`/admin/users/${adaUser.id}`)).data;
  assert.ok(detail.transactions.some(t => t.service === 'data'), 'orders kept for the records');
  assert.ok(detail.transactions.some(t => t.title === 'Balance removed: account deleted'), 'balance removal recorded');
  const again = await client()('/auth/signup', { method: 'POST', body: { name: 'Ada Okafor', email: 'ada@del.test', phone: '08031234567', password: 'Secret123!', agree: true } });
  assert.equal(again.status, 201, 'the same email and phone can be used again');
  assert.equal((await owner(`/admin/users/${adaUser.id}/delete`, { method: 'POST', body: { confirm: true } })).status, 400, 'already deleted');
});
