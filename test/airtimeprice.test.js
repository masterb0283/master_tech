// Airtime price never drops below what the airtime costs (e.g. ₦50 MTN via Pairgate at 2% for an agent on 2.5%).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-airprice-'));
Object.assign(process.env, { DB_FILE: path.join(tmp, 'a.db'), VTU_PROVIDER: 'mock', MAIL_PROVIDER: 'console', AIRTIME_DISCOUNT: '0.02' });
const { airtimePayKobo } = await import('../src/rewards.js');
const { default: config } = await import('../src/config.js');
const customer = { id: 'c', role: 'user' };

test('normal case: face value less the discount', () => {
  assert.equal(airtimePayKobo(customer, 100_00, 97_00), 98_00); // ₦100 MTN via ClubKonnect (3%): pays ₦98
});

test('discount bigger than the supplier gives: price held at cost (no loss)', () => {
  config.fees.airtimeDiscount = 0.025;
  assert.equal(airtimePayKobo(customer, 50_00, 49_00), 49_00); // would be ₦48.75 → ₦49
  config.fees.airtimeDiscount = 0.02;
});

test('cost unknown: plain discount', () => {
  assert.equal(airtimePayKobo(customer, 50_00, null), 49_00);
});

test('small top-ups keep a 1% margin: ₦50 MTN via Pairgate (2%) costs ₦49, sells for ₦49.50', () => {
  assert.equal(airtimePayKobo(customer, 50_00, 49_00, 0.01), 49_50);
  assert.equal(airtimePayKobo(customer, 50_00, 48_00, 0.01), 49_00, 'Glo (4%): the normal 2% off already leaves more than 1%');
});
