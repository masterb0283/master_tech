// Sign-up codes go through Termii first (cheapest), from any sender name Termii approved; BulkSMS only if Termii fails.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-smsroute-'));
Object.assign(process.env, {
  DB_FILE: path.join(tmp, 'r.db'), VTU_PROVIDER: 'mock', BACKUP_KEEP: '0', PAYSTACK_SECRET_KEY: '',
  TERMII_API_KEY: 'test-termii-key', BULKSMS_API_TOKEN: 'test-bulksms-token', BIGISUB_API_KEY: '', SMS_PROVIDER: '', SMS_DEFAULT_SENDER: 'MasterVTU', SMS_CODE_SENDER: '',
});
const { setTermiiFetch, _setTermiiSenders } = await import('../src/providers/termii.js');
const sms = await import('../src/sms.js');

const calls = [];
let termiiFails = false;
setTermiiFetch(async (url, opts) => {
  const body = opts.body ? JSON.parse(opts.body) : {};
  calls.push({ to: 'termii', from: body.from });
  if (termiiFails) return new Response(JSON.stringify({ message: 'Sender blocked' }), { status: 400 });
  return new Response(JSON.stringify({ code: 'ok', message_id: 'TM1' }), { status: 200 });
});
sms.setSmsFetch(async (url, opts) => { // BulkSMSNigeria (fake)
  calls.push({ to: 'bulksms', from: JSON.parse(opts.body).from });
  return new Response(JSON.stringify({ data: { message_id: 'BS1', cost: 8 } }), { status: 200 });
});

test('Termii is used even when the default sender name is not the one approved there', async () => {
  _setTermiiSenders(['MTech']); // only "MTech" is approved on Termii
  calls.length = 0;
  const r = await sms.sendCodeSms('08031234567', '123456 is your code');
  assert.equal(r.via, 'termii');
  assert.deepEqual(calls, [{ to: 'termii', from: 'MTech' }]);
});

test('BulkSMS is only the backup when Termii refuses', async () => {
  termiiFails = true; calls.length = 0;
  const r = await sms.sendCodeSms('08031234567', '123456 is your code');
  termiiFails = false;
  assert.equal(r.via, 'bulksmsnigeria');
  assert.deepEqual(calls.map(c => c.to), ['termii', 'bulksms']);
});
