import crypto from "node:crypto";
import type { BillingInterval } from "./store";

export type FetchFn = typeof fetch;

export interface BillingSecretsConfig {
  publicBaseUrl: string;
  stripeSecretKey?: string;
  stripePriceMonthly?: string;
  stripePriceAnnual?: string;
  stripeWebhookSecret?: string;
  paypalClientId?: string;
  paypalClientSecret?: string;
  paypalPlanMonthly?: string;
  paypalPlanAnnual?: string;
  paypalWebhookId?: string;
  paypalApiBase?: string;
}

/** Verify Stripe's `Stripe-Signature` header (`t=...,v1=...`) over the raw request body. */
export function verifyStripeWebhookSignature(
  rawBody: Buffer,
  sigHeader: string,
  webhookSecret: string,
  nowSecs = Math.floor(Date.now() / 1000),
  toleranceSecs = 300,
): boolean {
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
  fetchImpl: FetchFn = fetch,
): Promise<{ providerSessionId: string; checkoutUrl: string } | null> {
  const secretKey = cfg.stripeSecretKey?.trim();
  const priceId =
    opts.interval === "annual" ? cfg.stripePriceAnnual?.trim() : cfg.stripePriceMonthly?.trim();
  if (!secretKey || !priceId) {
    return null;
  }

  const base = cfg.publicBaseUrl.replace(/\/$/, "");
  const params = new URLSearchParams();
  params.set("mode", "subscription");
  params.set("line_items[0][price]", priceId);
  params.set("line_items[0][quantity]", "1");
  params.set("customer_email", opts.email);
  params.set("allow_promotion_codes", "true");
  params.set("success_url", `${base}/checkout-success.html?session_id=${encodeURIComponent(opts.sessionId)}`);
  params.set("cancel_url", `${base}/checkout-cancel.html?session_id=${encodeURIComponent(opts.sessionId)}`);
  params.set("metadata[hadron_session_id]", opts.sessionId);
  params.set("metadata[hadron_interval]", opts.interval);
  params.set("subscription_data[metadata][hadron_session_id]", opts.sessionId);
  params.set("subscription_data[metadata][hadron_interval]", opts.interval);
  if (opts.promoCode?.trim()) {
    params.set("metadata[hadron_promo_hint]", opts.promoCode.trim().slice(0, 48));
  }

  const resp = await fetchImpl("https://api.stripe.com/v1/checkout/sessions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${secretKey}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: params.toString(),
  });
  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`Stripe checkout session error (${resp.status}): ${errText.slice(0, 240)}`);
  }
  const data = (await resp.json()) as { id?: string; url?: string };
  if (!data.id || !data.url) {
    throw new Error("Stripe returned incomplete checkout session");
  }
  return { providerSessionId: data.id, checkoutUrl: data.url };
}

export async function createStripeBillingPortal(
  cfg: BillingSecretsConfig,
  customerId: string,
  fetchImpl: FetchFn = fetch,
): Promise<string> {
  const secretKey = cfg.stripeSecretKey?.trim();
  if (!secretKey) {
    throw new Error("Stripe billing portal not configured");
  }
  const base = cfg.publicBaseUrl.replace(/\/$/, "");
  const params = new URLSearchParams();
  params.set("customer", customerId);
  params.set("return_url", `${base}/`);
  const resp = await fetchImpl("https://api.stripe.com/v1/billing_portal/sessions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${secretKey}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: params.toString(),
  });
  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`Stripe billing portal error (${resp.status}): ${errText.slice(0, 240)}`);
  }
  const data = (await resp.json()) as { url?: string };
  if (!data.url) {
    throw new Error("Stripe portal missing redirect URL");
  }
  return data.url;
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
