// Agent payment links: the customer pays through (fake) Paystack, the agent's wallet is credited, the order is bought at the agent's price.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-paylink-'));
Object.assign(process.env, {
  VTU_PROVIDER: 'mock', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '',
  DB_FILE: path.join(tmp, 'pl.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'owner@pl.test', BACKUP_KEEP: '0',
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
const { fundingFeeKobo } = await import('../src/paystack.js');
const { get, run } = await import('../src/db.js');
const config = (await import('../src/config.js')).default;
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
const agent = client(), plain = client(), buyer = client();
const me = async c => (await c('/me')).data.user;
let plan;
before(async () => {
  await new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api`; r(); }); });
  for (const [c, name, email, phone] of [[agent, 'Kemi Shop', 'kemi@pl.test', '08031234567'], [plain, 'Plain User', 'plain@pl.test', '08031234568']]) {
    const s = await c('/auth/signup', { method: 'POST', body: { name, email, phone, password: 'Secret123!', agree: true } });
    await c('/auth/verify', { method: 'POST', body: { code: s.data.verification.devCode } });
  }
  run(`UPDATE users SET tier = 'agent' WHERE email = 'kemi@pl.test'`);
  plan = get(`SELECT * FROM plans WHERE active = 1 AND network = 'MTN' AND price_kobo >= 30000 ORDER BY price_kobo LIMIT 1`);
});
const settle = ms => new Promise(r => setTimeout(r, ms));

test('only agents make links, never below their own price', async () => {
  if (config.rewards.enabled && config.rewards.agent.enabled) assert.equal((await plain('/paylinks', { method: 'POST', body: { service: 'data', planId: plan.id, price: 1000 } })).data.code, 'AGENTS_ONLY');
  const low = await agent('/paylinks', { method: 'POST', body: { service: 'data', planId: plan.id, price: 1 } });
  assert.equal(low.data.field, 'price');
  const r = await agent('/paylinks', { method: 'POST', body: { service: 'data', planId: plan.id, price: plan.price_kobo / 100 + 100, note: 'Thanks <script>' } });
  assert.equal(r.status, 201);
  assert.match(r.data.link.url, /#pay\/[A-Za-z0-9_-]{12}$/);
  assert.ok(!r.data.link.note.includes('<'));
});

test('a customer pays (no login): agent credited, order bought at the agent price, profit stays in the wallet', async () => {
  const link = (await agent('/paylinks')).data.links[0];
  const info = (await buyer(`/pay/${link.id}`)).data.link;
  assert.equal(info.seller, 'Kemi');
  assert.equal(info.price, link.price);
  assert.equal(info.total, info.price + fundingFeeKobo(link.price * 100) / 100);
  assert.equal((await buyer(`/pay/${link.id}/start`, { method: 'POST', body: { phone: '123', email: 'b@x.com' } })).data.field, 'phone');
  assert.equal((await buyer(`/pay/${link.id}/start`, { method: 'POST', body: { phone: '08051234567', email: 'nope' } })).data.field, 'email');
  const s = await buyer(`/pay/${link.id}/start`, { method: 'POST', body: { phone: '08061234567', email: 'buyer@x.com' } });
  assert.equal(s.status, 200);
  assert.ok(s.data.authorizationUrl.startsWith('https://checkout.paystack.com/'));
  assert.equal(inits.at(-1).amount, Math.round(info.total * 100));
  assert.equal(inits.at(-1).callback_url, `https://mastertech.test/?paylink=${link.id}`);
  const w = (await me(agent)).wallet;
  assert.equal((await buyer(`/pay/${link.id}/check`, { method: 'POST', body: { reference: s.data.reference } })).data.status, 'awaiting', 'not paid yet');
  results.set(s.data.reference, { status: 'success', reference: s.data.reference, amount: Math.round(info.total * 100), currency: 'NGN', channel: 'card' });
  await buyer(`/pay/${link.id}/check`, { method: 'POST', body: { reference: s.data.reference } });
  for (let i = 0; i < 40 && (await buyer(`/pay/${link.id}/check`, { method: 'POST', body: { reference: s.data.reference } })).data.status === 'processing'; i++) await settle(150);
  assert.equal((await buyer(`/pay/${link.id}/check`, { method: 'POST', body: { reference: s.data.reference } })).data.status, 'delivered');
  const agentPaid = get(`SELECT * FROM transactions WHERE user_id = (SELECT id FROM users WHERE email = 'kemi@pl.test') AND service = 'data' ORDER BY created_at DESC LIMIT 1`);
  assert.ok(JSON.parse(agentPaid.fields).some(([k, v]) => k === 'Phone number' && v === '08061234567'));
  assert.equal((await me(agent)).wallet, w + link.price - agentPaid.total_kobo / 100, 'the agent keeps the difference');
  const credit = get(`SELECT * FROM transactions WHERE provider_ref = ?`, s.data.reference);
  assert.match(credit.title, /^Customer payment/);
  const l2 = (await agent('/paylinks')).data.links[0];
  assert.equal(l2.sold, 1);
  assert.equal(l2.earned, link.price - agentPaid.total_kobo / 100);
});

test('an invoice (number filled in) can be paid once; closed links can’t be paid', async () => {
  const r = await agent('/paylinks', { method: 'POST', body: { service: 'airtime', amount: 500, price: 520, phone: '08071234567' } });
  const id = r.data.link.id;
  const info = (await buyer(`/pay/${id}`)).data.link;
  assert.equal(info.fixedPhone, true);
  assert.ok(!info.phone.includes('1234567'.slice(0, 7)) || info.phone.includes('*'), 'number is masked');
  assert.equal((await buyer(`/pay/${id}/start`, { method: 'POST', body: { email: 'b@x.com' } })).data.field, 'network');
  const s = await buyer(`/pay/${id}/start`, { method: 'POST', body: { network: 'Glo', email: 'b@x.com' } });
  results.set(s.data.reference, { status: 'success', reference: s.data.reference, amount: Math.round(s.data.total * 100), currency: 'NGN' });
  await buyer(`/pay/${id}/check`, { method: 'POST', body: { reference: s.data.reference } });
  for (let i = 0; i < 40 && (await buyer(`/pay/${id}/check`, { method: 'POST', body: { reference: s.data.reference } })).data.status === 'processing'; i++) await settle(150);
  assert.equal((await buyer(`/pay/${id}`)).data.link.status, 'paid');
  assert.equal((await buyer(`/pay/${id}/start`, { method: 'POST', body: { network: 'Glo', email: 'b@x.com' } })).data.code, 'LINK_CLOSED');
  const open = (await agent('/paylinks')).data.links.find(l => l.status === 'open');
  await agent(`/paylinks/${open.id}`, { method: 'DELETE' });
  assert.equal((await buyer(`/pay/${open.id}/start`, { method: 'POST', body: { phone: '08061234567', email: 'b@x.com' } })).data.code, 'LINK_CLOSED');
  assert.equal((await buyer('/pay/zzzzzzzzzzzz')).status, 404);
});

test('a payment credited just before a restart is still delivered by the recovery job', async () => {
  const { recoverPayOrders } = await import('../src/payLinks.js');
  const link = (await agent('/paylinks', { method: 'POST', body: { service: 'data', planId: plan.id, price: plan.price_kobo / 100 + 50 } })).data.link;
  const s = await buyer(`/pay/${link.id}/start`, { method: 'POST', body: { phone: '08061234567', email: 'r@x.com' } });
  // Paid and credited, but the delivery never ran (as if the server stopped right then).
  run(`UPDATE payments SET status = 'success', paid_at = ? WHERE reference = ?`, new Date(Date.now() - 10 * 60_000).toISOString(), s.data.reference);
  run(`UPDATE users SET wallet_kobo = wallet_kobo + ? WHERE email = 'kemi@pl.test'`, link.price * 100); // the credit happened
  assert.equal(await recoverPayOrders(), 1);
  const why = get('SELECT error FROM pay_orders WHERE reference = ?', s.data.reference).error;
  assert.equal(why, null);
  assert.equal(get('SELECT status FROM pay_orders WHERE reference = ?', s.data.reference).status, 'delivered');
  assert.equal(await recoverPayOrders(), 0);
});
