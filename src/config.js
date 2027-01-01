import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AsyncLocalStorage } from 'node:async_hooks';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
try { process.loadEnvFile(path.join(root, '.env')); } catch { /* no .env file — use defaults */ }

const env = process.env;
const str = (v, d) => (v == null || v === '' ? d : String(v));
const num = (v, d) => (v == null || v === '' || Number.isNaN(Number(v)) ? d : Number(v));
const bool = (v, d) => (v == null || v === '' ? d : /^(1|true|yes|on)$/i.test(v));

const isProd = env.NODE_ENV === 'production';

// Dates ("today", charts, receipts) use Nigerian time even when the server runs in UTC.
if (!env.TZ) process.env.TZ = 'Africa/Lagos';

const config = {
  root,
  isProd,
  brand: 'Master VTU',
  port: num(env.PORT, 3000),
  publicUrl: str(env.PUBLIC_URL, `http://localhost:${num(env.PORT, 3000)}`).replace(/\/$/, ''),
  dbFile: path.resolve(root, str(env.DB_FILE, './data/master-tech.db')),
  // Demo mode (free instant top-ups, codes shown on screen) is OFF in production unless explicitly turned on.
  demoMode: bool(env.DEMO_MODE, !isProd),
  adminEmail: str(env.ADMIN_EMAIL, '').trim().toLowerCase(),
  secureCookies: bool(env.SECURE_COOKIES, isProd),
  // Hosts like Render/Railway/Heroku put a proxy in front of the app; without this every visitor would share
  // the proxy's IP (one rate limit for everybody). On by default in production.
  trustProxy: bool(env.TRUST_PROXY, isProd),
  // How many proxies sit in front of the app. Railway has two (its edge server, then its internal network), measured
  // 2026-12-09: with 1, every visitor looked like the edge server and shared one rate limit. Railway replaces any
  // X-Forwarded-For a visitor sends, so the address it passes on can't be faked.
  proxyHops: Math.max(1, Math.floor(num(env.TRUST_PROXY_HOPS, 2))),
  sessionDays: num(env.SESSION_DAYS, 30),
  backupKeep: Math.max(0, Math.floor(num(env.BACKUP_KEEP, 7))),
  support: {
    phone: str(env.SUPPORT_PHONE, '+234 800 000 0000'),
    phone2: str(env.SUPPORT_PHONE2, ''), // optional second line for calls only (empty = hidden)
    email: str(env.SUPPORT_EMAIL, 'support@example.com'),
    whatsapp: str(env.SUPPORT_WHATSAPP, '2348000000000'),
    address: str(env.SUPPORT_ADDRESS, 'Lagos, Nigeria'),
    // Optional trust details shown in the footer / About us (empty = hidden)
    cac: str(env.CAC_NUMBER, ''), instagram: str(env.SOCIAL_INSTAGRAM, ''), facebook: str(env.SOCIAL_FACEBOOK, ''),
    twitter: str(env.SOCIAL_X, ''), tiktok: str(env.SOCIAL_TIKTOK, ''), waChannel: str(env.SOCIAL_WHATSAPP_CHANNEL, ''),
  },
  // Play Store app: package name and the SHA-256 signing fingerprint(s) from Play Console (comma-separated). Empty = off.
  // Bulk SMS through BulkSMSNigeria. No token = Bulk SMS is off. BULKSMS_SANDBOX=true uses their free test mode.
  // Google sign-in ("Continue with Google"). Both from Google Cloud Console › Credentials › OAuth client (Web). Empty = off.
  google: { clientId: str(env.GOOGLE_CLIENT_ID, ''), clientSecret: str(env.GOOGLE_CLIENT_SECRET, '') },
  // Bigisub: Bulk SMS (when no BulkSMSNigeria token) and Social Boost. Key from Bigisub › Settings › API.
  bigisub: { key: str(env.BIGISUB_API_KEY, '') },
  termii: { key: str(env.TERMII_API_KEY, ''), baseUrl: str(env.TERMII_BASE_URL, 'https://v4.api.termii.com'), channel: str(env.TERMII_CHANNEL, 'generic') },
  // Social Boost: price = Bigisub's cost + this markup; every order costs at least minCharge (₦).
  boost: { markupPercent: num(env.BOOST_MARKUP, 30), minCharge: num(env.BOOST_MIN_CHARGE, 100) },
  // Peyflex: virtual numbers for OTP codes. Key from Peyflex › API.
  peyflex: { key: str(env.PEYFLEX_API_KEY, '') },
  // Game top-ups and gift cards (from Gsubz): our price = Gsubz's price + markupPercent, at least + minProfit (₦).
  shop: { markupPercent: num(env.SHOP_MARKUP, 5), minProfit: num(env.SHOP_MIN_PROFIT, 50) },
  // Data plan list: offer "10GB (5GB × 2)" when two bundles are cheaper than any single plan of that size, and hide a
  // plan when the same data for the same days is at least 25% cheaper in another type (src/planCombos.js).
  dataCombos: bool(env.DATA_COMBOS, true),
  hideDearPlans: bool(env.HIDE_DEAR_PLANS, true),
  sizzle: { key: str(env.SIZZLE_API_KEY, '') }, // Sizzle Social: more Social Boost services (alongside Bigisub) and Buy accounts
  // Buy accounts: our price per account = Sizzle's cost + markup, at least + minProfit (₦), rounded up to ₦10.
  accounts: { markupPercent: num(env.ACCOUNTS_MARKUP, 20), minProfit: num(env.ACCOUNTS_MIN_PROFIT, 100) },
  // Virtual numbers from 5SIM (used instead of Peyflex when set). Prices are in dollars: FIVESIM_NGN_RATE naira per $1.
  fivesim: { key: str(env.FIVESIM_API_KEY, ''), ngnRate: num(env.FIVESIM_NGN_RATE, 1600) },
  // Husmodata: only its balance is shown (Admin › Money) for now.
  // Third data supplier. Orders go there only when HUSMODATA_ENABLED=true; the cheapest supplier per plan is tried first.
  husmodata: { bills: bool(env.HUSMODATA_BILLS, true), airtime: bool(env.HUSMODATA_AIRTIME, true), key: str(env.HUSMODATA_API_KEY, ''), enabled: bool(env.HUSMODATA_ENABLED, false) },
  airtimenigeria: { key: str(env.AIRTIMENIGERIA_API_KEY, ''), enabled: bool(env.AIRTIMENIGERIA_ENABLED, true) },
  // More data suppliers (cheapest first, like Husmodata). Each sells only when switched on with ..._ENABLED=true.
  gsubz: { key: str(env.GSUBZ_API_KEY, ''), enabled: bool(env.GSUBZ_ENABLED, false), numbers: bool(env.GSUBZ_NUMBERS, true), shop: bool(env.GSUBZ_SHOP, true), sms: bool(env.GSUBZ_SMS, true), bills: bool(env.GSUBZ_BILLS, true), airtime: bool(env.GSUBZ_AIRTIME, true), smsCost: num(env.GSUBZ_SMS_COST, 5) }, // numbers / shop (games, gift cards): need only the key // numbers: Gsubz sells the virtual numbers
  datagift: { key: str(env.DATAGIFT_API_KEY, ''), enabled: bool(env.DATAGIFT_ENABLED, false) },
  vtuagent: { key: str(env.VTUAGENT_API_KEY, ''), enabled: bool(env.VTUAGENT_ENABLED, false) },
  // Virtual numbers: price = Peyflex's price + markup, at least + minProfit (₦).
  otp: { markupPercent: num(env.OTP_MARKUP, 20), minProfit: num(env.OTP_MIN_PROFIT, 150) },
  sms: { provider: str(env.SMS_PROVIDER, ''), token: str(env.BULKSMS_API_TOKEN, ''), sandbox: bool(env.BULKSMS_SANDBOX, false), defaultSender: str(env.SMS_DEFAULT_SENDER, 'MasterVTU') },
  android: { package: str(env.ANDROID_PACKAGE, ''), sha256: str(env.ANDROID_SHA256, '').split(',').map(x => x.trim().toUpperCase()).filter(Boolean) },
  fees: {
    welcomeBonus: num(env.WELCOME_BONUS, 1000),
    // First purchase bonus: ₦ put in a customer's wallet after their first successful purchase of at least
    // firstBuyMinSpend (₦), once. Spendable, not withdrawable. 0 = off.
    firstBuyBonus: num(env.FIRST_BUY_BONUS, env.NODE_TEST_CONTEXT ? 0 : 100), // off in other tests (their balances are exact); test/firstbuy.test.js turns it on
    firstBuyMinSpend: num(env.FIRST_BUY_MIN_SPEND, 1000),
    // The welcome gift stays locked until the customer has referred this many friends who each bought at least
    // welcomeMinSpend (₦) on the app. 0 friends = paid straight into the wallet on email verification.
    welcomeReferrals: num(env.WELCOME_GIFT_REFERRALS, 3),
    welcomeMinSpend: num(env.WELCOME_GIFT_MIN_SPEND, 1000),
    referralBonus: num(env.REFERRAL_BONUS, 200),
    // The referral bonus is paid once the referred friend's successful purchases reach this total (₦).
    referralMinSpend: num(env.REFERRAL_MIN_SPEND, 1000),
    airtimeDiscount: num(env.AIRTIME_DISCOUNT, 0.02),
    electricityFee: num(env.ELECTRICITY_FEE, 100),
    cableFee: num(env.CABLE_FEE, 100),
    smsPrice: num(env.SMS_PRICE, 7.5), // ₦ customers pay per SMS page per number (Bulk SMS)
    smsCost: num(env.SMS_COST, 6.98),  // ₦ BulkSMSNigeria charges you per page (₦6.49 + VAT), for profit reports
    bettingFee: num(env.BETTING_FEE, 20), // ₦ service fee per betting top-up (ClubKonnect's own discount is only 0.05%)
    minFunding: num(env.MIN_FUNDING, 100),
    maxFunding: num(env.MAX_FUNDING, 1_000_000),
    tariffPerKwh: num(env.TARIFF_PER_KWH, 209.5),
    // Card/bank funding charge added on top (to cover the payment gateway fee). Check your Paystack pricing.
    fundingFeePercent: num(env.FUNDING_FEE_PERCENT, 1.5),
    fundingFeeFlat: num(env.FUNDING_FEE_FLAT, 100),
    fundingFeeWaiveBelow: num(env.FUNDING_FEE_WAIVE_BELOW, 2500), // no flat part for smaller payments
    fundingFeeCap: num(env.FUNDING_FEE_CAP, 2000),
  },
  // Email (verification codes, admin sign-in codes, password resets)
  requireEmailVerification: bool(env.REQUIRE_EMAIL_VERIFICATION, true),
  // Sign-up codes by SMS as well as email (the customer chooses). Costs the shop one SMS per code; capped per day.
  signupSms: bool(env.SIGNUP_SMS, true), signupSmsDaily: Number(env.SIGNUP_SMS_DAILY) || 300,
  // WhatsApp assistant (Meta WhatsApp Business Platform, Cloud API). Off until WA_TOKEN, WA_PHONE_ID, WA_APP_SECRET and
  // WA_VERIFY_TOKEN are set. The PIN box (a WhatsApp Flow) also needs WA_PIN_FLOW_ID and WA_FLOW_PRIVATE_KEY (PEM).
  // Telegram customer bot (src/tgbot.js): a separate bot from the owner's alert bot (TELEGRAM_BOT_TOKEN).
  tgbot: { token: str(env.TG_BOT_TOKEN, ''), sendDaily: Math.max(0, Number(env.TG_SEND_DAILY ?? 20000) || 0) }, // ₦ a day a customer can send from Telegram
  whatsapp: {
    token: str(env.WA_TOKEN, ''), phoneId: str(env.WA_PHONE_ID, ''), appSecret: str(env.WA_APP_SECRET, ''), verifyToken: str(env.WA_VERIFY_TOKEN, ''),
    number: str(env.WA_NUMBER, '').replace(/\D/g, ''), // the WhatsApp number customers message, e.g. 2348012345678
    flowId: str(env.WA_PIN_FLOW_ID, ''), flowKey: str(env.WA_FLOW_PRIVATE_KEY, '').replace(/\\n/g, '\n'), flowKeyPass: str(env.WA_FLOW_KEY_PASSPHRASE, ''),
    graph: str(env.WA_GRAPH_URL, 'https://graph.facebook.com/v21.0'),
    confirmLimit: Math.max(0, Number(env.WA_CONFIRM_LIMIT ?? 5000) || 0), // ₦ a day a customer can buy with just a tap; above it, the PIN
  },
  mail: {
    provider: str(env.MAIL_PROVIDER, 'console'), // console | resend | brevo
    from: str(env.MAIL_FROM, 'Master VTU <no-reply@example.com>'),
    resendKey: str(env.RESEND_API_KEY, ''),
    brevoKey: str(env.BREVO_API_KEY, ''),
  },
  // Admin panel security
  adminSessionMinutes: Math.max(5, num(env.ADMIN_SESSION_MINUTES, 15)),
  adminIps: str(env.ADMIN_IPS, '').split(',').map(s => s.trim()).filter(Boolean),
  // Editable from Admin › Settings at runtime (these are the defaults)
  services: { data: true, airtime: true, electricity: true, cable: true, exam: true, recharge: true, betting: true, internet: true, sms: true, boost: true, otp: true, accounts: true, games: true, giftcards: true },
  // Recharge card printing: your profit per card (at least ₦3), which networks are sold, and the provider's cost
  // rates (filled in by Sync from ClubKonnect; null = the built-in rates in src/recharge.js).
  recharge: { profit: Math.max(3, num(env.RECHARGE_PROFIT, 3)), networks: { MTN: true, Glo: true, Airtel: true, '9mobile': true }, rates: null },
  maintenance: false,
  signupsOpen: true,
  announcement: '',
  // Printable poster (Admin › Settings › Website QR code › Customise). Empty text = written automatically.
  poster: { headline: '', subheading: '', showPrices: true, showPicture: true, services: [], benefits: [], offer: '', note: '', theme: 'purple' },
  // Airtime to cash: the SIMs that receive customers' airtime, and what share of its value is paid out.
  sellAirtime: {
    enabled: true,
    min: num(env.SELL_AIRTIME_MIN, 500),
    max: num(env.SELL_AIRTIME_MAX, 20_000),
    dailyLimit: num(env.SELL_AIRTIME_DAILY_LIMIT, 50_000),
    networks: {
      MTN: { enabled: !!env.SELL_AIRTIME_MTN, rate: num(env.SELL_AIRTIME_MTN_RATE, 0.8), number: str(env.SELL_AIRTIME_MTN, '') },
      Airtel: { enabled: !!env.SELL_AIRTIME_AIRTEL, rate: num(env.SELL_AIRTIME_AIRTEL_RATE, 0.75), number: str(env.SELL_AIRTIME_AIRTEL, '') },
      Glo: { enabled: !!env.SELL_AIRTIME_GLO, rate: num(env.SELL_AIRTIME_GLO_RATE, 0.7), number: str(env.SELL_AIRTIME_GLO, '') },
      '9mobile': { enabled: !!env.SELL_AIRTIME_9MOBILE, rate: num(env.SELL_AIRTIME_9MOBILE_RATE, 0.7), number: str(env.SELL_AIRTIME_9MOBILE, '') },
    },
  },
  // Save & Earn: customers lock money for a period and get it back with a little profit. `rate` is the profit for the
  // whole period (0.02 = 2%), paid by the store. Editable in Admin › Services & prices.
  savings: {
    enabled: bool(env.SAVINGS_ENABLED, false), // off by default: holding savings and paying interest may need a licence
    minAmount: num(env.SAVINGS_MIN, 1_000),
    maxAmount: num(env.SAVINGS_MAX, 500_000),
    allowEarlyWithdrawal: true, // early withdrawal returns the money without the profit
    plans: [{ days: 30, rate: 0.005 }, { days: 90, rate: 0.02 }, { days: 180, rate: 0.05 }, { days: 365, rate: 0.12 }],
  },
  // Earn: cashback, referral commission and agent prices, all paid from the store's margin.
  // Rates are fractions (0.01 = 1%). Editable in Admin › Services & prices › Rewards & agents.
  rewards: {
    enabled: true,
    cashback: { data: 0.01, airtime: 0, electricity: 0.005, cable: 0.005, exam: 0.005 }, // customers only, not agents
    referralCommission: 0.005, // of every purchase a referred customer makes
    minRedeem: 100,            // ₦ needed before rewards can be moved to the wallet
    agent: {
      enabled: true,
      fee: 1000,               // one-off ₦ upgrade fee, paid from the wallet (0 = free)
      // airtime is the total discount (replaces the normal one); keep it below the provider's airtime cashback
      // (ClubKonnect: 3% on MTN/Airtel), or agent airtime makes no profit.
      discounts: { data: 0.05, airtime: 0.025, cable: 0.01, exam: 0.03 },
      waiveElectricityFee: true,
    },
  },
  // AI customer assistant. Hidden until the chosen AI service has a key; admins can also switch it off.
  // Withdraw to bank (₦): fee (the flat fee, or feePercent % of the amount when more, capped at feeCap), per request and
  // daily limits; money added in the last holdHours can't be withdrawn yet. autoPay: pay safe ones at once through
  // Paystack Transfers (src/withdrawPay.js) up to instantMax each and autoDaily for the whole app a day; alert when the
  // Paystack balance drops below lowBalance.
  // Agents' own stores (src/sites.js): fees (₦), the most an agent may add to your normal price (%), how long their
  // earnings are held before reaching their wallet (hours), and limits for their customers.
  sites: { enabled: bool(env.STORES_ENABLED, false), setupFee: num(env.STORE_SETUP_FEE, 10_000), monthlyFee: num(env.STORE_MONTHLY_FEE, 3_000), maxMarkup: num(env.STORE_MAX_MARKUP, 30),
    holdHours: num(env.STORE_EARNINGS_HOLD_HOURS, 24), autoApprove: bool(env.STORE_AUTO_APPROVE, false), graceDays: num(env.STORE_GRACE_DAYS, 3),
    customerDailyFunding: num(env.STORE_CUSTOMER_DAILY_FUNDING, 200_000), storeDailyFunding: num(env.STORE_DAILY_FUNDING, 2_000_000),
    baseDomain: str(env.STORE_BASE_DOMAIN, '') },
  withdraw: { enabled: bool(env.WITHDRAW_ENABLED, true), fee: num(env.WITHDRAW_FEE, 50), feePercent: num(env.WITHDRAW_FEE_PERCENT, 0.5), feeCap: num(env.WITHDRAW_FEE_CAP, 300),
    min: num(env.WITHDRAW_MIN, 1000), max: num(env.WITHDRAW_MAX, 200_000), daily: num(env.WITHDRAW_DAILY, 300_000), holdHours: num(env.WITHDRAW_HOLD_HOURS, 24),
    autoPay: bool(env.WITHDRAW_AUTO_PAY, false), instantMax: num(env.WITHDRAW_INSTANT_MAX, 20_000), autoDaily: num(env.WITHDRAW_AUTO_DAILY, 300_000), lowBalance: num(env.WITHDRAW_LOW_BALANCE, 20_000) },
  // Customers the owner hasn't ID-checked (Admin › Customers › ID checked): lower daily limits on money going out (₦).
  // 0 = no lower limit. See src/idLimits.js.
  idLimits: { withdrawDaily: num(env.UNCHECKED_WITHDRAW_DAILY, 50_000), transferDaily: num(env.UNCHECKED_TRANSFER_DAILY, 50_000) },
  // Send money between customers (₦): per transfer and per day.
  // Reseller API (/v1): customers create a key in the app and sell data/airtime from their own site or app.
  resellerApi: bool(env.RESELLER_API, true),
  transfer: { enabled: bool(env.TRANSFER_ENABLED, true), min: num(env.TRANSFER_MIN, 50), max: num(env.TRANSFER_MAX, 50_000), daily: num(env.TRANSFER_DAILY, 100_000) },
  // Owner alerts and customer receipts (Admin › Settings › Alerts & emails).
  alerts: {
    lowBalance: num(env.ALERT_LOW_BALANCE, 5000), // email the owner when the VTU provider wallet drops below this (₦, 0 = off)
    dailyReport: bool(env.DAILY_REPORT, true),    // yesterday's summary emailed to the owner each morning
    receipts: bool(env.EMAIL_RECEIPTS, true),     // email customers a receipt after purchases and top-ups
    priceGuard: str(env.PRICE_GUARD, 'raise'),     // daily price check vs every supplier's cost: raise | alert | off
    priceMinProfit: num(env.PRICE_MIN_PROFIT, 10), // ₦ every data plan / exam PIN must earn at least
    dataMarkup: env.DATA_MARKUP != null && env.DATA_MARKUP !== '' && Number(env.DATA_MARKUP) >= 0 && Number(env.DATA_MARKUP) <= 100 ? Number(env.DATA_MARKUP) : null, // % on data plans; empty = the markup of the last admin sync
    emailBackup: bool(env.EMAIL_BACKUP, true),     // email the owner an encrypted database backup every night
    winback: bool(env.WINBACK_EMAILS, true),        // remind customers who haven't bought anything for a while
    winbackDays: num(env.WINBACK_DAYS, 3),          // ...after this many days
    // Signed up but never bought: a reminder on each of these days after sign-up (many never fund or set a PIN).
    newbieDays: String(env.NEWBIE_REMINDER_DAYS || '3,15,25').split(',').map(Number).filter(n => n > 0).sort((a, b) => a - b),
    winbackApproval: bool(env.WINBACK_APPROVAL, true), // they wait in Admin › Reminders until the owner approves them
    dailyNotice: bool(env.DAILY_NOTICE, true),       // one notification a day to every customer about a service (9am)
  },
  assistantEnabled: true,
  whatsappBuying: true, // buying on WhatsApp (Admin › Store switches)
  ai: {
    // gemini (free, default) | groq (free) | anthropic (Claude, paid). If AI_PROVIDER isn't set, the first service
    // with a key is used, in that order.
    provider: str(env.AI_PROVIDER, env.GEMINI_API_KEY ? 'gemini' : env.GROQ_API_KEY ? 'groq' : env.ANTHROPIC_API_KEY ? 'anthropic' : 'gemini').toLowerCase(),
    keys: { gemini: str(env.GEMINI_API_KEY, ''), groq: str(env.GROQ_API_KEY, ''), anthropic: str(env.ANTHROPIC_API_KEY, '') },
    model: '', // set below from AI_MODEL or the provider's default
    dailyLimit: num(env.AI_DAILY_LIMIT, 60),       // messages per signed-in customer per day
    guestHourlyLimit: num(env.AI_GUEST_LIMIT, 15), // messages per visitor (IP) per hour
  },
  provider: str(env.VTU_PROVIDER, 'mock'),
  // Pairgate sells data (its plans are the catalog) and airtime under the main provider's minimum; the main provider is the data backup.
  // When the cheapest data supplier refuses an order, a backup supplier may deliver it for up to this much (₦) more
  // than the customer paid, rather than failing the order. 0 = never at a loss.
  backupMaxLoss: Math.max(0, Number(env.BACKUP_MAX_LOSS ?? 30) || 0),
  // When a cheaper supplier's wallet is out of money, a backup may deliver for up to this much more (never fail for that).
  lowWalletMaxLoss: Math.max(0, Number(env.LOW_WALLET_MAX_LOSS ?? 200) || 0),
  pairgate: {
    enabled: bool(env.PAIRGATE_ENABLED, true),
    networks: str(env.PAIRGATE_NETWORKS, 'MTN,Glo,Airtel,9mobile').split(',').map(s => s.trim()).filter(Boolean),
    planTypes: str(env.PAIRGATE_PLAN_TYPES, 'CG,SME,GIFTING,AWOOF').split(',').map(s => s.trim()).filter(Boolean),
  },
  mockFailureRate: num(env.MOCK_FAILURE_RATE, 0),
  paymentWebhookSecret: str(env.PAYMENT_WEBHOOK_SECRET, ''),
  // Dedicated bank accounts (Paystack DVA): each customer gets their own account number; transfers to it fund the wallet.
  // The charge is taken from the amount received (Paystack charges you about 1%, capped at ₦300).
  dva: { enabled: bool(env.DVA_ENABLED, true), bank: str(env.DVA_BANK, 'wema-bank'), feePercent: num(env.DVA_FEE_PERCENT, 1), feeCap: num(env.DVA_FEE_CAP, 300), feeMin: num(env.DVA_FEE_MIN, 0) },
  paystack: { secretKey: str(env.PAYSTACK_SECRET_KEY, ''), publicKey: str(env.PAYSTACK_PUBLIC_KEY, ''), webhookSecret: str(env.PAYSTACK_WEBHOOK_SECRET, '') },
};


