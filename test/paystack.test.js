// Paystack wallet funding: start → pay → confirm with Paystack → credit exactly once. Paystack itself is faked.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-ps-'));
Object.assign(process.env, {
  VTU_PROVIDER: 'mock', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '',
  DB_FILE: path.join(tmp, 'ps.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'owner@ps.test', BACKUP_KEEP: '0',
  REQUIRE_EMAIL_VERIFICATION: 'true', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '', WELCOME_BONUS: '0',
  PAYSTACK_SECRET_KEY: 'sk_test_fake123', PAYSTACK_PUBLIC_KEY: 'pk_test_fake', PAYSTACK_WEBHOOK_SECRET: 'whsec_testsecret',
  PUBLIC_URL: 'https://mastertech.test', FUNDING_FEE_PERCENT: '1.5', FUNDING_FEE_FLAT: '100', FUNDING_FEE_WAIVE_BELOW: '2500', FUNDING_FEE_CAP: '2000',
  MIN_FUNDING: '100', MAX_FUNDING: '1000000',
});
const realLog = console.log, realErr = console.error;
console.log = (...a) => { if (!String(a[0]).includes('[mail]')) realLog(...a); };
console.error = (...a) => { if (!String(a[0]).startsWith('[paystack]')) realErr(...a); };

/* ---------- Fake Paystack ---------- */
const realFetch = globalThis.fetch;
const inits = [];
const results = new Map(); // reference -> verify data
globalThis.fetch = async (url, opts = {}) => {
  const u = new URL(String(url));
  if (u.hostname !== 'api.paystack.co') return realFetch(url, opts);
  assert.equal(opts.headers.Authorization, 'Bearer sk_test_fake123', 'secret key used server-side');
  if (u.pathname === '/transaction/initialize') {
    const body = JSON.parse(opts.body);
    inits.push(body);
    return new Response(JSON.stringify({ status: true, message: 'ok', data: { authorization_url: 'https://checkout.paystack.com/abc' + body.reference, access_code: 'abc', reference: body.reference } }));
  }
  const m = /^\/transaction\/verify\/(.+)$/.exec(u.pathname);
  if (m) {
    const ref = decodeURIComponent(m[1]);
    const d = results.get(ref) || { status: 'ongoing', reference: ref, amount: 0, currency: 'NGN' };
    return new Response(JSON.stringify({ status: true, message: 'ok', data: d }));
  }
  return new Response(JSON.stringify({ status: false, message: 'not found' }), { status: 404 });
};

const { app } = await import('../server.js');
const { reconcilePayments, fundingFeeKobo } = await import('../src/paystack.js');
let server, base;
after(() => { server.close(); globalThis.fetch = realFetch; console.log = realLog; console.error = realErr; try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows */ } });

