// Nightly off-site backup: the whole database is snapshotted, compressed, ENCRYPTED with BACKUP_PASSWORD and emailed
// to the owner (ADMIN_EMAIL). If the server or its disk is ever lost, the latest email is enough to rebuild the store:
//   node scripts/restore-backup.mjs <the attached file> [out.db]      (asks for / reads BACKUP_PASSWORD)
//   npm run upload-db -- https://new-server <IMPORT_TOKEN> out.db
// The email holds customers' details, so it is encrypted (AES-256-GCM, key from BACKUP_PASSWORD via scrypt): without
// the password the attachment is useless to anyone who gets into the mailbox.
// File format (then base64 text, so every mail service accepts it as a .txt attachment):
//   "MTBK1" | salt(16) | iv(12) | tag(16) | gzip(database) encrypted
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import config from './config.js';
import { db, get } from './db.js';
import { sendMail } from './mailer.js';
import { encryptBackup } from './backupCrypto.js';

export const backupPassword = () => process.env.BACKUP_PASSWORD || '';

/** Emails tonight's encrypted backup to the owner. Returns { sent, reason?, size? }. */
export async function emailBackup() {
  if (!config.adminEmail) return { sent: false, reason: 'ADMIN_EMAIL is not set.' };
  const password = backupPassword();
  if (password.length < 12) return { sent: false, reason: 'BACKUP_PASSWORD (12+ characters) is not set on the server, so backups can’t be encrypted.' };
  const tmp = path.join(os.tmpdir(), `mt-mailbackup-${Date.now()}.db`);
  let raw;
  try {
    db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
    raw = fs.readFileSync(tmp);
  } finally { fs.rmSync(tmp, { force: true }); }
  const day = new Date().toLocaleDateString('en-CA');
  const name = `master-tech-backup-${day}.txt`;
  const content = Buffer.from(encryptBackup(raw, password).toString('base64')).toString('base64'); // file text = base64 of the encrypted backup
  const users = get('SELECT COUNT(*) AS n FROM users').n;
  const wallets = get('SELECT COALESCE(SUM(wallet_kobo),0) AS s FROM users').s / 100;
  const r = await sendMail({
    to: config.adminEmail,
    subject: `${config.brand} backup ${day} (${users} accounts)`,
    text: `Tonight's encrypted backup of your ${config.brand} database is attached (${users} accounts, ₦${wallets.toLocaleString()} in customer wallets).\n\nKeep these emails. To restore, you need the file and your BACKUP_PASSWORD; see "Backups" in the README.\nThe file is encrypted, so it is useless without the password.`,
    html: `<p>Tonight’s encrypted backup of your ${config.brand} database is attached: <b>${users}</b> accounts, <b>₦${wallets.toLocaleString()}</b> in customer wallets.</p><p>Keep these emails. To restore, you need the attached file and your <b>BACKUP_PASSWORD</b> (see “Backups” in the README). The file is encrypted, so it is useless to anyone without the password.</p>`,
    attachments: [{ name, content }],
  });
  return { sent: r.delivered || r.via === 'console', via: r.via, size: raw.length, file: name, ...(r.error ? { reason: r.error } : {}) };
}
