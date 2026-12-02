# Hadron+ Cloud Backend Deployment Runbook (`hadron-browser`)

This runbook deploys the Hadron+ Firebase Functions v2 API (`functions/`), locked-down `firestore.rules`, and Firebase Hosting `/api/**` rewrites onto the `hadron-browser` Google Cloud / Firebase project.

## Architecture

- **API Function:** `hadronApi` (`us-central1`, Node.js 22, 2nd-gen Cloud Functions on Cloud Run, pinned to Stripe API `2026-11-18.endive` via `stripe@23.2.0`).
- **Routing & CSP:** Firebase Hosting (`hadron-browser.web.app`) rewrites `/api/**` -> `hadronApi` and serves a strict `Content-Security-Policy` allowing `https://*.stripe.com` and `https://*.link.com`.
- **Database:** Firestore in `(default)` database accessed exclusively by Firebase Admin SDK (`firestore.rules` denies all client SDK reads and writes).
- **1-Year Free Launch Pass (No Card Required):** `POST /api/v1/promo/claim-free-year` verifies an email, stores an active `launch_promo` record in Firestore, and mints a 365-day Ed25519 `hadron1.*` entitlement token.
- **Stripe Billing (After Year 1 / Paid Subscriptions):** Stripe hosted Checkout omits `payment_method_types` so **dynamic payment methods** (Card, Apple Pay, Google Pay, Link, etc.) are controlled directly in the Stripe Dashboard without storing raw cardholder data in Hadron.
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

## 2. Production Ed25519 Entitlement Keypair

```bash
npm --prefix functions install
npm --prefix functions run keygen
```

- Store `HADRON_ED25519_PRIVATE_KEY` in Firebase Secret Manager (never commit it):
  ```bash
  firebase functions:secrets:set HADRON_ED25519_PRIVATE_KEY --project hadron-browser
  ```
- The deployed verifying public key hex is pinned as the default in `crates/flux-core/src/license.rs` (`DEFAULT_PUBKEY_BYTES`) and can also be overridden at build time via `HADRON_PLUS_PUBKEY_HEX`.

---

## 3. Isolated Development & CI with Stripe Sandboxes

For local development and CI tests, create an isolated **Stripe Sandbox** (a separate Stripe test environment) rather than modifying your shared account test mode:

```bash
stripe sandbox create
```

Once tested in a sandbox, promote the exact configuration below to your live Stripe account.

---

## 4. Configure Restricted API Keys, Prices, Tax & Webhooks

### Create Stripe Product & Prices

1. In Stripe Dashboard (**Products**), create one Product for **Hadron+** with two recurring Prices:
   - Monthly: `$5.00 USD / month` -> copy `STRIPE_PRICE_MONTHLY` (`price_...`)
   - Annual: `$45.00 USD / year` -> copy `STRIPE_PRICE_ANNUAL` (`price_...`)
2. In **Settings → Billing → Customer Portal**, save and activate the portal so `Manage Billing` works inside Hadron.
3. In **Settings → Payment methods**, configure eligible payment methods (Card, Apple Pay, Google Pay, Link, etc.) for Checkout.

### Create a Least-Privilege Restricted API Key (RAK)

Prefer a **Restricted API Key** (`rk_test_...` / `rk_live_...`) stored in Firebase Secret Manager (`STRIPE_SECRET_KEY`) instead of a full `sk_` secret key, granted **only** these minimum permissions:

- `Checkout Sessions`: **Write**
- `Customer Portal`: **Write** (`Billing > Customer Portal Sessions`)
- `Promotion Codes`: **Read**
- `Charges`: **Read**
- `Invoices`: **Read**
- `Subscriptions`: **Read**

### Register Production Webhook & Events

In **Developers → Webhooks → Add endpoint**:
- URL: `https://hadron-browser.web.app/api/v1/webhooks/stripe`
- Events to subscribe to:
  - `checkout.session.completed`
  - `checkout.session.async_payment_succeeded`
  - `checkout.session.async_payment_failed`
  - `invoice.paid`
  - `invoice.payment_failed`
  - `customer.subscription.created`
  - `customer.subscription.updated`
  - `customer.subscription.deleted`
  - `customer.updated`
  - `charge.dispute.created`
  - `charge.refunded`
  - `radar.early_fraud_warning.created`
- Copy the Signing Secret (`whsec_...`).

### Stripe Tax (Optional Before Charging Global Customers)

If you will charge US or EU customers, configure **Stripe Tax** while setting up your catalog:
1. Set a `tax_code` (e.g. Software as a Service) on the **Hadron+** Product.
2. Set `tax_behavior` (`exclusive` or `inclusive`) on both recurring Prices.
3. Add active tax registrations in **Settings → Tax → Registrations** before enabling `automatic_tax: { enabled: true }` (Stripe collects no tax until a registration is active in the customer's jurisdiction).

### Push Secrets & Deploy via Helper Script

```bash
bash scripts/setup-stripe-billing.sh
```

Or configure manually:
- Store secrets in Firebase Secret Manager:
  ```bash
  firebase functions:secrets:set STRIPE_SECRET_KEY --project hadron-browser
  firebase functions:secrets:set STRIPE_WEBHOOK_SECRET --project hadron-browser
  ```
- Set non-secret config in `functions/.env.hadron-browser` (gitignored, read automatically by `firebase deploy`):
  ```ini
  HADRON_PUBLIC_BASE_URL=https://hadron-browser.web.app
  STRIPE_PRICE_MONTHLY=price_...
  STRIPE_PRICE_ANNUAL=price_...
  HADRON_FREE_YEAR_ENABLED=true
  HADRON_FREE_YEAR_DAYS=365
  HADRON_FREE_YEAR_OFFER_ENDS_AT=1827792000
  ```

> To sunset the 1-year free launch offer later, set `HADRON_FREE_YEAR_ENABLED=false` in `functions/.env.hadron-browser` and redeploy `functions`. Already-issued 1-year tokens remain valid until their `expires_at`.

---

## 5. Deploy Backend, Rules & Hosting

```bash
npm --prefix functions test
firebase deploy --only firestore:rules,firestore:indexes,functions,hosting --project hadron-browser
```

Inspect health:

```bash
curl -sS https://hadron-browser.web.app/api/v1/health
```
