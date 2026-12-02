// The bell (in-app notifications) and phone push notifications. The push service is faked.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import webpush from 'web-push';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-notes-'));
const keys = webpush.generateVAPIDKeys();
Object.assign(process.env, {
  VTU_PROVIDER: 'mock', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '', PAYSTACK_SECRET_KEY: '', // tests never use the real VTU provider
  DB_FILE: path.join(tmp, 'n.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'owner@nt.test', BACKUP_KEEP: '0',
  REQUIRE_EMAIL_VERIFICATION: 'false', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '', TELEGRAM_BOT_TOKEN: '',
  GEMINI_API_KEY: '', GROQ_API_KEY: '', ANTHROPIC_API_KEY: '', VAPID_PUBLIC_KEY: keys.publicKey, VAPID_PRIVATE_KEY: keys.privateKey,
});
const realLog = console.log, realErr = console.error;
console.log = (...a) => { if (!String(a[0]).includes('[mail]')) realLog(...a); };
console.error = (...a) => { if (!/^\[(purchase|push)\]/.test(String(a[0]))) realErr(...a); };
const { app } = await import('../server.js');
const config = (await import('../src/config.js')).default;
const { setPushSender } = await import('../src/inbox.js');
const pushed = [];
let failWith = null;
setPushSender(async (sub, payload) => { if (failWith) { const e = new Error('gone'); e.statusCode = failWith; throw e; } pushed.push({ endpoint: sub.endpoint, ...JSON.parse(payload) }); });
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
const settle = () => new Promise(r => setTimeout(r, 60));
const SUB = { endpoint: 'https://push.example.test/send/abc123def456', keys: { p256dh: 'B' + 'x'.repeat(86), auth: 'authsecret12345' } };
let plan;
before(async () => {
  await new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api`; r(); }); });
  await ada('/auth/signup', { method: 'POST', body: { name: 'Ada Okafor', email: 'ada@nt.test', phone: '08031234567', password: 'Secret123!', agree: true } });
  await ada('/me/pin', { method: 'POST', body: { pin: '2580' } });
  await ada('/wallet/fund', { method: 'POST', body: { amount: '5000' } });
  plan = (await ada('/catalog')).data.plans[0];
});

test('a successful purchase lands in the bell with an unread count', async () => {
  const before = (await ada('/me')).data.user.unread;
  await ada('/purchase', { method: 'POST', body: { service: 'data', planId: plan.id, phone: '08031234567', pin: '2580' } });
  const d = (await ada('/notifications')).data;
  assert.equal(d.unread, before + 1);
  assert.match(d.notifications[0].title, /^Successful: /);
  assert.equal(d.notifications[0].link, 'app/history');
  assert.equal(d.push.available, true);
});

test('refunds and security events are added too; marking read clears the count', async () => {
  config.mockFailureRate = 1;
  await ada('/purchase', { method: 'POST', body: { service: 'data', planId: plan.id, phone: '08031234567', pin: '2580' } });
  config.mockFailureRate = 0;
  await ada('/me/password', { method: 'POST', body: { current: 'Secret123!', next: 'Secret456!' } });
  const titles = (await ada('/notifications')).data.notifications.map(n => n.title).join(' | ');
  assert.match(titles, /money refunded/i);
  assert.match(titles, /Password changed/);
  const first = (await ada('/notifications')).data.notifications[0];
  const r1 = await ada('/notifications/read', { method: 'POST', body: { id: first.id } });
  const r2 = await ada('/notifications/read', { method: 'POST', body: {} });
  assert.ok(r1.data.unread > r2.data.unread || r2.data.unread === 0);
  assert.equal(r2.data.unread, 0);
});

test('phone notifications: subscribe, receive pushes, and dead devices are cleaned up', async () => {
  assert.equal((await ada('/push/subscribe', { method: 'POST', body: { endpoint: 'http://insecure', keys: SUB.keys } })).status, 400);
  assert.equal((await ada('/push/subscribe', { method: 'POST', body: SUB })).status, 200);
  pushed.length = 0;
  await ada('/purchase', { method: 'POST', body: { service: 'data', planId: plan.id, phone: '08031234567', pin: '2580' } });
  await settle();
  assert.ok(pushed.some(p => p.endpoint === SUB.endpoint && /^Successful:/.test(p.title) && p.url === '/#app/history'));
  failWith = 410; // the browser has unsubscribed
  await ada('/push/test', { method: 'POST', body: {} });
  failWith = null;
  assert.equal((await ada('/notifications')).data.push.devices, 0, 'removed after 410 Gone');
});
