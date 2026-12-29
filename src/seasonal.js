// Celebrations of the year (Nigeria time):
//   - currentSeason(): the celebration the app greets customers with when they open it (a card with a short shower
//     of snow, confetti, hearts, moons…). The app shows it once per customer per celebration.
//   - sendSeasonalWishes(): on the day itself (from 8am), every active customer gets the wishes in the bell, and as a
//     push notification on devices where they turned notifications on. Once per customer per celebration.
// Fixed dates (New Year, Valentine, Women's Day, Workers' Day, Children's Day, Democracy Day, Independence Day,
// Christmas), Christian movable feasts worked out from Easter (Mothering Sunday, Good Friday to Easter Monday) and
// Father's Day, and Islamic dates from the Umm al-Qura calendar (Ramadan, Eid al-Fitr, Eid al-Adha, Maulud).
// Islamic dates depend on the moon sighting, so the owner can move them a day or two, or switch any celebration off,
// in Admin › Settings › Celebrations (stored in settings.seasons).
import { all, get, run } from './db.js';
import { inbox } from './inbox.js';
import { now } from './util.js';

run(`CREATE TABLE IF NOT EXISTS season_wishes (
  key TEXT NOT NULL, user_id TEXT NOT NULL, sent_at TEXT NOT NULL,
  PRIMARY KEY (key, user_id)
)`);

/* ---------------- dates ---------------- */
const DAY = 86400_000;
const iso = t => new Date(t).toISOString().slice(0, 10);
const utc = (y, m, d) => Date.UTC(y, m - 1, d);
const addDays = (s, n) => iso(Date.parse(s + 'T00:00:00Z') + n * DAY);
const range = (s, from, to) => Array.from({ length: to - from + 1 }, (_, i) => addDays(s, from + i));
/** Today in Nigeria (UTC+1, no daylight saving): { day: 'YYYY-MM-DD', y, h }. */
const lagos = (t = Date.now()) => { const d = new Date(t + 3600_000); return { day: d.toISOString().slice(0, 10), y: d.getUTCFullYear(), h: d.getUTCHours() }; };

/** Easter Sunday (Gregorian, anonymous algorithm). */
export function easter(y) {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31), day = ((h + l - 7 * m + 114) % 31) + 1;
  return iso(utc(y, month, day));
}
/** The nth Sunday of a month (Father's Day: 3rd Sunday of June). */
const nthSunday = (y, m, n) => { const first = new Date(utc(y, m, 1)).getUTCDay(); return iso(utc(y, m, 1 + ((7 - first) % 7) + (n - 1) * 7)); };

/** Islamic (Umm al-Qura) month/day → its Gregorian dates in a Gregorian year (the Islamic year is 11 days shorter,
 * so a date can come twice, e.g. Ramadan on 5 Jan and 26 Dec 2030). Cached per year; [] if the calendar is unavailable. */
const hijriCache = new Map();
function hijri(y, month, day) {
  if (!hijriCache.has(y)) try {
    const f = new Intl.DateTimeFormat('en-u-ca-islamic-umalqura', { day: 'numeric', month: 'numeric', timeZone: 'UTC' });
    const map = new Map();
    for (let t = utc(y, 1, 1); t < utc(y + 1, 1, 1); t += DAY) {
      const p = Object.fromEntries(f.formatToParts(new Date(t)).map(x => [x.type, x.value]));
      const k = `${+p.month}-${+p.day}`;
      const prev = map.get(k), d = iso(t);
      if (!prev) map.set(k, [d]); else if (Date.parse(d) - Date.parse(prev[prev.length - 1]) > 300 * DAY) prev.push(d);
    }
    hijriCache.set(y, map);
  } catch (err) { console.error('[season] Islamic calendar unavailable:', err.message); hijriCache.set(y, new Map()); }
  return hijriCache.get(y).get(`${month}-${day}`) || [];
}
const ordinal = n => n + (n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] || 'th');

/* ---------------- the celebrations ----------------
 * when(y) → { send: 'YYYY-MM-DD', show: [days the app card shows] }, or a list of them (moon dates), or null.
 * card: what the app shows; {name} becomes the customer's first name. */
const fixed = (m, d, before = 0, after = 0) => y => { const s = iso(utc(y, m, d)); return { send: s, show: range(s, -before, after) }; };
const moonDay = (hm, hd, after = 0) => y => hijri(y, hm, hd).map(s => ({ send: s, show: range(s, 0, after) }));
const MOONS = ['🌙', '⭐', '✨'];

