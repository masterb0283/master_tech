// Profile photos: only real images, small, visible to the owner and admins only, removable.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-avatar-'));
Object.assign(process.env, {
  VTU_PROVIDER: 'mock', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '', PAYSTACK_SECRET_KEY: '', // tests never use the real VTU provider
  DB_FILE: path.join(tmp, 'a.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'owner@av.test', BACKUP_KEEP: '0',
  REQUIRE_EMAIL_VERIFICATION: 'false', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '', TELEGRAM_BOT_TOKEN: '',
  GEMINI_API_KEY: '', GROQ_API_KEY: '', ANTHROPIC_API_KEY: '',
});
const realLog = console.log;
console.log = (...a) => { if (!String(a[0]).includes('[mail]')) realLog(...a); };
const { app } = await import('../server.js');
let server, base;
after(() => { server.close(); console.log = realLog; try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows */ } });

function client() {
  let cookie = '';
  return async (p, { method = 'GET', body, raw = false } = {}) => {
    const res = await fetch(base + p, { method, headers: { 'X-MT-Client': 'web', ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const set = res.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
    if (raw) return { status: res.status, type: res.headers.get('content-type'), buf: Buffer.from(await res.arrayBuffer()) };
    let data = null; try { data = await res.json(); } catch { /* empty */ }
    return { status: res.status, data };
  };
}
// A tiny real JPEG (1x1 px) plus padding inside the file so it passes the minimum size.
const JPEG = Buffer.concat([Buffer.from('/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=', 'base64'), Buffer.alloc(200)]);
const dataUrl = (mime, buf) => `data:${mime};base64,${buf.toString('base64')}`;
const owner = client(), ada = client(), bola = client();
let adaId;
before(async () => {
  await new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api`; r(); }); });
  for (const [c, name, email, phone] of [[owner, 'Shop Owner', 'owner@av.test', '08011111111'], [ada, 'Ada Okafor', 'ada@av.test', '08031234567'], [bola, 'Bola Ade', 'bola@av.test', '08051234567']]) {
    await c('/auth/signup', { method: 'POST', body: { name, email, phone, password: 'Secret123!', agree: true } });
  }
  adaId = (await ada('/me')).data.user.id;
});

test('only real, small images are accepted', async () => {
  assert.equal((await ada('/me/avatar', { method: 'POST', body: { image: 'hello' } })).data.field, 'image');
  assert.equal((await ada('/me/avatar', { method: 'POST', body: { image: dataUrl('image/png', JPEG) } })).data.field, 'image', 'PNG label on JPEG bytes');
  assert.equal((await ada('/me/avatar', { method: 'POST', body: { image: dataUrl('image/svg+xml', Buffer.from('<svg/>')) } })).data.field, 'image', 'no SVG (could carry scripts)');
  const r = await ada('/me/avatar', { method: 'POST', body: { image: dataUrl('image/jpeg', JPEG) } });
  assert.equal(r.status, 200);
  assert.match(r.data.user.avatar, new RegExp(`^/api/avatar/${adaId}\\?v=`));
});

test('the photo is visible to its owner and admins only', async () => {
  const mine = await ada(`/avatar/${adaId}`, { raw: true });
  assert.equal(mine.status, 200);
  assert.equal(mine.type, 'image/jpeg');
  assert.ok(mine.buf.equals(JPEG));
  assert.equal((await bola(`/avatar/${adaId}`, { raw: true })).status, 404, 'other customers cannot see it');
  assert.equal((await fetch(`${base}/avatar/${adaId}`, { headers: { 'X-MT-Client': 'web' } })).status, 401, 'visitors cannot see it');
  assert.equal((await owner(`/avatar/${adaId}`, { raw: true })).status, 200, 'admins can');
});

test('the photo can be removed', async () => {
  const r = await ada('/me/avatar', { method: 'DELETE' });
  assert.equal(r.data.user.avatar, null);
  assert.equal((await ada(`/avatar/${adaId}`, { raw: true })).status, 404);
});
