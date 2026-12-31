// Suppliers that run the same VTU website script as Husmodata (Datagift and others): the same /api/ addresses,
// "Authorization: Token <key>", plans in GET /api/user/ (Dataplans) or GET /api/network/, POST /api/data/ to buy, GET /api/data/<id> for
// one order and GET /api/data/?page=N for the history. makeScriptApi() gives one such supplier its own address and key.
// Safety rules, the same as Husmodata's:
//   - A clear refusal (HTTP 400/401/403, Status "failed") → ProviderError definite: true (refund / try a backup).
//   - No answer, a server error or "processing" → definite: false: it may still deliver, so the order stays pending and
//     is checked later (never sent to a second supplier, never refunded blindly).
import { ProviderError, sleep } from '../util.js';

export const scriptStateOf = d => {
  const s = String(d?.Status ?? d?.status ?? '').toLowerCase();
  if (/success|completed|delivered/.test(s)) return 'done';
  if (/fail|cancel|reversed|refund/.test(s)) return 'failed';
  return 'waiting';
};

/**
 * @param {object} o
 * @param {string} o.name   shown in messages ("Datagift")
 * @param {string} o.base   e.g. "https://datagift.com.ng/api"
 * @param {() => string} o.key   the API key (read when needed, so a key added later works)
 * @param {string} o.pollEnv  env var with the waits (ms) between status checks right after buying
 */
