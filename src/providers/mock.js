// Mock VTU provider — simulates a real aggregator so the whole app works end-to-end.
// Every method mirrors what a real provider adapter must implement (see ./template.js).
import config from '../config.js';
import { HttpError, ProviderError, pseudoPick, randomDigits, sleep } from '../util.js';

const NAMES = ['Adebayo Ogunleye', 'Chiamaka Eze', 'Ibrahim Musa', 'Funke Adeyemi', 'Emeka Nwosu', 'Aisha Bello', 'Tunde Bakare', 'Ngozi Okafor', 'Yusuf Abdullahi', 'Blessing Etim'];
const STREETS = ['Allen Avenue, Ikeja', 'Bode Thomas St, Surulere', 'Wuse 2, Abuja', 'Ring Road, Ibadan', 'Trans-Amadi, Port Harcourt', 'Independence Layout, Enugu', 'Zoo Road, Kano', 'Rayfield, Jos'];

const latency = () => sleep(400 + Math.random() * 600);
const ref = () => 'MOCK-' + Date.now().toString(36).toUpperCase() + randomDigits(4);
async function deliver() {
  await latency();
  if (Math.random() < config.mockFailureRate) throw new ProviderError('Mock provider: simulated delivery failure', { definite: true });
  return ref();
}

export default {
  name: 'mock',

  async verifyMeter({ disco, meter }) {
    await latency();
    if (meter.startsWith('000')) throw new HttpError(404, 'Meter number not found for this DisCo.', { field: 'meter' });
    return { name: pseudoPick(meter, NAMES), address: pseudoPick(meter + disco, STREETS) };
  },

  async verifySmartcard({ provider, iuc, packages }) {
    await latency();
    if (iuc.startsWith('000')) throw new HttpError(404, 'Smartcard/IUC number not found.', { field: 'iuc' });
    const due = new Date(Date.now() + ((parseInt(iuc.slice(-2), 10) % 20) - 5) * 86400_000);
    return { name: pseudoPick(iuc, NAMES), currentPackage: pseudoPick(iuc + provider, packages)[0], dueDate: due.toISOString() };
  },

  async buyData() { return { providerRef: await deliver() }; },
  async verifyBetting({ customerId }) {
    await latency();
    if (customerId.startsWith('000')) throw new HttpError(404, 'Betting account not found. Check the customer ID and company.', { field: 'customerId' });
    return { name: pseudoPick(customerId, NAMES) };
  },
  async fundBetting() { return { providerRef: await deliver() }; },
  async verifySmile({ account }) {
    await latency();
    if (account.startsWith('000')) throw new HttpError(404, 'Smile account not found. Check the number and try again.', { field: 'account' });
    return { name: pseudoPick(account, NAMES) };
  },
  async buySmile() { return { providerRef: await deliver() }; },
  async buyAirtime() { return { providerRef: await deliver() }; },

  async payElectricity({ type, amount }) {
    const providerRef = await deliver();
    if (type === 'postpaid') return { providerRef };
    return { providerRef, token: randomDigits(20).match(/.{4}/g).join('-'), units: +(amount / config.fees.tariffPerKwh).toFixed(1) };
  },

  async payCable() {
    const providerRef = await deliver();
    const until = new Date(); until.setMonth(until.getMonth() + 1);
    return { providerRef, activeUntil: until.toISOString() };
  },

  async buyExamPins({ exam, quantity }) {
    const providerRef = await deliver();
    const pins = Array.from({ length: quantity }, () => ({ pin: randomDigits(12).match(/.{4}/g).join('-'), serial: exam.short.slice(0, 3) + randomDigits(9) }));
    return { providerRef, pins };
  },

  async buyRechargePins({ quantity }) {
    const providerRef = await deliver();
    const batch = randomDigits(5);
    return { providerRef, pins: Array.from({ length: quantity }, () => ({ pin: randomDigits(16), serial: randomDigits(17), batch })) };
  },
};
