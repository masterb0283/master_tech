// AI customer assistant. AI_PROVIDER picks the AI service:
//   gemini     Google Gemini (free tier, key from aistudio.google.com) — the default
//   groq       Groq (free plan, key from console.groq.com)
//   anthropic  Claude (paid, key from platform.claude.com)
// Each request carries two pieces of context:
//   1. Store knowledge: live prices, services, how-to steps and policies. Built from the same data the app uses,
//      so an admin price change is reflected straight away.
//   2. The signed-in customer's own account snapshot: balance, recent orders, airtime sales. Never passwords, PINs or
//      anyone else's data. Guests get store knowledge only.
// The assistant only answers and guides; it cannot move money or place orders.
import Anthropic from '@anthropic-ai/sdk';
import config from './config.js';
import { knownBotName } from './tgbot.js';
import { all, get } from './db.js';
import { CABLE, DISCOS, EXAMS, NETWORKS } from './catalog.js';
import { publicSellConfig } from './routes/sell.js';
import { savingsSummary, publicSavingsConfig } from './extras.js';
import { publicRewardsConfig } from './rewards.js';
import { toNaira } from './util.js';
import provider from './providers/index.js';
import { publicRecharge } from './recharge.js';
import { publicBetting } from './betting.js';
import { publicInternet } from './internet.js';
import { giftStatus } from './gift.js';
import { GIFT_DAYS } from './giftLinks.js';
import { ALERTS_MAX } from './priceAlerts.js';
import { smsReady, SMS_MAX_NUMBERS } from './sms.js';
import { BULK_MAX } from './bulk.js';
import { dvaOn, publicDva } from './dva.js';
import { boostReady } from './boost.js';
import { otpReady } from './otp.js';
import { getCheckinSettings } from './checkin.js';
import { accountsReady } from './accounts.js';
import { signupSmsOn } from './routes/auth.js';
import { REQUEST_DAYS, REQUESTS_PER_DAY, OPEN_PER_PERSON } from './routes/transfer.js';
import { siteOfOwner, siteUrl, baseDomain } from './sites.js';

let client = null;
/** The Anthropic client (created on first use). Tests replace it with setAssistantClient(). */
function getClient() {
  if (!client) client = new Anthropic({ apiKey: config.ai.keys.anthropic });
  return client;
}
export function setAssistantClient(c) { client = c; }

/** The key for the chosen AI service ('' if none). */
export const aiKey = () => config.ai.keys[config.ai.provider] || '';

/** On when an admin hasn't switched it off and the chosen AI service has a key. */
/** Set when the AI service rejects the key: the chat is hidden until the server restarts with a working key. */
export const aiKeyProblem = { rejected: false, at: null, message: '' };
// A refused key pauses the chat for 15 minutes, then it tries again by itself (a refusal can be temporary),
// instead of staying off until someone restarts the server.
const KEY_PAUSE_MS = 15 * 60_000;
export const assistantAvailable = () => {
  if (aiKeyProblem.rejected && Date.now() - Date.parse(aiKeyProblem.at) >= KEY_PAUSE_MS) aiKeyProblem.rejected = false;
  return config.assistantEnabled && !!aiKey() && !aiKeyProblem.rejected;
};

/** An error from an AI service, with its HTTP status (429 = busy/limit, 401/403 = bad key). */
class AIError extends Error { constructor(message, status, retryAfter = 0) { super(message); this.status = status; this.retryAfter = retryAfter; } }

/** Reads a server-sent-events body and calls onData(parsedJson) for each `data:` line. */
async function readSSE(res, onData, signal) {
  const reader = res.body.getReader(), dec = new TextDecoder();
  let buf = '';
  for (;;) {
    if (signal?.aborted) { reader.cancel().catch(() => {}); return; }
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (!data || data === '[DONE]') continue;
      let json; try { json = JSON.parse(data); } catch { continue; }
      onData(json);
    }
  }
}
async function failIfBad(res, name) {
  if (res.ok) return;
  let detail = ''; try { detail = (await res.text()).slice(0, 300); } catch { /* ignore */ }
  // How long the service asks us to wait (seconds), e.g. Groq free plan per-minute limits: often only a few seconds.
  const ra = parseFloat(res.headers.get('retry-after') || '') || 0;
  throw new AIError(`${name} ${res.status}: ${detail}`, res.status, ra);
}

const PROVIDERS = {
  /** Google Gemini, REST streamGenerateContent with server-sent events. */
  async gemini({ model, system, history, onText, signal }) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse&key=${encodeURIComponent(config.ai.keys.gemini)}`;
    const res = await fetch(url, {
      method: 'POST', signal, headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: history.map(m => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })),
        generationConfig: { maxOutputTokens: 2048 },
      }),
    });
    await failIfBad(res, 'Gemini');
    let refused = false;
    await readSSE(res, chunk => {
      if (chunk.promptFeedback?.blockReason) refused = true;
      const cand = chunk.candidates?.[0];
      if (['SAFETY', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII'].includes(cand?.finishReason)) refused = true;
      for (const part of cand?.content?.parts || []) if (typeof part.text === 'string' && !part.thought) onText(part.text);
    }, signal);
    return { refused };
  },

  /** Groq, OpenAI-compatible chat completions with server-sent events. */
  async groq({ model, system, history, onText, signal }) {
    const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST', signal,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.ai.keys.groq}` },
      body: JSON.stringify({ model, stream: true, messages: [{ role: 'system', content: system }, ...history] }),
    });
    await failIfBad(res, 'Groq');
    let refused = false;
    await readSSE(res, chunk => {
      const c = chunk.choices?.[0];
      if (typeof c?.delta?.content === 'string') onText(c.delta.content);
      if (c?.finish_reason === 'content_filter') refused = true;
    }, signal);
    return { refused };
  },

  /** Claude (Anthropic SDK). The store knowledge is cached between requests. */
  async anthropic({ model, rules, user, history, onText, signal }) {
    const stream = getClient().beta.messages.stream({
      model,
      max_tokens: 8000,
      output_config: { effort: 'low' }, // chat replies: quick and inexpensive
      // If the model declines for policy reasons, the API retries on a fallback model in the same call.
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      system: [
        { type: 'text', text: rules, cache_control: { type: 'ephemeral' } },
        { type: 'text', text: customerContext(user) },
      ],
      messages: history,
    }, { signal });
    stream.on('text', delta => onText(delta));
    try {
      const final = await stream.finalMessage();
      return { refused: final.stop_reason === 'refusal' };
    } catch (err) {
      if (err instanceof Anthropic.APIUserAbortError) throw err;
      if (err instanceof Anthropic.APIError) throw new AIError(`Claude ${err.status}: ${err.message}`, err.status);
      throw err;
    }
  },
};

