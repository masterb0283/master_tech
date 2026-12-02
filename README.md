# MASTER_TECH — VTU platform

A Node.js VTU (virtual top-up) platform for Nigerian customers. It sells data bundles and airtime on MTN, Airtel, Glo and 9mobile, electricity tokens and bill payments for 10 distribution companies (DisCos), DStv/GOtv/StarTimes subscriptions, and WAEC/NECO/NABTEB/JAMB PINs. Everything is paid from one wallet protected by a transaction PIN.

## Quick start

```bash
npm install
cp .env.example .env      # optional: defaults work out of the box
npm run dev               # restarts on file changes
# or: npm start
```

Open http://localhost:3000. Set `ADMIN_EMAIL` in `.env` to **your** email first: that account is the store owner. It is always an admin, and it is the only account that can approve other admins (Admin › Admins). Nobody becomes admin just by signing up first.

Requirements: Node.js 22.13 or newer. It uses the built-in `node:sqlite` module, so there are no native build steps.

## Tests

```bash
npm test
```

These are end-to-end API tests. They cover signup and referrals, the CSRF guard, PIN rules and lockout, server-side pricing, the insufficient-balance check, electricity tokens, the automatic refund when a provider fails, webhook signature and idempotency, admin refunds, and password reset.

## Project structure

```
server.js                 Express app: security headers, API mount, static frontend, error handler
src/config.js             Reads .env; brand, fees, support details, provider choice
src/db.js                 SQLite schema; seeds the default data plans
src/security.js           scrypt hashing, session cookies, CSRF guard, rate limiting, CSP
src/ledger.js             Wallet credit/debit (in kobo, inside DB transactions), API-safe shapes
src/catalog.js            Networks, DisCos, cable packages, exams, default plans
src/providers/mock.js     Simulated VTU provider (the default)
src/providers/template.js Starting point for a real aggregator (VTpass, ClubKonnect, …)
src/routes/
  public.js    GET  /api/bootstrap, /api/catalog, /api/health
  auth.js      POST /api/auth/signup | login | logout | forgot | reset
  account.js   /api/me, /me/password, /me/pin, /dashboard, /transactions(.csv), /referrals, /wallet/fund
  services.js  POST /api/verify/meter, /api/verify/smartcard, /api/purchase
  webhooks.js  POST /api/webhooks/payment   (payment gateway → wallet credit)
  admin.js     /api/admin/overview, plans, users, transactions, refunds, CSV exports
public/                   Frontend (index.html, styles.css, app.js); it uses no build step
test/api.test.js          node:test suite
```

## How a purchase works

1. The client sends `POST /api/purchase` with the service details and the 4-digit PIN.
2. The server **re-prices the order** from the catalog or database. Prices sent by the client are ignored.
3. For electricity and cable, the server verifies the customer with the provider.
4. The server checks the PIN. Five wrong attempts lock purchases for 15 minutes.
5. It reserves the funds atomically: the wallet is debited and the transaction is recorded as `pending`.
6. It calls the VTU provider.
   - On success, the transaction becomes `success` and stores any token or PINs.
   - If the provider **rejects** the order, the wallet is **refunded automatically** and the transaction becomes `failed`.
   - If the result is **unknown** (timeout, dropped connection, provider error 5xx), the order stays `pending` and the money stays reserved, because the provider may already have delivered. Check with your provider, then go to **Admin › Transactions** (filter: Pending) and click **Mark delivered** or **Fail & refund**. The customer sees "Processing — awaiting confirmation".

Money is stored as whole kobo integers, so there are no floating-point rounding errors, and a database `CHECK` constraint stops a wallet from going negative.

## Deploying on Railway

The app keeps its data in one SQLite file, so it needs a host with a permanent disk and a server that stays on.
Railway works as-is (Vercel and other "serverless" hosts don't: they can't keep the file and stop background jobs).

1. Railway › **New project › Deploy from GitHub repo** › pick this repo. `railway.json` sets the start command,
   health check (`/api/health`) and auto-restart; `.node-version` pins Node 24.