const AI_DEFAULT_MODELS = { gemini: 'gemini-3.5-flash-lite', groq: 'openai/gpt-oss-20b', anthropic: 'claude-opus-5-5' };
config.ai.model = str(env.AI_MODEL, AI_DEFAULT_MODELS[config.ai.provider] || '');
config.ai.defaultModels = AI_DEFAULT_MODELS; // a backup service (used when the main one is busy) runs on its default model
config.ai.keyName = { gemini: 'GEMINI_API_KEY', groq: 'GROQ_API_KEY', anthropic: 'ANTHROPIC_API_KEY' }[config.ai.provider] || 'AI_PROVIDER';

// Agents' stores: while a request on a store (or an email to a store's customer) is handled, config.brand, publicUrl
// and support are the store's own, so every email, SMS and page says the store's name and links back to the store.
// config.mainBrand / config.mainUrl are always yours (admin links, Telegram alerts, store addresses).
export const brandScope = new AsyncLocalStorage();
for (const k of ['brand', 'publicUrl', 'support']) {
  let base = config[k];
  Object.defineProperty(config, k, {
    enumerable: true, configurable: true,
    get: () => { const o = brandScope.getStore(); return o && o[k] !== undefined ? o[k] : base; },
    set: v => { base = v; },
  });
  Object.defineProperty(config, { brand: 'mainBrand', publicUrl: 'mainUrl', support: 'mainSupport' }[k], { enumerable: false, get: () => base });
}

export default config;
