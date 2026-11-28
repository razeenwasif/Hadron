import crypto from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  DEFAULT_TOKEN_TTL_SECS,
  PLUS_FEATURES,
  derivePublicKeyHex,
  mintEntitlementToken,
  verifyEntitlementToken,
} from "./entitlement";
import {
  createPayPalCheckoutSession,
  createStripeBillingPortal,
  createStripeCheckoutSession,
  verifyPayPalWebhookSignature,
  verifyStripeWebhookSignature,
  type BillingSecretsConfig,
  type FetchFn,
} from "./payments";
import type {
  BillingInterval,
  BillingProvider,
  CloudStore,
  CloudWatchDefinition,
  SubscriptionRecord,
} from "./store";

export interface ApiDeps {
  store: CloudStore;
  ed25519PrivateKey: string;
  billing: BillingSecretsConfig;
  fetchImpl?: FetchFn;
  verifyPayPalWebhook?: (
    headers: Record<string, string | string[] | undefined>,
    event: unknown,
  ) => Promise<boolean>;
}

const MAX_JSON_BYTES = 256 * 1024;
const MAX_SYNC_BLOB_BYTES = 16 * 1024 * 1024;
const FLUXSYNC_MAGIC = Buffer.from("FLUXSYNC1", "ascii");

const ALLOWED_ORIGINS = new Set([
  "https://hadron-browser.web.app",
  "https://hadron-browser.firebaseapp.com",
  "tauri://localhost",
  "http://tauri.localhost",
  "http://localhost:1420",
]);

const CURATED_BOOST_PACKS = [
  {
    id: "distraction-free-youtube",
    name: "Distraction-Free YouTube",
    host: "youtube.com",
    description: "Hides algorithmic Shorts shelves and sidebar clutter while keeping Search and Subscriptions.",
    category: "Focus",
    version: 1,
    css: "ytd-reel-shelf-renderer, #related, ytd-merch-shelf-renderer { display: none !important; }\n#primary { max-width: 1100px; margin: 0 auto; }",
  },
  {
    id: "stratus-dark-github",
    name: "Stratus GitHub",
    host: "github.com",
    description: "Crisp hairline borders and distraction-free README reading rhythm on GitHub.",
    category: "Theme",
    version: 1,
    css: ".markdown-body { font-size: 15.5px; line-height: 1.68; }\n.Layout-sidebar { opacity: 0.92; }",
  },
  {
    id: "clean-hacker-news",
    name: "Clean Hacker News",
    host: "news.ycombinator.com",
    description: "Comfortable reading width, airier row spacing, and softer metadata contrast.",
    category: "Reading",
    version: 1,
    css: "table#hnmain { max-width: 820px !important; width: 92% !important; }\ntr.athing td { padding-top: 6px; padding-bottom: 2px; }\n.subtext { opacity: 0.78; }",
  },
  {
    id: "clean-article-reader",
    name: "Clean Medium Reader",
    host: "medium.com",
    description: "Removes sticky bottom upsell banners and centers longform articles cleanly.",
    category: "Reading",
    version: 1,
    css: "article { max-width: 720px; margin: 0 auto; line-height: 1.72; }\nfooter, [data-testid=\"close-button\"] { opacity: 0.75; }",
  },
];

function validEmail(email: string): boolean {
  const s = email.trim();
  const at = s.indexOf("@");
  if (at <= 0 || at !== s.lastIndexOf("@")) return false;
  const domain = s.slice(at + 1);
  return domain.includes(".") && !/\s/.test(s);
}

function isDisallowedWatchHost(hostname: string): boolean {
  const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!h) return true;
  if (h === "localhost" || h.endsWith(".local") || h.endsWith(".ts.net") || h.endsWith(".onion")) {
    return true;
  }
  if (h === "::1" || h.startsWith("fc") || h.startsWith("fd") || h.startsWith("fe80:")) {
    return true;
  }
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // Tailscale / CGNAT
  }
  return false;
}

function setSecurityHeaders(req: IncomingMessage, res: ServerResponse): void {
  const originHeader = req.headers.origin;
  const origin = Array.isArray(originHeader) ? originHeader[0] : originHeader;
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", "no-store");
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const raw = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(raw);
}

