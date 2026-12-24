// Price pages for Google: plain server-rendered pages with today's live prices, so people searching
// "cheap MTN data plans", "GOtv Jinja price" or "buy airtime online Nigeria" can find the shop.
// They work without JavaScript, are listed in the sitemap and linked from the home page and footer.
import config from './config.js';
import { shell } from './help.js';
import { publicCatalog } from './routes/public.js';
import { DISCOS } from './catalog.js';
import { airtimeDiscount, electricityFeeKobo } from './rewards.js';
import provider from './providers/index.js';

const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const naira = n => '₦' + Number(n).toLocaleString('en-NG', { maximumFractionDigits: 2 });
const mb = size => { const m = /([\d.]+)\s*(MB|GB|TB)/i.exec(size || ''); return m ? +m[1] * ({ MB: 1, GB: 1024, TB: 1048576 }[m[2].toUpperCase()]) : 0; };
const days = v => { const m = /(\d+)\s*day/i.exec(v || ''); return m ? +m[1] : /month/i.test(v || '') ? 30 : /week/i.test(v || '') ? 7 : 0; };
const today = () => new Date().toLocaleDateString('en-NG', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Africa/Lagos' });
const btn = (href, label) => `<a class="btn" href="${href}">${label}</a>`;
const NETS = { mtn: 'MTN', airtel: 'Airtel', glo: 'Glo', '9mobile': '9mobile' };

/** Every price page: path → builder. */
const PAGES = {
  'data-prices': dataHub,
  'mtn-data-plans': () => dataPage('MTN'),
  'airtel-data-plans': () => dataPage('Airtel'),
  'glo-data-plans': () => dataPage('Glo'),
  '9mobile-data-plans': () => dataPage('9mobile'),
  'buy-airtime': airtimePage,
  'pay-electricity-bill': electricityPage,
  'cable-tv-subscription': cablePage,
  'exam-pins': examPage,
};
export const seoSlugs = () => Object.keys(PAGES);
/** The HTML for /<slug>, or null when there is no such page (or nothing to show, e.g. a network with no plans). */
export function seoPage(slug) {
  const build = Object.hasOwn(PAGES, slug) ? PAGES[slug] : null;
  return build ? build() : null;
}

/* ---------------- shared bits ---------------- */
const otherPages = current => `<div class="more"><h2>More prices</h2>${[
  ['mtn-data-plans', 'MTN data plans'], ['airtel-data-plans', 'Airtel data plans'], ['glo-data-plans', 'Glo data plans'], ['9mobile-data-plans', '9mobile data plans'],
  ['buy-airtime', 'Buy airtime at a discount'], ['pay-electricity-bill', 'Pay electricity bills (prepaid & postpaid)'], ['cable-tv-subscription', 'DStv, GOtv & StarTimes prices'], ['exam-pins', 'Exam PINs'],
].filter(([s]) => s !== current).map(([s, l]) => `<a href="/${s}">${esc(l)}</a>`).join('')}<a href="/help">Help centre</a></div>`;
const faqBlock = faqs => `<h2>Questions</h2>${faqs.map(([q, a]) => `<h3 style="font-size:1rem;margin:1rem 0 .2rem">${esc(q)}</h3><p style="margin:0">${esc(a)}</p>`).join('')}`;
const ld = (path, name, faqs) => ({
  '@context': 'https://schema.org',
  '@graph': [
    { '@type': 'BreadcrumbList', itemListElement: [
      { '@type': 'ListItem', position: 1, name: config.brand, item: config.publicUrl + '/' },
      { '@type': 'ListItem', position: 2, name, item: config.publicUrl + path }] },
    ...(faqs.length ? [{ '@type': 'FAQPage', mainEntity: faqs.map(([q, a]) => ({ '@type': 'Question', name: q, acceptedAnswer: { '@type': 'Answer', text: a } })) }] : []),
  ],
});
const page = ({ slug, title, desc, h1, lead, body, faqs = [] }) => shell({
  title, desc, path: '/' + slug, ld: ld('/' + slug, h1, faqs),
  body: `<div class="crumbs"><a href="/">${esc(config.brand)}</a> › <a href="/data-prices">Prices</a></div><h1>${esc(h1)}</h1><p class="lead">${lead}</p>
    <article>${body}${faqs.length ? faqBlock(faqs) : ''}</article>${otherPages(slug)}`,
});
const COMMON_FAQS = [
  ['What happens if my order fails?', `You get your money back in your ${config.brand} wallet automatically, usually within seconds. You never pay for something you didn't get.`],
  ['How do I pay?', `Create a free account, fund your wallet by card or bank transfer, then buy anything in a few taps. Every purchase is approved with your own 4-digit PIN.`],
];

/* ---------------- data ---------------- */
function dataPage(net) {
  const plans = publicCatalog(null).plans.filter(p => p.network === net).sort((a, b) => mb(a.size) - mb(b.size) || days(a.validity) - days(b.validity) || a.price - b.price);
  if (!plans.length) return null;
  const types = [...new Set(plans.map(p => p.type))];
  const cheapest1GB = plans.filter(p => p.size === '1GB').sort((a, b) => a.price - b.price)[0];
  const slug = `${net.toLowerCase()}-data-plans`;
  const faqs = [
    [`What is the cheapest ${net} data plan?`, cheapest1GB ? `${net} 1GB costs from ${naira(cheapest1GB.price)} (${cheapest1GB.type}, ${cheapest1GB.validity}). The full price list is on this page and updates every day.` : `The full ${net} price list is on this page and updates every day.`],
    [`How do I check my ${net} data balance?`, 'Dial *323# on your phone. It works on MTN, Airtel, Glo and 9mobile.'],
    [`What is the difference between SME, Corporate and Gifting data?`, 'They are different ways networks sell data in bulk. SME and Corporate are usually cheaper; Gifting works like data you buy from the network yourself. All of them work the same once they arrive on your line.'],
    ...COMMON_FAQS,
  ];
  return page({
    slug, h1: `Cheap ${net} data plans and prices today`,
    title: `Cheap ${net} Data Plans & Prices Today (${new Date().getFullYear()}) · ${config.brand}`,
    desc: `${net} data plans from ${naira(plans.reduce((m, p) => Math.min(m, p.price), Infinity))}${cheapest1GB ? `, 1GB from ${naira(cheapest1GB.price)}` : ''}. ${types.join(', ')} data delivered instantly, with automatic refunds if anything fails.`,
    lead: `Today’s ${net} data prices on ${esc(config.brand)} (updated ${esc(today())}). Buy for yourself or anyone, delivered in seconds.`,
    body: types.map(t => `<h2>${esc(net)} ${esc(t)} data</h2><table><thead><tr><th>Data</th><th>Valid for</th><th>Price</th></tr></thead><tbody>${plans.filter(p => p.type === t).map(p => `<tr><td><b>${esc(p.size)}</b></td><td>${esc(p.validity)}</td><td><b>${naira(p.price)}</b></td></tr>`).join('')}</tbody></table>`).join('')
      + btn('/#app/data', `Buy ${esc(net)} data`) + btn('/#signup', 'Create a free account'),
    faqs,
  });
}

function dataHub() {
  const plans = publicCatalog(null).plans;
  const rows = Object.values(NETS).map(net => {
    const own = plans.filter(p => p.network === net);
    if (!own.length) return '';
    const g = own.filter(p => p.size === '1GB').sort((a, b) => a.price - b.price)[0];
    return `<tr><td><a href="/${net.toLowerCase()}-data-plans"><b>${esc(net)}</b></a></td><td>${g ? naira(g.price) : '—'}</td><td>${own.length} plans</td></tr>`;
  }).join('');
  return page({
    slug: 'data-prices', h1: 'Data, airtime and bills prices today',
    title: `Cheap Data Prices for MTN, Airtel, Glo & 9mobile Today · ${config.brand}`,
    desc: `Compare today's data prices for MTN, Airtel, Glo and 9mobile, buy airtime at a discount, and pay electricity, DStv, GOtv and exam PINs on ${config.brand}.`,
    lead: `Live prices on ${esc(config.brand)}, updated ${esc(today())}. Tap a network for its full list.`,
    body: `<table><thead><tr><th>Network</th><th>1GB from</th><th>Plans</th></tr></thead><tbody>${rows}</tbody></table>
      <p>Also on ${esc(config.brand)}: <a href="/buy-airtime">${airtimeDiscount(null) > 0 ? `airtime at ${Math.round(airtimeDiscount(null) * 1000) / 10}% off` : 'cheap airtime'}</a>, <a href="/pay-electricity-bill">electricity tokens</a>, <a href="/cable-tv-subscription">DStv, GOtv &amp; StarTimes</a> and <a href="/exam-pins">exam PINs</a>.</p>`
      + btn('/#signup', 'Create a free account'),
    faqs: COMMON_FAQS,
  });
}

/* ---------------- airtime, electricity, cable, exams ---------------- */
function airtimePage() {
  const pct = Math.round(airtimeDiscount(null) * 1000) / 10, min = provider.minAirtime || 50;
  const example = [500, 1000, 2000].map(a => `<tr><td>${naira(a)} airtime</td><td><b>${naira(a * (1 - airtimeDiscount(null)))}</b></td></tr>`).join('');
  return page({
    slug: 'buy-airtime', h1: 'Buy airtime online at a discount',
    title: `Buy MTN, Airtel, Glo & 9mobile Airtime Online${pct ? ` (${pct}% Off)` : ''} · ${config.brand}`,
    desc: `Recharge any Nigerian line online${pct ? ` and pay ${pct}% less` : ''}. MTN, Airtel, Glo and 9mobile airtime from ${naira(min)}, delivered instantly.`,
    lead: `Top up any MTN, Airtel, Glo or 9mobile number in seconds${pct ? ` and pay <b>${pct}% less</b> than the face value` : ''}.`,
    body: `${pct ? `<table><thead><tr><th>You get</th><th>You pay</th></tr></thead><tbody>${example}</tbody></table>` : ''}
      <p>Any amount from ${naira(min)}. You can also print recharge cards to resell, and sell your extra airtime for cash.</p>` + btn('/#app/airtime', 'Buy airtime') + btn('/#signup', 'Create a free account'),
    faqs: [['Can I buy airtime for someone else?', 'Yes. Type their number; the network is detected for you.'], ['How do I check my airtime balance?', 'Dial *310# on any network.'], ...COMMON_FAQS],
  });
}

function electricityPage() {
  const fee = electricityFeeKobo(null) / 100;
  return page({
    slug: 'pay-electricity-bill', h1: 'Pay your electricity bill online (prepaid & postpaid)',
    title: `Buy Electricity Tokens Online: IKEDC, EKEDC, AEDC & More · ${config.brand}`,
    desc: `Pay prepaid and postpaid electricity bills for all ${DISCOS.length} Nigerian DisCos. Your token arrives in seconds by SMS, email and in the app.`,
    lead: `Buy a prepaid token or pay a postpaid bill for any DisCo. We check your meter number and show the name on it before you pay.`,
    body: `<h2>DisCos we pay</h2><table><tbody>${DISCOS.map(d => `<tr><td><b>${esc(d.short)}</b></td><td>${esc(d.name)}</td></tr>`).join('')}</tbody></table>
      <p>${fee > 0 ? `Service fee: ${naira(fee)} per payment.` : 'No service fee.'} Your token is also saved in your history in case you need it again.</p>` + btn('/#app/electricity', 'Pay electricity') + btn('/#signup', 'Create a free account'),
    faqs: [['My token isn’t working. What do I do?', 'Make sure you typed it on the right meter, then check our help article on electricity tokens or contact support from the app.'], ...COMMON_FAQS],
  });
}

function cablePage() {
  const cable = publicCatalog(null).cable || {};
  const provs = Object.keys(cable).filter(k => cable[k]?.length);
  if (!provs.length) return null;
  return page({
    slug: 'cable-tv-subscription', h1: 'DStv, GOtv and StarTimes subscription prices',
    title: `DStv, GOtv & StarTimes Subscription Prices Today · ${config.brand}`,
    desc: `Renew DStv, GOtv and StarTimes online in seconds. Today's package prices, from ${naira(Math.min(...provs.flatMap(p => cable[p].map(([, price]) => price))))}.`,
    lead: `Renew your decoder from your phone. We check your smartcard / IUC number and show the name on it before you pay.`,
    body: provs.map(p => `<h2>${esc(p)} packages</h2><table><thead><tr><th>Package</th><th>Price</th></tr></thead><tbody>${[...cable[p]].sort((a, b) => a[1] - b[1]).map(([n, price]) => `<tr><td>${esc(n)}</td><td><b>${naira(price)}</b></td></tr>`).join('')}</tbody></table>`).join('')
      + `<p>${config.fees.cableFee > 0 ? `A service fee of ${naira(config.fees.cableFee)} applies.` : ''}</p>` + btn('/#app/cable', 'Renew my decoder') + btn('/#signup', 'Create a free account'),
    faqs: [['How fast is my decoder renewed?', 'Usually within a minute. If the channels don’t come back, leave the decoder on for a few minutes.'], ...COMMON_FAQS],
  });
}

function examPage() {
  const exams = publicCatalog(null).exams || [];
  if (!exams.length) return null;
  return page({
    slug: 'exam-pins', h1: `Buy ${exams.map(e => e.short).join(' and ')} PINs online`,
    title: `Buy ${exams.map(e => e.short).join(' & ')} PINs Online · ${config.brand}`,
    desc: `${exams.map(e => `${e.name} ${naira(e.price)}`).join(', ')}. The PIN arrives instantly by email and in the app.`,
    lead: `Get your result-checker or registration PIN instantly. It’s shown on screen, emailed to you and kept in your history.`,
    body: `<table><thead><tr><th>PIN</th><th>Price</th></tr></thead><tbody>${exams.map(e => `<tr><td>${esc(e.name)}</td><td><b>${naira(e.price)}</b></td></tr>`).join('')}</tbody></table>` + btn('/#app/exam', 'Buy a PIN') + btn('/#signup', 'Create a free account'),
    faqs: COMMON_FAQS,
  });
}

/** Plain links for the home page, so search engines can find these pages from the front door. */
export const seoLinksHTML = () => `<nav aria-label="Prices" class="seo-links"><h2>${esc(config.brand)}: cheap data, airtime and bills in Nigeria</h2><p>Buy cheap data and airtime for MTN, Airtel, Glo and 9mobile, pay electricity, cable TV and Smile internet bills, get exam PINs, fund betting, send bulk SMS, boost your social media and get virtual numbers, all from one wallet.</p><ul>`
  + [['data-prices', 'Data prices today'], ['mtn-data-plans', 'MTN data plans'], ['airtel-data-plans', 'Airtel data plans'], ['glo-data-plans', 'Glo data plans'], ['9mobile-data-plans', '9mobile data plans'], ['buy-airtime', 'Buy airtime'], ['pay-electricity-bill', 'Pay electricity bills'], ['cable-tv-subscription', 'DStv, GOtv & StarTimes'], ['exam-pins', 'Exam PINs'], ['help', 'Help centre']]
    .map(([s, l]) => `<li><a href="/${s}">${esc(l)}</a></li>`).join('') + '</ul></nav>';
