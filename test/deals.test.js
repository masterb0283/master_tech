// Today's Deals: admin sets them up, customers see and get them automatically, limits and profit floor hold.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-deals-'));
Object.assign(process.env, {
  VTU_PROVIDER: 'mock', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '', PAYSTACK_SECRET_KEY: '', // tests never use the real VTU provider
  DB_FILE: path.join(tmp, 'd.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'owner@dl.test', BACKUP_KEEP: '0',
  REQUIRE_EMAIL_VERIFICATION: 'false', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '', TELEGRAM_BOT_TOKEN: '', VAPID_PUBLIC_KEY: '', VAPID_PRIVATE_KEY: '',
  WELCOME_BONUS: '0', REFERRAL_BONUS: '0', GEMINI_API_KEY: '', GROQ_API_KEY: '', ANTHROPIC_API_KEY: '', AIRTIME_DISCOUNT: '0',
});
const realLog = console.log, realErr = console.error;
console.log = (...a) => { if (!String(a[0]).includes('[mail]')) realLog(...a); };
console.error = (...a) => { if (!/^\[purchase\]/.test(String(a[0]))) realErr(...a); };
const { app } = await import('../server.js');
const { run, get } = await import('../src/db.js');
const config = (await import('../src/config.js')).default;
const provider = (await import('../src/providers/index.js')).default;
provider.airtimeCashback = { MTN: 0.03, Glo: 0.08, Airtel: 0.03, '9mobile': 0.07 }; // the real ClubKonnect margins
let server, base;
after(() => { server.close(); console.log = realLog; console.error = realErr; try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows */ } });

