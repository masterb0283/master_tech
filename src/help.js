// Help centre: plain server-rendered pages at /help and /help/<slug>. They load fast, work without JavaScript
// and are listed in the sitemap so Google can find them ("how to check MTN data balance" brings visitors in).
import config from './config.js';

const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const naira = n => '₦' + Number(n).toLocaleString('en-NG');
const app = (route, label) => `<a class="btn" href="/#${route}">${label}</a>`;

/** Articles. Bodies are trusted HTML written here (never user input). */
const ARTICLES = () => {
  const f = config.fees, w = config.withdraw;
  return [
    { slug: 'check-data-and-airtime-balance', cat: 'Networks', title: 'How to check your data and airtime balance (MTN, Airtel, Glo, 9mobile)',
      desc: 'USSD codes to check data balance, airtime balance and load recharge cards on MTN, Airtel, Glo and 9mobile in Nigeria.',
      body: `<p>All four Nigerian networks now share the same short codes, so the ones below work on MTN, Airtel, Glo and 9mobile.</p>
        <table><thead><tr><th>What you want</th><th>Dial</th></tr></thead><tbody>
        <tr><td>Check data balance</td><td><code>*323#</code></td></tr>
        <tr><td>Check airtime balance</td><td><code>*310#</code></td></tr>
        <tr><td>Load a recharge card</td><td><code>*311*PIN#</code></td></tr>
        <tr><td>Buy data from your network</td><td><code>*312#</code></td></tr></tbody></table>
        <p>Your network’s older codes usually still work too. If a code doesn’t respond, wait a minute and try again, or check with your network: networks sometimes change codes.</p>
        <h2>Data didn’t show after buying?</h2><p>SME and corporate data can take a few minutes to reflect. Check with <code>*323#</code> after 5 minutes. If it still isn’t there, open the order in <b>Transactions</b> and tap <b>Report a problem</b>.</p>
        ${app('app/data', 'Buy cheap data')}` },
    { slug: 'how-to-buy-data', cat: 'Buying', title: 'How to buy data on ' + config.brand,
      desc: 'Step-by-step: choose the network, pick a plan, enter the phone number and pay from your wallet in seconds.',
      body: `<ol><li>Log in and add money to your wallet (see <a href="/help/how-to-fund-your-wallet">how to fund your wallet</a>).</li>
        <li>Tap <b>Buy data</b>, choose the network (MTN, Airtel, Glo or 9mobile) and the plan.</li>
        <li>Enter the phone number. We warn you if it looks like it belongs to another network.</li>
        <li>Confirm with your 4-digit transaction PIN or fingerprint. Most plans arrive in seconds.</li></ol>
        <p>Tip: choose <b>Repeat automatically</b> on the confirm screen to renew the same plan every week or month.</p>
        ${app('app/data', 'Buy data now')}` },
    { slug: 'sme-vs-corporate-vs-gifting-data', cat: 'Networks', title: 'SME, corporate and gifting data: what’s the difference?',
      desc: 'Why SME data is cheaper, how corporate and gifting data differ, and which one to buy.',
      body: `<p>All three give you normal internet data. They differ in price and in how the network delivers them.</p>
        <ul><li><b>SME</b>: the cheapest. Works on most phones and modems. You check it with <code>*323#</code>.</li>
        <li><b>Corporate</b>: close in price to SME and delivered through the network’s business channel. Very reliable.</li>
        <li><b>Gifting</b>: the same bundles you’d buy from the network yourself, at a discount. Best if you want the network’s standard plan and bonus.</li></ul>
        <p>Data can’t be moved from one number to another after delivery, so double-check the number before you pay.</p>
        ${app('app/data', 'See data prices')}` },
    { slug: 'how-to-fund-your-wallet', cat: 'Wallet', title: 'How to fund your wallet',
      desc: 'Add money with card, bank transfer or USSD through Paystack. Your wallet is credited automatically.',
      body: `<ol><li>Go to <b>Wallet</b> and enter the amount (from ${naira(f.minFunding)}).</li>
        <li>Pay on Paystack’s secure page with your card, a bank transfer or USSD.</li>
        <li>Your wallet is credited as soon as Paystack confirms the payment, usually within seconds.</li></ol>
        <p>A small charge (${f.fundingFeePercent}% + ${naira(f.fundingFeeFlat)}) covers the payment gateway fee and is shown before you pay. We never see your card details.</p>
        <h2>Paid but the wallet wasn’t credited?</h2><p>Bank transfers can take a few minutes. We check pending payments automatically. If it’s been more than 30 minutes, send us the Paystack receipt from <b>Help &amp; support</b>.</p>
        ${app('app/fund', 'Fund wallet')}` },
    { slug: 'failed-transaction-refund', cat: 'Wallet', title: 'My order failed. Will I get my money back?',
      desc: 'How automatic refunds work for failed data, airtime, electricity and cable TV orders.',
      body: `<p>Yes. If the network or biller rejects your order, the full amount goes straight back to your wallet and you get a notification.</p>
        <p>Sometimes the network is slow and doesn’t answer at once. The order then shows <b>Processing</b>. We keep checking it: it either completes or is refunded automatically. You don’t need to buy again.</p>
        <p>If an order says <b>Successful</b> but you didn’t receive it, open it in <b>Transactions</b> and tap <b>Report a problem</b>. Include the phone or meter number so we can trace it with the provider.</p>
        ${app('app/history', 'View my transactions')}` },
    { slug: 'electricity-token-not-working', cat: 'Bills', title: 'Electricity token not loading? Try this',
      desc: 'What to do when a prepaid meter token is rejected, and how to find your token again.',
      body: `<ol><li>Find the token in <b>Transactions</b>, or in the receipt we emailed you. It’s 20 digits.</li>
        <li>Enter it slowly on the meter keypad and press Enter. Don’t include spaces.</li>
        <li>If the meter shows “Reject” or “Used”, check that the meter number on the receipt matches your meter.</li>
        <li>New meters or a recent tariff change may need two extra “KCT” tokens from your electricity company. Call your DisCo with your meter number.</li></ol>
        <p>Still stuck? Send us the receipt from <b>Help &amp; support</b> and we’ll check it with the DisCo.</p>
        ${app('app/electricity', 'Pay electricity')}` },
    { slug: 'pay-dstv-gotv-startimes', cat: 'Bills', title: 'How to renew DStv, GOtv and StarTimes',
      desc: 'Renew your decoder subscription in seconds and fix "E16" or "Error 32" after payment.',
      body: `<ol><li>Tap <b>Cable TV</b>, choose DStv, GOtv or StarTimes and enter the smartcard or IUC number. We show the name on the account so you can confirm it.</li>
        <li>Pick the package and pay from your wallet.</li></ol>
        <p>If your screen still shows an error after paying, leave the decoder on for 15 minutes on a channel showing the error. For DStv and GOtv you can also clear the error from their self-service app or website.</p>
        ${app('app/cable', 'Renew now')}` },
    { slug: 'print-recharge-cards', cat: 'Business', title: 'How to print recharge cards and sell them',
      desc: 'Buy airtime PINs in bulk, print them on cards and sell at your own price.',
      body: `<ol><li>Tap <b>Print recharge card</b>, choose the network, amount and how many cards.</li>
        <li>Pay from your wallet, then tap <b>Print cards</b>. A4 sheets work on any printer.</li></ol>
        <p>Customers load a card with <code>*311*PIN#</code>. Keep printed cards safe: anyone who sees a PIN can use it.</p>
        ${app('app/recharge', 'Print recharge cards')}` },
    { slug: 'withdraw-to-bank', cat: 'Wallet', title: 'How to withdraw from your wallet to your bank',
      desc: 'Move your wallet balance to your own Nigerian bank account.',
      body: `<ol><li>Go to <b>Withdraw</b>, choose your bank and enter your account number. We show the name on the account.</li>
        <li>Enter the amount (${naira(w.min)} to ${naira(w.max)}) and confirm with your PIN.</li></ol>
        <p>The fee is ${naira(w.fee)}. Payouts are usually made the same day and you’re notified with the bank reference. If we can’t pay it, the amount and fee go back to your wallet.</p>
        <p>For your safety: withdraw to an account in your own name (payouts to other people’s accounts may be declined), and money added in the last ${w.holdHours} hours can be withdrawn after that time.</p>
        ${app('app/withdraw', 'Withdraw')}` },
    { slug: 'start-a-vtu-business', cat: 'Business', title: 'Start your own data and airtime business',
      desc: 'Agent prices, bulk buying and an API to sell data from your own website or WhatsApp bot.',
      body: `<ul><li><b>Agent prices</b>: upgrade to an agent account in <b>Earn</b> and buy below the normal price, then sell at your own price.</li>
        <li><b>Bulk buy</b>: send data or airtime to up to 100 numbers in one go.</li>
        <li><b>Developer API</b>: create a key and sell from your own website, app or bot, paid from your wallet.</li>
        <li><b>Referrals</b>: share your link and earn when friends buy.</li></ul>
        ${app('app/earn', 'See agent prices')} ${app('app/developer', 'Developer API')}` },
    { slug: 'keep-your-account-safe', cat: 'Account', title: 'Keeping your account safe',
      desc: 'Your PIN, fingerprint login, new device alerts and what we will never ask you for.',
      body: `<ul><li>We will <b>never</b> ask for your password, PIN or the codes we email you. Not on WhatsApp, not by phone.</li>
        <li>Use a transaction PIN you don’t use anywhere else. Turn on <b>fingerprint / face login</b> in Profile.</li>
        <li>We email you when your account is used on a new device. If it wasn’t you, change your password straight away.</li></ul>
        ${app('app/profile', 'Security settings')}` },
  ];
};
export const helpArticles = () => ARTICLES();
export const helpSlugs = () => ARTICLES().map(a => a.slug);

