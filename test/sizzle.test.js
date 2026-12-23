// Social Boost through Sizzle Social (a fake Sizzle: tests never call the real account): which services are shown,
// orders, delivery checks and refunds, and the balance on Admin › Money.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-sizzle-'));
Object.assign(process.env, {
  VTU_PROVIDER: 'mock', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '', PAYSTACK_SECRET_KEY: '',
  DB_FILE: path.join(tmp, 'z.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'owner@sizzle.test', BACKUP_KEEP: '0',
  REQUIRE_EMAIL_VERIFICATION: 'false', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '', TELEGRAM_BOT_TOKEN: '',
  WELCOME_BONUS: '0', REFERRAL_BONUS: '0', GEMINI_API_KEY: '', GROQ_API_KEY: '', ANTHROPIC_API_KEY: '',
  SIZZLE_API_KEY: 'test-sizzle-key', BIGISUB_API_KEY: '', PEYFLEX_API_KEY: '', FIVESIM_API_KEY: '', HUSMODATA_API_KEY: '', BULKSMS_API_TOKEN: '',
  BOOST_MARKUP: '30', BOOST_MIN_CHARGE: '100',
});
const realLog = console.log, realErr = console.error;
console.log = (...a) => { if (!String(a[0]).includes('[mail]')) realLog(...a); };
console.error = (...a) => { if (!/^\[(purchase|boost)\]/.test(String(a[0]))) realErr(...a); };
const { app } = await import('../server.js');
const { get, run } = await import('../src/db.js');
const { setSizzleFetch, tidyCategory, PER_CATEGORY } = await import('../src/providers/sizzle.js');
const { checkBoostOrders, boostReady } = await import('../src/boost.js');

const svc = (service, name, category, rate, extra = {}) => ({ service: String(service), name, category, rate: String(rate), min: '10', max: '10000', type: 'default', desc: '', dripfeed: '0', ...extra });
const SERVICES = [
  svc(1201, 'INSTAGRAM Followers [ Cheap ]', 'INSTAGRAM Followers [ 🇳🇬 Nigeria ] [ ✅ Normal Quality ]', 1500),
  svc(1202, 'TIKTOK Views', 'TIKTOK Views [ 🌎 Foreign ]', 120),
  svc(1300, 'INSTAGRAM Account 2015', 'INSTAGRAM Accounts [ Year ] [ ⚡️ Instant ]', 2780000),
  svc(1301, 'INSTAGRAM Custom Comments', 'INSTAGRAM Comments [ 🌎 Foreign ] [ Custom Comments ]', 900, { type: 'custom_comments' }),
  svc(1302, 'Some Website Traffic', 'WEBSITE Traffic', 50),
  ...Array.from({ length: PER_CATEGORY + 3 }, (_, i) => svc(2000 + i, `TIKTOK Likes ${i}`, 'TIKTOK Likes [ 🌎 Foreign ]', 100 + i)),
];
const calls = [];
let addReply = () => ({ status: 'success', order: 77 });
let statusReply = () => ({ order: '77', status: 'In progress', charge: '15', start_count: '0', remains: '1000', currency: 'NGN' });
let server, base;
before(async () => {
  setSizzleFetch(async (url, opts) => {
    const f = Object.fromEntries(new URLSearchParams(opts.body)); calls.push(f);
    const reply = body => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status: 200 });
    if (f.key !== 'test-sizzle-key') return reply({ error: 'api_is_disable_for_this_user_or_user_not_found_contact_the_support' });
    if (f.action === 'services') return reply(SERVICES);
    if (f.action === 'balance') return reply({ status: 'success', balance: '5000.00', currency: 'NGN' });
    if (f.action === 'add') return reply(addReply(f));
    if (f.action === 'status') return reply(statusReply(f));
    return reply({ error: 'this_action_is_invalid' });
  });
  await new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api`; r(); }); });
});
after(() => { setSizzleFetch(null); server.close(); console.log = realLog; console.error = realErr; try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows */ } });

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
let adaId;
const wallet = () => get('SELECT wallet_kobo FROM users WHERE id = ?', adaId).wallet_kobo;
const order = body => ada('/purchase', { method: 'POST', body: { service: 'boost', pin: '2580', serviceId: 'sz1201', link: 'https://instagram.com/adashop', quantity: '1000', ...body } });

test('setup', async () => {
  await ada('/auth/signup', { method: 'POST', body: { name: 'Ada Obi', email: 'ada@sizzle.test', phone: '08031110003', password: 'Secret123!', agree: true } });
  await ada('/me/pin', { method: 'POST', body: { pin: '2580' } });
  await ada('/wallet/fund', { method: 'POST', body: { amount: '20000' } });
  adaId = (await ada('/me')).data.user.id;
  assert.equal(boostReady(), true);
});

test('categories are tidied: emoji gone, platform word in normal case', () => {
  assert.equal(tidyCategory('INSTAGRAM Followers [ 🇳🇬 Nigeria ] [ ✅ Normal Quality ]'), 'Instagram Followers [Nigeria] [Normal Quality]');
});

test('the list: link + quantity services only (no accounts, comment lists or unknown platforms), cheapest few per kind', async () => {
  const r = await ada('/boost');
  assert.equal(r.status, 200);
  const all = r.data.platforms.flatMap(p => p.services);
  const ids = all.map(s => s.id);
  assert.ok(ids.includes('sz1201') && ids.includes('sz1202'));
  for (const gone of ['sz1300', 'sz1301', 'sz1302']) assert.ok(!ids.includes(gone), gone);
  const likes = all.filter(s => s.category.startsWith('Tiktok Likes'));
  assert.equal(likes.length, PER_CATEGORY);
  assert.deepEqual(likes.map(s => s.id).sort(), Array.from({ length: PER_CATEGORY }, (_, i) => 'sz' + (2000 + i)).sort(), 'the cheapest ones');
  const ig = all.find(s => s.id === 'sz1201');
  assert.equal(ig.per1000, 1950, '₦1,500 + 30%');
  assert.equal(ig.min, 10, 'Bigisub’s ₦25 rule doesn’t apply to Sizzle');
});

test('an order goes to Sizzle with its own service number, and its delivery is followed', async () => {
  const w0 = wallet();
  const r = await order();
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(wallet(), w0 - 195000);
  const add = calls.find(c => c.action === 'add');
  assert.deepEqual({ service: add.service, link: add.link, quantity: add.quantity }, { service: '1201', link: 'https://instagram.com/adashop', quantity: '1000' });
  const row = get('SELECT * FROM boost_orders WHERE ref = ?', r.data.transaction.ref);
  assert.equal(row.supplier, 'sizzle'); assert.equal(row.order_id, '77');
  // Partly delivered: 400 of 1,000 not delivered → 40% back.
  statusReply = () => ({ order: '77', status: 'Partial', charge: '9', remains: '400', currency: 'NGN' });
  await checkBoostOrders({ force: true });
  assert.equal(wallet(), w0 - 195000 + 78000);
  await checkBoostOrders({ force: true });
  assert.equal(wallet(), w0 - 195000 + 78000, 'refunded once');
});

test('Sizzle cancels an order: refunded in full', async () => {
  statusReply = () => ({ order: '78', status: 'Canceled', charge: '0', remains: '1000', currency: 'NGN' });
  addReply = () => ({ status: 'success', order: 78 });
  const w0 = wallet();
  await order();
  await checkBoostOrders({ force: true });
  assert.equal(wallet(), w0);
});

test('Sizzle has no money or refuses: nothing kept, money back at once', async () => {
  for (const reply of [{ error: 'not_enough_funds_on_balance' }, 'service_id_does_not_exists']) {
    addReply = () => reply;
    const w0 = wallet();
    const r = await order();
    assert.equal(r.status, 502, JSON.stringify(r.data));
    assert.equal(wallet(), w0);
  }
  addReply = () => ({ status: 'success', order: 79 });
});

test('Admin › Money shows the Sizzle balance', async () => {
  const { moneyNow } = await import('../src/finance.js');
  const m = JSON.stringify(await moneyNow());
  assert.ok(m.includes('Sizzle Social') && m.includes('5000'));
  run('SELECT 1');
});

/* ---------------- Buy accounts ---------------- */
test('Buy accounts: listings grouped by platform, priced per account (rate is per 1,000), our markup on top', async () => {
  SERVICES.push(
    svc(5662, 'INSTAGRAM Account [ 2026 ] [ ⚡️ Instant ]', 'INSTAGRAM Accounts [ Year ] [ ⚡️ Instant ]', 458200, { min: '1', max: '159', desc: '=====\r\nINSTANT DELIVERY!' }),
    svc(5143, 'CALL OF DUTY Account [ 2019 ] [ 🔎 Sourced ]', 'CALL OF DUTY Accounts [ Year ] [ 🔎 Sourced ]', 945000000, { min: '1', max: '1' }),
    svc(5285, 'WINDSCRIBE VPN Account [ 2GB ]', 'WINDSCRIBE VPN Accounts [ Year ] [ ⚡️ Instant ]', 120833.285, { min: '10', max: '531' }),
    svc(5999, 'INSTAGRAM Account Package', 'INSTAGRAM Accounts [ Boosted ]', 900000, { type: 'package' }),
  );
  const { _setAccountCache, accountPriceKobo } = await import('../src/accounts.js');
  _setAccountCache(null);
  const r = await ada('/accounts');
  assert.equal(r.status, 200);
  assert.equal(r.data.email, 'ada@sizzle.test');
  assert.equal(r.data.groups[0].id, 'Instagram', 'popular platforms first');
  const items = r.data.groups.flatMap(g => g.items);
  assert.deepEqual(items.map(i => i.id).sort(), ['sz1300', 'sz5143', 'sz5285', 'sz5662'], 'packages left out');
  const ig = items.find(i => i.id === 'sz5662');
  assert.equal(accountPriceKobo(45820), 56000, '₦458.20 + ₦100 minimum profit (more than 20%) → ₦560');
  assert.equal(ig.price, 560);
  assert.equal(ig.instant, true);
  assert.equal(items.find(i => i.id === 'sz5143').instant, false, 'sourced = slower');
  assert.ok(r.data.groups.some(g => g.id === 'Windscribe VPN'));
  assert.equal((await ada('/bootstrap')).data.config.accountsReady, true);
});

test('Buy accounts: the order is emailed to the address the customer chose; bad input is refused before paying', async () => {
  const buyAcc = body => ada('/purchase', { method: 'POST', body: { service: 'accounts', pin: '2580', serviceId: 'sz5662', quantity: '2', email: 'Me@Example.com', ...body } });
  assert.equal((await buyAcc({ email: 'not-an-email' })).data.field, 'email');
  assert.equal((await buyAcc({ quantity: '500' })).data.field, 'quantity');
  assert.equal((await buyAcc({ serviceId: 'sz999' })).data.field, 'service');
  assert.equal((await buyAcc({ price: 10 })).status, 409, 'price changed since the customer looked');
  addReply = () => ({ status: 'success', order: 1042 });
  const w0 = wallet();
  const r = await buyAcc({});
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(wallet(), w0 - 112000, '2 × ₦560');
  const add = calls.filter(c => c.action === 'add').at(-1);
  assert.deepEqual({ service: add.service, quantity: add.quantity, destination_email: add.destination_email }, { service: '5662', quantity: '2', destination_email: 'me@example.com' });
  const row = get('SELECT * FROM account_orders WHERE ref = ?', r.data.transaction.ref);
  assert.equal(row.order_id, '1042'); assert.equal(row.email, 'me@example.com'); assert.equal(row.grp, 'Instagram');
  assert.equal((await ada('/accounts')).data.orders[0].ref, row.ref);
});

test('Buy accounts: cancelled → full refund; partly sent → refund for the rest; each once', async () => {
  const { checkAccountOrders } = await import('../src/accounts.js');
  const buyAcc = () => ada('/purchase', { method: 'POST', body: { service: 'accounts', pin: '2580', serviceId: 'sz5662', quantity: '2', email: 'me@example.com' } });
  addReply = () => ({ status: 'success', order: 2001 });
  const w0 = wallet();
  await buyAcc();
  statusReply = f => (f.order === '2001' ? { order: '2001', status: 'Canceled', remains: '2' } : { order: f.order, status: 'Completed', remains: '0' });
  await checkAccountOrders({ force: true });
  assert.equal(wallet(), w0, 'cancelled: all back');
  addReply = () => ({ status: 'success', order: 2002 });
  await buyAcc();
  statusReply = f => (f.order === '2002' ? { order: '2002', status: 'Partial', remains: '1' } : { order: f.order, status: 'Completed', remains: '0' });
  await checkAccountOrders({ force: true });
  assert.equal(wallet(), w0 - 56000, 'one of two sent: one refunded');
  await checkAccountOrders({ force: true });
  assert.equal(wallet(), w0 - 56000, 'once only');
});
