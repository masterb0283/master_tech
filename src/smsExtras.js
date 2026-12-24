// Bulk SMS extras:
//   - Scheduled messages: write a message now, choose a date and time, and it is sent then. The wallet is charged when
//     it goes out (like auto top-ups), so the price and the daily limit are checked at that moment.
//   - Birthday messages: keep a list of customers / members with their birthdays; on the day, each one gets a message
//     with their name in it (e.g. "Happy birthday {name}!"), sent at about 8am Nigeria time and charged per message.
// Both are approved once with the transaction PIN; if the wallet is short when it's time, nothing is sent and the
// customer is told (bell + push). Sending itself goes through the normal purchase (service 'sms'), so refunds,
// delivery reports and the anti-scam message checks are the same as a message sent by hand.
import { all, get, run, tx } from './db.js';
import { inbox } from './inbox.js';
import { HttpError, bad, isPhone, normalizePhone, newId, now } from './util.js';
import { planSms, checkMessage, checkSender, sendersFor } from './sms.js';

export const SCHEDULE_MAX = 30;      // waiting scheduled messages per customer
export const SCHEDULE_DAYS = 60;     // how far ahead
export const BDAY_MAX = 2000;        // birthday contacts per customer
export const BDAY_HOUR = 8;          // Nigeria time

run(`CREATE TABLE IF NOT EXISTS sms_scheduled (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, sender TEXT NOT NULL, numbers TEXT NOT NULL,
  body TEXT NOT NULL, send_at TEXT NOT NULL, status TEXT NOT NULL, ref TEXT, error TEXT, created_at TEXT NOT NULL, sent_at TEXT)`);
run('CREATE INDEX IF NOT EXISTS sms_scheduled_due ON sms_scheduled (status, send_at)');
run(`CREATE TABLE IF NOT EXISTS sms_bday_contacts (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, name TEXT NOT NULL, phone TEXT NOT NULL,
  day INTEGER NOT NULL, month INTEGER NOT NULL, last_year INTEGER, created_at TEXT NOT NULL, UNIQUE (user_id, phone))`);
run('CREATE INDEX IF NOT EXISTS sms_bday_day ON sms_bday_contacts (month, day)');
run(`CREATE TABLE IF NOT EXISTS sms_bday_settings (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, enabled INTEGER NOT NULL DEFAULT 0, sender TEXT,
  body TEXT NOT NULL, last_short TEXT, updated_at TEXT NOT NULL)`);

/** Nigeria (UTC+1, no daylight saving) date parts for a moment. */
export const lagos = (t = Date.now()) => { const d = new Date(t + 3600_000); return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate(), h: d.getUTCHours() }; };
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DAYS_IN = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
export const DEFAULT_BDAY = 'Happy birthday {name}! Wishing you a wonderful year ahead, full of joy and good health.';

/* ---------------- Scheduled messages ---------------- */
const publicScheduled = r => ({
  id: r.id, sender: r.sender, numbers: JSON.parse(r.numbers).length, body: r.body, sendAt: r.send_at, status: r.status,
  ref: r.ref, error: r.error || '', createdAt: r.created_at, sentAt: r.sent_at,
});
export const listScheduled = userId => all(`SELECT * FROM sms_scheduled WHERE user_id = ? ORDER BY CASE status WHEN 'scheduled' THEN 0 ELSE 1 END, send_at DESC LIMIT 40`, userId).map(publicScheduled);

