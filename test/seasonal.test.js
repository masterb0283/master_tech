// Celebrations of the year: the greeting card shows on the right days (Nigeria time), the wishes go out once per
// customer on the day from 8am, Islamic dates can be moved, any celebration can be switched off.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-season-'));
Object.assign(process.env, { DB_FILE: path.join(tmp, 's.db'), VTU_PROVIDER: 'mock', MAIL_PROVIDER: 'console', VAPID_PUBLIC_KEY: '', VAPID_PRIVATE_KEY: '' });
const { run, all } = await import('../src/db.js');
const S = await import('../src/seasonal.js');
const { sendSeasonalWishes } = S;
const currentSeason = t => { const c = S.currentSeason(t); return c && { id: c.id, year: c.year }; }; // card checked separately
const at = s => Date.parse(s); // UTC; Nigeria is UTC+1

test('the Christmas card shows on 24–26 Dec in Nigeria, not before or after', () => {
  assert.equal(currentSeason(at('2026-12-23T22:59:00Z')), null, '23 Dec 23:59 in Lagos');
  assert.deepEqual(currentSeason(at('2026-12-23T23:00:00Z')), { id: 'christmas', year: 2026 }, '24 Dec 00:00 in Lagos');
  assert.deepEqual(currentSeason(at('2026-12-26T22:00:00Z')), { id: 'christmas', year: 2026 });
  assert.equal(currentSeason(at('2026-12-26T23:00:00Z')), null, '27 Dec in Lagos');
});

