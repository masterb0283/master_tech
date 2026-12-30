// Service pages for Google and for links shared on social media: plain server-rendered pages with today's live
// prices, so people searching "cheap MTN data plans", "GOtv Jinja price" or "fund Bet9ja wallet" can find the shop.
// Each page is built to turn a visitor into a customer: the buy button and trust points come first, then why
// people choose us, the live prices, how it works, real reviews, questions and a sticky buy bar on phones.
// They work without JavaScript, are listed in the sitemap and linked from the home page and footer.
// A page whose service is switched off or not set up returns null (404, and it leaves the sitemap and menus).
import config from './config.js';
import { shell } from './help.js';
import { publicCatalog, publicStats } from './routes/public.js';
import { DISCOS } from './catalog.js';
import { airtimeDiscount, electricityFeeKobo } from './rewards.js';
import provider from './providers/index.js';
import { smsReady } from './sms.js';
import { boostReady } from './boost.js';
import { otpReady } from './otp.js';
import { dvaOn } from './dva.js';

const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const naira = n => '₦' + Number(n).toLocaleString('en-NG', { maximumFractionDigits: 2 });
const mb = size => { const m = /([\d.]+)\s*(MB|GB|TB)/i.exec(size || ''); return m ? +m[1] * ({ MB: 1, GB: 1024, TB: 1048576 }[m[2].toUpperCase()]) : 0; };
const days = v => { const m = /(\d+)\s*day/i.exec(v || ''); return m ? +m[1] : /month/i.test(v || '') ? 30 : /week/i.test(v || '') ? 7 : 0; };
const today = () => new Date().toLocaleDateString('en-NG', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Africa/Lagos' });
const NETS = { mtn: 'MTN', airtel: 'Airtel', glo: 'Glo', '9mobile': '9mobile' };
const on = svc => config.services?.[svc] !== false;
const safe = fn => { try { return fn(); } catch { return false; } };

/** Every service page: path → [menu label, builder]. */
const PAGES = {
  'data-prices': ['Data prices today', dataHub],
  'mtn-data-plans': ['MTN data plans', () => dataPage('MTN')],
  'airtel-data-plans': ['Airtel data plans', () => dataPage('Airtel')],
  'glo-data-plans': ['Glo data plans', () => dataPage('Glo')],
  '9mobile-data-plans': ['9mobile data plans', () => dataPage('9mobile')],
  'buy-airtime': ['Buy airtime at a discount', airtimePage],
  'pay-electricity-bill': ['Pay electricity bills', electricityPage],
  'cable-tv-subscription': ['DStv, GOtv & StarTimes', cablePage],
  'exam-pins': ['Exam PINs', examPage],
  'fund-betting-wallet': ['Fund your betting wallet', bettingPage],
  'smile-data-plans': ['Smile internet plans', smilePage],
  'recharge-card-printing': ['Recharge card printing', rechargePage],
  'bulk-sms': ['Bulk SMS', smsPage],
  'social-media-boost': ['Social media boost', boostPage],
  'virtual-numbers': ['Virtual numbers for OTP', numbersPage],
};
/** Paths of the pages that have something to show right now (checked once a minute: the home page and every
 *  service page's menu use it). While checking, pages link to everything; those drafts are thrown away. */
let slugCache = { at: 0, list: null, busy: false };
export function seoSlugs(now = Date.now()) {
  if (slugCache.busy) return Object.keys(PAGES);
  if (slugCache.list && now - slugCache.at < 60_000) return slugCache.list;
  slugCache.busy = true;
  try { slugCache = { at: now, list: Object.keys(PAGES).filter(s => safe(() => PAGES[s][1]())), busy: false }; }
  finally { slugCache.busy = false; }
  return slugCache.list;
}
export const resetSeoSlugs = () => { slugCache = { at: 0, list: null, busy: false }; };
/** The HTML for /<slug>, or null when there is no such page (or nothing to show, e.g. a network with no plans). */
export function seoPage(slug) {
  return Object.hasOwn(PAGES, slug) ? safe(() => PAGES[slug][1]()) || null : null;
}

/* ---------------- shared bits ---------------- */
const sup = () => config.support || {};
const waLink = () => { const n = String(sup().whatsapp || '').replace(/\D/g, ''); return n.length >= 10 && !/^234800000/.test(n) ? `https://wa.me/${n}` : ''; };
const phone = () => (sup().phone && !/800 000 0000/.test(sup().phone) ? sup().phone : '');

const otherPages = current => `<nav class="more" aria-label="More services"><h2>More on ${esc(config.brand)}</h2><div class="more-grid">${seoSlugs()
  .filter(s => s !== current).map(s => `<a href="/${s}">${esc(PAGES[s][0])}</a>`).join('')}<a href="/help">Help centre</a></div></nav>`;
const faqBlock = faqs => `<h2>Questions people ask</h2>${faqs.map(([q, a]) => `<details class="faq"><summary>${esc(q)}</summary><p>${esc(a)}</p></details>`).join('')}`;
const ld = (path, name, faqs) => ({
  '@context': 'https://schema.org',
  '@graph': [
    { '@type': 'BreadcrumbList', itemListElement: [
      { '@type': 'ListItem', position: 1, name: config.brand, item: config.publicUrl + '/' },
      { '@type': 'ListItem', position: 2, name, item: config.publicUrl + path }] },
    ...(faqs.length ? [{ '@type': 'FAQPage', mainEntity: faqs.map(([q, a]) => ({ '@type': 'Question', name: q, acceptedAnswer: { '@type': 'Answer', text: a } })) }] : []),
  ],
});

/** Short proof points under the buy button. Only true facts: the order count shows once it passes the minimum. */
function trustChips() {
  const stats = safe(publicStats) || {};
  const fb = Number(config.fees?.firstBuyBonus) || 0;
  return [
    ...(fb > 0 ? [['🎁', `${naira(fb)} bonus on your first purchase${Number(config.fees.firstBuyMinSpend) > 0 ? ` of ${naira(config.fees.firstBuyMinSpend)}+` : ''}`]] : []),
    ['⚡', 'Delivered in seconds'],
    ['↩️', 'Automatic refund if it fails'],
    ['🔒', 'Every order approved with your PIN'],
    ...(stats.orders ? [['✅', `${Number(stats.orders).toLocaleString('en-NG')} orders delivered`]] : []),
    ...(sup().cac ? [['🏢', `CAC registered · ${sup().cac}`]] : []),
  ].map(([i, t]) => `<span><i aria-hidden="true">${i}</i>${esc(t)}</span>`).join('');
}

/** What makes us different: the reasons to switch from a bank app or another VTU site. */
function whyUs() {
  const p = phone();
  const points = [
    ['💸', 'Your money is never stuck', 'If an order fails, your money is back in your wallet automatically, usually within seconds. No chasing anyone, no "exercise patience".'],
    ['👛', 'One wallet for everything', 'Data, airtime, electricity, cable TV, exam PINs, betting and more. Fund once, pay for it all, and see every receipt in one place.'],
    safe(dvaOn)
      ? ['🏦', 'Your own account number', 'Every customer gets a personal bank account number. Transfer from any bank app and your wallet is funded automatically.']
      : ['💳', 'Fund it your way', 'Fund your wallet by card or bank transfer through Paystack, one of Nigeria’s biggest payment companies.'],
    ['🎁', 'Extras others don’t have', 'Send data or airtime as a gift link, get a price alert when a plan drops, set auto top-ups, and earn by inviting friends.'],
    ['🙋', 'Real people, real help', p ? `Something not right? Call or WhatsApp us on ${p} and talk to a real person.` : 'Something not right? Report it from your receipt and a real person replies.'],
  ];
  return `<section class="why"><h2>Why people switch to ${esc(config.brand)}</h2><div class="why-grid">${points.map(([i, t, d]) => `<div><b><i aria-hidden="true">${i}</i>${esc(t)}</b><p>${esc(d)}</p></div>`).join('')}</div></section>`;
}

const steps = (what = 'Buy in a few taps') => `<section class="steps"><h2>How it works</h2><ol>
  <li><b>Create a free account</b><span>Name, email and phone. It takes less than a minute.</span></li>
  <li><b>Fund your wallet</b><span>By card or bank transfer. The money lands in seconds.</span></li>
  <li><b>${esc(what)}</b><span>Approve with your PIN. It’s delivered in seconds, with a receipt you can share.</span></li></ol></section>`;

function reviewsBlock() {
  const list = (safe(() => publicCatalog(null).reviews) || []).filter(r => r.text).slice(0, 3);
  if (!list.length) return '';
  return `<section class="reviews"><h2>What customers say</h2>${list.map(r => `<blockquote><span class="stars" aria-label="${Number(r.rating) || 5} out of 5">${'★'.repeat(Math.max(1, Math.min(5, Number(r.rating) || 5)))}</span><p>“${esc(r.text)}”</p><cite>${esc(r.name)}${r.location ? `, ${esc(r.location)}` : ''}</cite></blockquote>`).join('')}</section>`;
}

function closer([href, label]) {
  const wa = waLink();
  return `<section class="band"><h2>Ready? It takes less than a minute.</h2><p>Create your free account, fund your wallet and buy.${Number(config.fees?.firstBuyBonus) > 0 ? ` Your first purchase${Number(config.fees.firstBuyMinSpend) > 0 ? ` of ${naira(config.fees.firstBuyMinSpend)} or more` : ''} earns you a ${naira(config.fees.firstBuyBonus)} bonus.` : ''} If anything fails, your money comes straight back.</p>
    <a class="btn btn-lg" href="${href}">${esc(label)}</a>${wa ? `<a class="btn btn-ghost" href="${wa}" rel="noopener">💬 Ask us on WhatsApp</a>` : ''}</section>`;
}

/**
 * One service page. cta: [href, label] for the main buy button; from: short price hint for the sticky bar;
 * highlight: popular picks shown before the full price list; body: the full prices / details (#prices).
 */
const page = ({ slug, title, desc, h1, lead, cta, from = '', highlight = '', body, faqs = [], what }) => shell({
  title, desc, path: '/' + slug, ld: ld('/' + slug, h1, faqs),
  body: `<div class="crumbs"><a href="/">${esc(config.brand)}</a> › <a href="/data-prices">Prices</a></div>
    <section class="hero"><h1>${esc(h1)}</h1><p class="lead">${lead}</p>
      <div class="cta-row"><a class="btn btn-lg" href="${cta[0]}">${esc(cta[1])}</a><a class="btn btn-ghost" href="#prices">See details</a></div>
      <div class="chips">${trustChips()}</div></section>
    ${highlight ? `<section class="hl">${highlight}</section>` : ''}
    ${whyUs()}
    <article id="prices">${body}</article>
    ${steps(what)}
    ${reviewsBlock()}
    ${faqs.length ? `<article>${faqBlock(faqs)}</article>` : ''}
    ${closer(cta)}
    ${otherPages(slug)}
    <div class="sticky"><span>${from}</span><a class="btn" href="${cta[0]}">${esc(cta[1])}</a></div>`,
});
const COMMON_FAQS = [
  ['What happens if my order fails?', `You get your money back in your ${config.brand} wallet automatically, usually within seconds. You never pay for something you didn't get.`],
  ['How do I pay?', `Create a free account, fund your wallet by card or bank transfer, then buy anything in a few taps. Every purchase is approved with your own 4-digit PIN.`],
  [`Is ${config.brand} safe?`, `Yes. Payments go through Paystack, your wallet is protected by your password and a 4-digit PIN, and every order has a receipt.${sup().cac ? ` ${config.brand} is registered with the Corporate Affairs Commission (${sup().cac}).` : ''}`],
];
const cards = list => `<div class="cards">${list.map(([big, small, price]) => `<div class="card"><b>${esc(big)}</b><small>${esc(small)}</small><strong>${price}</strong></div>`).join('')}</div>`;

/* ---------------- data ---------------- */
function dataPage(net) {
  if (!on('data')) return null;
  const plans = publicCatalog(null).plans.filter(p => p.network === net && !p.dear).sort((a, b) => mb(a.size) - mb(b.size) || days(a.validity) - days(b.validity) || a.price - b.price);
  if (!plans.length) return null;
  const types = [...new Set(plans.map(p => p.type))];
  const cheapest = size => plans.filter(p => p.size === size).sort((a, b) => a.price - b.price)[0];
  const cheapest1GB = cheapest('1GB');
  // Popular picks: the cheapest plan of each size that lasts at least a week (a 1-day plan only if there is nothing longer).
  const lasting = size => plans.filter(p => p.size === size && days(p.validity) >= 7).sort((a, b) => a.price - b.price)[0] || cheapest(size);
  const popular = ['500MB', '1GB', '2GB', '5GB', '10GB'].map(lasting).filter(Boolean);
  const low = plans.reduce((m, p) => Math.min(m, p.price), Infinity);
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
    desc: `${net} data plans from ${naira(low)}${cheapest1GB ? `, 1GB from ${naira(cheapest1GB.price)}` : ''}. ${types.join(', ')} data delivered instantly, with automatic refunds if anything fails.`,
    lead: `${cheapest1GB ? `<b>${esc(net)} 1GB from ${naira(cheapest1GB.price)}.</b> ` : ''}Buy for yourself or anyone and it lands in seconds. Prices updated ${esc(today())}.`,
    cta: ['/#app/data', `Buy ${net} data`], from: `${esc(net)} data from <b>${naira(low)}</b>`, what: `Pick a ${net} plan`,
    highlight: popular.length ? `<h2>Popular ${esc(net)} plans</h2>${cards(popular.map(p => [p.size, `${p.type} · ${p.validity}`, naira(p.price)]))}` : '',
    body: `<h2>All ${esc(net)} data prices</h2>` + types.map(t => `<h3>${esc(net)} ${esc(t)} data</h3><table><thead><tr><th>Data</th><th>Valid for</th><th>Price</th></tr></thead><tbody>${plans.filter(p => p.type === t).map(p => `<tr><td><b>${esc(p.size)}</b></td><td>${esc(p.validity)}</td><td><b>${naira(p.price)}</b></td></tr>`).join('')}</tbody></table>`).join(''),
    faqs,
  });
}

