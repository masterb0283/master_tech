# WhatsApp assistant: setup

Linked customers can chat with the store's WhatsApp number to:
- check their balance and history
- see their account number for funding
- buy data and airtime

How buying works:
- Up to ₦5,000 a day, and only for numbers they have bought for before, one tap on **Confirm** is enough. The customer can lower this limit in Profile › WhatsApp.
- Above the limit, or for a new number, WhatsApp opens a small form for the transaction PIN. This form is a "WhatsApp Flow". The PIN is encrypted and sent to the server; it never appears in the chat.

The code is already live. It stays hidden until the variables below are set on Railway.

## 1. Meta Business account and number
1. Go to business.facebook.com and create a Business portfolio (or use your existing one).
2. Verify the business: Settings › Business info › Start verification, then upload your CAC documents. Until it is verified you can only message a few test numbers.
3. Get a phone number for the bot. It must not already be on the WhatsApp app (WhatsApp Business app included). A new SIM is simplest.

## 2. App and Cloud API
1. Go to developers.facebook.com › My Apps › Create app › choose type **Business**. Add the **WhatsApp** product.
2. In WhatsApp › API Setup, add your phone number and verify it by SMS. Copy the **Phone number ID**: this is `WA_PHONE_ID`.
3. Create a permanent token:
   1. Open Business settings › Users › System users › Add (role Admin).
   2. Assign the app to it with full control.
   3. Click Generate token and tick `whatsapp_business_messaging` and `whatsapp_business_management`.
   4. Copy the token: this is `WA_TOKEN`. Keep it secret.
4. Open App settings › Basic › **App secret** › Show. This is `WA_APP_SECRET`.

## 3. Webhook
1. In WhatsApp › Configuration › Webhook, click Edit:
   - Callback URL: `https://mastervtu.com/api/webhooks/whatsapp`
   - Verify token: any long random text you choose. Use the same text for `WA_VERIFY_TOKEN` on Railway.
2. Set the Railway variables first (step 5), then click **Verify and save**.
3. Under Webhook fields, subscribe to **messages**.

## 4. The PIN form (WhatsApp Flow)
1. Make a key pair on your own computer:
   ```
   openssl genrsa -out wa_flow_private.pem 2048
   openssl rsa -in wa_flow_private.pem -pubout -out wa_flow_public.pem
   ```
2. Upload the **public** key to Meta with a call to the Graph API (fill in your own values):
   ```
   curl -X POST "https://graph.facebook.com/v21.0/<PHONE_NUMBER_ID>/whatsapp_business_encryption" \
     -H "Authorization: Bearer <WA_TOKEN>" \
     --data-urlencode "business_public_key=$(cat wa_flow_public.pem)"
   ```
3. Create the Flow in WhatsApp Manager › Account tools › Flows › Create flow:
   1. Pick the category **Other**, then paste [whatsapp-pin-flow.json](whatsapp-pin-flow.json) into the editor.
   2. Under Endpoint, set the endpoint URI to `https://mastervtu.com/api/webhooks/whatsapp/flow`.
   3. Run the health check, then **Publish**.
   4. Copy the Flow ID: this is `WA_PIN_FLOW_ID`.
4. Paste the private key file's content into `WA_FLOW_PRIVATE_KEY` on Railway. Never send it to anyone.

Without the Flow, WhatsApp still works for small tap-only orders. Bigger orders tell the customer to finish in the app.

## 5. Railway variables
| Variable | What |
|---|---|
| `WA_TOKEN` | Permanent system-user token |
| `WA_PHONE_ID` | Phone number ID |
| `WA_APP_SECRET` | App secret (checks that messages really come from Meta) |
| `WA_VERIFY_TOKEN` | The text you chose for the webhook |
| `WA_NUMBER` | The bot's number in international format, digits only, e.g. `2349012345678` |
| `WA_PIN_FLOW_ID` | Flow ID of the PIN form |
| `WA_FLOW_PRIVATE_KEY` | Private key (PEM) |
| `WA_FLOW_KEY_PASSPHRASE` | Only if you protected the key with a passphrase |
| `WA_CONFIRM_LIMIT` | Optional. The highest daily tap-only limit in naira (default 5000) |

After saving the variables, redeploy. Profile then shows **WhatsApp**, and Admin › Store switches shows **Buying in WhatsApp**.

## Safety notes
- Only a WhatsApp number linked with a code from inside the logged-in app can see an account.
- Every order shows its price first. Confirm works once and expires after 10 minutes.
- Wrong PINs in the form count towards the same 5-try lock as in the app.
- Customers can switch buying off or unlink at any time. You can switch buying off for everyone in Admin.
- Customers receive replies only after they message you first. This keeps you inside WhatsApp's free 24-hour service window and needs no message templates.
