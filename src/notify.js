// Account emails for everything important that happens to a customer.
//   Security notices (password, PIN, account suspended/deleted) are always sent.
//   Everything else follows the customer's "Email receipts & updates" switch (users.email_receipts) and the
//   store-wide receipts switch (Admin › Settings › Alerts & emails).
// Sending never blocks or breaks the action that triggered it.
import config from './config.js';
import { get } from './db.js';
import { mailNotice } from './mailer.js';
import { inbox } from './inbox.js';
import { asSiteOf } from './sites.js';

const N = n => '₦' + Number(n || 0).toLocaleString('en-NG', { maximumFractionDigits: 2 });
const app = path => `${config.publicUrl}/#${path}`;
const help = () => `Wasn’t you, or need help? Contact us${config.support.whatsapp ? ` on WhatsApp (+${config.support.whatsapp})` : ''} or at ${config.support.email}.`;

const TEMPLATES = {
  welcome: (d) => ({ security: false,
    subject: `Welcome to ${config.brand}!`, title: `Welcome, ${d.first}!`,
    intro: `Your ${config.brand} account is ready. Fund your wallet and buy data, airtime, electricity, cable TV, exam PINs and recharge cards in seconds.`,
    rows: [['Your referral code', d.referralCode]],
    note: 'Share your referral code with friends to earn rewards when they buy.', button: [app('app'), 'Open my dashboard'] }),
  passwordChanged: (d) => ({ security: true,
    subject: `Your ${config.brand} password was changed`, title: 'Password changed',
    intro: `Hi ${d.first}, the password for your ${config.brand} account was ${d.reset ? 'reset' : 'changed'} on ${d.when}. You were signed out on other devices.`,
    note: help(), button: [app('login'), 'Log in'] }),
  pinChanged: (d) => ({ security: true,
    subject: `Your ${config.brand} transaction PIN was ${d.first_time ? 'set' : 'changed'}`, title: `Transaction PIN ${d.first_time ? 'set' : 'changed'}`,
    intro: `Hi ${d.first}, the transaction PIN for your ${config.brand} account was ${d.first_time ? 'set' : 'changed'} on ${d.when}.`,
    note: help() }),
  orderRefunded: (d) => ({ security: false,
    subject: `Refunded: ${d.title} (${N(d.amount)})`, title: 'Order not delivered: money refunded',
    intro: `Hi ${d.first}, your order “${d.title}” couldn’t be delivered, so ${N(d.amount)} has been returned to your ${config.brand} wallet.`,
    rows: [...(d.reason ? [['Why', d.reason]] : []), ['Reference', d.ref], ['Refunded', N(d.amount)], ['Wallet balance', N(d.balance)]],
    note: d.reason ? 'Your money is safe in your wallet.' : 'You can try again any time.', button: [app('app/history'), 'See my transactions'] }),
  tryAgainNow: (d) => {
    // The owner's approved (possibly edited) message: {name} → first name, {order} → “the order”.
    const m = d.msg?.title && d.msg?.text ? d.msg : { title: 'It’s available now: you can try again', text: 'We’re sorry for the delay. {order} is available now, so you can try again now.' };
    const fill = s => String(s).replace(/\{name\}/gi, d.first).replace(/\{order\}/gi, `“${d.title}”`);
    return { security: false, subject: `${fill(m.title)}: ${d.title}`.slice(0, 150), title: fill(m.title),
      intro: `Hi ${d.first}, ${fill(m.text)}${d.refunded ? ' The money from your earlier order was returned to your wallet.' : ''}`,
      button: [app(d.link || 'app'), 'Try again now'] };
  },
  walletAdjusted: (d) => ({ security: false,
    subject: `Your wallet was ${d.credit ? 'credited' : 'debited'}: ${d.credit ? '+' : '−'}${N(d.amount)}`, title: d.credit ? 'Wallet credited' : 'Wallet debited',
    intro: `Hi ${d.first}, our team ${d.credit ? 'added' : 'removed'} ${N(d.amount)} ${d.credit ? 'to' : 'from'} your ${config.brand} wallet.`,
    rows: [['Reason', d.note], ['Reference', d.ref], ['Wallet balance', N(d.balance)]], button: [app('app/history'), 'See my transactions'] }),
  referralBonus: (d) => ({ security: false,
    subject: `You earned ${N(d.amount)}: ${d.friend} made their first purchases`, title: 'Referral bonus earned',
    intro: `Hi ${d.first}, your friend ${d.friend} has started buying on ${config.brand}, so ${N(d.amount)} has been added to your wallet. Thank you for spreading the word!`,
    button: [app('app/referrals'), 'Invite more friends'] }),
  giftUnlocked: (d) => ({ security: false,
    subject: `Your ${N(d.amount)} welcome bonus is unlocked!`, title: 'Welcome bonus unlocked 🎉',
    intro: `Hi ${d.first}, your friends are now buying on ${config.brand}, so your ${N(d.amount)} welcome bonus has moved into your wallet. You can spend it now.`,
    button: [app('app'), 'Spend it now'] }),
  investStarted: (d) => ({ security: false,
    subject: `Investment started: ${N(d.amount)} for ${d.period}`, title: 'Investment started',
    intro: `Hi ${d.first}, your Invest & Earn plan is running.`,
    rows: [['Amount', N(d.amount)], ['Period', d.period], ['Profit', N(d.profit)], ['You get back', N(d.total)], ['Paid on', d.ends], ['Reference', d.ref]],
    button: [app('app/savings'), 'My investments'] }),
  investMatured: (d) => ({ security: false,
    subject: `Investment paid: ${N(d.total)} is in your wallet`, title: 'Investment paid out',
    intro: `Hi ${d.first}, your ${d.period} plan has ended. ${N(d.total)} (your ${N(d.amount)} plus ${N(d.profit)} profit) is now in your wallet.`,
    rows: [['Reference', d.ref]], button: [app('app/savings'), 'Invest again'] }),
  investWithdrawn: (d) => ({ security: false,
    subject: `Investment withdrawn early: ${N(d.amount)} returned`, title: 'Investment withdrawn',
    intro: `Hi ${d.first}, you withdrew your plan early. ${N(d.amount)} is back in your wallet; the profit was not paid.`,
    rows: [['Reference', d.ref]], button: [app('app/savings'), 'My investments'] }),
  agentUpgraded: (d) => ({ security: false,
    subject: `You’re now a ${config.brand} agent`, title: 'Welcome, agent!',
    intro: `Hi ${d.first}, your account is now an agent account. You buy data, airtime, cable TV and exam PINs at agent prices, so you can resell and keep the profit.`,
    button: [app('app/earn'), 'See agent prices'] }),
  transferIn: (d) => ({ security: false,
    subject: `You received ${N(d.amount)} from ${d.from}`, title: `You received ${N(d.amount)}`,
    intro: `Hi ${d.first}, ${d.from} sent you ${N(d.amount)}. It’s already in your ${config.brand} wallet.`,
    rows: [['From', d.from], ...(d.note ? [['Note', d.note]] : []), ['Reference', d.ref]], button: [app('app/history'), 'See my wallet'] }),
  moneyRequest: (d) => ({ security: false,
    subject: `${d.from} is requesting ${N(d.amount)}`, title: `${d.from} is requesting ${N(d.amount)}`,
    intro: `Hi ${d.first}, ${d.from} asked you to send ${N(d.amount)}${d.note ? ` for “${d.note}”` : ''}. Nothing is taken from your wallet unless you pay it with your PIN.`,
    rows: [['From', d.from], ['Amount', N(d.amount)], ...(d.note ? [['Note', d.note]] : [])],
    note: 'Don’t know this person? Just decline it, or block them.', button: [app(`app/send?req=${d.id}`), 'Pay or decline'] }),
  requestPaid: (d) => ({ security: false,
    subject: `${d.by} paid your request of ${N(d.amount)}`, title: `Request paid: ${N(d.amount)}`,
    intro: `Hi ${d.first}, ${d.by} paid your request of ${N(d.amount)}. It’s already in your wallet.`,
    rows: [['From', d.by], ...(d.note ? [['Note', d.note]] : []), ['Reference', d.ref]], button: [app('app/history'), 'See my wallet'] }),
  requestDeclined: (d) => ({ security: false,
    subject: `${d.by} declined your request of ${N(d.amount)}`, title: `Request declined: ${N(d.amount)}`,
    intro: `Hi ${d.first}, ${d.by} declined your request of ${N(d.amount)}.`, button: [app('app/send?tab=request'), 'My requests'] }),
  moneyLinkMade: (d) => ({ security: false,
    subject: `You made a money link of ${N(d.amount)}`, title: `Money link: ${N(d.amount)}`,
    intro: `Hi ${d.first}, ${N(d.amount)} was taken from your wallet for a money link${d.via === 'telegram' ? ' made in Telegram' : ''}. Whoever opens the link first can claim it, so send it only to the right person. Not claimed by ${d.until}? It comes back to your wallet.`,
    rows: [['Amount', N(d.amount)], ['Reference', d.ref]], note: 'If you didn’t make this, cancel the link on the Send money page, then change your password and PIN.', button: [app('app/send'), 'My money links'] }),
  moneyLinkClaimed: (d) => ({ security: false,
    subject: `${d.by} claimed your money link of ${N(d.amount)}`, title: `Money link claimed: ${N(d.amount)}`,
    intro: `Hi ${d.first}, ${d.by} claimed your money link of ${N(d.amount)}.`, button: [app('app/history'), 'See my transactions'] }),
  moneyLinkBack: (d) => ({ security: false,
    subject: `${N(d.amount)} is back in your wallet`, title: `Money link refunded: ${N(d.amount)}`,
    intro: `Hi ${d.first}, your money link of ${N(d.amount)} wasn’t claimed within ${d.days} days, so the full amount is back in your wallet.`, button: [app('app/history'), 'See my wallet'] }),
  transferOut: (d) => ({ security: false,
    subject: `You sent ${N(d.amount)} to ${d.to}`, title: `You sent ${N(d.amount)}`,
    intro: `Hi ${d.first}, ${N(d.amount)} was sent from your wallet to ${d.to}.`,
    rows: [['To', d.to], ['Reference', d.ref]], note: 'If you didn’t make this transfer, change your password and PIN now and contact us.', button: [app('app/history'), 'See my transactions'] }),
  newDevice: (d) => ({ security: true,
    subject: `New sign-in to your ${config.brand} account`, title: 'New sign-in detected',
    intro: `Hi ${d.first}, your account was just signed into from a new device${d.method === 'fingerprint' ? ' using fingerprint login' : ''}.`,
    rows: [['Device', d.device], ['IP address', d.ip], ['Time', d.when]],
    note: `If this was you, there’s nothing to do. If it wasn’t, change your password and transaction PIN now, then contact us.`, button: [app('app/profile'), 'Secure my account'] }),
  accountStatus: (d) => ({ security: true,
    subject: d.suspended ? `Your ${config.brand} account has been suspended` : `Your ${config.brand} account is active again`,
    title: d.suspended ? 'Account suspended' : 'Account reactivated',
    intro: d.suspended ? `Hi ${d.first}, your ${config.brand} account has been suspended, so you can’t log in or make purchases for now.` : `Hi ${d.first}, your ${config.brand} account has been reactivated. You can log in and use it as normal.`,
    note: help() }),
  accountDeleted: (d) => ({ security: true,
    subject: `Your ${config.brand} account has been closed`, title: 'Account closed',
    intro: `Hi ${d.first}, your ${config.brand} account has been closed and your personal details removed.${d.balance ? ` The ${N(d.balance)} left in it was ${d.note ? `handled as follows: ${d.note}` : 'settled by our team'}.` : ''}`,
    note: help() }),
};

