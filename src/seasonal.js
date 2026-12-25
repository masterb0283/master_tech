// Seasonal greetings (Nigeria time):
//   - currentSeason(): which greeting the app shows customers when they open it (e.g. Christmas, 24–26 Dec).
//     The app shows it once per customer per year.
//   - sendSeasonalWishes(): on the day itself (from 8am), every active customer gets the wishes in the bell,
//     and as a push notification on devices where they turned notifications on. Once per customer per year.
import { all, run } from './db.js';
import { inbox } from './inbox.js';

run(`CREATE TABLE IF NOT EXISTS season_wishes (
  key TEXT NOT NULL, user_id TEXT NOT NULL, sent_at TEXT NOT NULL,
  PRIMARY KEY (key, user_id)
)`);

const lagos = (t = Date.now()) => { const d = new Date(t + 3600_000); return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate(), h: d.getUTCHours() }; };

// show: days the app greets customers on open; send: the day the bell message goes out.
const SEASONS = [
  {
    id: 'christmas', month: 12, show: [24, 25, 26], send: 25,
    title: '🎄 Merry Christmas from Master VTU!',
    body: 'Thank you for topping up with us this year. Wishing you and your family a joyful Christmas full of love, light and good network! ❤️',
    link: 'app',
  },
];

/** The season to greet customers with right now, or null. */
export function currentSeason(t = Date.now()) {
  const L = lagos(t);
  const s = SEASONS.find(x => x.month === L.m && x.show.includes(L.d));
  return s ? { id: s.id, year: L.y } : null;
}

/** Sends the day's wishes to every active customer who hasn't had them this year. Returns how many were sent. */
export function sendSeasonalWishes(t = Date.now()) {
  const L = lagos(t);
  const s = SEASONS.find(x => x.month === L.m && x.send === L.d);
  if (!s || L.h < 8) return 0;
  const key = `${s.id}-${L.y}`;
  const stamp = new Date(t).toISOString();
  let sent = 0;
  for (const u of all(`SELECT id FROM users WHERE status = 'active' AND id NOT IN (SELECT user_id FROM season_wishes WHERE key = ?)`, key)) {
    const ins = run('INSERT OR IGNORE INTO season_wishes (key, user_id, sent_at) VALUES (?,?,?)', key, u.id, stamp);
    if (!ins.changes) continue;
    inbox(u.id, { title: s.title, body: s.body, link: s.link, kind: 'info' });
    sent++;
  }
  if (sent) console.log(`[season] ${key}: wishes sent to ${sent} customers`);
  return sent;
}