/** Checks the message like a normal send (sender, numbers, text, today's limit) and saves it for later. PIN checked by the caller. */
export function scheduleSms(user, b) {
  const when = Date.parse(String(b?.sendAt || ''));
  if (!Number.isFinite(when)) throw bad('Choose the date and time to send it.', 'sendAt');
  if (when < Date.now() + 4 * 60_000) throw bad('Choose a time at least 5 minutes from now (or send it now instead).', 'sendAt');
  if (when > Date.now() + SCHEDULE_DAYS * 86400_000) throw bad(`You can schedule up to ${SCHEDULE_DAYS} days ahead.`, 'sendAt');
  const p = planSms(user, b); // same checks as sending now
  if (get(`SELECT COUNT(*) AS n FROM sms_scheduled WHERE user_id = ? AND status = 'scheduled'`, user.id).n >= SCHEDULE_MAX) throw bad(`You can have up to ${SCHEDULE_MAX} scheduled messages waiting.`, 'sendAt');
  const id = newId('ss');
  run(`INSERT INTO sms_scheduled (id, user_id, sender, numbers, body, send_at, status, created_at) VALUES (?,?,?,?,?,?, 'scheduled', ?)`,
    id, user.id, p.sender, JSON.stringify(p.numbers), p.message, new Date(when).toISOString(), now());
  return { id, numbers: p.numbers.length, pages: p.pages, amount: p.amountKobo / 100, sendAt: new Date(when).toISOString() };
}
export function cancelScheduled(user, id) {
  if (!run(`UPDATE sms_scheduled SET status = 'cancelled' WHERE id = ? AND user_id = ? AND status = 'scheduled'`, String(id), user.id).changes) {
    throw new HttpError(409, 'This message has already been sent or cancelled.', { code: 'SCHEDULE_CLOSED' });
  }
}

/* ---------------- Birthday messages ---------------- */
export function bdaySettings(userId) {
  const s = get('SELECT * FROM sms_bday_settings WHERE user_id = ?', userId);
  return { enabled: !!s?.enabled, sender: s?.sender || sendersFor(userId)[0] || '', body: s?.body || DEFAULT_BDAY, hour: BDAY_HOUR };
}
/** Saves the birthday message and turns it on/off. PIN is checked by the caller when turning it on. */
export function saveBdaySettings(user, b) {
  const enabled = !!b?.enabled;
  const body = checkMessage(String(b?.body ?? '').trim() || DEFAULT_BDAY);
  if (body.replaceAll('{name}', 'Oluwaseyifunmi').length > 459) throw bad('Keep the birthday message short (up to 3 pages with the name in it).', 'body');
  let sender = String(b?.sender ?? '').trim().replace(/\s+/g, ' ');
  const senders = sendersFor(user.id);
  if (!sender && senders.length) sender = senders[0];
  if (!senders.includes(sender)) sender = checkSender(sender);
  run(`INSERT INTO sms_bday_settings (user_id, enabled, sender, body, updated_at) VALUES (?,?,?,?,?)
       ON CONFLICT(user_id) DO UPDATE SET enabled = excluded.enabled, sender = excluded.sender, body = excluded.body, updated_at = excluded.updated_at`,
  user.id, enabled ? 1 : 0, sender, body, now());
  return bdaySettings(user.id);
}

const publicContact = c => ({ id: c.id, name: c.name, phone: c.phone, day: c.day, month: c.month, label: `${c.day} ${MONTHS[c.month - 1]}` });
export function listContacts(userId) {
  const { m, d } = lagos();
  const key = c => ((c.month - m + 12) % 12) * 40 + (c.month === m && c.day < d ? 12 * 40 : 0) + c.day; // next birthday first
  return all('SELECT * FROM sms_bday_contacts WHERE user_id = ?', userId).sort((a, b) => key(a) - key(b)).map(publicContact);
}

