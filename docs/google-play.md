# Putting Master VTU on Google Play

This guide covers everything needed to publish Master VTU on the Google Play Store: what to fix first, how to build the Android app, and what to type into each Play Console form.

**How it works:** the Play Store app is the website, opened in a full-screen Chrome window with no address bar. This is called a *Trusted Web Activity*, and it's how many large web apps ship on Play. You don't need a separate Android app:

- Every change to mastervtu.com shows up in the Play app at once, with no new upload and no Google review.
- You only upload a new version when you change the app's name, icon or package settings.

---

## 1. Fix these first (the app would be rejected without them)

| # | What | Why | Status |
|---|------|-----|--------|
| 1 | **Customers can delete their own account** in the app, plus a web page for deletion requests (e.g. `mastervtu.com/delete-account`) | Google Play requires both for any app with sign-up. Today only the admin can delete accounts. | ❌ To build |
| 2 | **Hide risky services in the Play app**: Fund betting, Social Boost, Buy accounts, Virtual numbers, Invest & Earn | See section 2. Keep them on the website; just don't show them inside the Play app. | ❌ To build |
| 3 | **Feature graphic** (1024 × 500 px) | Required for the store listing | ❌ To make |
| 4 | **Fresh phone screenshots** (at least 2, ideally 4–8) | The current ones are from 8 Dec and miss newer features. They must not show the hidden services. | ⚠️ To redo |
| 5 | App icon 512 × 512 | Required | ✅ `public/icons/icon-512.png` |
| 6 | Privacy policy page | Required | ✅ https://mastervtu.com/privacy |
| 7 | Digital Asset Links (removes the address bar) | Required for a full-screen app | ✅ Server is ready; it needs the 2 fingerprints from section 4 |

Items 1–4 are work Claude can do; ask when you're ready.

---

## 2. Services that can get the app rejected

Google reviews what the app *shows*, not just what it says. These services break Play policies or need special approval:

| Service | Problem on Play |
|---|---|
| **Fund betting** | Counts as real-money gambling. It needs Google's gambling approval and a licence, and Nigeria may not be an allowed country. |
| **Social Boost** (followers, likes, views) | Selling fake engagement is treated as deceptive behaviour. |
| **Buy social media accounts** | Helps users break other platforms' rules. This is a common reason for removal. |
| **Virtual numbers** | Seen as a tool for getting around phone verification. |
| **Invest & Earn** | Needs a CBN/SEC licence under the Financial Services policy. You've already been advised to switch it off. |
| Boost, accounts and virtual numbers (again) | These are *digital goods*. Google can require them to be paid through Google Play Billing, which takes a 15–30% fee. |

**What's safe on Play:** data, airtime, electricity, cable TV, exam PINs, Smile internet, recharge card printing, bulk SMS, wallet, sending money, gift links, payment links, auto top-ups, bulk buy, rewards and referrals.

Airtime, data and bill payments are real-world services, so they don't have to use Google Play Billing. Paystack is fine.

**Plan:** the app can tell when it's opened from the Play app and hide those services there. They stay on the website, and customers can still use them in the browser.

---

## 3. Google Play developer account

1. Go to https://play.google.com/console and sign up with the business Gmail. It costs **$25, paid once**.
2. Choose **Organization** account, not Personal, for two reasons:
   - Finance apps (wallets, payments) are expected to come from an organization. Google may require it for some financial features.
   - **Personal accounts must first run a test with at least 12 people for 14 days** before going public. Organization accounts skip this.
3. An organization account needs a **D-U-N-S number**:
   - Request it free from Dun & Bradstreet: https://www.dnb.com/duns/get-a-duns.html
   - Use the business name registration (CAC BN 10062703) and the address and phone number exactly as they appear on the CAC certificate.
   - It can take up to 30 days, so **start this first**.
4. Google will verify your identity (ID card) and the business details. The name and address must match the D-U-N-S record exactly.

If you'd rather not wait for a D-U-N-S number, a Personal account works too. In that case see section 8 for the 12-tester test.

---

## 4. Build the Android app (about 15 minutes, no coding)

### 4a. Make the package with PWABuilder
1. Open https://www.pwabuilder.com, enter `https://mastervtu.com` and click **Start**.
2. Click **Package for stores**, then **Android**, then **Generate package**. Click **Options** and set:

| Setting | Value |
|---|---|
| Package ID | `com.mastervtu.app` ⚠️ **This can never be changed later** |
| App name | `Master VTU` |
| Launcher name | `Master VTU` |
| App version | `1.0.0` |
| Version code | `1` (increase by 1 on every upload: 2, 3, 4 …) |
| Host | `mastervtu.com` |
| Start URL | `/#app` |
| Theme color | `#4F2BD9` |
| Background color | `#0B0D17` |
| Display mode | Standalone |
| Notification delegation | ✅ On, so the app's notifications work like a normal app's |
| Location delegation | Off |
| Google Play billing | Off |
| Signing key | **Create new** |
| Key alias | `mastervtu` |
| Key passwords | Choose strong ones and write them down |

