// The daily service notification: once a day, to customers who haven't turned it off, with today's real prices.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-daily-'));
Object.assign(process.env, {
  VTU_PROVIDER: 'mock', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '', PAYSTACK_SECRET_KEY: '',
  DB_FILE: path.join(tmp, 'd.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'owner@daily.test', BACKUP_KEEP: '0',
  REQUIRE_EMAIL_VERIFICATION: 'false', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '', TELEGRAM_BOT_TOKEN: '',
  WELCOME_BONUS: '0', REFERRAL_BONUS: '200', GEMINI_API_KEY: '', GROQ_API_KEY: '', ANTHROPIC_API_KEY: '',
});
const realLog = console.log;
console.log = (...a) => { if (!/\[mail\]|\[daily-notice\]/.test(String(a[0]))) realLog(...a); };
const { app } = await import('../server.js');
const { all, get, run } = await import('../src/db.js');
const config = (await import('../src/config.js')).default;
const { sendDailyNotice, dailyMessage, dailyTopics, dayNumber, lagosNow } = await import('../src/dailyNotice.js');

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
const ada = client(), bayo = client();
const bell = async c => (await c('/notifications')).data;
const notes = email => all(`SELECT n.title, n.body, n.link FROM notifications n JOIN users u ON u.id = n.user_id WHERE u.email = ? AND n.kind = 'deal'`, email);
const resetDay = () => run(`DELETE FROM settings WHERE key = 'dailyNotice'`);
// A Sunday, 10am in Lagos (09:00 UTC)
const SUNDAY_10AM = new Date('2026-12-20T09:00:00Z');

before(async () => {
  await new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api`; r(); }); });
  await ada('/auth/signup', { method: 'POST', body: { name: 'Ada Obi', email: 'ada@daily.test', phone: '08031110001', password: 'Secret123!', agree: true } });
  await bayo('/auth/signup', { method: 'POST', body: { name: 'Bayo Ade', email: 'bayo@daily.test', phone: '08031110002', password: 'Secret123!', agree: true } });
});

test('the data notification lists the cheapest 1GB on each network, from the real prices', async () => {
  assert.equal(lagosNow(SUNDAY_10AM).weekday, 0);
  const m = dailyTopics().find(t => t.key === 'data');
  const mtn = get(`SELECT MIN(price_kobo) AS k FROM plans WHERE active = 1 AND network = 'MTN' AND size = '1GB'`).k;
  assert.match(m.body, new RegExp(`MTN ₦${Math.round(mtn / 100).toLocaleString('en-NG')}`));
  assert.equal(m.link, 'app/data');
});

test('the rotation covers every service, one a day, with data every few days; switched-off ones are skipped', () => {
  const list = dailyTopics();
  const links = new Set(list.map(t => t.link));
  for (const l of ['app/data', 'app/airtime', 'app/electricity', 'app/cable', 'app/exam', 'app/recharge', 'app/betting', 'app/boost', 'app/numbers', 'app/sms', 'app/send', 'app/referrals', 'app/accounts', 'app/bulk', 'app/auto', 'app/earn']) {
    assert.ok(links.has(l), `${l} is in the rotation: ${[...links].join(', ')}`);
  }
  assert.ok(!links.has('app/savings'), 'Invest & Earn is never advertised');
  assert.ok(list.filter(t => t.link === 'app/data').length >= 3, 'data comes up every few days');
  // One topic a day, cycling: N consecutive days show N different topics.
  const start = dayNumber('2026-12-20');
  const days = list.map((_, i) => dailyMessage(start + i).title);
  assert.equal(new Set(days).size, list.length, days.join(' | '));
  assert.equal(dailyMessage(start).title, dailyMessage(start + list.length).title, 'then it starts again');
  assert.match(list.find(t => t.key === 'refer').title, /Invite friends, earn ₦200/);
  for (const k of ['accounts', 'bulk', 'auto', 'checkin', 'agent']) assert.ok(list.some(t => t.key === k), `${k} is in the rotation`);
  assert.match(list.find(t => t.key === 'agent').body, /Upgrade to agent/);
  config.services.cable = false;
  try {
    assert.ok(!dailyTopics().some(t => t.link === 'app/cable'), 'cable switched off: left out');
  } finally { config.services.cable = true; }
});

test('sent once a day to every customer, in the bell', async () => {
  resetDay();
  const r = sendDailyNotice({ at: SUNDAY_10AM });
  assert.ok(r.sent >= 2, JSON.stringify(r));
  assert.equal(notes('ada@daily.test').length, 1);
  assert.equal(sendDailyNotice({ at: SUNDAY_10AM }).skipped, 'sent', 'not twice the same day');
  assert.equal(notes('ada@daily.test').length, 1);
  const b = await bell(ada);
  assert.ok((b.notifications || b.items || []).some(n => n.title === r.title), 'shows in the customer’s bell');
});

test('not at night: only between 9am and 8pm Nigeria time', () => {
  resetDay();
  assert.equal(sendDailyNotice({ at: new Date('2026-12-21T05:00:00Z') }).skipped, 'time'); // 6am Lagos
  assert.equal(sendDailyNotice({ at: new Date('2026-12-21T20:00:00Z') }).skipped, 'time'); // 9pm Lagos
});

test('a customer can turn it off; the owner can switch it off for everyone', async () => {
  const r = await bayo('/me/preferences', { method: 'PATCH', body: { dailyNotice: false } });
  assert.equal(r.data.user.dailyNotice, false);
  resetDay();
  sendDailyNotice({ at: new Date('2026-12-21T10:00:00Z') }); // Monday
  assert.equal(notes('bayo@daily.test').length, 1, 'Bayo got Sunday’s only');
  assert.equal(notes('ada@daily.test').length, 2);
  config.alerts.dailyNotice = false;
  try { resetDay(); assert.equal(sendDailyNotice({ at: new Date('2026-12-22T10:00:00Z') }).skipped, 'off'); } finally { config.alerts.dailyNotice = true; }
});

test('dashboard shows today\'s message and the best awoof data as slides', async () => {
  const { dashboardHighlights } = await import('../src/highlights.js');
  run(`INSERT OR REPLACE INTO plans (id, network, type, size, price_kobo, validity, active) VALUES ('t_aw1', 'Glo', 'Awoof', '1GB', 25000, '1 day', 1)`);
  try {
    const slides = dashboardHighlights({ id: 'nobody' });
    assert.equal(slides[0].kind, 'today');
    assert.ok(slides[0].title && slides[0].link);
    const aw = slides.find(s => s.kind === 'awoof');
    assert.ok(aw, 'awoof slide present');
    assert.match(aw.body, /Glo 1GB ₦250/);
    assert.match(aw.link, /^app\/data\?net=[A-Za-z0-9]+&tab=awoof$/, 'opens the Awoof tab, not HOT');
    assert.ok(slides.length <= 6);
  } finally { run(`DELETE FROM plans WHERE id = 't_aw1'`); }
});
