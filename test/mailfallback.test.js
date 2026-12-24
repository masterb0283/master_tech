// Email backup: when Brevo fails, the email goes out through Resend (and Brevo is skipped for a while).
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';

Object.assign(process.env, { MAIL_PROVIDER: 'brevo', BREVO_API_KEY: 'fake-brevo', RESEND_API_KEY: 're_fake', MAIL_FROM: 'Master VTU <no-reply@mail.test>' });
const { default: config } = await import('../src/config.js');
const { sendMail, mailIsLive, _resetMailState } = await import('../src/mailer.js');

const realFetch = globalThis.fetch, realErr = console.error, realWarn = console.warn;
let calls = [], brevoMode = 'ok';
globalThis.fetch = async (url, opts) => {
  const host = new URL(url).host;
  calls.push(host);
  if (host === 'api.brevo.com') {
    if (brevoMode === 'timeout') { const e = new Error('The operation was aborted due to timeout'); e.name = 'TimeoutError'; throw e; }
    if (brevoMode === '500') return new Response('down', { status: 500 });
    return new Response('{}', { status: 201 });
  }
  if (host === 'api.resend.com') {
    assert.equal(JSON.parse(opts.body).from, config.mail.from);
    return new Response('{"id":"x"}', { status: 200 });
  }
  throw new Error('unexpected fetch ' + url);
};
console.error = () => {}; console.warn = () => {};
after(() => { globalThis.fetch = realFetch; console.error = realErr; console.warn = realWarn; });
beforeEach(() => { calls = []; brevoMode = 'ok'; _resetMailState(); config.mail.resendKey = 're_fake'; });
const msg = { to: 'a@b.test', subject: 's', text: 't', html: '<p>t</p>' };

test('Brevo working: sent through Brevo only', async () => {
  assert.deepEqual(await sendMail(msg), { delivered: true, via: 'brevo' });
  assert.deepEqual(calls, ['api.brevo.com']);
  assert.equal(mailIsLive(), true);
});

test('Brevo timing out: sent through Resend, then Brevo skipped for the next email', async () => {
  brevoMode = 'timeout';
  assert.deepEqual(await sendMail(msg), { delivered: true, via: 'resend' });
  assert.deepEqual(calls, ['api.brevo.com', 'api.resend.com']);
  calls = [];
  assert.equal((await sendMail(msg)).via, 'resend');
  assert.deepEqual(calls, ['api.resend.com']);
});

test('Brevo error with no Resend key: not delivered', async () => {
  brevoMode = '500'; config.mail.resendKey = '';
  const r = await sendMail(msg);
  assert.equal(r.delivered, false);
  assert.match(r.error, /Brevo 500/);
  assert.deepEqual(calls, ['api.brevo.com']);
});
