// Bulk SMS extras: scheduled messages (sent and charged when due) and birthday messages (sent on the day, with the
// person's name). Demo SMS mode: nothing reaches a real SMS company.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-smsx-'));
Object.assign(process.env, {
  VTU_PROVIDER: 'mock', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '', PAYSTACK_SECRET_KEY: '', BULKSMS_API_TOKEN: '', SMS_DEFAULT_SENDER: 'MasterVTU',
  TERMII_API_KEY: '', DB_FILE: path.join(tmp, 'x.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'owner@smsx.test', BACKUP_KEEP: '0', SMS_PRICE: '5', SMS_COST: '4',
  REQUIRE_EMAIL_VERIFICATION: 'true', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '', TELEGRAM_BOT_TOKEN: '',
  WELCOME_BONUS: '0', REFERRAL_BONUS: '0', GEMINI_API_KEY: '', GROQ_API_KEY: '', ANTHROPIC_API_KEY: '',
});
const realLog = console.log;
console.log = (...a) => { if (!String(a[0]).includes('[mail]')) realLog(...a); };
const { app } = await import('../server.js');
const { performPurchase } = await import('../src/routes/services.js');
const { runSmsExtras, parseContactLine, lagos } = await import('../src/smsExtras.js');
const { get, run, all } = await import('../src/db.js');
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
const me = async c => (await c('/me')).data.user;
before(async () => {
  await new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api`; r(); }); });
  const s = await ada('/auth/signup', { method: 'POST', body: { name: 'Ada Okafor', email: 'ada@smsx.test', phone: '08031234567', password: 'Secret123!', agree: true } });
  await ada('/auth/verify', { method: 'POST', body: { code: s.data.verification.devCode } });
  await ada('/me/pin', { method: 'POST', body: { pin: '2580' } });
  await ada('/wallet/fund', { method: 'POST', body: { amount: '1000' } });
});
const later = min => new Date(Date.now() + min * 60_000).toISOString();

test('scheduling checks the PIN, the time and the message, and charges nothing yet', async () => {
  const body = { sender: 'MasterVTU', numbers: '08031234567\n08051234567', message: 'Meeting holds on Sunday by 4pm.', sendAt: later(30), pin: '2580' };
  assert.equal((await ada('/sms/scheduled', { method: 'POST', body: { ...body, pin: '1111' } })).status, 401);
  assert.equal((await ada('/sms/scheduled', { method: 'POST', body: { ...body, sendAt: later(1) } })).data.field, 'sendAt');
  assert.equal((await ada('/sms/scheduled', { method: 'POST', body: { ...body, sendAt: later(70 * 24 * 60) } })).data.field, 'sendAt');
  assert.equal((await ada('/sms/scheduled', { method: 'POST', body: { ...body, message: 'Send your BVN and OTP now' } })).status, 400);
  const w = (await me(ada)).wallet;
  const r = await ada('/sms/scheduled', { method: 'POST', body });
  assert.equal(r.status, 201);
  assert.equal(r.data.item.numbers, 2);
  assert.equal((await me(ada)).wallet, w, 'charged only when sent');
});

test('a due message is sent once and charged then; a cancelled one is never sent', async () => {
  const [a] = (await ada('/sms/scheduled')).data.items;
  const b = (await ada('/sms/scheduled', { method: 'POST', body: { sender: 'MasterVTU', numbers: '08031234567', message: 'Second one', sendAt: later(30), pin: '2580' } })).data.item;
  assert.equal((await ada(`/sms/scheduled/${b.id}`, { method: 'DELETE' })).status, 200);
  run(`UPDATE sms_scheduled SET send_at = ? WHERE status IN ('scheduled', 'cancelled')`, new Date(Date.now() - 1000).toISOString());
  const w = (await me(ada)).wallet;
  assert.equal(await runSmsExtras(performPurchase), 1);
  assert.equal(await runSmsExtras(performPurchase), 0, 'only once');
  assert.equal((await me(ada)).wallet, w - 10, '2 numbers × 1 page × ₦5');
  const items = (await ada('/sms/scheduled')).data.items;
  assert.equal(items.find(x => x.id === a.id).status, 'sent');
  assert.equal(items.find(x => x.id === b.id).status, 'cancelled');
});

test('not enough money when it is due: not sent, the customer is told', async () => {
  await ada('/sms/scheduled', { method: 'POST', body: { sender: 'MasterVTU', numbers: '08031234567', message: 'Hello there', sendAt: later(30), pin: '2580' } });
  const bal = get(`SELECT wallet_kobo FROM users WHERE email = 'ada@smsx.test'`).wallet_kobo;
  run(`UPDATE users SET wallet_kobo = 100 WHERE email = 'ada@smsx.test'`);
  run(`UPDATE sms_scheduled SET send_at = ? WHERE status = 'scheduled'`, new Date(Date.now() - 1000).toISOString());
  assert.equal(await runSmsExtras(performPurchase), 0);
  assert.equal((await ada('/sms/scheduled')).data.items.find(x => x.body === 'Hello there').status, 'failed');
  assert.ok(all(`SELECT * FROM notifications WHERE title LIKE '%Scheduled SMS not sent%'`).length === 1);
  run(`UPDATE users SET wallet_kobo = ? WHERE email = 'ada@smsx.test'`, bal);
});

test('birthday lines are read in the common formats', () => {
  assert.deepEqual(parseContactLine('Ada Obi, 08031234567, 14/03'), { name: 'Ada Obi', phone: '08031234567', day: 14, month: 3 });
  assert.deepEqual(parseContactLine('08031234567; Tunde; 5 March'), { name: 'Tunde', phone: '08031234567', day: 5, month: 3 });
  assert.deepEqual(parseContactLine('Bisi, +2348051234567, Dec 25'), { name: 'Bisi', phone: '08051234567', day: 25, month: 12 });
});

test('birthdays: added, turned on with the PIN, sent on the day with the name, once a year', async () => {
  const L = lagos(Date.now() - 3600_000 * 0);
  const r = await ada('/sms/birthdays/contacts', { method: 'POST', body: { lines: `Chidi Eze, 08061234567, ${L.d}/${L.m}\nBad line\nZainab, 08071234567, 1/${L.m === 12 ? 1 : L.m + 1}` } });
  assert.equal(r.data.added, 2);
  assert.equal(r.data.skipped.length, 1);
  assert.equal((await ada('/sms/birthdays/settings', { method: 'PUT', body: { enabled: true, body: 'Happy birthday {name}!' } })).status, 401, 'PIN needed to turn on');
  assert.equal((await ada('/sms/birthdays/settings', { method: 'PUT', body: { enabled: true, sender: 'MasterVTU', body: 'Happy birthday {name}!', pin: '2580' } })).data.settings.enabled, true);
  const at = Date.UTC(L.y, L.m - 1, L.d, 9, 30); // 10:30 Nigeria time today
  const n0 = all('SELECT * FROM sms_messages').length;
  assert.equal(await runSmsExtras(performPurchase, at), 1);
  assert.equal(await runSmsExtras(performPurchase, at), 0, 'once a year');
  const m = all('SELECT * FROM sms_messages ORDER BY created_at DESC')[0];
  assert.equal(all('SELECT * FROM sms_messages').length, n0 + 1);
  assert.equal(m.body, 'Happy birthday Chidi!');
  assert.deepEqual(JSON.parse(m.numbers), ['08061234567']);
  const early = Date.UTC(L.y, L.m - 1, L.d, 5, 0); // 6am: too early
  run('UPDATE sms_bday_contacts SET last_year = NULL');
  assert.equal(await runSmsExtras(performPurchase, early), 0);
});