/** "Ada Obi, 08031234567, 14/03" (or 14-03, 14 Mar, 14 March) → { name, phone, day, month } */
export function parseContactLine(line) {
  const parts = String(line).split(/[,;\t|]+/).map(s => s.trim()).filter(Boolean);
  let phone = null, day = null, month = null; const words = [];
  for (const p of parts) {
    const ph = normalizePhone(p);
    if (!phone && isPhone(ph)) { phone = ph; continue; }
    const num = /^(\d{1,2})\s*[/.\-\s]\s*(\d{1,2})(?:\s*[/.\-]\s*\d{2,4})?$/.exec(p);
    const word = /^(\d{1,2})(?:st|nd|rd|th)?\s*[-\s]?\s*([A-Za-z]{3,9})\.?(?:\s*,?\s*\d{2,4})?$/.exec(p) || /^([A-Za-z]{3,9})\.?\s*(\d{1,2})(?:st|nd|rd|th)?(?:\s*,?\s*\d{2,4})?$/.exec(p);
    if (day == null && num) { day = +num[1]; month = +num[2]; continue; }
    if (day == null && word) {
      const [dd, mm] = /^\d/.test(word[1]) ? [word[1], word[2]] : [word[2], word[1]];
      const mi = MONTHS.findIndex(x => x.toLowerCase().startsWith(mm.toLowerCase().slice(0, 3)));
      if (mi >= 0) { day = +dd; month = mi + 1; continue; }
    }
    words.push(p);
  }
  const name = words.join(' ').replace(/[^\p{L}\p{N} .'-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 40);
  return { name, phone, day, month };
}
function checkContact(c) {
  if (!c.name || c.name.length < 2) throw bad('Enter the person’s name.', 'name');
  if (!c.phone || !isPhone(c.phone)) throw bad('Enter a valid 11-digit phone number.', 'phone');
  if (!(c.month >= 1 && c.month <= 12 && c.day >= 1 && c.day <= DAYS_IN[c.month - 1])) throw bad('Enter a real birthday (day and month).', 'birthday');
}
/** Adds one contact ({ name, phone, day, month }) or many ({ lines: "Name, number, 14/03\n..." }). Same number = updated. */
export function addContacts(user, b) {
  const list = b?.lines != null
    ? String(b.lines).split(/\r?\n/).map(s => s.trim()).filter(Boolean).slice(0, BDAY_MAX).map(parseContactLine)
    : [{ name: String(b?.name || '').trim().slice(0, 40), phone: normalizePhone(b?.phone), day: parseInt(b?.day, 10), month: parseInt(b?.month, 10) }];
  if (!list.length) throw bad('Add at least one person.', 'lines');
  const bad_ = [];
  const ok = list.filter((c, i) => { try { checkContact(c); return true; } catch (err) { bad_.push(`Line ${i + 1}: ${err.message}`); return false; } });
  if (b?.lines == null && bad_.length) checkContact(list[0]); // single add: show the real reason
  const have = get('SELECT COUNT(*) AS n FROM sms_bday_contacts WHERE user_id = ?', user.id).n;
  if (have + ok.length > BDAY_MAX + ok.filter(c => get('SELECT 1 FROM sms_bday_contacts WHERE user_id = ? AND phone = ?', user.id, c.phone)).length) throw bad(`You can keep up to ${BDAY_MAX} birthdays.`, 'lines');
  tx(() => {
    for (const c of ok) {
      run(`INSERT INTO sms_bday_contacts (id, user_id, name, phone, day, month, created_at) VALUES (?,?,?,?,?,?,?)
           ON CONFLICT(user_id, phone) DO UPDATE SET name = excluded.name, day = excluded.day, month = excluded.month`,
      newId('bd'), user.id, c.name, c.phone, c.day, c.month, now());
    }
  });
  return { added: ok.length, skipped: bad_.slice(0, 20) };
}
export const deleteContact = (user, id) => run('DELETE FROM sms_bday_contacts WHERE id = ? AND user_id = ?', String(id), user.id).changes > 0;

/* ---------------- The sender (runs every minute) ---------------- */
async function sendOne(user, b, buy) {
  try {
    const r = await buy(user, { service: 'sms', ...b }, { pinChecked: true });
    if (r.status === 502) return { ok: false, error: r.body.error || 'The SMS company couldn’t send it. You were refunded.', ref: r.body.transaction?.ref };
    return { ok: true, ref: r.body.transaction?.ref };
  } catch (err) {
    return { ok: false, error: err.message, code: err.code };
  }
}

/** Sends scheduled messages that are due and today's birthday messages. `buy` is performPurchase. */
export async function runSmsExtras(buy, t = Date.now()) {
  let sent = 0;
  run(`UPDATE sms_scheduled SET status = 'failed', error = 'Interrupted while sending. Check Sent messages before sending it again.' WHERE status = 'sending' AND send_at < ?`, new Date(t - 15 * 60_000).toISOString());
  // 1) Scheduled messages (each is claimed first, so two runs can't both send it).
  for (const s of all(`SELECT * FROM sms_scheduled WHERE status = 'scheduled' AND send_at <= ? ORDER BY send_at LIMIT 20`, new Date(t).toISOString())) {
    if (!run(`UPDATE sms_scheduled SET status = 'sending' WHERE id = ? AND status = 'scheduled'`, s.id).changes) continue;
    const user = get(`SELECT * FROM users WHERE id = ? AND status = 'active'`, s.user_id);
    const r = user ? await sendOne(user, { sender: s.sender, numbers: JSON.parse(s.numbers).join('\n'), message: s.body }, buy) : { ok: false, error: 'Account not active.' };
    run(`UPDATE sms_scheduled SET status = ?, ref = ?, error = ?, sent_at = ? WHERE id = ?`, r.ok ? 'sent' : 'failed', r.ref || null, r.ok ? null : String(r.error).slice(0, 300), now(), s.id);
    if (r.ok) sent++;
    else if (user) inbox(user.id, { title: '✉️ Scheduled SMS not sent', body: `${r.code === 'INSUFFICIENT' ? 'Your wallet didn’t have enough money when it was time to send it. Fund your wallet and send it again.' : String(r.error).slice(0, 200)}`, link: 'app/sms?v=scheduled', kind: 'alert' });
  }
  // 2) Birthday messages, once a day from BDAY_HOUR Nigeria time.
  const L = lagos(t);
  if (L.h >= BDAY_HOUR) {
    const leap = !(L.y % 4 === 0 && (L.y % 100 !== 0 || L.y % 400 === 0)) && L.m === 2 && L.d === 28; // 29 Feb birthdays on 28 Feb
    const due = all(`SELECT c.*, s.sender, s.body FROM sms_bday_contacts c JOIN sms_bday_settings s ON s.user_id = c.user_id
                     WHERE s.enabled = 1 AND COALESCE(c.last_year, 0) < ? AND c.month = ? AND (c.day = ? OR (? AND c.day = 29)) LIMIT 200`, L.y, L.m, L.d, leap ? 1 : 0);
    const short = new Set();
    for (const c of due) {
      if (short.has(c.user_id)) continue;
      if (!run('UPDATE sms_bday_contacts SET last_year = ? WHERE id = ? AND COALESCE(last_year, 0) < ?', L.y, c.id, L.y).changes) continue;
      const user = get(`SELECT * FROM users WHERE id = ? AND status = 'active'`, c.user_id);
      if (!user) continue;
      const first = c.name.split(' ')[0];
      const r = await sendOne(user, { sender: c.sender, numbers: c.phone, message: c.body.replaceAll('{name}', first) }, buy);
      if (r.ok) { sent++; continue; }
      if (r.code === 'INSUFFICIENT') {
        run('UPDATE sms_bday_contacts SET last_year = NULL WHERE id = ?', c.id); // try again on the next run once funded
        short.add(c.user_id);
        const today = `${L.y}-${L.m}-${L.d}`;
        if (run(`UPDATE sms_bday_settings SET last_short = ? WHERE user_id = ? AND COALESCE(last_short, '') <> ?`, today, c.user_id, today).changes) {
          inbox(c.user_id, { title: '🎂 Birthday SMS waiting: fund your wallet', body: `It’s ${c.name}’s birthday today, but your wallet is too low to send the message. Fund it today and we’ll send it automatically.`, link: 'app/fund', kind: 'alert' });
        }
      } else {
        inbox(c.user_id, { title: '🎂 Birthday SMS not sent', body: `We couldn’t send ${c.name}’s birthday message: ${String(r.error).slice(0, 160)}`, link: 'app/sms?v=birthdays', kind: 'alert' });
      }
    }
  }
  return sent;
}
