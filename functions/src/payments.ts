import crypto from "node:crypto";
import Stripe from "stripe";
import type { BillingInterval } from "./store";

export type FetchFn = typeof fetch;

export const STRIPE_API_VERSION = "2026-11-18.endive" as const;
export const CHECKOUT_INTEGRATION_ID = "hadron_plus_checkout_kxmvqrzp";

export interface BillingSecretsConfig {
  publicBaseUrl: string;
  stripeSecretKey?: string;
  stripePriceMonthly?: string;
  stripePriceAnnual?: string;
  stripeWebhookSecret?: string;
  stripeTrialDays?: number;
  paypalClientId?: string;
  paypalClientSecret?: string;
  paypalPlanMonthly?: string;
  paypalPlanAnnual?: string;
  paypalWebhookId?: string;
  paypalApiBase?: string;
}

/** Instantiate a scoped `Stripe` client (never mutates global API key state). */
export function createStripeClient(
  cfg: BillingSecretsConfig,
  fetchImpl?: FetchFn,
): Stripe | null {
  const apiKey = cfg.stripeSecretKey?.trim();
  if (!apiKey) return null;
  return new Stripe(apiKey, {
    apiVersion: STRIPE_API_VERSION as Stripe.LatestApiVersion,
    maxNetworkRetries: 2,
    ...(fetchImpl ? { httpClient: Stripe.createFetchHttpClient(fetchImpl) } : {}),
  });
}

/** Verify and construct a `Stripe.Event` from the raw request body and `Stripe-Signature`. */
export function verifyAndParseStripeWebhook(
  rawBody: Buffer,
  sigHeader: string,
  webhookSecret: string,
  toleranceSecs = 300,
): Stripe.Event | null {
  if (!sigHeader || !webhookSecret) return null;
  try {
    return Stripe.webhooks.constructEvent(rawBody, sigHeader, webhookSecret, toleranceSecs);
  } catch {
    return null;
  }
}

/** Verify Stripe's `Stripe-Signature` header (`t=...,v1=...`) over the raw request body. */
export function verifyStripeWebhookSignature(
  rawBody: Buffer,
  sigHeader: string,
  webhookSecret: string,
  nowSecs = Math.floor(Date.now() / 1000),
  toleranceSecs = 300,
): boolean {
  if (arguments.length <= 3) {
    return verifyAndParseStripeWebhook(rawBody, sigHeader, webhookSecret, toleranceSecs) !== null;
  }
  if (!sigHeader || !webhookSecret) return false;
  let timestamp = 0;
  const v1Sigs: string[] = [];
  for (const part of sigHeader.split(",")) {
    const [k, v] = part.trim().split("=", 2);
    if (k === "t") {
      timestamp = Number(v);
    } else if (k === "v1" && v) {
      v1Sigs.push(v);
    }
  }
  if (!Number.isFinite(timestamp) || timestamp <= 0 || v1Sigs.length === 0) {
    return false;
  }
  if (Math.abs(nowSecs - timestamp) > toleranceSecs) {
    return false;
  }
  const signedPayload = Buffer.concat([Buffer.from(`${timestamp}.`, "utf8"), rawBody]);
  const expected = crypto.createHmac("sha256", webhookSecret).update(signedPayload).digest("hex");
  const expectedBuf = Buffer.from(expected, "hex");
  return v1Sigs.some((sig) => {
    if (!/^[0-9a-fA-F]{64}$/.test(sig)) return false;
    const candidate = Buffer.from(sig, "hex");
    return candidate.length === expectedBuf.length && crypto.timingSafeEqual(candidate, expectedBuf);
  });
}

