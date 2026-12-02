// Help & support requests, customer email receipts, and owner alerts (low balance, daily summary).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-support-'));
Object.assign(process.env, {
  VTU_PROVIDER: 'mock', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '', PAYSTACK_SECRET_KEY: '', // tests never use the real VTU provider
  DB_FILE: path.join(tmp, 's.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'owner@sup.test', BACKUP_KEEP: '0',
  REQUIRE_EMAIL_VERIFICATION: 'true', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '',
  WELCOME_BONUS: '0', REFERRAL_BONUS: '0', GEMINI_API_KEY: '', GROQ_API_KEY: '', ANTHROPIC_API_KEY: '',
  ALERT_LOW_BALANCE: '5000', DAILY_REPORT: 'true', EMAIL_RECEIPTS: 'true',
});
// Capture the emails (the console mail provider prints them).
const mails = [];
const realLog = console.log;
console.log = (...a) => { const t = a.join(' '); if (t.includes('[mail]')) { const to = /To: (\S+)/.exec(t)?.[1], subject = /Subject: (.*)/.exec(t)?.[1]; mails.push({ to, subject, text: t }); } else realLog(...a); };

const { app } = await import('../server.js');
const config = (await import('../src/config.js')).default;
const provider = (await import('../src/providers/index.js')).default;
const { checkProviderBalance, sendDailyReport } = await import('../src/alerts.js');
let server, base;
after(() => { server.close(); console.log = realLog; try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows */ } });

