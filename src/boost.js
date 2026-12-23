// Social Boost: likes, followers, views, comments… for Instagram, TikTok, Facebook, YouTube, X and more, through
// Bigisub's Marketing Hub. Customers pay from their wallet (through POST /purchase { service: 'boost' }, so the PIN
// check, wallet hold and refunds all apply). Orders deliver over minutes to days; a checker follows each order and
// refunds the wallet for anything Bigisub cancels, fails or only partly delivers.
import config from './config.js';
import { all, get, run, tx } from './db.js';
import { HttpError, bad, now } from './util.js';
import { creditWallet } from './ledger.js';
import { reverseForTxn } from './rewards.js';
import { notify } from './notify.js';
import { tgAlert } from './telegram.js';
import { bigisubReady, bgBoostServices, bgBoostStatus } from './providers/bigisub.js';
import { sizzleReady, szBoostServices, szBoostStatus } from './providers/sizzle.js';

// Services come from Bigisub and Sizzle Social (each service is ordered from the supplier that lists it).
const anySupplier = () => bigisubReady() || sizzleReady();
const isMock = () => !anySupplier() && config.provider === 'mock';
export const boostReady = () => anySupplier() || isMock();
const STATUS = { bigisub: bgBoostStatus, sizzle: szBoostStatus };
const SUPPLIER_NAME = { bigisub: 'Bigisub', sizzle: 'Sizzle', demo: 'Demo' };

/* ---------------- Catalogue (cached for an hour) ---------------- */
const PLATFORMS = {
  instagram: ['Instagram', 'fa-brands fa-instagram', ['instagram.com', 'instagr.am']],
  tiktok: ['TikTok', 'fa-brands fa-tiktok', ['tiktok.com']],
  facebook: ['Facebook', 'fa-brands fa-facebook', ['facebook.com', 'fb.com', 'fb.watch', 'm.me']],
  youtube: ['YouTube', 'fa-brands fa-youtube', ['youtube.com', 'youtu.be']],
  twitter: ['X (Twitter)', 'fa-brands fa-x-twitter', ['twitter.com', 'x.com']],
  telegram: ['Telegram', 'fa-brands fa-telegram', ['t.me', 'telegram.me', 'telegram.org']],
  whatsapp: ['WhatsApp', 'fa-brands fa-whatsapp', ['whatsapp.com', 'wa.me']],
  spotify: ['Spotify', 'fa-brands fa-spotify', ['spotify.com']],
  audiomack: ['Audiomack', 'fa-solid fa-music', ['audiomack.com']],
  applemusic: ['Apple Music', 'fa-brands fa-apple', ['apple.com']],
  linkedin: ['LinkedIn', 'fa-brands fa-linkedin', ['linkedin.com']],
  snapchat: ['Snapchat', 'fa-brands fa-snapchat', ['snapchat.com']],
  threads: ['Threads', 'fa-brands fa-threads', ['threads.net', 'threads.com']],
  twitch: ['Twitch', 'fa-brands fa-twitch', ['twitch.tv']],
  soundcloud: ['SoundCloud', 'fa-brands fa-soundcloud', ['soundcloud.com']],
  boomplay: ['Boomplay', 'fa-solid fa-music', ['boomplay.com']],
  pinterest: ['Pinterest', 'fa-brands fa-pinterest', ['pinterest.com', 'pin.it']],
  discord: ['Discord', 'fa-brands fa-discord', ['discord.gg', 'discord.com']],
};
const platformInfo = p => PLATFORMS[p] || [p.charAt(0).toUpperCase() + p.slice(1), 'fa-solid fa-hashtag', null];

