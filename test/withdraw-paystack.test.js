// Withdrawals paid through Paystack Transfers: the fee rule, who is paid at once, the balance check (never a refund just
// because the balance is low), never two transfers for one withdrawal, and Paystack's result (webhook) settling it.
// Paystack itself is faked.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-wdp-'));
Object.assign(process.env, {
  VTU_PROVIDER: 'mock', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '',
  DB_FILE: path.join(tmp, 'wdp.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'owner@wdp.test', BACKUP_KEEP: '0',
  REQUIRE_EMAIL_VERIFICATION: 'false', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '', WELCOME_BONUS: '0', REFERRAL_BONUS: '0',
  PAYSTACK_SECRET_KEY: 'sk_test_fake123', PAYSTACK_PUBLIC_KEY: 'pk_test_fake', PAYSTACK_WEBHOOK_SECRET: 'whsec_testsecret', DVA_ENABLED: 'false',
  TELEGRAM_BOT_TOKEN: '', GEMINI_API_KEY: '', GROQ_API_KEY: '', ANTHROPIC_API_KEY: '', VAPID_PUBLIC_KEY: '', VAPID_PRIVATE_KEY: '',
});
const realLog = console.log, realErr = console.error;
console.log = (...a) => { if (!/\[(mail|paystack)\]/.test(String(a[0]))) realLog(...a); };
console.error = (...a) => { if (!/^\[(paystack)\]/.test(String(a[0]))) realErr(...a); };

/* ---------- Fake Paystack ---------- */
const realFetch = globalThis.fetch;
const calls = [];
const transfers = new Map(); // reference -> transfer
let balance = 1_000_000_00;  // kobo
let mode = 'success';        // success | pending | otp | refuse | down
let approvalOn = false;      // Paystack › Approval URL: asks the app before each transfer
let approvals = 0;
const ok = data => new Response(JSON.stringify({ status: true, message: 'ok', data }));
const no = (message, status = 400) => new Response(JSON.stringify({ status: false, message }), { status });
globalThis.fetch = async (url, opts = {}) => {
  const u = new URL(String(url));
  if (u.hostname !== 'api.paystack.co') return realFetch(url, opts);
  assert.equal(opts.headers.Authorization, 'Bearer sk_test_fake123');
  const body = opts.body ? JSON.parse(opts.body) : null;
  calls.push({ method: opts.method || 'GET', path: u.pathname, body });
  if (u.pathname === '/bank') return ok([{ name: 'GTBank', code: '058', active: true }, { name: 'Opay', code: '999992', active: true }]);
  if (u.pathname === '/bank/resolve') return ok({ account_number: u.searchParams.get('account_number'), account_name: 'OKAFOR ADA CHIOMA' });
  if (u.pathname === '/balance') return ok([{ currency: 'NGN', balance }]);
  if (u.pathname === '/transferrecipient') return ok({ recipient_code: 'RCP_' + body.account_number, active: true });
  if (u.pathname === '/transfer' && opts.method === 'POST') {
    if (mode === 'down') throw new TypeError('fetch failed');
    if (mode === 'refuse') return no('Your balance is not enough to fulfil this request');
    if (transfers.has(body.reference)) return no('Duplicate Transfer Reference');
    if (approvalOn) {
      approvals++;
      const a = await realFetch(wp.approvalUrl().replace(/^https?:\/\/[^/]+/, base.replace(/\/api$/, '')), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reference: body.reference, amount: body.amount, recipient: { details: { account_number: body.recipient.replace('RCP_', ''), bank_code: '058' } } }) });
      if (a.status !== 200) return no('Transfer was rejected by your approval URL');
    }
    const t = { reference: body.reference, amount: body.amount, status: mode, transfer_code: 'TRF_' + transfers.size, session: mode === 'success' ? { id: '000013250101' + transfers.size } : null };
    transfers.set(body.reference, t);
    if (mode === 'success') balance -= body.amount;
    return ok(t);
  }
  const m = /^\/transfer\/verify\/(.+)$/.exec(u.pathname);
  if (m) { const t = transfers.get(decodeURIComponent(m[1])); return t ? ok(t) : no('Transfer not found', 404); }
  return no('not found', 404);
};