3. Click **Download**. You get a zip containing:
   - `app-release-bundle.aab` is **what you upload to Google Play**.
   - `app-release-signed.apk` is for installing on your own phone to test.
   - `signing.keystore` and `signing-key-info.txt` are **your signing key. BACK THEM UP NOW** to Google Drive and a USB stick. Without them you can't publish updates (Google can reset the key, but it takes days).
   - `assetlinks.json` contains the first fingerprint (see 4b).

### 4b. Remove the address bar (Digital Asset Links)
The app only opens full-screen once mastervtu.com shows that it owns the app. The server already serves `https://mastervtu.com/.well-known/assetlinks.json` from two Railway variables:

| Railway variable | Value |
|---|---|
| `ANDROID_PACKAGE` | `com.mastervtu.app` |
| `ANDROID_SHA256` | **Two fingerprints, separated by a comma**: (1) your upload key's fingerprint, found in `assetlinks.json` or `signing-key-info.txt` from the zip; (2) Google's *App signing key* fingerprint, found in Play Console › your app › **Test and release › App integrity › App signing** after your first upload |

Each fingerprint looks like `AB:CD:12:…` (32 pairs). Send both fingerprints to Claude to set the variables, or add them in Railway yourself.

**Check it worked:** open https://mastervtu.com/.well-known/assetlinks.json and both fingerprints should be listed. Then install the app from the Play test track. If an address bar still shows at the top, a fingerprint is missing or wrong.

---

## 5. Create the app in Play Console

**Home › Create app**

| Field | Value |
|---|---|
| App name (max 30 characters) | `Master VTU: Cheap Data & Bills` |
| Default language | English (United Kingdom) – en-GB |
| App or game | App |
| Free or paid | Free |

### 5a. Store listing (Grow users › Store presence › Main store listing)

**Short description** (max 80 characters):
> Cheap data, airtime, electricity & TV bills. Instant delivery, auto refunds.

**Full description** (max 4000 characters):
> **Cheap data. Instant bills. Zero stress.**
>
> Master VTU is the easy way to buy data and airtime and pay your bills in Nigeria, from one PIN-protected wallet.
>
> 📶 **Cheap data for MTN, Airtel, Glo and 9mobile:** SME, gifting and corporate plans, delivered in seconds.
> 📱 **Airtime with a discount** on every top-up, from ₦50.
> 💡 **Electricity:** prepaid and postpaid tokens for all DisCos (IKEDC, EKEDC, AEDC, IBEDC and more).
> 📺 **Cable TV:** DStv, GOtv and Startimes subscriptions.
> 🎓 **Exam PINs:** WAEC, NECO and NABTEB.
> 🌐 **Smile internet** bundles.
> 🖨️ **Recharge card printing** for your shop.
> ✉️ **Bulk SMS** with your own sender name, including automatic birthday messages.
> 🎁 **Gift by link:** pay for data or airtime and send a link on WhatsApp. Your friend types their own number. Not claimed? Your money comes back.
>
> **Why customers choose Master VTU**
> ✅ Delivered in seconds, 24/7
> ✅ Failed order? Refunded to your wallet automatically
> ✅ Your own bank account number for instant wallet funding by transfer, or pay by card with Paystack
> ✅ Every purchase protected by your transaction PIN
> ✅ ₦100 bonus on your first purchase of ₦1,000 or more
> ✅ Cashback, rewards and referral bonuses
> ✅ Auto top-ups, bulk buying for family and staff, and price alerts
> ✅ Data expiry reminders, so you're never cut off
> ✅ Help on WhatsApp, by phone and in the app
>
> **For resellers:** upgrade to an agent account for lower prices, send payment links at your own price and keep the profit.
>
> Master VTU is a registered business in Nigeria (CAC BN 10062703).

(Check the services list against what is switched on before you paste it, and keep it to the safe services from section 2.)

| Field | Value |
|---|---|
| App icon | `public/icons/icon-512.png` |
| Feature graphic | 1024 × 500 PNG/JPG (to make, see section 1) |
| Phone screenshots | 2–8 images, 1080 × 1920 (to make, see section 1) |
| Category | **Finance** |
| Tags | Bill payment, Mobile recharge |
| Contact email | Your support email |
| Phone | Your support line |
| Website | https://mastervtu.com |

### 5b. App content (Policy › App content): answer every section

