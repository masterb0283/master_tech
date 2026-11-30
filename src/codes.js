// Short-lived 6-digit codes for email verification and admin sign-in.
// Codes are stored as salted hashes, expire quickly, and die after 5 wrong tries.
import crypto from 'node:crypto';
import { get, run, tx } from './db.js';
import { HttpError, newId, now } from './util.js';

const MAX_ATTEMPTS = 5;
const hashCode = (userId, purpose, code) => crypto.createHash('sha256').update(`${userId}:${purpose}:${code}`).digest('hex');

/** Creates a new code (cancelling earlier unused ones for the same purpose) and returns it in plain text. */
export function issueCode(userId, purpose, ttlMinutes) {
  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
  tx(() => {
    run('UPDATE codes SET used = 1 WHERE user_id = ? AND purpose = ? AND used = 0', userId, purpose);
    run('INSERT INTO codes (id, user_id, purpose, code_hash, expires_at, created_at) VALUES (?,?,?,?,?,?)',
      newId('c'), userId, purpose, hashCode(userId, purpose, code), new Date(Date.now() + ttlMinutes * 60_000).toISOString(), now());
  });
  return code;
}

/** Seconds since the last code for this purpose was issued (Infinity if none). */
export function secondsSinceLastCode(userId, purpose) {
  const row = get('SELECT created_at FROM codes WHERE user_id = ? AND purpose = ? ORDER BY created_at DESC LIMIT 1', userId, purpose);
  return row ? (Date.now() - Date.parse(row.created_at)) / 1000 : Infinity;
}
/** How many codes were issued for this purpose in the last hour. */
export function codesInLastHour(userId, purpose) {
  return get('SELECT COUNT(*) AS n FROM codes WHERE user_id = ? AND purpose = ? AND created_at > ?',
    userId, purpose, new Date(Date.now() - 3600_000).toISOString()).n;
}

/** Throws a friendly HttpError unless `code` is the current valid code. Consumes it on success. */
export function consumeCode(userId, purpose, code) {
  const row = get(`SELECT * FROM codes WHERE user_id = ? AND purpose = ? AND used = 0 AND expires_at > ?
                   ORDER BY created_at DESC LIMIT 1`, userId, purpose, now());
  if (!row) throw new HttpError(400, 'This code has expired. Request a new one.', { code: 'CODE_EXPIRED', field: 'code' });
  if (!/^\d{6}$/.test(String(code || ''))) throw new HttpError(400, 'Enter the 6-digit code.', { code: 'BAD_CODE', field: 'code' });
  const a = Buffer.from(row.code_hash, 'hex'), b = Buffer.from(hashCode(userId, purpose, String(code)), 'hex');
  if (!crypto.timingSafeEqual(a, b)) {
    const attempts = row.attempts + 1;
    if (attempts >= MAX_ATTEMPTS) {
      run('UPDATE codes SET attempts = ?, used = 1 WHERE id = ?', attempts, row.id);
      throw new HttpError(400, 'Too many wrong codes. Request a new one.', { code: 'CODE_EXPIRED', field: 'code' });
    }
    run('UPDATE codes SET attempts = ? WHERE id = ?', attempts, row.id);
    const left = MAX_ATTEMPTS - attempts;
    throw new HttpError(400, `That code isn’t right. ${left} attempt${left === 1 ? '' : 's'} left.`, { code: 'BAD_CODE', field: 'code' });
  }
  run('UPDATE codes SET used = 1 WHERE id = ?', row.id);
}
