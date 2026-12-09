// Behind Railway there are two proxies (edge server, then internal network). Rate limits must count each real visitor
// separately, not lump everyone together under the edge server's address.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-proxy-'));
process.env.DB_FILE = path.join(tmp, 'test.db');
process.env.DEMO_MODE = 'true';
process.env.TRUST_PROXY = 'true';
process.env.TRUST_PROXY_HOPS = '2';
process.env.MAIL_PROVIDER = 'console'; process.env.BREVO_API_KEY = ''; process.env.RESEND_API_KEY = '';
process.env.PAYSTACK_SECRET_KEY = ''; process.env.VTU_PROVIDER = 'mock'; process.env.BACKUP_KEEP = '0';
process.env.CLUBKONNECT_USER_ID = ''; process.env.CLUBKONNECT_API_KEY = ''; process.env.BULKSMS_API_TOKEN = ''; process.env.TELEGRAM_BOT_TOKEN = '';

const { app } = await import('../server.js');
let server, base;
before(() => new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api`; r(); }); }));
after(() => { server.close(); try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows may hold the WAL file */ } });

// What Railway sends: "<visitor>, <edge server>".
const forgot = (visitor, edge = '46.151.193.242') => fetch(base + '/auth/forgot', {
  method: 'POST',
  headers: { 'X-MT-Client': 'web', 'Content-Type': 'application/json', 'X-Forwarded-For': `${visitor}, ${edge}` },
  body: JSON.stringify({ id: 'nobody@proxy.test' }),
}).then(r => r.status);

test('visitors behind the same edge server get their own rate limit', async () => {
  for (let i = 0; i < 8; i++) assert.equal(await forgot('102.90.81.57'), 404); // 8 allowed an hour
  assert.equal(await forgot('102.90.81.57'), 429);                               // the 9th is blocked
  assert.equal(await forgot('105.112.10.20'), 404);                              // someone else is not
  assert.equal(await forgot('102.90.81.57', '46.151.193.241'), 429);             // a different edge server doesn't reset it
});
