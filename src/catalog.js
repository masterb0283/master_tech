// Static catalog. Data plan prices live in the database (editable from the admin panel);
// these defaults seed the database on first run.

export const NETWORKS = {
  MTN: ['0703', '0706', '0803', '0806', '0810', '0813', '0814', '0816', '0903', '0906', '0913', '0916', '0704', '07025', '07026'],
  Airtel: ['0701', '0708', '0802', '0808', '0812', '0901', '0902', '0904', '0907', '0912', '0911'],
  Glo: ['0705', '0805', '0807', '0811', '0815', '0905', '0915'],
  '9mobile': ['0809', '0817', '0818', '0908', '0909'],
};

export const PLAN_TYPES = ['SME', 'Corporate', 'Gifting', 'CG', 'Awoof'];

export const DEFAULT_PLANS = [
  ['MTN', 'SME', '500MB', 380, '30 days'], ['MTN', 'SME', '1GB', 560, '30 days'], ['MTN', 'SME', '2GB', 1120, '30 days'],
  ['MTN', 'SME', '3GB', 1680, '30 days'], ['MTN', 'SME', '5GB', 2800, '30 days'], ['MTN', 'SME', '10GB', 5600, '30 days'],
  ['MTN', 'Corporate', '1GB', 590, '30 days'], ['MTN', 'Corporate', '2GB', 1180, '30 days'], ['MTN', 'Corporate', '5GB', 2950, '30 days'], ['MTN', 'Corporate', '10GB', 5900, '30 days'],
  ['MTN', 'Gifting', '1GB', 500, '1 day'], ['MTN', 'Gifting', '2.5GB', 900, '2 days'], ['MTN', 'Gifting', '6GB', 2500, '7 days'], ['MTN', 'Gifting', '20GB', 7500, '30 days'],
  ['Airtel', 'Corporate', '500MB', 330, '30 days'], ['Airtel', 'Corporate', '1GB', 620, '30 days'], ['Airtel', 'Corporate', '2GB', 1240, '30 days'],
  ['Airtel', 'Corporate', '5GB', 3100, '30 days'], ['Airtel', 'Corporate', '10GB', 6200, '30 days'],
  ['Airtel', 'Gifting', '1.5GB', 1000, '7 days'], ['Airtel', 'Gifting', '3GB', 1500, '30 days'], ['Airtel', 'Gifting', '10GB', 5000, '30 days'],
  ['Glo', 'Corporate', '1GB', 450, '30 days'], ['Glo', 'Corporate', '2GB', 900, '30 days'], ['Glo', 'Corporate', '3GB', 1350, '30 days'],
  ['Glo', 'Corporate', '5GB', 2250, '30 days'], ['Glo', 'Corporate', '10GB', 4500, '30 days'],
  ['Glo', 'Gifting', '2.6GB', 1000, '30 days'], ['Glo', 'Gifting', '5GB', 1500, '30 days'], ['Glo', 'Gifting', '10GB', 2500, '30 days'],
  ['9mobile', 'Corporate', '500MB', 300, '30 days'], ['9mobile', 'Corporate', '1GB', 500, '30 days'], ['9mobile', 'Corporate', '2GB', 1000, '30 days'],
  ['9mobile', 'Corporate', '5GB', 2500, '30 days'],
  ['9mobile', 'Gifting', '1.5GB', 1000, '30 days'], ['9mobile', 'Gifting', '4.5GB', 2000, '30 days'],
];

export const DISCOS = [
  { id: 'ikedc', name: 'Ikeja Electric', short: 'IKEDC' },
  { id: 'ekedc', name: 'Eko Electric', short: 'EKEDC' },
  { id: 'aedc', name: 'Abuja Electric', short: 'AEDC' },
  { id: 'ibedc', name: 'Ibadan Electric', short: 'IBEDC' },
  { id: 'phed', name: 'Port Harcourt Electric', short: 'PHED' },
  { id: 'eedc', name: 'Enugu Electric', short: 'EEDC' },
  { id: 'kedco', name: 'Kano Electric', short: 'KEDCO' },
  { id: 'jed', name: 'Jos Electric', short: 'JED' },
  { id: 'kaedco', name: 'Kaduna Electric', short: 'KAEDCO' },
  { id: 'bedc', name: 'Benin Electric', short: 'BEDC' },
];

export const CABLE = {
  DStv: [['Padi', 4400], ['Yanga', 6000], ['Confam', 11000], ['Compact', 19000], ['Compact Plus', 30000], ['Premium', 44500]],
  GOtv: [['Smallie', 1900], ['Jinja', 3900], ['Jolli', 5800], ['Max', 8500], ['Supa', 11400], ['Supa+', 16800]],
  StarTimes: [['Nova', 2100], ['Basic', 4000], ['Smart', 5100], ['Classic', 6000], ['Super', 9800]],
};

export const EXAMS = [
  { id: 'waec', name: 'WAEC Result Checker', short: 'WAEC', price: 3900 },
  { id: 'neco', name: 'NECO Result Token', short: 'NECO', price: 1300 },
  { id: 'nabteb', name: 'NABTEB Result Checker', short: 'NABTEB', price: 1000 },
  { id: 'jamb', name: 'JAMB UTME e-PIN', short: 'JAMB', price: 7700, jamb: true },
  { id: 'jambmock', name: 'JAMB UTME e-PIN with mock exam', short: 'JAMB + mock', price: 9200, jamb: true },
];

export const SERVICES = ['data', 'airtime', 'electricity', 'cable', 'exam', 'recharge', 'betting', 'internet', 'sms', 'boost', 'otp', 'accounts', 'games', 'giftcards'];
export const ALL_TXN_SERVICES = [...SERVICES, 'transfer', 'withdrawal', 'funding', 'bonus', 'referral', 'refund', 'admin', 'sellairtime', 'savings', 'rewards', 'agent', 'reserve'];

/* ---------------- Airtime to cash ----------------
   How a customer sends airtime to another number on each network. {number}, {amount} and {pin} are filled in
   on screen. Networks change these from time to time, so the codes are shown with a "check with your network" note. */
export const SELL_CODES = {
  MTN: { code: '*600*{number}*{amount}*{pin}#', help: 'Your MTN transfer PIN is 0000 until you change it. Change it first with *600*0000*NEWPIN*NEWPIN#.' },
  Airtel: { code: '*432#', help: 'Dial *432#, choose “Airtime transfer”, then enter the number, the amount and your Airtel transfer PIN.' },
  Glo: { code: '*131*{number}*{amount}*{pin}#', help: 'Your Glo transfer PIN is 00000 until you change it. Change it first with *132*00000*NEWPIN*NEWPIN#.' },
  '9mobile': { code: '*223*{pin}*{amount}*{number}#', help: 'Your 9mobile transfer PIN is 0000 until you change it.' },
};

export const BANKS = [
  'Access Bank', 'Carbon', 'Citibank', 'Ecobank', 'Fidelity Bank', 'First Bank', 'FCMB', 'Globus Bank', 'GTBank', 'Jaiz Bank',
  'Keystone Bank', 'Kuda', 'Moniepoint', 'Opay', 'Optimus Bank', 'Paga', 'PalmPay', 'Parallex Bank', 'Polaris Bank', 'Premium Trust Bank',
  'Providus Bank', 'Stanbic IBTC', 'Standard Chartered', 'Sterling Bank', 'SunTrust Bank', 'Taj Bank', 'Titan Trust Bank', 'UBA',
  'Union Bank', 'Unity Bank', 'VFD Microfinance Bank', 'Wema Bank (ALAT)', 'Zenith Bank',
];
