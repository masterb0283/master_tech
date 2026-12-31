// Plain reasons for failed orders (src/failReason.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-fail-'));
Object.assign(process.env, { DB_FILE: path.join(tmp, 'f.db'), VTU_PROVIDER: 'mock', BACKUP_KEEP: '0' });
const { failReason } = await import('../src/failReason.js');

test('network trouble tells the customer to wait a few minutes', () => {
  const r = failReason({ service: 'data', network: 'MTN', message: 'ClubKonnect: ORDER_ERROR' });
  assert.match(r, /MTN network is having problems/);
  assert.match(r, /wait a few minutes/);
  assert.doesNotMatch(r, /ClubKonnect/);
  assert.match(failReason({ service: 'data', network: 'MTN', message: 'Husmodata: gateway disabled' }), /MTN network is having problems/);
});

test('specific reasons: wrong number, plan gone, repeat order, our stock', () => {
  assert.match(failReason({ service: 'airtime', network: 'Glo', message: 'Invalid recipient number' }), /working Glo line/);
  assert.match(failReason({ service: 'data', network: 'Airtel', message: 'Plan not available' }), /Airtel plan isn’t available/);
  assert.match(failReason({ service: 'data', network: 'MTN', message: 'Duplicate transaction' }), /Wait 2–3 minutes/);
  const stock = failReason({ service: 'data', network: 'MTN', message: 'INSUFFICIENT_WALLET_BALANCE' });
  assert.match(stock, /refilling stock/);
  assert.doesNotMatch(stock, /balance/i, 'never says our supplier balance is low');
});

test('anything else still gives a reason and what to do', () => {
  assert.match(failReason({ service: 'airtime', network: '9mobile', message: 'xyz' }), /9mobile didn’t complete this order.*wait a few minutes/);
  assert.match(failReason({ service: 'electricity', message: 'xyz' }), /wait a few minutes/);
});

test('a supplier wallet too low or our account not yet allowed: never blamed on the network', () => {
  assert.match(failReason({ service: 'data', network: 'MTN', message: 'Husmodata wallet is too low (₦359) for this order (₦3395).' }), /refilling stock/);
  assert.match(failReason({ service: 'otp', message: '5SIM: not enough user balance' }), /refilling stock/);
  const up = failReason({ service: 'otp', message: 'Gsubz: Chat Admin to get upgraded before using our API, Thank you!' });
  assert.match(up, /isn’t available right now/);
  assert.doesNotMatch(up, /admin|upgrade/i, 'the supplier’s words are not shown');
});
