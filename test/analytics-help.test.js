// Visitor analytics (no cookies, bots/admin ignored, daily report) and the crawlable help centre.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-an-'));
Object.assign(process.env, {
  VTU_PROVIDER: 'mock', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '', PAYSTACK_SECRET_KEY: '', // tests never use real providers
  DB_FILE: path.join(tmp, 'n.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'owner@an.test', BACKUP_KEEP: '0', PUBLIC_URL: 'https://shop.example',
  REQUIRE_EMAIL_VERIFICATION: 'false', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '', TELEGRAM_BOT_TOKEN: '', VAPID_PUBLIC_KEY: '', VAPID_PRIVATE_KEY: '',
  GEMINI_API_KEY: '', GROQ_API_KEY: '', ANTHROPIC_API_KEY: '',
});
const { app } = await import('../server.js');
const { get } = await import('../src/db.js');
const { analyticsReport } = await import('../src/analytics.js');
let server, root;
after(() => { server.close(); try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows */ } });
before(async () => { await new Promise(r => { server = app.listen(0, () => { root = `http://127.0.0.1:${server.address().port}`; r(); }); }); });
const CHROME = 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36';
const track = (body, ua = CHROME) => fetch(root + '/api/t', { method: 'POST', headers: { 'X-MT-Client': 'web', 'Content-Type': 'application/json', 'User-Agent': ua }, body: JSON.stringify(body) });

test('page views are counted; bots and admin pages are not; no cookie is set', async () => {
  const r = await track({ path: '/', entry: true, ref: 'https://www.google.com/search?q=cheap+data' });
  assert.equal(r.status, 204);
  assert.equal(r.headers.get('set-cookie'), null);
  await track({ path: 'app/data' });
  await track({ path: 'admin/overview' });
  await track({ path: '/', entry: true }, 'Googlebot/2.1');
  await track({ path: '/', entry: true, ref: 'https://shop.example/#login' }, 'Mozilla/5.0 (Windows NT 10.0) Chrome/120');
  const rep = analyticsReport(7);
  assert.equal(rep.totals.views, 3);
  assert.equal(rep.totals.visitors, 2);
  assert.deepEqual(rep.referrers.map(r => ({ ...r })), [{ referrer: 'google.com', visitors: 1 }]);
  assert.equal(rep.direct, 1, 'own-site referrer counts as direct');
  assert.deepEqual(rep.devices.map(x => x.device).sort(), ['desktop', 'mobile']);
  assert.equal(rep.series.length, 7);
  assert.equal(rep.series.at(-1).visitors, 2);
  assert.equal(get('SELECT COUNT(*) AS n FROM page_views WHERE visitor LIKE ?', '%127.0.0.1%').n, 0, 'IP is never stored');
});

test('help centre pages are plain HTML, linked in the sitemap, and counted', async () => {
  const idx = await fetch(root + '/help', { headers: { 'User-Agent': CHROME } });
  assert.equal(idx.status, 200);
  const html = await idx.text();
  assert.match(html, /<h1>Help centre<\/h1>/);
  assert.match(html, /href="\/help\/check-data-and-airtime-balance"/);
  const art = await (await fetch(root + '/help/check-data-and-airtime-balance', { headers: { 'User-Agent': CHROME } })).text();
  assert.match(art, /\*323#/);
  assert.match(art, /<link rel="canonical" href="https:\/\/shop.example\/help\/check-data-and-airtime-balance">/);
  assert.equal((await fetch(root + '/help/nope')).status, 404);
  const map = await (await fetch(root + '/sitemap.xml')).text();
  assert.match(map, /<loc>https:\/\/shop.example\/help\/withdraw-to-bank<\/loc>/);
  assert.ok(analyticsReport(1).pages.some(p => p.path === 'help/check-data-and-airtime-balance'));
});

test('code emails have a "Copy code" button; the copy page keeps the code out of the server request', async () => {
  const config = (await import('../src/config.js')).default;
  const { mailVerifyCode } = await import('../src/mailer.js');
  const saved = { ...config.mail }, realFetch = globalThis.fetch;
  let body = null;
  Object.assign(config.mail, { provider: 'brevo', brevoKey: 'test-only' });
  globalThis.fetch = async (_u, o) => { body = JSON.parse(o.body); return new Response('{}', { status: 201 }); }; // never reaches Brevo
  try { await mailVerifyCode('ada@an.test', 'Ada', '482913'); } finally { globalThis.fetch = realFetch; Object.assign(config.mail, saved); }
  assert.match(body.htmlContent, /href="https:\/\/shop.example\/copy#482913"/);
  assert.match(body.htmlContent, /Copy code/);
  const page = await fetch(root + '/copy');
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<script src="\/copy.js"><\/script>/);
  assert.equal((await fetch(root + '/copy.js')).status, 200);
});