function client() {
  const jar = {};
  return async (p, { method = 'GET', body } = {}) => {
    const cookie = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
    const res = await fetch(base + p, { method, headers: { 'X-MT-Client': 'web', ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
    for (const c of res.headers.getSetCookie?.() || []) { const [kv] = c.split(';'); const [k, v] = kv.split('='); jar[k] = v; }
    let data = null; try { data = await res.json(); } catch { /* empty */ }
    return { status: res.status, data };
  };
}
const owner = client(), ada = client(), bola = client(), guest = client();
let plan, plan2;
const inHours = h => new Date(Date.now() + h * 3600_000).toISOString();
before(async () => {
  await new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api`; r(); }); });
  for (const [c, name, email, phone] of [[owner, 'Shop Owner', 'owner@dl.test', '08011111111'], [ada, 'Ada Okafor', 'ada@dl.test', '08031234567'], [bola, 'Bola Ade', 'bola@dl.test', '08051234567']]) {
    await c('/auth/signup', { method: 'POST', body: { name, email, phone, password: 'Secret123!', agree: true } });
    await c('/me/pin', { method: 'POST', body: { pin: '2580' } });
    await c('/wallet/fund', { method: 'POST', body: { amount: '20000' } });
  }
  const plans = (await ada('/catalog')).data.plans;
  plan = plans.find(p => p.network === 'MTN' && p.size === '1GB' && p.type === 'SME'); // ₦560
  plan2 = plans.find(p => p.network === 'MTN' && p.size === '2GB' && p.type === 'SME'); // ₦1,120
  run('UPDATE plans SET cost_kobo = 50000 WHERE id = ?', plan.id); // costs ₦500 at the provider
  const s = await owner('/admin-auth/start', { method: 'POST', body: { password: 'Secret123!' } });
  await owner('/admin-auth/confirm', { method: 'POST', body: { code: s.data.devCode } });
});

test('admin only, and bad deals are refused with the field to fix', async () => {
  assert.equal((await ada('/admin/deals', { method: 'POST', body: { title: 'x', service: 'data', kind: 'fixed', value: 50, endsAt: inHours(2) } })).status, 403);
  const field = async body => (await owner('/admin/deals', { method: 'POST', body: { title: 'Deal', service: 'data', kind: 'fixed', value: 50, endsAt: inHours(2), ...body } })).data.field;
  assert.equal(await field({ service: 'lottery' }), 'service');
  assert.equal(await field({ target: 'Nokia' }), 'target');
  assert.equal(await field({ value: 0 }), 'value');
  assert.equal(await field({ kind: 'percent', value: 95 }), 'value');
  assert.equal(await field({ endsAt: '' }), 'endsAt');
  assert.equal(await field({ endsAt: inHours(-1) }), 'endsAt');
  assert.equal(await field({ title: '' }), 'title');
  assert.equal(await field({ target: 'Airtel', planId: plan.id }), 'planId', 'MTN plan on an Airtel deal');
});

test('a plan deal: shown to everyone, applied automatically, never below cost, limits hold, failures don’t count', async () => {
  const r = await owner('/admin/deals', { method: 'POST', body: { title: 'MTN 1GB evening deal', service: 'data', target: 'MTN', planId: plan.id, kind: 'fixed', value: 100, endsAt: inHours(3), maxUses: 2, perUser: 1 } });
  assert.equal(r.status, 200);
  const id = r.data.id;
  const pub = (await guest('/deals')).data.deals.find(d => d.id === id);
  assert.ok(pub.live);
  assert.deepEqual([pub.price, pub.dealPrice, pub.left], [560, 501, 2], '₦100 off is capped so the price stays at cost (₦500) + ₦1');

  const chk = await ada('/deal/check', { method: 'POST', body: { service: 'data', planId: plan.id } });
  assert.deepEqual(chk.data.deal, { id, title: 'MTN 1GB evening deal', discount: 59 });
  assert.equal((await ada('/deal/check', { method: 'POST', body: { service: 'data', planId: plan2.id } })).data.deal, null, 'other plans pay the normal price');

  assert.equal((await ada('/purchase', { method: 'POST', body: { service: 'data', planId: plan.id, phone: '08031234567', pin: '2580', promo: 'ANY' } })).data.field, 'promo', 'no stacking with promo codes');

  config.mockFailureRate = 1;
  await ada('/purchase', { method: 'POST', body: { service: 'data', planId: plan.id, phone: '08031234567', pin: '2580', dealId: id } });
  config.mockFailureRate = 0;
  const w = (await ada('/me')).data.user.wallet;
  const buy = await ada('/purchase', { method: 'POST', body: { service: 'data', planId: plan.id, phone: '08031234567', pin: '2580', dealId: id } });
  assert.equal(buy.status, 200, 'the failed order didn’t use up the deal');
  assert.equal(buy.data.transaction.total, 501);
  assert.equal((await ada('/me')).data.user.wallet, w - 501);
  assert.ok(buy.data.transaction.fields.some(([k, v]) => k === 'Deal' && /evening deal/.test(v)));

  // one per customer: Ada now pays the normal price, and is told if her screen still showed the deal
  assert.equal((await ada('/deal/check', { method: 'POST', body: { service: 'data', planId: plan.id } })).data.deal, null);
  assert.ok((await ada('/deals')).data.deals.find(d => d.id === id).usedUp);
  const gone = await ada('/purchase', { method: 'POST', body: { service: 'data', planId: plan.id, phone: '08031234567', pin: '2580', dealId: id } });
  assert.deepEqual([gone.status, gone.data.code], [409, 'DEAL_GONE']);
  const normal = await ada('/purchase', { method: 'POST', body: { service: 'data', planId: plan.id, phone: '08031234567', pin: '2580' } });
  assert.equal(normal.data.transaction.total, 560);

  // total uses: Bola takes the last one, then it disappears from the list
  assert.equal((await bola('/purchase', { method: 'POST', body: { service: 'data', planId: plan.id, phone: '08051234567', pin: '2580' } })).data.transaction.total, 501, 'applied even without dealId');
  assert.equal((await guest('/deals')).data.deals.find(d => d.id === id), undefined, 'sold out');
  const adm = (await owner('/admin/deals')).data.deals.find(d => d.id === id);
  assert.deepEqual([adm.used, adm.discountGiven], [2, 118]);
});

test('network-wide percent deal on airtime, upcoming deals, switching off, bulk pays normal price', async () => {
  const up = await owner('/admin/deals', { method: 'POST', body: { title: 'Glo night', service: 'airtime', target: 'Glo', kind: 'percent', value: 5, startsAt: inHours(2), endsAt: inHours(5) } });
  const soon = (await guest('/deals')).data.deals.find(d => d.id === up.data.id);
  assert.equal(soon.live, false, 'listed as coming soon');
  assert.equal((await ada('/deal/check', { method: 'POST', body: { service: 'airtime', network: 'Glo', amount: 1000 } })).data.deal, null, 'not started yet');

  const r = await owner('/admin/deals', { method: 'POST', body: { title: 'Airtel 3% off', service: 'airtime', target: 'Airtel', kind: 'percent', value: 3, maxDiscount: 20, endsAt: inHours(1), perUser: 0 } });
  const id = r.data.id;
  const chk = await ada('/deal/check', { method: 'POST', body: { service: 'airtime', network: 'Airtel', amount: 500 } });
  assert.equal(chk.data.deal.discount, 14, '3% of ₦500 is ₦15, capped to keep ₦1 above the ₦485 cost');
  assert.equal((await ada('/deal/check', { method: 'POST', body: { service: 'airtime', network: 'Airtel', amount: 2000 } })).data.deal.discount, 20, 'capped at ₦20');
  assert.equal((await ada('/deal/check', { method: 'POST', body: { service: 'airtime', network: 'MTN', amount: 500 } })).data.deal, null, 'other networks');
  const buy = await ada('/purchase', { method: 'POST', body: { service: 'airtime', network: 'Airtel', phone: '08021234567', amount: '500', pin: '2580' } });
  assert.equal(buy.data.transaction.total, 486);
  assert.equal((await ada('/purchase', { method: 'POST', body: { service: 'airtime', network: 'Airtel', phone: '08021234567', amount: '500', pin: '2580' } })).data.transaction.total, 486, 'no per-customer limit');

  // bulk orders pay the normal price
  const job = await ada('/bulk', { method: 'POST', body: { service: 'airtime', numbers: '08021234567\n08021234568', amount: '500', pin: '2580' } });
  assert.equal(job.status, 201);
  for (let i = 0; i < 50 && !['done', 'finished', 'completed'].includes((await ada(`/bulk/${job.data.job.id}`)).data.job.status); i++) await new Promise(r => setTimeout(r, 100));
  const bulkTxns = (await ada('/transactions')).data.transactions.filter(t => t.service === 'airtime' && t.total === 500);
  assert.equal(bulkTxns.length, 2);

  await owner(`/admin/deals/${id}/active`, { method: 'POST', body: { active: false } });
  assert.equal((await ada('/deal/check', { method: 'POST', body: { service: 'airtime', network: 'Airtel', amount: 500 } })).data.deal, null, 'switched off');
  assert.equal((await guest('/deals')).data.deals.find(d => d.id === id), undefined);
});

test('telling customers: bell notification for everyone, only once', async () => {
  const r = await owner('/admin/deals', { method: 'POST', body: { title: 'DStv weekend', service: 'cable', target: 'DStv', kind: 'fixed', value: 200, endsAt: inHours(48) } });
  const n = await owner(`/admin/deals/${r.data.id}/notify`, { method: 'POST' });
  assert.equal(n.data.sent, 3);
  const bell = (await bola('/notifications')).data;
  assert.ok(JSON.stringify(bell).includes('DStv weekend'));
  assert.equal((await owner(`/admin/deals/${r.data.id}/notify`, { method: 'POST' })).status, 409);
  assert.ok(get('SELECT notified_at FROM deals WHERE id = ?', r.data.id).notified_at);
});

test('an agent sees a deal on their own (agent) price; where it can’t lower what they pay it is shown only as the customers’ price', async () => {
  run("UPDATE users SET tier = 'agent' WHERE email = 'bola@dl.test'");
  run('UPDATE plans SET cost_kobo = 100000 WHERE id = ?', plan2.id); // ₦1,000 at the supplier; agents pay ₦1,064 (5% off ₦1,120)
  const r = await owner('/admin/deals', { method: 'POST', body: { title: 'MTN 2GB', service: 'data', target: 'MTN', planId: plan2.id, kind: 'fixed', value: 30, endsAt: inHours(3) } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const forGuest = (await guest('/deals')).data.deals.find(d => d.id === r.data.id);
  const forAgent = (await bola('/deals')).data.deals.find(d => d.id === r.data.id);
  assert.deepEqual([forGuest.price, forGuest.dealPrice], [1120, 1090]);
  assert.deepEqual([forAgent.price, forAgent.dealPrice], [1064, 1034], 'the deal is worked out on the agent price');
  run('UPDATE plans SET cost_kobo = 110000 WHERE id = ?', plan2.id); // now the agent price is already cost + ₦1
  const info = (await bola('/deals')).data.deals.find(d => d.id === r.data.id);
  assert.ok(info?.yoursLower, 'shown to the agent, marked as not lowering their price (no Deal badge or discount for them)');
  assert.deepEqual([info.price, info.dealPrice, info.yourPrice], [1120, 1101, 1101], 'customers: ₦1,120 → cost + ₦1; the agent already pays that');
  assert.ok((await guest('/deals')).data.deals.find(d => d.id === r.data.id), 'normal customers still see it');
  await owner(`/admin/deals/${r.data.id}/active`, { method: 'POST', body: { active: false } });
  run("UPDATE users SET tier = 'user' WHERE email = 'bola@dl.test'");
});

test('agent package: customers see what agents pay on a deal; the Earn page shows others pay → agents pay', async () => {
  run('UPDATE plans SET cost_kobo = 90000 WHERE id = ?', plan2.id); // ₦900 cost; customers ₦1,120, agents 5% off = ₦1,064
  const r = await owner('/admin/deals', { method: 'POST', body: { title: 'MTN 2GB small deal', service: 'data', target: 'MTN', planId: plan2.id, kind: 'fixed', value: 20, endsAt: inHours(3) } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const forGuest = (await guest('/deals')).data.deals.find(d => d.id === r.data.id);
  assert.deepEqual([forGuest.price, forGuest.dealPrice, forGuest.agentPrice], [1120, 1100, 1064], 'agents pay less than even the deal price');
  run("UPDATE users SET tier = 'agent' WHERE email = 'bola@dl.test'");
  const forAgent = (await bola('/deals')).data.deals.find(d => d.id === r.data.id);
  assert.equal(forAgent.agentPrice, undefined, 'an agent is not told to become an agent');
  run("UPDATE users SET tier = 'user' WHERE email = 'bola@dl.test'");
  await owner(`/admin/deals/${r.data.id}/active`, { method: 'POST', body: { active: false } });

  const eg = (await bola('/rewards')).data.agentExamples;
  assert.ok(Array.isArray(eg) && eg.length, 'examples listed');
  for (const x of eg) assert.ok(x.agent < x.normal, `${x.label}: agents pay less`);
  const { all } = await import('../src/db.js');
  for (const x of eg.filter(e => /data/.test(e.label))) {
    const net = x.label.split(' ')[0];
    const floor = Math.min(...all(`SELECT price_kobo, cost_kobo FROM plans WHERE network = ? AND active = 1 AND size IN ('1GB','1.0GB') AND cost_kobo IS NOT NULL`, net).map(p => p.cost_kobo + 100));
    if (Number.isFinite(floor)) assert.ok(x.agent * 100 >= Math.min(floor, x.normal * 100), `${x.label}: never below cost + ₦1`);
  }
});