const CSS = `:root{--bg:#F6F7FB;--surface:#fff;--text:#0B0D12;--text-2:#4A5261;--text-3:#7B8494;--border:#E6E8EF;--brand:#4F2BD9;--brand-50:#EFECFD}
@media (prefers-color-scheme:dark){:root{--bg:#0B0D12;--surface:#141821;--text:#EEF0F4;--text-2:#AEB5C2;--text-3:#7D8595;--border:#262B36;--brand:#7C6BFF;--brand-50:#1A1833}}
*{box-sizing:border-box}body{margin:0;font-family:'Plus Jakarta Sans',system-ui,-apple-system,'Segoe UI',sans-serif;background:var(--bg);color:var(--text);line-height:1.65;font-size:16px}
a{color:var(--brand)}.wrap{max-width:760px;margin:0 auto;padding:0 16px}
header{background:var(--surface);border-bottom:1px solid var(--border)}header .wrap{display:flex;align-items:center;justify-content:space-between;height:60px}
.logo{font-weight:800;color:var(--text);text-decoration:none;display:flex;align-items:center;gap:.5rem}.logo i{background:var(--brand);color:#fff;width:30px;height:30px;border-radius:9px;display:grid;place-items:center;font-style:normal}
main{padding:2rem 0 3rem}h1{font-size:1.7rem;line-height:1.25;margin:.3rem 0 .6rem}h2{font-size:1.15rem;margin:1.6rem 0 .4rem}
.lead{color:var(--text-2);margin:0 0 1.4rem}.crumbs{font-size:.85rem;color:var(--text-3)}.crumbs a{color:var(--text-3)}
article,.list{background:var(--surface);border:1px solid var(--border);border-radius:16px;padding:1.4rem 1.4rem}
li{margin:.35rem 0}code{background:var(--brand-50);padding:.1rem .4rem;border-radius:6px;font-size:.92em}
table{width:100%;border-collapse:collapse;margin:1rem 0}th,td{text-align:left;padding:.6rem .5rem;border-bottom:1px solid var(--border)}th{font-size:.85rem;color:var(--text-3)}
.btn{display:inline-block;margin:1rem .4rem 0 0;background:var(--brand);color:#fff;text-decoration:none;font-weight:700;padding:.7rem 1.1rem;border-radius:11px}
.cat{font-size:.75rem;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:var(--text-3);margin:1.4rem 0 .4rem}.cat:first-child{margin-top:0}
.list a{display:block;padding:.65rem 0;border-bottom:1px solid var(--border);text-decoration:none;color:var(--text);font-weight:600}.list a small{display:block;color:var(--text-2);font-weight:400;font-size:.86rem}
.more{margin-top:1.6rem}.more a{display:block;margin:.3rem 0}footer{color:var(--text-3);font-size:.85rem;text-align:center;padding:2rem 16px}`;

