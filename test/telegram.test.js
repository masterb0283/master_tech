// Telegram alerts: linking the owner's chat, sending alerts for events, switching alert types off. Telegram is faked.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-tg-'));
Object.assign(process.env, {
  VTU_PROVIDER: 'mock', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '', PAYSTACK_SECRET_KEY: '', // tests never use the real VTU provider
  DB_FILE: path.join(tmp, 't.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'owner@tg.test', BACKUP_KEEP: '0',
  REQUIRE_EMAIL_VERIFICATION: 'true', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '',
  WELCOME_BONUS: '0', REFERRAL_BONUS: '0', GEMINI_API_KEY: '', GROQ_API_KEY: '', ANTHROPIC_API_KEY: '',
  TELEGRAM_BOT_TOKEN: '',
});
const realLog = console.log, realErr = console.error;
console.log = (...a) => { if (!String(a[0]).includes('[mail]')) realLog(...a); };
console.error = (...a) => { if (!/^\[(purchase|telegram)\]/.test(String(a[0]))) realErr(...a); };

// Fake Telegram Bot API
const realFetch = globalThis.fetch;
const sent = [];
let updates = [];
globalThis.fetch = async (url, opts) => {
  const u = String(url);
  if (!u.startsWith('https://api.telegram.org/')) return realFetch(url, opts);
  const method = u.split('/').pop(), body = JSON.parse(opts.body || '{}');
  const ok = result => new Response(JSON.stringify({ ok: true, result }), { status: 200 });
  if (method === 'getMe') return ok({ username: 'MasterTechAlertsBot' });
  if (method === 'getUpdates') return ok(body.offset ? [] : updates);
  if (method === 'sendMessage') { sent.push(body); return ok({ message_id: sent.length }); }
  return new Response(JSON.stringify({ ok: false, description: 'unknown' }), { status: 400 });
};

const { app } = await import('../server.js');
const config = (await import('../src/config.js')).default;
let server, base;
after(() => { server.close(); globalThis.fetch = realFetch; console.log = realLog; console.error = realErr; try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows */ } });

function client() {
  let cookie = '';
  return async (p, { method = 'GET', body } = {}) => {
    const res = await realFetch(base + p, { method, headers: { 'X-MT-Client': 'web', ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const set = res.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
    let data = null; try { data = await res.json(); } catch { /* empty */ }
    return { status: res.status, data };
  };
}
const owner = client(), ada = client();
const settle = () => new Promise(r => setTimeout(r, 60));
before(async () => {
  await new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api`; r(); }); });
  for (const [c, name, email, phone] of [[owner, 'Shop Owner', 'owner@tg.test', '08011111111'], [ada, 'Ada Okafor', 'ada@tg.test', '08031234567']]) {
    const s = await c('/auth/signup', { method: 'POST', body: { name, email, phone, password: 'Secret123!', agree: true } });
    await c('/auth/verify', { method: 'POST', body: { code: s.data.verification.devCode } });
    await c('/me/pin', { method: 'POST', body: { pin: '2580' } });
  }
  await ada('/wallet/fund', { method: 'POST', body: { amount: '5000' } });
  const s = await owner('/admin-auth/start', { method: 'POST', body: { password: 'Secret123!' } });
  await owner('/admin-auth/confirm', { method: 'POST', body: { code: s.data.devCode } });
});

test('without a bot token the card explains setup; nothing is sent', async () => {
  const t = (await owner('/admin/telegram')).data.telegram;
  assert.equal(t.configured, false);
  assert.equal((await owner('/admin/telegram/link', { method: 'POST', body: {} })).status, 400);
  assert.equal(sent.length, 0);
});

test('the owner links their chat with a one-time code; customers cannot touch it', async () => {
  process.env.TELEGRAM_BOT_TOKEN = '123456:TEST-token-abcdefghijklmnopqrstuvwxyz';
  assert.equal((await ada('/admin/telegram/link', { method: 'POST', body: {} })).status, 403);
  const l = (await owner('/admin/telegram/link', { method: 'POST', body: {} })).data;
  assert.equal(l.bot, 'MasterTechAlertsBot');
  assert.match(l.url, /^https:\/\/t\.me\/MasterTechAlertsBot\?start=MT\d{6}$/);
  assert.equal((await owner('/admin/telegram/check', { method: 'POST', body: {} })).data.linked, false, 'not pressed Start yet');
  updates = [{ update_id: 7, message: { text: `/start ${l.code}`, chat: { id: 424242, first_name: 'Shop', last_name: 'Owner' } } }];
  const c = (await owner('/admin/telegram/check', { method: 'POST', body: {} })).data;
  assert.equal(c.linked, true);
  assert.equal(c.telegram.chatName, 'Shop Owner');
  assert.ok(sent.some(m => m.chat_id === 424242 && /connected/.test(m.text)), 'confirmation message');
});

test('events send alerts to the linked chat: help requests, failed orders; switched-off types stay quiet', async () => {
  sent.length = 0;
  await ada('/support', { method: 'POST', body: { topic: 'order', message: 'My data has not arrived yet, please help.' } });
  await settle();
  assert.ok(sent.some(m => m.chat_id === 424242 && /New help request/.test(m.text) && /Ada Okafor/.test(m.text)));

  const plan = (await ada('/catalog')).data.plans[0];
  sent.length = 0;
  config.mockFailureRate = 1;
  await ada('/purchase', { method: 'POST', body: { service: 'data', planId: plan.id, phone: '08031234567', pin: '2580' } });
  config.mockFailureRate = 0;
  await settle();
  assert.ok(sent.some(m => /Order failed \(refunded\)/.test(m.text)));

  assert.equal((await owner('/admin/telegram', { method: 'PATCH', body: { events: { tickets: false }, depositMin: -1 } })).status, 400);
  assert.equal((await owner('/admin/telegram', { method: 'PATCH', body: { events: { tickets: false } } })).status, 200);
  sent.length = 0;
  await ada('/support', { method: 'POST', body: { topic: 'other', message: 'Another question about the app.' } });
  await settle();
  assert.equal(sent.length, 0, 'help-request alerts switched off');

  assert.equal((await owner('/admin/telegram/test', { method: 'POST', body: {} })).status, 200);
  assert.ok(sent.some(m => /Test alert/.test(m.text)));
  await owner('/admin/telegram', { method: 'DELETE' });
  assert.equal((await owner('/admin/telegram')).data.telegram.linked, false);
  process.env.TELEGRAM_BOT_TOKEN = '';
});
