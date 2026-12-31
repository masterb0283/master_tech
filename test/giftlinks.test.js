// Gift by link: paid now, claimed by a friend with their own number, refunded if never claimed.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-gift-'));
Object.assign(process.env, {
  VTU_PROVIDER: 'mock', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '', PAYSTACK_SECRET_KEY: '',
  DB_FILE: path.join(tmp, 'g.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'owner@gift.test', BACKUP_KEEP: '0',
  REQUIRE_EMAIL_VERIFICATION: 'true', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '',
  WELCOME_BONUS: '0', REFERRAL_BONUS: '0', GEMINI_API_KEY: '', GROQ_API_KEY: '', ANTHROPIC_API_KEY: '',
});
const realLog = console.log;
console.log = (...a) => { if (!String(a[0]).includes('[mail]')) realLog(...a); };
const { app } = await import('../server.js');
const { get, run, all } = await import('../src/db.js');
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
const ada = client(), bola = client();
const config = (await import('../src/config.js')).default;
const { expireGifts } = await import('../src/giftLinks.js');
const pub = client(); // the friend: not logged in
let plan;
before(async () => {
  await new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api`; r(); }); });
  for (const [c, name, email, phone] of [[ada, 'Ada Okafor', 'ada@gift.test', '08031234567'], [bola, 'Bola Ade', 'bola@gift.test', '08031234568']]) {
    const s = await c('/auth/signup', { method: 'POST', body: { name, email, phone, password: 'Secret123!', agree: true } });
    await c('/auth/verify', { method: 'POST', body: { code: s.data.verification.devCode } });
    await c('/me/pin', { method: 'POST', body: { pin: '2580' } });
  }
  await ada('/wallet/fund', { method: 'POST', body: { amount: '10000' } });
  plan = get(`SELECT * FROM plans WHERE active = 1 AND network = 'MTN' ORDER BY price_kobo LIMIT 1`);
});
const me = async c => (await c('/me')).data.user;
const tokenOf = link => link.split('/g/')[1];

test('creating a gift needs the PIN and takes the money now; the order waits as “held”', async () => {
  assert.equal((await ada('/gifts', { method: 'POST', body: { service: 'data', planId: plan.id, pin: '0000' } })).status, 401);
  const w = (await me(ada)).wallet;
  const r = await ada('/gifts', { method: 'POST', body: { service: 'data', planId: plan.id, message: 'Happy birthday <b>Tobi</b>!', pin: '2580' } });
  assert.equal(r.status, 201);
  assert.match(r.data.gift.link, /\/g\/[A-Za-z0-9_-]{20,}$/);
  assert.equal((await me(ada)).wallet, w - plan.price_kobo / 100);
  const t = get(`SELECT * FROM transactions WHERE id = (SELECT txn_id FROM gift_links WHERE id = ?)`, r.data.gift.id);
  assert.equal(t.status, 'held');
  const info = (await pub(`/gift/${tokenOf(r.data.gift.link)}`)).data.gift;
  assert.equal(info.from, 'Ada');
  // The link is a real page: its WhatsApp preview says who sent what; never indexed or cached.
  const page = await fetch(base.replace(/\/api$/, '') + '/g/' + tokenOf(r.data.gift.link));
  const html = await page.text();
  assert.match(html, /<meta property="og:title" content="🎁 Ada sent you [^"]+">/);
  assert.match(html, /og:description" content="“Happy birthday[^"]*” · Tap to receive it/);
  assert.match(html, /<meta name="robots" content="noindex">/);
  assert.equal(page.headers.get('cache-control'), 'no-store');
  assert.match(await (await fetch(base.replace(/\/api$/, '') + '/g/not-a-real-gift-token-000000')).text(), /og:title" content="🎁 A gift for you on /);
  assert.equal(info.network, 'MTN');
  assert.ok(!info.message.includes('<'), 'message is cleaned');
  assert.equal((await pub('/gift/not-a-real-token-at-all-xx')).status, 404);
});

test('the friend claims it with their number (no login); it is delivered once', async () => {
  const r = await ada('/gifts', { method: 'POST', body: { service: 'airtime', amount: '500', pin: '2580' } });
  const tk = tokenOf(r.data.gift.link);
  assert.equal((await pub(`/gift/${tk}/claim`, { method: 'POST', body: { phone: '123' } })).data.field, 'phone');
  assert.equal((await pub(`/gift/${tk}/claim`, { method: 'POST', body: { phone: '08051234567' } })).data.field, 'network');
  const c = await pub(`/gift/${tk}/claim`, { method: 'POST', body: { phone: '08051234567', network: 'Glo' } });
  assert.equal(c.status, 200);
  assert.equal(c.data.status, 'delivered');
  const t = get(`SELECT * FROM transactions WHERE id = (SELECT txn_id FROM gift_links WHERE id = ?)`, r.data.gift.id);
  assert.equal(t.status, 'success');
  assert.ok(JSON.parse(t.fields).some(([k, v]) => k === 'Phone number' && v === '08051234567'));
  assert.equal((await pub(`/gift/${tk}/claim`, { method: 'POST', body: { phone: '08051234567', network: 'Glo' } })).data.code, 'GIFT_CLAIMED');
  assert.equal((await ada('/gifts')).data.gifts.find(g => g.id === r.data.gift.id).status, 'claimed');
});

test('a refused number can try again; after 3 refusals the sender is refunded', async () => {
  const r = await ada('/gifts', { method: 'POST', body: { service: 'airtime', amount: '200', pin: '2580' } });
  const tk = tokenOf(r.data.gift.link);
  const w = (await me(ada)).wallet;
  config.mockFailureRate = 1;
  const a = await pub(`/gift/${tk}/claim`, { method: 'POST', body: { phone: '08051234567', network: 'Glo' } });
  assert.equal(a.data.code, 'GIFT_RETRY');
  assert.equal((await pub(`/gift/${tk}`)).data.gift.status, 'open');
  await pub(`/gift/${tk}/claim`, { method: 'POST', body: { phone: '08051234567', network: 'Glo' } });
  const c = await pub(`/gift/${tk}/claim`, { method: 'POST', body: { phone: '08051234567', network: 'Glo' } });
  config.mockFailureRate = 0;
  assert.equal(c.data.code, 'GIFT_GONE');
  assert.equal((await me(ada)).wallet, w + 200 * (1 - (config.fees.airtimeDiscount || 0)));
  const t = get(`SELECT * FROM transactions WHERE id = (SELECT txn_id FROM gift_links WHERE id = ?)`, r.data.gift.id);
  assert.equal(t.status, 'refunded');
});

test('the sender can cancel an open gift (refunded); others can’t touch it', async () => {
  const r = await ada('/gifts', { method: 'POST', body: { service: 'data', planId: plan.id, pin: '2580' } });
  assert.equal((await bola(`/gifts/${r.data.gift.id}`, { method: 'DELETE' })).status, 404);
  const w = (await me(ada)).wallet;
  assert.equal((await ada(`/gifts/${r.data.gift.id}`, { method: 'DELETE' })).status, 200);
  assert.equal((await me(ada)).wallet, w + plan.price_kobo / 100);
  assert.equal((await pub(`/gift/${tokenOf(r.data.gift.link)}/claim`, { method: 'POST', body: { phone: '08031234560' } })).data.code, 'GIFT_GONE');
  assert.equal((await ada(`/gifts/${r.data.gift.id}`, { method: 'DELETE' })).data.code, 'GIFT_CLOSED');
});

test('unclaimed gifts are refunded after 7 days', async () => {
  const r = await ada('/gifts', { method: 'POST', body: { service: 'data', planId: plan.id, pin: '2580' } });
  const w = (await me(ada)).wallet;
  run(`UPDATE gift_links SET expires_at = ? WHERE id = ?`, new Date(Date.now() - 1000).toISOString(), r.data.gift.id);
  assert.equal((await pub(`/gift/${tokenOf(r.data.gift.link)}`)).data.gift.status, 'expired');
  assert.equal(expireGifts(), 1);
  assert.equal(expireGifts(), 0);
  assert.equal((await me(ada)).wallet, w + plan.price_kobo / 100);
});

test('a claim interrupted by a restart is finished from the order’s own state, never left stuck', async () => {
  const old = new Date(Date.now() - 3600_000).toISOString();
  const mk = async () => (await ada('/gifts', { method: 'POST', body: { service: 'airtime', amount: '100', pin: '2580' } })).data.gift.id;
  const [a, b, c] = [await mk(), await mk(), await mk()];
  const txn = id => get('SELECT txn_id FROM gift_links WHERE id = ?', id).txn_id;
  run(`UPDATE gift_links SET status = 'claiming', claiming_at = ? WHERE id IN (?,?,?)`, old, a, b, c);
  run(`UPDATE transactions SET status = 'pending' WHERE id = ?`, txn(b));
  run(`UPDATE transactions SET status = 'failed' WHERE id = ?`, txn(c));
  expireGifts();
  const st = id => get('SELECT status FROM gift_links WHERE id = ?', id).status;
  assert.deepEqual([st(a), st(b), st(c)], ['open', 'claimed', 'refunded']);
  assert.equal((await ada('/gifts')).data.gifts.find(g => g.id === c).status, 'refunded');
});

test('gifts can’t be delivered while the owner has paused the service (they stay claimable)', async () => {
  const r = await ada('/gifts', { method: 'POST', body: { service: 'airtime', amount: '100', pin: '2580' } });
  config.services.airtime = false;
  const c = await pub(`/gift/${tokenOf(r.data.gift.link)}/claim`, { method: 'POST', body: { phone: '08051234567', network: 'Glo' } });
  config.services.airtime = true;
  assert.equal(c.data.code, 'SERVICE_OFF');
  assert.equal((await pub(`/gift/${tokenOf(r.data.gift.link)}`)).data.gift.status, 'open');
});


test('the owner refunds a gift while the network is still answering: the sender is never refunded twice', async () => {
  const boss = client();
  const s = await boss('/auth/signup', { method: 'POST', body: { name: 'Owner', email: 'owner@gift.test', phone: '08031234569', password: 'Secret123!', agree: true } });
  await boss('/auth/verify', { method: 'POST', body: { code: s.data.verification.devCode } });
  const start = await boss('/admin-auth/start', { method: 'POST', body: { password: 'Secret123!' } });
  if (start.data?.devCode) await boss('/admin-auth/confirm', { method: 'POST', body: { code: start.data.devCode } });
  for (const failRate of [1, 0]) { // the network then refuses / then delivers
    const { createGift } = await import('../src/giftLinks.js'); // straight in: the create route allows 10 a minute
    const r = { data: { gift: createGift(get('SELECT * FROM users WHERE email = ?', 'ada@gift.test'), { service: 'airtime', amount: '300' }) } };
    const gid = r.data.gift.id, txnId = get('SELECT txn_id FROM gift_links WHERE id = ?', gid).txn_id;
    const w = (await me(ada)).wallet;
    config.mockFailureRate = failRate;
    const { claimGift } = await import('../src/giftLinks.js'); // straight in: the claim route allows 10 per 10 minutes
    const claiming = claimGift(tokenOf(r.data.gift.link), { phone: '08051234567', network: 'Glo' }).catch(e => e);
    let refunded = false;
    for (let i = 0; i < 40 && !refunded; i++) {
      if (get('SELECT status FROM transactions WHERE id = ?', txnId).status === 'pending') {
        assert.equal((await boss(`/admin/transactions/${txnId}/refund`, { method: 'POST', body: {} })).status, 200); refunded = true;
      } else await new Promise(res => setTimeout(res, 10));
    }
    assert.ok(refunded, 'saw the claim in flight: ' + (await claiming)?.message);
    await claiming;
    config.mockFailureRate = 0;
    assert.equal((await me(ada)).wallet, w + 300 * (1 - (config.fees.airtimeDiscount || 0)), `refunded exactly once (network ${failRate ? 'refused' : 'delivered'})`);
    assert.equal(get('SELECT status FROM transactions WHERE id = ?', txnId).status, 'failed', 'the owner’s decision stands');
    assert.notEqual(get('SELECT status FROM gift_links WHERE id = ?', gid).status, 'open', 'it can’t be claimed or refunded again');
    expireGifts();
    assert.equal((await me(ada)).wallet, w + 300 * (1 - (config.fees.airtimeDiscount || 0)));
  }
});
