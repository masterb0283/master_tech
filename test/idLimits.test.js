// Lower money-out limits until the owner checks a customer's ID (src/idLimits.js).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-idl-'));
Object.assign(process.env, {
  VTU_PROVIDER: 'mock', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '', PAYSTACK_SECRET_KEY: '',
  DB_FILE: path.join(tmp, 'i.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'owner@idl.test', BACKUP_KEEP: '0',
  REQUIRE_EMAIL_VERIFICATION: 'false', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '', TELEGRAM_BOT_TOKEN: '',
  WELCOME_BONUS: '0', REFERRAL_BONUS: '0', GEMINI_API_KEY: '', GROQ_API_KEY: '', ANTHROPIC_API_KEY: '',
  UNCHECKED_WITHDRAW_DAILY: '50000', UNCHECKED_TRANSFER_DAILY: '50000', TRANSFER_MAX: '50000', TRANSFER_DAILY: '100000',
});
const realLog = console.log;
console.log = (...a) => { if (!String(a[0]).includes('[mail]')) realLog(...a); };
const { app } = await import('../server.js');
const { get, run } = await import('../src/db.js');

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
const owner = client(), ada = client(), bayo = client();
let adaId, bayoPhone;
const send = amount => ada('/transfer', { method: 'POST', body: { to: bayoPhone, amount: String(amount), pin: '2580' } });

before(async () => {
  await new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api`; r(); }); });
  for (const [c, name, email, ph] of [[owner, 'Shop Owner', 'owner@idl.test', '08031110020'], [ada, 'Ada Obi', 'ada@idl.test', '08031110021'], [bayo, 'Bayo Ade', 'bayo@idl.test', '08031110022']]) {
    await c('/auth/signup', { method: 'POST', body: { name, email, phone: ph, password: 'Secret123!', agree: true } });
    await c('/me/pin', { method: 'POST', body: { pin: '2580' } });
  }
  const a = await owner('/admin-auth/start', { method: 'POST', body: { password: 'Secret123!' } });
  await owner('/admin-auth/confirm', { method: 'POST', body: { code: a.data.devCode } });
  adaId = (await ada('/me')).data.user.id; bayoPhone = '08031110022';
  run('UPDATE users SET wallet_kobo = ? WHERE id = ?', 20_000_000, adaId); // ₦200,000 test balance
});

test('a customer who isn’t ID-checked can send at most ₦50,000 a day, and is told how to raise it', async () => {
  const ok = await send(30_000);
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  const over = await send(25_000);
  assert.equal(over.status, 400);
  assert.equal(over.data.code, 'DAILY_LIMIT');
  assert.match(over.data.error, /₦50,000 a day.*₦20,000 left today.*verify your identity/);
  assert.equal((await send(20_000)).status, 200, 'up to the limit is fine');
});

test('withdraw page shows the lower limit until the owner marks the ID checked', async () => {
  const s = (await ada('/withdraw/info')).data.settings;
  assert.deepEqual([s.daily, s.max <= 50_000, s.lowerLimit, s.idChecked], [50_000, true, true, false]);
});

test('the owner marks the ID checked: normal limits; undo puts the lower ones back', async () => {
  const r = await owner(`/admin/users/${adaId}/id-check`, { method: 'POST', body: { checked: true } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.ok(r.data.user.idCheckedAt);
  assert.equal((await send(40_000)).status, 200, 'now ₦100,000 a day');
  const s = (await ada('/withdraw/info')).data.settings;
  assert.deepEqual([s.lowerLimit, s.idChecked], [false, true]);
  assert.ok(get("SELECT 1 FROM audit_log WHERE action = 'user.id_checked'"), 'audited');
  await owner(`/admin/users/${adaId}/id-check`, { method: 'POST', body: { checked: false } });
  assert.equal((await ada('/withdraw/info')).data.settings.daily, 50_000);
  assert.equal((await ada(`/admin/users/${adaId}/id-check`, { method: 'POST', body: { checked: true } })).status, 403, 'customers can’t check themselves');
});
