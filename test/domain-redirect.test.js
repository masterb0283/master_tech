// After moving to your own domain, the old *.up.railway.app address sends pages there; the API keeps working.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-dr-'));
Object.assign(process.env, {
  VTU_PROVIDER: 'mock', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '', PAYSTACK_SECRET_KEY: '',
  DB_FILE: path.join(tmp, 'd.db'), DEMO_MODE: 'true', BACKUP_KEEP: '0', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '',
  TELEGRAM_BOT_TOKEN: '', GEMINI_API_KEY: '', GROQ_API_KEY: '', ANTHROPIC_API_KEY: '', PUBLIC_URL: 'https://mastervtu.example',
});
const { app } = await import('../server.js');
const server = await new Promise(r => { const s = app.listen(0, () => r(s)); });
const base = `http://127.0.0.1:${server.address().port}`;
after(() => { server.close(); try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows */ } });
// fetch() won't let us set Host, so plain http.request: { status, headers: Map-like }
const get = (p, host, method = 'GET') => new Promise((resolve, reject) => {
  const req = http.request(base + p, { method, headers: { Host: host, 'X-MT-Client': 'web', 'Content-Type': 'application/json' } }, res => { res.resume(); resolve({ status: res.statusCode, headers: { get: k => res.headers[k] } }); });
  req.on('error', reject); req.end(method === 'POST' ? '{}' : undefined);
});

test('pages on the old Railway address go to the new domain, keeping the path', async () => {
  const r = await get('/help/fund-wallet?x=1', 'mastertech-production.up.railway.app');
  assert.equal(r.status, 302);
  assert.equal(r.headers.get('location'), 'https://mastervtu.example/help/fund-wallet?x=1');
});

test('the API, webhooks and the new domain itself are not redirected', async () => {
  assert.equal((await get('/api/health', 'mastertech-production.up.railway.app')).status, 200);
  assert.notEqual((await get('/api/webhooks/paystack', 'mastertech-production.up.railway.app', 'POST')).status, 302);
  assert.equal((await get('/', 'mastervtu.example')).status, 200);
});
