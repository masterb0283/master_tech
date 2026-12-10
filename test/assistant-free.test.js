// AI assistant on the free services (Gemini, Groq). The network calls to Google/Groq are replaced with fakes that
// reply in each service's streaming format, so no real key or internet access is needed.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-ai-free-'));
Object.assign(process.env, {
  VTU_PROVIDER: 'mock', CLUBKONNECT_USER_ID: '', CLUBKONNECT_API_KEY: '', WELCOME_BONUS: '1000', WELCOME_GIFT_REFERRALS: '0', PAYSTACK_SECRET_KEY: '', // tests never use the real VTU provider
  DB_FILE: path.join(tmp, 'ai.db'), DEMO_MODE: 'true', ADMIN_EMAIL: 'owner@free.test', BACKUP_KEEP: '0',
  REQUIRE_EMAIL_VERIFICATION: 'true', MAIL_PROVIDER: 'console', BREVO_API_KEY: '', RESEND_API_KEY: '',
  AI_PROVIDER: 'gemini', AI_MODEL: '', GEMINI_API_KEY: 'gem-secret-123', GROQ_API_KEY: 'groq-secret-456', ANTHROPIC_API_KEY: '',
  AI_DAILY_LIMIT: '50', AI_GUEST_LIMIT: '50',
});
const realLog = console.log, realErr = console.error;
const errLog = [];
console.log = (...a) => { if (!String(a[0]).includes('[mail]')) realLog(...a); };
console.error = (...a) => { if (String(a[0]).startsWith('[assistant]')) errLog.push(a.join(' ')); else realErr(...a); };