const DEMO = [
  { id: 1, name: 'Instagram Likes | Real | Instant', platform: 'instagram', category: 'Instagram Likes', price_display: { amount: 500 }, pricing_model: 'per_1000', min_quantity: 50, max_quantity: 50000, is_active: true },
  { id: 2, name: 'TikTok Followers | High quality', platform: 'tiktok', category: 'TikTok Followers', price_display: { amount: 2500 }, pricing_model: 'per_1000', min_quantity: 100, max_quantity: 20000, is_active: true },
  { id: 3, name: 'YouTube Views | Lifetime', platform: 'youtube', category: 'YouTube Views', price_display: { amount: 1800 }, pricing_model: 'per_1000', min_quantity: 500, max_quantity: 100000, is_active: true, has_refill: true },
];

let cache = { at: 0, list: [] }, loading = null;
const HOUR = 3600_000;
/** Only services ordered with just a link + quantity (no custom comments, polls, usernames…). */
function usable(s) {
  if (s.is_active === false || s.requires_custom_text) return false;
  if (s.pricing_model && s.pricing_model !== 'per_1000') return false;
  if (s.service_type && !/^default$/i.test(String(s.service_type))) return false;
  const per1000 = Number(s.price_display?.amount ?? (Number(s.price) * 1000));
  return Number.isFinite(per1000) && per1000 > 0 && Number(s.min_quantity) > 0 && Number(s.max_quantity) >= Number(s.min_quantity);
}
const clean = (s, supplier = 'bigisub') => ({
  id: String(s.id), supplier, name: String(s.name || '').replace(/[^\x20-\x7E\u00C0-\u024F|]/g, '').replace(/\s{2,}/g, ' ').trim().slice(0, 140),
  platform: String(s.platform || 'other').toLowerCase(), category: String(s.category || 'Other').replace(/[^\x20-\x7E]/g, '').trim().slice(0, 60),
  description: String(s.description || '').slice(0, 300),
  costPer1000Kobo: Math.round(Number(s.price_display?.amount ?? (Number(s.price) * 1000)) * 100),
  min: Number(s.min_quantity), max: Number(s.max_quantity), refill: !!s.has_refill, cancel: !!s.has_cancel,
});
export async function boostCatalog({ force = false } = {}) {
  if (!force && cache.list.length && Date.now() - cache.at < HOUR) return cache.list;
  if (isMock()) { cache = { at: Date.now(), list: DEMO.filter(usable).map(s => clean(s, 'demo')) }; return cache.list; }
  if (!anySupplier()) return [];
  loading ||= (async () => {
    try {
      // Both lists at once; one supplier being down doesn't hide the other's services.
      const [bg, sz] = await Promise.all([
        bigisubReady() ? bgBoostServices().then(l => l.filter(usable).map(s => clean(s, 'bigisub'))).catch(err => { console.error('[boost] Bigisub catalogue:', err.message); return null; }) : [],
        sizzleReady() ? szBoostServices().catch(err => { console.error('[boost] Sizzle catalogue:', err.message); return null; }) : [],
      ]);
      const list = [...(bg || []), ...(sz || [])];
      if (list.length && bg !== null && sz !== null) cache = { at: Date.now(), list };
      else if (list.length) cache = { at: Date.now() - HOUR + 5 * 60_000, list: [...list, ...cache.list.filter(s => (bg === null && s.supplier === 'bigisub') || (sz === null && s.supplier === 'sizzle'))] }; // try the failed one again in 5 min
      if (!cache.list.length) throw new HttpError(503, 'Social Boost is not available right now. Please try again shortly.', { code: 'SERVICE_OFF' });
    } finally { loading = null; }
    return cache.list;
  })();
  return loading;
}
export const _setBoostCache = list => { cache = { at: list ? Date.now() : 0, list: list ? list.filter(usable).map(s => clean(s)) : [] }; }; // tests
export const _setBoostList = list => { cache = { at: Date.now(), list }; }; // tests: services already in our shape

