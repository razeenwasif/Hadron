import { defineSecret } from "firebase-functions/params";
import { onRequest } from "firebase-functions/v2/https";
import { createApiHandler } from "./app";
import { FirestoreStore } from "./store";

const ed25519PrivateKey = defineSecret("HADRON_ED25519_PRIVATE_KEY");
const stripeSecretKey = defineSecret("STRIPE_SECRET_KEY");
const stripeWebhookSecret = defineSecret("STRIPE_WEBHOOK_SECRET");
const paypalClientId = defineSecret("PAYPAL_CLIENT_ID");
const paypalClientSecret = defineSecret("PAYPAL_CLIENT_SECRET");
const paypalWebhookId = defineSecret("PAYPAL_WEBHOOK_ID");

let cachedHandler: ReturnType<typeof createApiHandler> | null = null;

const optSecret = (raw: string): string | undefined => {
  const trimmed = raw.trim();
  return !trimmed || trimmed === "UNSET" ? undefined : trimmed;
};

export const hadronApi = onRequest(
  {
    region: "us-central1",
    memory: "256MiB",
    timeoutSeconds: 30,
    maxInstances: 20,
    secrets: [
      ed25519PrivateKey,
      stripeSecretKey,
      stripeWebhookSecret,
      paypalClientId,
      paypalClientSecret,
      paypalWebhookId,
    ],
  },
  async (req, res) => {
    if (!cachedHandler) {
      cachedHandler = createApiHandler({
        store: new FirestoreStore(),
        ed25519PrivateKey: ed25519PrivateKey.value(),
        billing: {
          publicBaseUrl: process.env.HADRON_PUBLIC_BASE_URL ?? "https://hadron-browser.web.app",
          stripeSecretKey: optSecret(stripeSecretKey.value()),
          stripePriceMonthly: process.env.STRIPE_PRICE_MONTHLY,
          stripePriceAnnual: process.env.STRIPE_PRICE_ANNUAL,
          stripeWebhookSecret: optSecret(stripeWebhookSecret.value()),
          paypalClientId: optSecret(paypalClientId.value()),
          paypalClientSecret: optSecret(paypalClientSecret.value()),
          paypalPlanMonthly: process.env.PAYPAL_PLAN_MONTHLY,
          paypalPlanAnnual: process.env.PAYPAL_PLAN_ANNUAL,
          paypalWebhookId: optSecret(paypalWebhookId.value()),
          paypalApiBase: process.env.PAYPAL_API_BASE,
        },
      });
    }
    await cachedHandler(req, res);
  },
);
