// Approving payments with fingerprint / Face ID instead of the PIN. A software "phone" (an EC key pair) signs exactly
// like a real passkey does, so the server's real WebAuthn check runs.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-bio-'));
const SITE = 'https://shop.example.test';
Object.assign(process.env, {
  VTU_PROVIDER: 'mock', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '', PAYSTACK_SECRET_KEY: '',
  DB_FILE: path.join(tmp, 'b.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'owner@bio.test', BACKUP_KEEP: '0', PUBLIC_URL: SITE,
  REQUIRE_EMAIL_VERIFICATION: 'false', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '', TELEGRAM_BOT_TOKEN: '',
  WELCOME_BONUS: '0', REFERRAL_BONUS: '0', GEMINI_API_KEY: '', GROQ_API_KEY: '', ANTHROPIC_API_KEY: '',
});
const realLog = console.log, realErr = console.error;
console.log = (...a) => { if (!String(a[0]).includes('[mail]')) realLog(...a); };
console.error = (...a) => { if (!/^\[purchase\]/.test(String(a[0]))) realErr(...a); };
const { app } = await import('../server.js');
const { get, run } = await import('../src/db.js');

let server, base;
after(() => { server.close(); console.log = realLog; console.error = realErr; try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows */ } });

function client() {
  let cookie = '';
  return async (p, { method = 'GET', body } = {}) => {
    const res = await fetch(base + p, { method, headers: { 'X-MT-Client': 'web', ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const set = res.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
    let data = null; try { data = await res.json(); } catch { /* empty */ }
    return { status: res.status, data };
  };
}
const b64u = buf => Buffer.from(buf).toString('base64url');
const sha256 = x => crypto.createHash('sha256').update(x).digest();

/** A software passkey: registers its public key for a user, and signs approval challenges like a phone. */
function fakePhone(userId, credId) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const x = Buffer.from(jwk.x, 'base64url'), y = Buffer.from(jwk.y, 'base64url');
  // COSE EC2 key: { 1: 2 (EC2), 3: -7 (ES256), -1: 1 (P-256), -2: x, -3: y }
  const cose = Buffer.concat([Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20]), x, Buffer.from([0x22, 0x58, 0x20]), y]);
  run(`INSERT INTO passkeys (id, user_id, cred_id, public_key, counter, transports, name, created_at) VALUES (?,?,?,?,0,'[]','Test phone',?)`,
    'pk_' + credId, userId, b64u(credId), cose, new Date().toISOString());
  let counter = 0;
  return {
    sign(options, { tamper = false } = {}) {
      const authData = Buffer.concat([sha256(new URL(SITE).hostname), Buffer.from([0x05]), Buffer.from([0, 0, 0, ++counter])]); // user present + verified
      const clientDataJSON = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: options.challenge, origin: SITE, crossOrigin: false }));
      let signature = crypto.sign('sha256', Buffer.concat([authData, sha256(clientDataJSON)]), privateKey);
      if (tamper) signature = crypto.sign('sha256', Buffer.from('something else'), privateKey);
      return { passkey: { challengeKey: options.challengeKey, response: {
        id: b64u(credId), rawId: b64u(credId), type: 'public-key', clientExtensionResults: {},
        response: { clientDataJSON: b64u(clientDataJSON), authenticatorData: b64u(authData), signature: b64u(signature) },
      } } };
    },
  };
}

const ada = client(), bayo = client();
let adaId, bayoId, plan, phone;
const wallet = id => get('SELECT wallet_kobo FROM users WHERE id = ?', id).wallet_kobo;
const buy = (c, pin) => c('/purchase', { method: 'POST', body: { service: 'data', planId: plan.id, phone: '08031234567', pin } });
const options = async c => (await c('/passkeys/approve/options', { method: 'POST', body: {} })).data;

