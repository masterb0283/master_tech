// DATA_MARKUP sets the data markup for every price sync (Pairgate, Husmodata, price guard); the ₦10 minimum profit stays.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-markup-'));
Object.assign(process.env, { DB_FILE: path.join(tmp, 'm.db'), DATA_MARKUP: '3', PRICE_MIN_PROFIT: '10', BACKUP_KEEP: '0', VTU_PROVIDER: 'mock', PAIRGATE_API_KEY: '', HUSMODATA_API_KEY: '' });
const { pricing, priceFor } = await import('../src/providers/pairgateSync.js');

test('DATA_MARKUP is the markup; prices are cost + 3%, at least ₦10 profit, rounded up to ₦5', () => {
  const opts = pricing();
  assert.equal(opts.markupPercent, 3);
  assert.equal(priceFor(null, 100_000, opts), 103_000);  // ₦1,000 → ₦1,030
  assert.equal(priceFor(null, 30_000, opts), 31_000);    // ₦300 → ₦309 → at least ₦310
  assert.equal(priceFor(null, 72_500, opts), 75_000);    // ₦725 → ₦746.75 → ₦750
  assert.equal(priceFor({ price_manual: 1, price_kobo: 75_000 }, 72_500, opts), 75_000, 'an admin price is kept');
});
