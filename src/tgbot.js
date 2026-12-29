// Telegram customer bot: customers check their wallet, buy every service, send and request money by chatting.
// It is a separate bot from the owner's alert bot (src/telegram.js): TG_BOT_TOKEN, made with @BotFather.
//
// Safety:
//   - Nothing about an account is shown in a Telegram chat until the customer links it from the app (Settings ›
//     Telegram › Connect): a one-time link (t.me/<bot>?start=<token>, 15 minutes). One Telegram account per customer.
//   - Every payment is shown first with its price and needs the transaction PIN, typed on a page of our own website
//     that opens inside Telegram (a Telegram "mini app"). The PIN goes straight to this server, never into the chat.
//     The page proves who is asking with Telegram's signed initData (checked with the bot token), and each order is
//     single use for 10 minutes. Wrong PINs lock payments exactly like in the app.
//   - Money sent from Telegram (transfers, request payments, money links) has its own daily limit
//     (config.tgbot.sendDaily, ₦20,000) on top of the normal one; withdrawals stay in the app.
//   - Customers can switch buying, sending and alerts off, or unlink, in Settings › Connect Telegram.
import crypto from 'node:crypto';
import config from './config.js';
import { all, get, run, tx } from './db.js';
import { getTxn, getUser, publicTxn } from './ledger.js';
import { HttpError, maskPhone, newId, normalizePhone, isPhone, now, parseAmount } from './util.js';
import { NETWORKS, DISCOS, CABLE, EXAMS } from './catalog.js';
import { networkOf } from './bulk.js';
import { isVerified } from './security.js';
import provider from './providers/index.js';

const ORDER_TTL_MIN = 10, LINK_TTL_MIN = 15, STATE_TTL_MIN = 20;
const SEND_KINDS = ['send', 'payreq', 'cashlink'];
const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const N = k => `₦${(k / 100).toLocaleString('en-NG', { maximumFractionDigits: 2 })}`;
const esc = s => String(s ?? '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const first = u => String(u?.name || '').trim().split(/\s+/)[0] || '';

export const tgReady = () => /^\d+:[\w-]{20,}$/.test(config.tgbot.token);
/** Telegram sends this back in a header on every webhook call, so nobody else can post updates to us. */
export const tgSecret = () => sha('mt-tg-hook:' + config.tgbot.token).slice(0, 48);

/* ---------------- Bot API ---------------- */
let fetcher = (...a) => fetch(...a), fake = false;
export const setTgFetch = fn => { fake = !!fn; fetcher = fn || ((...a) => fetch(...a)); };
async function call(method, body = {}) {
  if (!tgReady()) throw new Error('TG_BOT_TOKEN is not set on the server.');
  if (process.env.NODE_TEST_CONTEXT && !fake) throw new Error('Blocked: tests must never call the real Telegram API.');
  const res = await fetcher(`https://api.telegram.org/bot${config.tgbot.token}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000),
  });
  const j = await res.json().catch(() => ({}));
  if (!j.ok) throw new Error(j.description || `Telegram error ${res.status}`);
  return j.result;
}
const safe = p => p.catch(err => { console.error('[tgbot]', err.message); return null; });
const kb = rows => ({ inline_keyboard: rows.filter(r => r && r.length) });
const btn = (text, data) => ({ text, callback_data: String(data).slice(0, 64) });
// App pages open through /tg/app, which signs the connected customer in with Telegram's signed data (no second login).
const appUrl = path => config.publicUrl + (path.startsWith('/#app') ? `/tg/app?to=${encodeURIComponent(path.slice(2))}` : path);
const webBtn = (text, path) => ({ text, web_app: { url: appUrl(path) } });
const urlBtn = (text, url) => ({ text, url });
const pairs = list => list.reduce((rows, b, i) => (i % 2 ? rows[rows.length - 1].push(b) : rows.push([b]), rows), []);
const say = (chatId, text, keyboard) => safe(call('sendMessage', { chat_id: chatId, text: String(text).slice(0, 4000), parse_mode: 'HTML', disable_web_page_preview: true, ...(keyboard ? { reply_markup: keyboard } : {}) }));

let botName = null, oldName = null;
const botId = () => config.tgbot.token.split(':')[0];
const saveSetting = (key, value) => run(`INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, 'tgbot') ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`, key, value, now());
/** The saved name, only if it belongs to the bot of the current token ("<bot id>:<username>"). */
const savedName = () => { const v = get(`SELECT value FROM settings WHERE key = 'tgbot_name'`)?.value || ''; const [id, name] = v.split(':'); return id === botId() && name ? name : null; };
/** The bot's @username (asked from Telegram once per token, then remembered). */
export async function botUsername({ fresh = false } = {}) {
  if (botName && !fresh) return botName;
  if (!fresh && savedName()) return (botName = savedName());
  const me = await call('getMe');
  botName = me.username;
  saveSetting('tgbot_name', `${botId()}:${botName}`);
  return botName;
}
export const knownBotName = () => botName || savedName();

/** A new bot token (a different bot): customers connected to the old bot must connect again, so they are told. */
async function switchedBot() {
  const last = get(`SELECT value FROM settings WHERE key = 'tgbot_id'`)?.value;
  saveSetting('tgbot_id', botId());
  const changed = last ? last !== botId() : oldName && oldName !== botName; // before bot ids were saved: the old name tells
  if (!changed) return 0;
  const users = all('SELECT user_id FROM tg_links');
  run('DELETE FROM tg_links'); run('DELETE FROM tg_state'); run(`UPDATE tg_orders SET status = 'cancelled' WHERE status = 'open'`);
  const { inbox } = await import('./inbox.js');
  for (const u of users) inbox(u.user_id, { title: 'Please connect Telegram again', body: `We moved to a new Telegram bot (@${botName}). Open Settings › Connect Telegram and tap Connect Telegram to use it.`, link: 'app/profile?telegram=1', kind: 'newDevice' });
  return users.length;
}

/** Points Telegram at our webhook and sets the bot's menu (run when the server starts). */
export async function setupTgBot() {
  if (!tgReady()) return;
  const prev = get(`SELECT value FROM settings WHERE key = 'tgbot_name'`)?.value || '';
  oldName = prev.includes(':') ? null : prev; // saved by the first version, as a bare name
  await botUsername({ fresh: true });
  const moved = await switchedBot();
  if (moved) console.log(`[tgbot] new bot: ${moved} customer(s) asked to connect again`);
  await call('setWebhook', { url: `${config.publicUrl}/api/webhooks/telegram`, secret_token: tgSecret(), allowed_updates: ['message', 'callback_query'] });
  await call('setMyCommands', { commands: [
    { command: 'menu', description: 'Everything you can do' }, { command: 'balance', description: 'Wallet balance' },
    { command: 'fund', description: 'How to add money' }, { command: 'history', description: 'Last transactions' }, { command: 'help', description: 'Help and support' },
  ] });
  if (config.publicUrl.startsWith('https://')) await call('setChatMenuButton', { menu_button: { type: 'web_app', text: 'Open app', web_app: { url: appUrl('/#app') } } });
}

/* ---------------- Admin › Settings › Telegram ---------------- */
const getSetting = key => { try { return JSON.parse(get('SELECT value FROM settings WHERE key = ?', key)?.value ?? 'null'); } catch { return null; } };
// The daily send limit chosen in Admin › Settings (overrides TG_SEND_DAILY).
try { const v = getSetting('tg_send_daily'); if (Number.isFinite(v)) config.tgbot.sendDaily = v; } catch { /* first start */ }
export function tgAdminStatus() {
  const day = lagosDayStart();
  return {
    ready: tgReady(), bot: knownBotName(), sendDaily: config.tgbot.sendDaily,
    linked: get('SELECT COUNT(*) AS n FROM tg_links').n,
    linkedToday: get('SELECT COUNT(*) AS n FROM tg_links WHERE linked_at >= ?', day).n,
    ordersToday: get(`SELECT COUNT(*) AS n FROM tg_orders WHERE status = 'done' AND created_at >= ?`, day).n,
    sentToday: get(`SELECT COALESCE(SUM(amount_kobo), 0) AS s FROM tg_orders WHERE status = 'done' AND kind IN ('send','payreq','cashlink') AND created_at >= ?`, day).s / 100,
    announced: getSetting('tg_announce'),
  };
}
export function setTgSendDaily(v) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > 500_000) throw new HttpError(400, 'Enter a whole amount from ₦0 to ₦500,000 (0 = no sending from Telegram).', { field: 'sendDaily' });
  saveSetting('tg_send_daily', JSON.stringify(n));
  config.tgbot.sendDaily = n;
  return tgAdminStatus();
}
/** Once: tells every verified customer who hasn't connected yet (bell, and email unless they turned reminders off). */
export function announceTg(by) {
  if (!tgReady()) throw new HttpError(503, 'Add TG_BOT_TOKEN first.', { code: 'SERVICE_OFF' });
  if (getSetting('tg_announce')) throw new HttpError(409, 'Customers were already told about the Telegram bot.', { code: 'ALREADY_SENT' });
  const users = all(`SELECT id, name, email, email_verified_at, email_reminders FROM users WHERE status = 'active' AND site_id IS NULL AND (email_verified_at IS NOT NULL OR phone_verified_at IS NOT NULL)
    AND id NOT IN (SELECT user_id FROM tg_links)`);
  const mails = users.filter(u => u.email_verified_at && u.email_reminders !== 0 && u.email && !/@deleted\.invalid$/.test(u.email));
  saveSetting('tg_announce', JSON.stringify({ at: now(), by, bell: users.length, emails: mails.length })); // first, so it can never go twice
  const bot = knownBotName();
  const title = '✈️ New: use your wallet in Telegram';
  const body = 'Connect your Telegram account once (Settings › Connect Telegram). Then buy data, airtime and bills, send money and get your alerts by chatting. Every payment still needs your PIN.';
  import('./inbox.js').then(({ inbox }) => { for (const u of users) inbox(u.id, { title, body, link: 'app/profile?telegram=1', kind: 'deal' }); });
  // Emails go out one by one in the background, so the mail service isn't flooded.
  (async () => {
    const { mailNotice } = await import('./mailer.js');
    for (const u of mails) {
      const first = String(u.name || '').trim().split(/\s+/)[0] || 'there';
      await mailNotice(u.email, { subject: `New: use your ${config.brand} wallet in Telegram`, title: 'Your wallet, now in Telegram',
        intro: `Hi ${first}, you can now check your balance, buy data, airtime and bills, send money and get your alerts by chatting with our Telegram bot${bot ? ` (@${bot})` : ''}.`,
        rows: [['How to start', 'Settings › Connect Telegram'], ['Safety', 'Every payment needs your PIN']],
        note: 'We will never ask for your PIN in a chat. Don’t want emails like this? Turn off reminders in Profile & settings.',
        button: [`${config.publicUrl}/#app/profile?telegram=1`, 'Connect Telegram'] }).catch(() => {});
      await new Promise(r => setTimeout(r, 400));
    }
    console.log(`[tgbot] announcement: ${users.length} bell, ${mails.length} email(s)`);
  })().catch(err => console.error('[tgbot] announce', err.message));
  return { bell: users.length, emails: mails.length };
}

