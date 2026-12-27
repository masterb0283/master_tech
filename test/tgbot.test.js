// Telegram customer bot: linking with a one-time link, the chat menus, paying with the PIN page (signed initData,
// single use, wrong Telegram user refused), sending money with the Telegram daily limit, money links and request alerts.
// Telegram itself is faked: nothing leaves the machine.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TOKEN = '123456:TESTtokenTESTtokenTESTtokenXYZ';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-tg-'));
Object.assign(process.env, {
  VTU_PROVIDER: 'mock', MOCK_FAILURE_RATE: '0', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '', PAYSTACK_SECRET_KEY: '',
  DB_FILE: path.join(tmp, 'tg.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'boss@tg.test', BACKUP_KEEP: '0',
  REQUIRE_EMAIL_VERIFICATION: 'false', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '',
  WELCOME_BONUS: '0', REFERRAL_BONUS: '0', TG_BOT_TOKEN: TOKEN, TG_SEND_DAILY: '20000',
});
const realLog = console.log;
console.log = (...a) => { if (!String(a[0]).includes('[mail]')) realLog(...a); };
const { app } = await import('../server.js');
const { get, run } = await import('../src/db.js');
const bot = await import('../src/tgbot.js');

const sent = []; // every Bot API call the server made
bot.setTgFetch(async (url, opts) => {
  const method = url.split('/').pop(), body = JSON.parse(opts.body || '{}');
  sent.push({ method, body });
  const result = method === 'getMe' ? { id: 1, is_bot: true, username: url.includes('/bot654321:') ? 'new_test_bot' : 'mt_test_bot' } : method === 'sendMessage' ? { message_id: sent.length } : true;
  return { status: 200, json: async () => ({ ok: true, result }) };
});
const msgs = () => sent.filter(s => s.method === "sendMessage").map(s => s.body);
const last = () => msgs().at(-1);
const buttons = m => (m?.reply_markup?.inline_keyboard || []).flat();

let server, base;
before(() => new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}`; r(); }); }));
after(() => { server.close(); bot.setTgFetch(null); console.log = realLog; try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows */ } });

function client() {
  let cookie = '';
  return async (p, { method = 'GET', body } = {}) => {
    const res = await fetch(base + '/api' + p, { method, headers: { 'X-MT-Client': 'web', ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const set = res.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
    let data = null; try { data = await res.json(); } catch { /* empty */ }
    return { status: res.status, data };
  };
}
async function customer(name, email, phone, fund = 0) {
  const c = client();
  assert.equal((await c('/auth/signup', { method: 'POST', body: { name, email, phone, password: 'Secret123!', agree: true } })).status, 201);
  assert.equal((await c('/me/pin', { method: 'POST', body: { pin: '2580' } })).status, 200);
  if (fund) assert.equal((await c('/wallet/fund', { method: 'POST', body: { amount: String(fund) } })).status, 200);
  return c;
}
const wallet = email => get('SELECT wallet_kobo FROM users WHERE email = ?', email).wallet_kobo / 100;

let upd = 1000;
const from = (id, first_name = 'Ada') => ({ id, is_bot: false, first_name });
const say = (tgId, text) => bot.handleUpdate({ update_id: ++upd, message: { message_id: upd, from: from(tgId), chat: { id: tgId, type: 'private' }, text } });
const tap = (tgId, data) => bot.handleUpdate({ update_id: ++upd, callback_query: { id: 'q' + upd, from: from(tgId), message: { chat: { id: tgId, type: 'private' } }, data } });
/** Telegram's signed launch data for the PIN page, as Telegram would make it for this user. */
function initData(tgId, { token = TOKEN, authDate = Math.floor(Date.now() / 1000) } = {}) {
  const p = { auth_date: String(authDate), query_id: 'AAE' + tgId, user: JSON.stringify({ id: tgId, first_name: 'Ada' }) };
  const data = Object.entries(p).map(([k, v]) => `${k}=${v}`).sort().join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(token).digest();
  return new URLSearchParams({ ...p, hash: crypto.createHmac('sha256', secret).update(data).digest('hex') }).toString();
}
const openOrder = tgId => get(`SELECT * FROM tg_orders WHERE tg_id = ? AND status = 'open' ORDER BY created_at DESC, rowid DESC LIMIT 1`, String(tgId));
const pinPage = (body) => fetch(base + '/api/tg/pay', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-MT-Client': 'web' }, body: JSON.stringify(body) }).then(async r => ({ status: r.status, data: await r.json() }));

test('Telegram bot: link, buy with the PIN page, send money with its daily limit, money links and request alerts', async () => {
  const ada = await customer('Ada Obi', 'ada@tg.test', '08031234567', 50000);
  const bola = await customer('Bola Ade', 'bola@tg.test', '08091234567', 5000);
  const ADA = 111, EVE = 222;

  // Before linking, the bot only explains how to connect.
  await say(ADA, 'balance');
  assert.match(last().text, /Settings › Connect Telegram/);
  assert.doesNotMatch(last().text, /₦50,000/);

  // Settings › Connect Telegram: one-time link, valid 15 minutes.
  assert.equal((await ada('/me/telegram')).data.linked, false);
  const lk = await ada('/me/telegram/link', { method: 'POST', body: {} });
  assert.equal(lk.status, 200);
  assert.match(lk.data.url, /^https:\/\/t\.me\/mt_test_bot\?start=[\w-]{16,}$/);
  const token = lk.data.url.split('start=')[1];

  // The webhook refuses calls without our secret header.
  const hook = (secret, body) => fetch(base + '/api/webhooks/telegram', { method: 'POST', headers: { 'Content-Type': 'application/json', ...(secret ? { 'X-Telegram-Bot-Api-Secret-Token': secret } : {}) }, body: JSON.stringify(body) });
  assert.equal((await hook(null, { update_id: 1 })).status, 401);
  assert.equal((await hook('wrong'.padEnd(48, 'x'), { update_id: 2 })).status, 401);
  assert.equal((await hook(bot.tgSecret(), { update_id: ++upd, message: { message_id: 1, from: from(ADA), chat: { id: ADA, type: 'private' }, text: `/start ${token}` } })).status, 200);
  for (let i = 0; i < 50 && !get('SELECT 1 FROM tg_links WHERE tg_id = ?', String(ADA)); i++) await new Promise(r => setTimeout(r, 20));
  const st = (await ada('/me/telegram')).data;
  assert.equal(st.linked, true); assert.equal(st.name, 'Ada'); assert.equal(st.buyOn, true); assert.equal(st.sendOn, true);
  // The link works once.
  await say(EVE, `/start ${token}`);
  assert.match(last().text, /expired or was already used/);
  assert.equal(get('SELECT user_id FROM tg_links WHERE tg_id = ?', String(EVE)), undefined);

  // Balance and funding details.
  await tap(ADA, 'bal');
  assert.match(last().text, /₦50,000/);
  await tap(ADA, 'fund'); assert.ok(last().text.length > 10);

  // Buy data: network → type → plan → my number → offer with a PIN button.
  const plan = get(`SELECT * FROM plans WHERE network = 'MTN' AND active = 1 ORDER BY price_kobo LIMIT 1`);
  await tap(ADA, 'd'); await tap(ADA, 'dn:MTN');
  assert.ok(buttons(last()).some(b => b.callback_data === `dt:MTN:${plan.type}`));
  await tap(ADA, `dp:${plan.id}`); await tap(ADA, 'me');
  const o1 = openOrder(ADA);
  assert.ok(o1, 'an order is waiting for the PIN');
  assert.equal(o1.kind, 'buy');
  assert.ok(buttons(last()).some(b => b.web_app?.url.endsWith(`/tg/pin?o=${o1.id}`)));
  const price = o1.amount_kobo / 100;

  // The PIN page: only the Telegram account that started the order, with valid signed data.
  const peek = await fetch(base + '/api/tg/order', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-MT-Client': 'web' }, body: JSON.stringify({ initData: initData(ADA), id: o1.id }) }).then(r => r.json());
  assert.equal(peek.status, 'open'); assert.equal(peek.amount, price);
  assert.equal((await pinPage({ initData: initData(EVE), id: o1.id, pin: '2580' })).status, 404);
  assert.equal((await pinPage({ initData: initData(ADA, { token: '999:otherbotTOKENotherbotTOKEN' }), id: o1.id, pin: '2580' })).status, 401);
  assert.equal((await pinPage({ initData: initData(ADA, { authDate: Math.floor(Date.now() / 1000) - 2 * 86400 }), id: o1.id, pin: '2580' })).status, 401);
  assert.equal((await pinPage({ initData: initData(ADA).replace('Ada', 'Eve'), id: o1.id, pin: '2580' })).status, 401); // tampered
  const wrong = await pinPage({ initData: initData(ADA), id: o1.id, pin: '1111' });
  assert.equal(wrong.status, 401); assert.equal(get('SELECT status FROM tg_orders WHERE id = ?', o1.id).status, 'open');
  const paid = await pinPage({ initData: initData(ADA), id: o1.id, pin: '2580' });
  assert.equal(paid.status, 200, JSON.stringify(paid.data)); assert.equal(paid.data.ok, true);
  assert.equal(wallet('ada@tg.test'), 50000 - price);
  assert.match(last().text, /✅/);
  assert.equal((await pinPage({ initData: initData(ADA), id: o1.id, pin: '2580' })).status, 409, 'single use');
  assert.equal(get('SELECT COUNT(*) AS n FROM transactions WHERE user_id = (SELECT id FROM users WHERE email = ?) AND service = ?', 'ada@tg.test', 'data').n, 1);

  // Send money: who → name shown → amount → PIN.
  await tap(ADA, 's'); await say(ADA, 'bola@tg.test');
  assert.match(last().text, /Bola A\./);
  await tap(ADA, 'sa:5000');
  const o2 = openOrder(ADA); assert.equal(o2.kind, 'send');
  assert.equal((await pinPage({ initData: initData(ADA), id: o2.id, pin: '2580' })).status, 200);
  assert.equal(wallet('bola@tg.test'), 10000);

  // Money link (for someone not yet a customer) from Telegram: held at once.
  await tap(ADA, 'l'); await tap(ADA, 'la:2000');
  const o3 = openOrder(ADA); assert.equal(o3.kind, 'cashlink');
  assert.equal((await pinPage({ initData: initData(ADA), id: o3.id, pin: '2580' })).status, 200);
  const cl = get(`SELECT * FROM cash_links WHERE user_id = (SELECT id FROM users WHERE email = 'ada@tg.test')`);
  assert.equal(cl.amount_kobo, 200000); assert.equal(cl.status, 'open'); assert.equal(cl.via, 'telegram');
  assert.match(msgs().at(-1).text, /\/m\/[\w-]{20,}/);

  // A request from Bola arrives in Ada's Telegram with Pay / Decline buttons; Pay needs the PIN page.
  const rq = await bola('/requests', { method: 'POST', body: { amount: 1000, to: 'ada@tg.test', note: 'Lunch' } });
  assert.equal(rq.status, 201, JSON.stringify(rq.data));
  await new Promise(r => setTimeout(r, 50));
  const alert = msgs().reverse().find(m => buttons(m).some(b => b.callback_data?.startsWith('pr:')));
  assert.ok(alert, "the request alert has a Pay button");
  await tap(ADA, buttons(alert).find(b => b.callback_data.startsWith('pr:')).callback_data);
  const o4 = openOrder(ADA); assert.equal(o4.kind, 'payreq');
  assert.equal((await pinPage({ initData: initData(ADA), id: o4.id, pin: '2580' })).status, 200);
  assert.equal(get('SELECT status FROM money_requests WHERE id = ?', JSON.parse(o4.body).reqId).status, 'paid');
  assert.equal(wallet('bola@tg.test'), 11000);

  // Declining from the alert: confirm, then declined.
  const rq2 = await bola('/requests', { method: 'POST', body: { amount: 700, to: 'ada@tg.test' } });
  await tap(ADA, `dr:${rq2.data.request.id}`);
  await tap(ADA, `dr:${rq2.data.request.id}:ok`);
  assert.match(last().text, /declined/);
  assert.equal(get('SELECT status FROM money_requests WHERE id = ?', rq2.data.request.id).status, 'declined');

  // The Telegram daily limit: ₦5,000 + ₦2,000 + ₦1,000 sent today, so ₦12,000 is left.
  await tap(ADA, 's'); await say(ADA, 'bola@tg.test'); await say(ADA, '13000');
  assert.match(last().text, /up to ₦20,000 a day \(₦12,000 left today\)/);
  // An order made under the limit is still checked again when paid.
  await tap(ADA, 's'); await say(ADA, 'bola@tg.test'); await tap(ADA, 'sa:5000');
  const o5 = openOrder(ADA);
  await tap(ADA, 'l'); await say(ADA, '9000');
  const o6 = openOrder(ADA);
  assert.equal((await pinPage({ initData: initData(ADA), id: o6.id, pin: '2580' })).status, 200);
  const over = await pinPage({ initData: initData(ADA), id: o5.id, pin: '2580' });
  assert.equal(over.status, 403); assert.equal(over.data.code, 'TG_SEND_LIMIT');

  // Switches: sending off blocks sends; buying off blocks buys.
  assert.equal((await ada('/me/telegram', { method: 'POST', body: { sendOn: false, buyOn: false } })).data.sendOn, false);
  await tap(ADA, 's'); assert.match(last().text, /switched off/);
  await tap(ADA, `dp:${plan.id}`); await tap(ADA, 'me'); assert.match(last().text, /switched off/);

  // Disconnect: the chat no longer sees the account and open orders can't be paid.
  await ada('/me/telegram', { method: 'POST', body: { sendOn: true, buyOn: true } });
  await tap(ADA, 'a'); await tap(ADA, 'me'); await tap(ADA, 'aa:100');
  const o7 = openOrder(ADA); assert.equal(o7.kind, 'buy');
  assert.equal((await ada('/me/telegram', { method: 'DELETE' })).data.linked, false);
  assert.ok([403, 409].includes((await pinPage({ initData: initData(ADA), id: o7.id, pin: '2580' })).status));
  await tap(ADA, 'bal'); assert.doesNotMatch(last().text, /Wallet:/);
});

test('PIN page and webhook are closed when the bot is not set up, and the page may be framed only by Telegram Web', async () => {
  const page = await fetch(base + '/tg/pin?o=x');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors https:\/\/web\.telegram\.org/);
  assert.equal(page.headers.get('x-frame-options'), null);
  const r = await pinPage({ initData: 'user=%7B%22id%22%3A1%7D&auth_date=1', id: 'x', pin: '2580' });
  assert.equal(r.status, 401);
});

test('daily reminders: Telegram and money links are in the rotation; the Telegram one skips customers already connected', async () => {
  const { dailyTopics, sendDailyNotice } = await import('../src/dailyNotice.js');
  const config = (await import('../src/config.js')).default;
  const list = dailyTopics();
  assert.ok(list.some(t => t.key === 'cashlink'));
  const i = list.findIndex(t => t.key === 'telegram');
  assert.ok(i >= 0, 'Telegram reminder is in the rotation when the bot is set up');
  assert.equal(list[i].link, 'app/profile?telegram=1');
  // Bola connects Telegram; Ada (disconnected above) doesn't.
  run('INSERT INTO tg_links (user_id, tg_id, tg_name, linked_at) VALUES ((SELECT id FROM users WHERE email = ?), ?, ?, ?)', 'bola@tg.test', '333', 'Bola', new Date().toISOString());
  let n = 20000; while (n % list.length !== i) n++;
  const was = config.alerts.dailyNotice; config.alerts.dailyNotice = true;
  run(`DELETE FROM settings WHERE key = 'dailyNotice'`);
  const r = sendDailyNotice({ force: true, at: new Date(n * 86_400_000 + 12 * 3600_000) });
  config.alerts.dailyNotice = was;
  assert.match(r.title, /Telegram/);
  assert.equal(r.notLinked, undefined);
  const got = email => get(`SELECT COUNT(*) AS n FROM notifications WHERE user_id = (SELECT id FROM users WHERE email = ?) AND title LIKE '%Telegram%' AND kind = 'deal'`, email).n;
  assert.equal(got('ada@tg.test'), 1);
  assert.equal(got('bola@tg.test'), 0);
});

test('a new bot token: the new bot name is used and connected customers are asked to connect again', async () => {
  const config = (await import('../src/config.js')).default;
  await bot.setupTgBot();
  assert.equal(bot.knownBotName(), 'mt_test_bot');
  assert.ok(sent.some(s => s.method === 'setWebhook' && s.body.secret_token === bot.tgSecret()));
  run(`INSERT OR REPLACE INTO tg_links (user_id, tg_id, tg_name, linked_at) VALUES ((SELECT id FROM users WHERE email = ?), ?, ?, ?)`, 'ada@tg.test', '111', 'Ada', new Date().toISOString());
  const old = config.tgbot.token;
  config.tgbot.token = '654321:NEWtokenNEWtokenNEWtokenNEW';
  try {
    await bot.setupTgBot();
    assert.equal(bot.knownBotName(), 'new_test_bot');
    assert.equal(get('SELECT COUNT(*) AS n FROM tg_links').n, 0);
    assert.ok(get(`SELECT 1 FROM notifications WHERE user_id = (SELECT id FROM users WHERE email = 'ada@tg.test') AND title = 'Please connect Telegram again'`));
    await bot.setupTgBot(); // restarting with the same token changes nothing
    assert.equal(get(`SELECT COUNT(*) AS n FROM notifications WHERE title = 'Please connect Telegram again'`).n, 2); // Ada and Bola, once each
  } finally { config.tgbot.token = old; }
});

test('first start after the bot ids were saved: an old bare bot name that differs still counts as a new bot', async () => {
  run(`DELETE FROM settings WHERE key IN ('tgbot_id', 'tgbot_name')`);
  run(`INSERT INTO settings (key, value, updated_at, updated_by) VALUES ('tgbot_name', 'Old_bot', ?, 'tgbot')`, new Date().toISOString());
  run(`INSERT OR REPLACE INTO tg_links (user_id, tg_id, tg_name, linked_at) VALUES ((SELECT id FROM users WHERE email = ?), ?, ?, ?)`, 'ada@tg.test', '111', 'Ada', new Date().toISOString());
  await bot.setupTgBot();
  assert.equal(bot.knownBotName(), 'mt_test_bot');
  assert.equal(get('SELECT COUNT(*) AS n FROM tg_links').n, 0);
  // Same bot on the next start: links are kept.
  run(`INSERT INTO tg_links (user_id, tg_id, tg_name, linked_at) VALUES ((SELECT id FROM users WHERE email = ?), ?, ?, ?)`, 'ada@tg.test', '111', 'Ada', new Date().toISOString());
  await bot.setupTgBot();
  assert.equal(get('SELECT COUNT(*) AS n FROM tg_links').n, 1);
});

test('closing an account refunds its open money links; the bot menu hides what the supplier does not sell', async () => {
  const { closeCashLinksFor } = await import('../src/routes/transfer.js');
  const ada = get(`SELECT * FROM users WHERE email = 'ada@tg.test'`);
  const open = get(`SELECT COUNT(*) AS n, COALESCE(SUM(amount_kobo), 0) AS k FROM cash_links WHERE user_id = ? AND status = 'open'`, ada.id);
  assert.ok(open.n >= 1);
  assert.equal(closeCashLinksFor(ada.id), open.n);
  assert.equal(get('SELECT wallet_kobo FROM users WHERE id = ?', ada.id).wallet_kobo, ada.wallet_kobo + open.k);
  assert.equal(closeCashLinksFor(ada.id), 0, 'only once');
  // Built-in names sent as button data are ignored, not crashes.
  run(`INSERT OR REPLACE INTO tg_links (user_id, tg_id, tg_name, linked_at) VALUES (?, '111', 'Ada', ?)`, ada.id, new Date().toISOString());
  await tap(111, 'cp:constructor'); await tap(111, 'dn:__proto__');
  assert.doesNotMatch(last().text, /Something went wrong/);
  await tap(111, 'more');
  const more = buttons(last()).map(b => b.text).join(' ');
  for (const t of ['Social Boost', 'Bulk buy', 'Auto top-up', 'Withdraw', 'Refer']) assert.match(more, new RegExp(t));
  await tap(111, 'ex');
  assert.ok(buttons(last()).some(b => b.callback_data?.startsWith('ee:')));
});

test('sign-in inside Telegram, Buy again, saved numbers, admin status, limit, announcement and held money links', async () => {
  const ada = get(`SELECT * FROM users WHERE email = 'ada@tg.test'`);
  run(`INSERT OR REPLACE INTO tg_links (user_id, tg_id, tg_name, linked_at) VALUES (?, '111', 'Ada', ?)`, ada.id, new Date().toISOString());
  const login = body => fetch(base + '/api/tg/login', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-MT-Client': 'web' }, body: JSON.stringify(body) });

  // /tg/app signs the connected customer in; others, stale or forged data are refused; only app routes are allowed.
  const ok = await login({ initData: initData(111), to: 'app/boost' });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).to, 'app/boost');
  const cookie = ok.headers.get('set-cookie').split(';')[0];
  const me = await fetch(base + '/api/me', { headers: { Cookie: cookie, 'X-MT-Client': 'web' } }).then(r => r.json());
  assert.equal(me.user.email, 'ada@tg.test');
  assert.equal(me.user.telegram, true);
  assert.equal((await (await login({ initData: initData(111), to: 'https://evil.example' })).json()).to, 'app');
  assert.equal((await login({ initData: initData(222) })).status, 403);
  assert.equal((await login({ initData: initData(111, { authDate: Math.floor(Date.now() / 1000) - 7200 }) })).status, 401);
  assert.equal((await login({ initData: initData(111, { token: '999:otherbotTOKENotherbotTOKEN' }) })).status, 401);
  const page = await fetch(base + '/tg/app?to=app/boost');
  assert.equal(page.status, 200); assert.match(page.headers.get('content-security-policy'), /frame-ancestors https:\/\/web\.telegram\.org/);
  // Bot buttons for app pages go through /tg/app.
  await tap(111, 'more');
  assert.ok(buttons(last()).every(b => !b.web_app || b.web_app.url.includes('/tg/app?to=app')));

  // Saved numbers: earlier purchases become buttons; tapping one works like typing it.
  run(`INSERT OR IGNORE INTO beneficiaries (id, user_id, kind, number, network, provider, label, created_at) VALUES ('bn1', ?, 'phone', '08051234567', 'Glo', 'Glo', '0805•••4567', ?)`, ada.id, new Date().toISOString());
  await tap(111, 'a');
  assert.ok(buttons(last()).some(b => b.callback_data === 'sv:08051234567'));
  await tap(111, 'sv:08051234567');
  assert.match(last().text, /Glo/);
  await tap(111, 'aa:100');
  const o1 = openOrder(111); assert.equal(JSON.parse(o1.body).phone, '08051234567');
  assert.equal((await pinPage({ initData: initData(111), id: o1.id, pin: '2580' })).status, 200);
  // Buy again from the receipt: the same order, priced again.
  const again = buttons(last()).find(b => b.callback_data === `ag:${o1.id}`);
  assert.ok(again, 'receipt has Buy again');
  await tap(111, again.callback_data);
  const o2 = openOrder(111);
  assert.notEqual(o2.id, o1.id); assert.equal(o2.body, o1.body); assert.equal(o2.amount_kobo, o1.amount_kobo);

  // Admin: status, the daily limit (saved, used at once), the one-time announcement.
  const st = bot.tgAdminStatus();
  assert.equal(st.ready, true); assert.ok(st.linked >= 1); assert.ok(st.ordersToday >= 1);
  assert.throws(() => bot.setTgSendDaily(-5), /from ₦0/);
  assert.equal(bot.setTgSendDaily(15000).sendDaily, 15000);
  assert.equal(get(`SELECT value FROM settings WHERE key = 'tg_send_daily'`).value, '15000');
  assert.equal((await ada_status()).sendDaily, 15000);
  bot.setTgSendDaily(20000);
  const before = get(`SELECT COUNT(*) AS n FROM notifications WHERE title = '✈️ New: use your wallet in Telegram'`).n;
  const r = bot.announceTg('Boss');
  assert.ok(r.bell >= 1);
  await new Promise(res => setTimeout(res, 50));
  assert.equal(get(`SELECT COUNT(*) AS n FROM notifications WHERE title = '✈️ New: use your wallet in Telegram'`).n - before, r.bell);
  assert.equal(get(`SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND title = '✈️ New: use your wallet in Telegram' AND created_at >= ?`, ada.id, new Date(Date.now() - 5000).toISOString()).n, 0, 'connected customers are skipped');
  assert.throws(() => bot.announceTg('Boss'), /already/);
  assert.equal(bot.tgAdminStatus().announced.by, 'Boss');

  // Held money links: counted in Admin › Money and cancellable by an admin (the sender is refunded).
  const T = await import('../src/routes/transfer.js');
  const u = get(`SELECT * FROM users WHERE id = ?`, ada.id);
  const l = await T.createCashLink(u, 300, '', '2580');
  const { moneyNow } = await import('../src/finance.js');
  assert.ok((await moneyNow()).owed.heldLinks >= 300);
  const listed = T.openCashLinksAdmin().find(x => x.amount === 300);
  assert.ok(listed); assert.equal(listed.from.email, 'ada@tg.test');
  const w = get('SELECT wallet_kobo FROM users WHERE id = ?', ada.id).wallet_kobo;
  T.adminCancelCashLink(listed.id, 'test');
  assert.equal(get('SELECT wallet_kobo FROM users WHERE id = ?', ada.id).wallet_kobo, w + 30000);
  assert.throws(() => T.adminCancelCashLink(listed.id), /already/);
  assert.ok(l.url);
});
async function ada_status() { return bot.tgLinkStatus(get(`SELECT id FROM users WHERE email = 'ada@tg.test'`).id); }
