// Seasonal greetings: Christmas card on 24–26 Dec (Nigeria time) and the wishes in the bell once per customer on 25 Dec.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-season-'));
Object.assign(process.env, { DB_FILE: path.join(tmp, 's.db'), VTU_PROVIDER: 'mock', MAIL_PROVIDER: 'console', VAPID_PUBLIC_KEY: '', VAPID_PRIVATE_KEY: '' });
const { run, all } = await import('../src/db.js');
const { currentSeason, sendSeasonalWishes } = await import('../src/seasonal.js');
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
