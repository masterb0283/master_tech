// WhatsApp assistant: linking, balance, buying with a tap under the daily limit, the PIN box (WhatsApp Flow) above it
// or for a new number, and the switches. No real WhatsApp messages are sent: a fake fetch records them.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-wa-'));
const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
Object.assign(process.env, {
  VTU_PROVIDER: 'mock', MOCK_FAILURE_RATE: '0', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '', PAYSTACK_SECRET_KEY: '',
  DB_FILE: path.join(tmp, 'wa.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'boss@wa.test', BACKUP_KEEP: '0',
  REQUIRE_EMAIL_VERIFICATION: 'false', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '',
  WA_TOKEN: 'test-token', WA_PHONE_ID: '111', WA_APP_SECRET: 'app-secret', WA_VERIFY_TOKEN: 'verify-me', WA_NUMBER: '2349000000000',
  WA_PIN_FLOW_ID: 'flow-1', WA_FLOW_PRIVATE_KEY: keys.privateKey.replace(/\n/g, '\\n'), WA_FLOW_KEY_PASSPHRASE: '',
});
const realLog = console.log;
console.log = (...a) => { if (!String(a[0]).includes('[mail]')) realLog(...a); };

const { app } = await import('../server.js');
const wa = await import('../src/whatsapp.js');
const { get, run } = await import('../src/db.js');
const sent = [];
wa.setWhatsappFetch(async (url, opt) => { sent.push(JSON.parse(opt.body)); return new Response('{}', { status: 200 }); });

let server, base;
before(() => new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api`; r(); }); }));
after(() => { server.close(); console.log = realLog; try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows */ } });

function client() {
  let cookie = '';
  return async (p, { method = 'GET', body } = {}) => {
    const res = await fetch(base + p, { method, headers: { 'X-MT-Client': 'web', ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    let data = null; try { data = await res.json(); } catch { /* empty */ }
    return { status: res.status, data };
  };
}
let n = 0;
const WA = '2348031230000';
const say = async (body, from = WA) => { sent.length = 0; await wa.processWebhook({ entry: [{ changes: [{ value: { contacts: [{ wa_id: from, profile: { name: 'Bola' } }], messages: [{ id: 'm' + ++n, from, type: 'text', text: { body } }] } }] }] }); return sent.slice(); };
const tap = async (id, from = WA) => { sent.length = 0; await wa.processWebhook({ entry: [{ changes: [{ value: { messages: [{ id: 'm' + ++n, from, type: 'interactive', interactive: { type: 'button_reply', button_reply: { id, title: 'x' } } }] } }] }] }); return sent.slice(); };
const textOf = m => m.text?.body || m.interactive?.body?.text || '';
const confirmId = m => m.interactive?.action?.buttons?.find(b => b.reply.id.startsWith('c:'))?.reply.id;

let bola, plan;
test('setup: a customer with a PIN and money', async () => {
  bola = client();
  assert.equal((await bola('/auth/signup', { method: 'POST', body: { name: 'Bola Ade', email: 'bola@wa.test', phone: '08031230000', password: 'Secret123!', agree: true } })).status, 201);
  assert.equal((await bola('/me/pin', { method: 'POST', body: { pin: '2580' } })).status, 200);
  assert.equal((await bola('/wallet/fund', { method: 'POST', body: { amount: '20000' } })).status, 200);
  const cat = await client()('/catalog');
  plan = cat.data.plans.filter(p => p.network === 'MTN').sort((a, b) => a.price - b.price)[0];
  assert.ok(plan);
});

test('the site tells the app WhatsApp is available', async () => {
  const r = await client()('/bootstrap');
  assert.equal(r.data.config.whatsapp.number, '2349000000000');
});

test('webhook: Meta verification needs the right token; messages need the right signature', async () => {
  const ok = await fetch(`${base}/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=42`);
  assert.equal(ok.status, 200);
  assert.equal(await ok.text(), '42');
  assert.equal((await fetch(`${base}/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=42`)).status, 403);
  const body = JSON.stringify({ entry: [] });
  assert.equal((await fetch(`${base}/webhooks/whatsapp`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': 'sha256=bad' }, body })).status, 401);
  const sig = 'sha256=' + crypto.createHmac('sha256', 'app-secret').update(body).digest('hex');
  assert.equal((await fetch(`${base}/webhooks/whatsapp`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': sig }, body })).status, 200);
});

test('an unlinked number learns how to link, and sees nothing about any account', async () => {
  const out = await say('balance');
  assert.equal(out.length, 1);
  assert.match(textOf(out[0]), /link this WhatsApp/i);
  assert.doesNotMatch(textOf(out[0]), /₦/);
});

test('linking: wrong code refused; the code from the app links it once', async () => {
  assert.match(textOf((await say('LINK 000000'))[0]), /isn’t right/);
  const r = await bola('/me/whatsapp/link', { method: 'POST' });
  assert.equal(r.status, 200);
  assert.match(r.data.url, /^https:\/\/wa\.me\/2349000000000\?text=LINK%20\d{6}$/);
  const out = await say(`LINK ${r.data.code}`);
  assert.match(textOf(out[0]), /Linked/);
  assert.equal(get('SELECT wa_id FROM wa_links WHERE user_id = (SELECT id FROM users WHERE email = ?)', 'bola@wa.test').wa_id, WA);
  assert.match(textOf((await say(`LINK ${r.data.code}`, '2348099999999'))[0]), /isn’t right/, 'the code works once');
  const st = await bola('/me/whatsapp');
  assert.equal(st.data.linked, true);
  assert.equal(st.data.dailyLimit, 5000);
  assert.ok(get(`SELECT 1 FROM notifications WHERE title = 'WhatsApp linked'`), 'the customer is told in the app');
});

test('balance, history and fund', async () => {
  assert.match(textOf((await say('balance'))[0]), /₦20,000/);
  assert.match(textOf((await say('history'))[0]), /Wallet top-up/);
  assert.ok(textOf((await say('fund'))[0]).length > 10);
});

test('buying data for your own number: price first, then one tap; a second tap does nothing', async () => {
  const out = await say(`${plan.size} MTN`);
  const m = out.find(confirmId) || out[0];
  let cid = confirmId(m);
  if (!cid) { // several plans of that size: pick the first from the list
    const row = m.interactive.action.sections[0].rows[0].id;
    sent.length = 0; await wa.processWebhook({ entry: [{ changes: [{ value: { messages: [{ id: 'm' + ++n, from: WA, type: 'interactive', interactive: { type: 'list_reply', list_reply: { id: row } } }] } }] }] });
    cid = confirmId(sent[0]);
  }
  assert.ok(cid, 'Confirm button shown');
  const before = get(`SELECT wallet_kobo FROM users WHERE email = 'bola@wa.test'`).wallet_kobo;
  const done = await tap(cid);
  assert.match(textOf(done[0]), /✅ Done/);
  assert.ok(get(`SELECT wallet_kobo FROM users WHERE email = 'bola@wa.test'`).wallet_kobo < before);
  assert.match(textOf((await tap(cid))[0]), /already confirmed/);
});

test('cancel and expiry', async () => {
  const out = await say('airtime 100');
  const cid = confirmId(out[0]);
  assert.ok(cid);
  assert.match(textOf((await tap('x:' + cid.slice(2)))[0]), /Cancelled/);
  assert.match(textOf((await tap(cid))[0]), /cancelled/);
  const out2 = await say('airtime 100');
  const cid2 = confirmId(out2[0]);
  run('UPDATE wa_orders SET expires_at = ? WHERE id = ?', new Date(Date.now() - 1000).toISOString(), cid2.slice(2));
  assert.match(textOf((await tap(cid2))[0]), /expired/);
});

test('a new number needs the PIN: the Flow opens; tapping is refused', async () => {
  const out = await say('airtime 200 08051112233');
  assert.equal(out[0].interactive.type, 'flow');
  assert.equal(out[0].interactive.action.parameters.flow_id, 'flow-1');
  const id = out[0].interactive.action.parameters.flow_token;
  assert.match(textOf((await tap('c:' + id))[0]), /needs your PIN/);
});

// Meta's side of the Flow exchange: encrypt with our public key, decrypt the reply with the flipped IV.
async function flowCall(payload) {
  const aes = crypto.randomBytes(16), iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-128-gcm', aes, iv);
  const data = Buffer.concat([c.update(JSON.stringify(payload)), c.final(), c.getAuthTag()]);
  const body = JSON.stringify({
    encrypted_aes_key: crypto.publicEncrypt({ key: keys.publicKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, aes).toString('base64'),
    initial_vector: iv.toString('base64'), encrypted_flow_data: data.toString('base64'),
  });
  const sig = 'sha256=' + crypto.createHmac('sha256', 'app-secret').update(body).digest('hex');
  const res = await fetch(`${base}/webhooks/whatsapp/flow`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': sig }, body });
  if (res.status !== 200) return { status: res.status };
  const buf = Buffer.from(await res.text(), 'base64');
  const d = crypto.createDecipheriv('aes-128-gcm', aes, Buffer.from(iv.map(b => ~b & 0xff)));
  d.setAuthTag(buf.subarray(-16));
  return { status: 200, json: JSON.parse(Buffer.concat([d.update(buf.subarray(0, -16)), d.final()]).toString()) };
}

test('the PIN box: ping, wrong PIN, then the right PIN buys it', async () => {
  assert.deepEqual((await flowCall({ action: 'ping', version: '3.0' })).json, { data: { status: 'active' } });
  const out = await say('airtime 300 08051114455');
  const id = out[0].interactive.action.parameters.flow_token;
  const wrong = await flowCall({ action: 'data_exchange', screen: 'PIN', flow_token: id, data: { pin: '1111' } });
  assert.equal(wrong.json.screen, 'PIN');
  assert.match(wrong.json.data.error_message, /Incorrect PIN/);
  sent.length = 0;
  const ok = await flowCall({ action: 'data_exchange', screen: 'PIN', flow_token: id, data: { pin: '2580' } });
  assert.equal(ok.json.screen, 'SUCCESS');
  for (let i = 0; i < 50 && !sent.length; i++) await new Promise(r => setTimeout(r, 20));
  assert.match(textOf(sent[0]), /✅ Done/);
  assert.equal(get('SELECT status FROM wa_orders WHERE id = ?', id).status, 'done');
  const again = await flowCall({ action: 'data_exchange', screen: 'PIN', flow_token: id, data: { pin: '2580' } });
  assert.match(again.json.data.error_message, /already used|expired/);
  // Now that number has been bought for, the next small order is tap-only.
  assert.ok(confirmId((await say('airtime 100 08051114455'))[0]));
});

test('above the daily tap limit the PIN is needed', async () => {
  assert.equal((await bola('/me/whatsapp', { method: 'PATCH', body: { dailyLimit: 6000 } })).status, 400);
  assert.equal((await bola('/me/whatsapp', { method: 'PATCH', body: { dailyLimit: 100 } })).status, 200);
  const out = await say('airtime 500');
  assert.equal(out[0].interactive.type, 'flow');
});

test('a bad Flow message is refused with 421; a bad signature with 401', async () => {
  const body = JSON.stringify({ encrypted_aes_key: 'xx', initial_vector: 'yy', encrypted_flow_data: 'zz' });
  const sig = 'sha256=' + crypto.createHmac('sha256', 'app-secret').update(body).digest('hex');
  assert.equal((await fetch(`${base}/webhooks/whatsapp/flow`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': sig }, body })).status, 421);
  assert.equal((await fetch(`${base}/webhooks/whatsapp/flow`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body })).status, 401);
});

test('switches: customer turns buying off; admin turns it off; unlink', async () => {
  await bola('/me/whatsapp', { method: 'PATCH', body: { buyOn: false, dailyLimit: 5000 } });
  assert.match(textOf((await say('airtime 100'))[0]), /switched off/);
  assert.match(textOf((await say('balance'))[0]), /₦/, 'balance still works');
  await bola('/me/whatsapp', { method: 'PATCH', body: { buyOn: true } });
  const config = (await import('../src/config.js')).default;
  config.whatsappBuying = false;
  assert.match(textOf((await say('airtime 100'))[0]), /switched off/);
  config.whatsappBuying = true;
  assert.equal((await bola('/me/whatsapp', { method: 'DELETE' })).data.linked, false);
  assert.match(textOf((await say('balance'))[0]), /link this WhatsApp/i);
});

test('the same message delivered twice is answered once', async () => {
  const msg = { entry: [{ changes: [{ value: { messages: [{ id: 'dup-1', from: '2348011110000', type: 'text', text: { body: 'hi' } }] } }] }] };
  sent.length = 0;
  await wa.processWebhook(msg); await wa.processWebhook(msg);
  assert.equal(sent.length, 1);
});
