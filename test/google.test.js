// "Continue with Google": the server-side sign-in round trip, with a fake Google (tests never call the real one).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-google-'));
Object.assign(process.env, {
  VTU_PROVIDER: 'mock', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '', PAYSTACK_SECRET_KEY: '',
  DB_FILE: path.join(tmp, 'g.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'owner@g.test', BACKUP_KEEP: '0', PUBLIC_URL: 'https://shop.example.test',
  REQUIRE_EMAIL_VERIFICATION: 'true', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '', TELEGRAM_BOT_TOKEN: '',
  WELCOME_BONUS: '0', REFERRAL_BONUS: '0', GEMINI_API_KEY: '', GROQ_API_KEY: '', ANTHROPIC_API_KEY: '',
  GOOGLE_CLIENT_ID: 'test-client.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 'test-secret',
});
const realLog = console.log, realErr = console.error;
console.log = (...a) => { if (!String(a[0]).includes('[mail]')) realLog(...a); };
console.error = (...a) => { if (!/^\[(purchase|google)\]/.test(String(a[0]))) realErr(...a); };
const { app } = await import('../server.js');
const { get, run } = await import('../src/db.js');
const { setGoogleFetch } = await import('../src/routes/auth.js');

let server, base;
before(async () => { server = app.listen(0); await new Promise(r => server.once('listening', r)); base = `http://127.0.0.1:${server.address().port}`; });
after(() => { setGoogleFetch(null); server.close(); console.log = realLog; console.error = realErr; try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows */ } });

