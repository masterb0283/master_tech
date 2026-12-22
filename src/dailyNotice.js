// Daily service notification: once a day (from 9am Nigeria time) every active customer gets one notification in the
// bell, and a phone push if they allowed notifications, about one of the services, with today's real prices.
// The topic changes with the day of the week. Owner switch: Admin › Settings › Alerts ("dailyNotice").
// Customers can turn it off in Profile › "Daily service updates" (users.daily_notice).
import config from './config.js';
import { all, get, run } from './db.js';
import { inbox } from './inbox.js';
import { now } from './util.js';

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

/** The notification for a day of the week (0 = Sunday). Skips services that are switched off. */
export function dailyMessage(weekday) {
  const on = s => config.services[s] !== false;
  const data = title => {
    const prices = cheapest1GB();
    return { title, body: prices ? `1GB today: ${prices}. Delivered in seconds, any time of day.` : 'Cheap data on all networks, delivered in seconds, any time of day.', link: 'app/data' };
  };
  const pct = Math.round((config.fees.airtimeDiscount || 0) * 1000) / 10;
  const topics = {
    0: () => on('data') && data('📶 Today’s data prices'),
    1: () => on('airtime') && { title: pct > 0 ? `📱 Airtime at ${pct}% off` : '📱 Top up airtime in seconds', body: 'Recharge any network from ₦50. It lands instantly, even at midnight.', link: 'app/airtime' },
    2: () => on('electricity') && { title: '⚡ Buy your electricity token in seconds', body: 'Prepaid or postpaid, all DisCos. Your token arrives instantly, day or night: no more queues.', link: 'app/electricity' },
    3: () => on('data') && data('📶 Cheapest 1GB data today'),
    4: () => on('cable') && { title: '📺 Renew DStv, GOtv or StarTimes', body: 'Renew from your phone in under a minute, and keep watching without a break.', link: 'app/cable' },
    5: () => on('data') && data('🎉 Weekend data: stock up today'),
    6: () => (config.fees.referralBonus > 0
      ? { title: `🎁 Invite friends, earn ${naira(config.fees.referralBonus * 100)}`, body: 'Share your link. When a friend you invited starts buying, the bonus lands in your wallet.', link: 'app/referrals' }
      : on('exam') && { title: '🎓 WAEC, NECO and JAMB PINs', body: 'Buy exam PINs instantly and get them on your screen and in your email.', link: 'app/exam' }),
  };
  return topics[weekday]?.() || data('📶 Today’s data prices');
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
  saveDay(t.day); // first, so a restart mid-way never sends twice
  const msg = dailyMessage(t.weekday);
  const users = all(`SELECT id FROM users WHERE status = 'active' AND email_verified_at IS NOT NULL AND daily_notice <> 0`);
  for (const u of users) inbox(u.id, { ...msg, kind: 'deal' });
  console.log(`[daily-notice] “${msg.title}” sent to ${users.length} customer(s)`);
  return { sent: users.length, ...msg };
}
