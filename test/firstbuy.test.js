// First purchase bonus: ₦100 (by default) in the wallet after a customer's first successful purchase of ₦500+,
// once, spendable but not withdrawable; agents don't get it; 0 turns it off.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-firstbuy-'));
Object.assign(process.env, { DB_FILE: path.join(tmp, 'f.db'), VTU_PROVIDER: 'mock', MAIL_PROVIDER: 'console', VAPID_PUBLIC_KEY: '', VAPID_PRIVATE_KEY: '', FIRST_BUY_BONUS: '100', FIRST_BUY_MIN_SPEND: '500' });
const { run, get, all, tx } = await import('../src/db.js');
const { default: config } = await import('../src/config.js');
const { creditWallet, debitWallet } = await import('../src/ledger.js');
const { awardForPurchase, FIRST_BUY_TITLE } = await import('../src/rewards.js');
const { withdrawable } = await import('../src/routes/withdraw.js');

let seq = 0;
const add = (id, extra = {}) => run(`INSERT INTO users (id, name, email, phone, pass_hash, role, status, referral_code, account_number, created_at, tier) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
  id, 'Ada ' + id, id + '@f.test', '0803' + String(1000000 + (++seq)).slice(-7), 'x', 'user', 'active', 'R' + id, '98' + id, new Date().toISOString(), extra.tier || 'customer');
const buy = (uid, naira) => tx(() => {
  const id = debitWallet(uid, { amountKobo: naira * 100, service: 'data', title: `MTN data ₦${naira}` });
  awardForPurchase(id);
  return id;
});
const bonuses = uid => all(`SELECT total_kobo FROM transactions WHERE user_id = ? AND service = 'bonus' AND title = ?`, uid, FIRST_BUY_TITLE);
const wallet = uid => get('SELECT wallet_kobo FROM users WHERE id = ?', uid).wallet_kobo;

test('the first purchase of ₦500+ earns ₦100 once; smaller orders don’t count', () => {
  add('u1');
  tx(() => creditWallet('u1', 5000_00, { service: 'deposit', title: 'Wallet funding' }));
  buy('u1', 300);
  assert.equal(bonuses('u1').length, 0, 'a ₦300 order is below the minimum');
  buy('u1', 500);
  assert.deepEqual(bonuses('u1').map(b => b.total_kobo), [100_00], '₦100 after the first ₦500 order');
  buy('u1', 1000);
  assert.equal(bonuses('u1').length, 1, 'never twice');
  assert.equal(wallet('u1'), (5000 - 300 - 500 - 1000 + 100) * 100);
  const n = all(`SELECT title FROM notifications WHERE user_id = 'u1'`);
  assert.ok(n.some(x => /₦100 bonus/.test(x.title)), 'the customer is told');
});

test('the bonus can be spent but not withdrawn', () => {
  add('u2');
  run(`UPDATE users SET wallet_kobo = 0 WHERE id = 'u2'`);
  tx(() => creditWallet('u2', 500_00, { service: 'deposit', title: 'Wallet funding' }));
  run(`UPDATE transactions SET created_at = ? WHERE user_id = 'u2'`, new Date(Date.now() - 7 * 86400_000).toISOString()); // past the hold
  buy('u2', 500);
  assert.equal(wallet('u2'), 100_00, 'the ₦100 bonus is in the wallet');
  assert.equal(withdrawable('u2'), 0, 'but it can only be spent');
});

test('agents don’t get it, and 0 turns it off', () => {
  add('a1', { tier: 'agent' });
  tx(() => creditWallet('a1', 2000_00, { service: 'deposit', title: 'Wallet funding' }));
  const wasAgent = config.rewards.agent.enabled, wasOn = config.rewards.enabled;
  config.rewards.enabled = true; config.rewards.agent.enabled = true;
  try { buy('a1', 600); assert.equal(bonuses('a1').length, 0); } finally { config.rewards.agent.enabled = wasAgent; config.rewards.enabled = wasOn; }
  add('u3');
  tx(() => creditWallet('u3', 2000_00, { service: 'deposit', title: 'Wallet funding' }));
  config.fees.firstBuyBonus = 0;
  try { buy('u3', 600); assert.equal(bonuses('u3').length, 0); } finally { config.fees.firstBuyBonus = 100; }
});