/** A browser with a cookie jar that doesn't follow redirects (so we can read where it is sent). */
function browser() {
  const jar = new Map();
  return async (p, { method = 'GET', body } = {}) => {
    const cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    const res = await fetch(base + p, { method, redirect: 'manual', headers: { 'X-MT-Client': 'web', ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
    for (const c of res.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); const k = kv.slice(0, i), v = kv.slice(i + 1); if (/Max-Age=0/.test(c)) jar.delete(k); else jar.set(k, v); }
    let data = null; try { data = await res.json(); } catch { /* redirect */ }
    return { status: res.status, location: res.headers.get('location'), data };
  };
}
/** Fake Google token endpoint: returns an id_token for this person. */
function googleSays(claims) {
  setGoogleFetch(async (url, opts) => {
    assert.equal(url, 'https://oauth2.googleapis.com/token');
    assert.match(String(opts.body), /client_secret=test-secret/);
    const payload = { iss: 'https://accounts.google.com', aud: 'test-client.apps.googleusercontent.com', exp: Math.floor(Date.now() / 1000) + 600, email_verified: true, ...claims };
    const jwt = ['e30', Buffer.from(JSON.stringify(payload)).toString('base64url'), 'sig'].join('.');
    return new Response(JSON.stringify({ id_token: jwt }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
}
async function roundTrip(b, query = '') {
  const start = await b('/api/auth/google/start' + query);
  assert.equal(start.status, 302);
  const to = new URL(start.location);
  assert.equal(to.origin, 'https://accounts.google.com');
  assert.equal(to.searchParams.get('redirect_uri'), 'https://shop.example.test/api/auth/google/callback');
  return b(`/api/auth/google/callback?code=abc&state=${encodeURIComponent(to.searchParams.get('state'))}`);
}

test('the button only shows when Google keys are set', async () => {
  const b = browser();
  const r = await b('/api/bootstrap');
  assert.equal(r.data.config.google, true);
});

test('a new customer signs up with Google + phone number, email already verified', async () => {
  googleSays({ sub: 'g-new-1', email: 'Ada.Okafor@gmail.com', name: 'Ada Okafor' });
  const b = browser();
  const cb = await roundTrip(b);
  assert.equal(cb.location, '/#google-finish');
  const pend = await b('/api/auth/google/pending');
  assert.deepEqual(pend.data.pending, { name: 'Ada Okafor', email: 'ada.okafor@gmail.com', ref: '' });
  const bad = await b('/api/auth/google/finish', { method: 'POST', body: { phone: '123' } });
  assert.equal(bad.status, 400);
  const fin = await b('/api/auth/google/finish', { method: 'POST', body: { phone: '08031112222' } });
  assert.equal(fin.status, 201);
  const u = get('SELECT * FROM users WHERE email = ?', 'ada.okafor@gmail.com');
  assert.equal(u.google_sub, 'g-new-1');
  assert.ok(u.email_verified_at);
  assert.equal((await b('/api/me')).data.user.email, 'ada.okafor@gmail.com');
  // The waiting sign-up is used up.
  assert.equal((await b('/api/auth/google/pending')).data.pending, null);
});

test('an existing customer is signed in and their Google account linked', async () => {
  const b0 = browser();
  // Make an account the normal way (verification on: finish it by setting verified directly).
  run(`INSERT INTO users (id, name, email, phone, pass_hash, role, referral_code, account_number, created_at) VALUES ('u_ex','Bola Ade','bola@gmail.com','08035556666','x','user','BOLA1','9000000001',?)`, new Date().toISOString());
  googleSays({ sub: 'g-bola', email: 'bola@gmail.com', name: 'Bola Ade' });
  const cb = await roundTrip(b0);
  assert.equal(cb.location, '/#app');
  assert.equal((await b0('/api/me')).data.user.email, 'bola@gmail.com');
  const u = get('SELECT * FROM users WHERE id = ?', 'u_ex');
  assert.equal(u.google_sub, 'g-bola');
  assert.ok(u.email_verified_at, 'Google proved the email');
});

test('a referral code carries through Google sign-up', async () => {
  googleSays({ sub: 'g-friend', email: 'friend@gmail.com', name: 'Chi Eze' });
  const b = browser();
  await roundTrip(b, '?ref=bola1');
  assert.equal((await b('/api/auth/google/pending')).data.pending.ref, 'BOLA1');
  const fin = await b('/api/auth/google/finish', { method: 'POST', body: { phone: '08037778888' } });
  assert.equal(fin.status, 201);
  assert.equal(get('SELECT referred_by FROM users WHERE email = ?', 'friend@gmail.com').referred_by, 'u_ex');
});

test('forged or replayed callbacks, unverified emails and suspended accounts are refused', async () => {
  googleSays({ sub: 'g-x', email: 'x@gmail.com' });
  // No state cookie (link opened in another browser, or forged).
  const b = browser();
  const forged = await b('/api/auth/google/callback?code=abc&state=nope');
  assert.match(forged.location, /^\/#login\?gerr=/);
  // State that doesn't match this browser's.
  await b('/api/auth/google/start');
  const wrong = await b('/api/auth/google/callback?code=abc&state=wrong');
  assert.match(wrong.location, /^\/#login\?gerr=/);
  // Google says the email isn't verified.
  googleSays({ sub: 'g-unv', email: 'unv@gmail.com', email_verified: false });
  assert.match((await roundTrip(browser())).location, /gerr=.*verified/);
  assert.equal(get('SELECT 1 FROM google_pending WHERE email = ?', 'unv@gmail.com'), undefined);
  // A token for a different app.
  googleSays({ sub: 'g-other', email: 'other@gmail.com', aud: 'someone-else' });
  assert.match((await roundTrip(browser())).location, /^\/#login\?gerr=/);
  // Suspended account.
  run(`UPDATE users SET status = 'suspended' WHERE id = 'u_ex'`);
  googleSays({ sub: 'g-bola', email: 'bola@gmail.com' });
  assert.match((await roundTrip(browser())).location, /gerr=.*suspended/);
  run(`UPDATE users SET status = 'active' WHERE id = 'u_ex'`);
  // Cancelled on Google's screen.
  const c = browser(); await c('/api/auth/google/start');
  assert.match((await c('/api/auth/google/callback?error=access_denied')).location, /cancelled/);
});

test('a phone number already in use is refused at the last step', async () => {
  googleSays({ sub: 'g-dup', email: 'dup@gmail.com', name: 'Dee Up' });
  const b = browser();
  await roundTrip(b);
  const fin = await b('/api/auth/google/finish', { method: 'POST', body: { phone: '08035556666' } });
  assert.equal(fin.status, 409);
  assert.equal(get('SELECT 1 FROM users WHERE email = ?', 'dup@gmail.com'), undefined);
});

test('Terms and Privacy policy have real page addresses (Google needs them) and the app pop-up uses the same text', async () => {
  for (const t of ['terms', 'privacy']) {
    const page = await fetch(`${base}/${t}`);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, t === 'terms' ? /Terms of use/ : /Privacy policy/);
    const api = await (await fetch(`${base}/api/legal/${t}`)).json();
    assert.ok(api.html.length > 500);
    assert.ok(html.includes(api.html.trim().slice(0, 80)));
  }
  assert.match(await (await fetch(`${base}/privacy`)).text(), /Continue with Google/);
  assert.equal((await fetch(`${base}/api/legal/nope`)).status, 404);
});
