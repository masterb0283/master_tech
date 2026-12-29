// Outgoing email. MAIL_PROVIDER picks how mail is sent:
//   console  (default) – printed in the server log; nothing leaves the machine. Good for local testing.
//   resend   – https://resend.com  (set RESEND_API_KEY and MAIL_FROM with a verified domain)
//   brevo    – https://brevo.com   (set BREVO_API_KEY and MAIL_FROM with a verified sender)
import config, { brandScope } from './config.js';

const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function parseFrom(from) {
  const m = /^\s*(.*?)\s*<([^>]+)>\s*$/.exec(from);
  const store = !!brandScope.getStore(); // a store's email goes out under the store's name
  return m ? { name: store ? config.brand : m[1] || config.brand, email: m[2] } : { name: config.brand, email: from.trim() };
}

/**
 * Branded email layout. opts.preheader: the grey preview line inboxes show; opts.reason: the small print at the bottom.
 * Tables + inline styles so it renders the same in Gmail, Outlook, Yahoo and phone mail apps.
 */
function layout(title, bodyHtml, opts = {}) {
  const s = config.support, site = config.publicUrl.replace(/^https?:\/\//, '');
  const reason = opts.reason || `You’re receiving this email because you have a ${config.brand} account.`;
  const contact = [s.phone && esc(s.phone), s.whatsapp && `WhatsApp +${esc(s.whatsapp)}`, s.email && `<a href="mailto:${esc(s.email)}" style="color:#4F2BD9;text-decoration:none">${esc(s.email)}</a>`].filter(Boolean).join(' &nbsp;·&nbsp; ');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>${esc(title)}</title></head>
<body style="margin:0;padding:0;background:#EEF0F4;-webkit-text-size-adjust:100%;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent">${esc(opts.preheader || title)}&#8203;&nbsp;&#8203;&nbsp;&#8203;&nbsp;</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#EEF0F4;">
<tr><td align="center" style="padding:28px 12px;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;font-family:'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#0B0D12;">
    <tr><td style="background:#1B1146;background-image:linear-gradient(135deg,#1B1146 0%,#3B1FA8 60%,#4F2BD9 100%);border-radius:16px 16px 0 0;padding:20px 28px;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
        <td style="vertical-align:middle;white-space:nowrap;"><img src="${esc(config.publicUrl)}/icons/icon-192.png" width="32" height="32" alt="&#9889;" style="display:inline-block;width:32px;height:32px;border:0;border-radius:8px;outline:1.5px solid rgba(255,255,255,.35);vertical-align:middle;">
          <span style="font-weight:800;font-size:19px;color:#ffffff;vertical-align:middle;letter-spacing:.3px;margin-left:8px;">Master <span style="color:#FF8A5B;">VTU</span></span></td>
        <td align="right" style="vertical-align:middle;font-size:10px;color:#C9C2FF;letter-spacing:1.2px;padding-left:10px;text-transform:uppercase;font-weight:700;">${esc(opts.label || 'Data · Airtime · Bills')}</td>
      </tr></table>
    </td></tr>
    <tr><td style="background:#ffffff;padding:30px 28px 26px;border-left:1px solid #E2E5EA;border-right:1px solid #E2E5EA;">
      <h1 style="margin:0 0 14px;font-size:21px;line-height:1.3;font-weight:800;color:#0B0D12;">${esc(title)}</h1>
      <div style="font-size:15px;line-height:1.6;color:#2B3140;">${bodyHtml}</div>
    </td></tr>
    <tr><td style="background:#F7F8FA;border:1px solid #E2E5EA;border-top:0;border-radius:0 0 16px 16px;padding:18px 28px;font-size:12.5px;line-height:1.6;color:#5B6372;">
      <div style="font-weight:700;color:#0B0D12;margin-bottom:2px;">Need help? We’re here.</div>
      <div>${contact}</div>
      <div style="margin-top:10px;color:#8A92A1;">${esc(reason)}${opts.unsubscribe ? ` <a href="${esc(opts.unsubscribe)}" style="color:#8A92A1;">Unsubscribe</a>` : ''}<br>${esc(config.brand)}${s.address ? ' · ' + esc(s.address) : ''} · <a href="${esc(config.publicUrl)}" style="color:#8A92A1;">${esc(site)}</a></div>
    </td></tr>
  </table>
</td></tr></table></body></html>`;
}
// The code can be selected with one tap in most email apps. The verification email also has a one-tap
// "Verify my email" button, so customers don't have to copy anything.
const codeBlock = (code, link = null) => `<div style="background:#F3F1FE;border:1px solid #DFD8FB;border-radius:12px;padding:16px;text-align:center;margin:20px 0">
  <div style="font-family:Consolas,'Courier New',monospace;font-size:32px;font-weight:800;letter-spacing:10px;color:#2E1A8A;-webkit-user-select:all;user-select:all">${esc(code)}</div>
  ${link ? `<a href="${esc(link)}" style="display:inline-block;margin-top:14px;padding:12px 26px;background:#4F2BD9;color:#ffffff;text-decoration:none;font-weight:700;font-size:15px;border-radius:10px;font-family:Arial,sans-serif">Verify my email &rarr;</a>` : ''}</div>`;

const keyOf = p => (p === 'resend' ? config.mail.resendKey : p === 'brevo' ? config.mail.brevoKey : '');

async function sendVia(p, { to, subject, text, html, attachments, headers }) {
  const signal = AbortSignal.timeout(attachments.length ? 30_000 : 10_000);
  if (p === 'resend') {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${config.mail.resendKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: config.mail.from, to: [to], reply_to: config.support.email, subject, text, html, ...(headers ? { headers } : {}), ...(attachments.length ? { attachments: attachments.map(a => ({ filename: a.name, content: a.content })) } : {}) }),
      signal,
    });
    if (!r.ok) throw new Error(`Resend ${r.status}: ${(await r.text()).slice(0, 200)}`);
    return;
  }
  const r = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: { 'api-key': config.mail.brevoKey, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ sender: parseFrom(config.mail.from), replyTo: { email: config.support.email, name: config.brand }, to: [{ email: to }], subject, textContent: text, htmlContent: html, ...(headers ? { headers } : {}), ...(attachments.length ? { attachment: attachments.map(a => ({ name: a.name, content: a.content })) } : {}) }),
    signal,
  });
  if (!r.ok) throw new Error(`Brevo ${r.status}: ${(await r.text()).slice(0, 200)}`);
}

// When the main provider fails (outage, timeout, error), the email goes out through the other provider
// if its key is set. After a failure the main provider is skipped for 5 minutes, so customers don't
// wait 10 seconds for every code while it is down.
const SKIP_MS = 5 * 60_000;
const downUntil = {};
export const _resetMailState = () => { for (const k in downUntil) delete downUntil[k]; };

/** Sends an email. Resolves to { delivered: boolean, via }. Never throws. */
export async function sendMail({ to, subject, text, html, attachments = [], headers = null }) {
  const p = config.mail.provider;
  const order = [p, p === 'brevo' ? 'resend' : p === 'resend' ? 'brevo' : null].filter(x => x && keyOf(x));
  if (!order.length) {
    if (p !== 'console') console.warn(`[mail] MAIL_PROVIDER=${p} is missing its API key; printing the email instead.`);
    console.log(`\n[mail] To: ${to}\n[mail] Subject: ${subject}\n${attachments.map(a => `[mail] Attachment: ${a.name} (${Math.round(a.content.length * 0.75 / 1024)} KB)\n`).join('')}${text.split('\n').map(l => '[mail]   ' + l).join('\n')}\n`);
    return { delivered: false, via: 'console' };
  }
  // A provider marked down goes to the back of the line (still tried if it's the only one left).
  const now = Date.now();
  const tries = [...order.filter(x => !(downUntil[x] > now)), ...order.filter(x => downUntil[x] > now)];
  let lastErr = null;
  for (const x of tries) {
    try {
      await sendVia(x, { to, subject, text, html, attachments, headers });
      delete downUntil[x];
      if (x !== p) console.warn(`[mail] sent via backup provider ${x}`);
      return { delivered: true, via: x };
    } catch (err) {
      lastErr = err;
      downUntil[x] = Date.now() + SKIP_MS;
      console.error(`[mail] sending failed (${x}):`, err.message);
    }
  }
  return { delivered: false, via: p, error: lastErr?.message };
}
/** True when emails really leave the server (a provider with an API key is configured). */
export const mailIsLive = () =>
  (config.mail.provider === 'resend' || config.mail.provider === 'brevo') && (!!config.mail.resendKey || !!config.mail.brevoKey);

export const mailVerifyCode = (to, name, code, link = null) => sendMail({
  to, subject: `${code} is your ${config.brand} verification code`,
  text: `Hi ${name},\n\nYour ${config.brand} verification code is: ${code}\n${link ? `\nOr verify with one tap: ${link}\n` : ''}\nIt expires in 15 minutes.`,
  html: layout('Verify your email', `<p>Hi ${esc(name)}, ${link ? 'tap the button to verify your email and activate your wallet, or enter this code in the app' : 'enter this code to verify your email and activate your wallet'}:</p>${codeBlock(code, link)}<p style="color:#4A5261;font-size:14px">The code expires in 15 minutes.</p>`, { reason: 'If you didn’t request this, you can safely ignore this email.', preheader: `Your code is ${code}` }),
});
export const mailAdminCode = (to, name, code, ip) => sendMail({
  to, subject: `${code} is your Master VTU admin sign-in code`,
  text: `Hi ${name},\n\nSomeone (hopefully you) is unlocking the Master VTU admin panel from IP ${ip}.\nYour admin code is: ${code}\n\nIt expires in 10 minutes. If this wasn't you, change your password now.`,
  html: layout('Admin sign-in code', `<p>Hi ${esc(name)}, use this code to unlock the admin panel. Request from IP <strong>${esc(ip)}</strong>.</p>${codeBlock(code)}<p style="color:#4A5261;font-size:14px">Expires in 10 minutes. If this wasn’t you, change your password immediately.</p>`, { reason: 'If you didn’t request this, you can safely ignore this email.', preheader: `Your admin code is ${code}` }),
});
export const mailResetLink = (to, name, link) => sendMail({
  to, subject: `Reset your ${config.brand} password`,
  text: `Hi ${name},\n\nReset your password with this link (valid for 30 minutes):\n${link}`,
  html: layout('Reset your password', `<p>Hi ${esc(name)}, click the button below to choose a new password. The link is valid for 30 minutes.</p><p style="margin:22px 0"><a href="${esc(link)}" style="background:#4F2BD9;color:#fff;text-decoration:none;font-weight:700;padding:12px 20px;border-radius:10px;display:inline-block">Reset password</a></p>`, { reason: 'If you didn’t request this, you can safely ignore this email.', preheader: 'Reset your password with the link inside' }),
});