function dataHub() {
  const plans = on('data') ? publicCatalog(null).plans : [];
  const rows = Object.values(NETS).map(net => {
    const own = plans.filter(p => p.network === net);
    if (!own.length) return null;
    const g = own.filter(p => p.size === '1GB').sort((a, b) => a.price - b.price)[0];
    return { net, g, n: own.length };
  }).filter(Boolean);
  if (!rows.length) return null;
  return page({
    slug: 'data-prices', h1: 'Data, airtime and bills prices today',
    title: `Cheap Data Prices for MTN, Airtel, Glo & 9mobile Today · ${config.brand}`,
    desc: `Compare today's data prices for MTN, Airtel, Glo and 9mobile, buy airtime at a discount, and pay electricity, DStv, GOtv and exam PINs on ${config.brand}.`,
    lead: `Live prices on ${esc(config.brand)}, updated ${esc(today())}. Tap a network for its full list.`,
    cta: ['/#signup', 'Create a free account'], from: 'Free to join', what: 'Buy what you need',
    highlight: `<h2>1GB today</h2>${cards(rows.filter(r => r.g).map(r => [r.net, `1GB · ${r.g.validity}`, naira(r.g.price)]))}`,
    body: `<h2>Every network</h2><table><thead><tr><th>Network</th><th>1GB from</th><th>Plans</th></tr></thead><tbody>${rows.map(r => `<tr><td><a href="/${r.net.toLowerCase()}-data-plans"><b>${esc(r.net)}</b></a></td><td>${r.g ? naira(r.g.price) : '—'}</td><td>${r.n} plans</td></tr>`).join('')}</tbody></table>
      <p>Also on ${esc(config.brand)}: ${seoSlugs().filter(s => !/data-plans|data-prices/.test(s)).map(s => `<a href="/${s}">${esc(PAGES[s][0].toLowerCase())}</a>`).join(', ')}.</p>`,
    faqs: COMMON_FAQS,
  });
}

