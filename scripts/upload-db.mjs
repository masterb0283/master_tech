// Copies your local MASTER_TECH database (data/master-tech.db) to a new, empty server, e.g. on Railway.
//   npm run upload-db -- https://your-app.up.railway.app <IMPORT_TOKEN>
// It takes a consistent snapshot first, so it is safe while your local app is running. Customer data goes straight
// to your server over HTTPS; it is never put in Git.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const [url, tokenArg, file = path.resolve(import.meta.dirname, '..', 'data', 'master-tech.db')] = process.argv.slice(2);
// No token given: read IMPORT_TOKEN from the private .env.railway file next to the project (never printed).
let token = tokenArg;
if (!token) {
  const envFile = path.resolve(import.meta.dirname, '..', '.env.railway');
  if (fs.existsSync(envFile)) token = (/^IMPORT_TOKEN=(.+)$/m.exec(fs.readFileSync(envFile, 'utf8'))?.[1] || '').trim().replace(/^"|"$/g, '');
}
if (!url || !token) {
  console.error('Usage: npm run upload-db -- https://your-app.up.railway.app <IMPORT_TOKEN> [path/to/master-tech.db]');
  process.exit(1);
}
if (!/^https:\/\//.test(url) && !/^http:\/\/(localhost|127\.0\.0\.1)/.test(url)) {
  console.error('Use the https:// address of your server, so the data is encrypted on the way.');
  process.exit(1);
}
if (!fs.existsSync(file)) { console.error(`No database found at ${file}`); process.exit(1); }

const snap = path.join(os.tmpdir(), `mt-upload-${Date.now()}.db`);
const src = new DatabaseSync(file, { readOnly: true });
src.exec(`VACUUM INTO '${snap.replace(/'/g, "''")}'`);
const users = src.prepare('SELECT COUNT(*) AS n FROM users').get().n;
src.close();
const body = fs.readFileSync(snap);
fs.rmSync(snap, { force: true });
console.log(`Uploading ${(body.length / 1024).toFixed(0)} KB (${users} accounts) to ${url} …`);

const res = await fetch(url.replace(/\/$/, '') + '/api/system/import-db', {
  method: 'POST',
  headers: { 'Content-Type': 'application/octet-stream', 'X-Import-Token': token, 'X-MT-Client': 'web' },
  body,
});
const text = await res.text();
let data; try { data = JSON.parse(text); } catch { data = { error: text.slice(0, 200) }; }
if (!res.ok) { console.error(`Failed (${res.status}): ${data.error || text}`); process.exit(1); }
console.log(`Done: ${data.users} accounts imported. The server is restarting on your data; give it a minute.`);
console.log('Now remove IMPORT_TOKEN from the Railway variables so this can never be used again.');