/* ---------------- Linking ---------------- */
export async function createTgLink(userId) {
  if (!tgReady()) throw new HttpError(503, 'Telegram is not available right now.', { code: 'SERVICE_OFF' });
  const token = crypto.randomBytes(16).toString('base64url');
  tx(() => {
    run('DELETE FROM tg_link_tokens WHERE user_id = ? OR expires_at < ?', userId, now());
    run('INSERT INTO tg_link_tokens (token_hash, user_id, expires_at) VALUES (?,?,?)', sha(token), userId, new Date(Date.now() + LINK_TTL_MIN * 60_000).toISOString());
  });
  const name = await botUsername();
  // app: opens the Telegram app straight away (no empty browser tab is left behind); url: the web fallback.
  return { url: `https://t.me/${name}?start=${token}`, app: `tg://resolve?domain=${name}&start=${token}`, bot: name, expiresIn: LINK_TTL_MIN };
}
export function tgLinkStatus(userId) {
  const l = get('SELECT * FROM tg_links WHERE user_id = ?', userId);
  return {
    available: tgReady(), bot: knownBotName(), sendDaily: config.tgbot.sendDaily, linked: !!l,
    ...(l ? { name: l.tg_name || 'Telegram', buyOn: !!l.buy_on, sendOn: !!l.send_on, alertsOn: !!l.alerts_on, linkedAt: l.linked_at } : {}),
  };
}
export function updateTgLink(userId, { buyOn, sendOn, alertsOn } = {}) {
  if (!get('SELECT 1 FROM tg_links WHERE user_id = ?', userId)) throw new HttpError(404, 'Telegram is not connected.');
  for (const [col, v] of [['buy_on', buyOn], ['send_on', sendOn], ['alerts_on', alertsOn]]) if (v !== undefined) run(`UPDATE tg_links SET ${col} = ? WHERE user_id = ?`, v ? 1 : 0, userId);
  return tgLinkStatus(userId);
}
export function unlinkTg(userId) {
  const l = get('SELECT * FROM tg_links WHERE user_id = ?', userId);
  run('DELETE FROM tg_links WHERE user_id = ?', userId);
  run(`UPDATE tg_orders SET status = 'cancelled' WHERE user_id = ? AND status = 'open'`, userId);
  if (l && tgReady()) say(l.tg_id, `This Telegram is no longer connected to your ${esc(config.brand)} account.`);
}

async function tryLink(tgId, from, token) {
  const since = new Date(Date.now() - 3600_000).toISOString();
  if (get('SELECT COUNT(*) AS n FROM tg_tries WHERE tg_id = ? AND at >= ?', 'link:' + tgId, since).n >= 5) return say(tgId, 'Too many tries. Please wait an hour, then connect again from the app.');
  const row = get('SELECT * FROM tg_link_tokens WHERE token_hash = ? AND expires_at > ?', sha(token), now());
  if (!row) {
    run('INSERT INTO tg_tries (tg_id, at) VALUES (?,?)', 'link:' + tgId, now());
    return say(tgId, `That connect link has expired or was already used. In the ${esc(config.brand)} app, open <b>Settings › Connect Telegram</b> and tap <b>Connect Telegram</b> again.`);
  }
  const user = getUser(row.user_id);
  if (!user || user.status !== 'active') return say(tgId, 'This account can’t be connected. Please contact support.');
  const name = [from.first_name, from.last_name].filter(Boolean).join(' ') || (from.username ? '@' + from.username : 'Telegram');
  tx(() => {
    run('DELETE FROM tg_link_tokens WHERE user_id = ?', user.id);
    run('DELETE FROM tg_links WHERE tg_id = ? OR user_id = ?', tgId, user.id); // one Telegram per account, one account per Telegram
    run('INSERT INTO tg_links (user_id, tg_id, tg_name, linked_at) VALUES (?,?,?,?)', user.id, tgId, name.slice(0, 60), now());
  });
  const { inbox } = await import('./inbox.js');
  inbox(user.id, { title: 'Telegram connected', body: `${name} can now use your wallet in Telegram. Every payment needs your PIN. Not you? Disconnect it in Settings › Connect Telegram.`, link: 'app/profile', kind: 'newDevice' });
  await say(tgId, `✅ Connected to <b>${esc(user.name)}</b>’s ${esc(config.brand)} account.\nEvery payment needs your PIN on a secure ${esc(config.brand)} page. Never type your PIN in the chat.`);
  return menu(tgId, user);
}