before(async () => {
  await new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api`; r(); }); });
  for (const [c, name, email, ph] of [[ada, 'Ada Obi', 'ada@bio.test', '08031110001'], [bayo, 'Bayo Ade', 'bayo@bio.test', '08031110002']]) {
    await c('/auth/signup', { method: 'POST', body: { name, email, phone: ph, password: 'Secret123!', agree: true } });
    await c('/me/pin', { method: 'POST', body: { pin: '2580' } });
    await c('/wallet/fund', { method: 'POST', body: { amount: '5000' } });
  }
  adaId = (await ada('/me')).data.user.id; bayoId = (await bayo('/me')).data.user.id;
  plan = (await ada('/catalog')).data.plans.find(p => p.network === 'MTN' && p.price < 1000);
});

test('without fingerprint set up, there is nothing to approve with: the PIN is used', async () => {
  const r = await ada('/passkeys/approve/options', { method: 'POST', body: {} });
  assert.equal(r.status, 400); assert.equal(r.data.code, 'NO_PASSKEY');
  assert.equal((await ada('/me')).data.user.passkeys, 0);
});

test('a purchase approved with fingerprint goes through, without the PIN', async () => {
  phone = fakePhone(adaId, 'ada-phone');
  assert.equal((await ada('/me')).data.user.passkeys, 1, 'the app knows to offer the fingerprint button');
  const w0 = wallet(adaId);
  const r = await buy(ada, phone.sign(await options(ada)));
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(wallet(adaId), w0 - Math.round(plan.price * 100));
});

test('an approval works once: sending it again is refused and nothing is charged', async () => {
  const proof = phone.sign(await options(ada));
  assert.equal((await buy(ada, proof)).status, 200);
  const w0 = wallet(adaId);
  const again = await buy(ada, proof);
  assert.equal(again.status, 401); assert.equal(again.data.code, 'BIO_FAILED');
  assert.equal(wallet(adaId), w0);
});

test('a wrong signature is refused, and doesn’t use up PIN attempts', async () => {
  const w0 = wallet(adaId);
  const r = await buy(ada, phone.sign(await options(ada), { tamper: true }));
  assert.equal(r.status, 401); assert.equal(r.data.code, 'BIO_FAILED');
  assert.equal(wallet(adaId), w0);
  assert.equal(get('SELECT pin_attempts FROM users WHERE id = ?', adaId).pin_attempts, 0);
  assert.equal((await buy(ada, '2580')).status, 200, 'the PIN still works');
});

test('one customer’s fingerprint can’t approve another customer’s payment', async () => {
  const bayoOpts = await options(bayo).catch(() => null); // Bayo has no fingerprint: no options for him
  assert.equal(bayoOpts?.code ?? 'NO_PASSKEY', 'NO_PASSKEY');
  const w0 = wallet(bayoId);
  // Ada's valid approval, sent from Bayo's account
  const r = await buy(bayo, phone.sign(await options(ada)));
  assert.equal(r.status, 401); assert.equal(r.data.code, 'BIO_FAILED');
  assert.equal(wallet(bayoId), w0);
  // Ada's passkey with a challenge issued to Bayo (if Bayo had one) is refused too
  const bayoPhone = fakePhone(bayoId, 'bayo-phone');
  const forBayo = await options(bayo);
  const stolen = phone.sign(forBayo);
  const r2 = await buy(bayo, stolen);
  assert.equal(r2.status, 401); assert.equal(r2.data.code, 'BIO_UNKNOWN', 'Ada’s key isn’t registered to Bayo');
  assert.equal((await buy(bayo, bayoPhone.sign(await options(bayo)))).status, 200, 'Bayo’s own fingerprint works');
});

test('after too many wrong PINs, the fingerprint can’t skip the lock', async () => {
  run('UPDATE users SET pin_locked_until = ? WHERE id = ?', new Date(Date.now() + 10 * 60_000).toISOString(), adaId);
  const r = await buy(ada, phone.sign(await options(ada)));
  assert.equal(r.status, 423); assert.equal(r.data.code, 'PIN_LOCKED');
  run('UPDATE users SET pin_locked_until = NULL WHERE id = ?', adaId);
});

test('other PIN-protected actions accept it too (send money)', async () => {
  const to = (await bayo('/me')).data.user;
  const look = await ada(`/transfer/lookup?id=${encodeURIComponent(to.accountNumber || to.phone)}`);
  const w0 = wallet(adaId);
  const r = await ada('/transfer', { method: 'POST', body: { to: look.data?.customerId ?? to.accountNumber, amount: '100', pin: phone.sign(await options(ada)) } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.ok(wallet(adaId) < w0);
});
