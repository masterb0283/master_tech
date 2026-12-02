// Turns an emailed backup (master-tech-backup-YYYY-MM-DD.txt) back into a database file.
//   node scripts/restore-backup.mjs master-tech-backup-2026-12-02.txt [restored.db]
// The password is read from BACKUP_PASSWORD (environment or the private .env.railway file), or asked for.
// Then, to load it into a new, empty server:  npm run upload-db -- https://your-server <IMPORT_TOKEN> restored.db
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { DatabaseSync } from 'node:sqlite';

const [input, output = 'restored-master-tech.db'] = process.argv.slice(2);
if (!input || !fs.existsSync(input)) { console.error('Usage: node scripts/restore-backup.mjs <backup file> [output.db]'); process.exit(1); }
let password = process.env.BACKUP_PASSWORD || '';
const envFile = path.resolve(import.meta.dirname, '..', '.env.railway');
if (!password && fs.existsSync(envFile)) password = (/^BACKUP_PASSWORD=(.+)$/m.exec(fs.readFileSync(envFile, 'utf8'))?.[1] || '').trim().replace(/^"|"$/g, '');
if (!password) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  password = (await rl.question('Backup password: ')).trim();
  rl.close();
}
const { decryptBackup } = await import('../src/backupCrypto.js');
const text = fs.readFileSync(input, 'utf8').trim();
const db = decryptBackup(Buffer.from(text, 'base64'), password);
fs.writeFileSync(output, db);
const check = new DatabaseSync(output, { readOnly: true });
const ok = check.prepare('PRAGMA integrity_check').get().integrity_check;
const users = check.prepare('SELECT COUNT(*) AS n FROM users').get().n;
check.close();
console.log(`Restored ${output}: ${users} accounts, integrity ${ok}.`);
