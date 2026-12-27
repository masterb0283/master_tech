// In-app notifications (the bell) and phone/computer push notifications.
//   inbox(userId, { title, body, link }) stores a notification and pushes it to every device the customer turned
//   notifications on for (Web Push, works for the installed app and in Chrome/Edge/Firefox/Safari 16.4+).
// Push needs VAPID keys on the server (VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY); without them only the bell is used.
import webpush from 'web-push';
import config from './config.js';
import { all, get, run } from './db.js';
import { newId, now } from './util.js';

const vapid = () => ({ pub: process.env.VAPID_PUBLIC_KEY || '', priv: process.env.VAPID_PRIVATE_KEY || '' });
export const pushConfigured = () => vapid().pub.length > 60 && vapid().priv.length > 30;
let sender = (sub, payload, opts) => webpush.sendNotification(sub, payload, opts); // replaceable in tests
export const setPushSender = fn => { sender = fn; };

/** Sends a push to all of the customer's devices; removes subscriptions the browser has cancelled. */
export async function sendPush(userId, { title, body, link }) {
  if (!pushConfigured()) return 0;
  const subs = all('SELECT * FROM push_subs WHERE user_id = ?', userId);
  let sent = 0;
  for (const s of subs) {
    try {
      await sender({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
        JSON.stringify({ title, body, url: link ? `/#${link}` : '/#app', tag: 'mt-' + Date.now() }),
        { vapidDetails: { subject: `mailto:${config.support.email}`, publicKey: vapid().pub, privateKey: vapid().priv }, TTL: 6 * 3600, urgency: 'high' });
      sent++;
    } catch (err) {
      if (err?.statusCode === 404 || err?.statusCode === 410) run('DELETE FROM push_subs WHERE id = ?', s.id); // device unsubscribed
      else console.error('[push]', err?.statusCode || '', err?.message);
    }
  }
  return sent;
}

/** Adds a notification to the customer's bell and pushes it to their devices. Never throws. */
export function inbox(userId, { title, body = '', link = 'app', kind = 'info' }) {
  try {
    if (!userId || !title) return;
    run('INSERT INTO notifications (id, user_id, kind, title, body, link, created_at) VALUES (?,?,?,?,?,?,?)',
      newId('n'), userId, kind, String(title).slice(0, 140), String(body).slice(0, 400), link, now());
    // keep the newest 100 per customer
    run(`DELETE FROM notifications WHERE user_id = ? AND id NOT IN (SELECT id FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 100)`, userId, userId);
    sendPush(userId, { title, body, link }).catch(() => {});
    if (kind !== 'newDevice') { const at = Date.now(); import('./tgbot.js').then(m => m.tgNotify(userId, { title, body, link, at })).catch(() => {}); } // the customer's Telegram, if connected
  } catch (err) { console.error('[inbox]', err.message); }
}

export const unreadCount = userId => get('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL', userId).n;
export const publicVapidKey = () => (pushConfigured() ? vapid().pub : null);
