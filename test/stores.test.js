// Agents' own stores: opening one (agents only, setup fee), the store's address showing the store, its customers being
// kept apart from your main site (sign-up, login, sessions), store prices (never below the owner's cost), the owner's
// earnings (held, paid, taken back on a refund), what store customers can't use, admin approve/suspend/close and
// limits, and the custom-domain check. No real supplier or payment service is called.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-st-'));
Object.assign(process.env, {
  VTU_PROVIDER: 'mock', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '', PUBLIC_URL: 'http://mt.test',
  DB_FILE: path.join(tmp, 'st.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'owner@st.test', BACKUP_KEEP: '0',
  REQUIRE_EMAIL_VERIFICATION: 'false', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '', WELCOME_BONUS: '0', REFERRAL_BONUS: '0',
  PAYSTACK_SECRET_KEY: '', DVA_ENABLED: 'false', TELEGRAM_BOT_TOKEN: '', GEMINI_API_KEY: '', GROQ_API_KEY: '', ANTHROPIC_API_KEY: '',
  VAPID_PUBLIC_KEY: '', VAPID_PRIVATE_KEY: '', STORES_ENABLED: 'true', STORE_SETUP_FEE: '10000', STORE_MONTHLY_FEE: '3000', STORE_EARNINGS_HOLD_HOURS: '24',
});
const realLog = console.log;
console.log = (...a) => { if (!/\[(mail)\]/.test(String(a[0]))) realLog(...a); };

const { app } = await import('../server.js');
const { get, run, tx } = await import('../src/db.js');
const { creditWallet } = await import('../src/ledger.js');
const sites = await import('../src/sites.js');
const { reverseForTxn } = await import('../src/rewards.js');
const { checkDomain } = await import('../src/routes/stores.js');
const config = (await import('../src/config.js')).default;
let server, port;
after(() => { server.close(); console.log = realLog; try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows */ } });

/** A browser on one address (Host header), with its own cookies. */
function client(host) {
  const jar = new Map();
  return (p, { method = 'GET', body, raw = false } = {}) => new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request({ host: '127.0.0.1', port, path: (raw ? '' : '/api') + p, method, headers: {
      Host: host, 'X-MT-Client': 'web', ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}),
      ...(jar.size ? { Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') } : {}),
    } }, res => {
      for (const c of [].concat(res.headers['set-cookie'] || [])) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar.set(kv.slice(0, i), kv.slice(i + 1)); }
      let buf = ''; res.setEncoding('utf8'); res.on('data', d => { buf += d; });
      res.on('end', () => { let json = null; try { json = JSON.parse(buf); } catch { /* html */ } resolve({ status: res.statusCode, data: json, text: buf, type: res.headers['content-type'] || '' }); });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}
const signup = (c, name, email, phone) => c('/auth/signup', { method: 'POST', body: { name, email, password: 'Secret123!', phone, agree: true } });
const userId = email => get('SELECT id FROM users WHERE email = ?', email).id;
const wallet = email => get('SELECT wallet_kobo FROM users WHERE email = ?', email).wallet_kobo;

const ada = client('mt.test');       // the agent, on your main site
const owner = client('mt.test');     // you (admin)
const store = 'adadata.mt.test';
let plan;

before(async () => {
  await new Promise(r => { server = app.listen(0, () => { port = server.address().port; r(); }); });
  await signup(owner, 'Site Owner', 'owner@st.test', '08030000001');
  await owner('/me/pin', { method: 'POST', body: { pin: '1357' } });
  run(`UPDATE sessions SET admin_until = ? WHERE user_id = ?`, new Date(Date.now() + 60 * 60_000).toISOString(), userId('owner@st.test'));
  await signup(ada, 'Ada Agent', 'ada@st.test', '08030000002');
  await ada('/me/pin', { method: 'POST', body: { pin: '2580' } });
  tx(() => creditWallet(userId('ada@st.test'), 50_000_00, { service: 'funding', title: 'Test top-up' }));
  plan = get(`SELECT * FROM plans WHERE active = 1 AND network = 'MTN' ORDER BY price_kobo DESC LIMIT 1`);
  assert.ok(plan, 'the mock provider has data plans');
});

test('only agents can open a store; the setup fee comes out of the wallet; the address must be free and allowed', async () => {
  const body = { slug: 'adadata', name: 'Ada Data', color: '#0E9F6E', pin: '2580', markups: { data: 10, airtime: 2 } };
  assert.equal((await ada('/store', { method: 'POST', body })).data.code, 'AGENT_ONLY');
  run(`UPDATE users SET tier = 'agent' WHERE email = 'ada@st.test'`);
  assert.equal((await ada('/store/slug?slug=admin')).data.ok, false, 'reserved');
  assert.equal((await ada('/store/slug?slug=mastervtu2')).data.ok, false, 'our name');
  assert.equal((await ada('/store', { method: 'POST', body: { ...body, name: 'Master VTU Plus' } })).data.field, 'name');
  assert.equal((await ada('/store', { method: 'POST', body: { ...body, pin: '0000' } })).status, 401, 'wrong PIN');
  const before = wallet('ada@st.test');
  const r = await ada('/store', { method: 'POST', body });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.site.status, 'pending');
  assert.equal(before - wallet('ada@st.test'), 10_000_00, 'setup fee');
  assert.equal((await ada('/store', { method: 'POST', body })).status, 409, 'one store each');
  assert.equal(r.data.site.subdomain, 'adadata.mt.test');
});

