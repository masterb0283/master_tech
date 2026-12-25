// Price pages for Google: live prices in plain HTML, in the sitemap, linked from the home page.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-seo-'));
Object.assign(process.env, {
  VTU_PROVIDER: 'mock', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '', PAYSTACK_SECRET_KEY: '',
  DB_FILE: path.join(tmp, 's.db'), DEMO_MODE: 'true', BACKUP_KEEP: '0', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '',
  TELEGRAM_BOT_TOKEN: '', GEMINI_API_KEY: '', GROQ_API_KEY: '', ANTHROPIC_API_KEY: '', PUBLIC_URL: 'https://shop.example',
});
const { app } = await import('../server.js');
const { all } = await import('../src/db.js');
const { seoSlugs } = await import('../src/seoPages.js');
const server = await new Promise(r => { const s = app.listen(0, () => r(s)); });
const base = `http://127.0.0.1:${server.address().port}`;
after(() => { server.close(); try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows */ } });
const page = async p => { const r = await fetch(base + p); return { status: r.status, html: await r.text() }; };
const naira = n => '₦' + Number(n).toLocaleString('en-NG', { maximumFractionDigits: 2 });

test('every price page loads as plain HTML with a title, a description and today’s prices', async () => {
  for (const slug of seoSlugs()) {
    const { status, html } = await page('/' + slug);
    assert.equal(status, 200, slug);
    assert.match(html, /<title>[^<]{20,}<\/title>/, slug);
    assert.match(html, /<meta name="description" content="[^"]{40,}">/, slug);
    assert.match(html, new RegExp(`<link rel="canonical" href="https://shop.example/${slug}">`), slug);
    assert.match(html, /<h1>/, slug);
    assert.match(html, /"@type":"BreadcrumbList"/, slug);
    assert.doesNotMatch(html, /undefined|NaN|\[object/, slug);
  }
});

test('the MTN page lists every active MTN plan at its live price', async () => {
  const { html } = await page('/mtn-data-plans');
  const plans = all(`SELECT size, price_kobo FROM plans WHERE active = 1 AND network = 'MTN'`);
  assert.ok(plans.length > 0);
  for (const p of plans) assert.ok(html.includes(naira(p.price_kobo / 100)), `${p.size} ${naira(p.price_kobo / 100)}`);
  assert.match(html, /"@type":"FAQPage"/);
  assert.match(html, /href="\/#app\/data"/);
});

test('the sitemap lists the price pages; the home page links to them and has a full title', async () => {
  const map = (await page('/sitemap.xml')).html;
  for (const slug of seoSlugs()) assert.ok(map.includes(`<loc>https://shop.example/${slug}</loc>`), slug);
  const home = (await page('/')).html;
  assert.match(home, /<title>[^<]*Cheap Data, Airtime, Electricity &amp; Cable TV in Nigeria<\/title>/);
  assert.match(home, /<a href="\/mtn-data-plans">/);
  assert.match(home, /"@type":"WebSite"/);
});

test('unknown addresses still open the app, but answer 404 so search engines skip them', async () => {
  const { status, html } = await page('/some-random-page');
  assert.equal(status, 404);
  assert.match(html, /id="siteMain"/, 'the visitor still sees the site, not a blank error');
  assert.equal((await page('/')).status, 200, 'the home page is a normal page');
  assert.equal((await page('/styles.css')).status, 200, 'files are not mistaken for price pages');
});

test('IndexNow: the key file proves ownership; nothing is sent from tests', async () => {
  const { indexNowKey, submitIndexNow, siteUrls } = await import('../src/indexNow.js');
  const key = indexNowKey();
  assert.match(key, /^[0-9a-f]{32}$/);
  const r = await fetch(`${base}/${key}.txt`);
  assert.equal(await r.text(), key);
  assert.equal((await fetch(`${base}/wrongkey.txt`)).headers.get('content-type')?.includes('text/plain'), false);
  assert.ok(siteUrls().includes('https://shop.example/mtn-data-plans'));
  assert.equal((await submitIndexNow({ force: true })).sent, false, 'never from tests or non-live addresses');
});

test('service pages lead with a buy button and trust points, and cover the newer services', async () => {
  const { default: config } = await import('../src/config.js');
  const { resetSeoSlugs } = await import('../src/seoPages.js');
  resetSeoSlugs();
  for (const s of ['fund-betting-wallet', 'recharge-card-printing', 'bulk-sms', 'social-media-boost', 'virtual-numbers']) assert.ok(seoSlugs().includes(s), s);
  const { html } = await page('/mtn-data-plans');
  const at = s => html.indexOf(s);
  assert.ok(at('href="/#app/data"') > 0 && at('href="/#app/data"') < at('<table>'), 'the buy button comes before the price list');
  assert.match(html, /Automatic refund if it fails/);
  assert.match(html, /Why people switch to/);
  assert.match(html, /How it works/);
  assert.match(html, /class="sticky"/);
  assert.match(html, /Popular MTN plans/);
  assert.match(html, /href="\/bulk-sms"/, 'links to the other services');
  // A service that is switched off has no page, and drops out of the sitemap and menus.
  config.services.betting = false; resetSeoSlugs();
  try {
    assert.equal((await page('/fund-betting-wallet')).status, 404);
    assert.ok(!(await page('/sitemap.xml')).html.includes('fund-betting-wallet'));
    assert.ok(!(await page('/mtn-data-plans')).html.includes('href="/fund-betting-wallet"'));
  } finally { config.services.betting = true; resetSeoSlugs(); }
});