/** Sends one notification email to a customer (never throws, never waits). */
export function notify(userId, kind, data = {}) {
  try {
    const make = TEMPLATES[kind];
    if (!make) return;
    const u = data.__user || get('SELECT name, email, email_verified_at, phone_verified_at, email_receipts, status, site_id FROM users WHERE id = ?', userId);
    if (!u?.email || /@deleted\.invalid$/.test(u.email)) return;
    if (u.site_id === undefined) u.site_id = get('SELECT site_id FROM users WHERE id = ?', userId)?.site_id ?? null;
    asSiteOf(u, () => send(userId, kind, make, data, u)); // a store's customer hears from the store, not from you
  } catch (err) { console.error('[notify]', err.message); }
}
function send(userId, kind, make, data, u) {
  try {
    const msg = make({ ...data, first: String(u.name || '').split(' ')[0] || 'there', when: new Date().toLocaleString('en-NG', { dateStyle: 'medium', timeStyle: 'short' }) });
    if (kind !== 'accountDeleted') inbox(userId, { title: msg.title, body: msg.intro.replace(/^Hi [^,]+, /, '').replace(/^./, c => c.toUpperCase()), link: msg.button ? String(msg.button[0]).split('#')[1] || 'app' : 'app', kind });
    // Verified by SMS, email never confirmed: it may be a stranger's inbox (a typo), so nothing is emailed there.
    if (!u.email_verified_at && u.phone_verified_at) return;
    if (!msg.security && (!config.alerts.receipts || u.email_receipts === 0 || !u.email_verified_at)) return;
    mailNotice(u.email, msg).catch(() => {});
  } catch (err) { console.error('[notify]', err.message); }
}
