// WhatsApp assistant (Meta WhatsApp Business Platform, Cloud API): customers check their wallet and buy data or airtime
// by chatting, without opening the app.
//
// Safety:
//   - Nothing about an account is shown to a WhatsApp number until the customer links it with a code made in the app
//     (Profile › WhatsApp). One WhatsApp number per account.
//   - Every purchase is shown first with its price, and waits for a tap on "Confirm" (single use, 10 minutes).
//   - Up to the customer's daily limit (max config.whatsapp.confirmLimit, ₦5,000) a tap is enough. Above it, or for a
//     number they have never bought for, the transaction PIN is needed: it is typed in a WhatsApp Flow (a secure form),
//     sent encrypted to this server and never kept in the chat. Wrong PINs lock purchases just like in the app.
//   - Customers can switch WhatsApp buying off or unlink in Profile; the owner can switch it off for everyone in Admin.
import crypto from 'node:crypto';
import config from './config.js';
import { all, get, run, tx } from './db.js';
import { getUser, publicTxn } from './ledger.js';
import { HttpError, maskPhone, newId, normalizePhone, isPhone, now, toNaira } from './util.js';
import { NETWORKS } from './catalog.js';
import { networkOf } from './bulk.js';
import { isVerified } from './security.js';
import { inbox } from './inbox.js';

const LINK_TTL_MIN = 10, ORDER_TTL_MIN = 10, MAX_LINK_TRIES = 5;
const N = k => `₦${(k / 100).toLocaleString('en-NG', { maximumFractionDigits: 2 })}`;
const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');

export const whatsappReady = () => !!(config.whatsapp.token && config.whatsapp.phoneId && config.whatsapp.appSecret && config.whatsapp.verifyToken);
export const whatsappPinReady = () => !!(config.whatsapp.flowId && config.whatsapp.flowKey);
/** Buying in WhatsApp is on (keys set, and not switched off in Admin › Store switches). */
const buyingOn = () => whatsappReady() && config.whatsappBuying !== false;