export const SEASONS = [
  { id: 'newyear', label: 'New Year', when: fixed(1, 1, 0, 2), link: 'app',
    title: y => `🎉 Happy New Year ${y} from Master VTU!`,
    body: y => `Thank you for growing with us. Wishing you a prosperous ${y} full of joy, good health, open doors and strong network all year! 🥂`,
    card: { art: '🎉', fall: ['🎊', '✨', '🎉', '⭐'], title: 'Happy New Year, {name}!', text: y => `Welcome to ${y}! Thank you for growing with Master VTU. We wish you a prosperous year full of joy, good health, open doors and strong network all year long. 🥂`, cta: 'Gift someone a New Year treat', go: 'app/gift', ok: 'Happy New Year! 🥳' } },
  { id: 'valentine', label: 'Valentine’s Day', when: fixed(2, 14, 1, 1), link: 'app/gift',
    title: () => '💝 Happy Valentine’s Day from Master VTU!',
    body: () => 'Love is in the air, and in your data bundle! 😄 Show someone special you care: send them airtime or data as a gift in seconds. Happy Valentine’s Day! ❤️',
    card: { art: '💝', fall: ['❤️', '💖', '💕', '🌹'], title: 'Happy Valentine’s Day, {name}!', text: () => 'Love is in the air, and in your data bundle! 😄 Show that special someone you care: surprise them with airtime or data as a gift in seconds.', cta: 'Send love with a gift 💌', go: 'app/gift', ok: 'Thank you! ❤️' } },
  { id: 'womensday', label: 'International Women’s Day', when: fixed(3, 8), link: 'app/gift',
    title: () => '💜 Happy International Women’s Day!',
    body: () => 'To every woman keeping the home, the business and the world running: we celebrate you today. Thank you for choosing Master VTU. 💐',
    card: { art: '💜', fall: ['💜', '🌸', '💐'], title: 'Happy Women’s Day, {name}!', text: () => 'Today we celebrate the strong women in our lives. Why not surprise one of them with data or airtime as a gift?', cta: 'Gift a special woman', go: 'app/gift', ok: 'Thank you! 💜' } },
  { id: 'mothers', label: 'Mothering Sunday', when: y => { const s = addDays(easter(y), -21); return { send: s, show: [s] }; }, link: 'app/gift',
    title: () => '💐 Happy Mothering Sunday!',
    body: () => 'To all the amazing mums: thank you for everything you do. Call mum today, and keep her line topped up! ❤️',
    card: { art: '💐', fall: ['💐', '🌸', '❤️'], title: 'Happy Mothering Sunday, {name}!', text: () => 'Celebrate mum today. Send her data or airtime as a gift in seconds, so she can call and video-chat with the whole family.', cta: 'Send mum a gift', go: 'app/gift', ok: 'Love you, Mum! ❤️' } },
  { id: 'easter', label: 'Easter (Good Friday to Easter Monday)', when: y => { const s = easter(y); return { send: s, show: range(s, -2, 1) }; }, link: 'app/gift',
    title: () => '✝️ Happy Easter from Master VTU!',
    body: () => 'He is risen! Wishing you and your family a joyful Easter full of peace, love and new beginnings. 🐣',
    card: { art: '🐣', fall: ['🌸', '🐣', '🌷'], title: 'Happy Easter, {name}!', text: () => 'Wishing you and your family a peaceful and joyful Easter. Celebrating with loved ones far away? Send them data so you can video-call.', cta: 'Send an Easter gift', go: 'app/gift', ok: 'Happy Easter! 🌸' } },
  { id: 'ramadan', label: 'Start of Ramadan', moon: true, when: moonDay(9, 1, 2), link: 'app/data',
    title: () => '🌙 Ramadan Kareem from Master VTU!',
    body: () => 'Wishing all our Muslim customers a blessed and peaceful Ramadan. May your fasting and prayers be accepted. 🤲',
    card: { art: '🌙', fall: MOONS, title: 'Ramadan Kareem, {name}!', text: () => 'Wishing you a blessed and peaceful month of fasting. We’re here day and night, so topping up at sahur or iftar is never a problem.', cta: 'Buy data', go: 'app/data', ok: 'Ramadan Kareem! 🌙' } },
  { id: 'eidfitr', label: 'Eid al-Fitr (Sallah)', moon: true, when: moonDay(10, 1, 2), link: 'app/gift',
    title: () => '🌙 Eid Mubarak from Master VTU!',
    body: () => 'Wishing you and your family a joyful Eid al-Fitr. May Allah accept your fasting and prayers. Barka da Sallah! 🎉',
    card: { art: '🕌', fall: MOONS, title: 'Eid Mubarak, {name}!', text: () => 'Barka da Sallah! Wishing you a joyful celebration with family and friends. Share the joy: send data or airtime to your loved ones.', cta: 'Send a Sallah gift', go: 'app/gift', ok: 'Eid Mubarak! 🌙' } },
  { id: 'workers', label: 'Workers’ Day', when: fixed(5, 1), link: 'app/data',
    title: () => '💪 Happy Workers’ Day!',
    body: () => 'To every hard-working Nigerian: we see you and we celebrate you. Rest well today, and let us handle your data and bills. 💪',
    card: { art: '💪', fall: ['🎉', '💪', '⭐'], title: 'Happy Workers’ Day, {name}!', text: () => 'You work hard every day. Today, rest well: your data, airtime and bills are just a tap away, any time.', cta: 'Buy data', go: 'app/data', ok: 'Thank you! 💪' } },
  { id: 'eidadha', label: 'Eid al-Adha (Sallah)', moon: true, when: moonDay(12, 10, 2), link: 'app/gift',
    title: () => '🌙 Eid Mubarak from Master VTU!',
    body: () => 'Happy Eid al-Adha! Wishing you and your family peace, joy and abundant blessings. Barka da Sallah! 🎉',
    card: { art: '🕌', fall: MOONS, title: 'Eid Mubarak, {name}!', text: () => 'Barka da Sallah! Wishing you a blessed Eid al-Adha with your family and friends. Send data or airtime to loved ones near and far.', cta: 'Send a Sallah gift', go: 'app/gift', ok: 'Eid Mubarak! 🌙' } },
  { id: 'children', label: 'Children’s Day', when: fixed(5, 27), link: 'app/exam',
    title: () => '🎈 Happy Children’s Day!',
    body: () => 'Happy Children’s Day to all our little ones, and to the parents raising them! Wishing every child joy, good health and a bright future. 🧸',
    card: { art: '🎈', fall: ['🎈', '🧸', '🍭'], title: 'Happy Children’s Day, {name}!', text: () => 'Today we celebrate the children in our lives. Data for school research, exam PINs and more are all here when you need them.', cta: 'Buy exam PINs', go: 'app/exam', ok: 'Happy Children’s Day! 🎈' } },
  { id: 'democracy', label: 'Democracy Day', when: fixed(6, 12), link: 'app',
    title: () => '🇳🇬 Happy Democracy Day!',
    body: () => 'Happy Democracy Day, Nigeria! Wishing you peace, unity and progress. 💚🤍💚',
    card: { art: '🇳🇬', fall: ['💚', '🤍', '🇳🇬'], title: 'Happy Democracy Day, {name}!', text: () => 'Here’s to a united, peaceful and prosperous Nigeria. Thank you for choosing Master VTU.', cta: 'Buy data', go: 'app/data', ok: 'Happy Democracy Day! 🇳🇬' } },
  { id: 'fathers', label: 'Father’s Day', when: y => { const s = nthSunday(y, 6, 3); return { send: s, show: [s] }; }, link: 'app/gift',
    title: () => '👔 Happy Father’s Day!',
    body: () => 'To all the great dads: thank you for your love, sacrifice and support. Remember to call dad today! 💙',
    card: { art: '👔', fall: ['💙', '⭐', '👔'], title: 'Happy Father’s Day, {name}!', text: () => 'Celebrate dad today. Send him data or airtime as a gift in seconds.', cta: 'Send dad a gift', go: 'app/gift', ok: 'Happy Father’s Day! 💙' } },
  { id: 'maulud', label: 'Eid-el-Maulud', moon: true, when: moonDay(3, 12), link: 'app',
    title: () => '🌙 Happy Eid-el-Maulud!',
    body: () => 'Wishing our Muslim customers peace and blessings as you celebrate the birth of the Holy Prophet (SAW).',
    card: { art: '🌙', fall: MOONS, title: 'Happy Maulud, {name}!', text: () => 'Peace and blessings to you and your family on this holy day.', cta: 'Buy data', go: 'app/data', ok: 'Thank you! 🌙' } },
  { id: 'independence', label: 'Independence Day', when: fixed(10, 1), link: 'app',
    title: y => `🇳🇬 Happy ${ordinal(y - 1960)} Independence Day, Nigeria!`,
    body: () => 'Proud to serve Nigerians every day. Wishing you and your family peace, unity and prosperity. Happy Independence Day! 💚🤍💚',
    card: { art: '🇳🇬', fall: ['💚', '🤍', '🇳🇬'], title: 'Happy Independence Day, {name}!', text: y => `Nigeria at ${y - 1960}! Proud to serve Nigerians every day. Wishing you peace, unity and prosperity.`, cta: 'Buy data', go: 'app/data', ok: 'Happy Independence Day! 🇳🇬' } },
  { id: 'christmas', label: 'Christmas (24–26 Dec)', when: fixed(12, 25, 1, 1), link: 'app',
    title: () => '🎄 Merry Christmas from Master VTU!',
    body: () => 'Thank you for topping up with us this year. Wishing you and your family a joyful Christmas full of love, light and good network! ❤️',
    card: { art: '🎄', fall: ['❄'], title: 'Merry Christmas, {name}!', text: () => 'Thank you for topping up with Master VTU this year. From all of us, we wish you and your family a joyful Christmas full of love, light and good network! ❤️', cta: 'Send a Christmas gift', go: 'app/gift', ok: 'Merry Christmas! 🎁' } },
];

