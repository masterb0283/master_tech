// "Haven't bought in a while" reminders: who gets one, only once per quiet spell, opt-out and the unsubscribe link.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-wb-'));
Object.assign(process.env, {
  VTU_PROVIDER: 'mock', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '', PAYSTACK_SECRET_KEY: '', // tests never use real providers
  DB_FILE: path.join(tmp, 'w.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'owner@wb.test', BACKUP_KEEP: '0',
  REQUIRE_EMAIL_VERIFICATION: 'true', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '', TELEGRAM_BOT_TOKEN: '', VAPID_PUBLIC_KEY: '', VAPID_PRIVATE_KEY: '',
  GEMINI_API_KEY: '', GROQ_API_KEY: '', ANTHROPIC_API_KEY: '',
});
const mails = [];
const realLog = console.log;
console.log = (...a) => { const s = String(a[0]); if (s.includes('[mail]')) mails.push(s); else realLog(...a); };
const { app } = await import('../server.js');
const { run, get } = await import('../src/db.js');
const { sendWinbacks } = await import('../src/winback.js');
let server, base, root;
after(() => { server.close(); console.log = realLog; try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows */ } });
function client() {
  let cookie = '';
  return async (p, { method = 'GET', body, type } = {}) => {
    const raw = !!type; // type = send body as-is with this Content-Type (e.g. an image)
    const res = await fetch((p.startsWith('http') ? '' : base) + p, { method, headers: { 'X-MT-Client': 'web', ...(body ? { 'Content-Type': type || 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) }, body: body ? (raw ? body : JSON.stringify(body)) : undefined });
    const set = res.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
    let data = null; try { data = await res.json(); } catch { /* empty */ }
    return { status: res.status, data };
  };
}
async function verifiedUser(c, name, email, phone, fund = 0) {
  const s = await c('/auth/signup', { method: 'POST', body: { name, email, phone, password: 'Secret123!', agree: true } });
  await c('/auth/verify', { method: 'POST', body: { code: s.data.verification.devCode } });
  await c('/me/pin', { method: 'POST', body: { pin: '2580' } });
  if (fund) await c('/wallet/fund', { method: 'POST', body: { amount: String(fund) } });
  return get('SELECT * FROM users WHERE email = ?', email);
}
const daysAgo = d => new Date(Date.now() - d * 86_400_000).toISOString();
const mailsTo = email => mails.filter(m => m.includes(`To: ${email}`));
const owner = client(), ada = client(), bola = client(), chidi = client();
let plan, adaU, bolaU, chidiU;
before(async () => {
  await new Promise(r => { server = app.listen(0, () => { const p = server.address().port; base = `http://127.0.0.1:${p}/api`; root = `http://127.0.0.1:${p}`; r(); }); });
  await verifiedUser(owner, 'Shop Owner', 'owner@wb.test', '08011111111');
  adaU = await verifiedUser(ada, 'Ada Okafor', 'ada@wb.test', '08031234567', 5000);
  bolaU = await verifiedUser(bola, 'Bola Ade', 'bola@wb.test', '08051234567');
  chidiU = await verifiedUser(chidi, 'Chidi Eze', 'chidi@wb.test', '08061234567');
  await client()('/auth/signup', { method: 'POST', body: { name: 'Not Verified', email: 'nv@wb.test', phone: '08071234567', password: 'Secret123!', agree: true } });
  plan = (await ada('/bootstrap')).data.catalog?.data?.MTN?.[0] || get(`SELECT id FROM plans WHERE active = 1 AND network = 'MTN' LIMIT 1`);
});

test('a quiet customer gets one reminder with their balance; recent buyers, the owner and unverified people don’t', async () => {
  assert.equal((await ada('/purchase', { method: 'POST', body: { service: 'data', planId: plan.id, phone: '08031234567', pin: '2580' } })).status, 200);
  run('UPDATE users SET created_at = ?', daysAgo(10)); // everyone signed up 10 days ago
  run(`UPDATE transactions SET created_at = ? WHERE user_id = ? AND direction = 'debit'`, daysAgo(4), adaU.id); // Ada last bought 4 days ago
  run(`UPDATE transactions SET created_at = ? WHERE user_id = ?`, daysAgo(1), chidiU.id);
  run(`UPDATE users SET created_at = ? WHERE id = ?`, daysAgo(1), chidiU.id); // Chidi joined yesterday: not yet
  mails.length = 0;
  const r = await sendWinbacks({ force: true });
  assert.equal(r.sent, 2, 'Ada and Bola');
  const toAda = mailsTo('ada@wb.test').join('\n');
  assert.match(toAda, /Subject: Ada, need data, airtime or bills today\?/);
  // Every service that is switched on is listed in the email.
  for (const re of [/Bulk SMS with your own business name/, /Social Boost/, /Virtual numbers/, /social media accounts/, /Pay bills: electricity tokens, cable TV/, /Bulk buy for many numbers/]) assert.match(toAda, re);
  assert.match(toAda, /it’s been a few days since your last purchase/);
  assert.match(toAda, /You have ₦[\d,.]+ in your wallet/);
  assert.doesNotMatch(toAda, /\d+ days since/, 'no exact day count');
  assert.match(toAda, /unsubscribe\?t=[\w-]{20,}/);
  const toBola = mailsTo('bola@wb.test').join('\n'); // signed up, never bought: the welcome kind
  assert.match(toBola, /Subject: Bola, your first top-up is one tap away/);
  assert.match(toBola, /haven’t made your first purchase yet/);
  assert.match(toBola, /Fund your wallet: \S+#app\/fund/);
  assert.doesNotMatch(toBola, /since your last purchase/);
  assert.equal(mailsTo('owner@wb.test').length + mailsTo('chidi@wb.test').length + mailsTo('nv@wb.test').length, 0);
  // Running again sends nothing: one reminder per quiet spell
  mails.length = 0;
  assert.equal((await sendWinbacks({ force: true })).sent, 0);
});

test('after buying again and going quiet again, another reminder comes', async () => {
  run('UPDATE users SET winback_at = ? WHERE id = ?', daysAgo(6), adaU.id); // reminded 6 days ago…
  assert.equal((await ada('/purchase', { method: 'POST', body: { service: 'data', planId: plan.id, phone: '08031234567', pin: '2580' } })).status, 200);
  assert.equal((await sendWinbacks({ force: true })).sent, 0, 'just bought');
  run(`UPDATE transactions SET created_at = ? WHERE user_id = ? AND direction = 'debit' AND created_at > ?`, daysAgo(3.5), adaU.id, daysAgo(1)); // …bought 3.5 days ago
  mails.length = 0;
  assert.equal((await sendWinbacks({ force: true })).sent, 1);
  assert.equal(mailsTo('ada@wb.test').length > 0, true);
});

test('customers can turn reminders off in Settings, or with the unsubscribe link', async () => {
  assert.equal((await chidi('/me/preferences', { method: 'PATCH', body: { emailReminders: false } })).data.user.emailReminders, false);
  run('UPDATE users SET created_at = ? WHERE id = ?', daysAgo(10), chidiU.id);
  run('DELETE FROM transactions WHERE user_id = ?', chidiU.id);
  assert.equal((await sendWinbacks({ force: true })).sent, 0, 'Chidi opted out');
  assert.equal((await chidi('/me/preferences', { method: 'PATCH', body: {} })).status, 400);

  const token = get('SELECT unsub_token FROM users WHERE id = ?', bolaU.id).unsub_token;
  const page = await fetch(`${root}/unsubscribe?t=${token}`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Yes, unsubscribe/);
  assert.equal(get('SELECT email_reminders FROM users WHERE id = ?', bolaU.id).email_reminders, 1, 'opening the link alone changes nothing');
  const done = await fetch(`${root}/unsubscribe?t=${token}`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'List-Unsubscribe=One-Click' });
  assert.equal(done.status, 200);
  assert.equal(get('SELECT email_reminders FROM users WHERE id = ?', bolaU.id).email_reminders, 0);
  assert.equal((await bola('/me')).data.user.emailReminders, false);
  assert.equal((await fetch(`${root}/unsubscribe?t=not-a-real-token-1234567`)).status, 404);
});

test('the owner can turn reminders off or change the days', async () => {
  assert.equal((await ada('/admin/settings', { method: 'PATCH', body: { alerts: { winback: false } } })).status, 403, 'customers can’t');
  const s = await owner('/admin-auth/start', { method: 'POST', body: { password: 'Secret123!' } });
  await owner('/admin-auth/confirm', { method: 'POST', body: { code: s.data.devCode } });
  assert.equal((await owner('/admin/settings', { method: 'PATCH', body: { alerts: { winbackDays: 0 } } })).data.field, 'alerts.winbackDays');
  assert.equal((await owner('/admin/settings', { method: 'PATCH', body: { alerts: { winback: false, winbackDays: 7 } } })).status, 200);
  run('UPDATE users SET winback_at = NULL');
  assert.equal((await sendWinbacks({ force: true })).off, true);
  const info = (await owner('/admin/settings')).data;
  assert.deepEqual([info.settings.alerts.winback, info.settings.alerts.winbackDays], [false, 7]);
  assert.equal(typeof info.info.winback.due, 'number');
});

test('if the mail service refuses (e.g. daily limit), nobody is marked as reminded, so they get it later', async () => {
  const config = (await import('../src/config.js')).default;
  const realFetch = globalThis.fetch, saved = { ...config.mail };
  config.alerts.winback = true; config.alerts.winbackDays = 3;
  run('UPDATE users SET winback_at = NULL, email_reminders = 1');
  Object.assign(config.mail, { provider: 'brevo', brevoKey: 'test-key' });
  let calls = 0;
  globalThis.fetch = async (url, opts) => String(url).includes('api.brevo.com') ? (calls++, new Response('{"message":"daily limit"}', { status: 429 })) : realFetch(url, opts);
  const realErr = console.error; console.error = () => {};
  try {
    assert.equal((await sendWinbacks({ force: true })).sent, 0);
    assert.equal(calls, 1, 'stops after the first refusal');
    assert.equal(get('SELECT COUNT(*) AS n FROM users WHERE winback_at IS NOT NULL').n, 0);
  } finally { globalThis.fetch = realFetch; Object.assign(config.mail, saved); console.error = realErr; }
  assert.ok((await sendWinbacks({ force: true })).sent > 0, 'sent once the mail service works again');
});

test('with approval on, nothing goes out by itself; the owner previews, sends or skips', async () => {
  const config = (await import('../src/config.js')).default;
  assert.equal(config.alerts.winbackApproval, true, 'approval is on by default');
  config.alerts.winback = true; config.alerts.winbackDays = 3;
  run('UPDATE users SET winback_at = NULL, email_reminders = 1');
  run('UPDATE users SET created_at = ?', daysAgo(10));
  run(`UPDATE transactions SET created_at = ?`, daysAgo(5));
  mails.length = 0;
  assert.deepEqual(await sendWinbacks(), { sent: 0, waiting: true }, 'the 10-minute timer waits for approval');
  assert.equal(mails.length, 0);

  assert.equal((await ada('/admin/reminders')).status, 403, 'customers can’t see the list');
  const list = (await owner('/admin/reminders')).data;
  const names = list.waiting.map(w => w.name).sort();
  assert.deepEqual(names, ['Ada Okafor', 'Bola Ade', 'Chidi Eze']);
  assert.ok((await owner('/admin/overview')).data.remindersWaiting >= 3);

  const ada1 = list.waiting.find(w => w.name === 'Ada Okafor');
  const pv = (await owner(`/admin/reminders/${ada1.id}/preview`)).data;
  assert.equal(pv.to, 'ada@wb.test');
  assert.match(pv.subject, /^Ada, /);
  assert.match(pv.html, /Buy now/);
  assert.equal(mails.length, 0, 'previewing sends nothing');
  assert.equal(get('SELECT winback_at FROM users WHERE id = ?', ada1.id).winback_at, null, 'previewing doesn’t mark them');

  const bola1 = list.waiting.find(w => w.name === 'Bola Ade'), chidi1 = list.waiting.find(w => w.name === 'Chidi Eze');
  assert.equal((await owner('/admin/reminders/send', { method: 'POST', body: { ids: [] } })).data.field, 'ids');
  const sent = (await owner('/admin/reminders/send', { method: 'POST', body: { ids: [ada1.id, bola1.id] } })).data;
  assert.equal(sent.sent, 2);
  assert.equal(mailsTo('ada@wb.test').length > 0 && mailsTo('bola@wb.test').length > 0, true);
  assert.equal(mailsTo('chidi@wb.test').length, 0, 'only the ones approved');
  assert.equal((await owner('/admin/reminders/send', { method: 'POST', body: { ids: [ada1.id] } })).data.sent, 0, 'never twice');

  assert.equal((await owner('/admin/reminders/skip', { method: 'POST', body: { ids: [chidi1.id] } })).data.skipped, 1);
  assert.equal(mailsTo('chidi@wb.test').length, 0, 'skipping sends nothing');
  assert.equal((await owner('/admin/reminders')).data.waiting.length, 0);
});

test('the owner can change the wording, and edit one customer’s email before approving it', async () => {
  const config = (await import('../src/config.js')).default;
  config.alerts.winback = true; config.alerts.winbackDays = 3; config.alerts.winbackApproval = true;
  run('UPDATE users SET winback_at = NULL, email_reminders = 1');
  run('UPDATE users SET created_at = ?', daysAgo(10));
  run(`UPDATE transactions SET created_at = ?`, daysAgo(5));
  const t = (await owner('/admin/reminders/templates')).data;
  assert.match(t.templates.buyer.message, /a few days/);
  assert.equal((await ada('/admin/reminders/templates')).status, 403);
  // Bad wording is refused, with the box to fix
  const badSave = await owner('/admin/reminders/templates', { method: 'PUT', body: { templates: { buyer: { subject: 'Hi', message: 'Short' }, newbie: t.templates.newbie } } });
  assert.equal(badSave.status, 400); assert.equal(badSave.data.field, 'subject');
  // Sample of the new wording, then save it
  const wording = { subject: '{Name}, we miss you at { brand }', message: 'Hello {name}, your wallet has {BALANCE}. Come back soon!' };
  const sample = (await owner('/admin/reminders/templates/preview', { method: 'POST', body: { kind: 'buyer', ...wording } })).data;
  assert.equal(sample.subject, 'Ada, we miss you at Master VTU');
  assert.match(sample.html, /your wallet has ₦1,500/);
  assert.equal((await owner('/admin/reminders/templates', { method: 'PUT', body: { templates: { ...t.templates, buyer: wording } } })).status, 200);
  const list = (await owner('/admin/reminders')).data.waiting;
  const a = list.find(w => w.name === 'Ada Okafor'), b = list.find(w => w.name === 'Bola Ade'), c = list.find(w => w.name === 'Chidi Eze');
  assert.equal(b.neverBought, true); assert.equal(a.neverBought, false);
  const pv = (await owner(`/admin/reminders/${a.id}/preview`)).data;
  assert.equal(pv.subject, 'Ada, we miss you at Master VTU', 'saved wording is used');
  assert.equal(pv.kind, 'buyer');
  // Edit for this customer only: preview, then approve and send
  const custom = { subject: 'Ada, a special hello', message: 'Hi Ada, just for you: data is cheap today.' };
  assert.match((await owner(`/admin/reminders/${a.id}/preview`, { method: 'POST', body: custom })).data.html, /just for you/);
  assert.equal((await owner('/admin/reminders/send', { method: 'POST', body: { ids: [a.id, c.id], custom } })).data.field, 'ids', 'edited wording is for one customer');
  mails.length = 0;
  assert.equal((await owner('/admin/reminders/send', { method: 'POST', body: { ids: [a.id], custom } })).data.sent, 1);
  assert.match(mailsTo('ada@wb.test').join('\n'), /Subject: Ada, a special hello[\s\S]*just for you/);
  mails.length = 0;
  assert.equal((await owner('/admin/reminders/send', { method: 'POST', body: { ids: [b.id] } })).data.sent, 1);
  assert.match(mailsTo('bola@wb.test').join('\n'), /Subject: Bola, your first top-up/, 'the other kind keeps its own wording');
  assert.equal((await owner('/admin/reminders/templates')).data.templates.buyer.subject, wording.subject, 'a one-off edit doesn’t change the saved wording');
});

test('the owner can change the poster picture, and go back to the family picture', async () => {
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(400, 7)]);
  // Before: our family illustration
  let r = await fetch(root + '/poster-picture', { redirect: 'manual' });
  assert.equal(r.status, 302); assert.equal(r.headers.get('location'), '/images/poster-family.svg');
  assert.equal((await ada('/bootstrap')).data.config.poster.picture, null, 'the app knows it is ours');
  // Only admins, only real pictures
  assert.equal((await ada('/admin/poster-picture', { method: 'PUT', body: png, type: 'image/png' })).status, 403);
  assert.equal((await owner('/admin/poster-picture', { method: 'PUT', body: Buffer.from('<svg onload=alert(1)>'.padEnd(300)), type: 'image/png' })).data.field, 'picture');
  assert.equal((await owner('/admin/poster-picture', { method: 'PUT', body: Buffer.from('x'.repeat(300)), type: 'image/svg+xml' })).data.field, 'picture');
  assert.equal((await owner('/admin/poster-picture', { method: 'PUT', body: Buffer.concat([png, Buffer.alloc(2.1 * 1024 * 1024)]), type: 'image/png' })).status, 413, 'over 2 MB');
  // Upload
  const up = await owner('/admin/poster-picture', { method: 'PUT', body: png, type: 'image/png' });
  assert.equal(up.status, 200); assert.ok(up.data.picture);
  assert.equal((await ada('/bootstrap')).data.config.poster.picture, up.data.picture, 'the app loads the new one');
  r = await fetch(root + '/poster-picture');
  assert.equal(r.status, 200); assert.equal(r.headers.get('content-type'), 'image/png');
  assert.equal(Buffer.from(await r.arrayBuffer()).length, png.length);
  // Back to ours
  assert.equal((await owner('/admin/poster-picture', { method: 'DELETE' })).data.picture, null);
  assert.equal((await fetch(root + '/poster-picture', { redirect: 'manual' })).status, 302);
});

