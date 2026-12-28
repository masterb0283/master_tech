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
        <p>The fee is ${naira(w.fee)}${Number(w.feePercent) > 0 ? `, or ${w.feePercent}% of the amount when that is more${Number(w.feeCap) > 0 ? ` (at most ${naira(w.feeCap)})` : ''}` : ''}. ${w.autoPay && config.paystack.secretKey ? `Once you’ve been paid to a bank account before, up to ${naira(w.instantMax)} to that account usually arrives within minutes; larger amounts and your first withdrawal to a new account are paid the same day.` : 'Payouts are usually made the same day.'} You’re notified with the bank reference. If we can’t pay it, the amount and fee go back to your wallet.</p>
        <p>For your safety: withdraw to an account in your own name (payouts to other people’s accounts may be declined). If your profile has only one name, the Withdraw page first asks for your first name and surname exactly as your bank shows them. Money added in the last ${w.holdHours} hours can be withdrawn after that time.</p>
        ${app('app/withdraw', 'Withdraw')}` },
    { slug: 'start-a-vtu-business', cat: 'Business', title: 'Start your own data and airtime business',
      desc: 'Agent prices, bulk buying and an API to sell data from your own website or WhatsApp bot.',
      body: `<ul><li><b>Agent prices</b>: upgrade to an agent account in <b>Earn</b> and buy below the normal price, then sell at your own price.</li>
        <li><b>Bulk buy</b>: send data or airtime to up to 100 numbers in one go.</li>
        <li><b>Developer API</b>: create a key and sell from your own website, app or bot, paid from your wallet.</li>
        <li><b>Referrals</b>: share your link and earn when friends buy.</li></ul>
        ${app('app/earn', 'See agent prices')} ${app('app/developer', 'Developer API')}` },
    /* ---- Articles written for common Google searches (December 2026). `faq` becomes FAQ rich results. ---- */
    { slug: 'what-is-vtu', cat: 'Getting started', updated: '2026-12-06',
      title: 'What is VTU? How buying data and airtime online works in Nigeria',
      desc: 'VTU means Virtual Top-Up: recharging airtime and data online, without scratch cards. Here’s how it works and why it’s cheaper.',
      body: `<p><b>VTU</b> stands for <b>Virtual Top-Up</b>. Instead of buying and scratching a recharge card, the airtime or data is sent straight to the phone number from a website or app, in seconds.</p>
        <h2>How it works</h2>
        <ol><li>You add money to a wallet once (by bank transfer, card or USSD).</li>
        <li>You choose what to buy: data, airtime, electricity, cable TV or exam PINs.</li>
        <li>The VTU platform sends it to the number, meter or decoder at once, day or night.</li></ol>
        <h2>Why VTU data is cheaper</h2>
        <p>VTU platforms buy in bulk from the networks and their partners, so they can sell <a href="/help/sme-vs-corporate-vs-gifting-data">SME and corporate data</a> below the price you pay when you buy directly with a USSD code. On ${esc(config.brand)} you can compare today’s prices on our <a href="/data-prices">data prices page</a>.</p>
        <h2>Is VTU safe?</h2>
        <p>Use a platform that shows a receipt for every order, refunds failed orders automatically and protects your wallet with a PIN. ${esc(config.brand)} does all three, and card and bank payments are handled by Paystack, so we never see your card details.</p>
        <h2>Can I make money with VTU?</h2><p>Yes. Many people resell data and airtime to friends, students and customers. See <a href="/help/make-money-selling-data">how to make money selling data</a>.</p>
        ${app('signup', 'Create a free account')}`,
      faq: [['What does VTU mean?', 'VTU means Virtual Top-Up: airtime or data sent directly to a phone number online, without a scratch card.'],
        ['Why is VTU data cheaper than buying from the network?', 'VTU platforms buy in bulk and sell SME and corporate data, which costs less than the standard bundles bought with USSD codes.'],
        ['How fast is VTU?', 'Most data and airtime orders arrive within seconds, 24 hours a day.']] },

    { slug: 'how-to-transfer-airtime', cat: 'Networks', updated: '2026-12-06',
      title: 'How to transfer airtime on MTN, Airtel, Glo and 9mobile',
      desc: 'Codes to share airtime with another number on MTN, Airtel, Glo and 9mobile, how to set your transfer PIN, and a cheaper option.',
      body: `<p>Each network lets you send part of your airtime to someone on the same network. You first set a transfer PIN, then dial the code.</p>
        <table><thead><tr><th>Network</th><th>Send airtime</th><th>Change the default PIN</th></tr></thead><tbody>
        <tr><td>MTN (Share ’n Sell)</td><td><code>*600*number*amount*PIN#</code></td><td><code>*600*0000*newPIN*newPIN#</code> (default 0000)</td></tr>
        <tr><td>Airtel (Me2U)</td><td><code>*432#</code> and follow the menu</td><td>Set in the <code>*432#</code> menu (default 1234)</td></tr>
        <tr><td>Glo (Easy Share)</td><td><code>*131*number*amount*PIN#</code></td><td><code>*132*00000*newPIN*newPIN#</code> (default 00000)</td></tr>
        <tr><td>9mobile (Transfer)</td><td><code>*223*PIN*amount*number#</code></td><td><code>*247*0000*newPIN#</code> (default 0000)</td></tr></tbody></table>
        <p>Networks charge a small fee for each transfer and sometimes change these codes. If a code doesn’t work, call your network’s customer care.</p>
        <h2>The cheaper way: buy it for them</h2>
        <p>You don’t need airtime on your own line to top up someone else. On ${esc(config.brand)} you can send airtime to <b>any</b> number on any network straight from your wallet${config.fees.airtimeDiscount > 0 ? `, and you pay <b>${Math.round(config.fees.airtimeDiscount * 1000) / 10}% less</b> than the face value` : ''}. No transfer PIN and no transfer fee.</p>
        ${app('app/airtime', 'Send airtime now')}`,
      faq: [['How do I transfer airtime on MTN?', 'Set a PIN with *600*0000*newPIN*newPIN#, then dial *600*recipient number*amount*PIN#.'],
        ['How do I transfer airtime on Glo?', 'Change the default PIN with *132*00000*newPIN*newPIN#, then dial *131*recipient number*amount*PIN#.'],
        ['Can I send airtime to another network?', 'Not with the network codes. With a VTU app like ' + config.brand + ' you can buy airtime for any number on any network from your wallet.']] },

    { slug: 'borrow-airtime-and-data', cat: 'Networks', updated: '2026-12-06',
      title: 'How to borrow airtime and data on MTN, Airtel, Glo and 9mobile',
      desc: 'USSD codes to borrow airtime or data when you’re out of credit, how much it costs, and how to avoid paying the borrowing fee.',
      body: `<p>When you run out of credit, every network will lend you airtime or data. The loan plus a service fee (usually 10–15%) is taken from your next recharge.</p>
        <table><thead><tr><th>Network</th><th>Dial</th></tr></thead><tbody>
        <tr><td>MTN (XtraTime)</td><td><code>*303#</code></td></tr>
        <tr><td>Airtel (Borrow)</td><td><code>*500#</code></td></tr>
        <tr><td>Glo (Borrow Me Credit)</td><td><code>*321#</code></td></tr>
        <tr><td>9mobile (Get Credit)</td><td><code>*665#</code></td></tr></tbody></table>
        <p>How much you can borrow depends on how long you’ve used the line and how much you usually recharge. If a code doesn’t work, check with your network: codes sometimes change.</p>
        <h2>Avoid the borrowing fee</h2>
        <p>Keep a little money in your ${esc(config.brand)} wallet. When you run out, buy data or airtime in seconds from the app at a discount, instead of paying the network’s fee on a loan. You can also set an <b>auto top-up</b> that renews your data every week or month.</p>
        ${app('app/data', 'Buy data')} ${app('app/auto', 'Set an auto top-up')}`,
      faq: [['How do I borrow airtime on MTN?', 'Dial *303# for MTN XtraTime and choose airtime or data.'],
        ['How do I borrow airtime on Airtel?', 'Dial *500# and follow the menu.'],
        ['How do I pay back borrowed airtime?', 'It is deducted automatically, with a service fee, from your next recharge.']] },

    { slug: 'stop-data-finishing-fast', cat: 'Networks', updated: '2026-12-06',
      title: 'Why does my data finish so fast? 9 ways to make it last',
      desc: 'Simple phone settings that stop background apps, auto-updates and videos from eating your data on Android and iPhone.',
      body: `<p>Most data doesn’t go on what you’re doing: it goes on apps working in the background. These settings make the same bundle last much longer.</p>
        <ol>
        <li><b>Stop auto-updates on data.</b> Play Store: Settings › Network preferences › Auto-update apps › <i>Over Wi-Fi only</i>. iPhone: Settings › App Store › turn off <i>Automatic Downloads</i> under Mobile Data.</li>
        <li><b>Turn on Data Saver.</b> Android: Settings › Network › Data Saver. iPhone: Settings › Mobile Data › Mobile Data Options › <i>Low Data Mode</i>.</li>
        <li><b>WhatsApp:</b> Settings › Storage and data › Media auto-download › set mobile data to <i>No media</i>, and turn on <i>Use less data for calls</i>.</li>
        <li><b>Videos:</b> watch YouTube, TikTok and Instagram at 360p or 480p. Video is the biggest data user.</li>
        <li><b>Stop auto-play</b> in Facebook, Instagram and X settings.</li>
        <li><b>Turn off backups on data</b> (Google Photos, iCloud, WhatsApp backup): back up on Wi-Fi only.</li>
        <li><b>Check what’s using it:</b> Android: Settings › Network › Data usage. iPhone: Settings › Mobile Data. Restrict background data for the worst apps.</li>
        <li><b>Turn off your hotspot</b> when you’re not using it, and set a password on it.</li>
        <li><b>Check your balance</b> with <code>*323#</code> so you’re not surprised.</li></ol>
        <h2>Pay less for the data you use</h2>
        <p>SME data on ${esc(config.brand)} costs far less per GB than standard bundles. See <a href="/data-prices">today’s data prices</a>.</p>
        ${app('app/data', 'Buy cheap data')}`,
      faq: [['Why is my data finishing fast?', 'Background app updates, auto-playing videos, WhatsApp media downloads and cloud backups use most data. Turn them to Wi-Fi only.'],
        ['How do I check my data balance?', 'Dial *323# on MTN, Airtel, Glo or 9mobile.']] },

    { slug: 'buy-electricity-token-online', cat: 'Bills', updated: '2026-12-06',
      title: 'How to buy an electricity token online (prepaid and postpaid)',
      desc: 'Buy IKEDC, EKEDC, AEDC, PHED, IBEDC and other prepaid meter tokens online with your meter number, and how to load the token.',
      body: `<p>You only need your <b>meter number</b> (11–13 digits, written on the meter or on an old receipt) and your electricity company (DisCo).</p>
        <h2>Buying the token</h2>
        <ol><li>Open <b>Electricity</b> in the app and choose your DisCo, such as Ikeja Electric (IKEDC), Eko (EKEDC), Abuja (AEDC), Ibadan (IBEDC), Port Harcourt (PHED), Enugu (EEDC) or Kano (KEDCO).</li>
        <li>Choose <b>Prepaid</b> or <b>Postpaid</b> and enter the meter number. We show the name and address on the meter so you know it’s the right one.</li>
        <li>Enter the amount and pay from your wallet. The <b>20-digit token</b> appears on your receipt in seconds, and we email it to you too.</li></ol>
        <h2>Loading the token on your meter</h2>
        <ol><li>Type the 20 digits on the meter keypad, slowly, without spaces.</li>
        <li>Press <b>Enter</b> (or <b>#</b> on some meters). The meter shows “Accept” or “Success” and the new units.</li></ol>
        <p>If the meter says “Reject”, see <a href="/help/electricity-token-not-working">electricity token not loading</a>.</p>
        <h2>Postpaid meters</h2>
        <p>For postpaid accounts there’s no token: the payment goes straight to your account with the DisCo and the receipt is your proof of payment.</p>
        ${app('app/electricity', 'Buy electricity token')}`,
      faq: [['What do I need to buy an electricity token online?', 'Your meter number and the name of your electricity company (DisCo).'],
        ['How do I load an electricity token?', 'Type the 20-digit token on the meter keypad and press Enter or #.'],
        ['How long does it take to get the token?', 'Usually a few seconds. It appears on your receipt and is sent to your email.']] },

    { slug: 'how-to-check-waec-result', cat: 'Exams', updated: '2026-12-06',
      title: 'How to check your WAEC result online with a result checker PIN',
      desc: 'Step-by-step guide to checking your WAEC result on waecdirect.org with a scratch card PIN and serial number.',
      body: `<p>To check your WAEC result you need a <b>WAEC Result Checker</b> (a PIN and serial number) and your exam number.</p>
        <ol><li>Buy a WAEC Result Checker on ${esc(config.brand)}. The PIN and serial number appear on your receipt immediately and are emailed to you.</li>
        <li>Go to <b>www.waecdirect.org</b>.</li>
        <li>Enter your <b>10-digit WAEC examination number</b> (your centre number followed by your candidate number).</li>
        <li>Choose the <b>exam year</b> and the <b>exam type</b> (School Candidate or Private Candidate).</li>
        <li>Enter the card <b>serial number</b> and <b>PIN</b>, then tap <b>Submit</b>.</li></ol>
        <p>Each result checker can be used up to <b>5 times</b>, for one candidate’s result. Keep the PIN private.</p>
        <h2>Common problems</h2>
        <ul><li><b>“Result not available”</b>: results may not be released yet, or your school hasn’t been cleared. Try again later.</li>
        <li><b>“Invalid PIN”</b>: check for typing mistakes, and make sure you chose the right exam year and type.</li>
        <li><b>“Card used by another candidate”</b>: a PIN works for one candidate only.</li></ul>
        ${app('app/exam', 'Buy WAEC result checker')}`,
      faq: [['How do I check my WAEC result?', 'Go to www.waecdirect.org, enter your exam number, year, exam type, and the card serial number and PIN, then submit.'],
        ['How many times can I use a WAEC result checker?', 'Up to 5 times, for one candidate.']] },

    { slug: 'data-not-received', cat: 'Buying', updated: '2026-12-06',
      title: 'Bought data but didn’t receive it? Here’s what to do',
      desc: 'Why SME or corporate data sometimes doesn’t show at once, how to check it, and how to get a refund or redelivery.',
      body: `<ol>
        <li><b>Check the right way.</b> Dial <code>*323#</code>. SME and corporate data may not show in the network’s app or in the normal balance message.</li>
        <li><b>Wait 5 minutes.</b> Networks are sometimes slow, especially at night and at month-end. An order showing <b>Processing</b> is still being confirmed: it either completes or is refunded automatically.</li>
        <li><b>Check the number</b> on your receipt. Data sent to a wrong number can’t be moved, so we always ask you to confirm the number before paying.</li>
        <li><b>Is the line eligible?</b> Some plans don’t work on lines that owe the network borrowed airtime, or on certain tariff plans. Dial the network’s code to check your tariff.</li>
        <li><b>Restart the phone</b> or turn Airplane mode on and off, so the phone picks up the new bundle.</li></ol>
        <h2>Still not there?</h2>
        <p>If the order says <b>Successful</b> but there’s no data after 30 minutes, open it in <b>Transactions</b> and tap <b>Report a problem</b>. We trace it with the provider and either deliver it or refund you. Failed orders are refunded to your wallet automatically, so you never lose money.</p>
        ${app('app/history', 'Open my transactions')}`,
      faq: [['Why did my data not reflect?', 'SME data can take a few minutes. Check with *323#, wait 5 minutes and restart your phone.'],
        ['Will I get a refund if my data fails?', 'Yes. Failed orders are refunded to your wallet automatically.']] },

    { slug: 'make-money-selling-data', cat: 'Business', updated: '2026-12-06',
      title: 'How to make money selling data and airtime in Nigeria',
      desc: 'A simple guide to starting a data and airtime reselling business from your phone, with no shop and little money.',
      body: `<p>Everybody needs data and airtime every week, so there are always customers: classmates, colleagues, neighbours, family and church or mosque members. You can start with as little as a few thousand naira.</p>
        <h2>Step by step</h2>
        <ol><li><b>Open a free ${esc(config.brand)} account</b> and fund your wallet.</li>
        <li><b>Become an agent</b> in <b>Earn</b> to buy at agent prices, below what normal customers pay.</li>
        <li><b>Set your prices.</b> Add a small profit on each plan. Many resellers add ₦20–₦100 per GB and still sell below the network’s own price.</li>
        <li><b>Tell people.</b> Post your price list on your WhatsApp Status every morning. Print our <b>QR poster</b> for your shop, school or office.</li>
        <li><b>Deliver in seconds.</b> When a customer pays you, buy for their number in the app. Use <b>Bulk buy</b> to send to many numbers at once.</li>
        <li><b>Grow.</b> Earn referral bonuses when friends join with your link, print and sell <a href="/help/print-recharge-cards">recharge cards</a>, or sell from your own website with our <b>Developer API</b>.</li></ol>
        <h2>Tips that keep customers coming back</h2>
        <ul><li>Reply fast and send every customer their receipt picture.</li>
        <li>Offer electricity tokens and DStv/GOtv renewals too: people pay for them every month.</li>
        <li>Keep enough money in your wallet so you never keep a customer waiting.</li></ul>
        ${app('signup', 'Start free')} ${app('app/earn', 'See agent prices')}`,
      faq: [['Can I make money selling data in Nigeria?', 'Yes. Buy at agent prices on a VTU platform and resell to friends and customers with a small profit on each sale.'],
        ['How much do I need to start a data business?', 'You can start with a few thousand naira in your wallet and grow from there.']] },
    { slug: 'send-and-request-money', cat: 'Wallet', updated: '2026-12-27', title: 'Send money, request money and send money by link',
      desc: 'Send wallet money free to any customer, ask someone to pay you, or send money to someone who isn’t a customer yet.',
      body: `<h2>Send money</h2><ol><li>Open <b>Send money</b> and type their phone number or email.</li><li>Check the name we show, enter the amount and confirm with your PIN.</li></ol>
        <p>It arrives instantly and it’s free. Payments can’t be reversed, so check the name first.</p>
        <h2>Request money</h2><p>Tap <b>Request</b> on the dashboard, enter the amount and their phone number or email, or get a link to share. They can pay with their PIN or decline. A request never takes money by itself.</p>
        <h2>Send money by link</h2><p>For someone who isn’t on ${config.brand} yet. Enter the amount on <b>Send money › Send money by link</b> and confirm with your PIN. The money is held at once and you get a link to share. They sign up free and claim it into their wallet.</p>
        <ul><li>Whoever opens the link first can claim it, so send it only to the right person.</li><li>Not claimed in 7 days, or you tap <b>Cancel</b>: the full amount comes back to your wallet.</li></ul>
        <p>Never pay a request from someone you don’t know. We will never ask you to pay a request or send money to “unlock” anything.</p>
        ${app('app/send', 'Send money')}` },
    { slug: 'use-your-wallet-in-telegram', cat: 'Account', updated: '2026-12-27', title: 'Use your wallet in Telegram',
      desc: 'Connect Telegram once, then buy, send money and get your alerts by chatting. Every payment needs your PIN.',
      body: `<ol><li>In the app, open <b>Settings › Connect Telegram</b> and tap <b>Connect Telegram</b>.</li><li>Telegram opens our bot: tap <b>Start</b>. The link works once, for 15 minutes.</li></ol>
        <p>Now you can check your balance and account number, buy data, airtime, electricity, cable, exam PINs, recharge cards and betting, send and request money, and get your notifications in the chat.</p>
        <ul><li>Every payment shows the price first and asks for your PIN on a secure ${config.brand} page that opens inside Telegram. Never type your PIN in the chat.</li>
        <li>Money sent from Telegram is limited to ${naira(config.tgbot.sendDaily)} a day. Withdrawals stay in the app.</li>
        <li>In <b>Settings › Connect Telegram</b> you can switch buying, sending or alerts off, or disconnect.</li></ul>
        ${app('app/profile?telegram=1', 'Connect Telegram')}` },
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
table{width:100%;border-collapse:collapse;margin:1rem 0}th,td{text-align:left;padding:.6rem .5rem;border-bottom:1px solid var(--border);vertical-align:top}td code{overflow-wrap:anywhere}@media (max-width:480px){th,td{padding:.55rem .3rem;font-size:.92rem}}th{font-size:.85rem;color:var(--text-3)}
.btn{display:inline-block;margin:1rem .4rem 0 0;background:var(--brand);color:#fff;text-decoration:none;font-weight:700;padding:.7rem 1.1rem;border-radius:11px}
.cat{font-size:.75rem;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:var(--text-3);margin:1.4rem 0 .4rem}.cat:first-child{margin-top:0}
.list a{display:block;padding:.65rem 0;border-bottom:1px solid var(--border);text-decoration:none;color:var(--text);font-weight:600}.list a small{display:block;color:var(--text-2);font-weight:400;font-size:.86rem}
.more{margin-top:1.6rem}.more a{display:block;margin:.3rem 0}footer{color:var(--text-3);font-size:.85rem;text-align:center;padding:2rem 16px}
header nav{display:flex;gap:.9rem;align-items:center;font-size:.92rem}header .btn{margin:0;padding:.5rem .85rem;font-size:.88rem;white-space:nowrap}.logo{white-space:nowrap}@media (max-width:400px){header nav>a:not(.btn){display:none}}
.btn-lg{padding:.9rem 1.4rem;font-size:1.02rem}.btn-ghost{background:transparent;color:var(--brand);border:1.5px solid var(--brand)}
h3{font-size:1rem;margin:1.2rem 0 .2rem}
.hero .lead{font-size:1.05rem;margin-bottom:.4rem}.cta-row{display:flex;flex-wrap:wrap;align-items:center}
.chips{display:flex;flex-wrap:wrap;gap:.45rem;margin:1.1rem 0 .4rem}.chips span{display:inline-flex;gap:.35rem;align-items:center;background:var(--surface);border:1px solid var(--border);border-radius:999px;padding:.3rem .7rem;font-size:.84rem;font-weight:600}.chips i{font-style:normal}
.hl,.why,.steps,.reviews{margin:1.8rem 0}
.cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(140px,1fr));gap:.6rem}.card{background:var(--surface);border:1px solid var(--border);border-radius:14px;padding:.85rem;display:flex;flex-direction:column}
.card b{font-size:1.15rem}.card small{color:var(--text-2);font-size:.8rem}.card strong{color:var(--brand);font-size:1.1rem;margin-top:.35rem}
.why-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:.7rem}.why-grid>div{background:var(--surface);border:1px solid var(--border);border-radius:14px;padding:1rem}
.why-grid b{display:flex;gap:.45rem;align-items:center}.why-grid i{font-style:normal}.why-grid p{margin:.3rem 0 0;color:var(--text-2);font-size:.92rem;line-height:1.55}
.steps ol{list-style:none;padding:0;margin:0;counter-reset:s;display:grid;gap:.6rem}.steps li{counter-increment:s;background:var(--surface);border:1px solid var(--border);border-radius:14px;padding:.85rem .9rem .85rem 3.3rem;position:relative;margin:0}
.steps li::before{content:counter(s);position:absolute;left:.9rem;top:.85rem;width:1.7rem;height:1.7rem;border-radius:50%;background:var(--brand);color:#fff;display:grid;place-items:center;font-weight:800;font-size:.9rem}
.steps li b,.steps li span{display:block}.steps li span{color:var(--text-2);font-size:.92rem}
.reviews blockquote{margin:0 0 .6rem;background:var(--surface);border:1px solid var(--border);border-radius:14px;padding:1rem}.reviews p{margin:.3rem 0}.stars{color:#F5A524;letter-spacing:.1em}.reviews cite{color:var(--text-3);font-size:.88rem;font-style:normal}
.faq{border-bottom:1px solid var(--border);padding:.75rem 0}.faq summary{font-weight:700;cursor:pointer}.faq p{margin:.4rem 0 0;color:var(--text-2)}
.band{margin:2rem 0;background:linear-gradient(135deg,#4F2BD9,#7C3AED);color:#fff;border-radius:18px;padding:1.5rem}.band h2{margin-top:0}.band p{opacity:.92}
.band .btn{background:#fff;color:#4F2BD9}.band .btn-ghost{background:transparent;color:#fff;border-color:#fff}
.more-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:.2rem .8rem}
.sticky{position:fixed;left:0;right:0;bottom:0;z-index:5;display:flex;align-items:center;justify-content:space-between;gap:.6rem;background:var(--surface);border-top:1px solid var(--border);padding:.6rem 16px calc(.6rem + env(safe-area-inset-bottom));box-shadow:0 -6px 20px rgba(0,0,0,.08)}
.sticky span{font-size:.88rem;color:var(--text-2)}.sticky .btn{margin:0;white-space:nowrap}
body:has(.sticky) footer{padding-bottom:6rem}@media (min-width:900px){.sticky{display:none}body:has(.sticky) footer{padding-bottom:2rem}}
footer .trust{display:block;margin-bottom:.5rem}`;

export function shell({ title, desc, path, body, ld }) {
  const url = config.publicUrl + path;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><meta name="description" content="${esc(desc)}"><link rel="canonical" href="${esc(url)}">
<meta property="og:type" content="article"><meta property="og:title" content="${esc(title)}"><meta property="og:description" content="${esc(desc)}"><meta property="og:url" content="${esc(url)}"><meta property="og:image" content="${esc(config.publicUrl)}/images/og-image.jpg">
<link rel="stylesheet" href="/vendor/fonts/fonts.css">
<style>${CSS}</style>${ld ? `<script type="application/ld+json">${JSON.stringify(ld).replace(/</g, '\\u003c')}</script>` : ''}</head>
<body><header><div class="wrap"><a class="logo" href="/"><i>⚡</i>${esc(config.brand)}</a><nav><a href="/#login">Log in</a><a class="btn" href="/#signup">Create free account</a></nav></div></header>
<main><div class="wrap">${body}</div></main><footer>${trustLine()}© ${new Date().getFullYear()} ${esc(config.brand)} · <a href="/help">Help centre</a> · <a href="/terms">Terms</a> · <a href="/privacy">Privacy</a> · Need a person? <a href="/#app/support">Contact support</a></footer></body></html>`;
}

/** Who we are, in the footer of every plain page: registration, address and how to reach a person. */
function trustLine() {
  const s = config.support || {};
  const phone = s.phone && !/800 000 0000/.test(s.phone) ? s.phone : '';
  const wa = String(s.whatsapp || '').replace(/\D/g, '');
  const bits = [
    s.cac ? `Registered with the CAC · ${esc(s.cac)}` : '',
    s.address ? esc(String(s.address).replace(/\s+,/g, ',')) : '',
    phone ? `Call <a href="tel:${esc(phone.replace(/[^\d+]/g, ''))}">${esc(phone)}</a>` : '',
    wa.length >= 10 && !/^234800000/.test(wa) ? `<a href="https://wa.me/${wa}" rel="noopener">WhatsApp us</a>` : '',
    s.email && !/example\.com$/.test(s.email) ? `<a href="mailto:${esc(s.email)}">${esc(s.email)}</a>` : '',
  ].filter(Boolean);
  return bits.length ? `<span class="trust">${bits.join(' · ')}</span>` : '';
}

export function helpIndexPage() {
  const list = ARTICLES(), cats = [...new Set(['Getting started', ...list.map(a => a.cat)])].filter(c => list.some(a => a.cat === c));
  return shell({ title: `Help centre · ${config.brand}`, desc: `Answers about buying data, airtime, electricity and cable TV, funding your wallet and refunds on ${config.brand}.`, path: '/help',
    body: `<h1>Help centre</h1><p class="lead">Quick answers about buying, your wallet and your account.</p><div class="list">${cats.map(c => `<div class="cat">${esc(c)}</div>${list.filter(a => a.cat === c).map(a => `<a href="/help/${a.slug}">${esc(a.title)}<small>${esc(a.desc)}</small></a>`).join('')}`).join('')}</div>` });
}

export function helpArticlePage(slug) {
  const list = ARTICLES(), a = list.find(x => x.slug === slug);
  if (!a) return null;
  const more = list.filter(x => x.cat === a.cat && x.slug !== a.slug).concat(list.filter(x => x.cat !== a.cat)).slice(0, 4);
  return shell({ title: `${a.title} · ${config.brand}`, desc: a.desc, path: `/help/${a.slug}`,
    ld: { '@context': 'https://schema.org', '@graph': [
      { '@type': 'Article', headline: a.title, description: a.desc, mainEntityOfPage: `${config.publicUrl}/help/${a.slug}`, image: `${config.publicUrl}/images/og-image.jpg`,
        ...(a.updated ? { datePublished: a.updated, dateModified: a.updated } : {}),
        author: { '@type': 'Organization', name: config.brand, url: config.publicUrl }, publisher: { '@type': 'Organization', name: config.brand, url: config.publicUrl } },
      ...(a.faq?.length ? [{ '@type': 'FAQPage', mainEntity: a.faq.map(([q, ans]) => ({ '@type': 'Question', name: q, acceptedAnswer: { '@type': 'Answer', text: ans } })) }] : []),
    ] },
    body: `<div class="crumbs"><a href="/help">Help centre</a> › ${esc(a.cat)}</div><h1>${esc(a.title)}</h1><p class="lead">${esc(a.desc)}</p><article>${a.body}${a.faq?.length ? `<h2>Quick answers</h2>${a.faq.map(([q, ans]) => `<p><b>${esc(q)}</b><br>${esc(ans)}</p>`).join('')}` : ''}</article>
      <div class="more"><strong>More help</strong>${more.map(x => `<a href="/help/${x.slug}">${esc(x.title)}</a>`).join('')}</div>` });
}
