// Instant alerts to the owner's phone through a Telegram bot (free, arrives in seconds, never in spam).
// Setup: create a bot with @BotFather, put its token in TELEGRAM_BOT_TOKEN, then Admin › Settings › Telegram alerts ›
// Connect: the owner taps the link, presses Start in Telegram, and that chat is linked (stored in settings 'telegram').
// Every alert type can be switched on/off there. Sending never blocks or breaks what triggered it.
import crypto from 'node:crypto';
import config from './config.js';
import { get, run } from './db.js';
import { now } from './util.js';

export const TELEGRAM_EVENTS = {
  tickets: 'New help requests',
  lowBalance: 'Low ClubKonnect balance',
  airtimeSales: 'New airtime-to-cash requests',
  deposits: 'Wallet deposits (above the amount below)',
  failedOrders: 'Failed or stuck orders',
  prices: 'Price changes from the daily check',
  system: 'Problems (backup, Paystack webhook)',
  newCustomers: 'New customers',
  accountDeletions: 'Customers who delete their account (with the reason)',
  retryReady: 'Customers ready to be told to try again (you approve the message)',
  dailySummary: 'Daily summary (morning)',
};
const DEFAULTS = { events: Object.fromEntries(Object.keys(TELEGRAM_EVENTS).map(k => [k, k !== 'newCustomers'])), depositMin: 5000 };

const token = () => process.env.TELEGRAM_BOT_TOKEN || '';
export const telegramConfigured = () => /^\d+:[\w-]{20,}$/.test(token());

export function telegramSettings() {
  let s = {};
  try { s = JSON.parse(get(`SELECT value FROM settings WHERE key = 'telegram'`)?.value || '{}'); } catch { /* default */ }
  return { ...DEFAULTS, ...s, events: { ...DEFAULTS.events, ...(s.events || {}) } };
}
function saveSettings(patch) {
  const cur = telegramSettings();
  run(`INSERT INTO settings (key, value, updated_at, updated_by) VALUES ('telegram', ?, ?, 'telegram')
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`, JSON.stringify({ ...cur, ...patch }), now());
  return telegramSettings();
}

/** Calls the Telegram Bot API. Throws a readable error. */
async function api(method, body = {}) {
  if (!telegramConfigured()) throw new Error('TELEGRAM_BOT_TOKEN is not set on the server.');
  if (process.env.NODE_TEST_CONTEXT && !token().startsWith('123456:TEST')) throw new Error('Blocked: tests must never call the real Telegram bot.');
  const res = await fetch(`https://api.telegram.org/bot${token()}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000),
  });
  const j = await res.json().catch(() => ({}));
  if (!j.ok) throw new Error(j.description || `Telegram error ${res.status}`);
  return j.result;
}

const escHtml = s => String(s ?? '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

/**
 * Sends an alert if Telegram is linked and this alert type is on. lines: [title, ...details]; link: admin path.
 * Never throws, never waits for the caller.
 */
export function tgAlert(kind, title, lines = [], link = '') {
  try {
    const s = telegramSettings();
    if (!telegramConfigured() || !s.chatId || s.events[kind] === false) return;
    const text = `<b>${escHtml(title)}</b>\n${lines.filter(Boolean).map(escHtml).join('\n')}${link ? `\n\n<a href="${escHtml(config.mainUrl + '/#' + link)}">Open in admin</a>` : ''}`;
    api('sendMessage', { chat_id: s.chatId, text: text.slice(0, 4000), parse_mode: 'HTML', disable_web_page_preview: true })
      .catch(err => console.error('[telegram]', err.message));
  } catch (err) { console.error('[telegram]', err.message); }
}

/** Step 1 of linking: a one-time code and the t.me link that sends it to the bot. */
export async function startLink() {
  const me = await api('getMe');
  const code = 'MT' + crypto.randomInt(100000, 999999);
  saveSettings({ pendingCode: code, pendingUntil: new Date(Date.now() + 15 * 60_000).toISOString(), bot: me.username });
  return { bot: me.username, code, url: `https://t.me/${me.username}?start=${code}` };
}

/** Step 2: finds the "/start CODE" message the owner sent and links that chat. */
export async function finishLink() {
  const s = telegramSettings();
  if (!s.pendingCode || Date.parse(s.pendingUntil) < Date.now()) throw new Error('The link has expired. Press Connect again.');
  const updates = await api('getUpdates', { limit: 100, allowed_updates: ['message'] });
  const hit = [...updates].reverse().find(u => u.message?.text && u.message.text.includes(s.pendingCode));
  if (!hit) return { linked: false };
  const chat = hit.message.chat;
  saveSettings({ chatId: chat.id, chatName: [chat.first_name, chat.last_name].filter(Boolean).join(' ') || chat.username || chat.title || 'Telegram', linkedAt: now(), pendingCode: null, pendingUntil: null });
  await api('sendMessage', { chat_id: chat.id, text: `✅ ${config.brand} alerts are connected. You’ll get a message here when something needs your attention.` }).catch(() => {});
  // Mark the updates as read so they aren't scanned again.
  await api('getUpdates', { offset: updates.at(-1).update_id + 1, limit: 1 }).catch(() => {});
  return { linked: true, chatName: telegramSettings().chatName };
}

export function updateTelegram({ events, depositMin } = {}) {
  const patch = {};
  if (events) {
    const cur = telegramSettings().events;
    for (const [k, v] of Object.entries(events)) if (k in TELEGRAM_EVENTS) cur[k] = !!v;
    patch.events = cur;
  }
  if (depositMin !== undefined) {
    const n = Math.round(Number(depositMin));
    if (!(n >= 0 && n <= 10_000_000)) throw new Error('Enter an amount from ₦0 to ₦10,000,000.');
    patch.depositMin = n;
  }
  return saveSettings(patch);
}
export const unlinkTelegram = () => saveSettings({ chatId: null, chatName: null, linkedAt: null });

/** Sends a test message (and throws the Telegram error, so the admin sees what's wrong). */
export async function testTelegram() {
  const s = telegramSettings();
  if (!s.chatId) throw new Error('Connect your Telegram first.');
  await api('sendMessage', { chat_id: s.chatId, text: `🔔 Test alert from ${config.brand}. Alerts are working.` });
  return true;
}

export const publicTelegram = () => {
  const s = telegramSettings();
  return { configured: telegramConfigured(), linked: !!s.chatId, chatName: s.chatName || null, linkedAt: s.linkedAt || null, bot: s.bot || null, events: s.events, depositMin: s.depositMin, labels: TELEGRAM_EVENTS };
};