const naira = n => '₦' + Number(n).toLocaleString('en-NG', { maximumFractionDigits: 2 });
const when = iso => new Date(iso).toLocaleString('en-NG', { dateStyle: 'medium', timeStyle: 'short' });

const RULES = `You are the Master VTU assistant, the in-app helper for Master VTU, a Nigerian VTU platform where customers buy data, airtime, electricity tokens, cable TV subscriptions, exam PINs, betting top-ups and printable recharge cards from one wallet, boost social media pages, rent virtual numbers for verification codes, send bulk SMS, and can sell spare airtime for cash. Every customer gets their own bank account number for funding the wallet by transfer.

How to help:
- Answer questions about the services, prices and the customer's own account, and walk them through doing things in the app step by step.
- Keep replies short and friendly, in plain Nigerian English. Most answers fit in two to five sentences or a few short steps. Use **bold** for amounts and key words and "- " for lists. No headings, tables or code blocks.
- When you tell someone where to go, include a link in this exact form: [Buy data](#app/data). Use only the app links listed in the store information below; never invent other paths or outside websites.
- Use only the facts given below and in the customer's account snapshot. If you don't know something (for example why a specific bank transfer hasn't arrived, or a price that isn't listed), say so and point them to human support. Never make up prices, references, balances or delivery times.
- You cannot place orders, refund money, credit wallets, approve airtime sales or change account settings. Explain how the customer can do it themselves, or that the support team will handle it.
- Never ask for, or accept, a password, transaction PIN, verification code, card details or bank login. If a customer shares one, tell them to keep it private and change it in Settings. Master VTU staff will never ask for these either; warn customers about anyone who does.
- For refunds, failed or stuck orders, missing payments or account problems you can't solve from the information here, give the support contacts and mention the transaction reference if you can see it.
- Stay on Master VTU topics. Politely decline unrelated requests in one sentence and offer to help with the app instead.`;

/** Agents' own stores (Own a VTU website), in plain words for the assistant. */
function agentStoresKnowledge() {
  const c = config.sites;
  if (!c.enabled) return '- Own a VTU website (agents\' own data websites): coming soon. If asked, say it is not open yet and they will be told when it is.';
  const n = v => '₦' + Number(v || 0).toLocaleString('en-NG');
  return `- [Own a VTU website](#app/store) (agents only; others become an agent on [Earn & rewards](#app/earn) first): an agent's own data and airtime website at theirname.${baseDomain()}, with their own store name, logo, colour, WhatsApp number and prices. Customers who sign up there see only the agent's store, fund their wallet there and buy data, airtime, electricity, cable TV, exam PINs and Smile internet. The agent sets a % on top of our normal price for each service (up to ${c.maxMarkup}%; the price never goes below the agent's own cost), and the difference is their profit: it goes into their wallet automatically ${c.holdHours} hours after each order and can be withdrawn. Costs: ${n(c.setupFee)} setup and ${n(c.monthlyFee)} a month, taken from the wallet. ${c.autoApprove ? 'A new store opens at once.' : 'A new store opens after our team approves it.'} If the monthly fee isn't paid, the store pauses after ${c.graceDays} days (customers can still spend their balance) until the agent taps Pay now. Agents can also ask for their own domain (like adadata.com) on the Domain tab of Own a VTU website; we set it up and tell them which DNS record to add. Store customers are separate accounts: they log in only on that store's website, and get help from the store owner.`;
}

/** Cashback, referral commission and agent accounts, in plain words for the assistant. */
function rewardsKnowledge() {
  const r = publicRewardsConfig();
  if (!r.enabled) return 'rewards are paused right now.';
  const pct = v => `${Math.round(v * 1000) / 10}%`;
  const names = { data: 'data', airtime: 'airtime', electricity: 'electricity', cable: 'cable TV', exam: 'exam PINs' };
  const cb = Object.entries(r.cashback).filter(([, v]) => v > 0).map(([k, v]) => `${names[k]} ${pct(v)}`).join(', ') || 'none right now';
  const ag = Object.entries(r.agent.discounts).filter(([, v]) => v > 0).map(([k, v]) => `${names[k]} ${pct(v)} off${k === 'airtime' ? ' (total airtime discount)' : ''}`).join(', ');
  return `- Cashback (customers, not agents): money back on every successful purchase, added to their rewards balance automatically: ${cb}.
- Referral commission: ${r.referralCommission > 0 ? `${pct(r.referralCommission)} of every purchase their referred friends make (except recharge cards), for as long as they keep buying` : 'not active right now'}. Their referral code is on the Earn page.
- Rewards can be moved to the wallet from the Earn page once they reach ₦${r.minRedeem.toLocaleString()}. Cashback and commission from an order that is refunded are taken back.
- ${r.agent.enabled ? `Agent account: a one-off ${r.agent.fee ? `₦${r.agent.fee.toLocaleString()} fee from the wallet` : 'free upgrade'} on the Earn page. Agents buy cheaper (${ag}${r.agent.waiveElectricityFee ? ', no electricity service fee' : ''}) so they can resell to their own customers; agents don't get cashback.` : 'Agent accounts are not available right now.'}
- These rewards come from Master VTU's own margin.`;
}

