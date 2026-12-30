// Terms of use and Privacy policy: one text, used by the pop-up in the app and by the plain pages
// /terms and /privacy (Google sign-in and app stores need real page addresses for these).
import config from './config.js';
import { shell } from './help.js';

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const LEGAL_TITLES = { terms: 'Terms of use', privacy: 'Privacy policy', 'delete-account': 'Delete your account' };

/** The text as HTML paragraphs. */
export function legalHTML(type) {
  if (type === 'terms') return `
      <p><strong>Wallet.</strong> Wallet funds are used to pay for services on Master VTU. You can send wallet money to another Master VTU customer, and withdraw it to a bank account in your own name for the fee shown before you confirm. Money added in the last ${config.withdraw.holdHours ?? 24} hours, and bonuses, cashback and referral rewards that haven’t been used up on purchases, can’t be withdrawn. We may hold or decline a withdrawal to an account that isn’t in your name, or that we suspect is linked to fraud; a declined withdrawal is returned to your wallet in full, fee included.</p>
      <p><strong>Auto top-ups and bulk orders.</strong> Auto top-ups are bought from your wallet on the scheduled date at that day’s price, and are skipped if your wallet is short. Bulk orders are bought one number at a time; numbers that fail are refunded. Check numbers carefully: delivered airtime and data can’t be reversed.</p>
      <p><strong>Requests and money links.</strong> A money request never takes money: you choose to pay or decline it. When you send money by link, the amount is held from your wallet at once; whoever opens the link first can claim it, so share it only with the person you mean. Links not claimed within 7 days, or cancelled by you, are refunded to your wallet in full.</p>
      <p><strong>Telegram.</strong> If you connect Telegram, the Telegram account you connect can see your balance and history and start payments. Every payment still needs your transaction PIN, and money sent from Telegram has a daily limit. You can switch this off or disconnect at any time in Settings.</p>
      <p><strong>Developer API.</strong> Your API key works like your password and PIN: anyone with it can spend your wallet balance. Keep it secret and turn it off at once if it leaks. You are responsible for orders placed with your key.</p>
      <p><strong>Delivery.</strong> Orders are delivered to the phone, meter or smartcard number you enter. Please double-check details — completed deliveries to a wrong number can’t be reversed.</p>
      <p><strong>Failed orders.</strong> If a provider can’t complete an order, the amount is refunded to your wallet automatically.</p>
      <p><strong>Wallet funding.</strong> Payments are processed by Paystack. A small payment charge, shown before you pay, covers the processing fee.</p>
      <p><strong>Rewards and agents.</strong> The welcome gift stays locked, and cannot be spent or withdrawn, until the friends you referred have made the qualifying purchases shown in the app. Referral bonuses are paid only after the referred friend has made qualifying purchases. Welcome gifts, cashback and referral rewards are promotional, can change or end at any time, and may be reversed for refunded orders or misuse. The agent upgrade fee is a one-off charge.</p>
      <p><strong>Selling airtime.</strong> Airtime sales are checked by our team before payment. Airtime must come from a SIM registered in your own name; we may decline sales we can’t verify.</p>
      ${config.demoMode ? '<p><strong>Demo mode.</strong> This deployment simulates payments and deliveries.</p>' : ''}`;
  if (type === 'privacy') return `
      <p><strong>What we store.</strong> Your name, email, phone number, saved beneficiaries and transaction history. If you sell airtime or withdraw, also the bank account you choose for payouts (and, for airtime sales, the SIM’s registered name). To help us improve the site we count page visits on our own server, without cookies and without third-party trackers; visitor counts can’t be used to follow you from day to day.</p>
      <p><strong>Emails we send.</strong> Security emails (codes, sign-in alerts) always. Receipts and account updates, and an occasional reminder if you haven’t bought anything for a few days; you can turn either off under Profile &amp; settings, and every reminder has an unsubscribe link. We never sell or share your email.</p>
      <p><strong>Signing in with Google.</strong> If you choose “Continue with Google”, Google tells us your name, email address and Google account ID, and confirms your email. We don’t get your Google password or anything else from your Google account.</p>
<p><strong>Telegram.</strong> If you connect Telegram, we store your Telegram user ID and name to send you messages, and Telegram carries the chat between you and our bot. Your PIN is never sent in the chat. Disconnecting in Settings removes the link.</p>
<p><strong>Payments.</strong> Card and bank payments are handled by Paystack. We never see or store your card details.</p>
      <p><strong>Chat assistant.</strong> Messages you send to the chat assistant, with your balance and recent orders so it can help you, are processed by our AI service provider. Don’t share passwords or PINs in the chat.</p>
      <p><strong>Security.</strong> Passwords and transaction PINs are stored as salted one-way hashes, never in plain text.</p>
      <p><strong>Deleting your account.</strong> You can delete your account yourself in the app (Profile › Personal information › Delete account), or ask us to: see <a href="/delete-account">how to delete your account</a>.</p>
      <p><strong>Contact.</strong> Questions about your data: ${esc(config.support.email)}.</p>`;
  // Google Play asks for a web page where people can ask for their account and data to be deleted.
  if (type === 'delete-account') return `
      <p>You can delete your ${esc(config.brand)} account and the personal data in it at any time.</p>
      <p><strong>In the app (fastest).</strong> Log in, open <strong>Profile</strong> (the person icon), tap <strong>Personal information</strong>, then tap <strong>Delete</strong> next to “Delete account”. Enter your password (or your 4-digit PIN if you signed up with Google) and type DELETE. It happens at once.</p>
      <p><strong>Can’t log in?</strong> Email <a href="mailto:${esc(config.support.email)}?subject=Delete%20my%20account">${esc(config.support.email)}</a> from the email address on your account, with the subject “Delete my account” and the phone number you signed up with. We confirm it is you and delete the account within 7 days.</p>
      <p><strong>Before you delete.</strong> Withdraw or spend any money left in your wallet: an account with money in it can’t be deleted. Orders still processing, savings that haven’t matured and withdrawals on the way must finish first. Unused rewards and check-in points are given up.</p>
      <p><strong>What is deleted.</strong> Your name, email address, phone number, password and PIN, saved beneficiaries, profile photo, linked Telegram and WhatsApp, fingerprint/Face ID logins, notification settings and your dedicated bank account number. You can’t sign in to the account again.</p>
      <p><strong>What is kept.</strong> Records of past orders, payments and withdrawals (amounts, dates, references), without your name or contact details, because financial law requires us to keep them (normally for up to 6 years).</p>`;
  return null;
}

/** The plain page at /terms or /privacy. */
export function legalPage(type) {
  const body = legalHTML(type);
  if (!body) return null;
  return shell({ title: `${LEGAL_TITLES[type]} · ${config.brand}`, desc: `${config.brand} ${LEGAL_TITLES[type].toLowerCase()}.`, path: '/' + type,
    body: `<h1>${LEGAL_TITLES[type]}</h1><div class="legal">${body}</div><p><a href="/">← Back to ${esc(config.brand)}</a></p>` });
}
