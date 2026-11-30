// One-time move of an existing database onto a new server (e.g. from your PC to Railway), without ever putting
// customer data in Git. Use it with:  npm run upload-db -- https://your-app.up.railway.app <IMPORT_TOKEN>
//
// Safety:
//   - Switched off unless IMPORT_TOKEN (at least 32 characters) is set on the server. Remove it after the move.
//   - Only works while the server's database has no accounts, so it can never overwrite live customer data.
//   - The upload must be a healthy MASTER_TECH database (integrity check + the expected tables) before it is used.
// After a successful upload the server restarts itself on the uploaded database (the host starts it again).
import express, { Router } from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import config from '../config.js';
import { db, get } from '../db.js';
import { rateLimit } from '../security.js';
import { HttpError } from '../util.js';

const router = Router();
const sameSecret = (a, b) => crypto.timingSafeEqual(crypto.createHash('sha256').update(a).digest(), crypto.createHash('sha256').update(b).digest());

router.post('/', rateLimit({ name: 'import-db', windowMs: 60 * 60_000, max: 10 }), express.raw({ type: 'application/octet-stream', limit: '200mb' }), (req, res) => {
  const token = process.env.IMPORT_TOKEN || '';
  if (token.length < 32) throw new HttpError(404, 'Not found.');
  if (!sameSecret(String(req.get('X-Import-Token') || ''), token)) throw new HttpError(401, 'Wrong import token.');
  if (get('SELECT COUNT(*) AS n FROM users').n > 0) throw new HttpError(409, 'This server already has accounts, so nothing was imported (live data is never overwritten).', { code: 'NOT_EMPTY' });

  const buf = req.body;
  if (!Buffer.isBuffer(buf) || buf.length < 4096 || buf.subarray(0, 16).toString('latin1') !== 'SQLite format 3\0') throw new HttpError(400, 'That is not a database file.');

  const tmp = config.dbFile + '.import';
  fs.writeFileSync(tmp, buf);
  let users;
  try {
    const check = new DatabaseSync(tmp, { readOnly: true });
    try {
      if (check.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok') throw new Error('the file is damaged');
      for (const t of ['users', 'transactions', 'settings']) {
        if (!check.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(t)) throw new Error(`table "${t}" is missing`);
      }
      users = check.prepare('SELECT COUNT(*) AS n FROM users').get().n;
    } finally { check.close(); }
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw new HttpError(400, `Not a usable MASTER_TECH database: ${err.message}.`);
  }

  res.json({ ok: true, users, restarting: true });
  // Swap the files once the reply has gone out, then exit so the host restarts the app on the new database.
  res.on('finish', () => setTimeout(() => {
    try { db.close(); } catch { /* already closed */ }
    for (const ext of ['-wal', '-shm']) fs.rmSync(config.dbFile + ext, { force: true });
    fs.renameSync(tmp, config.dbFile);
    console.log(`[import] database replaced with the uploaded copy (${users} accounts); restarting.`);
    process.exit(1); // non-zero so every restart policy starts it again
  }, 200));
});

export default router;
