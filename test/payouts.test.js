// Admin › Money: Paystack payouts card. Fake Paystack answers only; tests never call the real Paystack.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-payouts-'));
Object.assign(process.env, { DB_FILE: path.join(tmp, 'p.db'), VTU_PROVIDER: 'mock', MAIL_PROVIDER: 'console', PAYSTACK_SECRET_KEY: 'sk_test_fake' });
const realFetch = globalThis.fetch;
const asked = [];
let pendingTransfers = 0, balanceKobo = 4520000, settlementsOn = true;
globalThis.fetch = async (url) => {
  asked.push(String(url));
  if (String(url).endsWith('/balance')) return new Response(JSON.stringify({ status: true, data: [{ currency: 'NGN', balance: balanceKobo }] }));
  if (String(url).includes('/settlement')) return new Response(JSON.stringify({ status: true, data: !settlementsOn ? [] : [
    { id: 2, status: 'pending', total_amount: 300000, effective_amount: 295000, total_fees: 5000, settlement_date: '2026-12-24T00:00:00.000Z' },
    { id: 1, status: 'success', total_amount: 1000000, effective_amount: 985000, total_fees: 15000, settlement_date: '2026-12-22T00:00:00.000Z' },
  ] }));
  if (String(url).includes('/transaction/totals')) return new Response(JSON.stringify({ status: true, data: { total_volume: 0, pending_transfers_by_currency: [{ currency: 'NGN', amount: pendingTransfers }] } }));
  throw new Error('unexpected ' + url);
};
after(() => { globalThis.fetch = realFetch; });
const { paystackPayouts } = await import('../src/paystack.js');

test('payouts: what Paystack holds, its payouts (newest first), last paid date', async () => {
  const d = await paystackPayouts();
  assert.equal(d.enabled, true);
  assert.equal(d.balance, 45200);
  assert.deepEqual(d.settlements.map(s => [s.status, s.amount, s.fees]), [['pending', 2950, 50], ['success', 9850, 150]]);
  assert.equal(d.lastSettled, '2026-12-22T00:00:00.000Z');
  assert.equal(d.pendingTotal, 2950, 'payouts already grouped but not paid');
  assert.equal(d.owed, 45200 + 2950, 'owed = balance + pending payouts (balance alone shows 0 once Paystack groups them)');
  assert.equal(d.oldestPending, '2026-12-24T00:00:00.000Z');
  assert.equal(d.lastPaid, 9850);
  assert.equal(d.error, null);
  assert.ok(asked.every(u => u.startsWith('https://api.paystack.co/')), 'only Paystack, read-only');
});

test('payouts: Paystack unreachable for one part still shows the rest', async () => {
  const f = globalThis.fetch;
  globalThis.fetch = async url => (String(url).endsWith('/balance') ? Promise.reject(new Error('down')) : f(url));
  try {
    const d = await paystackPayouts();
    assert.equal(d.balance, null);
    assert.equal(d.owed, 2950, 'still shows the pending payouts');
    assert.equal(d.settlements.length, 2);
    assert.ok(d.error);
  } finally { globalThis.fetch = f; }
});

test('payouts: automatic payouts to the bank (balance always ₦0): money not paid out yet comes from Paystack’s pending transfers', async () => {
  balanceKobo = 0; settlementsOn = false; pendingTransfers = 504000;
  try {
    const d = await paystackPayouts();
    assert.equal(d.balance, 0);
    assert.equal(d.unsettled, 5040);
    assert.equal(d.owed, 5040, 'what the Paystack dashboard shows as the next payout');
  } finally { balanceKobo = 4520000; settlementsOn = true; pendingTransfers = 0; }
});