| Section | Answer |
|---|---|
| Privacy policy | `https://mastervtu.com/privacy` |
| App access | **All or some functionality is restricted**. Give Google a reviewer login: create an account such as `playreview@…` with a password and a transaction PIN, put about ₦500 in its wallet, and write: *"Log in with the email and password. The transaction PIN is ____. The wallet has a test balance for one airtime purchase."* |
| Ads | **No, my app does not contain ads** (your own promotions don't count as ads) |
| Content rating | Fill in the questionnaire. Category: *All other app types*. Answer **No** to violence, sexual content, language, drugs and gambling (with betting hidden in the Play app). Answer **Yes** to "Does the app allow users to purchase digital goods?" Expected rating: **3+ / Everyone** |
| Target audience | **18 and over only** (it holds money) |
| News app | No |
| Data safety | See section 6 |
| Government app | No |
| Financial features | Choose the closest options to **mobile payments / digital wallet** and **bill payments / mobile top-up**. Don't choose loans, crypto, investing or banking. |
| Health | No health features |
| Advertising ID | **No** (the app doesn't use it) |
| Account deletion | The URL of the delete-account page (item 1 of section 1) |

---

## 6. Data safety form

Answer these based on what Master VTU actually does. The answers must match the privacy policy; Claude can update the policy to match if needed.

**Does your app collect or share user data?** Yes
**Is all data encrypted in transit?** Yes (everything is HTTPS)
**Can users ask for their data to be deleted?** Yes (after item 1 of section 1 is built)

| Data type | Collected | Shared | Optional? | Why |
|---|---|---|---|---|
| Name | ✅ | No | Required | Account management |
| Email address | ✅ | No | Required | Account management, communications |
| Phone number | ✅ | No | Required | Account management, app functionality |
| User IDs | ✅ | No | Required | Account management |
| Purchase history | ✅ | No | Required | App functionality |
| Other financial info (bank account for withdrawals and airtime sales) | ✅ | No | Optional | App functionality |
| User payment info (card details) | ✅ (entered on Paystack's secure page) | No | Optional | App functionality, fraud prevention |
| Other in-app messages (support requests, chat assistant) | ✅ | No | Optional | Customer support |
| App interactions (anonymous page-visit counts) | ✅ | No | Required | Analytics |
| Device or other IDs (trusted devices, notification tokens) | ✅ | No | Required | Security, fraud prevention, notifications |

**Why "Shared: No":** Google doesn't count it as sharing when data goes to *service providers* working for you, such as Paystack for payments, the email service, the AI service for the chat assistant, and the network suppliers that deliver to the number the customer types in. The customer starts each of these actions themselves.

Don't tick location, contacts, photos, audio, health, files or calendar. The app doesn't access any of them.

---

## 7. Upload and release

1. **Test and release › Testing › Internal testing › Create new release.**
2. Accept **Play App Signing** (recommended; Google keeps a copy of the final key).
3. Upload `app-release-bundle.aab`. Release name: `1.0.0`.
4. Add yourself as a tester, then install the app from the testing link on your phone and check:
   - It opens full screen, with no address bar.
   - Sign-up, sign-in and Google sign-in work.
   - Funding works (Paystack opens and comes back to the app).
   - A purchase works and the receipt shows.
   - Notifications arrive.
   - The hidden services don't appear anywhere: dashboard, menu, search or the AI assistant's links.
5. Copy the **App signing** fingerprint from App integrity into `ANDROID_SHA256` (section 4b).
6. When everything works: **Production › Create new release**, upload the same `.aab`, choose **Countries: Nigeria** (add others later), and click **Send for review**.

The first review usually takes **3–7 days**. Google emails you if they need changes.

---

## 8. Personal account only: the 12-tester rule

If you used a Personal account (section 3), Google requires a **closed test** first:

1. **Testing › Closed testing › Create track.** Upload the `.aab` and add at least **12 testers** by Gmail address (use an email list).
2. Send them the opt-in link. Each person must tap **Become a tester**, install the app, and **keep it installed for 14 days in a row**.
3. Good testers are loyal customers from WhatsApp. Ask about 15–20, because some will drop out.
4. After 14 days, go to **Dashboard › Apply for production** and answer the questions about your test, for example: "15 customers used it daily to buy data and airtime; we fixed X based on their feedback."

---

## 9. After you're live

- **Updates:** website changes appear in the Play app at once. Only upload a new `.aab` (with the next version code) if you change the name, icon, colours or package settings.
- **Keep the signing key safe** (section 4a). Never share it.
- **Reviews:** reply to Play Store reviews within a day or two. It helps your ranking.
- **Promote it:** add a "Get it on Google Play" badge to the website, posts and WhatsApp status. iPhone users keep using "Add to Home Screen".

---

## Quick checklist

- [ ] D-U-N-S number requested (or decide to use a Personal account)
- [ ] Play developer account created and verified ($25)
- [ ] Customer account deletion, in the app and on a web page
- [ ] Risky services hidden in the Play app
- [ ] Feature graphic and new screenshots
- [ ] PWABuilder package made, and the **signing key backed up**
- [ ] `ANDROID_PACKAGE` and `ANDROID_SHA256` (2 fingerprints) set on Railway
- [ ] Store listing, App content and Data safety filled in
- [ ] Reviewer test account with a small balance
- [ ] Internal test passed on your own phone
- [ ] (Personal account) 12 testers × 14 days
- [ ] Sent for review 🚀