export async function createStripeCheckoutSession(
  cfg: BillingSecretsConfig,
  opts: {
    sessionId: string;
    email: string;
    interval: BillingInterval;
    promoCode?: string;
  },
  fetchImpl?: FetchFn,
): Promise<{ providerSessionId: string; checkoutUrl: string } | null> {
  const stripe = createStripeClient(cfg, fetchImpl);
  const priceId =
    opts.interval === "annual" ? cfg.stripePriceAnnual?.trim() : cfg.stripePriceMonthly?.trim();
  if (!stripe || !priceId) {
    return null;
  }

  const base = cfg.publicBaseUrl.replace(/\/$/, "");
  const metadata: Record<string, string> = {
    hadron_session_id: opts.sessionId,
    hadron_interval: opts.interval,
  };

  let appliedPromoId: string | undefined;
  const promoCode = opts.promoCode?.trim();
  if (promoCode) {
    metadata.hadron_promo_hint = promoCode.slice(0, 48);
    try {
      const promos = await stripe.promotionCodes.list({
        code: promoCode,
        active: true,
        limit: 1,
      });
      const candidate = promos.data?.[0]?.id?.trim();
      if (candidate) {
        appliedPromoId = candidate;
      }
    } catch {
      // Fall back cleanly to allow_promotion_codes if promo lookup fails.
    }
  }

  // Omit `payment_method_types` so Stripe dynamically selects all enabled methods.
  const params: Stripe.Checkout.SessionCreateParams = {
    mode: "subscription",
    line_items: [{ price: priceId, quantity: 1 }],
    customer_email: opts.email,
    success_url: `${base}/checkout-success.html?session_id=${encodeURIComponent(opts.sessionId)}`,
    cancel_url: `${base}/checkout-cancel.html?session_id=${encodeURIComponent(opts.sessionId)}`,
    integration_identifier: CHECKOUT_INTEGRATION_ID,
    metadata,
    subscription_data: {
      metadata: {
        hadron_session_id: opts.sessionId,
        hadron_interval: opts.interval,
      },
      ...(cfg.stripeTrialDays && cfg.stripeTrialDays > 0
        ? { trial_period_days: Math.floor(cfg.stripeTrialDays) }
        : {}),
    },
    ...(appliedPromoId
      ? { discounts: [{ promotion_code: appliedPromoId }] }
      : { allow_promotion_codes: true }),
  };

  const session = await stripe.checkout.sessions.create(params);
  if (!session.id || !session.url) {
    throw new Error("Stripe returned incomplete checkout session");
  }
  return { providerSessionId: session.id, checkoutUrl: session.url };
}

export async function createStripeBillingPortal(
  cfg: BillingSecretsConfig,
  customerId: string,
  fetchImpl?: FetchFn,
): Promise<string> {
  const stripe = createStripeClient(cfg, fetchImpl);
  if (!stripe) {
    throw new Error("Stripe billing portal not configured");
  }
  const base = cfg.publicBaseUrl.replace(/\/$/, "");
  const session = await stripe.billingPortal.sessions.create({
    customer: customerId,
    return_url: `${base}/`,
  });
  if (!session.url) {
    throw new Error("Stripe portal missing redirect URL");
  }
  return session.url;
}

function readExpandableId(val: unknown): string | undefined {
  if (typeof val === "string" && val.trim()) return val.trim();
  if (val && typeof val === "object" && typeof (val as { id?: unknown }).id === "string") {
    const id = (val as { id: string }).id.trim();
    return id || undefined;
  }
  return undefined;
}

/**
 * Resolve the owning Stripe Customer through Stripe's object graph
 * (direct `customer` -> expanded `charge.customer` -> `charges.retrieve` -> `invoices.retrieve`).
 */
export async function resolveStripeRiskCustomer(
  cfg: BillingSecretsConfig,
  obj: Record<string, unknown>,
  fetchImpl?: FetchFn,
): Promise<{ customerId?: string; chargeId?: string }> {
  const directCustomer = readExpandableId(obj.customer);
  const chargeObj =
    obj.charge && typeof obj.charge === "object"
      ? (obj.charge as Record<string, unknown>)
      : undefined;
  const chargeId = readExpandableId(obj.charge) ?? (typeof obj.id === "string" && obj.id.startsWith("ch_") ? obj.id : undefined);

  if (directCustomer) {
    return { customerId: directCustomer, chargeId };
  }
  if (chargeObj) {
    const chCustomer = readExpandableId(chargeObj.customer);
    if (chCustomer) {
      return { customerId: chCustomer, chargeId };
    }
  }

  const stripe = createStripeClient(cfg, fetchImpl);
  if (stripe && chargeId) {
    try {
      const charge = await stripe.charges.retrieve(chargeId);
      const chCustomer = readExpandableId(charge.customer);
      if (chCustomer) {
        return { customerId: chCustomer, chargeId };
      }
      const chObj = charge as unknown as Record<string, unknown>;
      const invId = readExpandableId(chObj.invoice);
      if (invId) {
        const inv = await stripe.invoices.retrieve(invId);
        const invCustomer = readExpandableId(inv.customer);
        if (invCustomer) {
          return { customerId: invCustomer, chargeId };
        }
      }
    } catch {
      // Fall through if object retrieval fails.
    }
  }

  const invoiceId = readExpandableId(obj.invoice);
  if (stripe && invoiceId) {
    try {
      const inv = await stripe.invoices.retrieve(invoiceId);
      const invCustomer = readExpandableId(inv.customer);
      if (invCustomer) {
        return { customerId: invCustomer, chargeId };
      }
    } catch {
      // Ignore retrieval error.
    }
  }

  return { customerId: undefined, chargeId };
}

