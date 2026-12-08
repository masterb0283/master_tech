// WhatsApp channel link, real home-page totals, and the Play Store (assetlinks) file.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-gx-'));
Object.assign(process.env, {
  VTU_PROVIDER: 'mock', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '', PAYSTACK_SECRET_KEY: '',
  DB_FILE: path.join(tmp, 'gx.db'), DEMO_MODE: 'true', BACKUP_KEEP: '0', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '',
  TELEGRAM_BOT_TOKEN: '', GEMINI_API_KEY: '', GROQ_API_KEY: '', ANTHROPIC_API_KEY: '', ANDROID_PACKAGE: '', ANDROID_SHA256: '',
});
const { app } = await import('../server.js');
const config = (await import('../src/config.js')).default;
const { db, run } = await import('../src/db.js');
const { updateSettings } = await import('../src/settings.js');
const { publicStats, resetStatsCache, STATS_MIN } = await import('../src/routes/public.js');
const server = await new Promise(r => { const s = app.listen(0, () => r(s)); });
const base = `http://127.0.0.1:${server.address().port}`;
after(() => { server.close(); try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows */ } });
const bootstrap = async () => (await (await fetch(base + '/api/bootstrap', { headers: { 'X-MT-Client': 'web' } })).json()).config;

test('WhatsApp channel: only real WhatsApp channel/community links are accepted, and it reaches the app', async () => {
  assert.equal((await bootstrap()).support.waChannel, '', 'hidden until set');
  for (const bad of ['http://whatsapp.com/channel/abc', 'https://evil.example/channel/abc', 'https://whatsapp.com/channel/', 'https://wa.me/2348000000000', 'javascript:alert(1)']) {
    assert.throws(() => updateSettings({ support: { waChannel: bad } }, null), /WhatsApp channel|https/, bad);
  }
  for (const good of ['https://whatsapp.com/channel/0029VaABCdef123', 'https://chat.whatsapp.com/AbCdEf12345']) {
    updateSettings({ support: { waChannel: good } }, null);
    assert.equal((await bootstrap()).support.waChannel, good);
  }
  updateSettings({ support: { waChannel: '' } }, null);
  assert.equal((await bootstrap()).support.waChannel, '', 'can be removed again');
});

test('home totals stay hidden until they are real and big enough', async () => {
  resetStatsCache();
  assert.deepEqual(publicStats(), { orders: null, customers: null });
  assert.deepEqual((await bootstrap()).stats, { orders: null, customers: null });
  db.exec('PRAGMA foreign_keys = OFF');
  const add = (i, user, service, status, direction = 'debit') => run(`INSERT INTO transactions (id, ref, user_id, service, title, amount_kobo, total_kobo, direction, status, balance_before_kobo, balance_after_kobo, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, 'tx' + i, 'REF' + i, user, service, 't', 100, 100, direction, status, 0, 0, new Date().toISOString());
  let i = 0;
  // failed orders, refunds and wallet top-ups never count
  for (let k = 0; k < 300; k++) add(i++, 'u' + (k % 40), 'data', 'failed');
  for (let k = 0; k < 300; k++) add(i++, 'u' + (k % 40), 'funding', 'success', 'credit');
  resetStatsCache();
  assert.deepEqual(publicStats(), { orders: null, customers: null });
  // 99 good orders from 30 customers: orders still hidden, customers shown
  for (let k = 0; k < STATS_MIN.orders - 1; k++) add(i++, 'u' + (k % 30), k % 2 ? 'airtime' : 'data', 'success');
  resetStatsCache();
  assert.deepEqual(publicStats(), { orders: null, customers: 30 });
  add(i++, 'u0', 'electricity', 'success');
  resetStatsCache();
  assert.deepEqual(publicStats(), { orders: STATS_MIN.orders, customers: 30 });
  db.exec('PRAGMA foreign_keys = ON');
});

test('Play Store file: off (404) until the Android app details are set, then exactly what Google expects', async () => {
  let r = await fetch(base + '/.well-known/assetlinks.json');
  assert.equal(r.status, 404);
  config.android = { package: 'com.mastervtu.app', sha256: ['AB:CD:EF'] };
  r = await fetch(base + '/.well-known/assetlinks.json');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /application\/json/);
  assert.deepEqual(await r.json(), [{ relation: ['delegate_permission/common.handle_all_urls'], target: { namespace: 'android_app', package_name: 'com.mastervtu.app', sha256_cert_fingerprints: ['AB:CD:EF'] } }]);
  config.android = { package: '', sha256: [] };
});