/* ---------------- State ---------------- */
const setState = (tgId, state) => (state
  ? run(`INSERT INTO tg_state (tg_id, state, updated_at) VALUES (?,?,?) ON CONFLICT(tg_id) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at`, tgId, JSON.stringify(state), now())
  : run('DELETE FROM tg_state WHERE tg_id = ?', tgId));
const getState = tgId => {
  const r = get('SELECT * FROM tg_state WHERE tg_id = ? AND updated_at > ?', tgId, new Date(Date.now() - STATE_TTL_MIN * 60_000).toISOString());
  try { return r ? JSON.parse(r.state) : null; } catch { return null; }
};
function tooMany(tgId) { // at most 40 messages or taps in 10 minutes from one Telegram account
  run('DELETE FROM tg_tries WHERE at < ?', new Date(Date.now() - 3600_000).toISOString());
  run('INSERT INTO tg_tries (tg_id, at) VALUES (?,?)', tgId, now());
  return get('SELECT COUNT(*) AS n FROM tg_tries WHERE tg_id = ? AND at >= ?', tgId, new Date(Date.now() - 10 * 60_000).toISOString()).n > 40;
}

/* ---------------- Menus ---------------- */
const on = k => config.services[k] !== false;
const has = (o, k) => !!o && Object.hasOwn(o, k); // never match built-in names ("constructor") sent as button data
const rechargeOk = () => on('recharge') && typeof provider.buyRechargePins === 'function';
const bettingOk = () => on('betting') && typeof provider.fundBetting === 'function';
function menu(tgId, user, intro) {
  const rows = [
    [btn('💰 Balance', 'bal'), btn('🏦 Fund wallet', 'fund')],
    [on('data') && btn('📶 Data', 'd'), on('airtime') && btn('📞 Airtime', 'a')].filter(Boolean),
    [on('electricity') && btn('💡 Electricity', 'e'), on('cable') && btn('📺 Cable TV', 'c')].filter(Boolean),
    [on('exam') && btn('🎓 Exam PINs', 'ex'), rechargeOk() && btn('🎟 Recharge cards', 'r')].filter(Boolean),
    [bettingOk() && btn('⚽ Betting', 'b'), btn('🧾 History', 'hist')].filter(Boolean),
    ...(config.transfer.enabled ? [[btn('💸 Send money', 's'), btn('🙏 Request money', 'q')], [btn('🔗 Send by link', 'l'), btn('➕ More', 'more')]] : [[btn('➕ More', 'more')]]),
  ];
  return say(tgId, intro || `Hi ${esc(first(user))} 👋 What would you like to do?`, kb(rows));
}
const backRow = () => [btn('⬅️ Menu', 'm')];
const lagosDayStart = () => { const d = new Date(Date.now() + 3600_000); d.setUTCHours(0, 0, 0, 0); return new Date(d.getTime() - 3600_000).toISOString(); };
const tgSentToday = userId => get(`SELECT COALESCE(SUM(amount_kobo), 0) AS s FROM tg_orders WHERE user_id = ? AND kind IN ('send','payreq','cashlink') AND status IN ('processing','done') AND created_at >= ?`, userId, lagosDayStart()).s;
const sendRoom = userId => Math.max(0, config.tgbot.sendDaily * 100 - tgSentToday(userId));
const amountIn = t => { const m = /(\d[\d,]*(?:\.\d+)?)/.exec(String(t || '').replace(/(?:\+?234|0)[789][01]\d{8}/g, '')); return m ? parseAmount(m[1].replace(/,/g, '')) : NaN; };
const phoneIn = t => { const m = /(?:\+?234|0)[789][01]\d{8}/.exec(String(t || '').replace(/[\s-]/g, '')); return m ? normalizePhone(m[0]) : null; };
/** Saved numbers (from earlier purchases) as buttons: tapping one is the same as typing it. */
function savedRows(user, kind, provider = null, skip = null) {
  return all('SELECT number, network, label FROM beneficiaries WHERE user_id = ? AND kind = ? AND (? IS NULL OR provider = ?) ORDER BY created_at DESC LIMIT 8', user.id, kind, provider, provider)
    .filter(b => b.number !== skip && /^[\w-]{3,30}$/.test(b.number)).slice(0, 4)
    .map(b => [btn(kind === 'phone' ? `📒 ${b.network ? b.network + ' ' : ''}${b.number}` : `📒 ${b.label}`, `sv:${b.number}`)]);
}
const amountButtons = (prefix, list) => pairs(list.map(v => btn(N(v * 100), `${prefix}:${v}`))).concat([backRow()]);

async function catalog(user) { const { publicCatalog } = await import('./routes/public.js'); return publicCatalog(user); }
const catalogPlans = async user => (await catalog(user)).plans;

/* ---------------- Orders ---------------- */
/** Saves an order and shows it with its price and a "Pay with PIN" button that opens our PIN page in Telegram. */
async function offer(tgId, user, kind, body, title, amountKobo, lines) {
  const id = newId('tg');
  run(`INSERT INTO tg_orders (id, user_id, tg_id, kind, body, title, amount_kobo, created_at, expires_at) VALUES (?,?,?,?,?,?,?,?,?)`,
    id, user.id, tgId, kind, JSON.stringify(body), title.slice(0, 120), amountKobo, now(), new Date(Date.now() + ORDER_TTL_MIN * 60_000).toISOString());
  setState(tgId, null);
  const fresh = getUser(user.id);
  const text = [...lines, '', `💳 Wallet: <b>${N(fresh.wallet_kobo)}</b>`];
  if (fresh.wallet_kobo < amountKobo) text.push(`⚠️ You need ${N(amountKobo - fresh.wallet_kobo)} more. Tap <b>Fund wallet</b> first.`);
  text.push('', `Tap below to pay with your PIN (valid ${ORDER_TTL_MIN} minutes).`);
  return say(tgId, text.join('\n'), kb([[webBtn(`🔒 Pay ${N(amountKobo)} with PIN`, `/tg/pin?o=${id}`)], [btn('✖️ Cancel', `cx:${id}`)]]));
}
const SHOW_FIELDS = /^(network|plan|validity|phone number|phone|disco|meter|meter type|customer|name|address|provider|package|smartcard|exam|quantity|profile code|betting company|customer id|account name|card value|value)$/i;
async function offerBuy(tgId, user, link, b) {
  if (!link.buy_on) return say(tgId, 'Buying in Telegram is switched off for your account. Turn it on in the app: Settings › Connect Telegram.', kb([backRow()]));
  if (on(b.service) === false) return say(tgId, 'This service is paused for a short while. Please try again later.', kb([backRow()]));
  const { builders } = await import('./routes/services.js');
  let order;
  try { order = await builders[b.service](b, user); } catch (err) { return say(tgId, `❌ ${esc(err.message)}`, kb([backRow()])); }
  const total = order.amountKobo + (order.feeKobo || 0);
  const lines = [`<b>${esc(order.title)}</b>`, ...order.fields.filter(([k]) => SHOW_FIELDS.test(k)).map(([k, v]) => `${esc(k)}: <b>${esc(v)}</b>`)];
  if (order.feeKobo) lines.push(`Service fee: ${N(order.feeKobo)}`);
  lines.push(`Total: <b>${N(total)}</b>`);
  return offer(tgId, user, 'buy', b, order.title, total, lines);
}
function sendBlocked(tgId, link, amountKobo) {
  if (!config.transfer.enabled) return say(tgId, 'Sending money is paused right now.', kb([backRow()]));
  if (!link.send_on) return say(tgId, 'Sending money from Telegram is switched off for your account. Turn it on in the app: Settings › Connect Telegram.', kb([backRow()]));
  if (amountKobo > sendRoom(link.user_id)) return say(tgId, `From Telegram you can send up to ${N(config.tgbot.sendDaily * 100)} a day (${N(sendRoom(link.user_id))} left today). For more, use the app.`, kb([[webBtn('Open the app', '/#app/send')], backRow()]));
  return null;
}