test('signed up, never bought: reminders on day 3, 15 and 25 with their next step, then no more', async () => {
  const { remindersWaiting } = await import('../src/winback.js');
  assert.equal((await owner('/admin/settings', { method: 'PATCH', body: { alerts: { winback: true, winbackDays: 3, newbieDays: '3, 15, 25' } } })).status, 200);
  const dayo = client();
  const s = await dayo('/auth/signup', { method: 'POST', body: { name: 'Dayo Bello', email: 'dayo@wb.test', phone: '08091234567', password: 'Secret123!', agree: true } });
  await dayo('/auth/verify', { method: 'POST', body: { code: s.data.verification.devCode } }); // no PIN, no money
  const id = get(`SELECT id FROM users WHERE email = 'dayo@wb.test'`).id;
  const at = (created, reminded = null) => run('UPDATE users SET created_at = ?, winback_at = ? WHERE id = ?', daysAgo(created), reminded == null ? null : daysAgo(reminded), id);
  const send = async () => { mails.length = 0; await sendWinbacks({ force: true }); return mailsTo('dayo@wb.test').join('\n'); };

  at(2); assert.equal(await send(), '', 'day 2: not yet');
  at(3.2);
  assert.deepEqual(remindersWaiting().filter(w => w.id === id).map(w => [w.step, w.of, w.hasPin, w.funded]), [[1, 3, false, false]]);
  let m = await send();
  assert.match(m, /Your next steps/);
  assert.match(m, /\[done\] Create your account/);
  assert.match(m, /\[ \] Set your 4-digit PIN/);
  assert.match(m, /\[ \] Fund your wallet/);
  assert.match(m, /Fund your wallet: \S+#app\/fund/);
  assert.equal(await send(), '', 'one email per step');
  at(15.2, 12); // reminder 1 went out on day 3
  assert.equal(remindersWaiting().find(w => w.id === id)?.step, 2);
  await dayo('/me/pin', { method: 'POST', body: { pin: '2580' } });
  await dayo('/wallet/fund', { method: 'POST', body: { amount: '1000' } });
  m = await send();
  assert.match(m, /\[done\] Set your 4-digit PIN/);
  assert.match(m, /\[done\] Fund your wallet/);
  assert.match(m, /Make your first purchase: \S+#app\b/, 'funded: the button goes to the app, not Fund wallet');
  at(25.2, 10); // reminder 2 went out on day 15
  assert.equal(remindersWaiting().find(w => w.id === id)?.step, 3);
  assert.notEqual(await send(), '');
  at(60, 35); // reminder 3 went out on day 25: nothing more
  assert.equal(await send(), '', 'no more after the last one');
  // Found late (30 days after sign-up, never reminded): one email, not three in a row.
  at(30);
  assert.notEqual(await send(), '');
  assert.equal(await send(), '');
  // The owner can change the days; bad lists are refused.
  assert.equal((await owner('/admin/settings', { method: 'PATCH', body: { alerts: { newbieDays: '0, 100' } } })).status, 400);
  const ok = await owner('/admin/settings', { method: 'PATCH', body: { alerts: { newbieDays: '10, 2' } } });
  assert.equal(ok.status, 200);
  assert.deepEqual((await owner('/admin/reminders')).data.newbieDays, [2, 10]);
  await owner('/admin/settings', { method: 'PATCH', body: { alerts: { newbieDays: '3, 15, 25' } } });
});
