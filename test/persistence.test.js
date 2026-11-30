// Accounts must survive server restarts and crashes, and every way back in must keep working.
// Runs the real server (server.js) as a separate process, kills it, and starts it again on the same database.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const root = path.resolve(import.meta.dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-persist-'));
const dbFile = path.join(tmp, 'store.db');
let child = null;
let base = '';

const freePort = () => new Promise(r => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => r(p)); }); });

async function startServer() {
  const port = await freePort();
  child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], {
    cwd: root,
    env: { ...process.env, WELCOME_BONUS: '1000', WELCOME_GIFT_REFERRALS: '0', PAYSTACK_SECRET_KEY: '', VTU_PROVIDER: 'mock', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '', PORT: String(port), DB_FILE: dbFile, DEMO_MODE: 'true', ADMIN_EMAIL: '', BACKUP_KEEP: '3', NODE_ENV: 'test', REQUIRE_EMAIL_VERIFICATION: 'false', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '', SECURE_COOKIES: 'false' },
    stdio: 'ignore',
  });
  base = `http://127.0.0.1:${port}/api`;
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(base + '/health')).ok) return; } catch { /* still starting */ }
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('server did not start');
}
async function killServer() {
  if (!child) return;
  const c = child; child = null;
  const exited = new Promise(r => c.once('exit', r));
  c.kill('SIGKILL'); // hard stop, like a crash or power cut
  await exited;
}
after(async () => { await killServer(); try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows file locks */ } });

function client(cookie = '') {
  const call = async (p, { method = 'GET', body } = {}) => {
    const res = await fetch(base + p, {
      method,
      headers: { 'X-MT-Client': 'web', ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    let data = null; try { data = await res.json(); } catch { /* empty */ }
    return { status: res.status, data, setCookie: set };
  };
  call.cookie = () => cookie;
  return call;
}

let savedCookie = '';
let accountNumber = '';

test('an account created before a crash is still there afterwards', async () => {
  await startServer();
  const ada = client();
  const r = await ada('/auth/signup', { method: 'POST', body: { name: 'Ada Okafor', email: 'Ada@Example.com', phone: '+234 803 123 4567', password: 'Secret123!', agree: true } });
  assert.equal(r.status, 201);
  assert.equal(r.data.user.phone, '08031234567', 'phone is stored in one standard format');
  assert.equal(r.data.user.email, 'ada@example.com');
  assert.equal((await ada('/me/pin', { method: 'POST', body: { pin: '2580' } })).status, 200);
  assert.equal((await ada('/wallet/fund', { method: 'POST', body: { amount: '5000' } })).status, 200);
  savedCookie = ada.cookie();
  accountNumber = r.data.user.accountNumber;
  await killServer();

  await startServer();
  const again = client(savedCookie);
  const me = await again('/me');
  assert.equal(me.status, 200, 'the existing login session survives the restart');
  assert.equal(me.data.user.email, 'ada@example.com');
  assert.equal(me.data.user.accountNumber, accountNumber);
  assert.equal(me.data.user.hasPin, true);
  assert.ok(me.data.user.wallet >= 5000, 'wallet balance is kept');
});

test('logging back in works with email or any phone format', async () => {
  for (const id of ['ada@example.com', 'ADA@Example.COM ', '08031234567', '0803 123 4567', '+2348031234567', '2348031234567']) {
    const r = await client()('/auth/login', { method: 'POST', body: { id, password: 'Secret123!' } });
    assert.equal(r.status, 200, `login with "${id}"`);
    assert.match(r.setCookie || '', /mt_session=/);
  }
  const wrong = await client()('/auth/login', { method: 'POST', body: { id: '08031234567', password: 'nope-nope' } });
  assert.equal(wrong.status, 401);
});

test('the same phone number in another format cannot open a second account', async () => {
  const r = await client()('/auth/signup', { method: 'POST', body: { name: 'Bola Ade', email: 'bola@example.com', phone: '2348031234567', password: 'Secret123!', agree: true } });
  assert.equal(r.status, 409);
  assert.equal(r.data.field, 'phone');
});

test('password reset works from the phone number and survives a restart', async () => {
  const f = await client()('/auth/forgot', { method: 'POST', body: { id: '+2348031234567' } });
  assert.equal(f.status, 200);
  const token = new URL(f.data.devResetLink.replace('#reset?', '?')).searchParams.get('token');
  await killServer();
  await startServer(); // the reset link must still be valid after a restart
  assert.equal((await client()('/auth/reset', { method: 'POST', body: { token, password: 'NewSecret456!' } })).status, 200);
  assert.equal((await client(savedCookie)('/me')).status, 401, 'old sessions are signed out after a reset');
  assert.equal((await client()('/auth/login', { method: 'POST', body: { id: '08031234567', password: 'Secret123!' } })).status, 401);
  const ok = client();
  assert.equal((await ok('/auth/login', { method: 'POST', body: { id: '08031234567', password: 'NewSecret456!' } })).status, 200);
  savedCookie = ok.cookie();
});

test('active users stay signed in: sessions are extended when used', async () => {
  await killServer();
  const token = decodeURIComponent(savedCookie.split('=')[1]);
  const hash = crypto.createHash('sha256').update(token).digest('hex');
  const db = new DatabaseSync(dbFile);
  db.prepare('UPDATE sessions SET expires_at = ? WHERE token_hash = ?').run(new Date(Date.now() + 86400_000).toISOString(), hash); // 1 day left
  db.close();
  await startServer();
  const r = await client(savedCookie)('/me');
  assert.equal(r.status, 200);
  assert.match(r.setCookie || '', /Max-Age=\d+/, 'cookie is refreshed');
  const check = new DatabaseSync(dbFile, { readOnly: true });
  const exp = check.prepare('SELECT expires_at FROM sessions WHERE token_hash = ?').get(hash).expires_at;
  check.close();
  assert.ok(new Date(exp) - Date.now() > 20 * 86400_000, 'expiry pushed forward');
});

test('a daily backup copy of the accounts is written', async () => {
  const dir = path.join(tmp, 'backups');
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.db'));
  assert.equal(files.length, 1);
  const b = new DatabaseSync(path.join(dir, files[0]), { readOnly: true });
  const n = b.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  b.close();
  assert.equal(n, 1);
});