/** Runs a paid order after the PIN page checked the PIN. Returns the text shown on the page; the chat gets the receipt. */
async function execute(o, user, link) {
  const b = JSON.parse(o.body);
  if (o.kind === 'buy') {
    if (!link.buy_on) throw new HttpError(403, 'Buying in Telegram is switched off for your account.');
    const { performPurchase, builders } = await import('./routes/services.js');
    if (['data', 'airtime', 'exam', 'recharge'].includes(b.service)) { // these price without asking the supplier: never charge more than the chat showed
      const now2 = await builders[b.service](b, user);
      if (now2.amountKobo + (now2.feeKobo || 0) > o.amount_kobo) throw new HttpError(409, 'The price changed since we showed it. Start again in the chat to see the new price.', { code: 'PRICE_CHANGED' });
    }
    const r = await performPurchase(user, b, { pinChecked: true });
    const t = r.body.transaction;
    const bal = N(getUser(user.id).wallet_kobo);
    if (r.status === 200) {
      const vals = t.secret?.values || [], secret = vals.length ? [`${esc(t.secret.label || 'Your PIN')}:`, ...vals.slice(0, 10).map(v => `<code>${esc(v)}</code>`), ...(vals.length > 10 ? [`…and ${vals.length - 10} more in the app (History).`] : [])] : [];
      await say(o.tg_id, [`✅ <b>${esc(t.title)}</b>`, ...secret, `${N(Math.round(t.total * 100))} · Ref <code>${esc(t.ref)}</code>`, `Wallet: ${bal}`].join('\n'),
        kb([...(b.service === 'recharge' ? [[webBtn('🖨 Print the cards', '/#app/history')]] : []), [btn('🔁 Buy again', `ag:${o.id}`)], [btn('🧾 History', 'hist'), btn('⬅️ Menu', 'm')]]));
      return { ok: true, ref: t.ref, message: `Done: ${t.title}` };
    }
    if (r.status === 202) {
      await say(o.tg_id, `⏳ <b>${esc(t.title)}</b> is processing. We’ll confirm it shortly; if it doesn’t go through, the money comes back to your wallet.\nRef <code>${esc(t.ref)}</code>`, kb([backRow()]));
      return { ok: true, ref: t.ref, message: 'Processing. We’ll confirm in the chat.' };
    }
    throw new HttpError(502, r.body.error || 'This order couldn’t be completed. If any money was taken, it has been returned to your wallet.');
  }
  const blocked = !config.transfer.enabled ? 'Sending money is paused right now.' : !link.send_on ? 'Sending money from Telegram is switched off for your account.'
    : tgSentToday(user.id) > config.tgbot.sendDaily * 100 /* this order already counts (processing) */ ? `This would go over your Telegram daily limit of ${N(config.tgbot.sendDaily * 100)}.` : null;
  if (blocked) throw new HttpError(403, blocked, { code: 'TG_SEND_LIMIT' });
  const T = await import('./routes/transfer.js');
  if (o.kind === 'send') {
    const to = T.findRecipient(b.to, user);
    const ids = await T.sendMoney(user, to, b.amount, b.note || '', null, { pinChecked: true });
    const ref = getTxn(ids.out).ref;
    await say(o.tg_id, `✅ Sent <b>${N(b.amount * 100)}</b> to <b>${esc(T.shortName(to.name))}</b>.\nRef <code>${esc(ref)}</code> · Wallet: ${N(getUser(user.id).wallet_kobo)}`, kb([backRow()]));
    return { ok: true, ref, message: `Sent ${N(b.amount * 100)} to ${T.shortName(to.name)}` };
  }
  if (o.kind === 'payreq') {
    const r = T.requestFor(user, b.reqId);
    if (r.to_user !== user.id) throw new HttpError(404, 'This request wasn’t found.');
    const to = get(`SELECT * FROM users WHERE id = ? AND status = 'active'`, r.from_user);
    if (!to) throw new HttpError(409, 'This customer can’t receive money right now.');
    const ids = await T.sendMoney(user, to, r.amount_kobo / 100, r.note || '', null, { reqId: r.id, pinChecked: true });
    const ref = getTxn(ids.out).ref;
    await say(o.tg_id, `✅ Paid <b>${N(r.amount_kobo)}</b> to <b>${esc(T.shortName(to.name))}</b>.\nRef <code>${esc(ref)}</code> · Wallet: ${N(getUser(user.id).wallet_kobo)}`, kb([backRow()]));
    return { ok: true, ref, message: `Paid ${N(r.amount_kobo)} to ${T.shortName(to.name)}` };
  }
  if (o.kind === 'cashlink') {
    const l = await T.createCashLink(user, b.amount, b.note || '', null, { pinChecked: true, via: 'telegram' });
    const share = `https://t.me/share/url?url=${encodeURIComponent(l.url)}&text=${encodeURIComponent(`I sent you ${N(l.amount * 100)} on ${config.brand}. Tap to claim it:`)}`;
    await say(o.tg_id, `🔗 Your money link for <b>${N(l.amount * 100)}</b>:\n${esc(l.url)}\n\nSend it only to the right person: whoever opens it first can claim it. Not claimed in ${T.LINK_DAYS} days? It comes back to you. Cancel it any time in the app (Send money).`,
      kb([[urlBtn('📤 Share in Telegram', share)], [urlBtn('💬 Share on WhatsApp', `https://wa.me/?text=${encodeURIComponent(`I sent you ${N(l.amount * 100)} on ${config.brand}. Tap to claim it: ${l.url}`)}`)], backRow()]));
    return { ok: true, message: 'Your link is in the chat. Share it now.' };
  }
  throw new HttpError(400, 'Unknown order.');
}