/* ---------------- Airtime to cash ---------------- */
const naira = kobo => '₦' + (kobo / 100).toLocaleString('en-NG', { maximumFractionDigits: 2 });
export const mailNewSale = (to, s, customer) => sendMail({
  to, subject: `New airtime sale: ${s.network} ${naira(s.amount_kobo)} from ${customer.name}`,
  text: `${customer.name} (${customer.email}) says they sent ${naira(s.amount_kobo)} ${s.network} airtime from ${s.sender_phone} to ${s.receiver_phone}.\nPayout: ${naira(s.payout_kobo)} to ${s.method === 'bank' ? 'their bank account' : 'their wallet'}.\nRef: ${s.ref}\n\nCheck the SIM, then approve or reject it in Admin › Airtime to cash: ${config.publicUrl}/#admin/sales`,
  html: layout('New airtime-to-cash request', `<p><strong>${esc(customer.name)}</strong> says they sent <strong>${esc(naira(s.amount_kobo))} ${esc(s.network)}</strong> airtime from <strong>${esc(s.sender_phone)}</strong> to <strong>${esc(s.receiver_phone)}</strong>.</p><p>Payout: <strong>${esc(naira(s.payout_kobo))}</strong> to ${s.method === 'bank' ? 'their bank account' : 'their wallet'}. Ref ${esc(s.ref)}.</p><p style="color:#4A5261;font-size:14px">Check that the airtime arrived on the SIM before approving.</p><p style="margin:22px 0"><a href="${esc(config.publicUrl)}/#admin/sales" style="background:#4F2BD9;color:#fff;text-decoration:none;font-weight:700;padding:12px 20px;border-radius:10px;display:inline-block">Open the queue</a></p>`),
});
export function mailSaleUpdate(to, name, s) {
  const amount = naira(s.payout_kobo);
  const msg = {
    paid: s.method === 'bank' ? `We’ve sent ${amount} to your ${s.bank_name} account ${s.account_number}.` : `${amount} has been added to your ${config.brand} wallet.`,
    approved: `We received your airtime. ${amount} is on its way to your ${s.bank_name} account ${s.account_number}.`,
    rejected: `We couldn’t confirm your airtime, so this request was declined.${s.note ? ' Reason: ' + s.note : ''} If you did send it, reply to this email with a screenshot of the transfer message.`,
  }[s.status];
  if (!msg) return Promise.resolve({ delivered: false });
  const title = { paid: 'Your airtime sale is paid', approved: 'Airtime received', rejected: 'Airtime sale declined' }[s.status];
  return sendMail({
    to, subject: `${title} · ${s.network} ${naira(s.amount_kobo)} (${s.ref})`,
    text: `Hi ${name},\n\n${msg}\n\nReference: ${s.ref}`,
    html: layout(title, `<p>Hi ${esc(name)},</p><p>${esc(msg)}</p><p style="color:#4A5261;font-size:14px">Reference: ${esc(s.ref)}</p>`),
  });
}