const { app } = await import('../server.js');
const { get, run } = await import('../src/db.js');
const { creditWallet } = await import('../src/ledger.js');
const { updateSettings } = await import('../src/settings.js');
const wp = await import('../src/withdrawPay.js');
let server, base, adaId;
after(() => { server.close(); globalThis.fetch = realFetch; console.log = realLog; console.error = realErr; try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows */ } });
function client() {
  let cookie = '';
  return async (p, { method = 'GET', body } = {}) => {
    const res = await realFetch(base + p, { method, headers: { 'X-MT-Client': 'web', ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const set = res.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
    let data = null; try { data = await res.json(); } catch { /* empty */ }
    return { status: res.status, data };
  };
}
const sign = (raw, t = Math.floor(Date.now() / 1000)) => `t=${t},v1=k1:${crypto.createHmac('sha512', 'whsec_testsecret').update(`${t}.${raw}`).digest('hex')}`;
const hook = async (event, data) => { const raw = JSON.stringify({ event, data }); return realFetch(base + '/webhooks/paystack', { method: 'POST', headers: { 'Content-Type': 'application/json', 'paystack-signature': sign(raw) }, body: raw }); };
const ada = client();
const wallet = () => get('SELECT wallet_kobo FROM users WHERE id = ?', adaId).wallet_kobo / 100;
const transferPosts = () => calls.filter(c => c.path === '/transfer' && c.method === 'POST').length;
const withdraw = (amount = '2000') => ada('/withdraw', { method: 'POST', body: { bankCode: '058', accountNumber: '0123456789', amount, pin: '2580' } });
const wd = ref => get('SELECT * FROM withdrawals WHERE ref = ?', ref);

before(async () => {
  await new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api`; r(); }); });
  adaId = (await ada('/auth/signup', { method: 'POST', body: { name: 'Ada Okafor', email: 'ada@wdp.test', phone: '08031234567', password: 'Secret123!', agree: true } })).data.user.id;
  await ada('/me/pin', { method: 'POST', body: { pin: '2580' } });
  creditWallet(adaId, 100_000_00, { service: 'funding', title: 'Bank transfer' });
  run('UPDATE transactions SET created_at = ? WHERE user_id = ?', new Date(Date.now() - 2 * 86400_000).toISOString(), adaId);
});

test('fee: the flat fee, or the percentage when more, capped', () => {
  assert.equal(wp.withdrawFeeKobo(2000_00), 50_00);
  assert.equal(wp.withdrawFeeKobo(20_000_00), 100_00);   // 0.5%
  assert.equal(wp.withdrawFeeKobo(100_000_00), 300_00);  // capped
});

test('automatic payouts off: the withdrawal waits for the owner, nothing is sent', async () => {
  const r = await withdraw();
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.withdrawal.status, 'pending');
  assert.equal(transferPosts(), 0);
});

test('on: a customer who never bought waits; after a purchase it is paid at once from the Paystack balance', async () => {
  updateSettings({ withdraw: { autoPay: true } }, 'test');
  const w0 = wallet();
  const r = await withdraw();
  assert.equal(r.data.withdrawal.status, 'pending');
  assert.equal(transferPosts(), 0);
  assert.match(wp.instantBlock(wd(r.data.withdrawal.ref)), /hasn’t bought/);
  assert.equal(wallet(), w0 - 2050);

  assert.equal((await ada('/purchase', { method: 'POST', body: { service: 'airtime', network: 'MTN', phone: '08031234567', amount: '500', pin: '2580' } })).status, 200);
  assert.match(wp.instantBlock(wd(r.data.withdrawal.ref)), /First withdrawal to this bank account/);
  // The owner pays the first one to this account by hand: later ones to the same account go out at once.
  assert.ok(wp.markWithdrawalPaid(wd(r.data.withdrawal.ref), 'BANKREF001', 'owner'));
  const w1 = wallet(), b0 = balance;
  const r2 = await withdraw('3000');
  assert.equal(r2.data.payout, 'paid');
  assert.equal(r2.data.withdrawal.status, 'paid');
  assert.match(r2.data.withdrawal.paidRef, /^0000132501/);
  assert.equal(wallet(), w1 - 3050, 'amount + fee taken once');
  assert.equal(b0 - balance, 3000_00, 'sent from the Paystack balance');
  const sent = calls.filter(c => c.path === '/transfer' && c.method === 'POST').at(-1).body;
  assert.deepEqual([sent.amount, sent.recipient, sent.reference], [3000_00, 'RCP_0123456789', `mtwd_${r2.data.withdrawal.ref.toLowerCase()}`]);
  assert.equal(get('SELECT status FROM transactions WHERE id = ?', wd(r2.data.withdrawal.ref).txn_id).status, 'success');
});

test('above the instant limit it waits; the owner can pay it with Paystack, and a second try never sends it twice', async () => {
  updateSettings({ withdraw: { instantMax: 5000 } }, 'test');
  const r = await withdraw('6000');
  assert.equal(r.data.withdrawal.status, 'pending');
  const w = wd(r.data.withdrawal.ref);
  assert.match(wp.instantBlock(w), /instant limit/);
  const n = transferPosts();
  assert.equal((await wp.payWithdrawal(w.id)).state, 'paid');
  assert.equal((await wp.payWithdrawal(w.id)).state, 'skip');
  assert.equal(transferPosts(), n + 1);
  // Reset by hand to "pending" (as if our record was lost): Paystack's record is found by reference, no new transfer.
  run(`UPDATE withdrawals SET status = 'pending', payout_state = NULL WHERE id = ?`, w.id);
  assert.equal((await wp.payWithdrawal(w.id)).state, 'paid');
  assert.equal(transferPosts(), n + 1);
  updateSettings({ withdraw: { instantMax: 20000 } }, 'test');
});

test('Paystack still processing: can’t be paid or rejected by hand; its webhook settles it (success, then a failure refunds)', async () => {
  mode = 'pending';
  const r = await withdraw('2500');
  assert.equal(r.data.payout, 'sent');
  const w = wd(r.data.withdrawal.ref);
  assert.equal(w.payout_state, 'sent');
  assert.throws(() => wp.assertManualAllowed(w), /Paystack is sending/);
  transfers.get(wp.transferRef(w)).status = 'success';
  assert.equal((await hook('transfer.success', { reference: wp.transferRef(w), status: 'pending' })).status, 200);
  assert.equal(wd(w.ref).status, 'paid');

  const r2 = await withdraw('2500');
  const w2 = wd(r2.data.withdrawal.ref), before = wallet();
  // A forged "failed" payload alone changes nothing: Paystack's own record still says pending.
  await hook('transfer.failed', { reference: wp.transferRef(w2), status: 'failed' });
  assert.equal(wd(w2.ref).status, 'pending');
  transfers.get(wp.transferRef(w2)).status = 'failed';
  await hook('transfer.failed', { reference: wp.transferRef(w2), status: 'failed' });
  assert.equal(wd(w2.ref).status, 'rejected');
  assert.equal(wallet(), before + 2500 + 50, 'amount and fee back');
  mode = 'success';
});

test('Paystack balance too low: nothing sent, nothing refunded, it waits for the owner', async () => {
  const keep = balance; balance = 1000_00;
  const n = transferPosts(), w0 = wallet();
  const r = await withdraw('2000');
  assert.equal(r.data.withdrawal.status, 'pending');
  assert.equal(transferPosts(), n);
  assert.equal(wallet(), w0 - 2050);
  assert.match(wd(r.data.withdrawal.ref).payout_error, /balance too low/);
  balance = keep;
  assert.equal((await wp.payWithdrawal(wd(r.data.withdrawal.ref).id)).state, 'paid');
});

test('no clear answer from Paystack: kept as sending, then the check finds it never arrived and frees it', async () => {
  mode = 'down';
  const r = await withdraw('2000');
  assert.equal(r.data.payout, 'sent');
  const w = wd(r.data.withdrawal.ref);
  run('UPDATE withdrawals SET payout_at = ? WHERE id = ?', new Date(Date.now() - 31 * 60_000).toISOString(), w.id);
  mode = 'success';
  await wp.checkPayouts();
  const after = wd(w.ref);
  assert.equal(after.status, 'pending');
  assert.equal(after.payout_state, null);
  assert.match(after.payout_error, /never received/);
  updateSettings({ withdraw: { autoPay: false } }, 'test');
});

test('transfer approval: Paystack is told yes only for a withdrawal the app is paying; anything else is blocked', async () => {
  const approve = (body, token = wp.approvalToken()) => realFetch(`${base}/webhooks/paystack-approve/${token}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await approve({ reference: 'x' }, '0'.repeat(32))).status, 404, 'wrong address');
  assert.equal((await approve({ reference: 'thief-transfer-1', amount: 5_000_000, recipient: { details: { account_number: '9999999999' } } })).status, 400, 'not ours: blocked');
  // A real withdrawal goes through with Paystack asking first
  updateSettings({ withdraw: { autoPay: true } }, 'test');
  approvalOn = true;
  const n = approvals;
  const r = await withdraw('2000');
  assert.equal(r.data.payout, 'paid', JSON.stringify(r.data));
  assert.equal(approvals, n + 1, 'Paystack asked the app');
  assert.equal(wp.lastApproval().ok, true);
  // Our reference but a different amount or account: blocked
  const w = wd(r.data.withdrawal.ref);
  run(`UPDATE withdrawals SET status = 'pending', payout_state = 'sending' WHERE id = ?`, w.id);
  assert.equal((await approve({ reference: wp.transferRef(w), amount: 9_999_00 })).status, 400, 'amount changed');
  assert.equal((await approve({ reference: wp.transferRef(w), amount: w.amount_kobo, recipient: { details: { account_number: '1111111111' } } })).status, 400, 'account changed');
  assert.equal((await approve({ data: { reference: wp.transferRef(w), amount: w.amount_kobo } })).status, 200, 'nested under data works too');
  run(`UPDATE withdrawals SET status = 'paid', payout_state = 'done' WHERE id = ?`, w.id);
  assert.equal((await approve({ reference: wp.transferRef(w), amount: w.amount_kobo })).status, 400, 'already paid: never approved again');
  // The owner's own dashboard transfer: blocked, unless allowed for a while
  assert.equal((await approve({ reference: 'owner-manual', amount: 100_00 })).status, 400);
  wp.allowManualTransfers(30, 'owner');
  assert.equal((await approve({ reference: 'owner-manual', amount: 100_00 })).status, 200);
  wp.allowManualTransfers(0, 'owner');
  assert.equal((await approve({ reference: 'owner-manual', amount: 100_00 })).status, 400);
  approvalOn = false;
  updateSettings({ withdraw: { autoPay: false } }, 'test');
});
