// Daily service notification: once a day (from 9am Nigeria time) every active customer gets one notification in the
// bell, and a phone push if they allowed notifications, about one of the services, with today's real prices.
// The topic rotates daily through every service that is switched on (data every few days). Owner switch: Admin › Settings › Alerts ("dailyNotice").
// Customers can turn it off in Profile › "Daily service updates" (users.daily_notice).
import config from './config.js';
import { all, get, run } from './db.js';
import { inbox } from './inbox.js';
import { now } from './util.js';
import { dvaOn } from './dva.js';
import { boostReady } from './boost.js';
import { otpReady } from './otp.js';
import { smsReady } from './sms.js';
import { accountsReady } from './accounts.js';
import { internetReady } from './internet.js';
import { getCheckinSettings } from './checkin.js';
import { wishesToday } from './seasonal.js';
import { tgReady } from './tgbot.js';

const dvaReady = () => { try { return dvaOn(); } catch { return false; } };

const NETS = ['MTN', 'Airtel', 'Glo', '9mobile'];
const naira = k => '₦' + Math.round(k / 100).toLocaleString('en-NG');

/** Today in Nigeria: { day: 'YYYY-MM-DD', hour, weekday (0 = Sunday) }. */
export function lagosNow(d = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos', year: 'numeric', month: '2-digit', day: '2-digit', hour: 'numeric', hourCycle: 'h23', weekday: 'short' })
    .formatToParts(d).map(x => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour), weekday: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday) };
}

/** "MTN ₦460 · Airtel ₦440 · …": the cheapest active 1GB plan on each network. */
function cheapest1GB() {
  const parts = [];
  for (const n of NETS) {
    const p = get(`SELECT MIN(price_kobo) AS k FROM plans WHERE active = 1 AND network = ? AND UPPER(REPLACE(size, ' ', '')) = '1GB'`, n);
    if (p?.k) parts.push(`${n} ${naira(p.k)}`);
  }
  return parts.join(' · ');
}

/** Is a 'YYYY-MM-DD' day's number (days since 1970), used to rotate the topics. */
export const dayNumber = day => Math.floor(Date.parse(`${day}T00:00:00Z`) / 86_400_000);

/**
 * Every topic, in the order they rotate (one a day). Data comes up every few days because it is what customers buy
 * most; every other service gets its own day. A topic returns null when its service is switched off or not set up,
 * and is then left out of the rotation.
 */
