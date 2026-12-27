// Promo codes, send money, new-device alerts, fingerprint-login setup, reviews, trust details and SEO pages.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-growth-'));
Object.assign(process.env, {
  VTU_PROVIDER: 'mock', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '', PAYSTACK_SECRET_KEY: '', // tests never use the real VTU provider
  DB_FILE: path.join(tmp, 'g.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'owner@gr.test', BACKUP_KEEP: '0', PUBLIC_URL: 'https://shop.example.test',
  REQUIRE_EMAIL_VERIFICATION: 'false', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '', TELEGRAM_BOT_TOKEN: '', VAPID_PUBLIC_KEY: '', VAPID_PRIVATE_KEY: '',
  WELCOME_BONUS: '0', REFERRAL_BONUS: '0', GEMINI_API_KEY: '', GROQ_API_KEY: '', ANTHROPIC_API_KEY: '',
  SUPPORT_ADDRESS: 'Osun , Nigeria', SOCIAL_X: 'https://x.com/mastervtu?s=11', SOCIAL_TIKTOK: 'https://www.tiktok.com/@mastervtu?',
});
const mails = [];
const realLog = console.log, realErr = console.error;
console.log = (...a) => { const t = a.join(' '); if (t.includes('[mail]')) mails.push(t); else realLog(...a); };
console.error = (...a) => { if (!/^\[purchase\]/.test(String(a[0]))) realErr(...a); };
const { app } = await import('../server.js');
const config = (await import('../src/config.js')).default;
let server, root, base;
after(() => { server.close(); console.log = realLog; console.error = realErr; try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows */ } });

function client(ua = 'Mozilla/5.0 (Windows NT 10.0) Chrome/130') {
  const jar = {};
  return async (p, { method = 'GET', body, raw } = {}) => {
    const cookie = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
    const res = await fetch((raw ? root : base) + p, { method, headers: { 'X-MT-Client': 'web', 'User-Agent': ua, ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
    for (const c of res.headers.getSetCookie?.() || []) { const [kv] = c.split(';'); const [k, v] = kv.split('='); jar[k] = v; }
    if (raw) return { status: res.status, type: res.headers.get('content-type'), text: await res.text() };
    let data = null; try { data = await res.json(); } catch { /* empty */ }
    return { status: res.status, data };
  };
}
const owner = client(), ada = client(), bola = client();
let plan, bolaUser;
before(async () => {
  await new Promise(r => { server = app.listen(0, () => { root = `http://127.0.0.1:${server.address().port}`; base = root + '/api'; r(); }); });
  for (const [c, name, email, phone] of [[owner, 'Shop Owner', 'owner@gr.test', '08011111111'], [ada, 'Ada Okafor', 'ada@gr.test', '08031234567'], [bola, 'Bola Ade', 'bola@gr.test', '08051234567']]) {
    await c('/auth/signup', { method: 'POST', body: { name, email, phone, password: 'Secret123!', agree: true } });
    await c('/me/pin', { method: 'POST', body: { pin: '2580' } });
  }
  bolaUser = (await bola('/me')).data.user;
  await ada('/wallet/fund', { method: 'POST', body: { amount: '20000' } });
  plan = (await ada('/catalog')).data.plans.find(p => p.network === 'MTN' && p.size === '1GB' && p.type === 'SME'); // ₦560
  const s = await owner('/admin-auth/start', { method: 'POST', body: { password: 'Secret123!' } });
  await owner('/admin-auth/confirm', { method: 'POST', body: { code: s.data.devCode } });
});

test('SEO: share-preview tags with the real address, robots.txt, sitemap.xml, favicon', async () => {
  const page = await ada('/', { raw: true });
  assert.match(page.text, /<meta property="og:image" content="https:\/\/shop\.example\.test\/images\/og-image\.jpg">/);
  assert.match(page.text, /<meta name="twitter:card" content="summary_large_image">/);
  assert.match(page.text, /"@type":"Organization"/);
  assert.match((await ada('/robots.txt', { raw: true })).text, /Sitemap: https:\/\/shop\.example\.test\/sitemap\.xml/);
  assert.match((await ada('/sitemap.xml', { raw: true })).text, /<loc>https:\/\/shop\.example\.test\/<\/loc>/);
  assert.equal((await ada('/favicon.ico', { raw: true })).type, 'image/png');
  assert.match((await ada('/app/anything', { raw: true })).text, /og:title/, 'deep links get the page too');
});

test('SEO: business details for Google (social pages, region), one main heading, a real favicon', async () => {
  const page = (await ada('/', { raw: true })).text;
  const org = JSON.parse(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(page)[1]);
  assert.deepEqual(org.sameAs, ['https://x.com/mastervtu', 'https://www.tiktok.com/@mastervtu']); // share junk removed
  assert.deepEqual(org.address, { '@type': 'PostalAddress', addressRegion: 'Osun', addressCountry: 'NG' });
  assert.match(page, /<meta name="twitter:site" content="@mastervtu">/);
  assert.equal((page.match(/<h1[ >]/g) || []).length, 1);
  assert.match(page, /<link rel="icon" type="image\/png" sizes="192x192" href="\/icons\/icon-192\.png">/);
  assert.doesNotMatch(page, /rel="icon" href="data:/);
});

test('promo codes: admin creates, customers preview and use them, limits hold, failures don’t count', async () => {
  assert.equal((await ada('/admin/promos', { method: 'POST', body: { code: 'X', kind: 'percent', value: 10 } })).status, 403);
  assert.equal((await owner('/admin/promos', { method: 'POST', body: { code: 'a', kind: 'percent', value: 10 } })).data.field, 'code');
  await owner('/admin/promos', { method: 'POST', body: { code: 'save10', kind: 'percent', value: 10, maxDiscount: 50, perUser: 1, services: ['data'] } });
  const chk = await ada('/promo/check', { method: 'POST', body: { code: 'SAVE10', service: 'data', amount: 560 } });
  assert.deepEqual([chk.data.code, chk.data.discount], ['SAVE10', 50], '10% of ₦560 capped at ₦50');
  assert.equal((await ada('/promo/check', { method: 'POST', body: { code: 'SAVE10', service: 'airtime', amount: 500 } })).data.code, 'PROMO', 'not for airtime');
  assert.equal((await ada('/promo/check', { method: 'POST', body: { code: 'NOPE', service: 'data', amount: 560 } })).status, 400);

  config.mockFailureRate = 1;
  await ada('/purchase', { method: 'POST', body: { service: 'data', planId: plan.id, phone: '08031234567', pin: '2580', promo: 'save10' } });
  config.mockFailureRate = 0;
  const w = (await ada('/me')).data.user.wallet;
  const r = await ada('/purchase', { method: 'POST', body: { service: 'data', planId: plan.id, phone: '08031234567', pin: '2580', promo: 'save10' } });
  assert.equal(r.status, 200, 'the failed order didn’t use up the code');
  assert.equal(r.data.transaction.total, 510);
  assert.equal((await ada('/me')).data.user.wallet, w - 510);
  assert.ok(r.data.transaction.fields.some(([k, v]) => k === 'Promo' && /SAVE10/.test(v)));
  assert.equal((await ada('/purchase', { method: 'POST', body: { service: 'data', planId: plan.id, phone: '08031234567', pin: '2580', promo: 'save10' } })).data.code, 'PROMO', 'one use per customer');
  const p = (await owner('/admin/promos')).data.promos.find(x => x.code === 'SAVE10');
  assert.deepEqual([p.used, p.discountGiven], [1, 50]);
  await owner('/admin/promos/SAVE10/active', { method: 'POST', body: { active: false } });
  assert.equal((await bola('/promo/check', { method: 'POST', body: { code: 'SAVE10', service: 'data', amount: 560 } })).status, 400, 'switched off');
});

test('promo codes never sell below cost, the preview matches the charge, and every service takes a code', async () => {
  const { get, run } = await import('../src/db.js');
  const before = get('SELECT cost_kobo FROM plans WHERE id = ?', plan.id).cost_kobo;
  run('UPDATE plans SET cost_kobo = 50000 WHERE id = ?', plan.id); // costs us ₦500, sold at ₦560
  const cost = 500;
  await bola('/wallet/fund', { method: 'POST', body: { amount: '2000' } });
  await owner('/admin/promos', { method: 'POST', body: { code: 'HALF', kind: 'percent', value: 50, perUser: 5 } });
  const chk = await bola('/promo/check', { method: 'POST', body: { service: 'data', planId: plan.id, phone: '08031234567', promoCode: 'HALF', orderAmount: 560 } });
  const room = Math.round((560 - cost - 1) * 100) / 100;
  assert.equal(chk.data.discount, Math.min(280, room), 'cut to cost + ₦1');
  const r = await bola('/purchase', { method: 'POST', body: { service: 'data', planId: plan.id, phone: '08031234567', pin: '2580', promo: 'HALF' } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.transaction.total, Math.round((560 - chk.data.discount) * 100) / 100, 'charged what the preview showed');
  assert.ok(r.data.transaction.total >= cost + 1, 'never below cost');
  for (const service of ['boost', 'otp', 'accounts', 'sms']) {
    assert.equal((await bola('/promo/check', { method: 'POST', body: { code: 'HALF', service, amount: 1000 } })).data.code, 'HALF', service); // every service takes a code now
  }
  await owner('/admin/promos/HALF/active', { method: 'POST', body: { active: false } });
  run('UPDATE plans SET cost_kobo = ? WHERE id = ?', before, plan.id);
});

test('send money: name check first, PIN, limits, both sides credited and notified', async () => {
  const look = await ada('/transfer/lookup', { method: 'POST', body: { to: '08051234567' } });
  assert.deepEqual(look.data, { name: 'Bola A.' });
  assert.equal((await ada('/transfer/lookup', { method: 'POST', body: { to: 'ada@gr.test' } })).data.field, 'to', 'not to yourself');
  assert.equal((await ada('/transfer/lookup', { method: 'POST', body: { to: 'nobody@x.test' } })).status, 404);
  assert.equal((await ada('/transfer', { method: 'POST', body: { to: bolaUser.accountNumber, amount: '20', pin: '2580' } })).data.field, 'amount', 'minimum ₦50');
  assert.equal((await ada('/transfer', { method: 'POST', body: { to: bolaUser.accountNumber, amount: '1000', pin: '0000' } })).status, 401, 'wrong PIN');
  const a0 = (await ada('/me')).data.user.wallet, b0 = (await bola('/me')).data.user.wallet;
  mails.length = 0;
  const r = await ada('/transfer', { method: 'POST', body: { to: 'bola@gr.test', amount: '1500', note: 'For lunch', pin: '2580' } });
  assert.equal(r.status, 200);
  assert.equal(r.data.transaction.title, 'Sent to Bola A.');
  assert.equal((await ada('/me')).data.user.wallet, a0 - 1500);
  assert.equal((await bola('/me')).data.user.wallet, b0 + 1500);
  const bt = (await bola('/transactions')).data.transactions[0];
  assert.equal(bt.title, 'Received from Ada O.');
  assert.ok(bt.fields.some(([k, v]) => k === 'Note' && v === 'For lunch'));
  assert.ok((await bola('/notifications')).data.notifications.some(n => /You received ₦1,500/.test(n.title)));
  config.transfer.daily = 2000;
  assert.equal((await ada('/transfer', { method: 'POST', body: { to: 'bola@gr.test', amount: '1000', pin: '2580' } })).data.code, 'DAILY_LIMIT');
  config.transfer.daily = 100000;
  assert.equal((await bola('/transfer', { method: 'POST', body: { to: 'ada@gr.test', amount: '999999', pin: '2580' } })).data.field, 'amount', 'above the per-transfer limit');
});

test('new-device sign-in alerts: the first device is remembered, a new one triggers an alert', async () => {
  const phone = client('Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) Safari/604.1'), laptop = client('Mozilla/5.0 (Windows NT 10.0; Win64) Chrome/131');
  await phone('/auth/login', { method: 'POST', body: { id: 'bola@gr.test', password: 'Secret123!' } });
  await phone('/auth/login', { method: 'POST', body: { id: 'bola@gr.test', password: 'Secret123!' } });
  const before = (await phone('/notifications')).data.notifications.filter(n => /New sign-in/.test(n.title)).length;
  mails.length = 0;
  await laptop('/auth/login', { method: 'POST', body: { id: 'bola@gr.test', password: 'Secret123!' } });
  const after = (await laptop('/notifications')).data.notifications.filter(n => /New sign-in/.test(n.title)).length;
  assert.equal(after, before + 1, 'one alert for the new device');
  assert.ok(mails.some(m => /To: bola@gr\.test/.test(m) && /New sign-in/.test(m)), 'and an email');
  await laptop('/auth/login', { method: 'POST', body: { id: 'bola@gr.test', password: 'Secret123!' } });
  assert.equal((await laptop('/notifications')).data.notifications.filter(n => /New sign-in/.test(n.title)).length, after, 'no repeat for a known device');
  // The same phone with its cookie gone (new web address, cleared data, home-screen app): no alert about themselves.
  const samePhone = client('Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) Safari/604.1');
  await samePhone('/auth/login', { method: 'POST', body: { id: 'bola@gr.test', password: 'Secret123!' } });
  assert.equal((await samePhone('/notifications')).data.notifications.filter(n => /New sign-in/.test(n.title)).length, after, 'same browser, new cookie: no alert');
});

test('fingerprint login: setup options are tied to this website; unknown passkeys are refused', async () => {
  const o = await ada('/passkeys/register/options', { method: 'POST', body: {} });
  assert.equal(o.data.rp.id, 'shop.example.test');
  assert.equal(o.data.authenticatorSelection.userVerification, 'required');
  const a = await client()('/auth/passkey/options', { method: 'POST', body: {} });
  assert.equal(a.data.rpId, 'shop.example.test');
  assert.ok(a.data.challengeKey);
  const v = await client()('/auth/passkey/verify', { method: 'POST', body: { challengeKey: a.data.challengeKey, response: { id: 'unknown-cred', response: {} } } });
  assert.equal(v.status, 401);
  assert.equal((await ada('/passkeys')).data.passkeys.length, 0);
});

test('reviews and trust details: admin adds them, the home page data shows them', async () => {
  assert.equal((await owner('/admin/reviews', { method: 'POST', body: { name: 'C', text: 'short', rating: 5 } })).status, 400);
  await owner('/admin/reviews', { method: 'POST', body: { name: 'Chioma E.', location: 'Enugu', text: 'Data came in seconds. Best prices!', rating: 5 } });
  assert.deepEqual((await ada('/catalog')).data.reviews.map(r => r.name), ['Chioma E.']);
  assert.equal((await owner('/admin/settings', { method: 'PATCH', body: { support: { instagram: 'not a link' } } })).status, 400);
  assert.equal((await owner('/admin/settings', { method: 'PATCH', body: { support: { cac: 'RC 1234567', instagram: 'https://instagram.com/mastertech' } } })).status, 200);
  const sup = (await ada('/bootstrap')).data.config.support;
  assert.deepEqual([sup.cac, sup.instagram], ['RC 1234567', 'https://instagram.com/mastertech']);
});
