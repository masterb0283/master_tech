// Supplier wallet balances, checked before an order is sent. A supplier whose wallet can't cover the order is skipped,
// so the order goes straight to the next supplier that can (Husmodata, Gsubz, Datagift; Pairgate and AirtimeNigeria
// clearly refuse a low-wallet order, which moves it on anyway). Sending it anyway is worse than skipping: with an empty
// wallet some suppliers (Husmodata) answer with a server error, and then nobody can tell whether the order went
// through, so it can't safely be sent anywhere else and the customer waits.
// A balance is remembered for a minute (lowered after each order we send). If it can't be read quickly, nothing is
// skipped: the supplier is tried as before.
const TTL = 60_000, WAIT = 4_000;
const cache = new Map(); // who -> { naira, at }
const asking = new Map(); // who -> promise of a balance being read

/** The supplier's wallet in naira, or null when it can't be read within 4 seconds. */
export async function walletNaira(who, readBalance) {
  const c = cache.get(who);
  if (c && Date.now() - c.at < TTL) return c.naira;
  let p = asking.get(who);
  if (!p) {
    p = Promise.resolve().then(readBalance).then(n => {
      const naira = Number(n);
      if (Number.isFinite(naira)) cache.set(who, { naira, at: Date.now() });
      return Number.isFinite(naira) ? naira : null;
    }, () => null).finally(() => asking.delete(who));
    asking.set(who, p);
  }
  let timer;
  const late = new Promise(r => { timer = setTimeout(() => r(null), WAIT); timer.unref?.(); });
  try { return await Promise.race([p, late]); } finally { clearTimeout(timer); }
}
/** An order was sent to this supplier: its remembered balance goes down by what it cost. */
export function walletSpent(who, kobo) {
  const c = cache.get(who);
  if (c && Number(kobo) > 0) c.naira -= Number(kobo) / 100;
}
/** Read the balance again next time (after a refusal, or when the owner may have topped up). */
export function forgetWallet(who) { if (who) cache.delete(who); else cache.clear(); }