2. Service › **Settings › Volumes › Add volume**, mount path **`/data`** (this is where the database lives).
3. Service › **Variables › Raw Editor**: paste your variables. Set at least `NODE_ENV=production`, `DEMO_MODE=false`,
   `DB_FILE=/data/master-tech.db`, `SECURE_COOKIES=true`, `TRUST_PROXY=true`, `ADMIN_EMAIL`, the ClubKonnect, Paystack,
   mail and AI keys, and `PUBLIC_URL`.
4. Service › **Settings › Networking › Generate domain** (or add your own). Put that `https://` address in `PUBLIC_URL`.
5. **Move your existing data (once):** set `IMPORT_TOKEN` to a long random secret (32+ characters) on Railway, then on
   your PC run `npm run upload-db -- https://your-app.up.railway.app <IMPORT_TOKEN>`. It only works while the Railway
   database has no accounts, checks the file, and restarts the app on it. Then **delete `IMPORT_TOKEN`** in Railway.
6. Paystack dashboard › Settings › API keys & webhooks: webhook URL `https://your-app.up.railway.app/api/webhooks/paystack`.
7. Keep **one** replica (the default): the database file can't be shared between copies.

Daily backups are written to `/data/backups` on the volume; also download one now and then (Railway volume backups,
or Admin tools) so a copy exists off the server.

## Going live

**Safety check.** With `NODE_ENV=production` the server **refuses to start** if a setting would lose money or lock customers out:
- the mock provider with `DEMO_MODE=false`;
- email verification switched on with no email service;
- no `ADMIN_EMAIL`.

Other risks are printed as warnings. All of them are listed in **Admin › Settings › Go-live checklist**. In production, `DEMO_MODE` defaults to off, `TRUST_PROXY` defaults to on, and all dates use Nigerian time (`Africa/Lagos`).

1. **VTU provider.** Copy `src/providers/template.js`, implement each method against your aggregator's API, and register it in `src/providers/index.js`. Then set `VTU_PROVIDER=<name>` and put the API keys in `.env`.
2. **Payments.** Point your gateway's (Paystack, Monnify, Flutterwave…) "transfer received" webhook at `POST /api/webhooks/payment`. Adapt the payload mapping in `src/routes/webhooks.js` and set `PAYMENT_WEBHOOK_SECRET`. Credits are idempotent per gateway reference.
3. **Turn off demo mode.** `DEMO_MODE=false` disables instant top-ups and stops returning reset links to the browser.
4. **Email.** Send password-reset links from `src/routes/auth.js` (search for `TODO`).
5. **HTTPS.** Set `NODE_ENV=production`, `SECURE_COOKIES=true`, and `TRUST_PROXY=true` behind a reverse proxy.
6. **Support details and fees.** Set `SUPPORT_*`, `WELCOME_BONUS`, `AIRTIME_DISCOUNT` and the other fee values in `.env`. Edit data plan prices in **Admin › Data plans**.
7. **Backups.** The database is a single file (`DB_FILE`, default `data/master-tech.db`), so back it up regularly. When traffic grows, the SQL in `src/` ports easily to PostgreSQL.

## Email verification

New customers get a 6-digit code by email after signing up. Until they enter it they can browse, but they can't fund their wallet or buy anything. The welcome and referral bonuses are paid at verification, which stops people farming bonuses with fake accounts. Codes expire after 15 minutes and stop working after 5 wrong tries, and a new code can be requested once every 60 seconds.

The email also has a **Verify my email** button (`#verify-link?k=…&c=…`): one tap verifies the email in any browser, with the same expiry and wrong-try rules as the code. New sign-ups are signed in by the link, and the original sign-up tab follows automatically. Existing accounts are verified but not signed in by the link. The code is after `#`, so it never reaches the server in the link itself.

