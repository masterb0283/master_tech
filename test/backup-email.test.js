// Nightly encrypted backup email: sent to the owner, useless without the password, and restorable into a working database.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-bkmail-'));
const PASSWORD = 'correct-horse-battery-staple-42';
Object.assign(process.env, {
  VTU_PROVIDER: 'mock', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '', PAYSTACK_SECRET_KEY: '', // tests never use the real VTU provider
  DB_FILE: path.join(tmp, 'b.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'owner@bk.test', BACKUP_KEEP: '0',
  REQUIRE_EMAIL_VERIFICATION: 'false', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '', BACKUP_PASSWORD: '',
  GEMINI_API_KEY: '', GROQ_API_KEY: '', ANTHROPIC_API_KEY: '',
});
const mails = [];
const realLog = console.log;
console.log = (...a) => { const t = a.join(' '); if (t.includes('[mail]')) mails.push(t); else realLog(...a); };
const { app } = await import('../server.js');
const { emailBackup } = await import('../src/backupMail.js');
const { encryptBackup, decryptBackup } = await import('../src/backupCrypto.js');
const { db } = await import('../src/db.js');
let server;
after(() => { server.close(); console.log = realLog; try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows */ } });
before(async () => {
  await new Promise(r => { server = app.listen(0, r); });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  await fetch(base + '/auth/signup', { method: 'POST', headers: { 'X-MT-Client': 'web', 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Ada Okafor', email: 'ada@bk.test', phone: '08031234567', password: 'Secret123!', agree: true }) });
});

test('without BACKUP_PASSWORD nothing is sent (never an unencrypted backup)', async () => {
  const r = await emailBackup();
  assert.equal(r.sent, false);
  assert.match(r.reason, /BACKUP_PASSWORD/);
});

test('the backup is emailed to the owner with an attachment', async () => {
  process.env.BACKUP_PASSWORD = PASSWORD;
  mails.length = 0;
  const r = await emailBackup();
  assert.equal(r.sent, true);
  const m = mails.join('\n');
  assert.match(m, /To: owner@bk\.test/);
  assert.match(m, /Attachment: master-tech-backup-\d{4}-\d{2}-\d{2}\.txt/);
});

test('the file only opens with the right password, and restores into a working database', async () => {
  const snap = path.join(tmp, 'snap.db');
  db.exec(`VACUUM INTO '${snap.replace(/'/g, "''")}'`);
  const blob = encryptBackup(fs.readFileSync(snap), PASSWORD);
  assert.ok(!blob.includes(Buffer.from('ada@bk.test')), 'customer data is not readable inside the file');
  assert.throws(() => decryptBackup(blob, 'wrong password'), /Wrong backup password/);
  const file = path.join(tmp, 'master-tech-backup-test.txt');
  fs.writeFileSync(file, blob.toString('base64'));
  const out = path.join(tmp, 'restored.db');
  const res = await new Promise(r => execFile(process.execPath, ['scripts/restore-backup.mjs', file, out], { cwd: path.resolve(import.meta.dirname, '..'), env: { ...process.env, BACKUP_PASSWORD: PASSWORD } }, (err, so, se) => r({ code: err?.code ?? 0, out: so + se })));
  assert.equal(res.code, 0, res.out);
  assert.match(res.out, /1 accounts, integrity ok/);
  const check = new DatabaseSync(out, { readOnly: true });
  assert.equal(check.prepare('SELECT email FROM users').get().email, 'ada@bk.test');
  check.close();
});