function topics() {
  const on = s => config.services[s] !== false;
  const data = (title, body) => () => {
    if (!on('data')) return null;
    const prices = cheapest1GB();
    return { title, body: body || (prices ? `1GB today: ${prices}. Delivered in seconds, any time of day.` : 'Cheap data on all networks, delivered in seconds, any time of day.'), link: 'app/data' };
  };
  const pct = Math.round((config.fees.airtimeDiscount || 0) * 1000) / 10;
  const sell = config.sellAirtime || {};
  const sellOpen = sell.enabled && Object.values(sell.networks || {}).some(n => n.enabled && n.number);
  const agent = config.rewards?.enabled && config.rewards.agent?.enabled ? config.rewards.agent : null;
  const agentData = agent ? Math.round((agent.discounts?.data || 0) * 100) : 0;
  const checkinOn = () => { try { return config.rewards?.enabled !== false && getCheckinSettings().enabled; } catch { return false; } };
  return [
    ['data', data('📶 Today’s data prices')],
    ['airtime', () => on('airtime') && { title: pct > 0 ? `📱 Airtime at ${pct}% off` : '📱 Top up airtime in seconds', body: 'Recharge any network from ₦50. It lands instantly, even at midnight.', link: 'app/airtime' }],
    ['electricity', () => on('electricity') && { title: '⚡ Buy your electricity token in seconds', body: 'Prepaid or postpaid, all DisCos. Your token arrives instantly, day or night: no more queues.', link: 'app/electricity' }],
    ['bank', () => dvaReady() && { title: '🏦 Fund your wallet by bank transfer', body: 'You have your own account number on the Wallet page. Transfer from any bank app and your wallet is funded automatically.', link: 'app/fund' }],
    ['cable', () => on('cable') && { title: '📺 Renew DStv, GOtv or StarTimes', body: 'Renew from your phone in under a minute, and keep watching without a break.', link: 'app/cable' }],
    ['data-night', data('🌙 Night and weekend data deals', 'Night plans, social bundles and long-lasting plans on every network. Open the Night tab on Buy data.')],
    ['exam', () => on('exam') && { title: '🎓 WAEC, NECO and JAMB PINs', body: 'Buy exam PINs instantly and get them on your screen and in your email.', link: 'app/exam' }],
    ['boost', () => on('boost') && boostReady() && { title: '🚀 Grow your Instagram, TikTok and YouTube', body: `Followers, likes and views from ${naira((config.boost?.minCharge || 100) * 100)}. Paste your link and we do the rest: Social Boost.`, link: 'app/boost' }],
    ['recharge', () => on('recharge') && { title: '🧾 Print recharge cards and resell', body: 'Generate MTN, Airtel, Glo and 9mobile recharge PINs in bulk and print them for your customers.', link: 'app/recharge' }],
    ['data-cheap', data('📶 Cheapest 1GB data today')],
    ['telegram', () => tgReady() && { title: '✈️ Use your wallet in Telegram', body: 'Connect your Telegram account once (Settings › Connect Telegram). Then buy data, airtime and bills, send money and get your alerts by chatting. Every payment still needs your PIN.', link: 'app/profile?telegram=1', notLinked: true }],
    ['otp', () => on('otp') && otpReady() && { title: '🔐 Get a number for WhatsApp or Telegram codes', body: 'Rent a virtual number for verification codes in minutes. Not received? You’re refunded automatically.', link: 'app/numbers' }],
    ['betting', () => on('betting') && { title: '⚽ Fund your betting wallet instantly', body: 'Top up Bet9ja, SportyBet, 1xBet and more straight from your Master VTU wallet.', link: 'app/betting' }],
    ['internet', () => on('internet') && internetReady() && { title: '🌐 Renew your Smile internet here', body: 'Smile data plans, voice bundles and airtime for your home or office internet. We check the account name before you pay.', link: 'app/internet' }],
    ['accounts', () => on('accounts') && accountsReady() && { title: '👤 Buy ready-made social media accounts', body: 'Instagram, Facebook, TikTok, X and more, delivered to your screen right after payment. Search for the one you need.', link: 'app/accounts' }],
    ['bulk', () => (on('data') || on('airtime')) && { title: '📦 Buy for many numbers at once', body: 'Bulk buy sends data or airtime to your whole family, staff or customers in one go. Save them as a group and reuse it anytime.', link: 'app/bulk' }],
    ['checkin', () => checkinOn() && { title: '🎯 Claim your daily points', body: 'Check in every day to collect points, keep your streak going and use the points to pay less on your next purchase.', link: 'app/earn' }],
    ['sms', () => on('sms') && smsReady() && { title: '✉️ Send bulk SMS with your own name', body: 'Reach your customers, church or class at once, with your business name as the sender.', link: 'app/sms' }],
    ['sell', () => sellOpen && { title: '💸 Turn extra airtime into cash', body: 'Too much airtime? Sell it and get paid to your wallet or your bank account.', link: 'app/sell' }],
    ['data-weekend', data('📶 Stock up on data today')],
    ['auto', () => (on('data') || on('airtime')) && { title: '🔁 Never run out of data again', body: 'Set an auto top-up once and we renew your data or airtime for you every day, week or month from your wallet.', link: 'app/auto' }],
    ['agent', () => agent && { title: '🏪 Resell and earn as an agent', body: `Upgrade to agent${agent.fee > 0 ? ` for ${naira(agent.fee * 100)}` : ' for free'} and buy cheaper${agentData ? ` (up to ${agentData}% off data)` : ''}, so you make profit on every sale.`, link: 'app/earn' }],
    ['send', () => config.transfer?.enabled && { title: '📤 Send money to friends for free', body: 'Move money from your wallet to any Master VTU user instantly, with no charge.', link: 'app/send' }],
    ['cashlink', () => config.transfer?.enabled && { title: '💸 Send money to anyone with a link', body: 'Not on Master VTU yet? Send them money by link: they sign up free and claim it. Not claimed in 7 days? It comes back to you.', link: 'app/send' }],
    ['gift', () => (on('data') || on('airtime')) && { title: '🎁 Send data as a gift with a link', body: 'Pay now and share a link on WhatsApp. Your friend types their own number and it’s delivered. Not claimed? Your money comes back.', link: 'app/gift' }],
    ['alerts', () => on('data') && { title: '🔔 Wait for a cheaper price', body: 'Pick a data plan, tap “Tell me when it’s cheaper” and set your price. We’ll notify you the moment it drops.', link: 'app/data' }],
    ['sms-birthday', () => on('sms') && smsReady() && { title: '🎂 Birthday SMS that send themselves', body: 'Add your customers’ or members’ birthdays once, and each one gets a personal message at 8am on their day. You can also schedule any SMS for later.', link: 'app/sms' }],
    ['paylinks', () => (on('data') || on('airtime')) && { title: '🔗 Sell data with payment links', body: 'Agents can send customers a payment link at their own price. The customer pays by card or transfer, it’s delivered at once, and the profit stays in your wallet. Not an agent yet? Upgrade on the Earn page.', link: 'app/paylinks' }],
    ['store', () => config.sites?.enabled && agent && storeMessage()],
    ['refer', () => config.fees.referralBonus > 0 && { title: `🎁 Invite friends, earn ${naira(config.fees.referralBonus * 100)}`, body: 'Share your link. When a friend you invited starts buying, the bonus lands in your wallet.', link: 'app/referrals' }],
  ];
}

