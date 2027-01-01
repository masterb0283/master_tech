// Dashboard "Today on Master VTU" slides: today's daily service message, live deals (discounts), and the best awoof /
// night data on each network, from the real prices. Each slide links to the page that sells it.
import { all } from './db.js';
import { dailyMessage, dayNumber, lagosNow } from './dailyNotice.js';
import { publicDeals } from './deals.js';

const ROUTES = { data: 'app/data', airtime: 'app/airtime', electricity: 'app/electricity', cable: 'app/cable', exam: 'app/exam', betting: 'app/betting', internet: 'app/internet', recharge: 'app/recharge', sms: 'app/sms', boost: 'app/boost', otp: 'app/numbers' };
const naira = k => '₦' + Math.round(k / 100).toLocaleString('en-NG');
const mbOf = size => { const m = /([\d.]+)\s*(MB|GB|TB)/i.exec(String(size)); return m ? Number(m[1]) * ({ MB: 1, GB: 1024, TB: 1024 * 1024 })[m[2].toUpperCase()] : null; };
const emojiOf = title => (/^\p{Extended_Pictographic}\uFE0F?/u.exec(String(title || '')) || [])[0] || '';
const clean = title => String(title || '').replace(/^\p{Extended_Pictographic}\uFE0F?\s*/u, '');

/** The best-value awoof plan on each network that people actually buy: 1GB or more, ₦50 to ₦5,000, lowest price per GB. */
function awoofSlide() {
  const plans = all(`SELECT network, size, price_kobo, validity, pg_name, hm_name, type FROM plans WHERE active = 1 AND price_kobo >= 5000
    AND price_kobo <= 500000 AND type = 'Awoof'`); // the same plans as the Buy data page's Awoof tab, which the slide opens
  const best = {};
  for (const p of plans) {
    const mb = mbOf(p.size);
    if (!mb || mb < 1024) continue; // not the tiny bundles, and (above) not the ₦20,000 ones
    const per = p.price_kobo / mb;
    if (!best[p.network] || per < best[p.network].per) best[p.network] = { ...p, per };
  }
  const list = ['MTN', 'Airtel', 'Glo', '9mobile'].map(n => best[n]).filter(Boolean);
  if (!list.length) return null;
  return {
    kind: 'awoof', icon: '🔥', tag: 'Awoof',
    title: 'Awoof data deals today',
    body: list.map(p => `${p.network} ${p.size} ${naira(p.price_kobo)}`).join(' · '),
    link: `app/data?net=${encodeURIComponent(list[0].network)}&tab=awoof`, cta: 'See awoof plans',
  };
}

/** Up to 6 slides for a customer's dashboard. */
export function dashboardHighlights(user) {
  const out = [];
  const m = dailyMessage(dayNumber(lagosNow().day));
  out.push({ kind: 'today', icon: emojiOf(m.title) || '📣', tag: 'Today', title: clean(m.title), body: m.body, link: m.link, cta: 'Open' });
  // Up to 3 deal slides, a different network / service each first, so one network's deals don't fill them all.
  const live = publicDeals(user).filter(x => x.live && !x.usedUp && !x.yoursLower); // slides: deals this viewer can use
  const seen = new Set(), spread = [];
  for (const d of live) { const k = `${d.service}:${d.plan?.network || d.target || ''}`; if (!seen.has(k)) { seen.add(k); spread.push(d); } }
  for (const d of live) if (!spread.includes(d)) spread.push(d);
  for (const d of spread.slice(0, 3)) {
    const plan = d.plan ? `${d.plan.network} ${d.plan.size}: ${naira(d.price * 100)} → ${naira(d.dealPrice * 100)}` : null;
    out.push({
      kind: 'deal', icon: '🏷️', tag: d.label, title: d.title,
      body: [plan, d.endsAt ? `Ends ${new Date(d.endsAt).toLocaleString('en-NG', { timeZone: 'Africa/Lagos', weekday: 'short', hour: 'numeric', minute: '2-digit' })}` : null, d.left != null ? `${d.left} left` : null].filter(Boolean).join(' · ') || 'Discount applied automatically at checkout.',
      link: d.service === 'data' && d.planId ? `app/data?plan=${encodeURIComponent(d.planId)}` : d.service === 'data' && d.target ? `app/data?net=${encodeURIComponent(d.target)}` : ROUTES[d.service] || 'app/deals', cta: 'Get deal',
    });
  }
  const a = awoofSlide();
  if (a) out.push(a);
  return out.slice(0, 6);
}
