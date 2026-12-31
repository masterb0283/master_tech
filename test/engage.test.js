// Reviews after 5 purchases, the first-day checklist, data expiry reminders and the network delay notice.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-engage-'));
Object.assign(process.env, { DB_FILE: path.join(tmp, 'e.db'), VTU_PROVIDER: 'mock', MAIL_PROVIDER: 'console', VAPID_PUBLIC_KEY: '', VAPID_PRIVATE_KEY: '', FIRST_BUY_BONUS: '100', FIRST_BUY_MIN_SPEND: '1000' });
const { run, get, all, tx } = await import('../src/db.js');
const { creditWallet, debitWallet } = await import('../src/ledger.js');
const { awardForPurchase } = await import('../src/rewards.js');
const E = await import('../src/engage.js');

let seq = 0;
const add = (id, extra = {}) => { run(`INSERT INTO users (id, name, email, phone, pass_hash, role, status, referral_code, account_number, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
  id, extra.name || 'Chioma Eze', id + '@e.test', '0805' + String(1000000 + (++seq)).slice(-7), 'x', extra.role || 'user', 'active', 'R' + id, '97' + id, new Date().toISOString()); return get('SELECT * FROM users WHERE id = ?', id); };
const fund = (uid, n) => tx(() => creditWallet(uid, n * 100, { service: 'funding', title: 'Wallet funding' }));
const buy = (uid, naira, { fields = [['Network', 'MTN'], ['Phone number', '08031234567']], service = 'data', status = 'success', at } = {}) => tx(() => {
  const id = debitWallet(uid, { amountKobo: naira * 100, service, title: `MTN data ₦${naira}`, fields, status });
  if (at) run('UPDATE transactions SET created_at = ? WHERE id = ?', at, id);
  if (status === 'success') awardForPurchase(id);
  return id;
});
const me = id => get('SELECT * FROM users WHERE id = ?', id);
add('admin1', { role: 'admin', name: 'Owner' });

test('the review request shows after 5 successful purchases, can wait 2 weeks, and is asked once', () => {
  add('r1'); fund('r1', 10000);
  for (let i = 0; i < 4; i++) buy('r1', 300);
  assert.equal(E.shouldAskReview(me('r1')), false, '4 purchases: not yet');
  buy('r1', 300);
  assert.equal(E.shouldAskReview(me('r1')), true, 'after the 5th');
  E.snoozeReview('r1');
  assert.equal(E.shouldAskReview(me('r1')), false, '"Not now" hides it');
  assert.equal(E.shouldAskReview(me('r1'), Date.now() + 15 * 86400_000), true, 'and it comes back after 2 weeks');
  const r = E.submitReview(me('r1'), { rating: 5, text: 'Fast and the cheapest data I have found.', location: 'Osogbo', publish: true });
  assert.equal(r.published, true);
  const rv = get(`SELECT * FROM reviews WHERE user_id = 'r1'`);
  assert.equal(rv.active, 0, 'waits for the owner’s approval');
  assert.equal(rv.name, 'Chioma E.', 'first name and initial only');
  assert.equal(E.shouldAskReview(me('r1'), Date.now() + 60 * 86400_000), false, 'never asked again');
  assert.throws(() => E.submitReview(me('r1'), { rating: 5, text: 'Again and again and again' }), /already/);
  assert.ok(all(`SELECT title FROM notifications WHERE user_id = 'admin1'`).some(n => /New review from Chioma E\./.test(n.title)), 'the owner is told');
});

test('1–3 stars are private feedback that can never be published', async () => {
  add('r2', { name: 'Musa Bello' }); fund('r2', 5000);
  for (let i = 0; i < 5; i++) buy('r2', 300);
  const r = E.submitReview(me('r2'), { rating: 2, text: 'My data came late twice.', publish: true });
  assert.equal(r.published, false);
  const rv = get(`SELECT * FROM reviews WHERE user_id = 'r2'`);
  assert.match(rv.text, /^\[Private feedback\]/);
  assert.equal(rv.active, 0);
  const { publicCatalog } = await import('../src/routes/public.js');
  assert.ok(!publicCatalog(null).reviews.some(x => /came late/.test(x.text)), 'not on the website');
});

test('first-day checklist: install → fund → buy ₦1,000+ → bonus, then it goes away', () => {
  const u = add('o1');
  assert.deepEqual(E.onboarding(me('o1')), { installed: false, funded: false, bought: false, bonus: false, bonusOn: true, bonusAmount: 100, minSpend: 1000 });
  fund('o1', 3000);
  assert.equal(E.onboarding(me('o1')).funded, true);
  buy('o1', 500);
  assert.deepEqual([E.onboarding(me('o1')).bought, E.onboarding(me('o1')).bonus], [true, false], 'a ₦500 order doesn’t earn the bonus');
  buy('o1', 1000);
  assert.equal(E.onboarding(me('o1')).bonus, true);
  assert.equal(E.onboarding(me('o1')).installed, false, 'still to do: install the app');
  run("UPDATE users SET installed_at = '2026-12-26T10:00:00Z' WHERE id = 'o1'");
  assert.equal(E.onboarding(me('o1')), null, 'all done: hidden');
  assert.equal(E.onboarding(me('admin1')), null, 'never for the owner');
  assert.ok(u);
});

test('data expiry reminder: about a day before a 7+ day plan ends, daytime only, once, not if renewed', () => {
  add('x1'); fund('x1', 20000);
  const T = Date.parse('2027-01-20T10:00:00Z'); // 11am in Lagos
  const ago = d => new Date(T - d * 86400_000).toISOString();
  const f = (phone, validity) => [['Network', 'MTN'], ['Plan', '2GB SME'], ['Validity', validity], ['Phone number', phone]];
  const a = buy('x1', 600, { fields: f('08031110001', '30 days'), at: ago(29.5) }); // ends in 12h → remind
  buy('x1', 600, { fields: f('08031110002', '30 days'), at: ago(20) });            // ends in 10 days → not yet
  buy('x1', 300, { fields: f('08031110003', '1 day'), at: ago(0.5) });             // 1-day plan → never
  buy('x1', 600, { fields: f('08031110004', '30 days'), at: ago(29.6) });          // ends soon, but…
  buy('x1', 600, { fields: f('08031110004', '30 days'), at: ago(1) });             // …already renewed
  run(`UPDATE transactions SET again = 'app/data?net=MTN&phone=08031110001' WHERE id = ?`, a);
  assert.equal(E.sendExpiryReminders(Date.parse('2027-01-20T22:00:00Z')), 0, '11pm: never at night');
  assert.equal(E.sendExpiryReminders(T), 1, 'one customer reminded');
  const n = all(`SELECT title, body, link FROM notifications WHERE user_id = 'x1' AND title LIKE '⏳%'`);
  assert.equal(n.length, 1);
  assert.match(n[0].title, /MTN data runs out in about 12 hours/);
  assert.match(n[0].body, /0803•••0001/, 'the number is masked');
  assert.equal(n[0].link, 'app/data?net=MTN&phone=08031110001', 'one tap to renew');
  assert.equal(E.sendExpiryReminders(T + 3600_000), 0, 'never twice');
  assert.equal(get(`SELECT outcome FROM expiry_reminders er JOIN transactions t ON t.id = er.txn_id WHERE t.fields LIKE '%08031110004%' ORDER BY t.created_at LIMIT 1`).outcome, 'renewed');
});

test('admin report: reminders sent, renewed after the reminder, and not needed', () => {
  let s = E.reminderStats(30);
  assert.deepEqual([s.totals.sent, s.totals.renewed, s.totals.alreadyRenewed], [1, 0, 1]);
  assert.equal(s.recent[0].renewed, false);
  assert.match(s.recent[0].phone, /0803•••0001/);
  buy('x1', 600, { fields: [['Network', 'MTN'], ['Plan', '2GB SME'], ['Validity', '30 days'], ['Phone number', '08031110001']] }); // renews now
  s = E.reminderStats(30);
  assert.deepEqual([s.totals.sent, s.totals.renewed, s.daily[0].renewed, s.recent[0].renewed], [1, 1, 1, true]);
  assert.equal(typeof s.dueSoon, 'number');
});

test('network delay notice: shown when recent orders on a network fail or get stuck', () => {
  add('n1'); fund('n1', 20000);
  const old = new Date(Date.now() - 10 * 60_000).toISOString();
  E.resetNetworkStatus();
  assert.deepEqual(E.networkStatus(), [], 'all good');
  const g = [['Network', 'Glo'], ['Phone number', '08051234567']];
  buy('n1', 300, { fields: g, status: 'pending', at: old });
  buy('n1', 300, { fields: g, status: 'pending', at: old });
  buy('n1', 300, { fields: g, status: 'refunded' });
  buy('n1', 300, { fields: g });
  buy('n1', 300); // MTN is fine
  E.resetNetworkStatus();
  const s = E.networkStatus();
  assert.deepEqual(s.map(x => `${x.service} ${x.network}`), ['data Glo']);
  assert.match(s[0].text, /Glo data is slower than usual/);
  // A fresh pending order (under 4 minutes) is normal and doesn't count.
  run(`UPDATE transactions SET status = 'success' WHERE status IN ('pending','refunded')`);
  buy('n1', 300, { fields: [['Network', 'Airtel'], ['Phone number', '08021234567']], status: 'pending' });
  E.resetNetworkStatus();
  assert.deepEqual(E.networkStatus(), []);
});
