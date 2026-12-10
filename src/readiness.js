// Go-live safety checks. In production (NODE_ENV=production) the server refuses to start while any
// "blocker" is present, because each one would lose money or lock customers out. Warnings are shown
// in the server log and in Admin › Settings.
import config from './config.js';
import { mailIsLive } from './mailer.js';
import { aiKeyProblem } from './assistant.js';

export function readinessChecks() {
  const blockers = [], warnings = [];
  const live = !config.demoMode;

  if (config.provider === 'clubkonnect' && (!process.env.CLUBKONNECT_USER_ID || !process.env.CLUBKONNECT_API_KEY)) {
    blockers.push('VTU_PROVIDER is "clubkonnect" but CLUBKONNECT_USER_ID / CLUBKONNECT_API_KEY are missing in .env.');
  }
  if (config.demoMode && config.provider !== 'mock') {
    warnings.push('A real VTU provider is connected while DEMO_MODE is on: free demo top-ups are switched off automatically, so test by crediting a wallet in Admin › Customers (it uses your real provider balance).');
  }
  if (!config.paystack.secretKey) {
    warnings.push('PAYSTACK_SECRET_KEY is not set: customers can’t fund their wallets by card or bank transfer yet. Paste your Paystack secret key (sk_live_…) into .env and restart.');
  } else if (!config.paystack.webhookSecret) {
    warnings.push('PAYSTACK_WEBHOOK_SECRET is not set: payments are still confirmed when customers return and every 5 minutes, but set the webhook for instant crediting.');
  }
  if (live && config.provider === 'mock') {
    blockers.push('VTU_PROVIDER is "mock" with DEMO_MODE=false: customers would pay real money for simulated deliveries. Connect a real provider (see src/providers/template.js).');
  }
  if (live && config.requireEmailVerification && !mailIsLive()) {
    blockers.push('Email verification is required but no email service is set up (MAIL_PROVIDER + API key): new customers could never verify. Set up Resend or Brevo.');
  }
  if (!config.adminEmail) {
    (config.isProd ? blockers : warnings).push('ADMIN_EMAIL is empty: nobody can be the store owner or open the admin panel.');
  }
  // Only relevant for the old generic gateway hook; with Paystack connected it isn't used at all.
  if (live && !config.paystack.secretKey && (!config.paymentWebhookSecret || config.paymentWebhookSecret === 'change-me')) {
    warnings.push('PAYMENT_WEBHOOK_SECRET is not set: wallets can only be funded by admins manually until the payment gateway is connected.');
  }
  if (config.demoMode && config.provider !== 'mock') {
    warnings.push('DEMO_MODE is on: verification codes and reset links are shown on screen. Connect a payment gateway, then set DEMO_MODE=false before taking real customers.');
  } else if (config.demoMode) {
    warnings.push('DEMO_MODE is on: anyone can top up their wallet for free, and codes and reset links are shown on screen. Set DEMO_MODE=false before taking real customers.');
  }
  if (config.demoMode && config.provider === 'mock') {
    warnings.push('VTU_PROVIDER is "mock": data, airtime, tokens and PINs are simulated, not really delivered.');
  }
  if (!mailIsLive()) {
    warnings.push('No email service is set up (MAIL_PROVIDER): verification codes, admin codes and reset links are only printed in the server log.');
  }
  if (aiKeyProblem.rejected) {
    warnings.push(`The ${config.ai.provider} AI key was rejected (${aiKeyProblem.message.replace(/^\w+ \d+: /, '').slice(0, 120)}). The chat is paused and retries by itself every 15 minutes. If this keeps showing, put a new key in ${config.ai.keyName}.`);
  }
  if (!config.ai.keys[config.ai.provider]) {
    warnings.push(`${config.ai.keyName} is not set: the AI assistant is hidden. For free AI, get a Gemini key at aistudio.google.com and set GEMINI_API_KEY.`);
  }
  if (config.savings.enabled) {
    warnings.push('Invest & Earn is on: holding customers’ savings and paying interest may require a CBN licence or a licensed partner (e.g. a microfinance bank). The profit is paid from your own funds; see Admin › Overview for what you owe.');
  }
  if (config.alerts.emailBackup && config.adminEmail && (process.env.BACKUP_PASSWORD || '').length < 12) {
    warnings.push('BACKUP_PASSWORD is not set: the nightly encrypted backup can’t be emailed to you. Set a long password (12+ characters) and keep a copy somewhere safe.');
  }
  if (config.isProd && !config.secureCookies) {
    warnings.push('SECURE_COOKIES is off in production: login cookies can travel over plain HTTP. Serve the site over HTTPS and set SECURE_COOKIES=true.');
  }
  if (config.isProd && /localhost|127\.0\.0\.1/.test(config.publicUrl)) {
    warnings.push(`PUBLIC_URL is ${config.publicUrl}: password-reset links in emails won’t work for customers. Set it to your real https:// address.`);
  }
  if (config.isProd && config.mockFailureRate > 0) {
    warnings.push('MOCK_FAILURE_RATE is above 0 in production.');
  }
  return { blockers, warnings };
}