/* ---------------- airtime, electricity, cable, exams ---------------- */
function airtimePage() {
  if (!on('airtime')) return null;
  const pct = Math.round(airtimeDiscount(null) * 1000) / 10, min = provider.minAirtime || 50;
  const example = [500, 1000, 2000].map(a => [`${naira(a)} airtime`, 'Any network', `You pay ${naira(a * (1 - airtimeDiscount(null)))}`]);
  return page({
    slug: 'buy-airtime', h1: 'Buy airtime online at a discount',
    title: `Buy MTN, Airtel, Glo & 9mobile Airtime Online${pct ? ` (${pct}% Off)` : ''} · ${config.brand}`,
    desc: `Recharge any Nigerian line online${pct ? ` and pay ${pct}% less` : ''}. MTN, Airtel, Glo and 9mobile airtime from ${naira(min)}, delivered instantly.`,
    lead: `Top up any MTN, Airtel, Glo or 9mobile number in seconds${pct ? ` and pay <b>${pct}% less</b> than the face value, every time` : ''}.`,
    cta: ['/#app/airtime', 'Buy airtime'], from: pct ? `<b>${pct}% off</b> every top-up` : `From <b>${naira(min)}</b>`, what: 'Type the number and amount',
    highlight: pct ? `<h2>What you pay</h2>${cards(example)}` : '',
    body: `<h2>Airtime for every network</h2><p>Any amount from ${naira(min)} on MTN, Airtel, Glo and 9mobile. Type the number and the network is detected for you. You can also buy for many numbers at once, print recharge cards to resell, and sell your extra airtime for cash.</p>`,
    faqs: [['Can I buy airtime for someone else?', 'Yes. Type their number; the network is detected for you.'], ['How do I check my airtime balance?', 'Dial *310# on any network.'], ...COMMON_FAQS],
  });
}