/* ---------------- Owner alerts ---------------- */
const fmtN = n => '₦' + Number(n || 0).toLocaleString('en-NG', { maximumFractionDigits: 2 });
const button = (href, label) => `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:22px 0 6px"><tr><td style="border-radius:10px;background:#4F2BD9;"><a href="${esc(href)}" style="display:inline-block;padding:13px 24px;color:#ffffff;text-decoration:none;font-weight:700;font-size:15px;border-radius:10px;">${esc(label)} &rarr;</a></td></tr></table>`;
const rows = list => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;font-size:14px;margin:14px 0;border:1px solid #E2E5EA;border-radius:12px;">${list.map(([k, v, strong], i) => `<tr><td style="padding:10px 14px;color:#5B6372;${i ? 'border-top:1px solid #EEF0F4;' : ''}">${esc(k)}</td><td style="padding:10px 14px;text-align:right;color:#0B0D12;font-weight:${strong ? 800 : 600};${i ? 'border-top:1px solid #EEF0F4;' : ''}">${esc(v)}</td></tr>`).join('')}</table>`;

export const mailLowBalance = (to, { balance, limit, provider }) => sendMail({
  to, subject: `⚠️ Low ${provider} balance: ${fmtN(balance)}`,
  text: `Your ${provider} wallet balance is ${fmtN(balance)}, below your alert level of ${fmtN(limit)}.\nTop it up soon, or customers' orders will start failing.\n\nAdmin › Money summary: ${config.publicUrl}/#admin/money`,
  html: layout(`Low ${provider} balance`, `<p>Your <strong>${esc(provider)}</strong> wallet balance is <strong style="color:#B91C1C">${esc(fmtN(balance))}</strong>, below your alert level of ${esc(fmtN(limit))}.</p><p>Top it up soon, or customers’ orders will start failing.</p>${button(`${config.publicUrl}/#admin/money`, 'Open Money summary')}`),
});

export function mailDailyReport(to, r, x) {
  const list = [
    ['Orders', String(r.sales.orders)], ['Sales', fmtN(r.sales.revenue)], ['Gross profit on sales', fmtN(r.sales.grossProfit)],
    ['Money received (after Paystack fees)', fmtN(r.moneyIn.received)], ['Rewards & bonuses given', fmtN(r.givenAway.rewards + r.givenAway.bonuses)],
    ['Profit for the day', fmtN(r.profit), true], ['New customers', String(x.newCustomers)], ['Failed orders (refunded)', String(x.failedOrders)],
  ];
  const now = [
    ['Orders still pending', String(x.pendingOrders)], ['Open support requests', String(x.openTickets)], ['Airtime-to-cash to check', String(x.airtimeQueue)],
    ['Customer wallets (money you owe)', fmtN(x.walletsOwed)], ...(x.providerBalance != null ? [['VTU provider balance', fmtN(x.providerBalance)]] : []),
  ];
  const text = `${config.brand} daily summary · ${r.period.label}\n\n` + list.map(([k, v]) => `${k}: ${v}`).join('\n') + '\n\nRight now:\n' + now.map(([k, v]) => `${k}: ${v}`).join('\n') + `\n\n${config.publicUrl}/#admin/money`;
  return sendMail({
    to, subject: `${config.brand} daily summary: ${fmtN(r.profit)} profit, ${r.sales.orders} orders (${r.period.label})`, text,
    html: layout(`Daily summary · ${r.period.label}`, `${rows(list)}<p style="font-weight:700;margin:18px 0 0">Right now</p>${rows(now)}${button(`${config.publicUrl}/#admin/money`, 'Open Money summary')}`),
  });
}

/* ---------------- Customer receipts ---------------- */
export function mailReceipt(to, name, t) {
  const credit = t.direction === 'credit';
  const details = [...(t.fields || []).filter(([k]) => k !== 'Note'), ...(t.fee ? [['Service fee', fmtN(t.fee)]] : []), ['Date & time', new Date(t.createdAt).toLocaleString('en-NG', { dateStyle: 'medium', timeStyle: 'short' })], ['Reference', t.ref, true]];
  const secretVals = t.secret?.values || [];
  const shown = secretVals.slice(0, 20);
  const secretText = secretVals.length ? `\n${t.secret.label}:\n${shown.join('\n')}${secretVals.length > 20 ? `\n…and ${secretVals.length - 20} more in the app` : ''}` : '';
  const secretHtml = secretVals.length ? `<div style="background:#F3F1FE;border:1px dashed #9C8CF0;border-radius:12px;padding:12px 14px;margin:16px 0 4px"><div style="font-size:11px;font-weight:800;color:#2E1A8A;text-transform:uppercase;letter-spacing:1px">${esc(t.secret.label)}</div>${shown.map(v => `<div style="font-family:Consolas,'Courier New',monospace;font-size:15px;font-weight:700;margin-top:7px;color:#0B0D12">${esc(v)}</div>`).join('')}${secretVals.length > 20 ? `<div style="font-size:12px;margin-top:8px;color:#5B6372">…and ${secretVals.length - 20} more. Open the receipt in the app to see and print them all.</div>` : ''}</div>` : '';
  const hero = `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:4px 0 6px;"><tr><td align="center" style="padding:18px 12px;background:#F7F8FA;border-radius:14px;">
    <div style="font-size:13px;color:#5B6372;font-weight:600;">${esc(t.title)}</div>
    <div style="font-size:34px;font-weight:800;letter-spacing:-.5px;margin:6px 0;color:${credit ? '#047857' : '#0B0D12'};font-family:'Segoe UI',Roboto,Arial,sans-serif;">${credit ? '+' : ''}${esc(fmtN(t.total))}</div>
    <span style="display:inline-block;padding:5px 12px;border-radius:999px;background:#E4F5EE;color:#047857;font-size:12px;font-weight:800;">&#10003; ${credit ? 'Wallet credited' : 'Successful'}</span>
  </td></tr></table>`;
  return sendMail({
    to, subject: `Receipt: ${t.title} · ${credit ? '+' : ''}${fmtN(t.total)}`,
    text: `Hi ${name},\n\n${credit ? 'Your wallet was credited' : 'Your order was successful'}.\n${t.title}: ${fmtN(t.total)}\n` + details.map(([k, v]) => `${k}: ${v}`).join('\n') + secretText + `\n\nYou can turn these emails off in Settings: ${config.publicUrl}/#app/profile`,
    html: layout(credit ? 'Your wallet has been credited' : 'Your order was successful', `<p style="margin:0 0 14px">Hi ${esc(name)}, here’s your receipt.</p>${hero}${secretHtml}${rows(details)}${button(`${config.publicUrl}/#app/history`, 'View in the app')}<p style="color:#8A92A1;font-size:12px;margin:14px 0 0">Don’t want receipt emails? Turn them off in <a href="${esc(config.publicUrl)}/#app/profile" style="color:#4F2BD9">Settings</a>.</p>`,
      { label: 'Receipt', preheader: `${credit ? '+' : ''}${fmtN(t.total)} · ${t.title} · Ref ${t.ref}` }),
  });
}

/* ---------------- Support requests ---------------- */
export const mailNewTicket = (to, k) => sendMail({
  to, subject: `New support request ${k.ref}: ${k.topicLabel} (${k.userName})`,
  text: `${k.userName} (${k.userEmail}, ${k.userPhone}) needs help.\nTopic: ${k.topicLabel}${k.txn ? `\nTransaction: ${k.txn.title} (${k.txn.ref})` : ''}\n\n${k.message}\n\nAnswer it: ${config.publicUrl}/#admin/support`,
  html: layout('New support request', `<p><strong>${esc(k.userName)}</strong> (${esc(k.userEmail)}, ${esc(k.userPhone)}) needs help.</p>${rows([['Request', k.ref], ['Topic', k.topicLabel], ...(k.txn ? [['Transaction', `${k.txn.title} (${k.txn.ref})`]] : [])])}<p style="white-space:pre-wrap;background:#F5F6F8;border-radius:10px;padding:12px">${esc(k.message)}</p>${button(`${config.publicUrl}/#admin/support`, 'Answer it')}`),
});
export const mailTicketReply = (to, name, k) => sendMail({
  to, subject: `Reply to your request ${k.ref}`,
  text: `Hi ${name},\n\nWe’ve replied to your request (${k.topicLabel}):\n\n${k.reply}\n\n${k.status === 'closed' ? 'This request is now closed. ' : ''}See it in the app: ${config.publicUrl}/#app/support`,
  html: layout('We’ve replied to your request', `<p>Hi ${esc(name)}, here is our reply to your request <strong>${esc(k.ref)}</strong> (${esc(k.topicLabel)}):</p><p style="white-space:pre-wrap;background:#EFECFD;border-radius:10px;padding:12px">${esc(k.reply)}</p>${k.status === 'closed' ? '<p style="color:#4A5261;font-size:14px">This request is now closed. If you still need help, open a new one in the app.</p>' : ''}${button(`${config.publicUrl}/#app/support`, 'Open in the app')}`),
});

/* ---------------- Account notifications (built by src/notify.js) ---------------- */
/** A simple notice: { subject, title, intro, rows: [[label, value]], note, button: [href, label] }. */
export function mailNotice(to, { subject, title, intro, rows: list = [], note = '', button: btn = null }) {
  const text = `${intro}\n` + list.map(([k, v]) => `${k}: ${v}`).join('\n') + (note ? `\n\n${note}` : '') + (btn ? `\n\n${btn[1]}: ${btn[0]}` : '');
  return sendMail({
    to, subject, text,
    html: layout(title, `<p>${esc(intro)}</p>${list.length ? rows(list) : ''}${note ? `<p style="color:#4A5261;font-size:14px">${esc(note)}</p>` : ''}${btn ? button(btn[0], btn[1]) : ''}`),
  });
}

/* ---------------- Celebration wishes (src/seasonal.js) ---------------- */
/** { name, subject, title, body, link, cta, unsubscribe } → the greeting email. */
export function buildSeasonal({ name, subject, title, body, link, cta, unsubscribe }) {
  const hi = name ? `Dear ${name},` : 'Hello,';
  return {
    subject,
    text: [hi, '', body, '', `${cta}: ${link}`, '', `With love, the ${config.brand} team`, '', `Don’t want these emails? ${unsubscribe}`].join('\n'),
    html: layout(title, `<p>${esc(hi)}</p><p style="font-size:16px;line-height:1.6">${esc(body)}</p>${button(link, cta)}<p style="color:#4A5261;font-size:14px">With love,<br>the ${esc(config.brand)} team</p>`,
      { preheader: body, reason: 'You’re receiving this because you have an account with us.', unsubscribe }),
    headers: { 'List-Unsubscribe': `<${unsubscribe}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
  };
}
export const mailSeasonal = (to, d) => sendMail({ to, ...buildSeasonal(d) });

/* ---------------- Reminder for customers who haven't bought in a while (src/winback.js) ---------------- */
/** { kind: 'buyer'|'newbie', subject, message (already filled in), balance (₦), dataFrom (₦ or null), unsubscribe (link) } */
export const mailWinback = (to, d) => sendMail({ to, ...buildWinback(d) });
/** The reminder email itself ({ subject, text, html, headers }), also used for the admin's preview. */
export function buildWinback({ kind = 'buyer', subject, message, balance, dataFrom, unsubscribe, services, progress = null }) {
  const naira = n => '₦' + Number(n).toLocaleString('en-NG', { maximumFractionDigits: 2 });
  const lines = [
    balance > 0 ? `You have ${naira(balance)} in your wallet, ready to use.` : null,
    dataFrom ? `1GB data from just ${naira(dataFrom)}.` : null,
    ...(services?.length ? services : ['Data and airtime for MTN, Airtel, Glo and 9mobile, plus electricity tokens, cable TV and exam PINs, in seconds, any time of day.']),
  ].filter(Boolean);
  const newbie = kind === 'newbie';
  const funded = progress ? progress.funded : balance > 0;
  const link = `${config.publicUrl}/#app${newbie && !funded ? '/fund' : ''}`;
  const cta = newbie ? (funded ? 'Make your first purchase' : 'Fund your wallet') : 'Buy now';
  // Never bought: a short checklist of where they are (account → PIN → money → first purchase).
  const steps = newbie && progress ? [
    [true, 'Create your account'],
    [progress.pin, progress.pin ? 'Set your 4-digit PIN' : 'Set your 4-digit PIN (we ask for it at your first purchase; it keeps your wallet safe)'],
    [progress.funded, progress.funded ? 'Fund your wallet' : 'Fund your wallet: a bank transfer or card, from as little as you like'],
    [false, `Make your first purchase${dataFrom ? `: 1GB from ${naira(dataFrom)}` : ''}`],
  ] : null;
  const stepsHtml = steps ? `<p style="margin:16px 0 6px;font-weight:700">Your next steps</p><table role="presentation" style="border-collapse:collapse;margin:0 0 8px">${steps.map(([done, t]) => `<tr><td style="padding:4px 10px 4px 0;vertical-align:top;font-weight:700;color:${done ? '#16A34A' : '#9AA3B2'}">${done ? '&#10003;' : '&#9675;'}</td><td style="padding:4px 0;${done ? 'color:#6B7280;text-decoration:line-through' : 'font-weight:600'}">${esc(t)}</td></tr>`).join('')}</table>` : '';
  const stepsText = steps ? ['Your next steps:', ...steps.map(([done, t]) => `${done ? '[done]' : '[ ]'} ${t}`), ''] : [];
  const paras = String(message || '').split(/\n\s*\n|\n/).map(x => x.trim()).filter(Boolean);
  return {
    subject,
    text: [...paras.flatMap(x => [x, '']), ...stepsText, ...lines.map(l => '• ' + l), '', `${cta}: ${link}`, '', `Don’t want these reminders? ${unsubscribe}`].join('\n'),
    html: layout(newbie ? `Welcome to ${config.brand}` : `We’re here when you need us`, `${paras.map(x => `<p>${esc(x)}</p>`).join('')}${stepsHtml}
      <ul style="padding-left:20px;margin:14px 0">${lines.map(l => `<li style="margin:6px 0">${esc(l)}</li>`).join('')}</ul>${button(link, cta)}`,
      { preheader: paras[1] || lines[0], reason: 'You’re receiving this occasional reminder because you have an account with us.', unsubscribe }),
    headers: { 'List-Unsubscribe': `<${unsubscribe}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
  };
}