/** What the customer pays for `quantity` of a service (and what it costs us). */
// The app works out the same total from per1000 and minCharge, so what the customer sees is what they pay.
const per1000Kobo = svc => Math.ceil(svc.costPer1000Kobo * (1 + Math.max(0, Number(config.boost.markupPercent) || 0) / 100));
export const boostMinChargeKobo = () => Math.round(Math.max(0, Number(config.boost.minCharge) || 0) * 100);
export function boostPrice(svc, quantity) {
  const costKobo = Math.ceil(svc.costPer1000Kobo * quantity / 1000);
  const priceKobo = Math.ceil(Math.max(Math.ceil(per1000Kobo(svc) * quantity / 1000), boostMinChargeKobo(), costKobo + 1) / 10) * 10; // whole 10 kobo
  return { costKobo, priceKobo };
}
const per1000Price = svc => per1000Kobo(svc) / 100;
export const BIGISUB_MIN_ORDER_KOBO = 2500; // "Minimum order value is N25" (Bigisub's own cost, not our price)
/** The smallest quantity Bigisub accepts for this service: its own minimum, raised so the order is worth at least ₦25. */
export const boostMinQty = svc => (svc.supplier && svc.supplier !== 'bigisub' ? svc.min
  : Math.min(svc.max, Math.max(svc.min, svc.costPer1000Kobo > 0 ? Math.ceil(BIGISUB_MIN_ORDER_KOBO * 1000 / svc.costPer1000Kobo) : svc.min)));

/** Platforms with their services, for the Social Boost page. */
export async function publicBoost() {
  const list = await boostCatalog();
  const by = new Map();
  for (const s of list) { if (!by.has(s.platform)) by.set(s.platform, []); by.get(s.platform).push(s); }
  const order = Object.keys(PLATFORMS);
  return [...by.entries()]
    .sort((a, b) => ((order.indexOf(a[0]) + 1) || 99) - ((order.indexOf(b[0]) + 1) || 99) || b[1].length - a[1].length)
    .map(([p, items]) => {
      const [label, icon] = platformInfo(p);
      return { id: p, label, icon, services: items.sort((a, b) => a.category.localeCompare(b.category) || per1000Price(a) - per1000Price(b))
        .map(s => ({ id: s.id, name: s.name, category: s.category, description: s.description, per1000: per1000Price(s), min: boostMinQty(s), max: s.max, refill: s.refill })) };
    });
}

/** Checks a boost order and works out the price. */
export async function planBoost(b) {
  if (!boostReady()) throw new HttpError(503, 'Social Boost is not available right now.', { code: 'SERVICE_OFF' });
  const svc = (await boostCatalog()).find(s => s.id === String(b.serviceId ?? ''));
  if (!svc) throw bad('That boost is no longer available. Please pick another.', 'service');
  const quantity = parseInt(b.quantity, 10);
  const minQty = boostMinQty(svc);
  if (!(quantity >= minQty && quantity <= svc.max)) throw bad(`Enter a quantity from ${minQty.toLocaleString()} to ${svc.max.toLocaleString()}.`, 'quantity');
  let url;
  try { url = new URL(String(b.link || '').trim()); } catch { throw bad('Paste the full link, starting with https://', 'link'); }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) throw bad('Paste the full link, starting with https://', 'link');
  const hosts = platformInfo(svc.platform)[2];
  const host = url.hostname.toLowerCase().replace(/^www\./, '').replace(/^m\./, '');
  if (hosts && !hosts.some(h => host === h || host.endsWith('.' + h))) throw bad(`That doesn’t look like a ${platformInfo(svc.platform)[0]} link. Copy the link from the ${platformInfo(svc.platform)[0]} app.`, 'link');
  const link = url.toString().slice(0, 500);
  return { svc, quantity, link, platformLabel: platformInfo(svc.platform)[0], ...boostPrice(svc, quantity) };
}

/* ---------------- Following orders: refunds for cancelled / failed / partial ---------------- */
const FINAL = ['completed', 'cancelled', 'canceled', 'failed', 'refunded', 'partial'];
export const publicBoostOrder = r => r && ({ ref: r.ref, service: r.service_name, platform: platformInfo(r.platform)[0], link: r.link, quantity: r.quantity, status: r.status, refunded: (r.refunded_kobo || 0) / 100, total: (r.total_kobo || 0) / 100, createdAt: r.created_at });