export function makeScriptApi({ name, base, key, pollEnv }) {
  let fetchImpl = null;
  const host = new URL(base).hostname;
  async function call(method, path, body, timeoutMs = 30_000) {
    const k = key();
    if (!k) throw new ProviderError(`${name} is not configured (no API key).`, { definite: true });
    if (process.env.NODE_TEST_CONTEXT && !fetchImpl) throw new ProviderError(`Blocked: tests must never call the real ${name} account.`, { definite: true });
    const res = await (fetchImpl || fetch)(base + path, {
      method,
      headers: { Authorization: `Token ${k}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { http: res.status, body: json, text: text.slice(0, 200) };
  }
  const msgOf = r => {
    const b = r.body || {};
    const e = Array.isArray(b.error) ? b.error.join(' ') : b.error || b.detail || b.message || b.api_response || r.text || `HTTP ${r.http}`;
    return String(typeof e === 'string' ? e : JSON.stringify(e)).slice(0, 200);
  };
  const costOf = d => (Number(d?.plan_amount) > 0 ? Number(d.plan_amount) : undefined);

  async function balance() {
    const r = await call('GET', '/user/', null, 15_000);
    // Some of these sites (Datagift) don't open /api/user/ to an API key: the balance is then unknown and orders are
    // still sent (a low wallet is refused clearly, and the order moves on to the next supplier).
    if (r.http === 401 && /not provided/i.test(msgOf(r))) throw new Error(`${name} doesn’t show its balance to the API: check it on ${host}.`);
    if (r.http !== 200) throw new Error(`${name} ${r.http}: ${msgOf(r)}`);
    const u = r.body?.user || {};
    const v = Number(u.wallet_balance ?? u.Account_Balance);
    return Number.isFinite(v) ? v : null;
  }
  /** The wallet as the newest order left it, across all order lists (data, airtime, cable, bills, exam PINs):
   *  { balance, at } or null (no orders yet). Top-ups made since that order aren't in it. A failed order was refunded,
   *  so its balance_before counts (its balance_after is from before the refund). For sites that don't show the balance
   *  to an API key (Datagift). */
  async function historyBalance() {
    const lists = await Promise.all(['/data/', '/topup/', '/cablesub/', '/billpayment/', '/epin/'].map(p =>
      call('GET', `${p}?page=1`, null, 15_000).then(r => ({ p, r }), err => ({ p, err }))));
    const main = lists[0];
    if (main.err || main.r.http !== 200 || !Array.isArray(main.r.body?.results)) throw new Error(`${name} history: ${main.err?.message || msgOf(main.r)}`);
    const at = d => Date.parse(d.create_date || d.created_at || '') || 0;
    const rows = lists.flatMap(({ r }) => (r?.http === 200 && Array.isArray(r.body?.results) ? r.body.results : []));
    const last = rows.filter(d => Number.isFinite(Number(d.balance_after)) && at(d)).sort((a, b) => at(b) - at(a))[0];
    if (!last) return null;
    const v = scriptStateOf(last) === 'failed' && Number.isFinite(Number(last.balance_before)) ? Number(last.balance_before) : Number(last.balance_after);
    return { balance: Math.round(v * 100) / 100, at: new Date(at(last)).toISOString() };
  }
  /** All data plans: { MTN_PLAN: [...] or { SME: [...], ... }, GLO_PLAN: ..., AIRTEL_PLAN: ..., '9MOBILE_PLAN': ... }. */
  async function plans() {
    const r = await call('GET', '/user/', null, 20_000);
    if (r.http === 200 && r.body?.Dataplans) return r.body.Dataplans;
    // Datagift refuses /api/user/ to an API key but lists the same plans at /api/network/ ({ MTN_PLAN: [...], ... }).
    const n = await call('GET', '/network/', null, 20_000);
    const plansIn = n.body && Object.keys(n.body).some(k => /_PLAN$/i.test(k));
    if (n.http === 200 && plansIn) return n.body;
    throw new Error(`${name} plans: ${msgOf(n.http === 200 ? r : n)}`);
  }
  /** One order by the supplier's id: { state: 'done' | 'failed' | 'waiting', ... }. */
  async function status(id) {
    const r = await call('GET', `/data/${encodeURIComponent(id)}`, null, 15_000);
    if (r.http === 404) return { state: 'waiting', reason: `${name}: order not found yet — check it on ${name}` };
    if (r.http !== 200) throw new Error(`${name} status: ${msgOf(r)}`);
    const st = scriptStateOf(r.body);
    if (st === 'done') return { state: 'done', providerRef: String(id), cost: costOf(r.body), remark: '' };
    if (st === 'failed') return { state: 'failed', reason: `${name}: ${msgOf(r)}` };
    return { state: 'waiting', reason: `${name}: ${r.body?.Status || 'processing'}` };
  }
  /**
   * Finds an order the supplier never gave us an id for (no answer, server error) in its history: the order to this
   * phone number closest in time, from 2 minutes before `since`, skipping orders already matched (`taken`) and orders
   * another unanswered purchase to the same number matches better (`rivals`, times in ms). Up to 5 pages, newest first.
   * Returns { state, providerRef? } — 'missing' only when the history reaches back past that time without it.
   */
  async function find(phone, since, taken = new Set(), rivals = []) {
    const sinceMs = Date.parse(since), from = sinceMs - 120_000;
    let best = null;
    const digits = p => String(p || '').replace(/\D/g, '').slice(-10);
    for (let page = 1; page <= 5; page++) {
      const r = await call('GET', `/data/?page=${page}`, null, 15_000);
      if (r.http !== 200 || !Array.isArray(r.body?.results)) throw new Error(`${name} history: ${msgOf(r)}`);
      let older = false;
      for (const d of r.body.results) {
        const at = Date.parse(d.create_date || d.created_at || '');
        if (Number.isFinite(at) && at < from) { older = true; continue; }
        const id = d.id ?? d.ident;
        if (id == null || taken.has(String(id)) || digits(d.mobile_number) !== digits(phone)) continue;
        const gap = Math.abs((Number.isFinite(at) ? at : sinceMs) - sinceMs);
        if (!best || gap < best.gap) best = { d, id: String(id), gap, at: Number.isFinite(at) ? at : sinceMs };
      }
      if (older || !r.body.next) break;
      if (page === 5 && !best) return { state: 'waiting', reason: `${name}: too many recent orders to check; check it on ${name}` };
    }
    if (!best) return { state: 'missing' };
    if (rivals.some(t => Math.abs(t - best.at) < best.gap)) return { state: 'waiting', reason: `${name}: another order to this number matches better` };
    const st = scriptStateOf(best.d);
    if (st === 'done') return { state: 'done', providerRef: best.id, cost: costOf(best.d), remark: '' };
    if (st === 'failed') return { state: 'failed', providerRef: best.id, reason: `${name}: ${best.d.Status || 'failed'}` };
    return { state: 'waiting', providerRef: best.id, reason: `${name}: ${best.d.Status || 'processing'}` };
  }
  /** Buys a data plan: planId is the supplier's dataplan_id, networkId its network id (both from the sync). */
  async function buyData({ phone, planId, networkId, size }) {
    if (!planId || !networkId) throw new ProviderError(`No ${name} plan for ${size}.`, { definite: true });
    let r;
    try {
      r = await call('POST', '/data/', { network: Number(networkId), mobile_number: phone, plan: Number(planId) || planId, Ported_number: true }, 60_000);
    } catch (err) {
      if (err instanceof ProviderError) throw err;
      throw new ProviderError(`${name} didn’t answer (${err.message}).`, { definite: false }); // may have been placed
    }
    const d = r.body || {}, id = d.id ?? d.ident;
    if (r.http >= 200 && r.http < 300 && id != null) {
      const st = scriptStateOf(d);
      if (st === 'done') return { providerRef: String(id), cost: costOf(d) };
      if (st === 'failed') throw new ProviderError(`${name}: ${msgOf(r)}`, { definite: true });
      for (const wait of (process.env[pollEnv] || '4000,6000,10000').split(',').map(Number)) {
        await sleep(wait);
        let s; try { s = await status(id); } catch { continue; }
        if (s.state === 'done') return { providerRef: String(id), cost: s.cost ?? costOf(d) };
        if (s.state === 'failed') throw new ProviderError(s.reason, { definite: true });
      }
      const e = new ProviderError(`${name} is still processing this order.`, { definite: false });
      e.providerRef = String(id);
      throw e;
    }
    // 400 (bad plan, low wallet…), 401/403 (bad key): nothing was bought. 5xx or an odd reply: it may have gone through.
    if (r.http >= 400 && r.http < 500 && r.http !== 408 && r.http !== 409) {
      throw new ProviderError(`${name}: ${msgOf(r)}`, { definite: true, lowBalance: /insufficient|balance|fund/i.test(msgOf(r)) });
    }
    throw new ProviderError(`${name}: unexpected reply (${msgOf(r)}).`, { definite: false });
  }
  return { name, host, call, balance, historyBalance, plans, status, find, buyData, setFetch: f => { fetchImpl = f; } };
}