function electricityPage() {
  if (!on('electricity')) return null;
  const fee = electricityFeeKobo(null) / 100;
  return page({
    slug: 'pay-electricity-bill', h1: 'Pay your electricity bill online (prepaid & postpaid)',
    title: `Buy Electricity Tokens Online: IKEDC, EKEDC, AEDC & More · ${config.brand}`,
    desc: `Pay prepaid and postpaid electricity bills for all ${DISCOS.length} Nigerian DisCos. Your token arrives in seconds by SMS, email and in the app.`,
    lead: `Buy a prepaid token or pay a postpaid bill for any of the ${DISCOS.length} DisCos. <b>We show the name on the meter before you pay</b>, so your money never goes to the wrong meter.`,
    cta: ['/#app/electricity', 'Pay electricity'], from: `All ${DISCOS.length} DisCos`, what: 'Enter your meter number',
    highlight: `<h2>No more queues or "token delay"</h2>${cards([['Token in seconds', 'By SMS, email and in the app', '⚡'], ['Meter name check', 'Before you pay', '✅'], ['Saved in your history', 'In case you need it again', '🧾']])}`,
    body: `<h2>DisCos we pay</h2><table><tbody>${DISCOS.map(d => `<tr><td><b>${esc(d.short)}</b></td><td>${esc(d.name)}</td></tr>`).join('')}</tbody></table>
      <p>${fee > 0 ? `Service fee: ${naira(fee)} per payment.` : 'No service fee.'}</p>`,
    faqs: [['My token isn’t working. What do I do?', 'Make sure you typed it on the right meter, then check our help article on electricity tokens or contact support from the app.'], ...COMMON_FAQS],
  });
}

