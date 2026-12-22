# Subscription plans

Booqora can charge each rental business (workspace) a plan fee. Plan fees go to **your**
payment account (Stripe or Razorpay). They never mix with booking payments, which go to each
business's own payment keys under **Settings → Payment providers**.

Every limit is enforced by the server (Firestore rules and Cloud Functions), not only on screen:

| What the plan controls | Where it is enforced |
| --- | --- |
| Number of products | `firestore.rules`: each product create/delete must change `usage/{workspace}` by exactly 1 |
| Number of team members | `firestore.rules`: invites need a free seat; joining and removing change the counter |
| Online store bookings | `onlineOrder` function refuses orders when the plan has no online store |
| Online payments from customers | `paymentConfig` / `createPayment` refuse when the plan has no online payments |
| Plan ended (expired, trial over) | `firestore.rules`: the workspace becomes read-only. Nothing is deleted |

Subscriptions are **off** until you turn them on. While off, everything works as before.

## 1. Deploy

```bash
cd booqora_platform
firebase deploy --only firestore:rules,functions,hosting --project <your-project-id>
```

Deploy the rules and the functions together: the new app writes the plan counters that the new
rules expect.

**Mobile app:** release the matching mobile build at the same time. Older mobile versions do
not update the plan counters, so after the new rules are live they cannot add or delete products.
The mobile app only shows the plan status. Plans are chosen and paid for in the web app.

## 2. Make yourself the platform owner

The platform-owner role is a server-only custom claim. The app never grants it. Set it from
your computer with a Google account that can manage the Firebase project:

```bash
cd booqora_platform/functions
gcloud auth application-default login          # once
node scripts/set-platform-admin.mjs you@example.com --project <your-project-id>
node scripts/set-platform-admin.mjs --list --project <your-project-id>
node scripts/set-platform-admin.mjs you@example.com --remove --project <your-project-id>
```

Sign out and back in. **Platform admin** then appears in the user menu (bottom left).

## 3. Connect your payment gateway

In **Platform admin → Billing settings**:

1. Choose **Stripe** or **Razorpay**.
2. Click **Connect keys** and paste your keys. Start with **test** keys.
   - Stripe: secret key (`sk_test_…`) and webhook signing secret (`whsec_…`).
   - Razorpay: key ID, key secret and webhook secret.
3. Add the webhook shown in the dialog to your gateway dashboard:
   - Stripe: `https://asia-south1-<project>.cloudfunctions.net/stripeBillingWebhook`.
     Events: `checkout.session.completed`, `customer.subscription.created`,
     `customer.subscription.updated`, `customer.subscription.deleted`, `invoice.paid`,
     `invoice.payment_failed`.
   - Razorpay: `https://asia-south1-<project>.cloudfunctions.net/razorpayBillingWebhook`.
     Events: all `subscription.*` events.

Keys are stored only on the server (`platformSecrets`, unreadable by any app user). The app
shows only their last characters.

## 4. Create plans

In **Platform admin → Plans**, create:

- one **free plan** (price 0) with small limits. Workspaces move to it after a trial or a
  cancellation. Without a free plan they become read-only instead;
- one or more **paid plans** with monthly and/or yearly prices, limits (empty = unlimited) and
  the online store / online payments switches.

Stripe prices and Razorpay plans are created for you at first checkout. Changing a plan's
price creates a new gateway price; existing subscribers keep theirs.

## 5. Turn subscriptions on

In **Billing settings**, set the trial length and trial plan, the plan used after trials, the
currency (Razorpay subscriptions use INR), and your app address. Then switch
**Subscriptions** on.

When you switch on, every existing workspace gets **complimentary** (unlimited, free) access,
so nobody is cut off. New workspaces start with the trial. You can change any workspace in
**Platform admin → Workspaces**: give complimentary access, start or extend a trial, or end
access.

## 6. What workspace owners see

- **Settings → Plan & billing**: current plan, usage, plans, monthly/yearly, checkout, cancel
  (Stripe: at period end, can be undone), invoices.
- A banner while on trial, when a payment failed, or when the workspace is read-only.
- A clear message when a limit is reached ("Your Free plan allows 2 products…").

A daily job (03:00 Asia/Kolkata) ends lapsed trials and re-checks subscriptions in case a
webhook was missed.

## 7. Going live

1. Test the whole flow with test keys (subscribe, renew, cancel, failed payment).
2. Replace the keys with live keys and add the live webhook. Income is shown separately for
   test and live payments (**Income → Include test payments**).

## Automated tests

```bash
cd booqora_platform/backend-tests
npm install
node run-tests.mjs rules     # Firestore rules only
node run-tests.mjs           # rules + billing functions (fake Stripe/Razorpay), 41 tests
# Browser test of the real web app against the emulators:
cd .. && flutter build web --release --dart-define=USE_EMULATORS=true --output build/web-emulator
node backend-tests/run-tests.mjs ui
```

The tests run on the Firebase emulators with the `demo-booqora` project and a local fake
gateway. They never touch a real project or a real gateway. Browser screenshots are saved in
`backend-tests/screenshots/` (not committed).