function client() {
  let cookie = '';
  return async (p, { method = 'GET', body } = {}) => {
    const res = await fetch(base + p, {
      method,
      headers: { 'X-MT-Client': 'web', ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    let data = null; try { data = await res.json(); } catch { /* empty */ }
    return { status: res.status, data };
  };
}
async function verifiedUser(c, name, email, phone, fund = 0) {
  const s = await c('/auth/signup', { method: 'POST', body: { name, email, phone, password: 'Secret123!', agree: true } });
  await c('/auth/verify', { method: 'POST', body: { code: s.data.verification.devCode } });
  await c('/me/pin', { method: 'POST', body: { pin: '2580' } });
  if (fund) await c('/wallet/fund', { method: 'POST', body: { amount: String(fund) } });
  return s.data.user;
}
const settle = () => new Promise(r => setTimeout(r, 50)); // emails are sent in the background

const owner = client(), ada = client(), bola = client();
let plan;
before(async () => {
  await new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api`; r(); }); });
  await verifiedUser(owner, 'Shop Owner', 'owner@sup.test', '08011111111');
  await verifiedUser(ada, 'Ada Okafor', 'ada@sup.test', '08031234567', 20000);
  await verifiedUser(bola, 'Bola Ade', 'bola@sup.test', '08051234567', 5000);
  plan = (await ada('/catalog')).data.plans.find(p => p.network === 'MTN' && p.size === '1GB' && p.type === 'SME');
  const s = await owner('/admin-auth/start', { method: 'POST', body: { password: 'Secret123!' } });
  await owner('/admin-auth/confirm', { method: 'POST', body: { code: s.data.devCode } });
});

test('receipts: a successful purchase emails the customer; customers can switch receipts off', async () => {
  mails.length = 0;
  const r = await ada('/purchase', { method: 'POST', body: { service: 'data', planId: plan.id, phone: '08031234567', pin: '2580' } });
  assert.equal(r.status, 200);
  await settle();
  const m = mails.find(x => x.to === 'ada@sup.test' && /^Receipt:/.test(x.subject));
  assert.ok(m, 'receipt sent');
  assert.match(m.text, new RegExp(r.data.transaction.ref), 'receipt has the reference');

  assert.equal((await ada('/me/preferences', { method: 'PATCH', body: { emailReceipts: 'no' } })).status, 400);
  const off = await ada('/me/preferences', { method: 'PATCH', body: { emailReceipts: false } });
  assert.equal(off.data.user.emailReceipts, false);
  mails.length = 0;
  await ada('/purchase', { method: 'POST', body: { service: 'data', planId: plan.id, phone: '08031234567', pin: '2580' } });
  await settle();
  assert.equal(mails.filter(x => x.to === 'ada@sup.test').length, 0, 'no receipt when switched off');

  mails.length = 0;
  config.mockFailureRate = 1;
  await bola('/purchase', { method: 'POST', body: { service: 'data', planId: plan.id, phone: '08051234567', pin: '2580' } });
  config.mockFailureRate = 0;
  await settle();
  assert.equal(mails.filter(x => /^Receipt:/.test(x.subject || '')).length, 0, 'no receipt for a failed order');
});

test('support: customers report problems (optionally about their own order); the owner is emailed', async () => {
  const txn = (await ada('/transactions')).data.transactions.find(t => t.service === 'data');
  mails.length = 0;
  assert.equal((await ada('/support', { method: 'POST', body: { topic: 'nope', message: 'Something broke here' } })).data.field, 'topic');
  assert.equal((await ada('/support', { method: 'POST', body: { topic: 'order', message: 'short' } })).data.field, 'message');
  assert.equal((await bola('/support', { method: 'POST', body: { topic: 'order', message: 'Not my order but trying', txnId: txn.id } })).status, 404, 'only your own transactions');
  const r = await ada('/support', { method: 'POST', body: { topic: 'order', message: 'My data has not arrived after 30 minutes.', txnId: txn.id } });
  assert.equal(r.status, 201);
  assert.equal(r.data.ticket.status, 'open');
  assert.equal(r.data.ticket.txn.ref, txn.ref);
  await settle();
  assert.ok(mails.find(x => x.to === 'owner@sup.test' && x.subject.includes(r.data.ticket.ref)), 'owner emailed');
  const mine = (await ada('/support')).data.tickets;
  assert.equal(mine.length, 1);
  assert.equal((await bola('/support')).data.tickets.length, 0, 'customers only see their own');
  assert.equal((await fetch(base + '/support', { headers: { 'X-MT-Client': 'web' } })).status, 401, 'login required');
});

test('support: admins see open requests, reply (customer emailed), and can reopen; customers cannot use admin routes', async () => {
  assert.equal((await ada('/admin/support')).status, 403);
  const list = await owner('/admin/support?status=open');
  assert.equal(list.data.counts.open, 1);
  const k = list.data.tickets[0];
  assert.equal(k.userEmail, 'ada@sup.test');
  assert.equal((await owner('/admin/overview')).data.openTickets, 1);
  mails.length = 0;
  assert.equal((await owner(`/admin/support/${k.id}/reply`, { method: 'POST', body: { reply: '' } })).status, 400);
  const r = await owner(`/admin/support/${k.id}/reply`, { method: 'POST', body: { reply: 'Sorry! We checked with the network and resent it.', close: true } });
  assert.equal(r.data.ticket.status, 'closed');
  await settle();
  assert.ok(mails.find(x => x.to === 'ada@sup.test' && x.subject.includes(k.ref)), 'customer emailed the reply');
  assert.equal((await ada('/support')).data.tickets[0].reply, 'Sorry! We checked with the network and resent it.');
  const re = await owner(`/admin/support/${k.id}/reply`, { method: 'POST', body: { reopen: true } });
  assert.equal(re.data.ticket.status, 'open');
});

test('support: at most 5 open requests per customer', async () => {
  for (let i = 0; i < 5; i++) await bola('/support', { method: 'POST', body: { topic: 'other', message: `Question number ${i} about the app` } });
  assert.equal((await bola('/support', { method: 'POST', body: { topic: 'other', message: 'One request too many here' } })).data.code, 'TOO_MANY');
});

test('alerts: low provider balance emails the owner, at most every 6 hours; daily summary is emailed once a day', async () => {
  provider.balance = async () => 3200; // pretend ClubKonnect wallet balance
  mails.length = 0;
  const a = await checkProviderBalance();
  assert.deepEqual([a.low, a.alerted, a.balance], [true, true, 3200]);
  assert.ok(mails.find(x => x.to === 'owner@sup.test' && /Low .* balance/.test(x.subject)));
  const again = await checkProviderBalance();
  assert.equal(again.alerted, false, 'no repeat within 6 hours');
  provider.balance = async () => 90000;
  assert.equal((await checkProviderBalance()).low, false);
  provider.balance = async () => 1000;
  assert.equal((await checkProviderBalance()).alerted, true, 'topped up, then low again: alert straight away');
  delete provider.balance;

  mails.length = 0;
  const t = await owner('/admin/alerts/test', { method: 'POST', body: { what: 'report' } });
  assert.equal(t.data.result.sent, true);
  assert.ok(mails.find(x => x.to === 'owner@sup.test' && /daily summary/.test(x.subject)));
  assert.equal((await ada('/admin/alerts/test', { method: 'POST', body: { what: 'report' } })).status, 403);
  assert.equal((await sendDailyReport()).sent !== undefined, true);
});

test('alerts: admins change the alert settings; bad values are refused', async () => {
  assert.equal((await owner('/admin/settings', { method: 'PATCH', body: { alerts: { lowBalance: -5 } } })).status, 400);
  assert.equal((await owner('/admin/settings', { method: 'PATCH', body: { alerts: { foo: 1 } } })).status, 400);
  assert.equal((await owner('/admin/settings', { method: 'PATCH', body: { alerts: { lowBalance: 10000, dailyReport: false, receipts: false } } })).status, 200);
  const al = (await owner('/admin/settings')).data.settings.alerts;
  assert.deepEqual([al.lowBalance, al.dailyReport, al.receipts], [10000, false, false]);
  assert.equal((await owner('/admin/settings', { method: 'PATCH', body: { alerts: { priceGuard: 'sometimes' } } })).status, 400);
  assert.equal((await owner('/admin/settings', { method: 'PATCH', body: { alerts: { priceGuard: 'alert', priceMinProfit: 15, emailBackup: false } } })).status, 200);
  const al2 = (await owner('/admin/settings')).data.settings.alerts;
  assert.deepEqual([al2.priceGuard, al2.priceMinProfit, al2.emailBackup], ['alert', 15, false]);
  mails.length = 0;
  await bola('/purchase', { method: 'POST', body: { service: 'data', planId: plan.id, phone: '08051234567', pin: '2580' } });
  await settle();
  assert.equal(mails.filter(x => /^Receipt:/.test(x.subject || '')).length, 0, 'receipts switched off store-wide');
});

test('account emails: refunds, wallet changes and security notices are sent (security ones even when updates are off)', async () => {
  await owner('/admin/settings', { method: 'PATCH', body: { alerts: { receipts: true } } });
  await bola('/me/preferences', { method: 'PATCH', body: { emailReceipts: true } });
  mails.length = 0;
  config.mockFailureRate = 1;
  await bola('/purchase', { method: 'POST', body: { service: 'data', planId: plan.id, phone: '08051234567', pin: '2580' } });
  config.mockFailureRate = 0;
  await settle();
  assert.ok(mails.find(x => x.to === 'bola@sup.test' && /^Refunded:/.test(x.subject)), 'refund email');

  const bolaId = (await bola('/me')).data.user.id;
  mails.length = 0;
  await owner(`/admin/users/${bolaId}/wallet`, { method: 'POST', body: { direction: 'credit', amount: '500', note: 'Goodwill' } });
  await settle();
  assert.ok(mails.find(x => x.to === 'bola@sup.test' && /wallet was credited/.test(x.subject)), 'wallet adjustment email');

  await bola('/me/preferences', { method: 'PATCH', body: { emailReceipts: false } });
  mails.length = 0;
  await bola('/me/password', { method: 'POST', body: { current: 'Secret123!', next: 'Secret456!' } });
  await bola('/me/pin', { method: 'POST', body: { pin: '1357', current: 'Secret456!' } });
  await owner(`/admin/users/${bolaId}/wallet`, { method: 'POST', body: { direction: 'credit', amount: '100', note: 'Test' } });
  await settle();
  assert.ok(mails.find(x => x.to === 'bola@sup.test' && /password was changed/.test(x.subject)), 'password alert always sent');
  assert.ok(mails.find(x => x.to === 'bola@sup.test' && /PIN was changed/.test(x.subject)), 'PIN alert always sent');
  assert.equal(mails.filter(x => /wallet was credited/.test(x.subject || '')).length, 0, 'updates respect the off switch');
});