// Fake the outside AI services; everything else (our own server) goes to the real fetch.
const realFetch = globalThis.fetch;
const outside = [];
let reply = { status: 200, sse: [] };
let queue = [];
let busyHost = null; // this service answers 429 ("busy"); the other one uses `reply`
globalThis.fetch = async (url, opts) => {
  const u = String(url);
  if (!u.startsWith('https://generativelanguage.googleapis.com') && !u.startsWith('https://api.groq.com')) return realFetch(url, opts);
  outside.push({ url: u, opts, body: JSON.parse(opts.body) });
  const q = queue.shift(); // scripted answers, one per outside call: { status, retryAfter }
  if (q && q.status !== 200) return new Response(JSON.stringify({ error: { message: q.status === 400 ? 'API key not valid. Please pass a valid API key.' : 'rate limit' } }), { status: q.status, headers: q.retryAfter ? { 'retry-after': String(q.retryAfter) } : {} });
  if (busyHost && u.startsWith(busyHost)) return new Response(JSON.stringify({ error: { message: 'rate limit' } }), { status: 429 });
  if (reply.status !== 200) return new Response(JSON.stringify({ error: { message: 'quota' } }), { status: reply.status });
  const text = reply.sse.map(x => (typeof x === 'string' ? x : `data: ${JSON.stringify(x)}`) + '\n\n').join('');
  return new Response(new ReadableStream({ start(c) { for (let i = 0; i < text.length; i += 7) c.enqueue(new TextEncoder().encode(text.slice(i, i + 7))); c.close(); } }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
};

const { app } = await import('../server.js');
const config = (await import('../src/config.js')).default;

let server, base;
after(() => { server.close(); globalThis.fetch = realFetch; console.log = realLog; console.error = realErr; try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows */ } });

function client() {
  let cookie = '';
  return async (p, { method = 'GET', body } = {}) => {
    const res = await realFetch(base + p, {
      method,
      headers: { 'X-MT-Client': 'web', ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const text = await res.text();
    let data = null; try { data = JSON.parse(text); } catch { /* ndjson */ }
    return { status: res.status, data, text };
  };
}
const lines = r => r.text.trim().split('\n').map(l => JSON.parse(l));
const said = r => lines(r).map(l => l.text || '').join('');
const ada = client(), guest = client();

before(async () => {
  await new Promise(r => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}/api`; r(); }); });
  const s = await ada('/auth/signup', { method: 'POST', body: { name: 'Ada Okafor', email: 'ada@free.test', phone: '08061234567', password: 'Secret123!', agree: true } });
  await ada('/auth/verify', { method: 'POST', body: { code: s.data.verification.devCode } });
});

test('Gemini is the default free service with the recommended model', async () => {
  assert.equal(config.ai.provider, 'gemini');
  assert.equal(config.ai.model, 'gemini-3.5-flash-lite');
  assert.equal((await guest('/bootstrap')).data.config.assistant, true);
});

test('Gemini: request is built correctly and the streamed reply reaches the customer', async () => {
  reply = { status: 200, sse: [
    { candidates: [{ content: { role: 'model', parts: [{ text: 'Your balance is ' }] } }] },
    { candidates: [{ content: { role: 'model', parts: [{ text: '**₦1,000**.' }] }, finishReason: 'STOP' }] },
  ] };
  const r = await ada('/assistant/chat', { method: 'POST', body: { messages: [
    { role: 'user', content: 'hi' }, { role: 'assistant', content: 'Hello!' }, { role: 'user', content: 'my balance?' },
  ] } });
  assert.equal(said(r), 'Your balance is **₦1,000**.');
  assert.deepEqual(lines(r).at(-1), { done: true });
  const call = outside.at(-1);
  assert.match(call.url, /models\/gemini-3\.5-flash-lite:streamGenerateContent\?alt=sse&key=gem-secret-123$/);
  assert.deepEqual(call.body.contents.map(c => c.role), ['user', 'model', 'user'], 'assistant turns are sent as "model"');
  const sys = call.body.systemInstruction.parts[0].text;
  assert.match(sys, /Name: Ada Okafor/);
  assert.match(sys, /Wallet balance: ₦1,000/);
  assert.match(sys, /MTN \(cheapest of each size\): .*1GB Gifting ₦500/);
});

test('Gemini: a safety block ends politely; quota errors show "busy" and never leak the key', async () => {
  reply = { status: 200, sse: [{ promptFeedback: { blockReason: 'SAFETY' } }] };
  assert.match(said(await guest('/assistant/chat', { method: 'POST', body: { messages: [{ role: 'user', content: 'x' }] } })), /can’t help with that/);

  reply = { status: 429, sse: [] };
  const r = await guest('/assistant/chat', { method: 'POST', body: { messages: [{ role: 'user', content: 'hello' }] } });
  assert.match(lines(r).at(-1).error, /busy/);
  assert.doesNotMatch(r.text + errLog.join('\n'), /gem-secret-123/, 'the key never appears in replies or logs');
});

test('when the main service is busy, the other free service answers instead (customer never sees "busy")', async () => {
  busyHost = 'https://generativelanguage.googleapis.com'; // Gemini (main) is busy; Groq is the backup
  reply = { status: 200, sse: [{ choices: [{ delta: { content: 'Use the Bulk buy page.' } }] }, 'data: [DONE]'] };
  const before = outside.length;
  const r = await ada('/assistant/chat', { method: 'POST', body: { messages: [{ role: 'user', content: 'bulk' }] } });
  busyHost = null;
  assert.equal(said(r), 'Use the Bulk buy page.');
  assert.deepEqual(lines(r).at(-1), { done: true });
  const calls = outside.slice(before);
  assert.equal(calls.length, 2);
  assert.match(calls[0].url, /generativelanguage/); assert.match(calls[1].url, /api\.groq\.com/);
  assert.equal(calls[1].body.model, 'openai/gpt-oss-20b', 'the backup uses its own default model');
  assert.match(calls[1].body.messages[0].content, /\[Bulk buy\]\(#app\/bulk\)/, 'the assistant knows the Bulk buy page');
});

test('main busy + backup key refused: customer sees "busy", the chat stays on, the backup is skipped after', async () => {
  // Exactly what happened live: Gemini (main here) said 429, the backup Groq refused its key.
  queue = [{ status: 429 }, { status: 401 }];
  const r = await ada('/assistant/chat', { method: 'POST', body: { messages: [{ role: 'user', content: 'bulk' }] } });
  assert.match(lines(r).at(-1).error, /busy/, 'the main service’s "busy", not a key error');
  assert.equal((await guest('/bootstrap')).data.config.assistant, true, 'the chat is not switched off');
  // Next message: main answers; the refused backup is not even tried.
  queue = [];
  reply = { status: 200, sse: [{ candidates: [{ content: { role: 'model', parts: [{ text: 'Bulk buy is in the menu.' }] }, finishReason: 'STOP' }] }] };
  const before = outside.length;
  assert.equal(said(await ada('/assistant/chat', { method: 'POST', body: { messages: [{ role: 'user', content: 'bulk' }] } })), 'Bulk buy is in the menu.');
  assert.equal(outside.length - before, 1);
  queue = [{ status: 429 }];
  const r2 = await ada('/assistant/chat', { method: 'POST', body: { messages: [{ role: 'user', content: 'x' }] } });
  assert.match(lines(r2).at(-1).error, /busy/);
  assert.equal(outside.length - before, 2, 'the refused backup was skipped');
});

test('main busy for a few seconds: waits and asks the main service again', async () => {
  queue = [{ status: 429, retryAfter: 1 }];
  reply = { status: 200, sse: [{ candidates: [{ content: { role: 'model', parts: [{ text: 'Hello again.' }] }, finishReason: 'STOP' }] }] };
  const before = outside.length;
  const r = await ada('/assistant/chat', { method: 'POST', body: { messages: [{ role: 'user', content: 'hi' }] } });
  assert.equal(said(r), 'Hello again.');
  const calls = outside.slice(before);
  assert.equal(calls.length, 2); assert.match(calls[1].url, /generativelanguage/, 'retried the main service');
});

test('Groq: OpenAI-style streaming works too', async () => {
  config.ai.provider = 'groq'; config.ai.model = 'openai/gpt-oss-20b';
  reply = { status: 200, sse: [
    { choices: [{ delta: { role: 'assistant' } }] },
    { choices: [{ delta: { content: 'Buy data ' } }] },
    { choices: [{ delta: { content: 'here: [Buy data](#app/data)' }, finish_reason: 'stop' }] },
    'data: [DONE]',
  ] };
  const r = await guest('/assistant/chat', { method: 'POST', body: { messages: [{ role: 'user', content: 'data?' }] } });
  config.ai.provider = 'gemini'; config.ai.model = 'gemini-3.5-flash-lite';
  assert.equal(said(r), 'Buy data here: [Buy data](#app/data)');
  const call = outside.at(-1);
  assert.equal(call.url, 'https://api.groq.com/openai/v1/chat/completions');
  assert.equal(call.opts.headers.Authorization, 'Bearer groq-secret-456');
  assert.equal(call.body.stream, true);
  assert.equal(call.body.messages[0].role, 'system');
  assert.match(call.body.messages[0].content, /not signed in/);
});

test('without a key for the chosen service, the assistant stays hidden', async () => {
  config.ai.keys.gemini = '';
  assert.equal((await guest('/bootstrap')).data.config.assistant, false);
  assert.equal((await guest('/assistant/chat', { method: 'POST', body: { messages: [{ role: 'user', content: 'hi' }] } })).status, 503);
  config.ai.keys.gemini = 'gem-secret-123';
});