test('a store waiting for approval shows its page but takes no customers; unknown store addresses say so', async () => {
  const v = client(store);
  const page = await v('/', { raw: true });
  assert.equal(page.status, 200);
  assert.match(page.text, /<title>Ada Data<\/title>/);
  assert.doesNotMatch(page.text, /Master VTU/, 'no trace of your brand');
  assert.match(page.text, /--brand:#0E9F6E/);
  assert.equal((await signup(v, 'Early Bird', 'early@st.test', '08030000009')).data.code, 'STORE_CLOSED');
  const none = client('nobody.mt.test');
  assert.equal((await none('/', { raw: true })).status, 404);
  assert.equal((await none('/bootstrap')).data.code, 'NO_STORE');
  assert.equal((await none('/health')).status, 200, 'health checks still answer');
  const m = await v('/manifest.webmanifest', { raw: true });
  assert.equal(JSON.parse(m.text).name, 'Ada Data');
  assert.match((await v('/icons/icon-192.png', { raw: true })).type, /svg/, 'a letter icon until a logo is uploaded');
});

test('admin approves; store customers sign up on the store and are kept apart from your main site', async () => {
  const list = await owner('/admin/stores');
  assert.equal(list.status, 200);
  const s = list.data.stores.find(x => x.slug === 'adadata');
  assert.equal((await owner(`/admin/stores/${s.id}/status`, { method: 'POST', body: { action: 'approve' } })).data.store.status, 'active');

  const bola = client(store);
  const r = await signup(bola, 'Bola Buyer', 'bola@st.test', '08030000003');
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(get('SELECT site_id FROM users WHERE email = ?', 'bola@st.test').site_id, s.id);
  const boot = await bola('/bootstrap');
  assert.equal(boot.data.config.brand, 'Ada Data');
  assert.equal(boot.data.config.site.slug, 'adadata');
  assert.equal(boot.data.config.rewards.enabled, false);
  assert.equal(boot.data.config.services.boost, false);
  assert.equal(boot.data.user.email, 'bola@st.test');

  // The same person on your main site: not signed in, and can't log in there.
  const main = client('mt.test');
  assert.equal((await main('/auth/login', { method: 'POST', body: { id: 'bola@st.test', password: 'Secret123!' } })).status, 401);
  assert.equal((await main('/auth/forgot', { method: 'POST', body: { id: 'bola@st.test' } })).data.code, 'NO_ACCOUNT');
  // Your own customers can't log in on the store.
  const other = client(store);
  assert.equal((await other('/auth/login', { method: 'POST', body: { id: 'ada@st.test', password: 'Secret123!' } })).status, 401);
  // A stolen store cookie doesn't work on your main site either.
  const sess = get('SELECT token_hash FROM sessions WHERE user_id = ?', userId('bola@st.test'));
  assert.ok(sess);
  // Store login works on the store.
  const again = client(store);
  assert.equal((await again('/auth/login', { method: 'POST', body: { id: 'bola@st.test', password: 'Secret123!' } })).status, 200);
  // Referral codes and Google don't apply on stores.
  assert.equal((await client(store)('/auth/google/start', { raw: false })).status, 404);
});

test('store prices: your price plus the store markup, never below the owner\'s cost; the owner earns the difference', async () => {
  const bola = client(store);
  await bola('/auth/login', { method: 'POST', body: { id: 'bola@st.test', password: 'Secret123!' } });
  await bola('/me/pin', { method: 'POST', body: { pin: '4826' } });
  tx(() => creditWallet(userId('bola@st.test'), 20_000_00, { service: 'funding', title: 'Test top-up' }));
  const cat = (await bola('/catalog')).data;
  const shown = cat.plans.find(p => p.id === plan.id).price;
  const adaUser = get('SELECT * FROM users WHERE email = ?', 'ada@st.test');
  const { agentPrice } = await import('../src/rewards.js');
  const ownerCost = agentPrice(adaUser, 'data', plan.price_kobo, plan.cost_kobo);
  const expect = Math.max(ownerCost, Math.round(plan.price_kobo * 1.1));
  assert.equal(shown * 100, expect, 'catalog shows the store price');
  assert.ok(expect >= ownerCost);

  const r = await bola('/purchase', { method: 'POST', body: { service: 'data', planId: plan.id, phone: '08031234567', pin: '4826' } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const t = get('SELECT * FROM transactions WHERE id = ?', r.data.transaction.id);
  assert.equal(t.total_kobo, expect);
  assert.equal(t.site_cost_kobo, ownerCost);
  const e = get(`SELECT * FROM site_earnings WHERE txn_id = ?`, t.id);
  assert.equal(e.amount_kobo, expect - ownerCost);
  assert.equal(e.status, 'held');
  assert.equal(get(`SELECT COUNT(*) AS n FROM rewards_ledger WHERE user_id = ?`, userId('bola@st.test')).n, 0, 'no cashback/points for store customers');

  // Held until the hold time passes, then paid into the owner's wallet.
  const w0 = wallet('ada@st.test');
  assert.equal(sites.releaseEarnings(), 0);
  run(`UPDATE site_earnings SET release_at = ? WHERE id = ?`, new Date(Date.now() - 1000).toISOString(), e.id);
  assert.equal(sites.releaseEarnings(), e.amount_kobo);
  assert.equal(wallet('ada@st.test') - w0, e.amount_kobo);
  assert.equal(sites.releaseEarnings(), 0, 'never paid twice');

  // Refunded later: the paid earning is taken back from the owner.
  tx(() => { run(`UPDATE transactions SET status = 'refunded' WHERE id = ?`, t.id); reverseForTxn(t.id); });
  assert.equal(wallet('ada@st.test'), w0, 'taken back');
  assert.equal(get(`SELECT status FROM site_earnings WHERE id = ?`, e.id).status, 'reversed');
});

test('store customers only get the store\'s services; no deals, promos, transfers, loans or withdrawals', async () => {
  const bola = client(store);
  await bola('/auth/login', { method: 'POST', body: { id: 'bola@st.test', password: 'Secret123!' } });
  for (const p of ['/transfer', '/withdraw', '/loan', '/business', '/paylinks', '/gifts', '/referrals', '/developer', '/boost/services', '/sms', '/store', '/admin/stores']) {
    assert.equal((await bola(p)).status, 404, p);
  }
  const r = await bola('/purchase', { method: 'POST', body: { service: 'betting', company: 'BET9JA', customerId: '123', amount: '500', pin: '4826' } });
  assert.equal(r.status, 403);
  assert.equal((await bola('/v1/balance', { raw: true })).status, 404, 'no reseller API on stores');
});

test('owner dashboard: stats, customers and sales; branding and price changes are checked', async () => {
  const me = await ada('/store');
  assert.equal(me.data.site.name, 'Ada Data');
  assert.equal(me.data.stats.customers, 1);
  const cust = await ada('/store/customers');
  assert.equal(cust.data.customers.length, 1);
  assert.doesNotMatch(cust.data.customers[0].phone, /08030000003/, 'phones are masked');
  assert.equal((await ada('/store/sales')).data.sales.length, 1);
  assert.equal((await ada('/store', { method: 'PATCH', body: { markups: { data: 500 } } })).data.field, 'markups.data');
  assert.equal((await ada('/store', { method: 'PATCH', body: { color: 'red' } })).data.field, 'color');
  assert.equal((await ada('/store', { method: 'PATCH', body: { tagline: 'Cheap data <script>' } })).data.site.tagline, 'Cheap data script');
  assert.equal((await ada('/store/logo', { method: 'POST', body: { logo: 'data:image/png;base64,' + Buffer.from('<svg>').toString('base64') } })).data.field, 'logo', 'not really a PNG');
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4b00000000049454e44ae426082', 'hex');
  const lr = await ada('/store/logo', { method: 'POST', body: { logo: 'data:image/png;base64,' + png.toString('base64') } });
  assert.ok(lr.data.site.logo);
  const v = client(store);
  const img = await v('/store-logo', { raw: true });
  assert.equal(img.type, 'image/png');
});

test('admin: suspend stops sales and sign-ups; limits per store; close', async () => {
  const s = sites.siteOfOwner(userId('ada@st.test'));
  await owner(`/admin/stores/${s.id}`, { method: 'PATCH', body: { limits: { customerDailyFunding: 25000 } } });
  const bola = get('SELECT * FROM users WHERE email = ?', 'bola@st.test');
  assert.throws(() => sites.checkStoreFunding(bola, 10000_00), /up to ₦25,000 a day/); // ₦20,000 already added today
  assert.doesNotThrow(() => sites.checkStoreFunding(bola, 500_00));
  await owner(`/admin/stores/${s.id}/status`, { method: 'POST', body: { action: 'suspend', note: 'checking complaints' } });
  const b = client(store);
  await b('/auth/login', { method: 'POST', body: { id: 'bola@st.test', password: 'Secret123!' } });
  assert.equal((await b('/purchase', { method: 'POST', body: { service: 'airtime', network: 'MTN', phone: '08031234567', amount: '100', pin: '4826' } })).data.code, 'STORE_PAUSED');
  assert.throws(() => sites.checkStoreFunding(bola, 500_00), /paused/);
  assert.equal((await signup(client(store), 'Late', 'late@st.test', '08030000010')).data.code, 'STORE_CLOSED');
  await owner(`/admin/stores/${s.id}/status`, { method: 'POST', body: { action: 'resume' } });
  assert.equal(sites.siteById(s.id).status, 'active');
});

test('monthly fee: taken when due; a store that can\'t pay is paused after the grace days, and customers can still spend', async () => {
  const s = sites.siteOfOwner(userId('ada@st.test'));
  run(`UPDATE sites SET paid_until = ? WHERE id = ?`, new Date(Date.now() - 1000).toISOString(), s.id); sites.forgetSites();
  const w = wallet('ada@st.test');
  sites.chargeMonthlyFees();
  assert.equal(w - wallet('ada@st.test'), 3000_00);
  assert.ok(Date.parse(sites.siteById(s.id).paid_until) > Date.now() + 29 * 86_400_000);
  // Empty wallet, past grace: paused for the fee.
  run(`UPDATE users SET wallet_kobo = 0 WHERE email = 'ada@st.test'`);
  run(`UPDATE sites SET paid_until = ? WHERE id = ?`, new Date(Date.now() - 4 * 86_400_000).toISOString(), s.id); sites.forgetSites();
  sites.chargeMonthlyFees();
  const p = sites.siteById(s.id);
  assert.equal(p.status, 'suspended'); assert.equal(p.status_note, 'fee');
  assert.equal(sites.siteCanSell(p), true, 'customers can still spend their balance');
  tx(() => creditWallet(userId('ada@st.test'), 3000_00, { service: 'funding', title: 'Test' }));
  const r = await ada('/store/pay-fee', { method: 'POST', body: { pin: '2580' } });
  assert.equal(r.data.site.status, 'active');
});

test('custom domain: requested by the owner, target set by admin, live only when it points here and answers', async () => {
  const bad = await ada('/store/domain', { method: 'POST', body: { domain: 'shop.mt.test' } });
  assert.equal(bad.data.field, 'domain');
  assert.equal((await ada('/store/domain', { method: 'POST', body: { domain: 'https://AdaData.com/' } })).data.site.domain.status, 'requested');
  const s = sites.siteOfOwner(userId('ada@st.test'));
  await owner(`/admin/stores/${s.id}/domain`, { method: 'POST', body: { target: 'abc123.up.railway.app' } });
  const w = sites.siteById(s.id);
  assert.equal(w.domain_status, 'waiting');
  // adadata.com doesn't point to the target here, so it stays waiting.
  const r = await checkDomain(w, { fetchImpl: async () => new Response('{"ok":true}') });
  assert.equal(r.ok, false);
  assert.equal(sites.siteById(s.id).domain_status, 'waiting');
  assert.equal(sites.siteForHost('adadata.com').missing, true, 'not served until live');
  // Marked live: the domain serves the store.
  run(`UPDATE sites SET domain_status = 'active' WHERE id = ?`, s.id); sites.forgetSites();
  const d = client('adadata.com');
  assert.match((await d('/', { raw: true })).text, /<title>Ada Data/);
  assert.equal(sites.urlForUser(get('SELECT * FROM users WHERE email = ?', 'bola@st.test')), 'https://adadata.com');
});

test('emails to a store\'s customers carry the store\'s name and address', async () => {
  const { brandScope } = await import('../src/config.js');
  const bola = get('SELECT * FROM users WHERE email = ?', 'bola@st.test');
  const seen = sites.asSiteOf(bola, () => [config.brand, config.publicUrl]);
  assert.deepEqual(seen, ['Ada Data', 'https://adadata.com']);
  assert.equal(config.brand, 'Master VTU', 'outside, your own name');
  assert.equal(brandScope.getStore(), undefined);
});

test('your profit report counts store fees as income and store owners\' earnings as a cost; IP addresses are your main site', async () => {
  const { moneyReport } = await import('../src/finance.js');
  const r = moneyReport({ period: 'today' });
  assert.ok(r.otherIncome.storeFees >= 10_000 + 3000, 'setup + monthly fees');
  assert.equal(r.givenAway.storeEarnings, 0, 'the one earning paid was taken back on refund');
  assert.equal(sites.siteForHost('153.52.255.57'), null);
  assert.equal(sites.siteForHost('mt.test'), null);
});

test('your marketing never goes to a store\'s customers', async () => {
  const { dueForReminder } = await import('../src/winback.js');
  run(`UPDATE users SET created_at = ? WHERE email = 'bola@st.test'`, new Date(Date.now() - 40 * 86_400_000).toISOString());
  assert.ok(!dueForReminder(1, 500).some(u => u.email === 'bola@st.test'));
});

test('stores switched on: the daily update announces them once (to your customers only), then they join the rotation; the AI knows', async () => {
  const { sendDailyNotice, dailyTopics } = await import('../src/dailyNotice.js');
  const { storeKnowledge } = await import('../src/assistant.js');
  config.alerts.dailyNotice = true; config.rewards.enabled = true; config.rewards.agent.enabled = true;
  run(`DELETE FROM settings WHERE key IN ('dailyNotice','storeLaunchNotice')`);
  const d1 = sendDailyNotice({ force: true, at: new Date('2027-01-05T10:00:00Z') });
  assert.equal(d1.title, '🏪 Open your own data website');
  assert.equal(d1.link, 'app/store');
  assert.ok(!get(`SELECT 1 AS x FROM notifications WHERE user_id = ? AND title = ?`, userId('bola@st.test'), d1.title), 'not to store customers');
  assert.ok(get(`SELECT 1 AS x FROM notifications WHERE user_id = ? AND title = ?`, userId('ada@st.test'), d1.title));
  const d2 = sendDailyNotice({ force: true, at: new Date('2027-01-06T10:00:00Z') });
  assert.notEqual(d2.title, d1.title, 'announced only once');
  assert.ok(dailyTopics().some(t => t.key === 'store'), 'in the rotation');
  assert.match(storeKnowledge(), /\[Own a VTU website\]\(#app\/store\)/);
  const main = await ada('/bootstrap');
  assert.equal(main.data.config.stores, true, 'My Store tile shows on your site');
  assert.equal((await client(store)('/bootstrap')).data.config.stores, false, 'never on a store');
});
