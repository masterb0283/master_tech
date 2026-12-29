// Datagift (https://datagift.com.ng): a data supplier on the same website script as Husmodata (see scriptApi.js).
// The key lives only in DATAGIFT_API_KEY. Orders go there only when DATAGIFT_ENABLED=true (see config.datagift).
import config from '../config.js';
import { makeScriptApi } from './scriptApi.js';

const api = makeScriptApi({ name: 'Datagift', base: 'https://datagift.com.ng/api', key: () => config.datagift.key, pollEnv: 'DATAGIFT_POLL_MS' });

export const datagiftReady = () => !!config.datagift.key;
/** Data orders may go to Datagift (switched on and has a key). */
export const datagiftOn = () => !!config.datagift.enabled && datagiftReady();
export const datagiftBalance = api.balance;
export const datagiftPlans = api.plans;
export const datagiftStatus = api.status;
export const datagiftFind = api.find;
/** Tests replace fetch so they never reach the real Datagift account. */
export const setDatagiftFetch = api.setFetch;
/** Buys a data plan. plan.dgPlanId is Datagift's dataplan_id and plan.dgNetwork its network id (set by the sync). */
export const datagiftBuyData = ({ phone, plan }) => api.buyData({ phone, planId: plan.dgPlanId, networkId: plan.dgNetwork, size: plan.size });
