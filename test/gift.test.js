// Welcome gift: locked on sign-up; unlocked (paid into the wallet once) when 3 referred friends have each bought at least ₦1,000.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-gift-'));
Object.assign(process.env, {
  VTU_PROVIDER: 'mock', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '', PAYSTACK_SECRET_KEY: '', // tests never use the real VTU provider
  DB_FILE: path.join(tmp, 'g.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'owner@g.test', BACKUP_KEEP: '0',
  REQUIRE_EMAIL_VERIFICATION: 'true', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '',
  WELCOME_BONUS: '1000', WELCOME_GIFT_REFERRALS: '3', WELCOME_GIFT_MIN_SPEND: '1000', REFERRAL_BONUS: '0',
  GEMINI_API_KEY: '', GROQ_API_KEY: '', ANTHROPIC_API_KEY: '',
});
const realLog = console.log, realErr = console.error;
console.log = (...a) => { if (!String(a[0]).includes('[mail]')) realLog(...a); };
console.error = (...a) => { if (!String(a[0]).startsWith('[purchase]')) realErr(...a); };

const { app } = await import('../server.js');
const config = (await import('../src/config.js')).default;
let server, base;
after(() => { server.close(); console.log = realLog; console.error = realErr; try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows */ } });

function client() {
  let cookie = '';
  return async (p, { method = 'GET', body } = {}) => {
    const res = await fetch(base + p, {
      method,
      headers: { 'X-MT-Client': 'web', ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    let data = null; try { data = await res.json(); } catch { /* empty */ }
    return { status: res.status, data };
  };
}
async function verifiedUser(c, name, email, phone, { fund = 0, ref } = {}) {
  const s = await c('/auth/signup', { method: 'POST', body: { name, email, phone, password: 'Secret123!', agree: true, ...(ref ? { ref } : {}) } });
  const verified = await c('/auth/verify', { method: 'POST', body: { code: s.data.verification.devCode } });
  await c('/me/pin', { method: 'POST', body: { pin: '2580' } });
  if (fund) await c('/wallet/fund', { method: 'POST', body: { amount: String(fund) } });
  return verified.data.user;
}
const me = async c => (await c('/me')).data.user;
let small, big;
const buy = (c, plan) => c('/purchase', { method: 'POST', body: { service: 'data', planId: plan.id, phone: '08031234567', pin: '2580' } });

const owner = client(), ada = client(), f1 = client(), f2 = client(), f3 = client();
before(async () => {
  await new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api`; r(); }); });
  await verifiedUser(owner, 'Shop Owner', 'owner@g.test', '08011111111');
  const adaUser = await verifiedUser(ada, 'Ada Okafor', 'ada@g.test', '08031234567');
  const ref = adaUser.referralCode;
  await verifiedUser(f1, 'Femi One', 'f1@g.test', '08031234561', { fund: 10000, ref });
  await verifiedUser(f2, 'Funmi Two', 'f2@g.test', '08031234562', { fund: 10000, ref });
  await verifiedUser(f3, 'Fola Three', 'f3@g.test', '08031234563', { fund: 10000, ref });
  const plans = (await ada('/catalog')).data.plans;
  small = plans.find(p => p.network === 'MTN' && p.size === '1GB' && p.type === 'SME'); // ₦560
  big = plans.find(p => p.network === 'MTN' && p.size === '10GB' && p.type === 'SME'); // ₦5,600
});

test('the welcome gift is locked after verification, not spendable', async () => {
  const u = await me(ada);
  assert.equal(u.wallet, 0, 'nothing in the wallet yet');
  assert.deepEqual(u.gift, { locked: true, amount: 1000, friends: 0, needed: 3, minSpend: 1000 });
  const f = await me(f1);
  assert.equal(f.wallet, 10000, 'friends’ own gifts are locked too: only what they funded');
  assert.equal(f.gift.locked, true);
});

test('it unlocks once, when 3 referred friends have each bought at least ₦1,000', async () => {
  await buy(f1, small); // ₦560: not enough yet
  assert.equal((await me(ada)).gift.friends, 0);
  config.mockFailureRate = 1; await buy(f1, big); config.mockFailureRate = 0; // failed orders don't count
  assert.equal((await me(ada)).gift.friends, 0);
  await buy(f1, small); // ₦1,120 in total
  assert.equal((await me(ada)).gift.friends, 1);
  await buy(f2, big);
  assert.equal((await me(ada)).gift.friends, 2);
  assert.equal((await me(ada)).wallet, 0, 'still locked at 2 of 3');
  await buy(f3, big);
  const u = await me(ada);
  assert.equal(u.wallet, 1000, 'gift moved into the wallet');
  assert.equal(u.gift, null);
  const h = (await ada('/transactions')).data.transactions;
  assert.equal(h.filter(t => t.title === 'Welcome gift unlocked').length, 1);
  await buy(f2, big);
  assert.equal((await me(ada)).wallet, 1000, 'never paid twice');
});

test('with 0 friends required, the gift is paid straight away on verification', async () => {
  config.fees.welcomeReferrals = 0;
  const c = client();
  await verifiedUser(c, 'Ngozi Free', 'ngozi@g.test', '08031234564');
  config.fees.welcomeReferrals = 3;
  const u = await me(c);
  assert.equal(u.wallet, 1000);
  assert.equal(u.gift, null);
});

test('referrals show each friend’s progress; bonuses missed at purchase time are paid by the background check, once', async () => {
  const { payDueReferralBonuses } = await import('../src/gift.js');
  const before = (await me(ada)).wallet;
  // REFERRAL_BONUS was 0 when these friends bought; the owner switches it on later (₦200 when a friend reaches ₦1,000).
  config.fees.referralBonus = 200; config.fees.referralMinSpend = 1000;
  try {
    const late = client();
    await verifiedUser(late, 'Kemi Late', 'kemi@g.test', '08031234565', { fund: 5000, ref: (await me(ada)).referralCode });
    await buy(late, small); // ₦560 of ₦1,000: not there yet
    const r = (await ada('/referrals')).data;
    const kemi = r.referred.find(u => u.name.startsWith('Kemi'));
    assert.deepEqual([kemi.bonusPaid, kemi.spent], [false, 560], 'progress, not "waiting for first purchase"');
    assert.equal(r.referred.find(u => u.name.startsWith('Femi')).spent, 1120);
    assert.equal(payDueReferralBonuses(), 3, 'Femi, Funmi and Fola had already bought enough');
    assert.equal((await me(ada)).wallet, before + 600);
    assert.equal(payDueReferralBonuses(), 0, 'never twice');
    const after = (await ada('/referrals')).data.referred;
    assert.deepEqual(after.filter(u => u.bonusPaid).map(u => u.spent), [undefined, undefined, undefined], 'paid friends: no spending shown');
    await buy(late, small); // now ₦1,120: paid straight away at purchase time
    assert.equal((await me(ada)).wallet, before + 800);
  } finally { config.fees.referralBonus = 0; }
});
