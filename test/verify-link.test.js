// One-tap "Verify my email" link: works in another browser, same code rules, original tab follows, can't be reused.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-vl-'));
Object.assign(process.env, {
  VTU_PROVIDER: 'mock', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '', PAYSTACK_SECRET_KEY: '', // tests never use real providers
  DB_FILE: path.join(tmp, 'v.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'owner@vl.test', BACKUP_KEEP: '0', PUBLIC_URL: 'https://shop.example',
  REQUIRE_EMAIL_VERIFICATION: 'true', MAIL_PROVIDER: 'brevo', BREVO_API_KEY: 'test-only', RESEND_API_KEY: '', TELEGRAM_BOT_TOKEN: '', VAPID_PUBLIC_KEY: '', VAPID_PRIVATE_KEY: '',
  GEMINI_API_KEY: '', GROQ_API_KEY: '', ANTHROPIC_API_KEY: '',
});
// Capture outgoing mail instead of calling Brevo.
const mails = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (u, o) => {
  if (String(u).startsWith('https://api.brevo.com')) { mails.push(JSON.parse(o.body)); return new Response('{"messageId":"x"}', { status: 201 }); }
  if (/^https?:\/\/(?!127\.0\.0\.1)/.test(String(u))) throw new Error('blocked external call in test: ' + u);
  return realFetch(u, o);
};
const { app } = await import('../server.js');
let server, base;
after(() => { server.close(); globalThis.fetch = realFetch; try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows */ } });
before(async () => { await new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api`; r(); }); }); });
function client() {
  let cookies = {};
  return async (p, { method = 'GET', body } = {}) => {
    const res = await fetch(base + p, { method, headers: { 'X-MT-Client': 'web', ...(body ? { 'Content-Type': 'application/json' } : {}), Cookie: Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ') }, body: body ? JSON.stringify(body) : undefined });
    for (const c of res.headers.getSetCookie()) { const [kv] = c.split(';'); const [k, v] = kv.split('='); if (v) cookies[k] = v; else delete cookies[k]; }
    let data = null; try { data = await res.json(); } catch { /* empty */ }
    return { status: res.status, data };
  };
}
const linkOf = mail => { const m = /href="https:\/\/shop\.example\/#verify-link\?k=([^&"]+)&amp;c=(\d{6})"/.exec(mail.htmlContent); return m && { k: decodeURIComponent(m[1]), c: m[2] }; };

test('the email has a one-tap "Verify my email" button and no copy link', async () => {
  const signupTab = client();
  mails.length = 0;
  await signupTab('/auth/signup', { method: 'POST', body: { name: 'Ada Okafor', email: 'ada@vl.test', phone: '08031234567', password: 'Secret123!', agree: true } });
  const mail = mails.find(m => m.to[0].email === 'ada@vl.test');
  assert.match(mail.htmlContent, /Verify my email/);
  assert.doesNotMatch(mail.htmlContent, /\/copy#/);
  assert.match(mail.textContent, /verify with one tap: https:\/\/shop\.example\/#verify-link/);
  const link = linkOf(mail);
  assert.ok(link && link.k.startsWith('p.'));

  // Wrong code: refused, attempt counted
  const emailApp = client();
  assert.equal((await emailApp('/auth/verify/link', { method: 'POST', body: { k: link.k, c: link.c === '000000' ? '111111' : '000000' } })).data.code, 'LINK_EXPIRED', 'an old link says it has expired');
  // Tapped in a different browser (the email app): account created and signed in there
  const r = await emailApp('/auth/verify/link', { method: 'POST', body: link });
  assert.equal(r.status, 200);
  assert.equal(r.data.signedIn, true);
  assert.equal(r.data.user.email, 'ada@vl.test');
  assert.equal((await emailApp('/me')).data.user.emailVerified, true);
  // The original tab learns it's done
  const st = (await signupTab('/auth/signup/pending')).data;
  assert.equal(st.completed, true);
  assert.equal(st.signedIn, true, 'the tab that started the sign-up is signed in too');
  assert.equal((await signupTab('/me')).data.user.email, 'ada@vl.test');
  assert.equal((await signupTab('/auth/signup/pending')).data.completed, undefined, 'only once');
  // The link can't be used again
  assert.equal((await client()('/auth/verify/link', { method: 'POST', body: link })).data.code, 'ALREADY');
});

test('nonsense or expired links are refused', async () => {
  const c = client();
  assert.equal((await c('/auth/verify/link', { method: 'POST', body: { k: 'p.nope', c: '123456' } })).data.code, 'LINK_EXPIRED');
  assert.equal((await c('/auth/verify/link', { method: 'POST', body: { k: 'x', c: '' } })).data.code, 'LINK_EXPIRED');
});

test('admin code email has the code only (no sign-in link)', async () => {
  const { mailAdminCode } = await import('../src/mailer.js');
  mails.length = 0;
  await mailAdminCode('owner@vl.test', 'Owner', '654321', '1.2.3.4');
  assert.match(mails[0].htmlContent, /654321/);
  assert.doesNotMatch(mails[0].htmlContent, /verify-link|\/copy#/);
});
