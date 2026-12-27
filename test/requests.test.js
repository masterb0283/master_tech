// Request money: ask a customer (by phone/email) or anyone with a link; paying needs the payer's PIN, works once,
// and can be declined or blocked. A request alone never moves money.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-req-'));
Object.assign(process.env, {
  VTU_PROVIDER: 'mock', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '', PAYSTACK_SECRET_KEY: '',
  DB_FILE: path.join(tmp, 'req.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'boss@req.test', BACKUP_KEEP: '0',
  REQUIRE_EMAIL_VERIFICATION: 'false', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '',
  WELCOME_BONUS: '0', REFERRAL_BONUS: '0',
});
const realLog = console.log;
console.log = (...a) => { if (!String(a[0]).includes('[mail]')) realLog(...a); };
const { app } = await import('../server.js');
const { get, run } = await import('../src/db.js');
let server, base;
before(() => new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}`; r(); }); }));
after(() => { server.close(); console.log = realLog; try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows */ } });

function client() {
  let cookie = '';
  return async (p, { method = 'GET', body } = {}) => {
    const res = await fetch(base + '/api' + p, { method, headers: { 'X-MT-Client': 'web', ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const set = res.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
    let data = null; try { data = await res.json(); } catch { /* empty */ }
    return { status: res.status, data };
  };
}
async function customer(name, email, phone, fund = 0) {
  const c = client();
  assert.equal((await c('/auth/signup', { method: 'POST', body: { name, email, phone, password: 'Secret123!', agree: true } })).status, 201);
  assert.equal((await c('/me/pin', { method: 'POST', body: { pin: '2580' } })).status, 200);
  if (fund) assert.equal((await c('/wallet/fund', { method: 'POST', body: { amount: String(fund) } })).status, 200);
  return c;
}
const wallet = email => get('SELECT wallet_kobo FROM users WHERE email = ?', email).wallet_kobo / 100;

let ada, bayo, chi;
test('setup', async () => {
  ada = await customer('Ada Obi', 'ada@req.test', '08031110001');
  bayo = await customer('Bayo Ade', 'bayo@req.test', '08031110002', 5000);
  chi = await customer('Chi Eze', 'chi@req.test', '08031110003', 5000);
});

test('request by phone number: the payer sees it, pays with PIN once; money moves only then', async () => {
  const r = await ada('/requests', { method: 'POST', body: { to: '08031110002', amount: '1500', note: 'For lunch' } });
  assert.equal(r.status, 201);
  assert.equal(r.data.request.to, 'Bayo A.');
  assert.equal(wallet('bayo@req.test'), 5000, 'a request alone moves no money');
  const inc = await bayo('/requests');
  assert.equal(inc.data.incoming.length, 1);
  assert.equal(inc.data.incoming[0].from, 'Ada O.');
  assert.equal(inc.data.incoming[0].note, 'For lunch');
  assert.ok(get(`SELECT 1 FROM notifications WHERE user_id = (SELECT id FROM users WHERE email = 'bayo@req.test') AND title LIKE 'Ada O. is requesting%'`), 'bell notification');
  const id = r.data.request.id;
  assert.equal((await bayo(`/requests/${id}/pay`, { method: 'POST', body: { pin: '9999' } })).status, 401, 'wrong PIN');
  assert.equal(wallet('bayo@req.test'), 5000);
  const paid = await bayo(`/requests/${id}/pay`, { method: 'POST', body: { pin: '2580' } });
  assert.equal(paid.status, 200);
  assert.equal(paid.data.request.status, 'paid');
  assert.equal(wallet('bayo@req.test'), 3500);
  assert.equal(wallet('ada@req.test'), 1500);
  assert.equal((await bayo(`/requests/${id}/pay`, { method: 'POST', body: { pin: '2580' } })).status, 409, 'paid only once');
  assert.equal(wallet('bayo@req.test'), 3500);
  const out = await ada('/requests');
  assert.equal(out.data.outgoing[0].status, 'paid');
  assert.equal(out.data.outgoing[0].paidBy, 'Bayo A.');
});

test('a stranger can’t see or pay a request meant for someone else', async () => {
  const r = await ada('/requests', { method: 'POST', body: { to: 'bayo@req.test', amount: '200' } });
  const id = r.data.request.id;
  assert.equal((await chi(`/requests/${id}`)).status, 404);
  assert.equal((await chi(`/requests/${id}/pay`, { method: 'POST', body: { pin: '2580' } })).status, 404);
  assert.equal((await ada(`/requests/${id}/pay`, { method: 'POST', body: { pin: '2580' } })).status, 400, 'not your own');
});

test('decline tells the requester; block stops further requests', async () => {
  const r = await chi('/requests', { method: 'POST', body: { to: 'bayo@req.test', amount: '300' } });
  assert.equal((await bayo(`/requests/${r.data.request.id}/decline`, { method: 'POST', body: { block: true } })).status, 200);
  assert.equal(get('SELECT status FROM money_requests WHERE id = ?', r.data.request.id).status, 'declined');
  assert.ok(get(`SELECT 1 FROM notifications WHERE user_id = (SELECT id FROM users WHERE email = 'chi@req.test') AND title LIKE 'Request declined%'`));
  const again = await chi('/requests', { method: 'POST', body: { to: 'bayo@req.test', amount: '300' } });
  assert.equal(again.status, 403);
  assert.doesNotMatch(again.data.error, /block/i, 'blocking is not revealed');
});

test('share link: anyone logged in can open and pay it once; preview page names the requester', async () => {
  const r = await ada('/requests', { method: 'POST', body: { share: true, amount: '700', note: 'Data' } });
  assert.equal(r.status, 201);
  const url = r.data.request.url;
  assert.match(url, /\/r\/[A-Za-z0-9_-]{24}$/);
  const token = url.split('/r/')[1];
  const page = await (await fetch(`${base}/r/${token}`)).text();
  assert.match(page, /Ada O\. is requesting ₦700/);
  assert.match(page, /noindex/);
  const seen = await chi(`/requests/link/${token}`);
  assert.equal(seen.data.request.amount, 700);
  assert.equal(seen.data.request.url, undefined, 'only the requester gets the link back');
  assert.equal((await chi(`/requests/${seen.data.request.id}/pay`, { method: 'POST', body: { pin: '2580' } })).status, 404, 'needs the link token');
  const before = wallet('ada@req.test');
  const paid = await chi(`/requests/${seen.data.request.id}/pay`, { method: 'POST', body: { pin: '2580', token } });
  assert.equal(paid.status, 200);
  assert.equal(wallet('ada@req.test'), before + 700);
  assert.equal((await bayo(`/requests/${seen.data.request.id}/pay`, { method: 'POST', body: { pin: '2580', token } })).status, 409, 'link is paid once');
  assert.equal((await client()(`/requests/link/${token}`)).status, 401, 'must be logged in');
});

test('limits: amount, open requests per person, expiry, cancel, and not enough money', async () => {
  assert.equal((await ada('/requests', { method: 'POST', body: { to: 'chi@req.test', amount: '10' } })).status, 400);
  assert.equal((await ada('/requests', { method: 'POST', body: { to: 'chi@req.test', amount: '9999999' } })).status, 400);
  const ids = [];
  for (let i = 0; i < 3; i++) ids.push((await ada('/requests', { method: 'POST', body: { to: 'chi@req.test', amount: '100' } })).data.request.id);
  assert.equal((await ada('/requests', { method: 'POST', body: { to: 'chi@req.test', amount: '100' } })).status, 429, 'max 3 waiting with one person');
  const c = await ada(`/requests/${ids[0]}/cancel`, { method: 'POST' });
  assert.equal(c.data.request.status, 'cancelled');
  assert.equal((await chi(`/requests/${ids[0]}/pay`, { method: 'POST', body: { pin: '2580' } })).status, 409);
  run('UPDATE money_requests SET expires_at = ? WHERE id = ?', new Date(Date.now() - 1000).toISOString(), ids[1]);
  assert.equal((await chi(`/requests/${ids[1]}/pay`, { method: 'POST', body: { pin: '2580' } })).status, 409, 'expired');
  run('UPDATE users SET wallet_kobo = 0 WHERE email = ?', 'chi@req.test');
  const poor = await chi(`/requests/${ids[2]}/pay`, { method: 'POST', body: { pin: '2580' } });
  assert.equal(poor.status, 402);
  assert.equal(get('SELECT status FROM money_requests WHERE id = ?', ids[2]).status, 'open', 'still open after a failed payment');
});

test('send money: phone or email only in messages; receipts show a masked phone, not the account number', async () => {
  const r = await bayo('/transfer/lookup', { method: 'POST', body: { to: 'nobody@req.test' } });
  assert.match(r.data.error, /phone number or email/);
  const ok = await bayo('/transfer/lookup', { method: 'POST', body: { to: 'ada@req.test' } });
  assert.deepEqual(Object.keys(ok.data), ['name']);
  const sent = await bayo('/transfer', { method: 'POST', body: { to: 'ada@req.test', amount: '100', pin: '2580' } });
  assert.equal(sent.status, 200);
  const to = sent.data.transaction.fields.find(([k]) => k === 'To')[1];
  assert.match(to, /^Ada O\. · 0803•••0001$/);
});

test('scam guards: staff-looking names can’t request; notes can’t carry links, numbers or PIN/OTP talk', async () => {
  const fake = await customer('Master VTU Support', 'fake@req.test', '08031110009');
  const r = await fake('/requests', { method: 'POST', body: { to: '08031110002', amount: '500', note: 'Fee' } });
  assert.equal(r.status, 403);
  assert.equal(r.data.code, 'NAME_NOT_ALLOWED');
  const dayo = await customer('Dayo Bello', 'dayo@req.test', '08031110010', 2000);
  for (const note of ['Pay at bit.ly/abc', 'Call 0803 111 2222', 'Send your OTP', 'Account verification fee', 'https://evil.example', 'Master VTU fee']) {
    const n = await dayo('/requests', { method: 'POST', body: { to: '08031110002', amount: '500', note } });
    assert.equal(n.status, 400, note);
    assert.equal(n.data.field, 'note', note);
  }
  assert.equal((await dayo('/requests', { method: 'POST', body: { to: '08031110002', amount: '500', note: 'For lunch on Friday' } })).status, 201);
  const t = await dayo('/transfer', { method: 'POST', body: { to: 'ada@req.test', amount: '100', note: 'Sent by mistake, call 08031112222', pin: '2580' } });
  assert.equal(t.status, 400, 'transfer notes follow the same rule');
  assert.equal(get('SELECT COUNT(*) AS n FROM money_requests WHERE from_user = (SELECT id FROM users WHERE email = ?)', 'fake@req.test').n, 0);
});

test('money links: held at once, claimed once by someone else, cancel and expiry give it back, counts in the daily limit', async () => {
  const eve = await customer('Eve Musa', 'eve@req.test', '08031110011', 3000);
  const fola = await customer('Fola Ade', 'fola@req.test', '08031110012');
  assert.equal((await eve('/cashlinks', { method: 'POST', body: { amount: '1000', pin: '9999' } })).status, 401, 'wrong PIN');
  const made = await eve('/cashlinks', { method: 'POST', body: { amount: '1000', note: 'Happy birthday', pin: '2580' } });
  assert.equal(made.status, 201, JSON.stringify(made.data));
  assert.equal(wallet('eve@req.test'), 2000, 'held from the sender at once');
  const token = made.data.link.url.split('/m/')[1];
  assert.ok(token.length >= 20);
  const page = await fetch(`${base}/m/${token}`).then(r => r.text());
  assert.match(page, /Eve M\. sent you ₦1,000/);
  assert.equal((await eve(`/cashlinks/claim/${token}`, { method: 'POST', body: {} })).status, 400, 'not your own link');
  const info = await fola(`/cashlinks/claim/${token}`);
  assert.deepEqual([info.data.link.from, info.data.link.amount, info.data.link.status], ['Eve M.', 1000, 'open']);
  const [a, b] = await Promise.all([fola(`/cashlinks/claim/${token}`, { method: 'POST', body: {} }), ada(`/cashlinks/claim/${token}`, { method: 'POST', body: {} })]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409], 'claimed once only');
  const winner = a.status === 200 ? 'fola@req.test' : 'ada@req.test';
  assert.ok(wallet(winner) >= 1000);
  assert.equal(get('SELECT status FROM transactions WHERE id = (SELECT txn_id FROM cash_links WHERE id = ?)', made.data.link.id).status, 'success');
  // cancel gives it back
  const c = await eve('/cashlinks', { method: 'POST', body: { amount: '500', pin: '2580' } });
  assert.equal(wallet('eve@req.test'), 1500);
  assert.equal((await eve(`/cashlinks/${c.data.link.id}`, { method: 'DELETE' })).status, 200);
  assert.equal(wallet('eve@req.test'), 2000);
  assert.equal((await fola(`/cashlinks/claim/${c.data.link.url.split('/m/')[1]}`, { method: 'POST', body: {} })).status, 409, 'cancelled link can’t be claimed');
  // expiry gives it back
  const x = await eve('/cashlinks', { method: 'POST', body: { amount: '300', pin: '2580' } });
  run('UPDATE cash_links SET expires_at = ? WHERE id = ?', new Date(Date.now() - 1000).toISOString(), x.data.link.id);
  const { expireCashLinks } = await import('../src/routes/transfer.js');
  assert.equal(expireCashLinks(), 1);
  assert.equal(wallet('eve@req.test'), 2000);
  assert.equal(get('SELECT status FROM transactions WHERE id = (SELECT txn_id FROM cash_links WHERE id = ?)', x.data.link.id).status, 'refunded');
  // links count towards the daily send limit (refunded ones don't)
  const { default: config } = await import('../src/config.js');
  const daily = config.transfer.daily; config.transfer.daily = 1500;
  const over = await eve('/cashlinks', { method: 'POST', body: { amount: '600', pin: '2580' } });
  config.transfer.daily = daily;
  assert.equal(over.data.code, 'DAILY_LIMIT', '₦1,000 claimed + ₦600 > ₦1,500');
});
