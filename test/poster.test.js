// Admin-editable poster wording: checked, saved, shared with the app, resettable; customers can't change it.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-po-'));
Object.assign(process.env, {
  VTU_PROVIDER: 'mock', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '', PAYSTACK_SECRET_KEY: '', // tests never use real providers
  DB_FILE: path.join(tmp, 'p.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'owner@po.test', BACKUP_KEEP: '0',
  REQUIRE_EMAIL_VERIFICATION: 'false', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '', TELEGRAM_BOT_TOKEN: '', VAPID_PUBLIC_KEY: '', VAPID_PRIVATE_KEY: '',
  GEMINI_API_KEY: '', GROQ_API_KEY: '', ANTHROPIC_API_KEY: '',
});
const realLog = console.log;
console.log = (...a) => { if (!String(a[0]).includes('[mail]')) realLog(...a); };
const { app } = await import('../server.js');
let server, base;
after(() => { server.close(); console.log = realLog; try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows */ } });
function client() {
  let cookie = '';
  return async (p, { method = 'GET', body } = {}) => {
    const res = await fetch(base + p, { method, headers: { 'X-MT-Client': 'web', ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const set = res.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
    let data = null; try { data = await res.json(); } catch { /* empty */ }
    return { status: res.status, data };
  };
}
const owner = client(), ada = client();
before(async () => {
  await new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api`; r(); }); });
  await owner('/auth/signup', { method: 'POST', body: { name: 'Shop Owner', email: 'owner@po.test', phone: '08031234567', password: 'Secret123!', agree: true } });
  const s = await owner('/admin-auth/start', { method: 'POST', body: { password: 'Secret123!' } });
  await owner('/admin-auth/confirm', { method: 'POST', body: { code: s.data.devCode } });
  await ada('/auth/signup', { method: 'POST', body: { name: 'Ada Okafor', email: 'ada@po.test', phone: '08051234567', password: 'Secret123!', agree: true } });
});

test('the poster starts on automatic wording', async () => {
  const p = (await ada('/bootstrap')).data.config.poster;
  assert.deepEqual([p.headline, p.theme, p.showPrices, p.services.length], ['', 'purple', true, 0]);
});

test('the owner saves custom wording; everyone’s app gets it; bad input is refused', async () => {
  assert.equal((await owner('/admin/settings', { method: 'PATCH', body: { poster: { theme: 'pink' } } })).data.field, 'poster.theme');
  assert.equal((await owner('/admin/settings', { method: 'PATCH', body: { poster: { headline: 'x'.repeat(81) } } })).data.field, 'poster.headline');
  assert.equal((await owner('/admin/settings', { method: 'PATCH', body: { poster: { services: Array(9).fill(['a', 'b']) } } })).data.field, 'poster.services');
  const r = await owner('/admin/settings', { method: 'PATCH', body: { poster: {
    headline: 'Data from {price} in Onitsha', subheading: '  Fast   and cheap ', showPrices: false, theme: 'green',
    services: [['📶 Data', 'All networks'], ['', 'no title is dropped'], ['💡 NEPA bills', 'Tokens in seconds']], benefits: ['Open 24/7', ''], offer: 'Free ₦200 data on your first buy', note: 'Shop 12, Main Market',
  } } });
  assert.equal(r.status, 200);
  const p = (await ada('/bootstrap')).data.config.poster;
  assert.equal(p.headline, 'Data from {price} in Onitsha');
  assert.equal(p.subheading, 'Fast and cheap');
  assert.equal(p.showPrices, false);
  assert.equal(p.theme, 'green');
  assert.deepEqual(p.services, [['📶 Data', 'All networks'], ['💡 NEPA bills', 'Tokens in seconds']]);
  assert.deepEqual(p.benefits, ['Open 24/7']);
  // Changing one field keeps the rest
  await owner('/admin/settings', { method: 'PATCH', body: { poster: { theme: 'blue' } } });
  assert.equal((await ada('/bootstrap')).data.config.poster.offer, 'Free ₦200 data on your first buy');
});

test('customers can’t change the poster; the owner can reset it', async () => {
  assert.equal((await ada('/admin/settings', { method: 'PATCH', body: { poster: { headline: 'hacked' } } })).status, 403);
  await owner('/admin/settings/reset', { method: 'POST', body: { keys: ['poster'] } });
  assert.equal((await ada('/bootstrap')).data.config.poster.headline, '');
});
