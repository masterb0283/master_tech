// Template for a real VTU aggregator (VTpass, ClubKonnect, Husmodata, etc.).
// 1. Copy this file (e.g. ./myprovider.js) and fill in each method using your provider's API docs.
// 2. Register it in ./index.js and set VTU_PROVIDER=myprovider in .env.
//
// Contract:
//   - Resolve with the documented shape when the provider confirms delivery.
//   - THROW a ProviderError when an order fails:
//       new ProviderError(msg, { definite: true })  → the provider REJECTED it (nothing delivered). Customer is refunded.
//       new ProviderError(msg, { definite: false }) → result UNKNOWN (timeout, network, provider 5xx). The order stays
//         "pending" and is NOT refunded automatically, because the provider may have delivered. Confirm it with the
//         provider (requery), then use Admin › Transactions → "Mark delivered" or "Fail & refund".
//     Any other error thrown from a purchase method is treated as UNKNOWN, to be safe.
//   - Throw HttpError(4xx, message, { field }) from verify* methods to show a message on the form.
//
// Keep API keys in .env (never in this file or the frontend).

import { HttpError, ProviderError } from '../util.js';

const BASE_URL = process.env.PROVIDER_BASE_URL || '';
const API_KEY = process.env.PROVIDER_API_KEY || '';

async function call(path, body) {
  // Not configured: nothing was sent, so this is a definite failure.
  if (!BASE_URL || !API_KEY) throw new ProviderError('VTU provider is not configured (PROVIDER_BASE_URL / PROVIDER_API_KEY).', { definite: true });
  let res;
  try {
    res = await fetch(BASE_URL + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${API_KEY}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (err) {
    // Timeout or connection dropped: the provider may still have processed the order.
    throw new ProviderError(`Provider unreachable: ${err.message}`, { definite: false });
  }
  const data = await res.json().catch(() => ({}));
  if (res.status >= 500) throw new ProviderError(data.message || `Provider error ${res.status}`, { definite: false });
  if (!res.ok) throw new ProviderError(data.message || `Provider rejected the request (${res.status})`, { definite: true });
  // Adjust to your provider: many return HTTP 200 with a status field.
  if (/fail|reject|error/i.test(String(data.status || ''))) throw new ProviderError(data.message || 'Provider rejected the order', { definite: true });
  return data;
}

export default {
  name: 'template',

  /** @returns {{ name: string, address: string }} */
  async verifyMeter({ disco, meter, type }) {
    const d = await call('/verify-meter', { disco, meter, type });
    if (!d.customer_name) throw new HttpError(404, 'Meter number not found.', { field: 'meter' });
    return { name: d.customer_name, address: d.address || '' };
  },
  /** @returns {{ name: string, currentPackage: string, dueDate: string }} */
  async verifySmartcard({ provider, iuc }) {
    const d = await call('/verify-smartcard', { provider, iuc });
    return { name: d.customer_name, currentPackage: d.current_bouquet, dueDate: d.due_date };
  },
  /** @returns {{ providerRef: string }} */
  async buyData({ network, phone, plan, ref }) { return { providerRef: (await call('/data', { network, phone, plan: plan.size, request_id: ref })).reference }; },
  /** @returns {{ providerRef: string }} */
  async buyAirtime({ network, phone, amount, ref }) { return { providerRef: (await call('/airtime', { network, phone, amount, request_id: ref })).reference }; },
  /** @returns {{ providerRef: string, token?: string, units?: number }} */
  async payElectricity({ disco, type, meter, amount, phone, ref }) {
    const d = await call('/electricity', { disco, type, meter, amount, phone, request_id: ref });
    return { providerRef: d.reference, token: d.token, units: d.units };
  },
  /** @returns {{ providerRef: string, activeUntil?: string }} */
  async payCable({ provider, iuc, packageName, ref }) { return { providerRef: (await call('/cable', { provider, iuc, package: packageName, request_id: ref })).reference }; },
  /** @returns {{ providerRef: string, pins: {pin: string, serial: string}[] }} */
  async buyExamPins({ exam, quantity, profileCode, ref }) {
    const d = await call('/exam', { exam: exam.id, quantity, profile_code: profileCode, request_id: ref });
    return { providerRef: d.reference, pins: d.pins };
  },
};