function cablePage() {
  if (!on('cable')) return null;
  const cable = publicCatalog(null).cable || {};
  const provs = Object.keys(cable).filter(k => cable[k]?.length);
  if (!provs.length) return null;
  const low = Math.min(...provs.flatMap(p => cable[p].map(([, price]) => price)));
  return page({
    slug: 'cable-tv-subscription', h1: 'DStv, GOtv and StarTimes subscription prices',
    title: `DStv, GOtv & StarTimes Subscription Prices Today · ${config.brand}`,
    desc: `Renew DStv, GOtv and StarTimes online in seconds. Today's package prices, from ${naira(low)}.`,
    lead: `Renew your decoder from your phone in under a minute. <b>We show the name on the smartcard before you pay.</b>`,
    cta: ['/#app/cable', 'Renew my decoder'], from: `Packages from <b>${naira(low)}</b>`, what: 'Enter your smartcard / IUC number',
    body: provs.map(p => `<h2>${esc(p)} packages</h2><table><thead><tr><th>Package</th><th>Price</th></tr></thead><tbody>${[...cable[p]].sort((a, b) => a[1] - b[1]).map(([n, price]) => `<tr><td>${esc(n)}</td><td><b>${naira(price)}</b></td></tr>`).join('')}</tbody></table>`).join('')
      + (config.fees.cableFee > 0 ? `<p>A service fee of ${naira(config.fees.cableFee)} applies.</p>` : ''),
    faqs: [['How fast is my decoder renewed?', 'Usually within a minute. If the channels don’t come back, leave the decoder on for a few minutes.'], ...COMMON_FAQS],
  });
}

