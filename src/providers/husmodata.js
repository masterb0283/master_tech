// Husmodata (https://husmodata.com/api): only the wallet balance for now (shown on Admin › Money).
// The key lives only in HUSMODATA_API_KEY.
import config from '../config.js';

export const husmodataReady = () => !!config.husmodata.key;
export async function husmodataBalance() {
  if (process.env.NODE_TEST_CONTEXT) throw new Error('Blocked: tests must never call the real Husmodata account.');
  const res = await fetch('https://husmodata.com/api/user/', { headers: { Authorization: `Token ${config.husmodata.key}`, Accept: 'application/json' }, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`Husmodata ${res.status}`);
  const u = (await res.json())?.user || {};
  const v = Number(u.wallet_balance ?? u.Account_Balance);
  return Number.isFinite(v) ? v : null;
}
