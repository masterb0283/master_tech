// Husmodata sometimes mislabels plan sizes (e.g. MTN "2.5MB" for ₦725 is really 2.5GB); sensibleSize fixes or drops them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sensibleSize } from '../src/providers/husmodataSync.js';

test('sensibleSize corrects mislabelled units and drops nonsense', () => {
  assert.equal(sensibleSize('2.5MB', 72500), '2.5GB');
  assert.equal(sensibleSize('10GB', 8000), null);
  assert.equal(sensibleSize('25MB', 5500), '25MB');
  assert.equal(sensibleSize('1GB', 50000), '1GB');
  assert.equal(sensibleSize('500MB', 5e14), null);
});
