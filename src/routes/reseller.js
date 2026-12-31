// Reseller API: lets agents and developers sell data and airtime from their own website, app or bot,
// paid from their Master VTU wallet at their usual (agent) prices.
//   • Customers create one secret key in the app (Developer API page), confirmed with their PIN. Only a hash is stored.
//   • Requests go to /v1/... with "Authorization: Bearer mt_live_…". No cookies, so no CSRF.
//   • Every order needs a request_id. Sending the same request_id again never charges twice: it returns the first order.
import crypto from 'node:crypto';
import { Router } from 'express';
import config from '../config.js';
import { all, get, run } from '../db.js';
import { requireAuth, requireVerified, isVerified, rateLimit, sha256 } from '../security.js';
import { getTxn, getUser } from '../ledger.js';
import { checkPin, performPurchase } from './services.js';
import { publicCatalog } from './public.js';
import { airtimeDiscount } from '../rewards.js';
import { NETWORKS } from '../catalog.js';
import { HttpError, bad, now, toNaira } from '../util.js';

/* ---------- Key management (signed in, under /api) ---------- */
export const keyRoutes = Router();
keyRoutes.use('/developer', requireAuth);
const keyInfo = userId => {
  const k = get('SELECT prefix, created_at, last_used_at FROM api_keys WHERE user_id = ? AND revoked_at IS NULL', userId);
  return k ? { prefix: k.prefix, createdAt: k.created_at, lastUsedAt: k.last_used_at } : null;
};
keyRoutes.get('/developer', (req, res) => {
  res.json({ enabled: config.resellerApi, key: keyInfo(req.user.id), baseUrl: `${config.publicUrl}/v1`,
    recent: all(`SELECT a.request_id, t.ref, t.title, t.status, t.total_kobo, a.created_at FROM api_orders a LEFT JOIN transactions t ON t.id = a.txn_id
                 WHERE a.user_id = ? ORDER BY a.created_at DESC LIMIT 10`, req.user.id).map(o => ({ requestId: o.request_id, ref: o.ref, title: o.title, status: o.status, total: o.total_kobo == null ? null : toNaira(o.total_kobo), createdAt: o.created_at })) });
});
/** Creates a new key (replacing any old one). The full key is shown once. */
keyRoutes.post('/developer/key', rateLimit({ name: 'apikey', windowMs: 15 * 60_000, max: 10 }), requireVerified, async (req, res) => {
  if (!config.resellerApi) throw new HttpError(503, 'The developer API is not available right now.', { code: 'SERVICE_OFF' });
  await checkPin(req.user, req.body?.pin);
  const key = 'mt_live_' + crypto.randomBytes(24).toString('base64url');
  run('UPDATE api_keys SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL', now(), req.user.id);
  run('INSERT INTO api_keys (key_hash, user_id, prefix, created_at) VALUES (?,?,?,?)', sha256(key), req.user.id, key.slice(0, 12) + '…' + key.slice(-4), now());
  res.status(201).json({ apiKey: key, key: keyInfo(req.user.id) });
});
keyRoutes.delete('/developer/key', (req, res) => {
  run('UPDATE api_keys SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL', now(), req.user.id);
  res.json({ ok: true });
});

/* ---------- The API itself (/v1) ---------- */
const v1 = Router();
v1.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
v1.use(rateLimit({ name: 'v1', windowMs: 60_000, max: 120 }));
v1.use((req, _res, next) => {
  if (!config.resellerApi) return next(new HttpError(503, 'The API is not available right now.', { code: 'SERVICE_OFF' }));
  const m = /^Bearer\s+(mt_live_[A-Za-z0-9_-]{20,})$/.exec(req.headers.authorization || '');
  const k = m && get('SELECT * FROM api_keys WHERE key_hash = ? AND revoked_at IS NULL', sha256(m[1]));
  const user = k && getUser(k.user_id);
  if (!user || user.status !== 'active') return next(new HttpError(401, 'Missing or invalid API key. Send "Authorization: Bearer <your key>".', { code: 'AUTH' }));
  if (!isVerified(user)) return next(new HttpError(403, 'Verify your email address first.', { code: 'UNVERIFIED' }));
  if (!k.last_used_at || Date.now() - Date.parse(k.last_used_at) > 60_000) run('UPDATE api_keys SET last_used_at = ? WHERE key_hash = ?', now(), k.key_hash);
  req.user = user;
  next();
});