async function readBody(req: IncomingMessage & { rawBody?: Buffer }, maxBytes: number): Promise<Buffer> {
  if (Buffer.isBuffer(req.rawBody)) {
    if (req.rawBody.length > maxBytes) {
      throw new Error("payload_too_large");
    }
    return req.rawBody;
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += b.length;
    if (total > maxBytes) {
      throw new Error("payload_too_large");
    }
    chunks.push(b);
  }
  return Buffer.concat(chunks);
}

function normalizePath(urlStr: string): { pathname: string; searchParams: URLSearchParams } {
  const parsed = new URL(urlStr || "/", "https://hadron-browser.web.app");
  let p = parsed.pathname;
  if (p.startsWith("/v1/")) {
    p = `/api${p}`;
  }
  return { pathname: p, searchParams: parsed.searchParams };
}

function extractBearer(req: IncomingMessage): string | null {
  const auth = req.headers.authorization;
  const raw = Array.isArray(auth) ? auth[0] : auth;
  if (!raw) return null;
  const m = /^Bearer\s+(.+)$/i.exec(raw.trim());
  return m ? m[1].trim() : null;
}

export function createApiHandler(deps: ApiDeps) {
  const pubkeyHex = derivePublicKeyHex(deps.ed25519PrivateKey);
  const fetchImpl = deps.fetchImpl ?? fetch;

  const authenticate = (
    req: IncomingMessage,
    res: ServerResponse,
    requiredFeature?: string,
  ): { sub: string; features: string[]; plan: string; inGrace: boolean } | null => {
    const tok = extractBearer(req);
    if (!tok) {
      sendJson(res, 401, { error: "missing bearer token" });
      return null;
    }
    try {
      const { payload, inGrace } = verifyEntitlementToken(tok, pubkeyHex);
      if (requiredFeature && !payload.features.includes(requiredFeature)) {
        sendJson(res, 403, { error: `missing required feature: ${requiredFeature}` });
        return null;
      }
      return {
        sub: payload.sub,
        features: payload.features,
        plan: payload.plan,
        inGrace,
      };
    } catch (err) {
      sendJson(res, 401, { error: err instanceof Error ? err.message : "unauthorized" });
      return null;
    }
  };

  return async (req: IncomingMessage & { rawBody?: Buffer }, res: ServerResponse): Promise<void> => {
    setSecurityHeaders(req, res);

    if (req.method === "OPTIONS") {
      res.statusCode = 204;
      res.end();
      return;
    }

    const { pathname, searchParams } = normalizePath(req.url ?? "/");
    const stripeConfigured = Boolean(
      deps.billing.stripeSecretKey?.trim() &&
        deps.billing.stripePriceMonthly?.trim() &&
        deps.billing.stripePriceAnnual?.trim(),
    );
    const paypalConfigured = Boolean(
      deps.billing.paypalClientId?.trim() &&
        deps.billing.paypalClientSecret?.trim() &&
        deps.billing.paypalPlanMonthly?.trim() &&
        deps.billing.paypalPlanAnnual?.trim(),
    );

    try {
      if (req.method === "GET" && pathname === "/api/v1/health") {
        sendJson(res, 200, {
          ok: true,
          service: "hadron-plus-api",
          version: "1.0.0",
          pubkey_hex: pubkeyHex,
          providers: {
            stripe: stripeConfigured,
            paypal: paypalConfigured,
          },
        });
        return;
      }

      if (req.method === "GET" && pathname === "/api/v1/pubkey") {
        sendJson(res, 200, { pubkey_hex: pubkeyHex });
        return;
      }

      if (req.method === "POST" && pathname === "/api/v1/checkout/session") {
        const raw = await readBody(req, MAX_JSON_BYTES);
        const body = JSON.parse(raw.toString("utf8") || "{}") as {
          email?: string;
          interval?: string;
          provider?: string;
          promo_code?: string;
        };
        const email = (body.email ?? "").trim().toLowerCase();
        if (!validEmail(email)) {
          sendJson(res, 400, { error: "valid billing email required" });
          return;
        }
        const interval: BillingInterval = body.interval === "monthly" ? "monthly" : "annual";
        const provider: BillingProvider = body.provider === "paypal" ? "paypal" : "stripe";
        const sessionId = `hcs_${crypto.randomBytes(16).toString("hex")}`;
        const now = Math.floor(Date.now() / 1000);

        const created =
          provider === "stripe"
            ? await createStripeCheckoutSession(
                deps.billing,
                { sessionId, email, interval, promoCode: body.promo_code },
                fetchImpl,
              )
            : await createPayPalCheckoutSession(
                deps.billing,
                { sessionId, email, interval },
                fetchImpl,
              );

        if (!created) {
          await deps.store.saveCheckoutSession({
            sessionId,
            provider,
            interval,
            email,
            status: "unconfigured",
            checkoutUrl: "",
            createdAt: now,
            updatedAt: now,
          });
          sendJson(res, 200, {
            session_id: sessionId,
            provider,
            checkout_url: "",
            mode: "unconfigured",
          });
          return;
        }

        await deps.store.saveCheckoutSession({
          sessionId,
          provider,
          interval,
          email,
          status: "pending",
          checkoutUrl: created.checkoutUrl,
          providerSessionId: created.providerSessionId,
          createdAt: now,
          updatedAt: now,
        });
        sendJson(res, 200, {
          session_id: sessionId,
          provider,
          checkout_url: created.checkoutUrl,
          mode: "live",
        });
        return;
      }

      if (req.method === "GET" && pathname === "/api/v1/checkout/status") {
        const sessionId = (searchParams.get("session_id") ?? "").trim();
        if (!sessionId) {
          sendJson(res, 400, { error: "session_id required" });
          return;
        }
        const rec = await deps.store.getCheckoutSession(sessionId);
        if (!rec) {
          sendJson(res, 404, { error: "checkout session not found" });
          return;
        }
        sendJson(res, 200, {
          status: rec.status,
          ...(rec.status === "completed" && rec.token ? { token: rec.token } : {}),
        });
        return;
      }

      if (req.method === "POST" && pathname === "/api/v1/license/refresh") {
        const auth = authenticate(req, res);
        if (!auth) return;
        const sub = await deps.store.getSubscription(auth.sub);
        if (!sub || sub.status !== "active") {
          sendJson(res, 403, { error: "subscription is inactive or canceled" });
          return;
        }
        const now = Math.floor(Date.now() / 1000);
        const exp = Math.max(now + DEFAULT_TOKEN_TTL_SECS, sub.currentPeriodEnd + 7 * 86_400);
        const token = mintEntitlementToken(deps.ed25519PrivateKey, {
          sub: sub.sub,
          plan: "plus",
          features: [...PLUS_FEATURES],
          iat: now,
          exp,
        });
        sendJson(res, 200, { token });
        return;
      }

      if (req.method === "POST" && pathname === "/api/v1/billing/portal") {
        const auth = authenticate(req, res);
        if (!auth) return;
        const sub = await deps.store.getSubscription(auth.sub);
        if (!sub) {
          sendJson(res, 404, { error: "no active billing profile found" });
          return;
        }
        if (sub.provider === "paypal") {
          sendJson(res, 200, { portal_url: "https://www.paypal.com/myaccount/autopay/" });
          return;
        }
        if (!sub.providerCustomerId) {
          sendJson(res, 400, { error: "missing Stripe customer id" });
          return;
        }
        const portalUrl = await createStripeBillingPortal(
          deps.billing,
          sub.providerCustomerId,
          fetchImpl,
        );
        sendJson(res, 200, { portal_url: portalUrl });
        return;
      }

      if (req.method === "POST" && pathname === "/api/v1/webhooks/stripe") {
        const raw = await readBody(req, MAX_JSON_BYTES);
        const sigHeaderRaw = req.headers["stripe-signature"];
        const sigHeader = Array.isArray(sigHeaderRaw) ? sigHeaderRaw[0] : (sigHeaderRaw ?? "");
        const secret = deps.billing.stripeWebhookSecret?.trim() ?? "";
        if (!verifyStripeWebhookSignature(raw, sigHeader, secret)) {
          sendJson(res, 400, { error: "invalid Stripe webhook signature" });
          return;
        }
        const evt = JSON.parse(raw.toString("utf8")) as {
          type?: string;
          data?: { object?: Record<string, unknown> };
        };
        const obj = evt.data?.object ?? {};
        const metadata = (obj.metadata as Record<string, string> | undefined) ?? {};
        const now = Math.floor(Date.now() / 1000);

        if (evt.type === "checkout.session.completed") {
          const email = String(
            obj.customer_email ??
              (obj.customer_details as { email?: string } | undefined)?.email ??
              "",
          )
            .trim()
            .toLowerCase();
          const customerId = typeof obj.customer === "string" ? obj.customer : undefined;
          const subscriptionId =
            typeof obj.subscription === "string" ? obj.subscription : undefined;
          const sub = customerId || email;
          const interval: BillingInterval =
            metadata.hadron_interval === "monthly" ? "monthly" : "annual";
          const periodEnd = now + (interval === "annual" ? 365 : 31) * 86_400;
          if (sub) {
            await deps.store.saveSubscription({
              sub,
              email,
              provider: "stripe",
              interval,
              status: "active",
              providerCustomerId: customerId,
              providerSubscriptionId: subscriptionId,
              currentPeriodEnd: periodEnd,
              updatedAt: now,
            });
            const token = mintEntitlementToken(deps.ed25519PrivateKey, {
              sub,
              plan: "plus",
              features: [...PLUS_FEATURES],
              iat: now,
              exp: Math.min(periodEnd + 7 * 86_400, now + DEFAULT_TOKEN_TTL_SECS),
            });
            const hadronSessionId = metadata.hadron_session_id;
            if (hadronSessionId) {
              const prev = await deps.store.getCheckoutSession(hadronSessionId);
              if (prev) {
                await deps.store.saveCheckoutSession({
                  ...prev,
                  status: "completed",
                  sub,
                  token,
                  updatedAt: now,
                });
              }
            }
          }
        } else if (
          evt.type === "invoice.paid" ||
          evt.type === "customer.subscription.updated" ||
          evt.type === "customer.subscription.deleted"
        ) {
          const customerId = typeof obj.customer === "string" ? obj.customer : "";
          const email = String(obj.customer_email ?? "").trim().toLowerCase();
          const subKey = customerId || email;
          if (subKey) {
            const existing = await deps.store.getSubscription(subKey);
            const nextStatus: SubscriptionRecord["status"] =
              evt.type === "customer.subscription.deleted"
                ? "canceled"
                : obj.status === "past_due" || obj.status === "unpaid"
                  ? "past_due"
                  : "active";
            const periodEnd =
              typeof obj.current_period_end === "number"
                ? obj.current_period_end
                : (existing?.currentPeriodEnd ?? now + 31 * 86_400);
            await deps.store.saveSubscription({
              sub: existing?.sub ?? subKey,
              email: existing?.email ?? email,
              provider: "stripe",
              interval: existing?.interval ?? "monthly",
              status: nextStatus,
              providerCustomerId: existing?.providerCustomerId ?? (customerId || undefined),
              providerSubscriptionId:
                existing?.providerSubscriptionId ??
                (typeof obj.id === "string" ? obj.id : undefined),
              currentPeriodEnd: periodEnd,
              updatedAt: now,
            });
          }
        }

        sendJson(res, 200, { received: true });
        return;
      }

      if (req.method === "POST" && pathname === "/api/v1/webhooks/paypal") {
        const raw = await readBody(req, MAX_JSON_BYTES);
        const evt = JSON.parse(raw.toString("utf8")) as {
          event_type?: string;
          resource?: Record<string, unknown>;
        };
        const verified = deps.verifyPayPalWebhook
          ? await deps.verifyPayPalWebhook(req.headers, evt)
          : await verifyPayPalWebhookSignature(deps.billing, req.headers, evt, fetchImpl);
        if (!verified) {
          sendJson(res, 400, { error: "invalid PayPal webhook signature" });
          return;
        }
        const resource = evt.resource ?? {};
        const now = Math.floor(Date.now() / 1000);
        const subscriptionId = String(resource.id ?? resource.billing_agreement_id ?? "").trim();
        const customSessionId = String(resource.custom_id ?? "").trim();
        const subscriber = resource.subscriber as { email_address?: string; payer_id?: string } | undefined;
        const email = String(subscriber?.email_address ?? "").trim().toLowerCase();
        const sub = subscriptionId || email;

        if (
          sub &&
          (evt.event_type === "BILLING.SUBSCRIPTION.ACTIVATED" ||
            evt.event_type === "PAYMENT.SALE.COMPLETED")
        ) {
          const prevCheckout = customSessionId
            ? await deps.store.getCheckoutSession(customSessionId)
            : null;
          const interval = prevCheckout?.interval ?? "monthly";
          const periodEnd = now + (interval === "annual" ? 365 : 31) * 86_400;
          await deps.store.saveSubscription({
            sub,
            email: email || prevCheckout?.email || "",
            provider: "paypal",
            interval,
            status: "active",
            providerCustomerId: subscriber?.payer_id,
            providerSubscriptionId: subscriptionId || undefined,
            currentPeriodEnd: periodEnd,
            updatedAt: now,
          });
          if (prevCheckout) {
            const token = mintEntitlementToken(deps.ed25519PrivateKey, {
              sub,
              plan: "plus",
              features: [...PLUS_FEATURES],
              iat: now,
              exp: Math.min(periodEnd + 7 * 86_400, now + DEFAULT_TOKEN_TTL_SECS),
            });
            await deps.store.saveCheckoutSession({
              ...prevCheckout,
              status: "completed",
              sub,
              token,
              updatedAt: now,
            });
          }
        } else if (
          sub &&
          (evt.event_type === "BILLING.SUBSCRIPTION.CANCELLED" ||
            evt.event_type === "BILLING.SUBSCRIPTION.SUSPENDED" ||
            evt.event_type === "BILLING.SUBSCRIPTION.EXPIRED")
        ) {
          const existing = await deps.store.getSubscription(sub);
          await deps.store.saveSubscription({
            sub,
            email: existing?.email ?? email,
            provider: "paypal",
            interval: existing?.interval ?? "monthly",
            status: "canceled",
            providerCustomerId: existing?.providerCustomerId,
            providerSubscriptionId: existing?.providerSubscriptionId ?? (subscriptionId || undefined),
            currentPeriodEnd: existing?.currentPeriodEnd ?? now,
            updatedAt: now,
          });
        }

        sendJson(res, 200, { received: true });
        return;
      }

      if (pathname === "/api/v1/sync/blob" && req.method === "GET") {
        const auth = authenticate(req, res, "cloud-sync");
        if (!auth) return;
        const blob = await deps.store.readSyncBlob(auth.sub);
        if (!blob) {
          sendJson(res, 404, { error: "no sync blob yet" });
          return;
        }
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/octet-stream");
        res.end(blob);
        return;
      }

      if (pathname === "/api/v1/sync/blob" && req.method === "PUT") {
        const auth = authenticate(req, res, "cloud-sync");
        if (!auth) return;
        const body = await readBody(req, MAX_SYNC_BLOB_BYTES);
        if (body.length < FLUXSYNC_MAGIC.length || !body.subarray(0, 9).equals(FLUXSYNC_MAGIC)) {
          sendJson(res, 400, { error: "invalid E2E blob header (expected FLUXSYNC1 ciphertext)" });
          return;
        }
        await deps.store.writeSyncBlob(auth.sub, body);
        res.statusCode = 204;
        res.end();
        return;
      }

      if (pathname === "/api/v1/watchers" && req.method === "GET") {
        const auth = authenticate(req, res, "cloud-watchers");
        if (!auth) return;
        const items = await deps.store.getWatchers(auth.sub);
        sendJson(res, 200, { watchers: items });
        return;
      }

      if (pathname === "/api/v1/watchers" && req.method === "PUT") {
        const auth = authenticate(req, res, "cloud-watchers");
        if (!auth) return;
        const raw = await readBody(req, MAX_JSON_BYTES);
        const parsed = JSON.parse(raw.toString("utf8") || "[]") as
          | CloudWatchDefinition[]
          | { watchers?: CloudWatchDefinition[] };
        const items = Array.isArray(parsed) ? parsed : (parsed.watchers ?? []);
        if (!Array.isArray(items) || items.length > 50) {
          sendJson(res, 400, { error: "watchers must be an array of at most 50 entries" });
          return;
        }
        for (const item of items) {
          let u: URL;
          try {
            u = new URL(item.url);
          } catch {
            sendJson(res, 400, { error: `invalid watcher url: ${String(item.url)}` });
            return;
          }
          if (u.protocol !== "https:" || isDisallowedWatchHost(u.hostname)) {
            sendJson(res, 400, { error: `disallowed watcher target: ${u.hostname}` });
            return;
          }
        }
        await deps.store.saveWatchers(auth.sub, items);
        sendJson(res, 200, { saved: items.length });
        return;
      }

      if (req.method === "GET" && pathname === "/api/v1/boosts/manifest") {
        sendJson(res, 200, { version: 1, packs: CURATED_BOOST_PACKS });
        return;
      }

      sendJson(res, 404, { error: "not found" });
    } catch (err) {
      if (err instanceof Error && err.message === "payload_too_large") {
        sendJson(res, 413, { error: "payload too large" });
        return;
      }
      sendJson(res, 500, { error: "internal server error" });
    }
  };
}