/** Refunds the part of a boost order that wasn't delivered (once). share = 0..1 of the amount paid. */
function refundBoost(row, share, why) {
  let amt = 0;
  tx(() => {
    const r = get('SELECT b.*, t.id AS txn_id, t.status AS txn_status, t.total_kobo, t.user_id AS uid FROM boost_orders b JOIN transactions t ON t.ref = b.ref WHERE b.ref = ?', row.ref);
    if (!r || r.refunded_kobo > 0 || r.txn_status !== 'success') return;
    amt = Math.min(r.total_kobo, Math.max(0, Math.round(r.total_kobo * share)));
    if (amt <= 0) return;
    creditWallet(r.uid, amt, { service: 'refund', title: `Refund: ${r.service_name.slice(0, 60)}`, fields: [['Order', r.ref], ['Reason', why]] });
    run('UPDATE boost_orders SET refunded_kobo = ? WHERE ref = ?', amt, r.ref);
    // Refunded in full: it's no longer a sale (reports, referral targets) and the referrer's commission goes back.
    if (amt === r.total_kobo) { run(`UPDATE transactions SET status = 'refunded' WHERE id = ?`, r.txn_id); reverseForTxn(r.txn_id); }
  });
  if (amt > 0) notify(row.user_id, 'orderRefunded', { title: row.service_name, amount: amt / 100, ref: row.ref, balance: (get('SELECT wallet_kobo FROM users WHERE id = ?', row.user_id).wallet_kobo) / 100 });
  return amt;
}

/** Checks orders still running (each at most every 15 minutes, for up to 60 days). */
export async function checkBoostOrders({ limit = 40, force = false } = {}) {
  if (!anySupplier()) return 0;
  const since = new Date(Date.now() - 60 * 86_400_000).toISOString(), stale = new Date(Date.now() - (force ? 0 : 15 * 60_000)).toISOString();
  const rows = all(`SELECT * FROM boost_orders WHERE order_id IS NOT NULL AND status NOT IN (${FINAL.map(() => '?').join(',')}) AND created_at >= ? AND COALESCE(checked_at, '') <= ? ORDER BY checked_at LIMIT ?`, ...FINAL, since, stale, limit);
  let n = 0;
  for (const row of rows) {
    let s;
    const status_ = STATUS[row.supplier];
    if (!status_) { run('UPDATE boost_orders SET checked_at = ? WHERE ref = ?', now(), row.ref); continue; }
    try { s = await status_(row.order_id); } catch (err) { console.error('[boost] status', row.ref, err.message); run('UPDATE boost_orders SET checked_at = ? WHERE ref = ?', now(), row.ref); continue; }
    const status = s.status === 'canceled' ? 'cancelled' : (s.status || row.status);
    run('UPDATE boost_orders SET status = ?, checked_at = ? WHERE ref = ?', status, now(), row.ref);
    n++;
    if (['cancelled', 'failed', 'refunded'].includes(status)) refundBoost(row, 1, `Order ${status}`);
    else if (status === 'partial') {
      const remains = s.remains ?? (s.delivered != null ? row.quantity - s.delivered : null);
      if (remains != null && remains > 0) refundBoost(row, remains / row.quantity, `Only part delivered (${(row.quantity - remains).toLocaleString()} of ${row.quantity.toLocaleString()})`);
      else tgAlert('failedOrders', `⚠️ Boost partly delivered: ${row.service_name.slice(0, 60)}`, [`Ref ${row.ref} · ${SUPPLIER_NAME[row.supplier] || row.supplier} order ${row.order_id}`, `${SUPPLIER_NAME[row.supplier] || 'The supplier'} didn’t say how much was delivered. Check it and refund the customer the undelivered part.`], 'admin/transactions');
    }
  }
  return n;
}