/* ---------------- The PIN page (Telegram mini app) ---------------- */
/** Checks Telegram's signed launch data and returns the Telegram user id. */
export function checkInitData(raw, { maxAgeSec = 24 * 3600 } = {}) {
  const p = new URLSearchParams(String(raw || ''));
  const hash = p.get('hash');
  if (!hash || !tgReady()) throw new HttpError(401, 'Open this page from the bot in Telegram.', { code: 'TG_AUTH' });
  p.delete('hash');
  const data = [...p.entries()].map(([k, v]) => `${k}=${v}`).sort().join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(config.tgbot.token).digest();
  const want = Buffer.from(crypto.createHmac('sha256', secret).update(data).digest('hex'));
  const got = Buffer.from(hash);
  if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) throw new HttpError(401, 'Open this page from the bot in Telegram.', { code: 'TG_AUTH' });
  if (!(Number(p.get('auth_date')) * 1000 > Date.now() - maxAgeSec * 1000)) throw new HttpError(401, 'This page has expired. Tap the button in the chat again.', { code: 'TG_AUTH' });
  let user; try { user = JSON.parse(p.get('user') || '{}'); } catch { user = {}; }
  if (!user.id) throw new HttpError(401, 'Open this page from the bot in Telegram.', { code: 'TG_AUTH' });
  return String(user.id);
}
function orderFor(initData, id) {
  const tgId = checkInitData(initData);
  const o = get('SELECT * FROM tg_orders WHERE id = ?', String(id || ''));
  if (!o || o.tg_id !== tgId) throw new HttpError(404, 'This payment wasn’t found. Start again in the chat.', { code: 'TG_ORDER' });
  return o;
}
/** /tg/app: signs in the customer whose Telegram is connected (signed data no older than an hour). */
export const SAFE_ROUTE = /^app(?:\/[\w-]+)?(?:\?[\w=&%.-]*)?$/;
export function tgLogin(initData) {
  const tgId = checkInitData(initData, { maxAgeSec: 3600 });
  const link = get('SELECT * FROM tg_links WHERE tg_id = ?', tgId);
  const user = link && getUser(link.user_id);
  if (!user || user.status !== 'active') throw new HttpError(403, 'Connect Telegram in the app first: Settings › Connect Telegram.', { code: 'TG_UNLINKED' });
  return user;
}
export function miniOrder(initData, id) {
  const o = orderFor(initData, id);
  const status = o.status === 'open' && o.expires_at <= now() ? 'expired' : o.status;
  return { id: o.id, title: o.title, amount: o.amount_kobo / 100, status, brand: config.brand };
}
export async function payOrder(initData, id, pin) {
  const o = orderFor(initData, id);
  if (o.status !== 'open' || o.expires_at <= now()) throw new HttpError(409, o.status === 'open' ? 'This payment expired. Start again in the chat to get a fresh price.' : 'This payment was already used or cancelled.', { code: 'TG_ORDER_CLOSED' });
  const user = getUser(o.user_id);
  const link = get('SELECT * FROM tg_links WHERE user_id = ? AND tg_id = ?', o.user_id, o.tg_id);
  if (!user || user.status !== 'active' || !link) throw new HttpError(403, 'This Telegram is no longer connected to the account.', { code: 'TG_UNLINKED' });
  if (SEND_KINDS.includes(o.kind) && o.amount_kobo > sendRoom(user.id)) throw new HttpError(403, `This would go over your Telegram daily limit of ${N(config.tgbot.sendDaily * 100)}.`, { code: 'TG_SEND_LIMIT' });
  const { checkPin } = await import('./routes/services.js');
  await checkPin(user, String(pin || '').trim()); // wrong PINs count and lock, exactly like in the app
  // Single use: only one request can move it from open to processing, and only before it expires.
  if (!run(`UPDATE tg_orders SET status = 'processing' WHERE id = ? AND status = 'open' AND expires_at > ?`, o.id, now()).changes) {
    throw new HttpError(409, 'This payment was already used.', { code: 'TG_ORDER_CLOSED' });
  }
  const win = { from: Date.now(), to: Infinity };
  quiet.set(user.id, win); // alerts made while this runs: the chat gets the bot's receipt instead
  try {
    const r = await execute(o, user, link);
    run(`UPDATE tg_orders SET status = 'done', ref = ? WHERE id = ?`, r.ref || null, o.id);
    return r;
  } catch (err) {
    run(`UPDATE tg_orders SET status = 'failed' WHERE id = ?`, o.id);
    say(o.tg_id, `❌ ${esc(err.code === 'INSUFFICIENT' ? `Not enough money in your wallet (${N(getUser(user.id).wallet_kobo)}). Tap Fund wallet to top up.` : err.message)}`, kb([[btn('🏦 Fund wallet', 'fund'), btn('⬅️ Menu', 'm')]]));
    throw err;
  } finally {
    win.to = Date.now();
    setTimeout(() => { if (quiet.get(user.id) === win) quiet.delete(user.id); }, 10_000).unref?.();
  }
}

/* ---------------- Alerts from the bell ---------------- */
const quiet = new Map(); // userId → { from, to }: the time a Telegram payment ran
/** Sends a bell notification to the customer's Telegram too (if connected and alerts are on). Never throws. */
export function tgNotify(userId, { title, body = '', link = 'app', at = Date.now() }) {
  try {
    const q = quiet.get(userId);
    if (!tgReady() || (q && at >= q.from && at <= q.to)) return;
    const l = get('SELECT * FROM tg_links WHERE user_id = ? AND alerts_on = 1', userId);
    if (!l) return;
    const req = /^app\/send\?req=([\w-]+)$/.exec(String(link || ''));
    const keyboard = req && l.send_on ? kb([[btn('💸 Pay', `pr:${req[1]}`), btn('✖️ Decline', `dr:${req[1]}`)]]) : kb([[webBtn('Open', `/#${link || 'app'}`)]]);
    say(l.tg_id, `🔔 <b>${esc(title)}</b>${body ? `\n${esc(body)}` : ''}`, keyboard);
  } catch (err) { console.error('[tgbot] alert', err.message); }
}

/* ---------------- Incoming updates ---------------- */
export async function handleUpdate(u) {
  if (!u || u.update_id == null) return;
  const uid = String(u.update_id);
  if (get('SELECT 1 FROM tg_seen WHERE update_id = ?', uid)) return; // Telegram can deliver the same update twice
  run('INSERT INTO tg_seen (update_id, at) VALUES (?,?)', uid, now());
  if (Math.random() < 0.02) run('DELETE FROM tg_seen WHERE at < ?', new Date(Date.now() - 3 * 86_400_000).toISOString());
  const m = u.message, cq = u.callback_query;
  const from = m?.from || cq?.from, chat = m?.chat || cq?.message?.chat;
  if (!from || !chat || chat.type !== 'private' || from.is_bot) return; // only one-to-one chats
  const tgId = String(from.id);
  if (cq) safe(call('answerCallbackQuery', { callback_query_id: cq.id }));
  if (tooMany(tgId)) return;
  try { await route(tgId, from, m ? String(m.text || '').trim() : '', cq ? String(cq.data || '') : ''); }
  catch (err) { console.error('[tgbot]', err.message); say(tgId, '❌ Something went wrong. Please try again.', kb([backRow()])); }
}

