// POST /api/assistant/chat — the AI assistant. Works for visitors (store info only) and signed-in customers
// (plus their own account). The reply streams back as newline-delimited JSON:
//   {"text":"..."} … {"done":true}     or     {"error":"..."}
import { Router } from 'express';
import Anthropic from '@anthropic-ai/sdk';
import config from '../config.js';
import { optionalAuth, rateLimit } from '../security.js';
import { assistantAvailable, streamReply, aiKeyProblem } from '../assistant.js';
import { HttpError, bad } from '../util.js';

const router = Router();
const MAX_TURNS = 16;           // earlier messages are dropped; the account snapshot is always fresh anyway
const MAX_USER_CHARS = 1000;
const MAX_ASSISTANT_CHARS = 4000;

// Visitors: limited per IP (per minute and per hour). Customers: per account per day.
const guestLimit = rateLimit({ name: 'ai-guest', windowMs: 60 * 60_000, max: config.ai.guestHourlyLimit });
const burstLimit = rateLimit({ name: 'ai-burst', windowMs: 60_000, max: 12 });
const daily = new Map(); // userId -> { day, count }
setInterval(() => { const d = today(); for (const [k, v] of daily) if (v.day !== d) daily.delete(k); }, 3600_000).unref();
function today() { return new Date().toISOString().slice(0, 10); }
function useDailyQuota(userId) {
  const d = today();
  let q = daily.get(userId);
  if (!q || q.day !== d) { q = { day: d, count: 0 }; daily.set(userId, q); }
  if (q.count >= config.ai.dailyLimit) return false;
  q.count++;
  return true;
}

/** Accepts only well-formed text turns that alternate user/assistant and end with the customer's question. */
function cleanHistory(raw) {
  if (!Array.isArray(raw) || !raw.length) throw bad('Type a message.', 'message');
  let msgs = raw.slice(-MAX_TURNS).map(m => ({ role: m?.role === 'assistant' ? 'assistant' : 'user', content: String(m?.content ?? '').trim() }));
  while (msgs.length && msgs[0].role !== 'user') msgs.shift();
  const out = [];
  for (const m of msgs) {
    if (!m.content) continue;
    const limit = m.role === 'user' ? MAX_USER_CHARS : MAX_ASSISTANT_CHARS;
    const content = m.content.slice(0, limit);
    if (out.length && out[out.length - 1].role === m.role) out[out.length - 1].content += '\n\n' + content;
    else out.push({ role: m.role, content });
  }
  const last = out[out.length - 1];
  if (!last || last.role !== 'user') throw bad('Type a message.', 'message');
  if (raw[raw.length - 1]?.content?.length > MAX_USER_CHARS) throw bad(`Keep messages under ${MAX_USER_CHARS} characters.`, 'message');
  return out;
}

// Per-IP limits apply to visitors only: many Nigerian mobile users share one IP, and customers have their own daily quota.
const visitorLimits = (req, res, next) => (req.user ? next() : burstLimit(req, res, err => (err ? next(err) : guestLimit(req, res, next))));

router.post('/assistant/chat', optionalAuth, visitorLimits, async (req, res) => {
  if (!assistantAvailable()) throw new HttpError(503, 'The assistant is not available right now.', { code: 'ASSISTANT_OFF' });
  const history = cleanHistory(req.body?.messages);
  if (req.user && req.user.status !== 'active') throw new HttpError(403, 'Your account is suspended. Please contact support.');
  if (req.user && !useDailyQuota(req.user.id)) {
    throw new HttpError(429, 'You’ve reached today’s limit for the assistant. Please contact support on WhatsApp if you need more help.', { code: 'RATE_LIMIT' });
  }

  res.status(200).set({ 'Content-Type': 'application/x-ndjson; charset=utf-8', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  const send = obj => { if (!res.writableEnded) res.write(JSON.stringify(obj) + '\n'); };
  const ctrl = new AbortController();
  res.on('close', () => { if (!res.writableFinished) ctrl.abort(); }); // customer closed the chat mid-reply

  let wrote = false;
  try {
    const { refused } = await streamReply({ user: req.user, history, signal: ctrl.signal, onText: t => { wrote = true; send({ text: t }); } });
    if (refused) send({ text: (wrote ? '\n\n' : '') + 'Sorry, I can’t help with that. I can help with data, airtime, bills, your wallet and selling airtime, or you can reach our support team on WhatsApp.' });
    send({ done: true });
  } catch (err) {
    if (ctrl.signal.aborted || err instanceof Anthropic.APIUserAbortError || err?.name === 'AbortError') return res.end();
    let message = 'The assistant is having trouble right now. Please try again, or contact support on WhatsApp.';
    const status = err?.status;
    // Never log the raw error object: some services put the API key in the request URL.
    const detail = String(err?.message || err).replace(/key=[^&\s"]+/g, 'key=…');
    if (status === 429) { message = 'The assistant is busy right now. Please try again in a minute.'; console.error(`[assistant] ${config.ai.provider} rate limit or quota reached (429).`); }
    else if ((status === 400 && /API[_ ]?KEY/i.test(detail)) || status === 401 || status === 403) {
      console.error(`[assistant] the ${config.ai.provider} API key was rejected: check ${config.ai.keyName}. The chat is paused for 15 minutes, then tries again.`);
      Object.assign(aiKeyProblem, { rejected: true, at: new Date().toISOString(), message: detail.slice(0, 200) }); // hide the chat button
      message = 'The assistant is unavailable right now. Please contact support on WhatsApp.';
    }
    else if (status === 404) console.error(`[assistant] model "${config.ai.model}" was not found on ${config.ai.provider}: check AI_MODEL.`);
    else console.error('[assistant]', detail);
    send({ error: message });
  }
  res.end();
});

export default router;