/* ---------------- owner settings: switch off, move moon dates ---------------- */
let settingsCache = null;
export function seasonSettings() {
  if (!settingsCache) {
    try { settingsCache = JSON.parse(get(`SELECT value FROM settings WHERE key = 'seasons'`)?.value || '{}'); } catch { settingsCache = {}; }
    settingsCache = { off: Array.isArray(settingsCache.off) ? settingsCache.off : [], shift: settingsCache.shift && typeof settingsCache.shift === 'object' ? settingsCache.shift : {} };
  }
  return settingsCache;
}
/** Saves { off: [ids], year, shift: { id: -2..2 } }. A move applies to that year only (the moon is sighted each year),
 * stored as shift['eidadha-2027']; only moon-based celebrations can be moved. */
export function saveSeasonSettings(patch, by = 'admin') {
  const ids = new Set(SEASONS.map(s => s.id)), moon = new Set(SEASONS.filter(s => s.moon).map(s => s.id));
  const cur = seasonSettings();
  const off = Array.isArray(patch.off) ? [...new Set(patch.off.filter(id => ids.has(id)))] : cur.off;
  const shift = { ...cur.shift };
  const y = Math.trunc(Number(patch.year)), year = y >= 2000 && y <= 2100 ? y : lagos().y;
  for (const [id, n] of Object.entries(patch.shift || {})) if (moon.has(id)) { const k = `${id}-${year}`, v = Math.max(-2, Math.min(2, Math.round(Number(n) || 0))); if (v) shift[k] = v; else delete shift[k]; }
  for (const k of Object.keys(shift)) if (!/-\d{4}$/.test(k) || Number(k.slice(-4)) < lagos().y - 1) delete shift[k]; // tidy old years
  const value = { off, shift };
  run(`INSERT INTO settings (key, value, updated_at, updated_by) VALUES ('seasons', ?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
    JSON.stringify(value), now(), by);
  settingsCache = null;
  return seasonSettings();
}
export const resetSeasonCache = () => { settingsCache = null; };

/** A celebration's days in a year, with the owner's settings applied: [{ id, key, label, year, send, show, on, moon, shift }].
 * key marks the wishes as sent: 'eidfitr-2027'; a second one in the same year (moon dates) gets its date: 'ramadan-2030-12-26'. */
function occurrences(s, y) {
  const st = seasonSettings(), n = s.moon ? Number(st.shift[`${s.id}-${y}`]) || 0 : 0;
  return [].concat(s.when(y) || []).map((w, i) => { const send = addDays(w.send, n);
    return { id: s.id, key: i ? `${s.id}-${send}` : `${s.id}-${y}`, label: s.label, year: y, moon: !!s.moon, shift: n, on: !st.off.includes(s.id), send, show: w.show.map(d => addDays(d, n)) }; });
}
/** Every celebration of the year (for Admin), in date order. */
export function seasonCalendar(y = lagos().y) {
  return SEASONS.flatMap(s => occurrences(s, y)).sort((a, b) => a.send.localeCompare(b.send));
}
const cardFor = (s, y) => ({ art: s.card.art, fall: s.card.fall, title: s.card.title, text: s.card.text(y), cta: s.card.cta, go: s.card.go, ok: s.card.ok });

/** The celebration to greet customers with right now, or null: { id, year, card }. */
export function currentSeason(t = Date.now()) {
  const L = lagos(t);
  for (const y of [L.y, L.y - 1]) { // a celebration that started late last year can run into January
    for (const s of SEASONS) for (const o of occurrences(s, y)) {
      if (o.on && o.show.includes(L.day)) return { id: s.id, year: y, key: o.key, card: cardFor(s, y) };
    }
  }
  return null;
}
/** Celebrations whose wishes go out today (usually none or one). */
export function wishesToday(t = Date.now()) {
  const L = lagos(t);
  return SEASONS.flatMap(s => occurrences(s, L.y).map(o => [s, o])).filter(([, o]) => o.on && o.send === L.day);
}

/**
 * The same wishes by email, on the day between 8am and 9pm: verified customers who haven't turned reminder emails off
 * (one unsubscribe for all occasional emails). Marked first ('christmas-2026-mail'), so a restart never sends twice; if
 * the mail service refuses (e.g. daily limit), the mark is undone and it tries again on the next run.
 * At most 250 per run, to stay inside the mail service's daily limit. Returns how many were sent.
 */
export async function emailSeasonalWishes(t = Date.now()) {
  const L = lagos(t);
  if (L.h < 8 || L.h >= 21) return 0;
  const today = wishesToday(t);
  if (!today.length) return 0;
  const [{ mailSeasonal }, { unsubLink }, { default: config }] = await Promise.all([import('./mailer.js'), import('./winback.js'), import('./config.js')]);
  let sent = 0;
  for (const [s, o] of today) {
    const key = `${o.key}-mail`;
    const users = all(`SELECT id, name, email, unsub_token FROM users WHERE status = 'active' AND site_id IS NULL AND email_verified_at IS NOT NULL AND email_reminders <> 0
      AND email IS NOT NULL AND email <> '' AND id NOT IN (SELECT user_id FROM season_wishes WHERE key = ?) LIMIT 250`, key);
    let n = 0;
    for (const u of users) {
      if (!run('INSERT OR IGNORE INTO season_wishes (key, user_id, sent_at) VALUES (?,?,?)', key, u.id, new Date(t).toISOString()).changes) continue;
      const card = cardFor(s, o.year);
      const r = await mailSeasonal(u.email, {
        name: String(u.name || '').trim().split(/\s+/)[0], subject: s.title(o.year), title: card.title.replace(/,?\s*\{name\}/, ''),
        body: s.body(o.year), link: `${config.publicUrl}/#${card.go || s.link}`, cta: card.cta, unsubscribe: unsubLink(u),
      });
      if (r?.error) { run('DELETE FROM season_wishes WHERE key = ? AND user_id = ?', key, u.id); console.error(`[season] ${key}: mail service error, will retry later:`, r.error); if (n) console.log(`[season] ${key}: emailed ${n} customers`); return sent; }
      sent++; n++;
    }
    if (n) console.log(`[season] ${key}: emailed ${n} customers`);
  }
  return sent;
}

/** Sends today's wishes to every active customer who hasn't had them. Returns how many were sent. */
export function sendSeasonalWishes(t = Date.now()) {
  const L = lagos(t);
  if (L.h < 8) return 0;
  let sent = 0;
  for (const [s, o] of wishesToday(t)) {
    const key = o.key;
    const stamp = new Date(t).toISOString();
    let n = 0;
    for (const u of all(`SELECT id FROM users WHERE status = 'active' AND site_id IS NULL AND id NOT IN (SELECT user_id FROM season_wishes WHERE key = ?)`, key)) {
      const ins = run('INSERT OR IGNORE INTO season_wishes (key, user_id, sent_at) VALUES (?,?,?)', key, u.id, stamp);
      if (!ins.changes) continue;
      inbox(u.id, { title: s.title(o.year), body: s.body(o.year), link: s.link, kind: 'info' });
      sent++; n++;
    }
    if (n) console.log(`[season] ${key}: wishes sent to ${n} customers`);
  }
  return sent;
}