/* ---------------- Sending (Graph API) ---------------- */
let fetcher = (...a) => fetch(...a), fake = false;
export const setWhatsappFetch = fn => { fake = !!fn; fetcher = fn || ((...a) => fetch(...a)); };
async function send(to, payload) {
  if (process.env.NODE_TEST_CONTEXT && !fake) throw new Error('Blocked: tests must never call the real WhatsApp API.');
  const res = await fetcher(`${config.whatsapp.graph}/${encodeURIComponent(config.whatsapp.phoneId)}/messages`, {
    method: 'POST', signal: AbortSignal.timeout(20_000),
    headers: { Authorization: `Bearer ${config.whatsapp.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', recipient_type: 'individual', to, ...payload }),
  });
  if (!res.ok) console.error('[whatsapp] send failed', res.status, (await res.text().catch(() => '')).slice(0, 200));
  return res.ok;
}
const text = (to, body) => send(to, { type: 'text', text: { body: body.slice(0, 4000), preview_url: false } });
const buttons = (to, body, list) => send(to, { type: 'interactive', interactive: { type: 'button', body: { text: body.slice(0, 1024) },
  action: { buttons: list.slice(0, 3).map(([id, title]) => ({ type: 'reply', reply: { id, title: title.slice(0, 20) } })) } } });
const listMsg = (to, body, button, rows) => send(to, { type: 'interactive', interactive: { type: 'list', body: { text: body.slice(0, 1024) },
  action: { button: button.slice(0, 20), sections: [{ title: 'Choose', rows: rows.slice(0, 10).map(([id, title, description]) => ({ id, title: title.slice(0, 24), ...(description ? { description: description.slice(0, 72) } : {}) })) }] } } });
const pinFlow = (to, body, flowToken, summary) => send(to, { type: 'interactive', interactive: { type: 'flow', body: { text: body.slice(0, 1024) },
  action: { name: 'flow', parameters: { flow_message_version: '3', flow_token: flowToken, flow_id: config.whatsapp.flowId, flow_cta: 'Enter PIN', flow_action: 'navigate',
    flow_action_payload: { screen: 'PIN', data: { summary: summary.slice(0, 300) } } } } } });

/* ---------------- Linking ---------------- */
/** A one-time code the customer sends from WhatsApp ("LINK 123456") to link it. */
export function createLinkCode(userId) {
  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
  tx(() => {
    run('DELETE FROM wa_link_codes WHERE user_id = ? OR expires_at < ?', userId, now());
    run('INSERT INTO wa_link_codes (code_hash, user_id, expires_at) VALUES (?,?,?)', sha(code), userId, new Date(Date.now() + LINK_TTL_MIN * 60_000).toISOString());
  });
  const msg = `LINK ${code}`;
  return { code, expiresIn: LINK_TTL_MIN, message: msg, url: config.whatsapp.number ? `https://wa.me/${config.whatsapp.number}?text=${encodeURIComponent(msg)}` : null };
}
export function linkStatus(userId) {
  const l = get('SELECT * FROM wa_links WHERE user_id = ?', userId);
  return {
    available: whatsappReady(), buying: buyingOn(), number: config.whatsapp.number || null, maxLimit: config.whatsapp.confirmLimit,
    linked: !!l, ...(l ? { wa: maskWa(l.wa_id), buyOn: !!l.buy_on, dailyLimit: Math.min(l.daily_limit_kobo, config.whatsapp.confirmLimit * 100) / 100, linkedAt: l.linked_at } : {}),
  };
}
export function updateLink(userId, { buyOn, dailyLimit } = {}) {
  const l = get('SELECT * FROM wa_links WHERE user_id = ?', userId);
  if (!l) throw new HttpError(404, 'WhatsApp is not linked.');
  if (buyOn !== undefined) run('UPDATE wa_links SET buy_on = ? WHERE user_id = ?', buyOn ? 1 : 0, userId);
  if (dailyLimit !== undefined) {
    const v = Number(dailyLimit);
    if (!Number.isFinite(v) || v < 0 || v > config.whatsapp.confirmLimit) throw new HttpError(400, `Enter an amount from ₦0 to ₦${config.whatsapp.confirmLimit.toLocaleString()}.`, { field: 'dailyLimit' });
    run('UPDATE wa_links SET daily_limit_kobo = ? WHERE user_id = ?', Math.round(v * 100), userId);
  }
  return linkStatus(userId);
}
export function unlink(userId) {
  run('DELETE FROM wa_links WHERE user_id = ?', userId);
  run(`UPDATE wa_orders SET status = 'cancelled' WHERE user_id = ? AND status = 'open'`, userId);
}
const maskWa = w => (w.length > 7 ? `+${w.slice(0, 6)}•••${w.slice(-4)}` : w);

/* ---------------- Plans and orders ---------------- */
const sizeKey = s => { const m = /(\d+(?:\.\d+)?)\s*(gb|mb|tb)/i.exec(String(s || '')); if (!m) return null; const n = Number(m[1]); return Math.round(m[2].toLowerCase() === 'gb' ? n * 1024 : m[2].toLowerCase() === 'tb' ? n * 1024 * 1024 : n); };
const NET_WORDS = { mtn: 'MTN', airtel: 'Airtel', glo: 'Glo', '9mobile': '9mobile', etisalat: '9mobile', '9mob': '9mobile' };
const netIn = t => { for (const [w, n] of Object.entries(NET_WORDS)) if (new RegExp(`\\b${w}\\b`, 'i').test(t)) return n; return null; };
const phoneIn = t => { const m = /(?:\+?234|0)[789][01]\d{8}/.exec(t.replace(/[\s-]/g, '')); return m ? normalizePhone(m[0]) : null; };

async function catalog(user) { const { publicCatalog } = await import('./routes/public.js'); return publicCatalog(user).plans; }
async function plansFor(user, network, size) {
  const want = size ? sizeKey(size) : null;
  return (await catalog(user)).filter(p => p.network === network && (!want || sizeKey(p.size) === want)).sort((a, b) => a.price - b.price);
}
const lagosDayStart = () => { const d = new Date(Date.now() + 3600_000); d.setUTCHours(0, 0, 0, 0); return new Date(d.getTime() - 3600_000).toISOString(); };
const tapSpentToday = userId => get(`SELECT COALESCE(SUM(amount_kobo), 0) AS s FROM wa_orders WHERE user_id = ? AND mode = 'tap' AND status IN ('processing','done') AND created_at >= ?`, userId, lagosDayStart()).s;
const knownNumber = (user, phone) => phone === user.phone || !!get(`SELECT 1 FROM transactions WHERE user_id = ? AND status = 'success' AND direction = 'debit' AND fields LIKE ? LIMIT 1`, user.id, `%"${phone}"%`);

/** Shows the order with its price and asks for Confirm (or the PIN). b is the same body the app sends to /purchase. */
async function offer(waId, user, link, b) {
  if (!user.pin_hash) return text(waId, 'Set your transaction PIN in the app first (Profile › Transaction PIN). Then you can buy here.');
  const { builders } = await import('./routes/services.js');
  let order;
  try { order = await builders[b.service](b, user); } catch (err) { return text(waId, `❌ ${err.message}`); }
  const total = order.amountKobo + order.feeKobo;
  const limit = Math.min(link.daily_limit_kobo, config.whatsapp.confirmLimit * 100);
  const tapOk = knownNumber(user, b.phone) && tapSpentToday(user.id) + total <= limit;
  if (!tapOk && !whatsappPinReady()) return text(waId, `This purchase needs your PIN${knownNumber(user, b.phone) ? ' (it’s above your WhatsApp daily limit)' : ' (it’s for a new number)'}. Please buy it in the app: ${config.publicUrl}/#app`);
  const id = newId('w');
  run(`INSERT INTO wa_orders (id, user_id, wa_id, body, title, amount_kobo, mode, created_at, expires_at) VALUES (?,?,?,?,?,?,?,?,?)`,
    id, user.id, waId, JSON.stringify(b), order.title, total, tapOk ? 'tap' : 'pin', now(), new Date(Date.now() + ORDER_TTL_MIN * 60_000).toISOString());
  const lines = [`*${order.title}*`, `To: ${maskPhone(b.phone)}${b.phone === user.phone ? ' (you)' : ''}`, `Price: *${N(total)}*`, `Wallet: ${N(user.wallet_kobo)}`];
  if (user.wallet_kobo < total) lines.push('', `⚠️ Your wallet is ${N(total - user.wallet_kobo)} short. Fund it first (send *fund*).`);
  if (tapOk) return buttons(waId, lines.join('\n'), [[`c:${id}`, '✅ Confirm'], [`x:${id}`, '❌ Cancel']]);
  lines.push('', knownNumber(user, b.phone) ? 'This is above your WhatsApp daily limit, so your PIN is needed.' : 'This is a new number, so your PIN is needed.');
  return pinFlow(waId, lines.join('\n'), id, `${order.title} to ${maskPhone(b.phone)} · ${N(total)}`);
}

/** Runs a confirmed order once (Confirm tap, or a correct PIN in the Flow). */
async function fulfil(orderId, waId, { viaPin = false } = {}) {
  const o = get('SELECT * FROM wa_orders WHERE id = ?', orderId);
  if (!o || o.wa_id !== waId) return text(waId, 'That order wasn’t found. Start again: send *menu*.');
  if (o.mode === 'pin' && !viaPin) return text(waId, 'This order needs your PIN. Tap *Enter PIN* on the message above.');
  // Single use: only one Confirm can move it from open to processing, and only before it expires.
  if (!run(`UPDATE wa_orders SET status = 'processing' WHERE id = ? AND status = 'open' AND expires_at > ?`, orderId, now()).changes) {
    return text(waId, o.status === 'open' ? '⌛ This order expired. Send it again to get a fresh price.' : o.status === 'cancelled' ? 'This order was cancelled.' : 'This order was already confirmed.');
  }
  const user = getUser(o.user_id);
  const link = get('SELECT * FROM wa_links WHERE user_id = ? AND wa_id = ?', o.user_id, waId);
  const stop = !user || user.status !== 'active' || !link || !link.buy_on || !buyingOn();
  // A tap-only order is re-checked against today's limit at the moment of buying (two open offers can't both slip under it).
  const overLimit = o.mode === 'tap' && tapSpentToday(o.user_id) > Math.min(link?.daily_limit_kobo ?? 0, config.whatsapp.confirmLimit * 100);
  if (stop || overLimit) {
    run(`UPDATE wa_orders SET status = 'cancelled' WHERE id = ?`, orderId);
    return text(waId, overLimit ? 'This would go over your WhatsApp daily limit, so it wasn’t bought. Send it again to use your PIN.' : 'WhatsApp buying is switched off for this account right now.');
  }
  const { performPurchase } = await import('./routes/services.js');
  let r;
  try { r = await performPurchase(user, JSON.parse(o.body), { pinChecked: true }); }
  catch (err) {
    run(`UPDATE wa_orders SET status = 'failed' WHERE id = ?`, orderId);
    if (err.code === 'INSUFFICIENT') return text(waId, `❌ Not enough money in your wallet (${N(getUser(o.user_id).wallet_kobo)}). Send *fund* to see how to top up.`);
    return text(waId, `❌ ${err.message}`);
  }
  const t = r.body.transaction;
  run(`UPDATE wa_orders SET status = ?, ref = ? WHERE id = ?`, r.status === 502 ? 'failed' : 'done', t?.ref || null, orderId);
  const bal = N(getUser(o.user_id).wallet_kobo);
  if (r.status === 200) return text(waId, `✅ Done: *${t.title}*\n${N(Math.round(t.total * 100))} · Ref ${t.ref}\nWallet: ${bal}`);
  if (r.status === 202) return text(waId, `⏳ *${t.title}* is processing. We’ll confirm it shortly; if it doesn’t go through, the money comes back to your wallet.\nRef ${t.ref}`);
  return text(waId, `❌ ${r.body.error || 'This order couldn’t be completed.'}\nRef ${t?.ref || '-'} · Wallet: ${bal}`);
}

/* ---------------- Incoming messages ---------------- */
const setState = (waId, state) => (state ? run(`INSERT INTO wa_state (wa_id, state, updated_at) VALUES (?,?,?) ON CONFLICT(wa_id) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at`, waId, JSON.stringify(state), now()) : run('DELETE FROM wa_state WHERE wa_id = ?', waId));
const getState = waId => { const r = get('SELECT * FROM wa_state WHERE wa_id = ? AND updated_at > ?', waId, new Date(Date.now() - 15 * 60_000).toISOString()); try { return r ? JSON.parse(r.state) : null; } catch { return null; } };
const menu = (waId, name) => buttons(waId, `Hi${name ? ' ' + name : ''} 👋 What would you like to do?\n\nYou can also type, e.g.\n• *1GB MTN 08031234567*\n• *airtime 500 08031234567*\n• *balance* · *history* · *fund*`,
  [['m:data', '📶 Buy data'], ['m:airtime', '📞 Buy airtime'], ['m:balance', '💰 Balance']]);

function tooMany(waId) { // at most 30 messages in 10 minutes from one WhatsApp number
  const since = new Date(Date.now() - 10 * 60_000).toISOString();
  run('DELETE FROM wa_tries WHERE at < ?', new Date(Date.now() - 3600_000).toISOString());
  run('INSERT INTO wa_tries (wa_id, at) VALUES (?,?)', waId, now());
  return get('SELECT COUNT(*) AS n FROM wa_tries WHERE wa_id = ? AND at >= ?', waId, since).n > 30;
}

async function tryLink(waId, code) {
  const since = new Date(Date.now() - 3600_000).toISOString();
  if (get(`SELECT COUNT(*) AS n FROM wa_tries WHERE wa_id = ? AND at >= ?`, 'link:' + waId, since).n >= MAX_LINK_TRIES) return text(waId, 'Too many wrong codes. Try again in an hour.');
  const row = get('SELECT * FROM wa_link_codes WHERE code_hash = ? AND expires_at > ?', sha(code), now());
  if (!row) { run('INSERT INTO wa_tries (wa_id, at) VALUES (?,?)', 'link:' + waId, now()); return text(waId, 'That code isn’t right or has expired. In the app, open Profile › WhatsApp to get a new one.'); }
  const user = getUser(row.user_id);
  if (!user || user.status !== 'active') return text(waId, 'This account can’t be linked. Please contact support.');
  tx(() => {
    run('DELETE FROM wa_link_codes WHERE user_id = ?', user.id);
    run('DELETE FROM wa_links WHERE wa_id = ? OR user_id = ?', waId, user.id); // one WhatsApp per account, one account per WhatsApp
    run('INSERT INTO wa_links (user_id, wa_id, linked_at, daily_limit_kobo) VALUES (?,?,?,?)', user.id, waId, now(), config.whatsapp.confirmLimit * 100);
  });
  inbox(user.id, { title: 'WhatsApp linked', body: `${maskWa(waId)} can now check your wallet and buy with your approval. Not you? Unlink it in Profile › WhatsApp.`, link: 'app/profile', kind: 'newDevice' });
  await text(waId, `✅ Linked to ${user.name}'s ${config.brand} account.\nPurchases up to ${N(Math.min(config.whatsapp.confirmLimit * 100, 500000))} a day need just a tap on Confirm; above that, or for a new number, your PIN.`);
  return menu(waId, String(user.name).split(' ')[0]);
}

/** Handles one incoming message (text, button reply, list reply, or a finished Flow). */
export async function handleMessage(msg, contactName = '') {
  const waId = String(msg.from || '').replace(/\D/g, '');
  if (!waId || !msg.id) return;
  if (get('SELECT 1 FROM wa_seen WHERE msg_id = ?', msg.id)) return; // Meta can deliver the same message twice
  run('INSERT INTO wa_seen (msg_id, at) VALUES (?,?)', msg.id, now());
  if (tooMany(waId)) return;
  const t = msg.type === 'text' ? String(msg.text?.body || '').trim()
    : msg.type === 'interactive' ? (msg.interactive?.button_reply?.id || msg.interactive?.list_reply?.id || '') : msg.type === 'button' ? String(msg.button?.payload || msg.button?.text || '') : '';
  const lower = t.toLowerCase();

  const lm = /^link\s*(\d{6})$/i.exec(t);
  if (lm) return tryLink(waId, lm[1]);
  const link = get('SELECT * FROM wa_links WHERE wa_id = ?', waId);
  const user = link && getUser(link.user_id);
  if (!link || !user) {
    return text(waId, `Hello${contactName ? ' ' + contactName : ''} 👋 This is ${config.brand}.\nTo use your wallet here, link this WhatsApp first: open the app › Profile › *WhatsApp* › Link, then send the code here.\n${config.publicUrl}`);
  }
  run('UPDATE wa_links SET last_msg_at = ? WHERE user_id = ?', now(), user.id);
  if (user.status !== 'active') return text(waId, 'This account is on hold. Please contact support.');
  const first = String(user.name).split(' ')[0];

  // Buttons and lists
  if (/^c:/.test(t)) return fulfil(t.slice(2), waId);
  if (/^x:/.test(t)) { run(`UPDATE wa_orders SET status = 'cancelled' WHERE id = ? AND wa_id = ? AND status = 'open'`, t.slice(2), waId); setState(waId, null); return text(waId, 'Cancelled. Send *menu* any time.'); }
  if (t === 'm:balance' || /^(bal|balance|wallet)\b/.test(lower)) return text(waId, `💰 Wallet: *${N(user.wallet_kobo)}*${user.rewards_kobo ? `\nCashback: ${N(user.rewards_kobo)}` : ''}\nSend *fund* to top up, or *history* for your last orders.`);
  if (/^(history|transactions|last)\b/.test(lower)) {
    const rows = all(`SELECT * FROM transactions WHERE user_id = ? ORDER BY created_at DESC LIMIT 5`, user.id).map(publicTxn);
    return text(waId, rows.length ? `🧾 Last ${rows.length}:\n${rows.map(r => `${r.status === 'success' ? '✅' : r.status === 'pending' ? '⏳' : '❌'} ${r.title} · ${r.direction === 'credit' ? '+' : '−'}₦${r.total.toLocaleString('en-NG')}`).join('\n')}` : 'No transactions yet.');
  }
  if (/^(fund|top ?up|deposit|account( number)?)\b/.test(lower)) {
    return text(waId, user.dva_number ? `🏦 Transfer any amount to your own account:\n*${user.dva_number}*\n${user.dva_bank} · ${user.dva_name}\nIt lands in your wallet in seconds.` : `Fund your wallet in the app (card or bank transfer): ${config.publicUrl}/#app/fund`);
  }
  if (/^(hi|hello|hey|menu|start|help|good (morning|afternoon|evening))\b/.test(lower) || !t) { setState(waId, null); return menu(waId, first); }

  if (!buyingOn() || !link.buy_on) return text(waId, `Buying on WhatsApp is switched off${!link.buy_on ? ' for your account (Profile › WhatsApp)' : ''}. You can still check *balance*, *history* and *fund*.`);
  if (!isVerified(user)) return text(waId, 'Please verify your account in the app first.');

  // Guided: Buy data → network → plan → number
  if (t === 'm:data') { setState(waId, { step: 'net' }); return listMsg(waId, 'Which network?', 'Networks', Object.keys(NETWORKS).map(n => [`n:${n}`, n])); }
  if (/^n:/.test(t)) {
    const net = t.slice(2); if (!NETWORKS[net]) return menu(waId, first);
    const plans = (await plansFor(user, net)).slice(0, 10);
    if (!plans.length) return text(waId, `No ${net} plans right now.`);
    setState(waId, { step: 'plan', net });
    return listMsg(waId, `${net} data plans (cheapest first). Type e.g. *2GB ${net}* for other sizes.`, 'Plans', plans.map(p => [`p:${p.id}`, `${p.size} · ₦${p.price.toLocaleString('en-NG')}`, `${p.providerName || p.type} · ${p.validity}`]));
  }
  if (/^p:/.test(t)) {
    const plan = (await catalog(user)).find(p => p.id === t.slice(2)); if (!plan) return text(waId, 'That plan is no longer available. Send *menu*.');
    setState(waId, { step: 'phone', service: 'data', planId: plan.id });
    return buttons(waId, `${plan.network} ${plan.size} · ₦${plan.price.toLocaleString('en-NG')}\nWhich number? Type it, or tap *My number* (${maskPhone(user.phone)}).`, [['me', '📱 My number'], ['x:-', '❌ Cancel']]);
  }
  if (t === 'm:airtime') { setState(waId, { step: 'airtime' }); return text(waId, 'Type the amount and number, e.g. *500 08031234567*.\nOr just the amount (e.g. *500*) for your own number.'); }

  const st = getState(waId);
  const phone = t === 'me' ? user.phone : phoneIn(t);
  if (st?.step === 'phone' && phone) { setState(waId, null); return offer(waId, user, link, { service: 'data', planId: st.planId, phone }); }

  // Typed orders: "airtime 500 0803…", "500 airtime", "1GB MTN 0803…"
  const amount = Number((/(?:₦|n)?\s*(\d{2,6})(?!\s*(gb|mb))/i.exec(t.replace(/(?:\+?234|0)[789][01]\d{8}/g, '')) || [])[1]);
  if (/airtime|recharge|credit/.test(lower) || (st?.step === 'airtime' && amount)) {
    setState(waId, null);
    const to = phone || user.phone;
    const network = netIn(t) || networkOf(to);
    if (!amount) return text(waId, 'Type the amount and number, e.g. *airtime 500 08031234567*.');
    if (!network) return text(waId, 'Which network is that number on? Add it, e.g. *airtime 500 Glo 0805…*');
    return offer(waId, user, link, { service: 'airtime', network, amount, phone: to });
  }
  const size = /(\d+(?:\.\d+)?)\s*(gb|mb|tb)\b/i.exec(t)?.[0];
  if (size) {
    const to = phone || user.phone;
    const net = netIn(t) || networkOf(to);
    if (!net) return text(waId, 'Which network? e.g. *1GB MTN 08031234567*');
    const plans = await plansFor(user, net, size);
    if (!plans.length) return text(waId, `No ${net} ${size.toUpperCase()} plan right now. Send *data* to see the plans.`);
    if (plans.length === 1) { setState(waId, null); return offer(waId, user, link, { service: 'data', planId: plans[0].id, phone: to }); }
    setState(waId, { step: 'pick', phone: to });
    return listMsg(waId, `${net} ${size.toUpperCase()} plans for ${maskPhone(to)}:`, 'Choose plan', plans.map(p => [`q:${p.id}`, `${p.size} · ₦${p.price.toLocaleString('en-NG')}`, `${p.providerName || p.type} · ${p.validity}`]));
  }
  if (/^q:/.test(t) && st?.step === 'pick') { setState(waId, null); return offer(waId, user, link, { service: 'data', planId: t.slice(2), phone: st.phone }); }
  if (/^data\b/.test(lower)) { setState(waId, { step: 'net' }); return listMsg(waId, 'Which network?', 'Networks', Object.keys(NETWORKS).map(n => [`n:${n}`, n])); }
  return menu(waId, first);
}

/** Webhook payload from Meta (already signature-checked). Handles each message in order. */
export async function processWebhook(body) {
  for (const entry of body?.entry || []) for (const ch of entry.changes || []) {
    const v = ch.value || {};
    const names = Object.fromEntries((v.contacts || []).map(c => [c.wa_id, String(c.profile?.name || '').split(' ')[0]]));
    for (const m of v.messages || []) {
      try { await handleMessage(m, names[m.from] || ''); } catch (err) { console.error('[whatsapp] message', err.message); }
    }
  }
}
export function checkSignature(raw, header) {
  if (!config.whatsapp.appSecret || !raw) return false;
  const want = Buffer.from('sha256=' + crypto.createHmac('sha256', config.whatsapp.appSecret).update(raw).digest('hex'));
  const got = Buffer.from(String(header || ''));
  return want.length === got.length && crypto.timingSafeEqual(want, got);
}

/* ---------------- WhatsApp Flow: the PIN box (encrypted data exchange) ----------------
   Meta encrypts each request with a fresh AES key, itself encrypted with our public key. The reply is encrypted with
   the same AES key and the IV with every bit flipped. */
function flowKey() { return crypto.createPrivateKey({ key: config.whatsapp.flowKey, ...(config.whatsapp.flowKeyPass ? { passphrase: config.whatsapp.flowKeyPass } : {}) }); }
export function decryptFlow(body) {
  const aesKey = crypto.privateDecrypt({ key: flowKey(), padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, Buffer.from(body.encrypted_aes_key, 'base64'));
  const iv = Buffer.from(body.initial_vector, 'base64');
  const data = Buffer.from(body.encrypted_flow_data, 'base64');
  const d = crypto.createDecipheriv('aes-128-gcm', aesKey, iv);
  d.setAuthTag(data.subarray(-16));
  return { json: JSON.parse(Buffer.concat([d.update(data.subarray(0, -16)), d.final()]).toString('utf8')), aesKey, iv };
}
export function encryptFlow(obj, aesKey, iv) {
  const c = crypto.createCipheriv('aes-128-gcm', aesKey, Buffer.from(iv.map(b => ~b & 0xff)));
  return Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final(), c.getAuthTag()]).toString('base64');
}
/** One Flow request (decrypted). Returns the reply object (to be encrypted). */
export async function handleFlow(req) {
  if (req.action === 'ping') return { data: { status: 'active' } };
  if (req.data?.error) return { data: { acknowledged: true } };
  const o = get('SELECT * FROM wa_orders WHERE id = ?', String(req.flow_token || ''));
  const summary = o ? `${o.title} · ${N(o.amount_kobo)}` : '';
  if (req.action === 'INIT') return { screen: 'PIN', data: { summary } };
  if (!o || o.status !== 'open' || o.expires_at <= now()) return { screen: 'PIN', data: { summary, error_message: 'This order expired or was already used. Send it again in the chat.' } };
  const user = getUser(o.user_id);
  const { checkPin } = await import('./routes/services.js');
  try { await checkPin(user, String(req.data?.pin || '').trim()); }
  catch (err) { return { screen: 'PIN', data: { summary, error_message: err.code === 'BAD_PIN' || err.code === 'PIN_LOCKED' ? err.message : 'Couldn’t check the PIN. Try again.' } }; }
  // Correct PIN: close the form at once, then buy (purchases can take longer than the Flow waits).
  setTimeout(() => { fulfil(o.id, o.wa_id, { viaPin: true }).catch(err => console.error('[whatsapp] flow order', err.message)); }, 0);
  return { screen: 'SUCCESS', data: { extension_message_response: { params: { flow_token: o.id } } } };
}
// For tests: run the order straight after a correct PIN (instead of on the next tick).
export const _fulfil = fulfil;
