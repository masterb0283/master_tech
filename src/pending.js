// Finishes orders that were left "pending" because the provider hadn't confirmed them yet.
// Every few minutes, asks the provider about each pending order (by our reference):
//   delivered → mark successful (and add any token/PINs), award cashback/commission
//   failed    → refund the wallet and mark failed
//   still processing → try again next time (after 3 days it's left for an admin)
// Each change is a conditional update inside a transaction, so an order is never finished twice.
import { failReason } from './failReason.js';
import provider from './providers/index.js';
import { all, get, run, tx } from './db.js';
import { SERVICES } from './catalog.js';
import { awardForPurchase } from './rewards.js';
import { returnPointsForTxn } from './checkin.js';
import { rechargeSecret } from './recharge.js';
import { sendReceipt } from './alerts.js';
import { notify } from './notify.js';
import { tgAlert } from './telegram.js';

// Bulk SMS can't be looked up by our reference, so a pending SMS order waits for an admin (Mark delivered / Fail & refund).
// Bulk SMS, Social Boost and virtual numbers aren't ClubKonnect orders (it would answer "not found" and refund them wrongly).
const svcList = SERVICES.filter(s => !['sms', 'boost', 'otp', 'accounts'].includes(s)).map(s => `'${s}'`).join(',');

// Orders still pending after this long are reported to the owner once (Telegram), so a slow supplier is noticed
// before the customer complains. Kept in memory: after a restart an order may be reported one more time.
const STUCK_ALERT_MS = 10 * 60_000;
const stuckAlerted = new Set();
const SUPPLIER = { pairgate: 'Pairgate', husmodata: 'Husmodata', airtimenigeria: 'AirtimeNigeria', gsubz: 'Gsubz', datagift: 'Datagift', vtuagent: 'VTUAgent', clubkonnect: 'ClubKonnect' };