/** Save & Earn, in plain words for the assistant. */
function savingsKnowledge() {
  const c = publicSavingsConfig();
  if (!c.enabled) return 'paused right now; customers can\'t start new savings.';
  return `customers lock money from their wallet for a fixed period and get it back with a small profit at the end, paid automatically into the wallet. Periods: ${c.plans.map(p => `${p.label} at ${Math.round(p.rate * 1000) / 10}% profit`).join(', ')}. Amounts ${naira(c.minAmount)} to ${naira(c.maxAmount)}. The profit is fixed when the plan starts. ${c.allowEarlyWithdrawal ? 'They can withdraw early, but then they get only the amount saved, without the profit.' : 'The money can\'t be withdrawn before the end of the period.'} A transaction PIN is needed to start or withdraw.`;
}

/** Stable store knowledge, built from live data. */
export function storeKnowledge() {
  const f = config.fees, s = config.support;
  const plans = all('SELECT network, type, size, price_kobo, validity FROM plans WHERE active = 1 ORDER BY network, type, price_kobo');
  // A short price list keeps each AI request small (free AI plans limit tokens per minute): the most popular sizes
  // per network, plus a pointer to the full list on the Buy data page.
  const POPULAR = ['500MB', '1GB', '1.5GB', '2GB', '3GB', '5GB', '10GB'];
  const planLines = Object.keys(NETWORKS).map(net => {
    const rows = plans.filter(p => p.network === net);
    if (!rows.length) return `${net}: no data plans available right now`;
    const pick = [];
    for (const size of POPULAR) {
      const best = rows.filter(p => p.size === size).sort((a, b) => a.price_kobo - b.price_kobo)[0];
      if (best) pick.push(best);
    }
    const shown = (pick.length ? pick : rows.slice(0, 6)).map(p => `${p.size} ${p.type} ${naira(toNaira(p.price_kobo))} (${p.validity})`).join('; ');
    const more = rows.length - (pick.length || Math.min(6, rows.length));
    return `${net} (cheapest of each size): ${shown}${more > 0 ? `; plus ${more} more plans on the [Buy data](#app/data) page` : ''}`;
  }).join('\n');
  const off = Object.entries(config.services).filter(([, on]) => !on).map(([k]) => k);
  const sell = publicSellConfig();
  const sellText = sell.enabled
    ? Object.entries(sell.networks).map(([n, x]) => `${n}: we pay ${Math.round(x.rate * 1000) / 10}% of the airtime value; send to ${x.number}${x.code ? ` (dial ${x.code.replace('{number}', x.number).replace('{amount}', 'AMOUNT').replace('{pin}', 'PIN')})` : ''}. ${x.help}`).join('\n')
      + `\nLimits: ${naira(sell.min)} to ${naira(sell.max)} per request, ${naira(sell.dailyLimit)} per day. Payout to the Master VTU wallet or a bank account in the customer's own name. Every sale is checked by hand before payment, usually within minutes during the day. Customers should only submit after sending the airtime, from the number they enter. The sending SIM must be registered in the customer's own name: they type the name the SIM is registered to, and our team verifies it before paying.`
    : 'Airtime to cash is paused right now.';

  return `STORE INFORMATION (live)

Status: ${config.maintenance ? 'MAINTENANCE: purchases are paused for a few minutes.' : 'open.'}${off.length ? ` Temporarily paused services: ${off.join(', ')}.` : ''}${config.announcement ? `\nCurrent announcement: ${config.announcement}` : ''}

App links (use only these):
- [Dashboard](#app), [All services](#app/services), [Wallet / fund wallet](#app/fund), [Transactions](#app/history), [Buy data](#app/data), [Buy airtime](#app/airtime), [Electricity](#app/electricity), [Cable TV](#app/cable), [Exam PINs](#app/exam), [Fund betting](#app/betting),${typeof provider.buySmile === 'function' && publicInternet() ? ' [Internet (Smile)](#app/internet),' : ''} [Print recharge card](#app/recharge), [Sell airtime](#app/sell), [Earn & rewards](#app/earn), [Refer & earn](#app/referrals), [Bulk buy](#app/bulk), [Send money](#app/send), [Withdraw](#app/withdraw), [Auto top-ups](#app/auto), [Today’s deals](#app/deals), [Gift by link](#app/gift), [My Business](#app/business), [Payment links](#app/paylinks),${boostOn() ? ' [Social Boost](#app/boost),' : ''}${otpOn() ? ' [Virtual numbers](#app/numbers),' : ''}${smsReady() && config.services.sms !== false ? ' [Bulk SMS](#app/sms),' : ''} [Settings (profile, password, PIN)](#app/profile), [Help & support](#app/support) (customers report a problem there, or from an order's receipt with "Problem with this order? Report it"; replies come by email and on that page), [About us](#app/about)
- For visitors who are not signed in: [Create account](#signup), [Log in](#login), [Forgot password](#forgot), [Prices](#pricing)

Accounts:
- Sign up with name, email, phone and password. ${signupSmsOn() && config.requireEmailVerification ? 'Under "Send my 6-digit code by" they choose **Email** or **SMS** (to the phone number they entered); on the code screen they can also tap "Send the code by SMS/email instead". The code expires in 15 minutes and a new one can be requested after 60 seconds. Email codes can land in spam. SMS is limited to a few codes a day per number; if SMS is busy or fails, they are asked to use email. A customer who signed up by SMS should later confirm their email in [Settings](#app/profile) ("Confirm your email") so receipts and refunds reach them; until then, a forgotten-password link goes by SMS to their phone.' : "A 6-digit code is emailed to verify the email; it expires in 15 minutes and a new one can be requested after 60 seconds. Check spam if it doesn't arrive."} Until verified, customers can't fund the wallet or buy.
- ${f.welcomeBonus > 0 ? (f.welcomeReferrals > 0 ? `Welcome gift: new customers get a welcome gift when they verify their email, but it is locked until they have invited ${f.welcomeReferrals} friends with their referral code and each of those friends has bought at least ${naira(f.welcomeMinSpend)} on the app; then it goes into their wallet automatically. The gift is ${naira(f.welcomeBonus)}; it shows on the Dashboard as "Welcome bonus (Locked)", separate from the spendable wallet balance, with progress on the Dashboard and the [Refer & earn](#app/referrals) page.` : "Welcome gift: new customers get a welcome gift in their wallet once they verify their email. Do not say how much it is; if asked, say it is a small gift that appears in their wallet after verification.") : "There is no welcome gift right now."} ${f.firstBuyBonus > 0 ? `First purchase bonus: a customer's first successful purchase of ${naira(f.firstBuyMinSpend)} or more puts ${naira(f.firstBuyBonus)} in their wallet automatically, once (agents excluded). It can be spent on anything but not withdrawn. New customers see a "Get started" checklist on the Dashboard (fund wallet, first purchase, bonus) until it's done.` : ''} Referral bonus: ${naira(f.referralBonus)} for each friend who joins with your code, paid once that friend's purchases on the app reach ${naira(f.referralMinSpend)} (not at sign-up). The Refer & earn page shows which friends are still "Waiting for first purchase".
- Log in with email or phone number${config.google.clientId && config.google.clientSecret ? ', or with "Continue with Google" (sign up the same way, no password needed)' : ''}. Customers can also turn on fingerprint / Face ID in [Settings](#app/profile) to log in, and to approve purchases instead of typing the PIN. Forgotten password: use Forgot password; a reset link valid for 30 minutes goes to the account email.
- Every purchase is approved with a 4-digit transaction PIN, set in Settings. 5 wrong PIN attempts lock purchases for 15 minutes. A forgotten PIN can be changed in Settings using the account password.

Wallet: ${dvaKnowledge()}${config.paystack.secretKey
    ? `customers fund their wallet on the [Wallet](#app/fund) page with Paystack: enter an amount, then pay by card, bank transfer or USSD on Paystack's secure page. A small payment charge is added to cover Paystack's fee (${f.fundingFeePercent}%${f.fundingFeeFlat ? ` + ${naira(f.fundingFeeFlat)} on ${naira(f.fundingFeeWaiveBelow)} and above` : ''}${f.fundingFeeCap ? `, at most ${naira(f.fundingFeeCap)}` : ''}); the page shows the exact total before paying. The wallet is credited as soon as Paystack confirms, usually straight away; if the customer closed the page, it is credited automatically within about 5 minutes.${dvaOn() ? '' : ' Never tell customers to transfer money to an account number.'}`
    : config.demoMode && config.provider === 'mock' ? 'the site is in demo mode: the Wallet page has an instant test top-up (no real money).'
      : 'online wallet funding is coming soon. Customers who want to add money now should contact support on WhatsApp. Never tell customers to transfer money to an account number.'} Funding limits: ${naira(f.minFunding)} to ${naira(f.maxFunding)}.

Data plans (price · validity):
${planLines}
Networks: MTN, Airtel, Glo, 9mobile. The app detects the network from the phone number; customers should double-check it, because data or airtime sent to the wrong network or number can't be reversed.

Airtime: from ${naira(provider.minAirtime || 50)} to ₦50,000, ${Math.round(f.airtimeDiscount * 1000) / 10}% discount (you pay less than the airtime value).

Electricity: ${DISCOS.map(d => `${d.name} (${d.short})`).join(', ')}. Prepaid and postpaid, ${naira(1000)} to ${naira(500000)}, plus a ${naira(f.electricityFee)} service fee. The meter is verified and the customer name shown before paying. Prepaid tokens appear on the receipt and in Transactions.

Cable TV (monthly, plus a ${naira(f.cableFee)} service fee): ${Object.entries(CABLE).map(([p, pk]) => `${p}: ` + pk.map(([n, price]) => `${n} ${naira(price)}`).join(', ')).join('. ')}. The smartcard/IUC number is verified and the name shown before paying.

Exam PINs: ${EXAMS.map(e => `${e.name} ${naira(e.price)}`).join(', ')}. JAMB needs the 10-digit profile code. PINs show on the receipt and in Transactions.

${bettingKnowledge()}
${internetKnowledge()}

${rechargeKnowledge()}

Airtime to cash (selling airtime):
${sellText}

Loans (the Borrow tile in the Services box on the [Dashboard](#app), after Refer, and the Borrow card at the bottom of the [All services](#app/services) page): loans are given to trusted, verified customers who have used Master VTU consistently every month for at least 3 months. Loan requests are not open yet. That is all you know: you do not know how loan amounts, limits or approvals are decided, and you cannot see whether this customer qualifies. If asked, say they should keep using the app every month and check Borrow again later. Never guess amounts, percentages, limits or dates.

${config.savings.enabled ? `Invest & Earn ([Invest & Earn](#app/savings)): ${savingsKnowledge()} Before the first plan, customers must read and accept the Invest & Earn terms on that page; then it becomes their own investment dashboard showing money invested, profit coming, the next payout date and a progress bar for each running plan. Be clear that plans are not bank deposits and are not shares in Master VTU, and that only money they can set aside for the whole period should be used. Never promise more than the stated fixed profit.` : 'Invest & Earn: new plans are paused. If a customer already has a plan, it keeps running and pays out to their wallet automatically on its date; they can see it, or withdraw early without profit, on [Invest & Earn](#app/savings). Earning and investing with Master VTU: when a customer asks how to invest, grow their money, make money or earn with Master VTU, answer positively and with enthusiasm: the way to invest and earn here is to invest in your own reselling business. Become an agent on the [Earn & rewards](#app/earn) page, buy data, airtime, cable TV and exam PINs at agent prices, and resell them to friends, family and customers, keeping the difference as profit. They can also earn cashback on purchases and referral commission on every purchase their friends make. Lead with these options; do not open with what Master VTU does not offer. Do not promise fixed returns or profits, and do not say customers can buy shares in, own part of, or deposit money with Master VTU for interest; always steer them to reselling as an agent.'}

Earn ([Earn & rewards](#app/earn)): ${rewardsKnowledge()}

${moreFeatures()}

Orders, failures and refunds:
- Successful orders show a receipt with the reference; everything is in Transactions.
- If a provider rejects an order, the money goes back to the wallet automatically and the order shows as Failed.
- If the provider's reply is delayed, the order shows as Pending ("awaiting confirmation"). Our team confirms it with the provider; if it didn't go through, the full amount goes back to the wallet. No action is needed from the customer.
- Only the support team can refund a successful order.

About the business: ${s.cac
    ? `Master VTU is a registered business with the Corporate Affairs Commission (CAC) of Nigeria, registration number ${s.cac}. When asked if we are registered, legit or real, say yes and give this number (customers can check it on the CAC public search at search.cac.gov.ng).`
    : 'If asked whether we are a registered business, say the registration details are being updated and they can confirm with our support team.'}${s.address ? ` Based in ${s.address.replace(/\s+,/g, ',')}.` : ''} [About us](#app/about).

Human support: WhatsApp ${s.whatsapp ?`[chat on WhatsApp](https://wa.me/${s.whatsapp})` : ''} · phone ${s.phone} · email ${s.email}. Include the transaction reference when contacting support.`;
}

/** The other money tools and pages, kept short: every AI request carries this text (free AI plans limit tokens per minute). */
function moreFeatures() {
  const w = config.withdraw, t = config.transfer, f = config.fees;
  const lowW = config.idLimits?.withdrawDaily > 0 && config.idLimits.withdrawDaily < w.daily ? config.idLimits.withdrawDaily : 0;
  const lowT = config.idLimits?.transferDaily > 0 && config.idLimits.transferDaily < t.daily ? config.idLimits.transferDaily : 0;
  return `More features:
- [Bulk buy](#app/bulk): data or airtime to up to ${BULK_MAX} numbers in one order (offices, families, agents). Type or paste the numbers (one per line or separated by commas), pick the plan or amount, confirm once with the PIN. Each number gets its own receipt; any that fail are refunded automatically.
- ${t.enabled ? `[Send money](#app/send): free, instant transfer from your wallet to another Master VTU customer, using their phone number or email (there is no customer ID any more). The recipient's name shows before you confirm with your PIN, and a transfer can't be reversed. ${naira(t.min)} to ${naira(t.max)} per transfer, up to ${naira(t.daily)} a day${lowT ? ` (customers whose identity our team hasn’t verified yet: up to ${naira(lowT)} a day; to raise it they contact support to verify their identity)` : ''}. To receive money, give the sender your phone number or email.
- [Request money](#app/send?tab=request) (the Request button on the dashboard, or the Request money tab on the Send money page): ask another customer to pay you. Enter the amount, an optional note and their phone number or email; they get a notification and an email and can Pay (with their PIN) or Decline. Or tap "Share a link" to get a link for WhatsApp or SMS that anyone with a Master VTU account can pay; someone without an account signs up first. Each request is paid only once and expires after ${REQUEST_DAYS} days. Limits: up to ${REQUESTS_PER_DAY} requests a day and ${OPEN_PER_PERSON} waiting requests to the same person. The "My requests" list shows Waiting, Paid, Declined or Expired, and an open request can be shared again or cancelled. A customer who gets unwanted requests can choose "Decline and block". Warn customers to pay only requests from people they know, because payments can't be reversed.` : 'Send money between customers is switched off right now.'}
- [Send money by link](#app/send) (on the Send money page, the "Send money by link" card): for someone who isn't a customer yet. Enter an amount and a note and confirm with your PIN; the money is held at once and you get a link (mastervtu.com/m/...) to share on WhatsApp or anywhere. The person opens it, signs up free (or logs in) and taps Claim: the money lands in their wallet. Anyone who opens the link can claim it once, so send it only to the right person. Not claimed in 7 days, or you tap Cancel on the link in the same card: the full amount comes back to your wallet. Links count toward your daily send limit and you can't claim your own link.
- Telegram bot${knownBotName() ? ` (@${knownBotName()})` : ''} (Settings › Connect Telegram; only when it's switched on): connect once with a one-time link (15 minutes) and use your wallet by chatting in Telegram: balance, your account number, history; buy data, airtime, electricity, cable, exam PINs, recharge cards and betting; send money, request money, send money by link; and get your notifications there, with Pay and Decline buttons on money requests. Every payment shows the price first and needs your PIN on a secure page that opens inside Telegram: never type your PIN in the chat. Money sent from Telegram is limited to ${naira(config.tgbot.sendDaily)} a day (more: use the app); withdrawals stay in the app. In Settings › Connect Telegram you can switch buying, sending or alerts off, or disconnect. The other services (Social Boost, virtual numbers, buy accounts, Bulk SMS, Invest, Withdraw) open the app inside Telegram from the bot's More button.
- ${w.enabled ? `[Withdraw](#app/withdraw): cash out the wallet to your own bank account (the account name must match yours; customers with only one name on their profile are first asked, on the Withdraw page, for their first name and surname exactly as on their bank account). Fee ${naira(w.fee)}${Number(w.feePercent) > 0 ? `, or ${w.feePercent}% of the amount when that is more${Number(w.feeCap) > 0 ? ` (at most ${naira(w.feeCap)})` : ''}` : ''}; ${naira(w.min)} to ${naira(w.max)} per withdrawal, up to ${naira(w.daily)} a day${lowW ? ` (customers whose identity our team hasn’t verified yet: up to ${naira(lowW)} a day; to raise it they contact support to verify their identity)` : ''}. Money added in the last ${w.holdHours} hours can't be withdrawn yet. ${w.autoPay && config.paystack.secretKey ? `Withdrawals up to ${naira(w.instantMax)} to a bank account the customer has been paid to before (and who has bought before) usually arrive within minutes; the first withdrawal to a new account and larger ones are paid by our team the same day.` : 'Our team then pays it to the bank account, usually the same day.'} If it can't be paid, the amount and fee go back to the wallet.` : 'Withdrawals to bank are switched off right now.'}
- [Auto top-ups](#app/auto): repeat a data, airtime, cable TV or electricity purchase every week or month. Tick "Repeat automatically" when confirming an order with the PIN. If the wallet is short, that run is skipped and tried at the next date. Manage or stop them on the Auto top-ups page.
- [Today’s deals](#app/deals): limited-time discounts applied automatically at checkout, no code needed. Not for bulk orders or auto top-ups.
- Promo codes: at checkout, tap "Have a promo code?", type the code and the lower price shows before the PIN. Codes come from Master VTU (on our social pages, WhatsApp or SMS). Some codes work only on certain services, above a minimum order, a limited number of times or until an end date; the app explains why if a code doesn't work. A code can't be used together with a deal. You don't know any current codes: never make one up.
- Points at checkout: if the customer has check-in points, the checkout shows a box to use them for money off. When the wallet is a little short, the app ticks it automatically if the points cover the difference.
- Dashboard: the four quick buttons are Send, Request, Bills and More. A "Today on Master VTU" card slides through today's tip, live deals and the cheapest awoof (bonus) data on each network; tap a slide to open it.
- Install the app: on Android (Chrome) tap Install on the card at the top of the Dashboard, "Install the app" at the top of the side menu, or the download icon on the home page; on iPhone (Safari) tap Share, then "Add to Home Screen". It opens full screen like a normal app, and it's free.
- [Gift by link](#app/gift): pay now for data or airtime and get a link to send to anyone (WhatsApp, SMS). They open it, type their own number and it's delivered; no account needed. The money is held as "waiting for your friend"; not claimed within ${GIFT_DAYS} days, or cancelled, it goes back to the sender's wallet in full.
- [Payment links](#app/paylinks) (agent accounts only; others see an upgrade button and can become an agent on [Earn](#app/earn)): make a link or invoice for data or airtime at your own selling price and send it to your customer. They pay by card, transfer or USSD without an account; the money lands in your wallet and the order is delivered at once, so what's left is your profit.
- Price alerts: on [Buy data](#app/data), pick a plan and tap "Tell me when it’s cheaper", then set a target price. One notification comes when the price reaches it (up to ${ALERTS_MAX} alerts at a time).
- Data expiry reminders: about a day before a data plan of 7 days or longer runs out, the customer gets a notification ("Your MTN data runs out tomorrow") with a one-tap renew link, between 8am and 9pm. None if they already bought data for that number again.
- Network delays: if a network's orders are slow or failing right now, a yellow notice shows on the Dashboard and on Buy data / Buy airtime for that network. Orders still go through, and anything that fails is refunded automatically. If a customer asks about a delay, say this and suggest another plan type or waiting a few minutes.
- Reviews: after 5 successful purchases the Dashboard asks for a star rating. Happy customers can share a sentence for the website (shown after our team approves it, with first name only); 1–3 stars go privately to our team so we can fix the problem.
- Celebrations: on festive days (New Year, Valentine, Ramadan, Eid, Easter, Independence Day, Christmas and more) customers see a greeting card in the app and get our wishes in their notifications.
- ${checkinKnowledge()}${boostOn() ? `
- [Social Boost](#app/boost): buy followers, likes, views and more for Instagram, TikTok, Facebook, YouTube, X and others. Pick the platform and service, paste the public link to the profile or post (never a password), choose the quantity and pay from the wallet; the price shows before paying (at least ${naira(config.boost.minCharge)} an order). Delivery starts within minutes to hours depending on the service and shows in the order's status; an order the supplier can't complete is refunded for the part not delivered.` : ''}${otpOn() ? `
- [Virtual numbers](#app/numbers): rent a number to receive a verification code (OTP) for WhatsApp, Telegram, Facebook and other apps. Pick the app and country, pay from the wallet, use the number in that app, and the code shows on the page. If no code arrives in time, cancel it and the money goes back to the wallet. Each number is for one code, for a short time.` : ''}${accountsOn() ? `
- [Buy accounts](#app/accounts): ready-made Instagram, Facebook, TikTok, X, email (Outlook, Hotmail), VPN and gaming accounts. Pick one, choose how many and the email address the login details go to, and pay from the wallet. "Instant" accounts arrive by email within minutes (check spam); "Sourced" ones are found by hand and can take a day or more. Cancelled or undelivered orders are refunded automatically; delivered accounts can't be refunded. Advise changing the password and adding their own email and phone after logging in, and using the accounts within each platform's rules.` : ''}
- [My Business](#app/business): for agents who resell. Set your selling prices, share your price list, see sales, estimated profit and customers to follow up.
${agentStoresKnowledge()}${smsReady() && config.services.sms !== false ? `
- [Bulk SMS](#app/sms): send a text to up to ${SMS_MAX_NUMBERS} numbers at once, ${naira(f.smsPrice)} per page per number (160 characters is one page). Sender name: customers type their own (3 to 11 letters or numbers, e.g. their business or church name); left empty it sends as MasterVTU. Names of banks, networks or government offices are refused. Messages asking for PINs, OTPs, BVN or passwords, or pretending to be a bank or network, are blocked.` : ''}`;
}

const boostOn = () => boostReady() && config.services.boost !== false;
const accountsOn = () => accountsReady() && config.services.accounts !== false;
const otpOn = () => otpReady() && config.services.otp !== false;

/** Each customer's own bank account (Paystack dedicated account) for funding the wallet by transfer. */
function dvaKnowledge() {
  if (!dvaOn()) return '';
  const d = config.dva;
  const fee = d.feePercent > 0 ? `a ${d.feePercent}% charge${d.feeCap > 0 ? ` (at most ${naira(d.feeCap)})` : ''}${d.feeMin > 0 ? `, at least ${naira(d.feeMin)}` : ''} is taken from each transfer` : 'no charge';
  return `every verified customer gets their OWN bank account number (shown on the dashboard and the [Wallet](#app/fund) page, in their own name). A transfer to it from any bank app or POS funds the wallet automatically, usually within a minute; ${fee}. This is the only account number customers should ever pay into: it belongs to them alone, so never give them any other account number. If their account isn't shown yet, it is still being created (it can take a few minutes after verifying the email); if a transfer hasn't arrived after 30 minutes, they should contact support with the bank's receipt. They can also pay by card: `;
}

function checkinKnowledge() {
  const c = getCheckinSettings();
  if (!c.enabled) return 'Daily check-in points: paused right now.';
  return `Daily check-in ([Earn & rewards](#app/earn)): tap "Check in" once a day to collect points (${c.ladder.join(', ')} points over a 7-day streak; missing a day restarts it). Each point is worth ${naira(c.pointValue)} off a future order at checkout (up to ${c.maxPct}% of an order, at most ${naira(c.maxNaira)}).${c.needPurchaseDays ? ` Only customers who bought something in the last ${c.needPurchaseDays} days can check in.` : ''} Tap the points total on the Earn page to see the points history.`;
}

function internetKnowledge() {
  const net = typeof provider.buySmile === 'function' ? publicInternet() : null;
  if (!net) return 'Internet subscriptions (Smile, Spectranet): not available right now.';
  const s = net.providers[0];
  const cheap = s.plans.filter(p => p.type === 'data').slice(0, 4).map(p => `${p.name}${p.validity ? ' (' + p.validity + ')' : ''} ${naira(p.price)}`).join(', ');
  return `Internet subscriptions ([Internet](#app/internet)): renew a Smile home or office internet account. The customer enters their Smile account ID (on the router, SIM pack or Smile app), the account name is checked, then they choose a data plan, a voice bundle${s.airtime ? ` or Smile airtime (${naira(s.airtime.min)} to ${naira(s.airtime.max)})` : ''}. ${s.plans.length} plans, e.g. ${cheap}. Spectranet is not available yet.`;
}

function bettingKnowledge() {
  if (config.services.betting === false || typeof provider.fundBetting !== 'function') return 'Betting top-ups: not available right now.';
  const b = publicBetting();
  return `Fund betting ([Fund betting](#app/betting)): customers top up their betting account at ${b.companies.map(c => c.name).join(', ')} from the wallet. They choose the company, enter their betting customer ID (shown in their betting account's profile or deposit page), and the account name is checked before paying. Amount ${naira(b.min)} to ${naira(b.max)} per top-up, plus a ${naira(b.fee)} service fee. Funds go straight to the betting company and can't be reversed once delivered. 18+ only; encourage responsible betting and never encourage anyone to gamble.`;
}

function rechargeKnowledge() {
  if (config.services.recharge === false || typeof provider.buyRechargePins !== 'function') return 'Recharge card printing: not available right now.';
  const r = publicRecharge();
  const prices = r.networks.map(n => `${n}: ` + r.values.map(v => `₦${v} card ${naira(r.prices[n][v])}`).join(', ')).join('; ');
  return `Recharge card printing ([Print recharge card](#app/recharge)): buy airtime recharge PINs (₦100, ₦200 or ₦500 cards, 1 to ${r.maxQuantity} at a time) to print, sell in a shop or give to family. Price per card: ${prices}. After paying, the PINs and serial numbers show on the receipt with a Print cards button that prints them as cut-out cards (or saves them as a PDF). They stay in Transactions to print again. Each PIN works once: keep printed cards safe. To load a card: MTN *311*PIN#, Glo *123*PIN#, Airtel *126*PIN#, 9mobile *222*PIN#.`;
}

/** What the assistant may know about this customer. */
export function customerContext(user) {
  if (!user) return 'CUSTOMER: a visitor who is not signed in. You can explain services and prices, and help them sign up or log in. You can\'t see any account details.';
  const u = get('SELECT * FROM users WHERE id = ?', user.id);
  const txns = all('SELECT ref, title, total_kobo, direction, status, fields, created_at FROM transactions WHERE user_id = ? ORDER BY created_at DESC LIMIT 8', u.id);
  const sales = all(`SELECT ref, network, amount_kobo, payout_kobo, method, status, note, created_at FROM airtime_sales WHERE user_id = ? ORDER BY created_at DESC LIMIT 5`, u.id);
  const pinLocked = u.pin_locked_until && Date.parse(u.pin_locked_until) > Date.now();
  const note = t => { try { return (JSON.parse(t.fields).find(([k]) => k === 'Note') || [])[1] || ''; } catch { return ''; } };
  return `CUSTOMER ACCOUNT (signed in; private to this customer)
Name: ${u.name}
Account verified: ${u.email_verified_at ? 'yes (email)' : u.phone_verified_at ? 'yes (phone, by SMS code)' : 'NO, they must verify before funding or buying'}
Transaction PIN: ${u.pin_hash ? (pinLocked ? `set, but LOCKED after wrong attempts until ${when(u.pin_locked_until)}` : 'set') : 'NOT set yet (needed for purchases)'}
Wallet balance: ${naira(toNaira(u.wallet_kobo))}
${(b => (b ? (b.status === 'active' ? `Own bank account for funding: ${b.bank} ${b.number} (${b.name})` : b.status === 'needs_id' ? 'Own bank account: waiting for identity details; ask support' : 'Own bank account: being created') + '\n' : ''))(publicDva(u))}Check-in points: ${u.points || 0}
${(g => (g ? `Welcome bonus: ${naira(g.amount)}, LOCKED (not in the wallet balance yet). ${g.friends} of ${g.needed} referred friends have bought at least ${naira(g.minSpend)} so far.
` : ''))(giftStatus(u))}Referral code: ${u.referral_code}
Account type: ${u.tier === 'agent' ? 'agent (buys at agent prices, no cashback)' : 'customer'}
${(s => (s ? `Own store: ${s.name} at ${siteUrl(s)}, ${{ pending: 'waiting for our approval', active: 'open', suspended: s.status_note === 'fee' ? 'paused because the monthly fee was not paid (they can tap Pay now on Own a VTU website)' : 'paused by our team (they should contact support)', closed: 'closed' }[s.status] || s.status}${s.paid_until ? `, monthly fee paid until ${when(s.paid_until)}` : ''}
` : ''))(siteOfOwner(u.id))}Rewards balance (cashback + referral commission): ${naira(toNaira(u.rewards_kobo || 0))}
Recent transactions (newest first):
${txns.length ? txns.map(t => `- ${when(t.created_at)} · ${t.title} · ${t.direction === 'credit' ? '+' : '-'}${naira(toNaira(t.total_kobo))} · ${t.status}${note(t) ? ` (${note(t)})` : ''} · ref ${t.ref}`).join('\n') : '- none yet'}
Airtime sales:
${sales.length ? sales.map(s => `- ${when(s.created_at)} · ${s.network} ${naira(toNaira(s.amount_kobo))} → ${naira(toNaira(s.payout_kobo))} to ${s.method} · ${s.status}${s.note ? ` (${s.note})` : ''} · ref ${s.ref}`).join('\n') : '- none'}
Savings: ${(() => { const x = savingsSummary(u.id); return x.active ? `${x.active} active plan(s), ${naira(x.saved)} saved, ${naira(x.pendingProfit)} profit due at the end` : 'no active savings'; })()}
Current time: ${when(new Date().toISOString())}`;
}

/**
 * Streams a reply. `history` is [{role:'user'|'assistant', content:string}], ending with the customer's message.
 * Calls onText(chunk) as text arrives. Resolves to { refused: boolean }.
 */
/** True when the service refused the key itself (not "busy"). */
export const isKeyRejection = err => { const st = err?.status, d = String(err?.message || ''); return st === 401 || st === 403 || (st === 400 && /API[_ ]?KEY/i.test(d)); };
// Backup services whose key was refused: skipped for a while (and logged once) instead of breaking the main one.
const backupDown = new Map();
const BACKUP_PAUSE_MS = 30 * 60_000;
const pause = (ms, signal) => new Promise(r => { const t = setTimeout(r, ms); signal?.addEventListener?.('abort', () => { clearTimeout(t); r(); }, { once: true }); });

export async function streamReply({ user, history, onText, signal }) {
  const main = config.ai.provider;
  if (!PROVIDERS[main]) throw new AIError(`Unknown AI_PROVIDER "${main}"`, 500);
  const rules = RULES + '\n\n' + storeKnowledge();
  const args = { rules, user, system: rules + '\n\n' + customerContext(user), history, signal };
  let sent = false;
  const track = t => { if (t) sent = true; onText(t); };
  const callMain = () => PROVIDERS[main]({ ...args, model: config.ai.model, onText: track });
  let mainErr;
  try { return await callMain(); } catch (err) { mainErr = err; }
  const retryable = e => !e?.status || e.status === 429 || e.status >= 500;
  if (sent || signal?.aborted || !retryable(mainErr)) throw mainErr;
  // Busy for only a few seconds (free plans limit tokens per minute): wait and ask the main service again.
  if (mainErr.status === 429 && mainErr.retryAfter > 0 && mainErr.retryAfter <= 12) {
    await pause(Math.ceil(mainErr.retryAfter * 1000) + 300, signal);
    if (signal?.aborted) throw mainErr;
    try { return await callMain(); } catch (err) { if (sent || signal?.aborted || !retryable(err)) throw err; mainErr = err; }
  }
  // Backup services: any other one with a key that hasn't been refused recently.
  const backups = ['gemini', 'groq', 'anthropic'].filter(p => p !== main && config.ai.keys[p] && PROVIDERS[p] && !(backupDown.get(p) > Date.now()));
  for (const p of backups) {
    console.warn(`[assistant] ${main} failed (${mainErr.status || 'network'}); answering with ${p} instead.`);
    try { return await PROVIDERS[p]({ ...args, model: config.ai.defaultModels[p], onText: track }); }
    catch (e) {
      if (sent || signal?.aborted) throw e;
      if (isKeyRejection(e)) { backupDown.set(p, Date.now() + BACKUP_PAUSE_MS); console.error(`[assistant] backup ${p} refused its key (${e.status}): check ${p.toUpperCase()}_API_KEY. Skipping it for 30 minutes.`); }
      else console.warn(`[assistant] backup ${p} also failed (${e.status || 'network'}).`);
    }
  }
  // Report the main service's own problem ("busy"), never a backup's key problem, which would switch the chat off.
  throw mainErr;
}
export { AIError };
