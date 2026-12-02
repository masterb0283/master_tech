// Encryption for emailed backups (no app/database imports, so the restore tool can use it on any computer).
// Format: "MTBK1" | salt(16) | iv(12) | tag(16) | AES-256-GCM(gzip(database)), key = scrypt(BACKUP_PASSWORD, salt).
import crypto from 'node:crypto';
import zlib from 'node:zlib';

const MAGIC = Buffer.from('MTBK1');

export function encryptBackup(plain, password) {
  const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(password, salt, 32);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([c.update(zlib.gzipSync(plain, { level: 9 })), c.final()]);
  return Buffer.concat([MAGIC, salt, iv, c.getAuthTag(), body]);
}
export function decryptBackup(blob, password) {
  if (!blob.subarray(0, 5).equals(MAGIC)) throw new Error('This is not a MASTER_TECH backup file.');
  const salt = blob.subarray(5, 21), iv = blob.subarray(21, 33), tag = blob.subarray(33, 49), body = blob.subarray(49);
  const d = crypto.createDecipheriv('aes-256-gcm', crypto.scryptSync(password, salt, 32), iv);
  d.setAuthTag(tag);
  let gz;
  try { gz = Buffer.concat([d.update(body), d.final()]); } catch { throw new Error('Wrong backup password, or the file is damaged.'); }
  return zlib.gunzipSync(gz);
}