const STATUS = { success: 'success', pending: 'pending', failed: 'failed' };
const field = (t, name) => JSON.parse(t.fields || '[]').find(([k]) => k === name)?.[1] ?? null;
function orderOut(requestId, t) {
  return {
    request_id: requestId, reference: t.ref, status: STATUS[t.status] || t.status, service: t.service, description: t.title,
    phone: field(t, 'Phone number'), amount_charged: toNaira(t.total_kobo), created_at: t.created_at,
    message: t.status === 'success' ? 'Delivered.' : t.status === 'pending' ? 'Processing. Check again shortly.' : 'Failed. The amount was refunded to your wallet.',
  };
}

v1.get('/balance', (req, res) => res.json({ balance: toNaira(getUser(req.user.id).wallet_kobo), currency: 'NGN' }));

v1.get('/plans', (req, res) => {
  const c = publicCatalog(req.user);
  const net = req.query.network ? String(req.query.network) : null;
  res.json({
    data: c.plans.filter(p => (!net || p.network.toLowerCase() === net.toLowerCase()) && config.services.data !== false)
      .map(p => ({ plan_id: p.id, network: p.network, type: p.type, size: p.size, validity: p.validity, price: p.price })),
    airtime: { networks: Object.keys(NETWORKS), min: 50, max: 50_000, discount_percent: Math.round(airtimeDiscount(req.user) * 10000) / 100, available: config.services.airtime !== false },
  });
});

const REQ_ID = /^[A-Za-z0-9_.:-]{1,64}$/;
/** Shared order flow with request_id idempotency. */
async function order(req, res, body) {
  const requestId = String(req.body?.request_id ?? '');
  if (!REQ_ID.test(requestId)) throw bad('request_id is required: your own unique ID for this order (letters, numbers, - _ . :, up to 64).', 'request_id');
  // Left without an order by an interruption before any money moved (orders are tied at the charge): free it.
  run('DELETE FROM api_orders WHERE user_id = ? AND request_id = ? AND txn_id IS NULL AND created_at < ?', req.user.id, requestId, new Date(Date.now() - 5 * 60_000).toISOString());
  const claimed = run('INSERT OR IGNORE INTO api_orders (user_id, request_id, created_at) VALUES (?,?,?)', req.user.id, requestId, now()).changes;
  if (!claimed) {
    const prev = get('SELECT txn_id FROM api_orders WHERE user_id = ? AND request_id = ?', req.user.id, requestId);
    if (!prev.txn_id) throw new HttpError(409, 'An order with this request_id is still being processed.', { code: 'IN_PROGRESS' });
    return res.status(200).json({ ...orderOut(requestId, getTxn(prev.txn_id)), duplicate: true });
  }
  let r;
  // The request_id is tied to the order in the same step that takes the money, so a restart or an error after that
  // can never free the ID for a second charge.
  const link = t => run('UPDATE api_orders SET txn_id = ? WHERE user_id = ? AND request_id = ?', t.id, req.user.id, requestId);
  try { r = await performPurchase(req.user, body, { pinChecked: true, quiet: true, onDebit: link }); }
  catch (err) { run('DELETE FROM api_orders WHERE user_id = ? AND request_id = ? AND txn_id IS NULL', req.user.id, requestId); throw err; } // nothing was charged: the ID can be reused
  const txnId = r.body.transaction.id;
  run('UPDATE api_orders SET txn_id = ? WHERE user_id = ? AND request_id = ?', txnId, req.user.id, requestId);
  res.status(r.status === 502 ? 200 : r.status === 202 ? 202 : 201).json({ ...orderOut(requestId, getTxn(txnId)), balance: toNaira(getUser(req.user.id).wallet_kobo) });
}

v1.post('/data', (req, res) => order(req, res, { service: 'data', planId: req.body?.plan_id, phone: req.body?.phone }));
v1.post('/airtime', (req, res) => order(req, res, { service: 'airtime', network: req.body?.network, phone: req.body?.phone, amount: req.body?.amount }));

v1.get('/orders/:requestId', (req, res) => {
  const o = get('SELECT txn_id FROM api_orders WHERE user_id = ? AND request_id = ?', req.user.id, String(req.params.requestId));
  if (!o?.txn_id) throw new HttpError(404, 'No order with that request_id.', { code: 'NOT_FOUND' });
  res.json(orderOut(req.params.requestId, getTxn(o.txn_id)));
});

v1.use((_req, _res, next) => next(new HttpError(404, 'Unknown endpoint. See the Developer API page for the list.', { code: 'NOT_FOUND' })));
export default v1;