function examPage() {
  if (!on('exam')) return null;
  const exams = publicCatalog(null).exams || [];
  if (!exams.length) return null;
  return page({
    slug: 'exam-pins', h1: `Buy ${exams.map(e => e.short).join(' and ')} PINs online`,
    title: `Buy ${exams.map(e => e.short).join(' & ')} PINs Online · ${config.brand}`,
    desc: `${exams.map(e => `${e.name} ${naira(e.price)}`).join(', ')}. The PIN arrives instantly by email and in the app.`,
    lead: `Get your result-checker or registration PIN instantly. It’s shown on screen, emailed to you and kept in your history.`,
    cta: ['/#app/exam', 'Buy a PIN'], from: `From <b>${naira(Math.min(...exams.map(e => e.price)))}</b>`, what: 'Pick the PIN you need',
    body: `<h2>Prices</h2><table><thead><tr><th>PIN</th><th>Price</th></tr></thead><tbody>${exams.map(e => `<tr><td>${esc(e.name)}</td><td><b>${naira(e.price)}</b></td></tr>`).join('')}</tbody></table>`,
    faqs: COMMON_FAQS,
  });
}

/* ---------------- betting, Smile, recharge cards ---------------- */
function bettingPage() {
  if (!on('betting')) return null;
  const b = publicCatalog(null).betting;
  if (!b?.companies?.length) return null;
  const names = b.companies.map(c => c.name);
  return page({
    slug: 'fund-betting-wallet', h1: 'Fund your betting wallet instantly',
    title: `Fund ${names.slice(0, 4).join(', ')} & More Betting Wallets Online · ${config.brand}`,
    desc: `Top up your ${names.slice(0, 5).join(', ')} account in seconds from ${naira(b.min)}. We confirm your account name before you pay.`,
    lead: `Top up ${esc(names.slice(0, 3).join(', '))} and ${b.companies.length - 3 > 0 ? `${b.companies.length - 3} more` : 'more'} in seconds. <b>We show the name on your betting account before you pay.</b>`,
    cta: ['/#app/betting', 'Fund my betting wallet'], from: `From <b>${naira(b.min)}</b>`, what: 'Enter your customer ID and amount',
    body: `<h2>Betting companies</h2><table><thead><tr><th>Company</th><th>Min</th><th>Max</th></tr></thead><tbody>${b.companies.map(c => `<tr><td><b>${esc(c.name)}</b></td><td>${naira(c.min)}</td><td>${naira(c.max)}</td></tr>`).join('')}</tbody></table>
      <p>${b.fee > 0 ? `Service fee: ${naira(b.fee)} per top-up.` : 'No service fee.'} For adults 18 and over. Please bet responsibly.</p>`,
    faqs: [['How fast does the money reach my betting account?', 'Usually within seconds. If it fails, the money comes back to your wallet automatically.'], ...COMMON_FAQS],
  });
}

