// Datagift (https://datagift.com.ng): a data supplier on the same website script as Husmodata (see scriptApi.js).
// The key lives only in DATAGIFT_API_KEY. Orders go there only when DATAGIFT_ENABLED=true (see config.datagift).
import config from '../config.js';
import { makeScriptApi } from './scriptApi.js';

const api = makeScriptApi({ name: 'Datagift', base: 'https://datagift.com.ng/api', key: () => config.datagift.key, pollEnv: 'DATAGIFT_POLL_MS' });

export const datagiftReady = () => !!config.datagift.key;
/** Data orders may go to Datagift (switched on and has a key). */
export const datagiftOn = () => !!config.datagift.enabled && datagiftReady();
export const datagiftBalance = api.balance; // throws for Datagift's API key: orders are then sent without a balance check
const notShown = err => /doesn’t show its balance/.test(String(err?.message));
const when = iso => new Date(iso).toLocaleString('en-NG', { timeZone: 'Africa/Lagos', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
/** For Admin › Money: the balance, or what its last order left (with when). */
export async function datagiftBalanceInfo() {
  try { return { balance: await api.balance() }; } catch (err) {
    if (!notShown(err)) throw err;
    const h = await api.historyBalance();
    if (!h) return { balance: null, note: 'No orders yet, so the balance isn’t known: check it on datagift.com.ng.' };
    return { balance: h.balance, note: `After its last order (${when(h.at)}). Top-ups since then aren’t shown.` };
  }
}
/** For low-balance alerts: the balance, or what an order in the last 6 hours left; otherwise unknown (null). */
export async function datagiftAlertBalance() {
  try { return await api.balance(); } catch (err) {
    if (!notShown(err)) throw err;
    const h = await api.historyBalance();
    return h && Date.now() - Date.parse(h.at) < 6 * 3600_000 ? h.balance : null;
  }
}
export const datagiftPlans = api.plans;
export const datagiftStatus = api.status;
export const datagiftFind = api.find;
/** Tests replace fetch so they never reach the real Datagift account. */
export const setDatagiftFetch = api.setFetch;
/** Buys a data plan. plan.dgPlanId is Datagift's dataplan_id and plan.dgNetwork its network id (set by the sync). */
export const datagiftBuyData = ({ phone, plan }) => api.buyData({ phone, planId: plan.dgPlanId, networkId: plan.dgNetwork, size: plan.size });
