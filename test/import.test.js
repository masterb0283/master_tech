// Moving the database to a new server (e.g. PC → Railway): only with the import token, only into an empty server,
// only a healthy database; afterwards the server restarts on the uploaded data and customers can log in.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-import-'));
const oldDb = path.join(tmp, 'old.db'), newDb = path.join(tmp, 'new', 'store.db');
fs.mkdirSync(path.dirname(newDb));
const TOKEN = 'x'.repeat(40);
const children = new Set();
after(() => { for (const c of children) c.kill('SIGKILL'); try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows */ } });

const freePort = () => new Promise(r => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => r(p)); }); });
async function start(dbFile, extra = {}) {
  const port = await freePort();
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.js'], {
    cwd: root, stdio: 'ignore',
    env: { ...process.env, PORT: String(port), DB_FILE: dbFile, VTU_PROVIDER: 'mock', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '', PAYSTACK_SECRET_KEY: '',
      DEMO_MODE: 'true', ADMIN_EMAIL: '', BACKUP_KEEP: '0', NODE_ENV: 'test', REQUIRE_EMAIL_VERIFICATION: 'false', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '',
      SECURE_COOKIES: 'false', IMPORT_TOKEN: '', GEMINI_API_KEY: '', GROQ_API_KEY: '', ANTHROPIC_API_KEY: '', ...extra },
  });
  children.add(child);
  child.once('exit', () => children.delete(child));
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(base + '/api/health')).ok) return { child, base }; } catch { /* starting */ }
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('server did not start');
}
const stop = async c => { if (c.exitCode !== null) return; const done = new Promise(r => c.once('exit', r)); c.kill('SIGKILL'); await done; };
const post = (base, body, token) => fetch(base + '/api/system/import-db', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-MT-Client': 'web', ...(token ? { 'X-Import-Token': token } : {}) }, body });
const upload = (base, token, file) => new Promise(r => execFile(process.execPath, ['scripts/upload-db.mjs', base, token, file], { cwd: root }, (err, stdout, stderr) => r({ code: err?.code ?? 0, out: stdout + stderr })));

test('a database moves to an empty server once, with the token; customers can log in afterwards', async () => {
  // 1. The "old" server (your PC) with one customer.
  const old = await start(oldDb);
  const s = await fetch(old.base + '/api/auth/signup', { method: 'POST', headers: { 'X-MT-Client': 'web', 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Ada Okafor', email: 'ada@move.test', phone: '08031234567', password: 'Secret123!', agree: true }) });
  assert.equal(s.status, 201);
  await stop(old.child);

  // 2. The new server: import is off without a token.
  let srv = await start(newDb);
  assert.equal((await post(srv.base, Buffer.alloc(5000))).status, 404, 'switched off without IMPORT_TOKEN');
  await stop(srv.child);

  srv = await start(newDb, { IMPORT_TOKEN: TOKEN });
  assert.equal((await post(srv.base, Buffer.alloc(5000), 'wrong-token')).status, 401);
  assert.equal((await post(srv.base, Buffer.from('not a database'.repeat(500)), TOKEN)).status, 400);
  const exited = new Promise(r => srv.child.once('exit', r));
  const u = await upload(srv.base, TOKEN, oldDb);
  assert.equal(u.code, 0, u.out);
  assert.match(u.out, /1 accounts imported/);
  await exited; // the server restarts itself on the new data

  // 3. After the restart: the customer is there, and a second import is refused.
  srv = await start(newDb, { IMPORT_TOKEN: TOKEN });
  const login = await fetch(srv.base + '/api/auth/login', { method: 'POST', headers: { 'X-MT-Client': 'web', 'Content-Type': 'application/json' }, body: JSON.stringify({ id: 'ada@move.test', password: 'Secret123!' }) });
  assert.equal(login.status, 200, 'customer can log in on the new server');
  const again = await upload(srv.base, TOKEN, oldDb);
  assert.notEqual(again.code, 0);
  assert.match(again.out, /already has accounts/, 'never overwrites live data');
  await stop(srv.child);
});