**Sending real emails.** By default (`MAIL_PROVIDER=console`), emails are printed in the server terminal and, in demo mode, the code is also shown on screen. To send real emails:
1. Create a free account at [resend.com](https://resend.com) (or [brevo.com](https://brevo.com)) and verify your domain or sender address.
2. In `.env`, set `MAIL_PROVIDER=resend`, `RESEND_API_KEY=…` and `MAIL_FROM=MASTER_TECH <no-reply@yourdomain.com>`. For Brevo, set `MAIL_PROVIDER=brevo` and `BREVO_API_KEY=…` instead.
3. Restart the server. Codes then stop appearing on screen, and the same service sends admin codes and password-reset links.

## Admin panel

**Security.**
- **Unlocking:** only accounts with the admin role, a verified email and an active status can open the panel. Each time, they unlock it with their password and a 6-digit code emailed to them.
- **Auto-lock:** the unlock applies to that browser only. It ends after `ADMIN_SESSION_MINUTES` (default 15) without activity, or straight away with **Lock now**.
- **IP allow-list:** `ADMIN_IPS` can limit the panel to specific IP addresses.
- **Owner-approved admins only:** the account matching `ADMIN_EMAIL` is the store owner. It is always admin, and other admins can't change, suspend or sign it out. Only the owner can make someone an admin, either by promoting an existing account or by approving an email in **Admin › Admins**, which then becomes admin on sign-up. Approved admins still need to verify that email before the panel opens. Signing up first never gives admin.
- **Self-protection:** admins can't suspend, demote or unverify themselves.
- **Audit log:** every admin action is recorded with who did it, from which IP and what changed, including failed unlock attempts and exports. Passwords and codes are never logged.
- **Not editable from the panel:** security settings live in `.env`, so a stolen admin login can't switch them off.

**What admins control.**
- **Customers:**
  - search by name, email, phone or account number, and filter by admins, unverified or suspended;
  - open a customer to see their wallet, spending, transactions and signed-in devices;
  - credit or debit their wallet (with a reason), edit their name and phone, or mark their email verified;
  - reset their PIN, sign them out everywhere, make or remove admins, or suspend and activate the account;
  - export to CSV.
- **Transactions:** filter by service and status, refund successful orders, fail and refund stuck pending orders, and export to CSV.
- **Data plans:** add, edit (price, type, validity), hide or delete plans, change prices in bulk by % or ₦ for a network or type, and reset to the defaults.
- **Services & prices:**
  - switch each service on or off;
  - turn on maintenance mode, which pauses all customer purchases;
  - pause new sign-ups;
  - set a site-wide announcement banner;
  - set cable TV package prices and exam PIN prices.
- **Settings:** fees and bonuses (welcome, referral, airtime discount, electricity and cable fees, funding limits, tariff) and support contacts. Values in `.env` are the defaults; anything saved in the panel overrides them and survives restarts.

## Airtime to cash

Customers can sell airtime they don't need and get paid into their wallet or their bank account.

**How it works.**
1. On **Sell airtime**, the customer picks the network and amount and sees what they'll receive. The page shows your receiving number and the transfer code for their network, for example MTN `*600*number*amount*PIN#`.
2. They send the airtime from their phone, tick “I have sent the airtime”, and confirm with their transaction PIN. This creates a **pending** request, and the owner (`ADMIN_EMAIL`) gets an email.
3. Check the receiving SIM. In **Admin › Airtime to cash**:
   - **Approve:** you can lower the amount if less arrived, and the payout follows it.
     - **Wallet** payouts are credited at once.
     - **Bank** payouts become *Paying out*. Send the transfer from your bank app, then click **Mark paid** and enter the transfer reference.
   - **Decline:** give a reason, which the customer sees. Nothing is paid.
4. The customer is emailed at each step and sees the status on their Sell airtime page.

**Why it isn't automatic.** Networks offer no API to confirm that airtime arrived on a SIM, so a person checks every sale. Each step re-checks the status inside a database transaction, so a sale can't be approved or paid twice, even with double clicks.

**Fraud controls.**
- Selling requires a verified email and the transaction PIN.
- Bank payouts only go to an account whose name matches the customer's name. Admins also see a ✓ or “Name differs” badge.
- Each customer has a daily limit and a maximum of 3 open requests.
- Exact duplicates are refused.
- Admins see a “First sale” badge for new sellers.
- Every action is in the audit log.

**Settings.** The receiving number, payout rate, on/off switch for each network, and the minimum, maximum and daily limits are all editable in Admin › Airtime to cash. Starting values come from `SELL_AIRTIME_*` in `.env`. A network with no receiving number stays closed.

## AI assistant

The **Ask AI** button opens a chat helper. It runs on a free AI service by default (Google Gemini), and can also use Groq (free plan) or Claude (paid).

**What visitors and customers get.**
- **Visitors** can ask about services and prices and get help signing up.
- **Signed-in customers** can also ask about their own account: balance, recent orders and their status, airtime sales, and whether their PIN is set or locked.
- **Guidance:** answers include links that open the right page (Buy data, Wallet…), plus a "Talk to a person" link to WhatsApp.

**How it works.**
- **What the AI is given:** each message sends the AI service the live store information (current prices, fees, services, policies) and the signed-in customer's own account snapshot. Admin price changes show up in answers straight away.
- **Privacy:** passwords, PINs and other customers' data are never sent.
- **Answers only:** the assistant can't move money, place orders or change settings.
- **Server:** `src/assistant.js` holds the instructions and context; the route is `src/routes/assistant.js`. Replies stream word by word.
- **Refusals:** if the AI service blocks a request for safety reasons, the customer gets a polite message and the WhatsApp link. On Claude, the API first retries on a fallback model (`fallbacks: "default"`).
- **Chat history:** stays in the browser tab and is cleared on logout. Conversations aren't stored on the server.

**Choosing the AI service (`AI_PROVIDER`).**

| Service | Cost | Where to get the key | `.env` setting | Default model |
|---|---|---|---|---|
| `gemini` (default) | Free tier | [aistudio.google.com/apikey](https://aistudio.google.com/apikey) | `GEMINI_API_KEY` | `gemini-3.5-flash-lite` |
| `groq` | Free plan | [console.groq.com/keys](https://console.groq.com/keys) | `GROQ_API_KEY` | `openai/gpt-oss-20b` |
| `anthropic` | Paid | [platform.claude.com](https://platform.claude.com) | `ANTHROPIC_API_KEY` | `claude-opus-5-5` |

If `AI_PROVIDER` is empty, the first service with a key is used, in the order above. `AI_MODEL` overrides the model.

**Before choosing a free tier:**
- **Data use:** Google may use free-tier Gemini conversations to improve its products; its paid tier doesn't.
- **Limits:** free tiers have request limits. When one is reached, customers see "The assistant is busy right now. Please try again in a minute."

**Turning it on.**
1. Get a free key at [aistudio.google.com/apikey](https://aistudio.google.com/apikey).
2. In `.env`, set `GEMINI_API_KEY=…`.
3. Restart the server. Admins can switch the assistant off at any time in **Admin › Services & prices**.

**Limits.** `AI_DAILY_LIMIT` sets messages per customer per day (default 60), and `AI_GUEST_LIMIT` sets messages per visitor per hour (default 15).

## SIM name check (airtime to cash)

Customers must enter the **name the sending SIM is registered to**, and it must match their profile name. In **Admin › Airtime to cash**, a new sale shows **Verify SIM** instead of **Approve**:

1. **Check who the number is registered to.** The pop-up lists three ways:
   - a KYC/NIN phone lookup (Dojah, Prembly, Youverify);
   - a name check in OPay, PalmPay or Moniepoint, using the number as the account number;
   - calling the number.
2. **Record the result.** Click **Name matches**, or **Doesn't match** and write the name you found.
3. **Approve or decline.** The sale can only be approved after the name is marked as matching. A mismatch blocks approval, so decline the sale.

Every check is recorded in the audit log.

## Loans

**What customers see.** The **Borrow** button and the **Loan** tile show only a short message: loans are for trusted, verified customers after 3 months of consistent use, so keep using the app and check back later. Customers who qualify see "Good news" instead. They are never shown the rules, amounts or their limit, and the AI assistant doesn't know them either.

**The rules (private).** A customer is eligible after **at least one purchase in each of the last 3 full calendar months**: in December, that means September, October and November. The loan is **data or airtime worth up to 10%** of everything they've spent.

**Where admins see it.** Open a customer in **Admin › Customers** to see:
- their last 3 months and whether they bought in each;
- their total spend and loan limit;
- whether they're eligible.

Loan requests aren't open yet. The logic is `loanStatus` in `src/extras.js`.

## Paystack (wallet funding)

Customers fund their wallet on **Wallet** (`src/paystack.js`).

**How a payment works.**
1. The customer enters an amount, and the page shows the payment charge and the total before they pay.
2. They pay on Paystack's secure page by card, bank transfer or USSD.
3. Paystack sends them back to the site.
4. The server asks Paystack directly whether the payment succeeded (`/transaction/verify`). The wallet is credited **once**, only for a `success` in NGN for the full amount.

**When a customer doesn't come back.** If they close the page, the payment is still confirmed:
- by the **webhook** (`POST /api/webhooks/paystack`);
- or by a background check every 5 minutes.

Webhook signatures are checked, accepting both the `whsec_` format (`paystack-signature`) and the classic `x-paystack-signature`. Money only moves after the direct check with Paystack, so a forged notification can't credit anyone.

**Setup.**
1. Put `PAYSTACK_SECRET_KEY` (`sk_live_…`), `PAYSTACK_PUBLIC_KEY` and `PAYSTACK_WEBHOOK_SECRET` (`whsec_…`) in `.env`.
2. Set `PUBLIC_URL` to your real address, so Paystack can send customers back.
3. In the Paystack dashboard, set the webhook URL to `https://YOUR-DOMAIN/api/webhooks/paystack`.

**Payment charge.** The charge is % + flat, with no flat part for small payments, and a cap. It's editable in **Admin › Settings**; set it to match your Paystack pricing.

## ClubKonnect (real deliveries)

`src/providers/clubkonnect.js` connects MASTER_TECH to ClubKonnect (Nellobyte Systems) for data, airtime, electricity, cable TV and WAEC PINs. Set `CLUBKONNECT_USER_ID` and `CLUBKONNECT_API_KEY` in `.env`.

**Products and prices.** **Admin › Data plans › Sync from ClubKonnect** loads:
- ClubKonnect's data plans, with their costs and product codes;
- cable packages, with their package codes;
- the exam PINs it sells (currently WAEC).

Selling price = cost + your markup (default 5%, at least ₦10 profit), rounded up to ₦5. The table shows each plan's cost and profit. You can't set a price at or below cost by hand, by bulk change or through agent discounts. Plans ClubKonnect doesn't sell are hidden, and NECO, NABTEB and JAMB are hidden while ClubKonnect has none.

**How an order is handled.**
- **Delivered at once:** the order is successful.
- **Accepted but still processing:** the app checks for up to ~20 seconds. If it's still processing, the order stays **pending**, and a background check every 2 minutes completes it, or refunds the customer if ClubKonnect cancels it.
- **Rejected:** for example a wrong number or a low ClubKonnect balance, the customer is refunded at once.
- **Unclear answers never trigger a refund.** You can also press **Check now** on the ClubKonnect card.

**Going live with ClubKonnect.**
1. Fund your ClubKonnect wallet. Its balance shows on the card.
2. Set `VTU_PROVIDER=clubkonnect` in `.env` and restart.
3. Free demo top-ups switch off automatically. To test, credit your own wallet in **Admin › Customers** and buy one small item.
4. Connect a payment gateway so customers can fund wallets, then set `DEMO_MODE=false`.

ClubKonnect charges the full airtime value and pays its airtime cashback later (MTN 3%, Glo 8%, Airtel 3%, 9mobile 7% at the time of writing). Keep your airtime discount and agent airtime discount below those rates.

## Welcome gift (locked until friends buy)

New customers get the welcome gift (`WELCOME_BONUS`, ₦1,000) when they verify their email, but it is **locked**: it sits
outside the wallet until they have referred `WELCOME_GIFT_REFERRALS` friends (default 3) who have each made successful
purchases of at least `WELCOME_GIFT_MIN_SPEND` (default ₦1,000) in total. Then it moves into the wallet once, as
"Welcome gift unlocked". Customers see their progress on the Dashboard and the Refer & earn page. All three numbers can
be changed in Admin › Settings; set friends to 0 to pay the gift straight away. Failed or refunded orders don't count.

## Alerts, receipts and help requests

- **Low VTU balance alert:** every 10 minutes the server checks the ClubKonnect wallet. Below `ALERT_LOW_BALANCE`
  (default ₦5,000) the owner (`ADMIN_EMAIL`) is emailed, at most every 6 hours while it stays low, and straight away
  again after a top-up if it drops again.
- **Daily summary:** from 7am each day the owner gets yesterday's orders, sales, profit, money in, new customers,
  failed orders, plus what needs attention now (pending orders, open help requests, airtime-to-cash queue).
- **Customer receipts:** after every successful purchase or Paystack top-up (with tokens/PINs). Customers can turn them
  off in Settings; the owner can turn them off for everyone.
- **Help & support:** customers report a problem from an order's receipt ("Problem with this order? Report it") or the
  Help & support page (max 5 open requests each). The owner is emailed; admins reply from Admin › Support and the
  customer gets the reply by email and in the app.

All of it is set in Admin › Settings › Alerts & emails, which also has buttons to check the balance and send the summary now.
Emails need `MAIL_PROVIDER` set up (otherwise they are printed in the server log). Links in emails use `PUBLIC_URL`.

## Notifications, fingerprint login, promo codes, send money, reviews

- **Notification bell** (top bar): orders delivered, wallet funded, refunds, bonuses, transfers, support replies,
  security notices. **Phone notifications** (Settings) send the same as push notifications to the phone/computer,
  using `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` (generate with `npx web-push generate-vapid-keys`). On iPhone, the
  site must be added to the Home Screen first (Safari 16.4+).
- **Fingerprint / Face ID login** (passkeys, Settings › Fingerprint / Face ID login). Tied to the address in
  `PUBLIC_URL`: after moving to a new domain, customers set it up again. Purchases still need the PIN.
- **New-device alerts**: signing in from a browser the account hasn't used before emails + notifies the customer.
- **Promo codes** (Admin › Promos): % (with a cap) or fixed ₦ off, per service, minimum order, dates, total and
  per-customer limits. Failed/refunded orders don't use a code. Customers enter it on the confirm screen.
- **Send money** (wallet to wallet, free): by phone, email or Customer ID, name shown before sending, PIN required.
  Limits `TRANSFER_MIN` (₦50), `TRANSFER_MAX` (₦50,000), `TRANSFER_DAILY` (₦100,000).
- **Customer reviews** (Admin › Settings › Customer reviews) appear on the home page once you add one.
  **Trust details** (Admin › Settings › Support contacts): CAC number and social links in the footer / About us.
- **SEO and sharing**: link-preview tags (WhatsApp/Facebook/X) with `/images/og-image.jpg`, `robots.txt`,
  `sitemap.xml` and organisation data for Google, all using `PUBLIC_URL`.

## Auto top-ups, bulk buying, withdrawals, reseller API, help centre, analytics

- **Auto top-ups** (`app/auto`): on the confirm screen for data, airtime, cable TV or electricity, customers pick
  *Every week* / *Every month*. Due orders run every 5 minutes at that day's price; a short wallet skips that time
  (and says so); 3 failures in a row pause it. Up to 10 per customer.
- **Bulk buy** (`app/bulk`): data or airtime to 2–100 numbers with one PIN. Runs in the background (survives
  restarts), one order per number with normal refunds, one summary notification instead of 100 receipts.
- **Withdraw to bank** (`app/withdraw`, Admin › Withdrawals): the wallet is debited (amount + `WITHDRAW_FEE`) at
  once. With Paystack connected the account name is looked up and compared with the customer's name. You pay from
  your bank, then **Mark as paid** with the transfer reference, or **Reject** (full refund, fee included). Money
  added in the last `WITHDRAW_HOLD_HOURS` (24) can't be withdrawn yet. Fees show in Admin › Money as other income.
- **Reseller API** (`app/developer`): customers create one key (PIN required, shown once, only a hash stored) and
  call `/v1/balance`, `/v1/plans`, `/v1/data`, `/v1/airtime`, `/v1/orders/{request_id}` with
  `Authorization: Bearer mt_live_…`. Every order needs a `request_id`; repeating it never charges twice. Turn off
  with `RESELLER_API=false`.
- **Help centre** (`/help`): server-rendered articles (in `src/help.js`) listed in `sitemap.xml` for Google.
- **Analytics** (Admin › Analytics): visitors, page views, sign-ups, top pages, where visitors came from and devices.
  Stored on your own server; no cookies; visitor IDs change daily; bots and admin pages aren't counted.

## Telegram alerts

Instant alerts on the owner's phone (they never land in spam). Setup:
1. In Telegram open **@BotFather**, send `/newbot`, pick a name. Copy the bot **token** (`123456789:AA…`).
2. Put it on the server as `TELEGRAM_BOT_TOKEN` (Railway › Variables).
3. Admin › Settings › Telegram alerts › **Connect my Telegram**, tap the link, press **Start** in the bot, then
   "I've pressed Start". Only the store owner can connect or change it.

Alert types (each can be switched off): new help requests, low ClubKonnect balance, airtime-to-cash requests, deposits
above an amount (default ₦5,000), failed or stuck orders, price changes, problems (backup not sent, Paystack webhook
rejected), new customers (off by default) and a short daily summary.

## Price protection and nightly backups

- **Price protection** (Admin › Settings › Alerts & emails): every morning from 6am the app compares your prices with
  ClubKonnect's current costs. In "raise" mode (default) any data plan or WAEC PIN selling below cost + your minimum
  profit (`PRICE_MIN_PROFIT`, default ₦10) is raised, and plans ClubKonnect no longer sells are hidden. "Only email me"
  changes nothing but reports it. Costs, recharge card rates and the betting company list are refreshed either way.
  You're emailed whenever something changed. "Check prices now" runs it straight away.
- **Nightly backup email**: from 1am each night the whole database is compressed, **encrypted with `BACKUP_PASSWORD`**
  (AES-256-GCM) and emailed to `ADMIN_EMAIL` as `master-tech-backup-YYYY-MM-DD.txt`. Without the password the file is
  useless, so keep the password somewhere safe (it is also in your private `.env.railway`). Nothing is ever sent
  unencrypted: no password, no email. To restore:
  ```
  node scripts/restore-backup.mjs master-tech-backup-2026-12-02.txt restored.db
  npm run upload-db -- https://new-server <IMPORT_TOKEN> restored.db
  ```

## Fund betting

Customers top up their account at Bet9ja, SportyBet, 1xBet, BetKing, BetWay, NairaBet, MSport, BetPawa, BangBet,
LiveScoreBet, BetLand, NaijaBet or iLOTBet (ClubKonnect `APIBettingV1.asp`). The customer ID is checked first
(`APIVerifyBettingV1.asp`) and the account name is shown, so nobody pays into a wrong account. ₦100–₦5,000 per top-up.
ClubKonnect's own discount is only 0.05%, so a service fee is added per top-up: `BETTING_FEE` (default ₦20), editable in
Admin › Settings. No referral commission is paid on betting. Sync from ClubKonnect refreshes the company list.

## Recharge card printing

Customers (everyone, not just agents) buy airtime recharge PINs on **Recharge cards** (`#app/recharge`):
MTN, Glo, Airtel or 9mobile; ₦100, ₦200 or ₦500 cards; 1 to 100 per order (ClubKonnect `APIEPINV1.asp`).

- **Price per card** = ClubKonnect's cost (card value × its EPIN rate) + your profit per card, rounded up to the naira.
  The profit is **at least ₦3** (default 3, `RECHARGE_PROFIT` in `.env`, or Admin › Services & prices › Recharge cards,
  where you can also stop selling a network). With ClubKonnect's public rates (MTN 99%, Glo/Airtel 98%, 9mobile 95%),
  an MTN ₦100 card sells for ₦102.
- **Sync from ClubKonnect** also loads your account's real EPIN rates, and card prices follow them automatically.
- Cards earn **no cashback and no referral commission**, so every card keeps your full profit.
- The receipt has **Print cards**: a sheet of cut-out cards (network, value, PIN, serial number, load code), ready to
  print or save as a PDF. Cards stay in Transactions to print again.
- If ClubKonnect refuses an order (e.g. out of PINs) the wallet is refunded at once. If the PINs are slow to come back,
  the order stays pending and the background checker finishes it when every card is ready.

## Earn: cashback, referral commission and agents

Three ways for customers to keep earning, all paid from your margin, with no money held for them:

- **Cashback (customers):** a share of every successful purchase goes into their **rewards balance**. The defaults are data 1%, electricity, cable and exam PINs 0.5%, and airtime 0% (already discounted).
- **Referral commission:** the person who referred a customer earns a share (default 0.5%) of every purchase that customer makes, for as long as they keep buying.
- **Agent accounts:** a one-off upgrade fee (default ₦1,000) from the wallet. Agents then buy cheaper: data 5%, airtime 3% (total), cable 1% and exam PINs 3% off, with no electricity service fee. They resell to their own customers. Agents don't also get cashback.

**How it works.**
- **Moving rewards:** customers move their rewards balance to the wallet on the **Earn** page once it reaches the minimum (default ₦100).
- **Refunds:** cashback and commission from a refunded order are taken back.
- **No double payouts:** each award is recorded once per order (`rewards_ledger`), so it can never be paid twice.
- **Agent prices:** the server always works out the price, and agents see their own prices across the app.

**Admin controls.**
- **Rates:** set every rate, the minimum and the agent fee, or switch everything off, in **Admin › Services & prices › Rewards & agents**.
- **Agents:** filter Agents in **Admin › Customers**, and use **Make agent (free) / Remove agent** on any customer.
- **What you owe:** **Admin › Overview** shows the rewards customers can still claim.

## Save & Earn (off by default)

Customers lock money from their wallet for a period (**Save & Earn** in the menu) and get it back with a small profit at the end.

**How a plan works.**
- **Start:** the customer picks an amount and a period, sees exactly what they'll get back and when, and confirms with their PIN. The profit is fixed when the plan starts.
- **End of the period:** amount + profit goes back to the wallet automatically. The server checks every 5 minutes, and also whenever the customer opens the app.
- **Withdrawing early:** allowed by default, but the customer gets only the amount saved, without the profit. You can switch early withdrawal off.

**Settings (Admin › Services & prices › Save & Earn).**
- An on/off switch.
- The minimum and maximum amount.
- Up to 6 periods (7–730 days), each with a profit rate for the whole period. The defaults are 1 month 0.5%, 3 months 2%, 6 months 5% and 1 year 12%.

Rate changes apply only to new plans; running plans keep their rate. **Admin › Overview** shows the money held and the profit you owe.

**Safety.** Every payout or withdrawal checks the plan's status inside a database transaction, so a plan can never be paid twice. Savings don't count as spending in the stats.

**Important.** The profit is paid from your own funds. In Nigeria, holding customers' savings and paying interest may require a CBN licence or a licensed partner such as a microfinance bank, so check before offering it widely. The go-live checklist reminds you while it's on.

The earlier "Emergency data" feature was removed. Any money still set aside is returned to the customer's wallet automatically when the server starts.

## Accounts, sessions and backups

- **Every account is saved permanently** in the database file (`DB_FILE`, default `data/master-tech.db`). It survives restarts and crashes: each sign-up is committed to disk before the browser gets a reply. On start-up the server prints how many saved accounts it found.
- **Logging back in** works with the email (any letter case) or the phone number in any common format: `08031234567`, `0803 123 4567`, `+2348031234567` or `2348031234567`. Phone numbers are stored as `0XXXXXXXXXX`, so one number can't open two accounts.
- **Sessions** last `SESSION_DAYS` (default 30) and are extended automatically while the customer keeps using the app.
- **Forgot password** accepts the email or the phone number. The reset link goes to the account's email and stays valid for 30 minutes, even across a server restart.
- **Backups:** a full copy of the database is written to `data/backups/` (one file per day, refreshed on start-up and every 6 hours). The newest `BACKUP_KEEP` days are kept (default 7; `0` turns backups off). To restore, stop the server and copy a backup over `data/master-tech.db`.
- **Hosting:** the `data/` folder must be on persistent storage. Use a host with a persistent disk (Render paid disk, Railway volume, a VPS) and point `DB_FILE` at it. Free hosts that wipe the filesystem on every restart will lose accounts.

To reset local data, stop the server and delete the `data/` folder.