function client() {
  let cookie = '';
  return async (p, { method = 'GET', body, headers = {}, raw } = {}) => {
    const res = await realFetch(base + p, {
      method,
      headers: { 'X-MT-Client': 'web', ...(body || raw ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers },
      body: raw ?? (body ? JSON.stringify(body) : undefined),
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    let data = null; try { data = await res.json(); } catch { /* empty */ }
    return { status: res.status, data };
  };
}
async function verifiedUser(c, name, email, phone) {
  const s = await c('/auth/signup', { method: 'POST', body: { name, email, phone, password: 'Secret123!', agree: true } });
  await c('/auth/verify', { method: 'POST', body: { code: s.data.verification.devCode } });
}
const ada = client(), bola = client(), web = client();
const wallet = async c => (await c('/me')).data.user.wallet;
const paid = (ref, amountKobo, extra = {}) => results.set(ref, { status: 'success', reference: ref, amount: amountKobo, currency: 'NGN', channel: 'card', fees: 15000, paid_at: new Date().toISOString(), ...extra });
function signNew(raw, secret = 'whsec_testsecret', t = Math.floor(Date.now() / 1000)) {
  return `t=${t},v1=k1:${crypto.createHmac('sha512', secret).update(`${t}.${raw}`).digest('hex')}`;
}

before(async () => {
  await new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api`; r(); }); });
  await verifiedUser(ada, 'Ada Okafor', 'ada@ps.test', '08031234567');
  await verifiedUser(bola, 'Bola Ade', 'bola@ps.test', '08051234567');
});

test('funding charge follows the settings (1.5% + ₦100, no flat part under ₦2,500, capped at ₦2,000)', async () => {
  assert.equal(fundingFeeKobo(100000), 1500, '₦1,000 → ₦15');
  assert.equal(fundingFeeKobo(500000), 17500, '₦5,000 → ₦75 + ₦100');
  assert.equal(fundingFeeKobo(500_000_00), 200000, 'capped at ₦2,000');
  assert.equal((await ada('/bootstrap')).data.config.paystack, true);
});

test('start → pay → return: the wallet is credited once, for the amount chosen (not the charge)', async () => {
  const r = await ada('/wallet/paystack/init', { method: 'POST', body: { amount: '5000' } });
  assert.equal(r.status, 200);
  assert.deepEqual([r.data.amount, r.data.fee, r.data.total], [5000, 175, 5175]);
  assert.match(r.data.authorizationUrl, /^https:\/\/checkout\.paystack\.com\//);
  const sent = inits.at(-1);
  assert.deepEqual([sent.email, sent.amount, sent.currency, sent.callback_url], ['ada@ps.test', 517500, 'NGN', 'https://mastertech.test/?paystack=return']);
  // Not paid yet: nothing credited.
  assert.equal((await ada('/wallet/paystack/verify', { method: 'POST', body: { reference: r.data.reference } })).data.status, 'pending');
  paid(r.data.reference, 517500);
  const [v1, v2, v3] = await Promise.all([1, 2, 3].map(() => ada('/wallet/paystack/verify', { method: 'POST', body: { reference: r.data.reference } })));
  assert.ok([v1, v2, v3].every(v => v.data.status === 'success'));
  assert.equal(await wallet(ada), 5000, 'credited exactly once, even when confirmed three times at once');
  const t = (await ada('/transactions?service=funding')).data.transactions;
  assert.equal(t.length, 1);
  assert.ok(t[0].fields.some(([k, v]) => k === 'Paystack ref' && v === r.data.reference));
});

test('someone else’s reference, a wrong amount or a failed payment never credits', async () => {
  const r = await ada('/wallet/paystack/init', { method: 'POST', body: { amount: '1000' } });
  assert.equal((await bola('/wallet/paystack/verify', { method: 'POST', body: { reference: r.data.reference } })).status, 404);
  paid(r.data.reference, 50000); // paid ₦500 instead of ₦1,015
  assert.equal((await ada('/wallet/paystack/verify', { method: 'POST', body: { reference: r.data.reference } })).data.status, 'unknown');
  const r2 = await bola('/wallet/paystack/init', { method: 'POST', body: { amount: '1000' } });
  results.set(r2.data.reference, { status: 'failed', reference: r2.data.reference, amount: 101500, currency: 'NGN' });
  assert.equal((await bola('/wallet/paystack/verify', { method: 'POST', body: { reference: r2.data.reference } })).data.status, 'failed');
  assert.equal(await wallet(bola), 0);
  assert.equal(await wallet(ada), 5000);
  assert.equal((await ada('/wallet/paystack/init', { method: 'POST', body: { amount: '50' } })).data.field, 'amount', 'below the minimum');
});

test('Paystack webhook: valid signatures confirm and credit; forged or stale ones are rejected', async () => {
  const r = await bola('/wallet/paystack/init', { method: 'POST', body: { amount: '2000' } });
  paid(r.data.reference, 203000);
  const raw = JSON.stringify({ event: 'charge.success', data: { reference: r.data.reference, amount: 203000, status: 'success' } });
  assert.equal((await web('/webhooks/paystack', { method: 'POST', raw, headers: { 'paystack-signature': signNew(raw, 'whsec_wrong') } })).status, 401, 'wrong secret');
  assert.equal((await web('/webhooks/paystack', { method: 'POST', raw, headers: { 'paystack-signature': signNew(raw, undefined, Math.floor(Date.now() / 1000) - 900) } })).status, 401, 'too old');
  assert.equal((await web('/webhooks/paystack', { method: 'POST', raw })).status, 401, 'no signature');
  assert.equal(await wallet(bola), 0);
  const ok = await web('/webhooks/paystack', { method: 'POST', raw, headers: { 'paystack-signature': signNew(raw) } });
  assert.equal(ok.status, 200);
  assert.equal(await wallet(bola), 2000);
  // Classic signature (x-paystack-signature = HMAC-SHA512 of the body with the secret key) also works; repeats don't credit again.
  const legacy = crypto.createHmac('sha512', 'sk_test_fake123').update(raw).digest('hex');
  assert.equal((await web('/webhooks/paystack', { method: 'POST', raw, headers: { 'x-paystack-signature': legacy } })).status, 200);
  assert.equal(await wallet(bola), 2000, 'never twice');
});

test('a payment whose customer never came back is credited by the background check', async () => {
  const r = await bola('/wallet/paystack/init', { method: 'POST', body: { amount: '1000' } });
  paid(r.data.reference, 101500);
  const res = await reconcilePayments({ minAgeMs: 0 });
  assert.equal(res.credited, 1);
  assert.equal(await wallet(bola), 3000);
  assert.equal((await reconcilePayments({ minAgeMs: 0 })).credited, 0, 'nothing twice');
});