test('wishes go to every active customer once, on Christmas Day from 8am', () => {
  const add = (id, status) => run(`INSERT INTO users (id, name, email, phone, pass_hash, role, status, referral_code, account_number, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
    id, 'Ada ' + id, id + '@s.test', '0803000000' + id.slice(1), 'x', 'user', status, 'R' + id, '99' + id, new Date().toISOString());
  add('u1', 'active'); add('u2', 'active'); add('u3', 'suspended');
  assert.equal(sendSeasonalWishes(at('2026-12-24T12:00:00Z')), 0, 'Christmas Eve: nothing');
  assert.equal(sendSeasonalWishes(at('2026-12-25T06:00:00Z')), 0, '7am in Lagos: too early');
  assert.equal(sendSeasonalWishes(at('2026-12-25T08:00:00Z')), 2, '9am: both active customers');
  assert.equal(sendSeasonalWishes(at('2026-12-25T18:00:00Z')), 0, 'never twice');
  const n = all(`SELECT user_id, title FROM notifications ORDER BY user_id`);
  assert.deepEqual(n.map(x => x.user_id), ['u1', 'u2']);
  assert.match(n[0].title, /Merry Christmas/);
  assert.equal(sendSeasonalWishes(at('2027-12-25T09:00:00Z')), 2, 'next year again');
});

test('New Year card on 1–3 Jan and Valentine card on 13–15 Feb', () => {
  assert.equal(currentSeason(at('2026-12-31T12:00:00Z')), null, 'New Year’s Eve: nothing');
  assert.deepEqual(currentSeason(at('2026-12-31T23:00:00Z')), { id: 'newyear', year: 2027 }, 'midnight 1 Jan in Lagos');
  assert.deepEqual(currentSeason(at('2027-01-03T12:00:00Z')), { id: 'newyear', year: 2027 });
  assert.equal(currentSeason(at('2027-01-04T12:00:00Z')), null);
  assert.equal(currentSeason(at('2027-02-12T12:00:00Z')), null);
  assert.deepEqual(currentSeason(at('2027-02-13T12:00:00Z')), { id: 'valentine', year: 2027 });
  assert.deepEqual(currentSeason(at('2027-02-15T12:00:00Z')), { id: 'valentine', year: 2027 });
  assert.equal(currentSeason(at('2027-02-16T12:00:00Z')), null);
});

test('New Year wishes on 1 Jan name the year; Valentine wishes on 14 Feb link to gifts', () => {
  run('DELETE FROM notifications');
  assert.equal(sendSeasonalWishes(at('2027-01-01T09:00:00Z')), 2);
  assert.equal(sendSeasonalWishes(at('2027-01-02T09:00:00Z')), 0, 'only on the 1st');
  assert.equal(sendSeasonalWishes(at('2027-02-13T09:00:00Z')), 0, 'not the 13th');
  assert.equal(sendSeasonalWishes(at('2027-02-14T09:00:00Z')), 2);
  assert.equal(sendSeasonalWishes(at('2027-02-14T15:00:00Z')), 0, 'never twice');
  const n = all(`SELECT title, body, link FROM notifications WHERE user_id = 'u1' ORDER BY created_at, rowid`);
  assert.match(n[0].title, /Happy New Year 2027/);
  assert.match(n[0].body, /prosperous 2027/);
  assert.match(n[1].title, /Valentine/);
  assert.equal(n[1].link, 'app/gift');
});

test('the server sends the whole card', () => {
  const c = S.currentSeason(at('2026-12-25T10:00:00Z'));
  assert.match(c.card.title, /Merry Christmas, \{name\}!/);
  assert.ok(c.card.text && c.card.cta && c.card.go && c.card.fall.length);
});

test('the 2027 calendar: fixed days, Easter-based days, Father’s Day and Islamic dates', () => {
  const cal = Object.fromEntries(S.seasonCalendar(2027).map(o => [o.id, o.send]));
  assert.deepEqual(cal, {
    newyear: '2027-01-01', ramadan: '2027-02-08', valentine: '2027-02-14', mothers: '2027-03-07', womensday: '2027-03-08',
    eidfitr: '2027-03-09', easter: '2027-03-28', workers: '2027-05-01', eidadha: '2027-05-16', children: '2027-05-27',
    democracy: '2027-06-12', fathers: '2027-06-20', maulud: '2027-08-14', independence: '2027-10-01', christmas: '2027-12-25',
  });
  assert.equal(S.easter(2026), '2026-04-05');
  assert.equal(currentSeason(at('2027-03-26T09:00:00Z'))?.id, 'easter', 'Good Friday shows the Easter card');
  assert.equal(currentSeason(at('2027-03-29T09:00:00Z'))?.id, 'easter', 'and Easter Monday');
  assert.equal(currentSeason(at('2027-10-01T09:00:00Z'))?.id, 'independence');
});

test('Independence Day counts the years; Sallah has its own words', () => {
  run('DELETE FROM notifications');
  assert.equal(sendSeasonalWishes(at('2027-10-01T09:00:00Z')), 2);
  assert.match(all(`SELECT title FROM notifications WHERE user_id = 'u1'`)[0].title, /67th Independence Day/);
  run('DELETE FROM notifications');
  assert.equal(sendSeasonalWishes(at('2027-03-09T09:00:00Z')), 2, 'Eid al-Fitr');
  assert.match(all(`SELECT body FROM notifications WHERE user_id = 'u1'`)[0].body, /Barka da Sallah/);
});

test('the owner can move a moon date and switch a celebration off', () => {
  S.saveSeasonSettings({ year: 2027, shift: { eidadha: 1, newyear: 2 } });
  const cal = Object.fromEntries(S.seasonCalendar(2027).map(o => [o.id, o]));
  assert.equal(cal.eidadha.send, '2027-05-17', 'Sallah moved a day');
  assert.equal(cal.newyear.send, '2027-01-01', 'fixed days can’t be moved');
  assert.equal(S.seasonCalendar(2028).find(o => o.id === 'eidadha').shift, 0, 'a move is for that year only');
  assert.equal(currentSeason(at('2027-05-16T09:00:00Z')), null, 'not on the old day');
  assert.equal(currentSeason(at('2027-05-17T09:00:00Z'))?.id, 'eidadha');
  S.saveSeasonSettings({ off: ['children'] });
  assert.equal(currentSeason(at('2027-05-27T09:00:00Z')), null, 'switched off: no card');
  assert.equal(sendSeasonalWishes(at('2027-05-27T09:00:00Z')), 0, 'and no wishes');
  S.saveSeasonSettings({ off: [], year: 2027, shift: { eidadha: 0 } });
  assert.equal(Object.fromEntries(S.seasonCalendar(2027).map(o => [o.id, o.send])).eidadha, '2027-05-16', 'moved back');
});

test('on a celebration day the daily update steps aside', async () => {
  const { sendDailyNotice } = await import('../src/dailyNotice.js');
  const { default: config } = await import('../src/config.js');
  const was = config.alerts.dailyNotice; config.alerts.dailyNotice = true;
  try {
    assert.equal(sendDailyNotice({ at: new Date('2027-06-12T10:00:00Z') }).skipped, 'celebration', 'Democracy Day');
    assert.notEqual(sendDailyNotice({ at: new Date('2027-06-15T10:00:00Z') }).skipped, 'celebration', 'an ordinary day');
  } finally { config.alerts.dailyNotice = was; }
});

test('a moon date that comes twice in one year is celebrated both times (Ramadan 2030)', () => {
  const r = S.seasonCalendar(2030).filter(o => o.id === 'ramadan');
  assert.deepEqual(r.map(o => [o.send, o.key]), [['2030-01-05', 'ramadan-2030'], ['2030-12-26', 'ramadan-2030-12-26']]);
  run('DELETE FROM season_wishes'); run('DELETE FROM notifications');
  assert.equal(sendSeasonalWishes(at('2030-01-05T09:00:00Z')), 2);
  assert.equal(sendSeasonalWishes(at('2030-12-26T09:00:00Z')), 2, 'the December one too');
  assert.equal(S.currentSeason(at('2030-12-27T09:00:00Z')).key, 'ramadan-2030-12-26', 'card key differs, so the app shows it again');
});

test('the wishes also go by email: verified, not unsubscribed, once, daytime only', async () => {
  run(`UPDATE users SET email_verified_at = ?, email_reminders = 1 WHERE id = 'u1'`, new Date().toISOString());
  run(`UPDATE users SET email_verified_at = ?, email_reminders = 0 WHERE id = 'u2'`, new Date().toISOString()); // unsubscribed
  const xmas = h => at(`2031-12-25T${String(h - 1).padStart(2, '0')}:30:00Z`); // h = hour in Lagos
  assert.equal(await S.emailSeasonalWishes(xmas(7)), 0, 'not before 8am');
  assert.equal(await S.emailSeasonalWishes(xmas(22)), 0, 'not at night');
  assert.equal(await S.emailSeasonalWishes(xmas(10)), 1, 'only u1: verified and not unsubscribed');
  assert.equal(await S.emailSeasonalWishes(xmas(15)), 0, 'never twice');
  assert.equal(all(`SELECT user_id FROM season_wishes WHERE key = 'christmas-2031-mail'`).map(r => r.user_id).join(), 'u1');
  assert.equal(await S.emailSeasonalWishes(at('2031-12-27T10:00:00Z')), 0, 'no celebration, no email');
  const m = (await import('../src/mailer.js')).buildSeasonal({ name: 'Ada', subject: 'S', title: 'Merry Christmas!', body: 'Joy', link: 'https://x/#app', cta: 'Go', unsubscribe: 'https://x/u' });
  assert.match(m.text, /Dear Ada,/); assert.match(m.html, /https:\/\/x\/u/); assert.equal(m.headers['List-Unsubscribe'], '<https://x/u>');
});
