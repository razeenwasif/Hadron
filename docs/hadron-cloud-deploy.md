# Hadron+ Cloud Backend Deployment Runbook (`hadron-browser`)

This runbook deploys the Hadron+ Firebase Functions v2 API (`functions/`), locked-down `firestore.rules`, and Firebase Hosting `/api/**` rewrites onto the `hadron-browser` Google Cloud / Firebase project.

## Architecture

- **API Function:** `hadronApi` (`us-central1`, Node.js 22, 2nd-gen Cloud Functions on Cloud Run).
- **Routing:** Firebase Hosting (`hadron-browser.web.app`) rewrites `/api/**` -> `hadronApi`.
- **Database:** Firestore in `(default)` database accessed exclusively by Firebase Admin SDK (`firestore.rules` denies all client SDK reads and writes).
- **Zero-Knowledge Sync:** Blobs are validated for the `FLUXSYNC1` client-encrypted header and stored opaque (inline in Firestore up to 700 KiB, spilling to the default Firebase Storage bucket up to 16 MiB).

---

## 1. Upgrade Project Billing & Enable Required APIs

Cloud Functions v2 (`run.googleapis.com` + `artifactregistry.googleapis.com` + `cloudbuild.googleapis.com`) and Secret Manager require Firebase **Blaze (pay-as-you-go)** billing:

1. Open the Firebase Console -> `hadron-browser` -> Upgrade to **Blaze**.
2. Enable the required APIs via Stratus (`stratus_toggle_api` or CLI) or Google Cloud Console:
   - `cloudfunctions.googleapis.com`
   - `run.googleapis.com`
   - `cloudbuild.googleapis.com`
   - `artifactregistry.googleapis.com`
   - `firestore.googleapis.com`
   - `secretmanager.googleapis.com`
3. Initialize the `(default)` Firestore database (Native mode, e.g. `nam5` / `us-central1`) and default Storage bucket in Firebase Console.

---

## 2. Generate Production Ed25519 Entitlement Keypair

```bash
npm --prefix functions install
npm --prefix functions run keygen
```

Save the outputs:
- Store `HADRON_ED25519_PRIVATE_KEY` in Firebase Secret Manager (never commit it).
- Set `HADRON_PLUS_PUBKEY_HEX` as a build env var in your release environment so Hadron desktop/iOS builds verify tokens issued by this backend.

---

## 3. Configure Secret Manager & Non-Secret Environment Variables

Store private secrets cleanly in Firebase Secret Manager:

```bash
firebase functions:secrets:set HADRON_ED25519_PRIVATE_KEY --project hadron-browser
firebase functions:secrets:set STRIPE_SECRET_KEY --project hadron-browser
firebase functions:secrets:set STRIPE_WEBHOOK_SECRET --project hadron-browser
firebase functions:secrets:set PAYPAL_CLIENT_ID --project hadron-browser
firebase functions:secrets:set PAYPAL_CLIENT_SECRET --project hadron-browser
firebase functions:secrets:set PAYPAL_WEBHOOK_ID --project hadron-browser
```

Set non-secret price/plan IDs in `functions/.env.hadron-browser` (gitignored, read automatically by `firebase deploy`):

```ini
HADRON_PUBLIC_BASE_URL=https://hadron-browser.web.app
STRIPE_PRICE_MONTHLY=price_...
STRIPE_PRICE_ANNUAL=price_...
PAYPAL_PLAN_MONTHLY=P-...
PAYPAL_PLAN_ANNUAL=P-...
PAYPAL_API_BASE=https://api-m.paypal.com
```

> Note: Card, Apple Pay, Google Pay, and Link are all enabled natively inside Stripe Checkout without handling raw cardholder data in Hadron.

---

## 4. Deploy Backend, Rules & Hosting

```bash
npm --prefix functions test
firebase deploy --only firestore:rules,firestore:indexes,functions,hosting --project hadron-browser
```

Inspect health:

```bash
curl -sS https://hadron-browser.web.app/api/v1/health
```

---

## 5. Register Live Payment Webhooks

- **Stripe Webhook URL:** `https://hadron-browser.web.app/api/v1/webhooks/stripe`
  - Events: `checkout.session.completed`, `invoice.paid`, `customer.subscription.updated`, `customer.subscription.deleted`
- **PayPal Webhook URL:** `https://hadron-browser.web.app/api/v1/webhooks/paypal`
  - Events: `BILLING.SUBSCRIPTION.ACTIVATED`, `PAYMENT.SALE.COMPLETED`, `BILLING.SUBSCRIPTION.CANCELLED`, `BILLING.SUBSCRIPTION.SUSPENDED`, `BILLING.SUBSCRIPTION.EXPIRED`