async function getPayPalAccessToken(
  cfg: BillingSecretsConfig,
  fetchImpl: FetchFn,
): Promise<string | null> {
  const clientId = cfg.paypalClientId?.trim();
  const clientSecret = cfg.paypalClientSecret?.trim();
  if (!clientId || !clientSecret) return null;
  const apiBase = (cfg.paypalApiBase?.trim() || "https://api-m.paypal.com").replace(/\/$/, "");
  const basic = Buffer.from(`${clientId}:${clientSecret}`, "utf8").toString("base64");
  const resp = await fetchImpl(`${apiBase}/v1/oauth2/token`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${basic}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
  });
  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`PayPal OAuth failed (${resp.status}): ${errText.slice(0, 200)}`);
  }
  const data = (await resp.json()) as { access_token?: string };
  if (!data.access_token) {
    throw new Error("PayPal OAuth returned empty access_token");
  }
  return data.access_token;
}

export async function createPayPalCheckoutSession(
  cfg: BillingSecretsConfig,
  opts: {
    sessionId: string;
    email: string;
    interval: BillingInterval;
  },
  fetchImpl: FetchFn = fetch,
): Promise<{ providerSessionId: string; checkoutUrl: string } | null> {
  const planId =
    opts.interval === "annual" ? cfg.paypalPlanAnnual?.trim() : cfg.paypalPlanMonthly?.trim();
  if (!planId) return null;
  const accessToken = await getPayPalAccessToken(cfg, fetchImpl);
  if (!accessToken) return null;

  const apiBase = (cfg.paypalApiBase?.trim() || "https://api-m.paypal.com").replace(/\/$/, "");
  const base = cfg.publicBaseUrl.replace(/\/$/, "");
  const resp = await fetchImpl(`${apiBase}/v1/billing/subscriptions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      plan_id: planId,
      custom_id: opts.sessionId,
      subscriber: { email_address: opts.email },
      application_context: {
        brand_name: "Hadron+",
        user_action: "SUBSCRIBE_NOW",
        return_url: `${base}/checkout-success.html?session_id=${encodeURIComponent(opts.sessionId)}`,
        cancel_url: `${base}/checkout-cancel.html?session_id=${encodeURIComponent(opts.sessionId)}`,
      },
    }),
  });
  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`PayPal subscription error (${resp.status}): ${errText.slice(0, 240)}`);
  }
  const data = (await resp.json()) as {
    id?: string;
    links?: Array<{ rel?: string; href?: string }>;
  };
  const approve = data.links?.find((l) => l.rel === "approve")?.href;
  if (!data.id || !approve) {
    throw new Error("PayPal returned incomplete subscription response");
  }
  return { providerSessionId: data.id, checkoutUrl: approve };
}

export async function verifyPayPalWebhookSignature(
  cfg: BillingSecretsConfig,
  headers: Record<string, string | string[] | undefined>,
  rawEvent: unknown,
  fetchImpl: FetchFn = fetch,
): Promise<boolean> {
  const webhookId = cfg.paypalWebhookId?.trim();
  if (!webhookId) return false;
  const accessToken = await getPayPalAccessToken(cfg, fetchImpl);
  if (!accessToken) return false;

  const h = (name: string): string => {
    const val = headers[name.toLowerCase()];
    return Array.isArray(val) ? (val[0] ?? "") : (val ?? "");
  };
  const transmissionId = h("paypal-transmission-id");
  const transmissionTime = h("paypal-transmission-time");
  const certUrl = h("paypal-cert-url");
  const authAlgo = h("paypal-auth-algo");
  const transmissionSig = h("paypal-transmission-sig");
  if (!transmissionId || !transmissionTime || !certUrl || !authAlgo || !transmissionSig) {
    return false;
  }

  const apiBase = (cfg.paypalApiBase?.trim() || "https://api-m.paypal.com").replace(/\/$/, "");
  const resp = await fetchImpl(`${apiBase}/v1/notifications/verify-webhook-signature`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      auth_algo: authAlgo,
      cert_url: certUrl,
      transmission_id: transmissionId,
      transmission_sig: transmissionSig,
      transmission_time: transmissionTime,
      webhook_id: webhookId,
      webhook_event: rawEvent,
    }),
  });
  if (!resp.ok) return false;
  const data = (await resp.json()) as { verification_status?: string };
  return data.verification_status === "SUCCESS";
}