function smilePage() {
  if (!on('internet')) return null;
  const smile = publicCatalog(null).internet?.providers?.find(p => p.id === 'smile');
  if (!smile?.plans?.length) return null;
  const plans = [...smile.plans].sort((a, b) => a.price - b.price);
  return page({
    slug: 'smile-data-plans', h1: 'Smile internet plans and prices today',
    title: `Smile Data Plans & Prices Today: Renew Smile Online · ${config.brand}`,
    desc: `Renew your Smile 4G LTE internet in seconds. ${plans.length} Smile plans from ${naira(plans[0].price)}, updated daily.`,
    lead: `Renew your Smile router or MiFi in seconds. <b>We confirm the account name before you pay.</b>`,
    cta: ['/#app/internet', 'Renew Smile'], from: `From <b>${naira(plans[0].price)}</b>`, what: 'Enter your Smile account number',
    body: `<h2>All Smile plans</h2><table><thead><tr><th>Plan</th><th>Valid for</th><th>Price</th></tr></thead><tbody>${plans.map(p => `<tr><td><b>${esc(p.name)}</b></td><td>${esc(p.validity || '')}</td><td><b>${naira(p.price)}</b></td></tr>`).join('')}</tbody></table>`,
    faqs: COMMON_FAQS,
  });
}

function rechargePage() {
  if (!on('recharge')) return null;
  const r = publicCatalog(null).recharge;
  if (!r?.networks?.length) return null;
  return page({
    slug: 'recharge-card-printing', h1: 'Recharge card printing: buy PINs to resell',
    title: `Recharge Card Printing: Cheap MTN, Glo, Airtel & 9mobile PINs · ${config.brand}`,
    desc: `Buy MTN, Glo, Airtel and 9mobile recharge card PINs below face value, up to ${r.maxQuantity} at a time, and print them for your customers.`,
    lead: `Start or grow a recharge card business from your phone. Buy PINs <b>below face value</b>, print them on paper and sell at full price.`,
    cta: ['/#app/recharge', 'Print recharge cards'], from: `Up to <b>${r.maxQuantity}</b> PINs at once`, what: 'Pick network, value and quantity',
    body: `<h2>What each PIN costs you</h2><table><thead><tr><th>Network</th>${r.values.map(v => `<th>${naira(v)} card</th>`).join('')}</tr></thead><tbody>${r.networks.map(n => `<tr><td><b>${esc(n)}</b></td>${r.values.map(v => `<td>${r.prices?.[n]?.[v] != null ? naira(r.prices[n][v]) : '—'}</td>`).join('')}</tr>`).join('')}</tbody></table>
      <h3>How your customers load the PIN</h3><ul>${r.networks.map(n => `<li><b>${esc(n)}</b>: <code>${esc(r.loadCodes?.[n] || '')}</code></li>`).join('')}</ul>`,
    faqs: [['Can I print the PINs?', 'Yes. Your PINs are ready to print on cards or paper straight from the app, and they are kept in your history.'], ...COMMON_FAQS],
  });
}

