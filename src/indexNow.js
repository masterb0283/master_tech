// IndexNow: tells Bing (and so Yahoo, DuckDuckGo and ChatGPT search) about the site's pages straight away,
// instead of waiting for their robots to find them. Free, no account needed: the site proves it owns the
// address by serving a key file at /<key>.txt. Pages are sent once a day (prices change), on the live site only.
// Google doesn't use IndexNow: for Google, submit the sitemap in Google Search Console.
import crypto from 'node:crypto';
import config from './config.js';
import { get, run } from './db.js';
import { now } from './util.js';
import { seoSlugs } from './seoPages.js';
import { helpSlugs } from './help.js';

/** The site's IndexNow key (made once, kept in the settings table). */
export function indexNowKey() {
  let k = get(`SELECT value FROM settings WHERE key = 'indexNowKey'`)?.value;
  if (!k) {
    run(`INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES ('indexNowKey', ?, ?)`, JSON.stringify(crypto.randomBytes(16).toString('hex')), now());
    k = get(`SELECT value FROM settings WHERE key = 'indexNowKey'`).value;
  }
  return JSON.parse(k);
}

export const siteUrls = () => ['', 'data-prices', ...seoSlugs(), 'help', ...helpSlugs().map(s => `help/${s}`)]
  .filter((v, i, a) => a.indexOf(v) === i).map(p => `${config.publicUrl}/${p}`);

/** Sends every page to IndexNow, at most once a day. Never throws. */
export async function submitIndexNow({ force = false } = {}) {
  try {
    const host = new URL(config.publicUrl).hostname;
    if (!config.isProd || /localhost|127\.0\.0\.1|\.up\.railway\.app$/.test(host) || process.env.NODE_TEST_CONTEXT) return { sent: false, reason: 'not the live domain' };
    const today = new Date().toISOString().slice(0, 10);
    const last = get(`SELECT value FROM settings WHERE key = 'indexNowLast'`)?.value;
    if (!force && last && JSON.parse(last) === `${host}|${today}`) return { sent: false, reason: 'already sent today' };
    const key = indexNowKey();
    const r = await fetch('https://api.indexnow.org/indexnow', {
      method: 'POST', headers: { 'Content-Type': 'application/json; charset=utf-8' }, signal: AbortSignal.timeout(20_000),
      body: JSON.stringify({ host, key, keyLocation: `${config.publicUrl}/${key}.txt`, urlList: siteUrls() }),
    });
    run(`INSERT INTO settings (key, value, updated_at) VALUES ('indexNowLast', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`, JSON.stringify(`${host}|${today}`), now());
    if (!r.ok && r.status !== 202) console.error('[indexnow]', r.status, (await r.text()).slice(0, 200));
    else console.log(`[indexnow] sent ${siteUrls().length} pages (${r.status}); key file /${key}.txt`);
    return { sent: r.ok || r.status === 202, status: r.status };
  } catch (err) { console.error('[indexnow]', err.message); return { sent: false, reason: err.message }; }
}