function shell({ title, desc, path, body, ld }) {
  const url = config.publicUrl + path;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><meta name="description" content="${esc(desc)}"><link rel="canonical" href="${esc(url)}">
<meta property="og:type" content="article"><meta property="og:title" content="${esc(title)}"><meta property="og:description" content="${esc(desc)}"><meta property="og:url" content="${esc(url)}"><meta property="og:image" content="${esc(config.publicUrl)}/images/og-image.jpg">
<link rel="preconnect" href="https://fonts.googleapis.com"><link href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;600;700;800&display=swap" rel="stylesheet">
<style>${CSS}</style>${ld ? `<script type="application/ld+json">${JSON.stringify(ld).replace(/</g, '\\u003c')}</script>` : ''}</head>
<body><header><div class="wrap"><a class="logo" href="/"><i>⚡</i>${esc(config.brand)}</a><a href="/#app">Open the app</a></div></header>
<main><div class="wrap">${body}</div></main><footer>© ${new Date().getFullYear()} ${esc(config.brand)} · <a href="/help">Help centre</a> · Need a person? <a href="/#app/support">Contact support</a></footer></body></html>`;
}

export function helpIndexPage() {
  const list = ARTICLES(), cats = [...new Set(list.map(a => a.cat))];
  return shell({ title: `Help centre · ${config.brand}`, desc: `Answers about buying data, airtime, electricity and cable TV, funding your wallet and refunds on ${config.brand}.`, path: '/help',
    body: `<h1>Help centre</h1><p class="lead">Quick answers about buying, your wallet and your account.</p><div class="list">${cats.map(c => `<div class="cat">${esc(c)}</div>${list.filter(a => a.cat === c).map(a => `<a href="/help/${a.slug}">${esc(a.title)}<small>${esc(a.desc)}</small></a>`).join('')}`).join('')}</div>` });
}

export function helpArticlePage(slug) {
  const list = ARTICLES(), a = list.find(x => x.slug === slug);
  if (!a) return null;
  const more = list.filter(x => x.cat === a.cat && x.slug !== a.slug).concat(list.filter(x => x.cat !== a.cat)).slice(0, 4);
  return shell({ title: `${a.title} · ${config.brand}`, desc: a.desc, path: `/help/${a.slug}`,
    ld: { '@context': 'https://schema.org', '@type': 'Article', headline: a.title, description: a.desc, publisher: { '@type': 'Organization', name: config.brand, url: config.publicUrl } },
    body: `<div class="crumbs"><a href="/help">Help centre</a> › ${esc(a.cat)}</div><h1>${esc(a.title)}</h1><p class="lead">${esc(a.desc)}</p><article>${a.body}</article>
      <div class="more"><strong>More help</strong>${more.map(x => `<a href="/help/${x.slug}">${esc(x.title)}</a>`).join('')}</div>` });
}
