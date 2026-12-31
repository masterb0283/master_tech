// Reseller API: key made with the PIN (shown once), Bearer auth, request_id never charges twice, refunds reported.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-api-'));
Object.assign(process.env, {
  VTU_PROVIDER: 'mock', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '', PAYSTACK_SECRET_KEY: '', // tests never use real providers
  DB_FILE: path.join(tmp, 'a.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'owner@api.test', BACKUP_KEEP: '0',
  REQUIRE_EMAIL_VERIFICATION: 'false', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '', TELEGRAM_BOT_TOKEN: '', VAPID_PUBLIC_KEY: '', VAPID_PRIVATE_KEY: '',
  WELCOME_BONUS: '0', REFERRAL_BONUS: '0', AIRTIME_DISCOUNT: '0.02', GEMINI_API_KEY: '', GROQ_API_KEY: '', ANTHROPIC_API_KEY: '',
});
const realLog = console.log, realErr = console.error;
console.log = (...a) => { if (!String(a[0]).includes('[mail]')) realLog(...a); };
console.error = (...a) => { if (!/^\[purchase\]/.test(String(a[0]))) realErr(...a); };
const { app } = await import('../server.js');
const config = (await import('../src/config.js')).default;
const { get } = await import('../src/db.js');
let server, root, key;
after(() => { server.close(); console.log = realLog; console.error = realErr; try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows */ } });
function client() {
  let cookie = '';
  return async (p, { method = 'GET', body } = {}) => {
    const res = await fetch(root + '/api' + p, { method, headers: { 'X-MT-Client': 'web', ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const set = res.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
    let data = null; try { data = await res.json(); } catch { /* empty */ }
    return { status: res.status, data };
  };
}
const v1 = async (p, { method = 'GET', body, auth = key } = {}) => {
  const res = await fetch(root + '/v1' + p, { method, headers: { ...(auth ? { Authorization: `Bearer ${auth}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, data: await res.json() };
};
const ada = client();
before(async () => {
  await new Promise(r => { server = app.listen(0, () => { root = `http://127.0.0.1:${server.address().port}`; r(); }); });
  await ada('/auth/signup', { method: 'POST', body: { name: 'Ada Okafor', email: 'ada@api.test', phone: '08031234567', password: 'Secret123!', agree: true } });
  await ada('/me/pin', { method: 'POST', body: { pin: '2580' } });
  await ada('/wallet/fund', { method: 'POST', body: { amount: '5000' } });
});

test('a key needs the PIN, is shown once and only its hash is stored', async () => {
  assert.equal((await ada('/developer/key', { method: 'POST', body: { pin: '0000' } })).status, 401);
  const r = await ada('/developer/key', { method: 'POST', body: { pin: '2580' } });
  assert.equal(r.status, 201);
  key = r.data.apiKey;
  assert.match(key, /^mt_live_/);
  assert.equal(get('SELECT COUNT(*) AS n FROM api_keys WHERE key_hash = ?', key).n, 0, 'the plain key is never stored');
  const info = (await ada('/developer')).data;
  assert.ok(info.key.prefix.startsWith('mt_live_') && !JSON.stringify(info).includes(key));
});

test('requests without a valid key are refused; cookies and CSRF are not involved', async () => {
  assert.equal((await v1('/balance', { auth: null })).status, 401);
  assert.equal((await v1('/balance', { auth: 'mt_live_wrongwrongwrongwrongwrong' })).status, 401);
  assert.deepEqual((await v1('/balance')).data, { balance: 5000, currency: 'NGN' });
  assert.equal((await v1('/nope')).status, 404);
});

test('plans list and a data order; the same request_id never charges twice', async () => {
  const plans = (await v1('/plans?network=MTN')).data;
  const plan = plans.data.find(p => p.size === '1GB' && p.type === 'SME');
  assert.ok(plan && plans.data.every(p => p.network === 'MTN'));
  assert.equal((await v1('/data', { method: 'POST', body: { plan_id: plan.plan_id, phone: '08031234567' } })).data.field, 'request_id');
  const r = await v1('/data', { method: 'POST', body: { plan_id: plan.plan_id, phone: '08031234567', request_id: 'order-1' } });
  assert.equal(r.status, 201);
  assert.equal(r.data.status, 'success');
  assert.equal(r.data.balance, 5000 - plan.price);
  const again = await v1('/data', { method: 'POST', body: { plan_id: plan.plan_id, phone: '08031234567', request_id: 'order-1' } });
  assert.equal(again.data.duplicate, true);
  assert.equal(again.data.reference, r.data.reference);
  assert.equal((await v1('/balance')).data.balance, 5000 - plan.price, 'charged once');
  assert.equal((await v1('/orders/order-1')).data.status, 'success');
});

test('airtime at the discount; a rejected order frees its request_id; a refunded one is reported', async () => {
  const bal = (await v1('/balance')).data.balance;
  assert.equal((await v1('/airtime', { method: 'POST', body: { network: 'MTN', phone: '0803', amount: 100, request_id: 'a-1' } })).data.field, 'phone');
  const ok = await v1('/airtime', { method: 'POST', body: { network: 'MTN', phone: '08031234567', amount: 100, request_id: 'a-1' } });
  assert.equal(ok.status, 201, 'the ID was free to reuse');
  assert.equal(ok.data.amount_charged, 98);
  config.mockFailureRate = 1;
  const bad = await v1('/airtime', { method: 'POST', body: { network: 'MTN', phone: '08031234567', amount: 100, request_id: 'a-2' } });
  config.mockFailureRate = 0;
  assert.equal(bad.data.status, 'failed');
  assert.equal(bad.data.balance, bal - 98, 'refunded');
  assert.equal((await v1('/airtime', { method: 'POST', body: { network: 'MTN', phone: '08031234567', amount: 99999, request_id: 'a-3' } })).data.field, 'amount');
});

test('an order in flight already holds its request_id; one left uncharged by a restart is freed after 5 minutes', async () => {
  const { run } = await import('../src/db.js');
  // While the supplier is still answering, the same request_id is already tied to the order: a retry sees it, never a 2nd charge.
  const first = v1('/airtime', { method: 'POST', body: { network: 'MTN', phone: '08031234567', amount: 100, request_id: 'fl-1' } });
  let seen = null;
  for (let i = 0; i < 50 && !seen; i++) { seen = get('SELECT txn_id FROM api_orders WHERE request_id = ?', 'fl-1')?.txn_id; if (!seen) await new Promise(r => setTimeout(r, 5)); }
  assert.ok(seen, 'tied to its order as soon as the money moved');
  await first;
  // Stuck from before any charge (created, never tied to an order, server stopped): usable again after 5 minutes.
  run('INSERT INTO api_orders (user_id, request_id, created_at) SELECT id, ?, ? FROM users WHERE email = ?', 'stuck-1', new Date(Date.now() - 6 * 60_000).toISOString(), 'ada@api.test');
  const r = await v1('/airtime', { method: 'POST', body: { network: 'MTN', phone: '08031234567', amount: 100, request_id: 'stuck-1' } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
});

test('revoking the key stops it working', async () => {
  await ada('/developer/key', { method: 'DELETE' });
  assert.equal((await v1('/balance')).status, 401);
  assert.equal((await ada('/developer')).data.key, null);
});