/* ---------------- bulk SMS, social boost, virtual numbers ---------------- */
function smsPage() {
  if (!on('sms') || !safe(smsReady)) return null;
  const price = Number(config.fees?.smsPrice) || 0;
  return page({
    slug: 'bulk-sms', h1: 'Send bulk SMS in Nigeria',
    title: `Cheap Bulk SMS in Nigeria${price ? ` (${naira(price)} per SMS)` : ''} · ${config.brand}`,
    desc: `Send SMS to hundreds of customers at once${price ? ` for ${naira(price)} per message` : ''}. Use your business name as the sender, schedule messages and send birthday wishes automatically.`,
    lead: `Reach your customers, members or church in one go${price ? ` for <b>${naira(price)} per SMS</b>` : ''}. Pay only for what you send.`,
    cta: ['/#app/sms', 'Send bulk SMS'], from: price ? `<b>${naira(price)}</b> per SMS` : 'Pay as you send', what: 'Paste your numbers and message',
    highlight: `<h2>Built for businesses</h2>${cards([['Your own sender name', 'e.g. your shop or church name', '🏷️'], ['Schedule for later', 'It goes out on time', '⏰'], ['Birthday wishes', 'Sent automatically', '🎂']])}`,
    body: `<h2>Pricing</h2><p>${price ? `${naira(price)} per SMS page, per number. ` : ''}You see the exact cost before you send. Messages asking people for their BVN, PIN or passwords are blocked to protect everyone from scams.</p>`,
    faqs: [['Can I use my business name as the sender?', 'Yes. Request your sender name in the app. Bank, network and government names are not allowed, to stop scams.'], ...COMMON_FAQS],
  });
}

function boostPage() {
  if (!on('boost') || !safe(boostReady)) return null;
  return page({
    slug: 'social-media-boost', h1: 'Grow your social media: followers, likes and views',
    title: `Buy Instagram, TikTok & YouTube Followers, Likes and Views · ${config.brand}`,
    desc: 'Boost your Instagram, TikTok, YouTube, Facebook and X with followers, likes and views. Pay from your wallet; anything not delivered is refunded automatically.',
    lead: `Give your page or business a push on Instagram, TikTok, YouTube, Facebook, X and more. <b>Anything not delivered is refunded automatically.</b>`,
    cta: ['/#app/boost', 'Boost my page'], from: `From <b>${naira(config.boost?.minCharge || 100)}</b>`, what: 'Paste your link and pick a package',
    body: '<h2>How boosting works</h2><p>Pick a platform and a service (followers, likes, views and more), paste the link to your page or post, and choose how many. You see the price before you pay. Orders start within minutes; some take hours or days to finish, and you can follow progress in the app. If an order is cancelled or only partly delivered, the difference comes back to your wallet.</p>',
    faqs: [['Do you need my password?', 'No. Never share your password. We only need the link to your page or post.'], ...COMMON_FAQS],
  });
}

function numbersPage() {
  if (!on('otp') || !safe(otpReady)) return null;
  return page({
    slug: 'virtual-numbers', h1: 'Virtual numbers for verification codes (OTP)',
    title: `Virtual Phone Numbers for WhatsApp, Telegram & More OTP · ${config.brand}`,
    desc: 'Get a virtual phone number to receive a verification code for WhatsApp, Telegram, Amazon and more. No code, no charge: you are refunded automatically.',
    lead: `Get a number to receive a verification code for WhatsApp, Telegram, Amazon and more. <b>No code, no charge</b>: if it doesn’t arrive, you’re refunded automatically.`,
    cta: ['/#app/numbers', 'Get a number'], from: '<b>No code, no charge</b>', what: 'Pick the app and country',
    body: '<h2>How it works</h2><p>Choose the app you want to verify and a country. You get a number to type into that app, and the code it sends shows up on your screen. The number lives for a few minutes; if no code arrives, it is cancelled and your wallet is refunded in full.</p>',
    faqs: [['What if the code never comes?', 'The number is cancelled after a few minutes and your money goes back to your wallet automatically.'], ...COMMON_FAQS],
  });
}

/** Plain links for the home page, so search engines can find these pages from the front door. */
export const seoLinksHTML = () => `<nav aria-label="Prices" class="seo-links"><h2>${esc(config.brand)}: cheap data, airtime and bills in Nigeria</h2><p>Buy cheap data and airtime for MTN, Airtel, Glo and 9mobile, pay electricity, cable TV and Smile internet bills, get exam PINs, fund betting, send bulk SMS, boost your social media and get virtual numbers, all from one wallet.</p><ul>`
  + seoSlugs().map(s => `<li><a href="/${s}">${esc(PAGES[s][0])}</a></li>`).join('') + '<li><a href="/help">Help centre</a></li></ul></nav>';
