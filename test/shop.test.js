// Game top-ups and gift cards (Gsubz): lists and products in our prices (no supplier cost shown), player check, codes on
// the receipt, unclear orders looked up by our reference, clear refusals refunded, switched off when Gsubz is off.
// Gsubz and ClubKonnect are faked.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-shop-'));
Object.assign(process.env, {
  DB_FILE: path.join(tmp, 'shop.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'owner@shop.test', BACKUP_KEEP: '0',
  REQUIRE_EMAIL_VERIFICATION: 'true', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '', WELCOME_BONUS: '0',
  VTU_PROVIDER: 'clubkonnect', CLUBKONNECT_USER_ID: 'CKTEST1', CLUBKONNECT_API_KEY: 'test-ck-key',
  PAIRGATE_API_KEY: '', PAIRGATE_ENABLED: 'false', HUSMODATA_API_KEY: '', AIRTIMENIGERIA_API_KEY: '', AIRTIMENIGERIA_ENABLED: 'false',
  GSUBZ_API_KEY: 'GSTEST-key', GSUBZ_ENABLED: 'true', SHOP_MARKUP: '5', SHOP_MIN_PROFIT: '50',
  GEMINI_API_KEY: '', GROQ_API_KEY: '', ANTHROPIC_API_KEY: '', TELEGRAM_BOT_TOKEN: '',
});
const realLog = console.log, realErr = console.error;
console.log = (...a) => { if (!String(a[0]).includes('[mail]')) realLog(...a); };
console.error = (...a) => { if (!/^\[(purchase|pending)\]/.test(String(a[0]))) realErr(...a); };

const realFetch = globalThis.fetch;
const calls = [];
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json' } });
const GAMES = { games: [{ gameID: 12, name: 'Free Fire', image: 'https://gsubz.com/img/ff.png', note: null, lines: 1, products: 2, fromPrice: 84.23 }] };
const FF = { game: { gameID: 12, name: 'Free Fire', image: '', note: 'Enter your player ID' }, lines: [{ lineID: 1, name: 'Free Fire (NG)', region: 'Nigeria',
  requirements: [{ field: 'player_id', label: 'Player ID', type: 'text', required: true, options: null }],
  products: [{ productID: 'ff100', name: '100 Diamonds', price: 900, kind: 'pack', inStock: true }, { productID: 'ff500', name: '500 Diamonds', price: 4000, kind: 'pack', inStock: false }] }] };
const CARDS = { brands: [{ brandID: 45, name: 'Steam', image: 'https://gsubz.com/img/steam.png', note: null, lines: 2, products: 2, fromPrice: 543.26 }] };
const STEAM = { brand: { brandID: 45, name: 'Steam', image: '', note: null }, lines: [
  { lineID: 'us', name: 'Steam USA', region: 'United States', requirements: [], products: [{ productID: 'st5', name: '$5 Steam', price: 8000, inStock: true }] },
  { lineID: 'eu', name: 'Steam EU', region: null, requirements: [], products: [{ productID: 'st10e', name: '€10 Steam', price: 18000, inStock: null }] }] };
let buyMode = 'ok'; // ok | processing | stock
const orders = new Map();
async function shopFetch(url, opts = {}) {
  const u = new URL(String(url));
  assert.equal(u.hostname, 'api.gsubz.com');
  const f = opts.body ? Object.fromEntries(new URLSearchParams(String(opts.body))) : {};
  calls.push({ path: u.pathname, f, q: Object.fromEntries(u.searchParams) });
  if (u.pathname === '/api/games/list/') return json(GAMES);
  if (u.pathname === '/api/games/products/') return u.searchParams.get('gameID') === '12' ? json(FF) : json({ code: 404, status: 'failed', description: 'CONTENT_NOT_FOUND', api_response: 'That game is not available.' }, 404);
  if (u.pathname === '/api/giftcards/list/') return json(CARDS);
  if (u.pathname === '/api/giftcards/products/') return json(STEAM);
  assert.equal(opts.headers.Authorization, 'Bearer GSTEST-key');
  assert.equal(f.api, 'GSTEST-key');
  if (u.pathname === '/api/games/validate/') return f.player_id === '123456' ? json({ code: 200, status: 'successful', description: 'PLAYER_FOUND', playerName: 'NaijaKing', region: 'NG', api_response: 'Player found.' })
    : json({ code: 404, status: 'failed', description: 'PLAYER_NOT_FOUND', api_response: 'We could not find that player ID.' }, 404);
  const buy = /^\/api\/(games|giftcards)\/buy\/$/.exec(u.pathname);
  if (buy) {
    if (buyMode === 'stock') return json({ code: 406, status: 'failed', description: 'OUT_OF_STOCK', api_response: 'Out of stock. You have not been charged.' }, 406);
    const done = buyMode === 'ok';
    const codes = buy[1] === 'giftcards' ? [{ code: 'STEAM-AAAA-BBBB', serial: '', expiry: '2027-12-31' }] : [];
    const o = { orderID: 55 + orders.size, transactionID: 'GM' + (100 + orders.size), requestID: f.requestID, amountPaid: buy[1] === 'games' ? 900 : 8000, orderStatus: done ? 'completed' : 'processing', codes: done ? codes : [], later: codes, playerName: f.player_id ? 'NaijaKing' : '' };
    orders.set(f.requestID, o);
    return json({ code: 200, status: 'successful', ...o, api_response: done ? 'Your order is complete.' : 'Processing' });
  }
  const list = /^\/api\/(games|giftcards)\/orders\/$/.exec(u.pathname);
  if (list) { const o = orders.get(f.requestID); return o ? json({ orders: [o] }) : json({ code: 404, status: 'failed', description: 'CONTENT_NOT_FOUND' }, 404); }
  return json({ error: 'unknown' }, 404);
}
globalThis.fetch = async (url, opts = {}) => {
  const u = new URL(String(url));
  if (u.hostname === 'api.gsubz.com') throw new Error('Gsubz must be reached only through the shop’s replaceable fetch');
  if (u.hostname === 'www.nellobytesystems.com') return json(/Balance/.test(u.pathname) ? { balance: '50000' } : {});
  return realFetch(url, opts);
};

const { setShopFetch, forgetShop } = await import('../src/shop.js');
setShopFetch(shopFetch);
const { app } = await import('../server.js');
const { checkPendingOrders } = await import('../src/pending.js');
const { get, run } = await import('../src/db.js');
const { default: config } = await import('../src/config.js');

let server, base;
after(() => { server.close(); setShopFetch(null); globalThis.fetch = realFetch; console.log = realLog; console.error = realErr; try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows */ } });
function client() {
  let cookie = '';
  return async (pth, { method = 'GET', body } = {}) => {
    const res = await realFetch(base + pth, { method, headers: { 'X-MT-Client': 'web', ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const set = res.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
    let data = null; try { data = await res.json(); } catch { /* empty */ }
    return { status: res.status, data };
  };
}
const me = client();
const buy = (service, body) => me('/purchase', { method: 'POST', body: { pin: '2580', service, ...body } });
const wallet = () => get("SELECT wallet_kobo FROM users WHERE email = 'owner@shop.test'").wallet_kobo;

before(async () => {
  await new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api`; r(); }); });
  const s = await me('/auth/signup', { method: 'POST', body: { name: 'Gamer One', email: 'owner@shop.test', phone: '08031234567', password: 'Secret123!', agree: true } });
  const u = (await me('/auth/verify', { method: 'POST', body: { code: s.data.verification.devCode } })).data.user;
  await me('/me/pin', { method: 'POST', body: { pin: '2580' } });
  run('UPDATE users SET wallet_kobo = 5000000 WHERE id = ?', u.id);
});

test('the app is told the shop is open, and lists show our prices (never the supplier’s cost)', async () => {
  const cfg = (await me('/bootstrap')).data.config;
  assert.deepEqual([cfg.gamesReady, cfg.giftcardsReady], [true, true]);
  const g = (await me('/shop/games')).data.items;
  assert.deepEqual(g, [{ id: 12, name: 'Free Fire', image: 'https://gsubz.com/img/ff.png', note: '', fromPrice: 140 }], '₦84.23 + at least ₦50, up to ₦10');
  const item = (await me('/shop/games/12')).data.item;
  const p = item.lines[0].products;
  assert.deepEqual(p.map(x => [x.id, x.price, x.inStock]), [['ff100', 950, true], ['ff500', 4200, false]], '₦900 + ₦50; ₦4,000 + 5%');
  assert.ok(!JSON.stringify(item).includes('costKobo'));
  assert.deepEqual(item.lines[0].requirements.map(q => q.field), ['player_id']);
  assert.equal((await me('/shop/games/99')).status, 404);
  assert.equal((await me('/shop/games?q=fire')).data.items.length, 1);
  assert.equal((await me('/shop/games?q=zelda')).data.items.length, 0);
});

test('a player ID can be checked before paying', async () => {
  const ok = await me('/shop/games/validate', { method: 'POST', body: { itemId: 12, productID: 'ff100', fields: { player_id: '123456' } } });
  assert.deepEqual([ok.data.found, ok.data.playerName], [true, 'NaijaKing']);
  const bad = await me('/shop/games/validate', { method: 'POST', body: { itemId: 12, productID: 'ff100', fields: { player_id: '999' } } });
  assert.equal(bad.data.found, false);
  const none = await me('/shop/games/validate', { method: 'POST', body: { itemId: 12, productID: 'ff100', fields: {} } });
  assert.equal(none.status, 400, 'the player ID is required');
});

test('a game top-up is bought with our reference and the player’s ID, at our price', async () => {
  buyMode = 'ok';
  const before = wallet();
  const r = await buy('games', { itemId: 12, productID: 'ff100', fields: { player_id: '123456' } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const call = calls.findLast(c => c.path === '/api/games/buy/');
  assert.deepEqual([call.f.productID, call.f.player_id, call.f.requestID], ['ff100', '123456', r.data.transaction.ref]);
  assert.equal(before - wallet(), 95000);
  const t = get('SELECT status, cost_kobo, fields FROM transactions WHERE ref = ?', r.data.transaction.ref);
  assert.deepEqual([t.status, t.cost_kobo], ['success', 90000]);
  assert.ok(t.fields.includes('NaijaKing'));
  assert.equal((await buy('games', { itemId: 12, productID: 'ff100', fields: {} })).status, 400, 'no player ID: refused before paying');
  assert.equal((await buy('games', { itemId: 12, productID: 'ff500', fields: { player_id: '123456' } })).status, 400, 'out of stock: refused before paying');
});

test('a gift card’s code is on the receipt', async () => {
  const r = await buy('giftcards', { itemId: 45, productID: 'st5' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const t = get('SELECT status, secret, fields FROM transactions WHERE ref = ?', r.data.transaction.ref);
  assert.equal(t.status, 'success');
  assert.deepEqual(JSON.parse(t.secret), { label: 'Gift card code', values: ['STEAM-AAAA-BBBB · Expires 2027-12-31'] });
  assert.ok(t.fields.includes('United States'), 'the region is on the receipt');
});

test('a card still being prepared stays pending, then its code arrives by looking up our reference', async () => {
  buyMode = 'processing';
  const r = await buy('giftcards', { itemId: 45, productID: 'st10e' });
  const ref = r.data.transaction.ref;
  assert.equal(get('SELECT status FROM transactions WHERE ref = ?', ref).status, 'pending');
  const o = orders.get(ref); o.orderStatus = 'completed'; o.codes = o.later;
  run('UPDATE transactions SET created_at = ? WHERE ref = ?', new Date(Date.now() - 3 * 60_000).toISOString(), ref);
  await checkPendingOrders({ ref });
  const t = get('SELECT status, secret FROM transactions WHERE ref = ?', ref);
  assert.equal(t.status, 'success');
  assert.equal(JSON.parse(t.secret).values[0].startsWith('STEAM-AAAA-BBBB'), true);
  assert.equal(calls.findLast(c => c.path === '/api/giftcards/orders/').f.requestID, ref);
  buyMode = 'ok';
});

test('out of stock at Gsubz: refunded at once with a plain reason', async () => {
  buyMode = 'stock';
  const before = wallet();
  const r = await buy('giftcards', { itemId: 45, productID: 'st5' });
  assert.equal(r.status, 502);
  assert.equal(wallet(), before, 'refunded');
  assert.equal(get('SELECT status FROM transactions WHERE ref = ?', r.data.transaction.ref).status, 'failed');
  buyMode = 'ok';
});

test('switched off (shop off, or the service off in Admin): hidden and not sold', async () => {
  config.services.games = false;
  assert.equal((await me('/bootstrap')).data.config.gamesReady, false);
  assert.equal((await me('/shop/games')).status, 503);
  assert.equal((await buy('games', { itemId: 12, productID: 'ff100', fields: { player_id: '123456' } })).status, 503);
  config.services.games = true;
  config.gsubz.shop = false; forgetShop(); // GSUBZ_SHOP=false (GSUBZ_ENABLED only decides data)
  assert.equal((await me('/shop/giftcards')).status, 503);
  config.gsubz.shop = true;
});

test('games and gift cards don’t need Gsubz switched on for data (GSUBZ_ENABLED)', async () => {
  config.gsubz.enabled = false; forgetShop();
  const cfg = (await me('/bootstrap')).data.config;
  assert.deepEqual([cfg.gamesReady, cfg.giftcardsReady], [true, true]);
  config.gsubz.enabled = true;
});
