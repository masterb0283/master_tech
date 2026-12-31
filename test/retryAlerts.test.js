// "Try again now": an order that fails on our side puts the customer on a waiting list; when the same service works
// again they are marked ready; the owner approves, then each gets one notification with a button back to the order.
// Customer mistakes are never watched.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-retry-'));
Object.assign(process.env, {
  VTU_PROVIDER: 'mock', MOCK_FAILURE_RATE: '0', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '', PAYSTACK_SECRET_KEY: '',
  DB_FILE: path.join(tmp, 'r.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'owner@retry.test', BACKUP_KEEP: '0',
  REQUIRE_EMAIL_VERIFICATION: 'false', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '', TELEGRAM_BOT_TOKEN: '', VAPID_PUBLIC_KEY: '', VAPID_PRIVATE_KEY: '',
  WELCOME_BONUS: '0', REFERRAL_BONUS: '0', GEMINI_API_KEY: '', GROQ_API_KEY: '', ANTHROPIC_API_KEY: '',
});
const realLog = console.log, realErr = console.error;
console.log = (...a) => { if (!String(a[0]).includes('[mail]')) realLog(...a); };
console.error = (...a) => { if (!/^\[purchase\]/.test(String(a[0]))) realErr(...a); };
const { app } = await import('../server.js');
const { get, all, run } = await import('../src/db.js');
const config = (await import('../src/config.js')).default;
const { retryable } = await import('../src/retryAlerts.js');
let server, base;
before(async () => { await new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api`; r(); }); }); });
after(() => { config.mockFailureRate = 0; server.close(); console.log = realLog; console.error = realErr; try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows */ } });

function client() {
  const jar = {};
  return async (p, { method = 'GET', body } = {}) => {
    const cookie = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
    const res = await fetch(base + p, { method, headers: { 'X-MT-Client': 'web', ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
    for (const c of res.headers.getSetCookie?.() || []) { const [kv] = c.split(';'); const [k, v] = kv.split('='); jar[k] = v; }
    let data = null; try { data = await res.json(); } catch { /* empty */ }
    return { status: res.status, data };
  };
}
const ada = client(), ben = client(), owner = client();
const ids = {};
const airtime = (who, network = 'MTN', phone = '08031234567') => who('/purchase', { method: 'POST', body: { service: 'airtime', network, phone, amount: '100', pin: '2580' } });
const rows = id => all('SELECT * FROM retry_alerts WHERE user_id = ? ORDER BY created_at', id);
const age = id => run(`UPDATE retry_alerts SET created_at = ? WHERE user_id = ? AND status = 'waiting'`, new Date(Date.now() - 5 * 60_000).toISOString(), id);
const bell = id => all('SELECT * FROM notifications WHERE user_id = ? AND kind = ?', id, 'tryAgainNow');

test('setup', async () => {
  for (const [c, name, email, phone] of [[ada, 'Ada Obi', 'ada@retry.test', '08031110011'], [ben, 'Ben Eze', 'ben@retry.test', '08031110012'], [owner, 'Shop Owner', 'owner@retry.test', '08031110013']]) {
    await c('/auth/signup', { method: 'POST', body: { name, email, phone, password: 'Secret123!', agree: true } });
    await c('/me/pin', { method: 'POST', body: { pin: '2580' } });
    await c('/wallet/fund', { method: 'POST', body: { amount: '5000' } });
    ids[email.split('@')[0]] = (await c('/me')).data.user.id;
  }
  const a = await owner('/admin-auth/start', { method: 'POST', body: { password: 'Secret123!' } });
  await owner('/admin-auth/confirm', { method: 'POST', body: { code: a.data.devCode } });
});

test('which reasons are watched: our side yes, customer mistakes no', () => {
  assert.equal(retryable('We’re refilling stock for this service. Please try again in a few minutes.'), true);
  assert.equal(retryable('MTN network is having problems right now. Please wait a few minutes before trying again.'), true);
  assert.equal(retryable('This MTN plan isn’t available right now. Please choose another plan, or try again later.'), true);
  assert.equal(retryable('The number doesn’t seem to be a working MTN line (or it was moved to another network). Check the number and the network, then try again.'), false);
  assert.equal(retryable('This MTN line can’t receive it right now (it may be barred or not eligible for this plan). Try another plan or another number.'), false);
  assert.equal(retryable('This looks like a repeat of an order made a moment ago. Wait 2–3 minutes before buying the same thing for the same number again.'), false);
});

test('a failed order on our side: refunded, told we’ll notify them, and put on the list', async () => {
  config.mockFailureRate = 1;
  const r = await airtime(ada);
  assert.equal(r.status, 502);
  assert.match(r.data.error, /We’ll notify you when it’s working again/);
  assert.equal(r.data.watched, true);
  const w = rows(ids.ada);
  assert.equal(w.length, 1);
  assert.deepEqual([w[0].service, w[0].target, w[0].status, w[0].refunded], ['airtime', 'MTN', 'waiting', 1]);
  await airtime(ada); // a second failure doesn't add a second row
  assert.equal(rows(ids.ada).length, 1);
  config.mockFailureRate = 0;
});

test('another customer’s MTN airtime goes through: Ada is ready; nothing is sent until the owner approves', async () => {
  age(ids.ada);
  const r = await airtime(ben);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(rows(ids.ada)[0].status, 'ready');
  assert.equal(bell(ids.ada).length, 0, 'not sent without approval');
  const list = (await owner('/admin/retry-alerts')).data.waiting;
  assert.deepEqual(list.map(x => [x.service, x.customers, x.ready]), [['airtime', 1, 1]]);
  assert.equal((await owner('/admin/retry-alerts/tell', { method: 'POST', body: { service: 'airtime' } })).data.sent, 1);
  assert.equal(rows(ids.ada)[0].status, 'sent');
  const n = bell(ids.ada);
  assert.equal(n.length, 1);
  assert.equal(n[0].title, 'It’s available now: you can try again');
  assert.match(n[0].body, /sorry for the delay.*available now, so you can try again now/);
  assert.match(n[0].link, /^app\/airtime/);
  await airtime(ben); // no second message
  assert.equal(bell(ids.ada).length, 1);
});

test('a success on another network doesn’t count; too recent a failure waits a few minutes', async () => {
  config.mockFailureRate = 1;
  await airtime(ben, 'Glo', '08051234567');
  config.mockFailureRate = 0;
  assert.equal(rows(ids.ben).at(-1).target, 'Glo');
  await airtime(ada); // MTN works: Ben (waiting for Glo) is not told
  assert.equal(rows(ids.ben).at(-1).status, 'waiting');
  await airtime(ada, 'Glo', '08051234567'); // Glo works, but Ben failed less than 3 minutes ago
  assert.equal(rows(ids.ben).at(-1).status, 'waiting');
  age(ids.ben);
  await airtime(ada, 'Glo', '08051234567');
  assert.equal(rows(ids.ben).at(-1).status, 'ready');
  await owner('/admin/retry-alerts/tell', { method: 'POST', body: {} });
  assert.equal(rows(ids.ben).at(-1).status, 'sent');
});

test('the customer’s own later success closes their watch quietly', async () => {
  run('DELETE FROM retry_alerts'); run('DELETE FROM notifications WHERE kind = ?', 'tryAgainNow');
  config.mockFailureRate = 1;
  await airtime(ada, 'Airtel', '08021234567');
  config.mockFailureRate = 0;
  await airtime(ada, 'Airtel', '08021234567');
  assert.equal(rows(ids.ada)[0].status, 'closed');
  assert.equal(bell(ids.ada).length, 0);
});

test('a paused service (no money taken) is watched too; the owner can tell everyone at once', async () => {
  config.services.airtime = false;
  const r = await airtime(ben, '9mobile', '08091234567');
  config.services.airtime = true;
  assert.equal(r.status, 503);
  assert.match(r.data.error, /We’ll notify you/);
  const w = rows(ids.ben).filter(x => x.status === 'waiting');
  assert.equal(w.length, 1);
  assert.equal(w[0].refunded, 0);
  const list = await owner('/admin/retry-alerts');
  assert.deepEqual(list.data.waiting.map(x => [x.service, x.customers]), [['airtime', 1]]);
  const t = await owner('/admin/retry-alerts/tell', { method: 'POST', body: { service: 'airtime' } });
  assert.equal(t.data.sent, 1);
  assert.equal(bell(ids.ben).length, 1);
  assert.doesNotMatch(bell(ids.ben)[0].body, /returned to your wallet/, 'no money was taken this time');
  assert.equal((await ada('/admin/retry-alerts')).status, 403);
});

test('at most one “try again” per customer per service in 6 hours', async () => {
  config.mockFailureRate = 1;
  const r = await airtime(ben, 'MTN');
  config.mockFailureRate = 0;
  assert.equal(r.data.watched, undefined);
  assert.doesNotMatch(r.data.error, /notify you/);
});

test('from a failed order, the owner tells the customer it’s available now (once)', async () => {
  config.mockFailureRate = 1;
  const r = await airtime(ada, 'Airtel', '08021234567');
  config.mockFailureRate = 0;
  const t = get('SELECT id FROM transactions WHERE ref = ?', r.data.transaction.ref);
  const before = bell(ids.ada).length;
  const s = await owner(`/admin/transactions/${t.id}/tell-available`, { method: 'POST', body: {} });
  assert.equal(s.status, 200, JSON.stringify(s.data));
  assert.equal(bell(ids.ada).length, before + 1);
  assert.match(bell(ids.ada).at(-1).link, /^app\/airtime/);
  assert.equal((await owner(`/admin/transactions/${t.id}/tell-available`, { method: 'POST', body: {} })).status, 409, 'only once');
  const list = (await owner('/admin/transactions?status=failed')).data.transactions;
  assert.equal(list.find(x => x.ref === r.data.transaction.ref).toldAvailable, true);
  const ok = get("SELECT id FROM transactions WHERE status = 'success' AND user_id = ? LIMIT 1", ids.ada);
  assert.equal((await owner(`/admin/transactions/${ok.id}/tell-available`, { method: 'POST', body: {} })).status, 409, 'only failed orders');
  assert.equal((await ada(`/admin/transactions/${t.id}/tell-available`, { method: 'POST', body: {} })).status, 403);
});

test('the owner can edit the message before sending; HTML is removed and the edit becomes the next default', async () => {
  config.mockFailureRate = 1;
  const r = await airtime(ada, '9mobile', '08091234567');
  config.mockFailureRate = 0;
  const t = get('SELECT id FROM transactions WHERE ref = ?', r.data.transaction.ref);
  const bad = await owner(`/admin/transactions/${t.id}/tell-available`, { method: 'POST', body: { title: 'Hi', text: '' } });
  assert.equal(bad.status, 400, 'an empty message is refused');
  const s = await owner(`/admin/transactions/${t.id}/tell-available`, { method: 'POST', body: { title: 'Good news, {name}', text: 'Sorry <b>for</b> the wait. {order} works again.' } });
  assert.equal(s.status, 200, JSON.stringify(s.data));
  const n = bell(ids.ada).at(-1);
  assert.equal(n.title, 'Good news, Ada');
  assert.match(n.body, /^Sorry bfor\/b the wait\. “.+” works again\. The money from your earlier order was returned to your wallet\.$/);
  const saved = (await owner('/admin/retry-alerts')).data;
  assert.deepEqual(saved.message, { title: 'Good news, {name}', text: 'Sorry bfor/b the wait. {order} works again.' });
  assert.ok(saved.defaultMessage.text.includes('{order}'));
});
