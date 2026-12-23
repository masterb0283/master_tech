// Bulk SMS through Termii: used for sender names Termii has approved, sent in batches of 100, failed numbers refunded,
// a low Termii balance refunded at once. Termii is always faked: tests never reach the real account.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-termii-'));
Object.assign(process.env, {
  VTU_PROVIDER: 'mock', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '', PAYSTACK_SECRET_KEY: '', BULKSMS_API_TOKEN: '', BIGISUB_API_KEY: '',
  TERMII_API_KEY: 'tl_test_key', TERMII_BASE_URL: 'https://termii.test', TERMII_CHANNEL: '', SMS_PROVIDER: '', SMS_DEFAULT_SENDER: 'MasterVTU',
  DB_FILE: path.join(tmp, 't.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'owner@termii.test', BACKUP_KEEP: '0', SMS_PRICE: '7.5', SMS_COST: '5',
  REQUIRE_EMAIL_VERIFICATION: 'true', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '', TELEGRAM_BOT_TOKEN: '',
  WELCOME_BONUS: '0', REFERRAL_BONUS: '0', GEMINI_API_KEY: '', GROQ_API_KEY: '', ANTHROPIC_API_KEY: '',
});
const realLog = console.log, realErr = console.error;
console.log = (...a) => { if (!String(a[0]).includes('[mail]')) realLog(...a); };
console.error = (...a) => { if (!/^\[(purchase|sms|termii)/.test(String(a[0]))) realErr(...a); };
const { app } = await import('../server.js');
const { get, run } = await import('../src/db.js');
const sms = await import('../src/sms.js');
const termii = await import('../src/providers/termii.js');
let server, base;
after(() => { server.close(); termii.setTermiiFetch(null); console.log = realLog; console.error = realErr; try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows */ } });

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
const wallet = async () => (await ada('/me')).data.user.wallet;
const nums = n => Array.from({ length: n }, (_, i) => '0803' + String(1000000 + i).slice(-7));

// The fake Termii: records calls; `mode` decides the answer.
let calls = [], mode = 'ok', inbox = {};
const reply = (status, body) => ({ status, text: async () => JSON.stringify(body) });
termii.setTermiiFetch(async (url, opt) => {
  const u = new URL(url), body = opt.body ? JSON.parse(opt.body) : null;
  calls.push({ path: u.pathname, query: Object.fromEntries(u.searchParams), body });
  if (u.pathname === '/api/sender-id') return reply(200, { content: [{ sender_id: 'MasterVTU', status: 'active' }, { sender_id: 'Pending1', status: 'pending' }], last: true });
  if (u.pathname === '/api/get-balance') return reply(200, { balance: 1234.5, currency: 'NGN' });
  if (u.pathname === '/api/sms/send/bulk') {
    if (mode === 'broke') return reply(400, { message: 'Insufficient balance' });
    if (mode === 'second-fails' && calls.filter(c => c.path === '/api/sms/send/bulk').length > 1) return reply(400, { message: 'Invalid Sender Id' });
    return reply(200, { code: 'ok', message_id_str: 'M' + calls.length, message: 'Successfully Sent', balance: 1000 });
  }
  if (u.pathname === '/api/sms/inbox') return reply(200, inbox[u.searchParams.get('message_id')] || []);
  return reply(404, { message: 'not found' });
});

before(async () => {
  await new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api`; r(); }); });
  const s = await ada('/auth/signup', { method: 'POST', body: { name: 'Ada Okafor', email: 'ada@termii.test', phone: '08031234567', password: 'Secret123!', agree: true } });
  await ada('/auth/verify', { method: 'POST', body: { code: s.data.verification.devCode } });
  await ada('/me/pin', { method: 'POST', body: { pin: '2580' } });
  await ada('/wallet/fund', { method: 'POST', body: { amount: '20000' } });
  run(`UPDATE users SET created_at = '2025-01-01T00:00:00.000Z' WHERE email = 'ada@termii.test'`); // past the new-account daily cap
});
const send = body => ada('/purchase', { method: 'POST', body: { service: 'sms', numbers: nums(2).join('\n'), message: 'Church meeting holds on Sunday by 4pm. God bless.', pin: '2580', ...body } });

test('only active sender names are read from Termii; Termii is off until one is approved', async () => {
  assert.equal(sms.smsVia(), null, 'no approved names yet and no other SMS company');
  assert.deepEqual(await termii.refreshTermiiSenders(), ['MasterVTU']);
  assert.equal(calls.at(-1).query.api_key, 'tl_test_key');
  assert.equal(sms.smsVia(), 'termii');
  assert.ok(termii.termiiSenderOk('mastervtu'));
  assert.equal(termii.termiiSenderOk('Pending1'), false);
  assert.equal(await termii.termiiBalance(), 1234.5);
});

test('a message goes through Termii in batches of 100, in international format, from the approved name', async () => {
  calls = []; mode = 'ok';
  const before = await wallet();
  const r = await send({ numbers: nums(150).join('\n') });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const sent = calls.filter(c => c.path === '/api/sms/send/bulk');
  assert.equal(sent.length, 2);
  assert.equal(sent[0].body.to.length, 100);
  assert.equal(sent[1].body.to.length, 50);
  assert.equal(sent[0].body.to[0], '2348031000000');
  assert.equal(sent[0].body.from, 'MasterVTU');
  assert.equal(sent[0].body.channel, 'generic');
  assert.equal(sent[0].body.api_key, 'tl_test_key');
  assert.equal(before - await wallet(), 150 * 7.5);
  const row = get('SELECT * FROM sms_messages ORDER BY created_at DESC LIMIT 1');
  assert.equal(row.supplier, 'termii');
  assert.equal(row.message_id.split(',').length, 2);
});

test('a sender name Termii hasn’t approved is refused when there is no other SMS company', async () => {
  calls = [];
  const r = await send({ sender: 'MyShop' });
  assert.equal(r.status, 400);
  assert.match(r.data.error, /isn’t approved.*MasterVTU/);
  assert.equal(calls.length, 0);
});

test('numbers the network didn’t deliver to are refunded once every number has a final state', async () => {
  mode = 'ok';
  const r = await send({ numbers: nums(4).join('\n') });
  assert.equal(r.status, 200);
  const row = get('SELECT * FROM sms_messages ORDER BY created_at DESC LIMIT 1');
  const id = row.message_id;
  inbox[id] = [{ receiver: '2348031000000', status: 'Delivered' }, { receiver: '2348031000001', status: 'Message Sent' },
    { receiver: '2348031000002', status: 'DND Active on Phone Number' }, { receiver: '2348031000003', status: 'Delivered' }];
  await sms.checkSmsMessages({ force: true });
  assert.equal(get('SELECT refunded_kobo FROM sms_messages WHERE ref = ?', row.ref).refunded_kobo, 0, 'one still on its way: wait');
  const w = await wallet();
  inbox[id][1].status = 'Message Failed';
  await sms.checkSmsMessages({ force: true });
  assert.equal(await wallet() - w, 2 * 7.5, 'two failed numbers refunded');
  await sms.checkSmsMessages({ force: true });
  assert.equal(await wallet() - w, 2 * 7.5, 'refunded only once');
});

test('a batch Termii refuses after an earlier one went out is refunded by the checker', async () => {
  calls = []; mode = 'second-fails';
  const r = await send({ numbers: nums(120).join('\n') });
  assert.equal(r.status, 200);
  const row = get('SELECT * FROM sms_messages ORDER BY created_at DESC LIMIT 1');
  assert.equal(JSON.parse(row.unsent).length, 20);
  inbox[row.message_id] = nums(100).map(p => ({ receiver: '234' + p.slice(1), status: 'Delivered' }));
  const w = await wallet();
  await sms.checkSmsMessages({ force: true });
  assert.equal(await wallet() - w, 20 * 7.5);
});

test('a low Termii balance fails the order and refunds it at once', async () => {
  mode = 'broke';
  const w = await wallet();
  const r = await send({});
  assert.notEqual(r.status, 200);
  assert.equal(await wallet(), w, 'nothing taken');
  mode = 'ok';
});