async function route(tgId, from, text, data) {
  const start = /^\/start(?:\s+([A-Za-z0-9_-]{16,64}))?$/.exec(text);
  if (start?.[1]) return tryLink(tgId, from, start[1]);
  const link = get('SELECT * FROM tg_links WHERE tg_id = ?', tgId);
  const user = link && getUser(link.user_id);
  if (!link || !user) {
    return say(tgId, `Hello${from.first_name ? ' ' + esc(from.first_name) : ''} 👋 This is <b>${esc(config.brand)}</b>: data, airtime, bills and more from one wallet.\n\n<b>Already a customer?</b> In the app, open <b>Settings › Connect Telegram</b> and tap <b>Connect Telegram</b>.\n<b>New here?</b> Create a free account, then connect Telegram from Settings.`,
      kb([[webBtn('✨ Create a free account', '/#signup')], [webBtn('🔑 Log in', '/#login')]]));
  }
  run('UPDATE tg_links SET last_msg_at = ? WHERE user_id = ?', now(), user.id);
  if (user.status !== 'active') return say(tgId, 'This account is on hold. Please contact support.');
  if (data.startsWith('sv:')) { text = data.slice(3); data = ''; } // a saved number tapped = typed
  const lower = text.toLowerCase();
  const st = getState(tgId);

  // Everyday commands
  if (data === 'm' || /^\/(start|menu)\b/.test(lower) || /^(hi|hello|hey|menu|start|good (morning|afternoon|evening))\b/.test(lower)) { setState(tgId, null); return menu(tgId, user); }
  if (data === 'bal' || /^\/balance\b|^(bal|balance|wallet)\b/.test(lower)) {
    const u2 = getUser(user.id);
    return say(tgId, `💰 Wallet: <b>${N(u2.wallet_kobo)}</b>${u2.rewards_kobo ? `\n🎁 Rewards: ${N(u2.rewards_kobo)}` : ''}${u2.points ? `\n🔥 Points: ${u2.points}` : ''}`, kb([[btn('🏦 Fund wallet', 'fund'), btn('🧾 History', 'hist')], backRow()]));
  }
  if (data === 'fund' || /^\/fund\b|^(fund|top ?up|deposit|account( number)?)\b/.test(lower)) {
    const u2 = getUser(user.id);
    return say(tgId, u2.dva_number ? `🏦 Transfer any amount to your own account:\n<b><code>${esc(u2.dva_number)}</code></b>\n${esc(u2.dva_bank)} · ${esc(u2.dva_name)}\nIt lands in your wallet automatically, usually within a minute.` : 'Fund your wallet in the app with card, bank transfer or USSD.',
      kb([[webBtn('💳 Fund in the app', '/#app/fund')], backRow()]));
  }
  if (data === 'hist' || /^\/history\b|^(history|transactions)\b/.test(lower)) {
    const rows = all('SELECT * FROM transactions WHERE user_id = ? ORDER BY created_at DESC LIMIT 6', user.id).map(publicTxn);
    return say(tgId, rows.length ? `🧾 <b>Last ${rows.length}</b>\n${rows.map(r => `${r.status === 'success' ? '✅' : r.status === 'pending' || r.status === 'held' ? '⏳' : r.status === 'refunded' ? '↩️' : '❌'} ${esc(r.title)} · ${r.direction === 'credit' ? '+' : '−'}₦${r.total.toLocaleString('en-NG')}`).join('\n')}` : 'No transactions yet.',
      kb([[webBtn('See all in the app', '/#app/history')], backRow()]));
  }
  if (/^\/help\b|^help\b/.test(lower)) {
    return say(tgId, `Tap <b>Menu</b> to buy or send. Every payment opens a secure ${esc(config.brand)} page for your PIN: never type your PIN in the chat, and our staff will never ask for it.\nNeed a person? WhatsApp +${esc(config.support.whatsapp)} or ${esc(config.support.email)}.`, kb([backRow()]));
  }
  if (data.startsWith('cx:')) { run(`UPDATE tg_orders SET status = 'cancelled' WHERE id = ? AND tg_id = ? AND status = 'open'`, data.slice(3), tgId); setState(tgId, null); return menu(tgId, user, 'Cancelled. What next?'); }
  if (data === 'more') {
    const sellOpen = config.sellAirtime?.enabled && Object.values(config.sellAirtime.networks || {}).some(n => n.enabled && n.number);
    const items = [['🚀 Social Boost', 'boost', 'boost'], ['🔢 Virtual numbers', 'numbers', 'otp'], ['👤 Buy accounts', 'accounts', 'accounts'], ['✉️ Bulk SMS', 'sms', 'sms'],
      ['🌐 Smile internet', 'internet', typeof provider.buySmile === 'function' ? 'internet' : false], ['📦 Bulk buy', 'bulk', 'data'], ['🔁 Auto top-up', 'auto', 'data'],
      ['🎁 Gift by link', 'gift', 'data'], ['💸 Sell airtime', 'sell', sellOpen ? null : false], ['📈 Invest & Earn', 'savings', null], ['🏪 Earn & agent', 'earn', null],
      ['🤝 Refer friends', 'referrals', null], ['🏧 Withdraw to bank', 'withdraw', null], ['⚙️ Settings', 'profile', null]].filter(([, , k]) => k !== false && (!k || on(k)));
    return say(tgId, 'These open in the app inside Telegram (log in once):', kb([...pairs(items.map(([t, p]) => webBtn(t, `/#app/${p}`))), backRow()]));
  }

  // Everything below moves money or buys: verified accounts with a PIN only.
  if (!isVerified(user)) return say(tgId, 'Please verify your account in the app first.', kb([[webBtn('Open the app', '/#app')]]));
  if (!user.pin_hash) return say(tgId, 'Set your 4-digit transaction PIN in the app first (Settings › Transaction PIN). Then you can pay here.', kb([[webBtn('Set my PIN', '/#app/profile')]]));

  /* Buy again (button on a receipt): the same order, priced again */
  if (data.startsWith('ag:')) {
    const prev = get(`SELECT * FROM tg_orders WHERE id = ? AND tg_id = ? AND kind = 'buy'`, data.slice(3), tgId);
    if (!prev) return menu(tgId, user);
    const b = JSON.parse(prev.body);
    if (['electricity', 'cable', 'betting'].includes(b.service)) await say(tgId, '🔎 Checking…');
    return offerBuy(tgId, user, link, b);
  }

  /* Data: network → plan type → plan → number */
  if (data === 'd') return say(tgId, '📶 <b>Buy data</b>: which network?', kb([...pairs(Object.keys(NETWORKS).map(n => btn(n, `dn:${n}`))), backRow()]));
  if (data.startsWith('dn:')) {
    const net = data.slice(3); if (!has(NETWORKS, net)) return menu(tgId, user);
    const types = [...new Set((await catalogPlans(user)).filter(p => p.network === net).map(p => p.type))];
    if (!types.length) return say(tgId, `No ${esc(net)} plans right now.`, kb([backRow()]));
    return say(tgId, `📶 ${esc(net)}: which kind of plan?`, kb([...pairs(types.map(t => btn(t, `dt:${net}:${t}`.slice(0, 64)))), backRow()]));
  }
  if (data.startsWith('dt:')) {
    const [, net, type] = data.split(':');
    const plans = (await catalogPlans(user)).filter(p => p.network === net && p.type === type).sort((a, b) => a.price - b.price).slice(0, 30);
    if (!plans.length) return say(tgId, 'No plans of this kind right now.', kb([backRow()]));
    return say(tgId, `📶 ${esc(net)} ${esc(type)} plans:`, kb([...plans.map(p => [btn(`${p.size} · ₦${p.price.toLocaleString('en-NG')} · ${p.validity}`, `dp:${p.id}`)]), backRow()]));
  }
  if (data.startsWith('dp:')) {
    const plan = (await catalogPlans(user)).find(p => p.id === data.slice(3));
    if (!plan) return say(tgId, 'That plan is no longer available.', kb([backRow()]));
    setState(tgId, { step: 'd_phone', planId: plan.id });
    return say(tgId, `${esc(plan.network)} ${esc(plan.size)} · ₦${plan.price.toLocaleString('en-NG')}\n<b>Which number?</b> Type it, or tap one below.`, kb([[btn(`📱 My number (${maskPhone(user.phone)})`, 'me')], ...savedRows(user, 'phone', null, user.phone), backRow()]));
  }
  if (st?.step === 'd_phone' && (data === 'me' || phoneIn(text))) return offerBuy(tgId, user, link, { service: 'data', planId: st.planId, phone: data === 'me' ? user.phone : phoneIn(text) });

  /* Airtime: number → (network) → amount */
  if (data === 'a') { setState(tgId, { step: 'a_phone' }); return say(tgId, '📞 <b>Buy airtime</b>: type the number, or tap one below.', kb([[btn(`📱 My number (${maskPhone(user.phone)})`, 'me')], ...savedRows(user, 'phone', null, user.phone), backRow()])); }
  if (st?.step === 'a_phone' && (data === 'me' || phoneIn(text))) {
    const phone = data === 'me' ? user.phone : phoneIn(text), net = networkOf(phone);
    if (!net) { setState(tgId, { step: 'a_net', phone }); return say(tgId, 'Which network is this number on?', kb([...pairs(Object.keys(NETWORKS).map(n => btn(n, `an:${n}`))), backRow()])); }
    setState(tgId, { step: 'a_amount', phone, network: net });
    return say(tgId, `${esc(net)} · ${maskPhone(phone)}\n<b>How much?</b> Tap or type an amount.`, kb(amountButtons('aa', [100, 200, 500, 1000, 2000, 5000])));
  }
  if (st?.step === 'a_net' && data.startsWith('an:') && has(NETWORKS, data.slice(3))) {
    setState(tgId, { step: 'a_amount', phone: st.phone, network: data.slice(3) });
    return say(tgId, '<b>How much?</b> Tap or type an amount.', kb(amountButtons('aa', [100, 200, 500, 1000, 2000, 5000])));
  }
  if (st?.step === 'a_amount' && (data.startsWith('aa:') || amountIn(text) > 0)) {
    return offerBuy(tgId, user, link, { service: 'airtime', network: st.network, phone: st.phone, amount: String(data.startsWith('aa:') ? data.slice(3) : amountIn(text)) });
  }

  /* Electricity: company → prepaid/postpaid → meter → amount (the meter is checked and its name shown) */
  if (data === 'e') return say(tgId, '💡 <b>Electricity</b>: which company?', kb([...pairs(DISCOS.map(d => btn(d.short || d.name, `ed:${d.id}`))), backRow()]));
  if (data.startsWith('ed:') && DISCOS.some(d => d.id === data.slice(3))) { setState(tgId, { step: 'e_type', disco: data.slice(3) }); return say(tgId, 'Prepaid or postpaid meter?', kb([[btn('Prepaid', 'et:prepaid'), btn('Postpaid', 'et:postpaid')], backRow()])); }
  if (st?.step === 'e_type' && data.startsWith('et:')) { setState(tgId, { ...st, step: 'e_meter', type: data.slice(3) === 'postpaid' ? 'postpaid' : 'prepaid' }); return say(tgId, 'Type the <b>meter number</b> (11 to 13 digits).', kb([...savedRows(user, 'meter', st.disco), backRow()])); }
  if (st?.step === 'e_meter' && /^\d{11,13}$/.test(text.replace(/\s/g, ''))) { setState(tgId, { ...st, step: 'e_amount', meter: text.replace(/\s/g, '') }); return say(tgId, '<b>How much?</b> (₦1,000 to ₦500,000) Tap or type an amount.', kb(amountButtons('ea', [1000, 2000, 3000, 5000, 10000, 20000]))); }
  if (st?.step === 'e_amount' && (data.startsWith('ea:') || amountIn(text) > 0)) {
    await say(tgId, '🔎 Checking the meter…');
    return offerBuy(tgId, user, link, { service: 'electricity', disco: st.disco, type: st.type, meter: st.meter, amount: String(data.startsWith('ea:') ? data.slice(3) : amountIn(text)), phone: user.phone });
  }

  /* Cable TV: provider → smartcard → package (the smartcard is checked and its name shown) */
  if (data === 'c') return say(tgId, '📺 <b>Cable TV</b>: which provider?', kb([...pairs(Object.keys(CABLE).map(p => btn(p, `cp:${p}`))), backRow()]));
  if (data.startsWith('cp:') && has(CABLE, data.slice(3))) { setState(tgId, { step: 'c_iuc', provider: data.slice(3) }); return say(tgId, `Type the <b>${esc(data.slice(3))} smartcard / IUC number</b> (10 or 11 digits).`, kb([...savedRows(user, 'iuc', data.slice(3)), backRow()])); }
  if (st?.step === 'c_iuc' && /^\d{10,11}$/.test(text.replace(/\s/g, ''))) {
    setState(tgId, { ...st, step: 'c_pkg', iuc: text.replace(/\s/g, '') });
    const pkgs = (await catalog(user)).cable[st.provider] || [];
    return say(tgId, 'Which package (1 month)?', kb([...pkgs.map((p, i) => [btn(`${p[0]} · ₦${Number(p[1]).toLocaleString('en-NG')}`, `ck:${i}`)]), backRow()]));
  }
  if (st?.step === 'c_pkg' && data.startsWith('ck:')) {
    const pkg = has(CABLE, st.provider) ? CABLE[st.provider][Number(data.slice(3))] : null; if (!pkg) return menu(tgId, user);
    await say(tgId, '🔎 Checking the smartcard…');
    return offerBuy(tgId, user, link, { service: 'cable', provider: st.provider, iuc: st.iuc, package: pkg[0] });
  }

  /* Exam PINs: exam → quantity (JAMB: profile code) */
  if (data === 'ex') {
    const exams = (await catalog(user)).exams;
    if (!exams.length) return say(tgId, 'Exam PINs are not available right now.', kb([backRow()]));
    return say(tgId, '🎓 <b>Exam PINs</b>: which one?', kb([...exams.map(x => [btn(`${x.name} · ₦${Number(x.price).toLocaleString('en-NG')}`, `ee:${x.id}`)]), backRow()]));
  }
  if (data.startsWith('ee:')) {
    const x = EXAMS.find(e => e.id === data.slice(3)); if (!x) return menu(tgId, user);
    if (x.jamb) { setState(tgId, { step: 'ex_profile', exam: x.id }); return say(tgId, 'Type your 10-digit <b>JAMB profile code</b>.', kb([backRow()])); }
    setState(tgId, { step: 'ex_qty', exam: x.id });
    return say(tgId, 'How many PINs?', kb([[1, 2, 3, 5].map(q => btn(String(q), `eq:${q}`)), backRow()]));
  }
  if (st?.step === 'ex_profile' && /^\d{10}$/.test(text)) return offerBuy(tgId, user, link, { service: 'exam', exam: st.exam, quantity: '1', profileCode: text });
  if (st?.step === 'ex_qty' && data.startsWith('eq:')) return offerBuy(tgId, user, link, { service: 'exam', exam: st.exam, quantity: data.slice(3) });

  /* Recharge cards: network → value → quantity */
  if (data === 'r' || data.startsWith('rn:')) { if (!rechargeOk()) return say(tgId, 'Recharge cards are not available right now.', kb([backRow()])); }
  if (data === 'r') {
    const { publicRecharge } = await import('./recharge.js');
    const rc = publicRecharge();
    if (!rc.networks.length) return say(tgId, 'Recharge cards are not available right now.', kb([backRow()]));
    return say(tgId, '🎟 <b>Recharge cards</b>: which network?', kb([...pairs(rc.networks.map(n => btn(n, `rn:${n}`))), backRow()]));
  }
  if (data.startsWith('rn:')) {
    const { publicRecharge } = await import('./recharge.js');
    const rc = publicRecharge(), net = data.slice(3); if (!rc.networks.includes(net)) return menu(tgId, user);
    setState(tgId, { step: 'r_value', network: net });
    return say(tgId, `${esc(net)}: which card value?`, kb([...pairs(rc.values.map(v => btn(`₦${v} card · ₦${rc.prices[net][v].toLocaleString('en-NG')}`, `rv:${v}`))), backRow()]));
  }
  if (st?.step === 'r_value' && data.startsWith('rv:')) { setState(tgId, { ...st, step: 'r_qty', value: Number(data.slice(3)) }); return say(tgId, 'How many cards?', kb([[1, 2, 5, 10].map(q => btn(String(q), `rq:${q}`)), [20, 50].map(q => btn(String(q), `rq:${q}`)), backRow()])); }
  if (st?.step === 'r_qty' && data.startsWith('rq:')) return offerBuy(tgId, user, link, { service: 'recharge', network: st.network, value: st.value, quantity: Number(data.slice(3)) });

  /* Betting: company → customer ID → amount (the account is checked and its name shown) */
  if (data === 'b' || data.startsWith('bc:')) { if (!bettingOk()) return say(tgId, 'Betting top-ups are not available right now.', kb([backRow()])); }
  if (data === 'b') {
    const { publicBetting } = await import('./betting.js');
    let bt; try { bt = publicBetting(); } catch { bt = { companies: [] }; }
    if (!bt.companies.length) return say(tgId, 'Betting top-ups are not available right now.', kb([backRow()]));
    return say(tgId, '⚽ <b>Fund betting</b>: which company?', kb([...pairs(bt.companies.map(c => btn(c.name, `bc:${c.code}`))), backRow()]));
  }
  if (data.startsWith('bc:')) { setState(tgId, { step: 'b_id', company: data.slice(3) }); return say(tgId, 'Type your <b>betting user ID</b> (as shown in your betting account).', kb([...savedRows(user, 'betting', data.slice(3)), backRow()])); }
  if (st?.step === 'b_id' && /^[A-Za-z0-9_-]{3,30}$/.test(text)) { setState(tgId, { ...st, step: 'b_amount', customerId: text }); return say(tgId, '<b>How much?</b> Tap or type an amount.', kb(amountButtons('ba', [500, 1000, 2000, 5000]))); }
  if (st?.step === 'b_amount' && (data.startsWith('ba:') || amountIn(text) > 0)) {
    await say(tgId, '🔎 Checking the betting account…');
    return offerBuy(tgId, user, link, { service: 'betting', company: st.company, customerId: st.customerId, amount: String(data.startsWith('ba:') ? data.slice(3) : amountIn(text)) });
  }

  /* Send money: who → (name shown) → amount */
  if (data === 's') {
    const no = sendBlocked(tgId, link, 0); if (no) return no;
    setState(tgId, { step: 's_to' });
    return say(tgId, `💸 <b>Send money</b> (free, instant): type their <b>phone number or email</b>.\nThey must have a ${esc(config.brand)} account. Not yet? Use <b>Send by link</b>.`, kb([[btn('🔗 Send by link instead', 'l')], backRow()]));
  }
  if (st?.step === 's_to' && text) {
    const T = await import('./routes/transfer.js');
    let to; try { to = T.findRecipient(text, user); } catch (err) { return say(tgId, `❌ ${esc(err.message)} Type it again, or tap Menu.`, kb([backRow()])); }
    setState(tgId, { step: 's_amount', to: text, name: T.shortName(to.name) });
    return say(tgId, `Found: <b>${esc(T.shortName(to.name))}</b> ✅\nCheck the name. <b>How much?</b>`, kb(amountButtons('sa', [500, 1000, 2000, 5000])));
  }
  if (st?.step === 's_amount' && (data.startsWith('sa:') || amountIn(text) > 0)) {
    const T = await import('./routes/transfer.js');
    let amount; try { amount = T.amountOf(data.startsWith('sa:') ? data.slice(3) : amountIn(text)); } catch (err) { return say(tgId, `❌ ${esc(err.message)}`); }
    const no = sendBlocked(tgId, link, amount * 100); if (no) return no;
    return offer(tgId, user, 'send', { to: st.to, amount }, `Send ${N(amount * 100)} to ${st.name}`, amount * 100,
      [`💸 <b>Send ${N(amount * 100)}</b> to <b>${esc(st.name)}</b>`, 'Free and instant. It can’t be reversed.']);
  }

  /* Pay or decline a request (buttons on the request alert) */
  if (data.startsWith('pr:') || data.startsWith('dr:')) {
    const T = await import('./routes/transfer.js');
    let r; try { r = T.requestFor(user, data.slice(3).replace(/:ok$/, "")); } catch (err) { return say(tgId, `❌ ${esc(err.message)}`, kb([backRow()])); }
    if (r.to_user !== user.id) return say(tgId, 'This request wasn’t found.', kb([backRow()]));
    if (r.status !== 'open' || r.expires_at <= now()) return say(tgId, 'This request is no longer open.', kb([backRow()]));
    const fromName = T.shortName(get('SELECT name FROM users WHERE id = ?', r.from_user)?.name);
    if (data.startsWith('dr:')) {
      if (data.endsWith(':ok')) { T.declineRequest(user, r.id, false); return say(tgId, 'Request declined.', kb([backRow()])); }
      return say(tgId, `Decline ${esc(fromName)}’s request of ${N(r.amount_kobo)}? They’ll be told you declined.`, kb([[btn('Yes, decline', `dr:${r.id}:ok`)], backRow()]));
    }
    const no = sendBlocked(tgId, link, r.amount_kobo); if (no) return no;
    return offer(tgId, user, 'payreq', { reqId: r.id }, `Pay ${N(r.amount_kobo)} to ${fromName}`, r.amount_kobo,
      [`🙏 <b>${esc(fromName)}</b> is requesting <b>${N(r.amount_kobo)}</b>${r.note ? `\n“${esc(r.note)}”` : ''}`, `Only pay people you know. ${esc(config.brand)} will never ask you to pay a request.`]);
  }

  /* Request money: amount → who (or a share link). No money moves, so no PIN. */
  if (data === 'q') { setState(tgId, { step: 'q_amount' }); return say(tgId, '🙏 <b>Request money</b>: how much do you need?', kb(amountButtons('qa', [500, 1000, 2000, 5000]))); }
  if (st?.step === 'q_amount' && (data.startsWith('qa:') || amountIn(text) > 0)) {
    const T = await import('./routes/transfer.js');
    let amount; try { amount = T.amountOf(data.startsWith('qa:') ? data.slice(3) : amountIn(text)); } catch (err) { return say(tgId, `❌ ${esc(err.message)}`); }
    setState(tgId, { step: 'q_to', amount });
    return say(tgId, `Request <b>${N(amount * 100)}</b> from whom? Type their <b>phone number or email</b>, or get a link to share.`, kb([[btn('🔗 Get a link to share', 'qs')], backRow()]));
  }
  if (st?.step === 'q_to' && (data === 'qs' || text)) {
    const T = await import('./routes/transfer.js');
    let r; try { r = T.makeRequest(user, data === 'qs' ? { amount: st.amount, share: true } : { amount: st.amount, to: text }); } catch (err) { return say(tgId, `❌ ${esc(err.message)}`, kb([backRow()])); }
    setState(tgId, null);
    if (r.url) {
      const msg = `Hi, please send me ${N(st.amount * 100)} on ${config.brand}. Tap to pay:`;
      return say(tgId, `🔗 Your request link for <b>${N(st.amount * 100)}</b>:\n${esc(r.url)}\nAnyone with a ${esc(config.brand)} account can pay it once. It expires in ${T.REQUEST_DAYS} days.`,
        kb([[urlBtn('📤 Share in Telegram', `https://t.me/share/url?url=${encodeURIComponent(r.url)}&text=${encodeURIComponent(msg)}`)], [urlBtn('💬 Share on WhatsApp', `https://wa.me/?text=${encodeURIComponent(`${msg} ${r.url}`)}`)], backRow()]));
    }
    return say(tgId, `✅ Request sent to <b>${esc(r.to)}</b>. We’ll tell you here when they pay.`, kb([backRow()]));
  }

  /* Send by link: amount → PIN → a link for anyone (they sign up and claim it) */
  if (data === 'l') {
    const no = sendBlocked(tgId, link, 0); if (no) return no;
    setState(tgId, { step: 'l_amount' });
    return say(tgId, `🔗 <b>Send money by link</b>: for someone who isn’t on ${esc(config.brand)} yet. They sign up free and claim it into their wallet. Not claimed in 7 days? It comes back to you.\n<b>How much?</b>`, kb(amountButtons('la', [500, 1000, 2000, 5000])));
  }
  if (st?.step === 'l_amount' && (data.startsWith('la:') || amountIn(text) > 0)) {
    const T = await import('./routes/transfer.js');
    let amount; try { amount = T.amountOf(data.startsWith('la:') ? data.slice(3) : amountIn(text)); } catch (err) { return say(tgId, `❌ ${esc(err.message)}`); }
    const no = sendBlocked(tgId, link, amount * 100); if (no) return no;
    return offer(tgId, user, 'cashlink', { amount }, `Money link of ${N(amount * 100)}`, amount * 100,
      [`🔗 <b>Money link of ${N(amount * 100)}</b>`, 'The money is held until someone claims the link. Whoever opens it first can claim it, so send it only to the right person.']);
  }

  // A typed answer that doesn't fit the step we're on, or anything else.
  if (st && text) return say(tgId, 'That doesn’t look right for this step. Please try again, or tap Menu to start over.', kb([backRow()]));
  return menu(tgId, user);
}