const storeMessage = () => ({ title: '🏪 Open your own data website', body: `Agents can now run their own store at yourname.${(() => { try { return new URL(config.mainUrl || config.publicUrl).hostname.replace(/^www\./, ''); } catch { return 'mastervtu.com'; } })()} with their own name, logo and prices. Your customers buy there and your profit lands in your wallet automatically.`, link: 'app/store' });

/** The topics on today's rotation (switched-off ones left out), each { key, title, body, link }. */
export function dailyTopics() {
  return topics().map(([key, make]) => { const m = make(); return m ? { key, ...m } : null; }).filter(Boolean);
}

/** The notification for a day (its number from dayNumber): the next topic in the rotation. */
export function dailyMessage(n) {
  const list = dailyTopics();
  if (!list.length) return { title: '📶 Today’s data prices', body: 'Cheap data on all networks, delivered in seconds, any time of day.', link: 'app/data' };
  const { key, ...msg } = list[((n % list.length) + list.length) % list.length];
  return msg;
}

const saveDay = day => run(`INSERT INTO settings (key, value, updated_at, updated_by) VALUES ('dailyNotice',?,?,'daily-notice')
  ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`, JSON.stringify({ day }), now());
export const lastDailyNotice = () => { try { return JSON.parse(get(`SELECT value FROM settings WHERE key = 'dailyNotice'`)?.value || 'null'); } catch { return null; } };

/**
 * Sends today's notification once (9am–8pm Nigeria time). Runs every 10 minutes from the background job.
 * `force` (tests, admin preview) ignores the time window but still sends only once a day.
 */
export function sendDailyNotice({ force = false, at = new Date() } = {}) {
  if (!config.alerts.dailyNotice) return { skipped: 'off' };
  const t = lagosNow(at);
  if (!force && (t.hour < 9 || t.hour >= 20)) return { skipped: 'time' };
  if (lastDailyNotice()?.day === t.day) return { skipped: 'sent' };
  try { if (!force && wishesToday(at.getTime()).length) return { skipped: 'celebration' }; } catch { /* never block the notice */ }
  saveDay(t.day); // first, so a restart mid-way never sends twice
  // Stores just switched on: announce them first, once. Otherwise today's topic in the rotation.
  const launch = config.sites?.enabled && config.rewards?.agent?.enabled && !get(`SELECT 1 AS x FROM settings WHERE key = 'storeLaunchNotice'`);
  if (launch) run(`INSERT OR IGNORE INTO settings (key, value, updated_at, updated_by) VALUES ('storeLaunchNotice', ?, ?, 'daily-notice')`, JSON.stringify({ day: t.day }), now());
  const { notLinked, ...msg } = launch ? storeMessage() : dailyMessage(dayNumber(t.day));
  const users = all(`SELECT id FROM users WHERE status = 'active' AND site_id IS NULL AND (email_verified_at IS NOT NULL OR phone_verified_at IS NOT NULL) AND daily_notice <> 0${notLinked ? ' AND id NOT IN (SELECT user_id FROM tg_links)' : ''}`); // the Telegram reminder skips those already connected
  for (const u of users) inbox(u.id, { ...msg, kind: 'deal' });
  console.log(`[daily-notice] “${msg.title}” sent to ${users.length} customer(s)`);
  return { sent: users.length, ...msg };
}
