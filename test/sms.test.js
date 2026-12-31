// Bulk SMS: price by pages × numbers, scam and sender-name checks, refunds, daily limits, sender approvals,
// and the BulkSMSNigeria client (with a fake fetch: tests never reach the real account).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-sms-'));
Object.assign(process.env, {
  VTU_PROVIDER: 'mock', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '', PAYSTACK_SECRET_KEY: '', BULKSMS_API_TOKEN: '', SMS_DEFAULT_SENDER: 'MasterVTU',
  DB_FILE: path.join(tmp, 's.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'owner@sms.test', BACKUP_KEEP: '0', SMS_PRICE: '7.5', SMS_COST: '6.98',
  REQUIRE_EMAIL_VERIFICATION: 'true', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '', TELEGRAM_BOT_TOKEN: '',
  WELCOME_BONUS: '0', REFERRAL_BONUS: '0', GEMINI_API_KEY: '', GROQ_API_KEY: '', ANTHROPIC_API_KEY: '',
});
const realLog = console.log, realErr = console.error;
console.log = (...a) => { if (!String(a[0]).includes('[mail]')) realLog(...a); };
console.error = (...a) => { if (!String(a[0]).startsWith('[purchase]')) realErr(...a); };
const { app } = await import('../server.js');
const config = (await import('../src/config.js')).default;
const { run } = await import('../src/db.js');
const sms = await import('../src/sms.js');
let server, base;
after(() => { server.close(); sms.setSmsFetch(null); console.log = realLog; console.error = realErr; try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows */ } });

function client() {
  let cookie = '';
  return async (p, { method = 'GET', body } = {}) => {
    const res = await fetch(base + p, { method, headers: { 'X-MT-Client': 'web', ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const set = res.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
    let data = null; try { data = await res.json(); } catch { /* empty */ }
    return { status: res.status, data };
  };
}
const ada = client(), owner = client();
const me = async c => (await c('/me')).data.user;
const nums = n => Array.from({ length: n }, (_, i) => '0803' + String(1000000 + i).slice(-7)).join('\n');
const send = body => ada('/purchase', { method: 'POST', body: { service: 'sms', sender: 'MasterVTU', numbers: '08031234567, 08051234567', message: 'Church meeting holds on Sunday by 4pm. God bless.', pin: '2580', ...body } });

before(async () => {
  await new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api`; r(); }); });
  for (const [c, name, email, phone] of [[owner, 'Shop Owner', 'owner@sms.test', '08011111111'], [ada, 'Ada Okafor', 'ada@sms.test', '08031234567']]) {
    const s = await c('/auth/signup', { method: 'POST', body: { name, email, phone, password: 'Secret123!', agree: true } });
    await c('/auth/verify', { method: 'POST', body: { code: s.data.verification.devCode } });
    await c('/me/pin', { method: 'POST', body: { pin: '2580' } });
  }
  await ada('/wallet/fund', { method: 'POST', body: { amount: '10000' } });
});

test('message text: smart quotes, accents and emoji are cleaned; pages are 160 then 153 characters', () => {
  assert.equal(sms.cleanMessage('“Hello” – Ọjọ́ Ẹtì 😀 ₦500…'), '"Hello" - Ojo Eti N500...');
  assert.equal(sms.smsPages('a'.repeat(160)), 1);
  assert.equal(sms.smsPages('a'.repeat(161)), 2);
  assert.equal(sms.smsPages('a'.repeat(306)), 2);
  assert.equal(sms.smsPages('a'.repeat(307)), 3);
  assert.equal(sms.smsLength('[x]'), 5, 'brackets count double');
});

test('scam messages and fake sender names are refused', () => {
  for (const m of ['Send your BVN to claim', 'Your account has been blocked, call us', 'Reply with your OTP', 'Win now: bit.ly/abc', 'Enter your ATM card number']) {
    assert.throws(() => sms.checkMessage(m), { field: 'message' }, m);
  }
  assert.ok(sms.checkMessage('Church meeting holds on Sunday by 4pm.'));
  assert.ok(sms.checkMessage('Our office line will be closed on Sunday. Block B, room 4.'), 'normal notices are fine');
  assert.throws(() => sms.checkMessage('Your SIM has been barred, call 0803...'), { field: 'message' });
  for (const s of ['GTBank', 'MTN NG', 'Opay', 'CBN', 'Master VTU', 'ab', '12345', 'TooLongName1', 'bad-name!']) {
    assert.throws(() => sms.checkSender(s), { field: 'sender' }, s);
  }
  assert.equal(sms.checkSender('MyShop 2'), 'MyShop 2');
});

test('the page shows the price, the shop sender name and today’s limit', async () => {
  const r = await ada('/sms');
  assert.equal(r.status, 200);
  assert.equal(r.data.ready, true);
  assert.equal(r.data.mode, 'demo');
  assert.equal(r.data.price, 7.5);
  assert.deepEqual(r.data.senders, ['MasterVTU']);
  assert.equal(r.data.dailyLeft, sms.SMS_DAILY_NEW, 'new accounts get the small daily limit');
});

test('sending charges pages × numbers × price, records the message, and pays no cashback', async () => {
  const w = (await me(ada)).wallet;
  const r = await send({ message: 'x'.repeat(200) }); // 2 pages
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.transaction.status, 'success');
  assert.equal(r.data.transaction.total, 2 * 2 * 7.5);
  assert.equal((await me(ada)).wallet, w - 30);
  assert.equal((await me(ada)).rewards, 0);
  const page = (await ada('/sms')).data;
  assert.equal(page.history[0].recipients, 2);
  assert.equal(page.history[0].pages, 2);
  assert.equal(page.dailyLeft, sms.SMS_DAILY_NEW - 2);
  const rep = await ada('/sms/report/' + page.history[0].ref);
  assert.deepEqual(rep.data.report.summary, { total: 2, delivered: 2, pending: 0, failed: 0 });
});

test('bad input is refused before any money moves', async () => {
  const w = (await me(ada)).wallet;
  assert.equal((await send({ sender: 'GTBank' })).data.field, 'sender', 'only your own sender names');
  assert.equal((await send({ numbers: '0803123, 12345' })).data.field, 'numbers');
  assert.equal((await send({ numbers: '' })).data.field, 'numbers');
  assert.equal((await send({ message: 'Send your BVN now' })).data.field, 'message');
  assert.equal((await send({ message: 'y'.repeat(153 * 6 + 1) })).data.field, 'message');
  assert.equal((await send({ numbers: nums(sms.SMS_DAILY_NEW) })).data.field, 'numbers', 'over the new-account daily limit');
  assert.equal((await me(ada)).wallet, w);
});

test('a rejected message is refunded; an unanswered one waits for an admin and is not auto-refunded', async () => {
  const w = (await me(ada)).wallet;
  const f = await send({ message: 'FAILTEST hello' });
  assert.equal(f.status, 502);
  assert.equal(f.data.transaction.status, 'failed');
  assert.equal((await me(ada)).wallet, w);
  const p = await send({ message: 'SLOWTEST hello' });
  assert.equal(p.status, 202);
  assert.equal(p.data.transaction.status, 'pending');
  const { checkPendingOrders } = await import('../src/pending.js');
  run(`UPDATE transactions SET created_at = ? WHERE ref = ?`, new Date(Date.now() - 3600_000).toISOString(), p.data.transaction.ref);
  await checkPendingOrders();
  const t = (await ada('/transactions?limit=5')).data.transactions.find(x => x.ref === p.data.transaction.ref);
  assert.equal(t.status, 'pending', 'the pending checker leaves SMS alone');
});

test('customers ask for a sender name; the admin approves it and then it can be used', async () => {
  assert.equal((await ada('/sms/senders', { method: 'POST', body: { sender: 'Zenith', purpose: 'Customer updates for my shop' } })).data.field, 'sender');
  assert.equal((await ada('/sms/senders', { method: 'POST', body: { sender: 'ADASHOP', purpose: 'short' } })).data.field, 'purpose');
  const r = await ada('/sms/senders', { method: 'POST', body: { sender: 'ADASHOP', purpose: 'Price updates for my shop customers' } });
  assert.equal(r.status, 201);
  assert.equal(r.data.request.status, 'pending');
  assert.equal((await ada('/sms/senders', { method: 'POST', body: { sender: 'adashop', purpose: 'Price updates for my shop customers' } })).status, 400, 'no duplicates');
  assert.equal((await send({ sender: 'GTBank' })).data.field, 'sender', 'bank names are never allowed, approved or typed');

  assert.equal((await ada('/admin/sms')).status, 403, 'customers can’t see the admin list');
  assert.equal((await owner('/admin/sms')).status, 403, 'admin panel must be unlocked');
  const start = await owner('/admin-auth/start', { method: 'POST', body: { password: 'Secret123!' } });
  await owner('/admin-auth/confirm', { method: 'POST', body: { code: start.data.devCode } });
  const list = await owner('/admin/sms');
  assert.equal(list.status, 200);
  assert.equal(list.data.counts.pending, 1);
  const id = list.data.senders[0].id;
  assert.equal((await owner(`/admin/sms/senders/${id}/reject`, { method: 'POST', body: {} })).data.field, 'note');
  assert.equal((await owner(`/admin/sms/senders/${id}/approve`, { method: 'POST', body: {} })).status, 200);
  assert.equal((await owner(`/admin/sms/senders/${id}/approve`, { method: 'POST', body: {} })).status, 409);
  assert.deepEqual((await ada('/sms')).data.senders, ['MasterVTU', 'ADASHOP']);
  assert.equal((await send({ sender: 'ADASHOP' })).status, 200);
});

test('turned off in Admin › Services means no sending', async () => {
  config.services.sms = false;
  assert.equal((await ada('/sms')).data.ready, false);
  assert.equal((await send({})).status, 503);
  config.services.sms = true;
});

test('BulkSMSNigeria client: sends in international format, and reads success, errors and delivery reports', async () => {
  config.sms.token = 'test-token';
  const calls = [];
  const reply = (status, body) => ({ status, text: async () => JSON.stringify(body) });
  let next = () => reply(200, { status: 'success', code: 'BSNG-0000', data: { message_id: 'abc123', cost: 13.96, page_count: 1 } });
  sms.setSmsFetch(async (url, opts) => { calls.push({ url, opts }); return next(url); });
  try {
    const r = await sms.sendSms({ sender: 'MasterVTU', numbers: ['08031234567', '09012345678'], message: 'Hi', ref: 'MT1' });
    assert.deepEqual(r, { messageId: 'abc123', cost: 13.96, via: 'bulksmsnigeria' });
    const body = JSON.parse(calls[0].opts.body);
    assert.equal(calls[0].url, 'https://www.bulksmsnigeria.com/api/v2/sms');
    assert.equal(calls[0].opts.headers.Authorization, 'Bearer test-token');
    assert.deepEqual(body, { from: 'MasterVTU', to: '2348031234567,2349012345678', body: 'Hi', gateway: 'direct-refund', customer_reference: 'MT1' });

    for (const [status, definite] of [[401, true], [402, true], [403, true], [422, true], [409, true], [429, false], [500, false], [503, false]]) {
      next = () => reply(status, { status: 'error', code: 'BSNG-X', error: { message: 'nope' } });
      await assert.rejects(sms.sendSms({ sender: 'MasterVTU', numbers: ['08031234567'], message: 'Hi', ref: 'MT2' }), e => e.definite === definite, String(status));
    }
    next = () => { throw new Error('socket hang up'); };
    await assert.rejects(sms.sendSms({ sender: 'MasterVTU', numbers: ['08031234567'], message: 'Hi', ref: 'MT3' }), e => e.definite === false);

    next = () => reply(200, { status: 'success', data: { reports: [{ recipient: '2348031234567', delivery_status: 'delivrd' }, { recipient: '2349012345678', delivery_status: 'undeliv' }], pagination: { last_page: 1 } } });
    const rep = await sms.deliveryReport({ message_id: 'abc123', numbers: JSON.stringify(['08031234567', '09012345678', '07011112222']) });
    assert.deepEqual(rep.summary, { total: 3, delivered: 1, pending: 1, failed: 1 });

    next = () => reply(200, { data: { status: 'success' }, balance: { total_balance: 9884.24 } });
    assert.equal(await sms.smsBalance(), 9884.24);
    config.sms.sandbox = true;
    await sms.smsBalance();
    assert.equal(calls.at(-1).url, 'https://www.bulksmsnigeria.com/api/sandbox/v2/balance');
  } finally { config.sms.token = ''; config.sms.sandbox = false; sms.setSmsFetch(null); }
  await assert.rejects(() => { config.sms.token = 'real'; return sms.smsBalance().finally(() => { config.sms.token = ''; }); }, /tests must never call/);
});

test('BulkSMSNigeria: numbers it couldn’t deliver are refunded once every number has a final state', async () => {
  config.sms.token = 'test-token';
  const reply = (status, body) => ({ status, text: async () => JSON.stringify(body) });
  let reports = [];
  sms.setSmsFetch(async url => (String(url).includes('/delivery-reports')
    ? reply(200, { status: 'success', data: { reports, pagination: { last_page: 1 } } })
    : reply(200, { status: 'success', code: 'BSNG-0000', data: { message_id: 'bsn-777', cost: 13.96 } })));
  try {
    const r = await send({ numbers: '08031234567, 08051234567' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const ref = r.data.transaction.ref;
    const { get } = await import('../src/db.js');
    assert.equal(get('SELECT supplier FROM sms_messages WHERE ref = ?', ref).supplier, 'bulksmsnigeria');
    const w = (await me(ada)).wallet;
    reports = [{ recipient: '2348031234567', delivery_status: 'delivrd' }];
    await sms.checkSmsMessages({ force: true });
    assert.equal((await me(ada)).wallet, w, 'one number still on its way: wait');
    reports.push({ recipient: '2348051234567', delivery_status: 'undeliv' });
    await sms.checkSmsMessages({ force: true });
    assert.equal((await me(ada)).wallet - w, 7.5, 'the undelivered number refunded');
    await sms.checkSmsMessages({ force: true });
    assert.equal((await me(ada)).wallet - w, 7.5, 'only once');
  } finally { config.sms.token = ''; sms.setSmsFetch(null); }
});

test('phone groups, templates and drafts: saved per customer, checked, editable and private', async () => {
  const g = await ada('/sms/saved', { method: 'POST', body: { kind: 'group', name: 'Choir', numbers: '08031234567, 0805 123 4567\n08031234567' } });
  assert.equal(g.status, 201);
  assert.deepEqual(g.data.item.numbers, ['08031234567', '08051234567'], 'cleaned and de-duplicated');
  assert.equal((await ada('/sms/saved', { method: 'POST', body: { kind: 'group', name: 'Bad', numbers: '123' } })).data.field, 'numbers');
  assert.equal((await ada('/sms/saved', { method: 'POST', body: { kind: 'group', name: 'X', numbers: '08031234567' } })).data.field, 'name');
  assert.equal((await ada('/sms/saved', { method: 'POST', body: { kind: 'group', name: 'Big', numbers: nums(sms.SMS_MAX_NUMBERS + 1) } })).data.field, 'numbers');
  const t = await ada('/sms/saved', { method: 'POST', body: { kind: 'template', name: 'Sunday', body: 'Service starts by 8am – see you! 🙏' } });
  assert.equal(t.data.item.body, 'Service starts by 8am - see you!');
  const dr = await ada('/sms/saved', { method: 'POST', body: { kind: 'draft', sender: 'MasterVTU', numbers: '08031234567', body: 'Half-written note' } });
  assert.equal(dr.status, 201);
  assert.equal(dr.data.item.name, 'Half-written note');
  const up = await ada('/sms/saved/' + g.data.item.id, { method: 'PUT', body: { name: 'Choir members', numbers: '08031234567' } });
  assert.equal(up.data.item.name, 'Choir members');
  assert.equal(up.data.item.numbers.length, 1);
  assert.equal((await ada('/sms/saved?kind=group')).data.items.length, 1);
  assert.equal((await ada('/sms/saved?kind=nope')).status, 400);
  // another customer can't see, change or delete them
  assert.equal((await owner('/sms/saved?kind=group')).data.items.length, 0);
  assert.equal((await owner('/sms/saved/' + g.data.item.id, { method: 'PUT', body: { name: 'Hacked', numbers: '08031234567' } })).status, 404);
  await owner('/sms/saved/' + g.data.item.id, { method: 'DELETE' });
  assert.equal((await ada('/sms/saved?kind=group')).data.items.length, 1);
  const page = (await ada('/sms')).data;
  assert.deepEqual(page.counts, { group: 1, template: 1, draft: 1 });
  await ada('/sms/saved/' + dr.data.item.id, { method: 'DELETE' });
  assert.equal((await ada('/sms')).data.counts.draft, 0);
});

test('dashboard figures and full history count sent messages, not refunded ones', async () => {
  const page = (await ada('/sms')).data;
  const h = (await ada('/sms/history?page=1')).data;
  const sent = h.messages.filter(m => m.status !== 'failed');
  assert.equal(page.month.messages, sent.length);
  assert.equal(page.month.numbers, sent.reduce((n, m) => n + m.recipients, 0));
  assert.equal(page.month.spent, sent.reduce((n, m) => n + m.total, 0));
  assert.equal(page.month.allTime, sent.length);
  assert.equal(h.more, false);
});

test('customers can type their own sender name (checked), or leave it empty for the shop name', async () => {
  const r = await send({ sender: 'Grace Hub' });
  assert.equal(r.status, 200);
  assert.equal(r.data.transaction.fields.find(([k]) => k === 'Sender name')[1], 'Grace Hub');
  assert.equal((await send({ sender: 'AB' })).data.field, 'sender', 'too short');
  assert.equal((await send({ sender: 'MTN Promo' })).data.field, 'sender', 'network names are refused');
  const e = await send({ sender: '' });
  assert.equal(e.status, 200);
  assert.equal(e.data.transaction.fields.find(([k]) => k === 'Sender name')[1], 'MasterVTU');
});

test('Bigisub: a message it fails at once is refunded; numbers it fails later are refunded by the checker', async () => {
  const { setBigisubFetch } = await import('../src/providers/bigisub.js');
  const ok = (data) => ({ ok: true, status: 200, text: async () => JSON.stringify({ success: true, data }) });
  const jobs = {
    J1: { status: 'failed', recipients: [{ number: '08031234567', status: 'failed', error: 'Insufficient SMS credits in account' }, { number: '08051234567', status: 'failed', error: 'Insufficient SMS credits in account' }] },
    J2: { status: 'processing', recipients: [{ number: '08031234567', status: 'pending' }, { number: '08051234567', status: 'pending' }] },
  };
  let next = 'J1';
  setBigisubFetch(async (url, opt) => {
    if (url.endsWith('/sms/send/')) return ok({ job_id: next, status: jobs[next].status, sent_count: 0, total_cost: 13 });
    const id = /job\/([^/]+)\/status/.exec(url)?.[1];
    return ok({ job_id: id, ...jobs[id] });
  });
  config.bigisub.key = 'test-key';
  try {
    assert.equal(sms.smsVia(), 'bigisub');
    const w = (await me(ada)).wallet;
    const f = await send({});
    assert.equal(f.status, 502);
    assert.equal(f.data.transaction.status, 'failed');
    assert.equal((await me(ada)).wallet, w, 'refunded at once');

    next = 'J2';
    const p = await send({});
    assert.equal(p.status, 200);
    const paid = p.data.transaction.total;
    assert.equal(await sms.checkSmsMessages({ force: true }), 0, 'still sending: nothing settled');
    jobs.J2.recipients = [{ number: '08031234567', status: 'sent' }, { number: '08051234567', status: 'failed', error: 'Insufficient SMS credits in account' }];
    assert.equal(await sms.checkSmsMessages({ force: true }), 1);
    assert.equal((await me(ada)).wallet, Math.round((w - paid / 2) * 100) / 100, 'half refunded: one of two numbers failed');
    assert.equal(await sms.checkSmsMessages({ force: true }), 0, 'settled once');
  } finally { config.bigisub.key = ''; setBigisubFetch(null); }
});

test('built-in object names sent as values are refused cleanly, never a server error', async () => {
  for (const service of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
    const r = await send({ service });
    assert.equal(r.status, 400, `${service}: ${JSON.stringify(r.data)}`);
  }
  const r = await ada('/purchase', { method: 'POST', body: { service: 'cable', provider: 'constructor', package: 'x', pin: '2580' } });
  assert.equal(r.status, 400);
});

test('Gsubz (₦5 a page) sends first; numbers it couldn’t send to are refunded; a message it refuses goes through BulkSMSNigeria', async () => {
  const { setGsubzFetch } = await import('../src/providers/gsubz.js');
  const { get } = await import('../src/db.js');
  const { performPurchase } = await import('../src/routes/services.js');
  const { getUser } = await import('../src/ledger.js');
  const u = get('SELECT id FROM users WHERE email = ?', 'ada@sms.test');
  // Straight in (the purchase route allows 20 a minute, and this file buys a lot).
  const buy = () => performPurchase(getUser(u.id), { service: 'sms', sender: 'MasterVTU', numbers: '08031234567, 08051234567', message: 'Church meeting holds on Sunday by 4pm. God bless.' }, { pinChecked: true }).then(x => ({ status: x.status, data: x.body }), e => ({ status: e.status, data: { error: e.message } }));
  const reply = (status, body) => ({ status, text: async () => JSON.stringify(body) });
  let gs = null; const gsCalls = [], bsCalls = [];
  setGsubzFetch(async (url, opts) => { gsCalls.push({ url, body: String(opts.body) }); return reply(...gs); });
  sms.setSmsFetch(async url => { bsCalls.push(url); return reply(200, { status: 'success', code: 'BSNG-0000', data: { message_id: 'bsn-9', cost: 13.96 } }); });
  config.gsubz.key = 'test-gsubz'; config.gsubz.sms = true; config.sms.token = 'test-token';
  try {
    assert.equal(sms.smsVia(), 'gsubz');
    // 1) Sent by Gsubz; it couldn't send to 1 of the 2 numbers.
    gs = [200, { status: 'successful', transactionID: 'GS-1', amount: 10, amountPaid: 10, recipients: 2, sent: 1, failed: 1, skipped: 0, pages: 1 }];
    const w0 = (await me(ada)).wallet;
    const r = await buy();
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const ref = r.data.transaction.ref;
    const sent = new URLSearchParams(gsCalls.at(-1).body);
    assert.match(gsCalls.at(-1).url, /\/api\/sms\/$/);
    assert.deepEqual([sent.get('from'), sent.get('to'), sent.get('requestID')], ['MasterVTU', '08031234567,08051234567', ref.slice(0, 32)]);
    const row = get('SELECT supplier, failed_count, message_id FROM sms_messages WHERE ref = ?', ref);
    assert.deepEqual([row.supplier, row.failed_count, row.message_id], ['gsubz', 1, 'GS-1']);
    assert.equal(get('SELECT cost_kobo FROM transactions WHERE ref = ?', ref).cost_kobo, 1000, 'Gsubz’s real charge recorded');
    const rep = (await ada('/sms/report/' + ref)).data.report;
    assert.deepEqual(rep.summary, { total: 2, delivered: 1, pending: 0, failed: 1 });
    await sms.checkSmsMessages({ force: true });
    assert.equal((await me(ada)).wallet, w0 - 15 + 7.5, 'the number Gsubz couldn’t send to is refunded');
    await sms.checkSmsMessages({ force: true });
    assert.equal((await me(ada)).wallet, w0 - 7.5, 'only once');
    // 2) Gsubz refuses the wording: BulkSMSNigeria sends it, the customer just sees it sent.
    gs = [206, { status: 'failed', description: 'MESSAGE_CONTENT_BLOCKED', api_response: 'This message can’t be sent.' }];
    const b0 = bsCalls.length;
    const r2 = await buy();
    assert.equal(r2.status, 200, JSON.stringify(r2.data));
    assert.equal(bsCalls.length, b0 + 1);
    assert.equal(get('SELECT supplier FROM sms_messages WHERE ref = ?', r2.data.transaction.ref).supplier, 'bulksmsnigeria');
    // 3) No clear answer from Gsubz: never sent a second time elsewhere (it may have gone out).
    gs = [500, { message: 'Server error' }];
    const b1 = bsCalls.length;
    const r3 = await buy();
    assert.equal(bsCalls.length, b1, 'not sent twice');
    assert.notEqual(r3.data?.transaction?.status, 'success');
  } finally { config.gsubz.key = ''; config.gsubz.sms = false; config.sms.token = ''; setGsubzFetch(null); sms.setSmsFetch(null); }
});