export async function checkPendingOrders({ minAgeMs = 90_000, maxAgeMs = 3 * 86_400_000, ref = null } = {}) {
  if (typeof provider.checkOrder !== 'function') return { checked: 0, completed: 0, refunded: 0 };
  // A gift (src/giftLinks.js) is ordered when it's claimed, not when it was paid for: its age counts from the claim,
  // and one being claimed right now is left alone.
  const rows = all(`SELECT t.*, COALESCE(g.claiming_at, t.created_at) AS started_at FROM transactions t LEFT JOIN gift_links g ON g.txn_id = t.id
                    WHERE t.status = 'pending' AND t.direction = 'debit' AND t.service IN (${svcList}) AND (g.id IS NULL OR g.status <> 'claiming' OR g.claiming_at < ?)
                    AND COALESCE(g.claiming_at, t.created_at) <= ? AND COALESCE(g.claiming_at, t.created_at) >= ? AND (? IS NULL OR t.ref = ?) ORDER BY started_at LIMIT 50`,
  new Date(Date.now() - 10 * 60_000).toISOString(), new Date(Date.now() - minAgeMs).toISOString(), new Date(Date.now() - maxAgeMs).toISOString(), ref, ref);
  let completed = 0, refunded = 0;
  for (const t of rows) {
    let r;
    let f0 = {};
    try { f0 = Object.fromEntries(JSON.parse(t.fields || '[]')); } catch { /* a damaged row must not stop the other orders being checked */ }
    const parts = t.service === 'exam' ? Number(f0.Quantity) || 1 : 1; // several WAEC PINs = one supplier order each
    try { r = await provider.checkOrder(t.ref, { parts }); } catch { continue; } // provider unreachable: try again later
    // A prepaid meter needs its token: wait up to 30 minutes for it before completing without one.
    const noToken = r.state === 'done' && t.service === 'electricity' && f0['Meter type'] === 'Prepaid' && !r.token && !r.secret;
    if (noToken && Date.now() - Date.parse(t.started_at) < 30 * 60_000) continue;
    if (r.state === 'done') {
      let card = null; // recharge card order: which network/value, and every card must be there
      if (t.service === 'recharge') {
        const f = Object.fromEntries(JSON.parse(t.fields));
        card = { network: f.Network, value: Number(String(f['Card value'] || '').replace(/\D/g, '')), quantity: Number(f.Quantity) || 1 };
        if ((r.pins?.length || 0) < card.quantity) continue; // not all cards yet: check again next time
      }
      tx(() => {
        const cur = get('SELECT * FROM transactions WHERE id = ?', t.id);
        if (cur.status !== 'pending') return;
        const fields = JSON.parse(cur.fields).filter(([k]) => k !== 'Note');
        if (r.providerRef) fields.push(['Provider ref', String(r.providerRef)]);
        if (noToken) fields.push(['Token', 'Not sent by the supplier yet: contact support with this reference']);
        const secret = r.secret ? r.secret : r.token ? { label: 'Electricity token', values: [r.token] }
          : card ? rechargeSecret(card.network, card.value, r.pins.slice(0, card.quantity))
          : r.pins?.length ? { label: 'PINs', values: r.pins.map(p => (p.serial ? `PIN ${p.pin} · S/N ${p.serial}` : `PIN ${p.pin}`)) } : null;
        const pref = r.providerRef && !get('SELECT 1 FROM transactions WHERE provider_ref = ?', String(r.providerRef)) ? String(r.providerRef) : null;
        run(`UPDATE transactions SET status = 'success', fields = ?, secret = COALESCE(?, secret), provider_ref = COALESCE(?, provider_ref) WHERE id = ? AND status = 'pending'`,
          JSON.stringify(fields), secret ? JSON.stringify(secret) : null, pref, t.id);
        if (Number(r.cost) > 0) run('UPDATE transactions SET cost_kobo = ? WHERE id = ?', Math.round(Number(r.cost) * 100), t.id); // provider's real charge
        awardForPurchase(t.id);
        completed++;
      });
      sendReceipt(t.id);
      if (noToken) tgAlert('failedOrders', `⚠️ Electricity paid but no token: ${t.title}`, [`Ref ${t.ref} · Meter ${f0['Meter number'] || ''}`, 'ClubKonnect completed it without a token after 30 minutes. Get the token from ClubKonnect and send it to the customer.'], 'admin/transactions');
    } else if (!(r.state === 'failed' || (r.state === 'notfound' && Date.now() - Date.parse(t.started_at) > 15 * 60_000))) {
      // Still processing at the supplier: tell the owner once it has waited 10 minutes.
      if (Date.now() - Date.parse(t.started_at) > STUCK_ALERT_MS && !stuckAlerted.has(t.ref)) {
        stuckAlerted.add(t.ref);
        if (stuckAlerted.size > 500) stuckAlerted.delete(stuckAlerted.values().next().value);
        const who = get('SELECT provider FROM provider_orders WHERE ref = ?', t.ref)?.provider;
        const mins = Math.round((Date.now() - Date.parse(t.started_at)) / 60_000);
        tgAlert('failedOrders', `⏳ Order still pending after ${mins} minutes: ${t.title}`, [
          `₦${(t.total_kobo / 100).toLocaleString('en-NG')} · Ref ${t.ref}${who ? ` · Supplier: ${SUPPLIER[who] || who}` : ''}`,
          `Supplier says: ${String(r.reason || r.message || 'still processing').slice(0, 120)}`,
          'We check it every 2 minutes: delivered → marked done, failed → refunded automatically. New orders on this network go to your other suppliers first meanwhile.',
          'Before “Fail & refund” by hand, check the order on the supplier: if they deliver it later, you pay for it twice.',
        ], 'admin/transactions');
      }
    } else {
      tx(() => {
        const cur = get('SELECT * FROM transactions WHERE id = ?', t.id);
        if (cur.status !== 'pending') return;
        const f0 = JSON.parse(cur.fields).filter(([k]) => k !== 'Note');
        const reason = failReason({ service: cur.service, network: Object.fromEntries(f0).Network, message: r.message || r.reason || 'error' });
        const fields = [...f0, ['Reason', reason], ['Note', 'Not delivered. Amount refunded to your wallet']];
        if (!run(`UPDATE transactions SET status = 'failed', fields = ?, fail_error = ? WHERE id = ? AND status = 'pending'`, JSON.stringify(fields), String(r.reason || r.message || (r.state === 'notfound' ? 'Supplier has no record of this order after 15 minutes' : 'failed')).slice(0, 300), t.id).changes) return;
        run('UPDATE users SET wallet_kobo = wallet_kobo + ? WHERE id = ?', cur.total_kobo, cur.user_id);
        returnPointsForTxn(cur.id);
        refunded++;
        tgAlert('failedOrders', `❌ Pending order refunded: ${cur.title}`, [`₦${(cur.total_kobo / 100).toLocaleString('en-NG')} · Ref ${cur.ref}`, 'The provider didn’t deliver it, so the customer got their money back.'], 'admin/transactions');
        notify(cur.user_id, 'orderRefunded', { title: cur.title, amount: cur.total_kobo / 100, ref: cur.ref, reason, balance: get('SELECT wallet_kobo FROM users WHERE id = ?', cur.user_id).wallet_kobo / 100 });
      });
    }
  }
  return { checked: rows.length, completed, refunded };
}

let timer = null;
/** Starts the background check (every 2 minutes) when the provider supports it. */
export function startPendingChecker() {
  if (timer || typeof provider.checkOrder !== 'function') return;
  timer = setInterval(() => { checkPendingOrders().catch(err => console.error('[pending]', err.message)); }, 2 * 60_000);
  timer.unref();
}
