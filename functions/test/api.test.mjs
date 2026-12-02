import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import { after, before, describe, it } from "node:test";
import { createApiHandler } from "../dist/app.js";
import {
  derivePublicKeyHex,
  mintEntitlementToken,
  verifyEntitlementToken,
} from "../dist/entitlement.js";
import { MemoryStore } from "../dist/store.js";

const TEST_SEED_HEX = "0707070707070707070707070707070707070707070707070707070707070707";
const STRIPE_WH_SECRET = "whsec_test_hadron_secret";

function signStripeWebhook(rawBody, secret, ts) {
  const sig = crypto
    .createHmac("sha256", secret)
    .update(Buffer.concat([Buffer.from(`${ts}.`, "utf8"), rawBody]))
    .digest("hex");
  return `t=${ts},v1=${sig}`;
}

describe("Hadron+ Firebase Functions backend", () => {
  let server;
  let baseUrl = "";
  let store;
  const pubkeyHex = derivePublicKeyHex(TEST_SEED_HEX);
  let paypalSigValid = true;
  let lastStripeCheckoutBody = "";
  let lastStripeVersionHeader = "";

  const readHeader = (headers, name) => {
    if (!headers) return "";
    const target = name.toLowerCase();
    if (typeof headers.get === "function") return headers.get(name) ?? headers.get(target) ?? "";
    if (Array.isArray(headers)) {
      for (const pair of headers) {
        if (Array.isArray(pair) && String(pair[0]).toLowerCase() === target) {
          return String(pair[1] ?? "");
        }
      }
      return "";
    }
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === target) return Array.isArray(v) ? (v[0] ?? "") : String(v ?? "");
    }
    return "";
  };

  before(async () => {
    store = new MemoryStore();

    const mockFetch = async (url, init) => {
      const u = typeof url === "string" ? url : url.url;
      const headers = init?.headers ?? (typeof url !== "string" ? url.headers : undefined);
      const stripeVer = readHeader(headers, "stripe-version");
      if (stripeVer) lastStripeVersionHeader = stripeVer;

      if (u.includes("api.stripe.com/v1/promotion_codes")) {
        return new Response(
          JSON.stringify({ data: [{ id: "promo_founder_1" }] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("api.stripe.com/v1/checkout/sessions")) {
        lastStripeCheckoutBody = String(init?.body ?? "");
        return new Response(
          JSON.stringify({ id: "cs_test_123", url: "https://checkout.stripe.com/pay/cs_test_123" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("api.stripe.com/v1/billing_portal/sessions")) {
        return new Response(
          JSON.stringify({ url: "https://billing.stripe.com/session/bps_123" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("api.stripe.com/v1/charges/ch_risk_1")) {
        return new Response(
          JSON.stringify({ id: "ch_risk_1", customer: "cus_risk_1" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("api.stripe.com/v1/invoices/in_risk_1")) {
        return new Response(
          JSON.stringify({ id: "in_risk_1", customer: "cus_risk_1" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u.includes("/v1/oauth2/token")) {
        return new Response(JSON.stringify({ access_token: "pp_tok_123" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (u.includes("/v1/billing/subscriptions")) {
        return new Response(
          JSON.stringify({
            id: "I-PAYPAL-123",
            links: [{ rel: "approve", href: "https://www.paypal.com/checkoutnow?token=I-PAYPAL-123" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`Unexpected external fetch in test: ${u} (${init?.method})`);
    };

    const handler = createApiHandler({
      store,
      ed25519PrivateKey: TEST_SEED_HEX,
      billing: {
        publicBaseUrl: "https://hadron-browser.web.app",
        stripeSecretKey: "sk_test_mock",
        stripePriceMonthly: "price_monthly_test",
        stripePriceAnnual: "price_annual_test",
        stripeWebhookSecret: STRIPE_WH_SECRET,
        paypalClientId: "pp_client_mock",
        paypalClientSecret: "pp_secret_mock",
        paypalPlanMonthly: "P-MONTH",
        paypalPlanAnnual: "P-YEAR",
        paypalWebhookId: "WH-PP-123",
      },
      fetchImpl: mockFetch,
      verifyPayPalWebhook: async () => paypalSigValid,
    });

    server = http.createServer(handler);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("exposes health and pubkey endpoints cleanly", async () => {
    const r = await fetch(`${baseUrl}/api/v1/health`);
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.ok, true);
    assert.equal(j.version, "1.2.0");
    assert.equal(j.stripe_api_version, "2026-11-18.endive");
    assert.equal(j.pubkey_hex, pubkeyHex);
    assert.equal(j.providers.stripe, true);
    assert.equal(j.providers.paypal, true);
    assert.equal(j.launch_promo.enabled, true);
    assert.equal(j.launch_promo.duration_days, 365);
  });

  it("mints, verifies, respects grace window, and rejects tampered Ed25519 tokens", () => {
    const now = 1_800_000_000;
    const tok = mintEntitlementToken(TEST_SEED_HEX, {
      sub: "user_abc",
      iat: now,
      exp: now + 3600,
      graceDays: 30,
    });
    const ok = verifyEntitlementToken(tok, pubkeyHex, now + 100);
    assert.equal(ok.inGrace, false);
    assert.equal(ok.payload.sub, "user_abc");

    const grace = verifyEntitlementToken(tok, pubkeyHex, now + 3600 + 5 * 86_400);
    assert.equal(grace.inGrace, true);

    assert.throws(() => verifyEntitlementToken(tok, pubkeyHex, now + 3600 + 31 * 86_400));

    const parts = tok.split(".");
    const tampered = `${parts[0]}.${Buffer.from(
      JSON.stringify({ sub: "evil", plan: "plus", features: [], iat: now, exp: now + 99999, grace_days: 30 }),
    ).toString("base64url")}.${parts[2]}`;
    assert.throws(() => verifyEntitlementToken(tampered, pubkeyHex, now));
  });

  it("handles Stripe checkout -> webhook mint -> claim -> refresh -> portal -> cancel", async () => {
    const startResp = await fetch(`${baseUrl}/api/v1/checkout/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "member@example.test", interval: "annual", provider: "stripe" }),
    });
    assert.equal(startResp.status, 200);
    const started = await startResp.json();
    assert.equal(started.mode, "live");
    assert.equal(started.checkout_url, "https://checkout.stripe.com/pay/cs_test_123");

    const rawWh = Buffer.from(
      JSON.stringify({
        type: "checkout.session.completed",
        data: {
          object: {
            customer: "cus_stripe_1",
            subscription: "sub_stripe_1",
            customer_email: "member@example.test",
            metadata: {
              hadron_session_id: started.session_id,
              hadron_interval: "annual",
            },
          },
        },
      }),
    );

    // Reject expired timestamp / invalid signature.
    const staleSig = signStripeWebhook(rawWh, STRIPE_WH_SECRET, Math.floor(Date.now() / 1000) - 900);
    const badWhResp = await fetch(`${baseUrl}/api/v1/webhooks/stripe`, {
      method: "POST",
      headers: { "stripe-signature": staleSig },
      body: rawWh,
    });
    assert.equal(badWhResp.status, 400);

    // Valid webhook activates subscription & mints token.
    const okSig = signStripeWebhook(rawWh, STRIPE_WH_SECRET, Math.floor(Date.now() / 1000));
    const okWhResp = await fetch(`${baseUrl}/api/v1/webhooks/stripe`, {
      method: "POST",
      headers: { "stripe-signature": okSig },
      body: rawWh,
    });
    assert.equal(okWhResp.status, 200);

    const claimResp = await fetch(
      `${baseUrl}/api/v1/checkout/status?session_id=${encodeURIComponent(started.session_id)}`,
    );
    assert.equal(claimResp.status, 200);
    const claimed = await claimResp.json();
    assert.equal(claimed.status, "completed");
    assert.ok(claimed.token.startsWith("hadron1."));

    const refResp = await fetch(`${baseUrl}/api/v1/license/refresh`, {
      method: "POST",
      headers: { authorization: `Bearer ${claimed.token}` },
    });
    assert.equal(refResp.status, 200);
    const refreshed = await refResp.json();
    assert.ok(refreshed.token.startsWith("hadron1."));

    const portalResp = await fetch(`${baseUrl}/api/v1/billing/portal`, {
      method: "POST",
      headers: { authorization: `Bearer ${claimed.token}` },
    });
    assert.equal(portalResp.status, 200);
    const portal = await portalResp.json();
    assert.equal(portal.portal_url, "https://billing.stripe.com/session/bps_123");

    // Failed invoice transitions subscription to past_due and blocks refresh.
    const pastDueWh = Buffer.from(
      JSON.stringify({
        type: "invoice.payment_failed",
        data: { object: { customer: "cus_stripe_1", subscription: "sub_stripe_1" } },
      }),
    );
    const pastDueResp = await fetch(`${baseUrl}/api/v1/webhooks/stripe`, {
      method: "POST",
      headers: { "stripe-signature": signStripeWebhook(pastDueWh, STRIPE_WH_SECRET, Math.floor(Date.now() / 1000)) },
      body: pastDueWh,
    });
    assert.equal(pastDueResp.status, 200);
    const pastDueRef = await fetch(`${baseUrl}/api/v1/license/refresh`, {
      method: "POST",
      headers: { authorization: `Bearer ${claimed.token}` },
    });
    assert.equal(pastDueRef.status, 403);

    // Invoice paid restores active status and updates period end from invoice line period.
    const nextEnd = Math.floor(Date.now() / 1000) + 400 * 86_400;
    const paidWh = Buffer.from(
      JSON.stringify({
        type: "invoice.paid",
        data: {
          object: {
            customer: "cus_stripe_1",
            subscription: "sub_stripe_1",
            lines: { data: [{ period: { end: nextEnd } }] },
          },
        },
      }),
    );
    const paidResp = await fetch(`${baseUrl}/api/v1/webhooks/stripe`, {
      method: "POST",
      headers: { "stripe-signature": signStripeWebhook(paidWh, STRIPE_WH_SECRET, Math.floor(Date.now() / 1000)) },
      body: paidWh,
    });
    assert.equal(paidResp.status, 200);
    const restoredRef = await fetch(`${baseUrl}/api/v1/license/refresh`, {
      method: "POST",
      headers: { authorization: `Bearer ${claimed.token}` },
    });
    assert.equal(restoredRef.status, 200);
    const savedSub = await store.getSubscription("cus_stripe_1");
    assert.equal(savedSub.currentPeriodEnd, nextEnd);

    // Promo code lookup resolves active promotion code id, sets integration_identifier,
    // sends Stripe-Version 2026-11-18.endive, and omits payment_method_types + allow_promotion_codes.
    const promoCheckout = await fetch(`${baseUrl}/api/v1/checkout/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: "promo-buyer@example.test",
        interval: "monthly",
        provider: "stripe",
        promo_code: "FOUNDER20",
      }),
    });
    assert.equal(promoCheckout.status, 200);
    assert.equal(lastStripeVersionHeader, "2026-11-18.endive");
    const parsedParams = new URLSearchParams(lastStripeCheckoutBody);
    assert.equal(parsedParams.get("discounts[0][promotion_code]"), "promo_founder_1");
    assert.equal(parsedParams.get("integration_identifier"), "hadron_plus_checkout_kxmvqrzp");
    assert.equal(parsedParams.get("allow_promotion_codes"), null);
    assert.equal(
      [...parsedParams.keys()].some((k) => k.startsWith("payment_method_types")),
      false,
    );

    // Delayed async payment flow: payment_status=unpaid defers fulfillment until async_payment_succeeded.
    const asyncStart = await fetch(`${baseUrl}/api/v1/checkout/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "async@example.test", interval: "annual", provider: "stripe" }),
    }).then((r) => r.json());
    const deferredWh = Buffer.from(
      JSON.stringify({
        id: "evt_deferred_1",
        type: "checkout.session.completed",
        data: {
          object: {
            customer: "cus_async_1",
            subscription: "sub_async_1",
            customer_email: "async@example.test",
            payment_status: "unpaid",
            metadata: { hadron_session_id: asyncStart.session_id, hadron_interval: "annual" },
          },
        },
      }),
    );
    const deferredResp = await fetch(`${baseUrl}/api/v1/webhooks/stripe`, {
      method: "POST",
      headers: { "stripe-signature": signStripeWebhook(deferredWh, STRIPE_WH_SECRET, Math.floor(Date.now() / 1000)) },
      body: deferredWh,
    });
    assert.equal(deferredResp.status, 200);
    assert.equal((await deferredResp.json()).deferred, true);
    const stillPending = await fetch(
      `${baseUrl}/api/v1/checkout/status?session_id=${encodeURIComponent(asyncStart.session_id)}`,
    ).then((r) => r.json());
    assert.equal(stillPending.status, "pending");

    const asyncOkWh = Buffer.from(
      JSON.stringify({
        id: "evt_async_ok_1",
        type: "checkout.session.async_payment_succeeded",
        data: {
          object: {
            customer: "cus_async_1",
            subscription: "sub_async_1",
            customer_email: "async@example.test",
            payment_status: "paid",
            metadata: { hadron_session_id: asyncStart.session_id, hadron_interval: "annual" },
          },
        },
      }),
    );
    const asyncOkResp = await fetch(`${baseUrl}/api/v1/webhooks/stripe`, {
      method: "POST",
      headers: { "stripe-signature": signStripeWebhook(asyncOkWh, STRIPE_WH_SECRET, Math.floor(Date.now() / 1000)) },
      body: asyncOkWh,
    });
    assert.equal(asyncOkResp.status, 200);
    const asyncClaimed = await fetch(
      `${baseUrl}/api/v1/checkout/status?session_id=${encodeURIComponent(asyncStart.session_id)}`,
    ).then((r) => r.json());
    assert.equal(asyncClaimed.status, "completed");
    assert.ok(asyncClaimed.token.startsWith("hadron1."));

    // Async payment failure marks pending checkout expired.
    const asyncFailStart = await fetch(`${baseUrl}/api/v1/checkout/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "asyncfail@example.test", interval: "monthly", provider: "stripe" }),
    }).then((r) => r.json());
    const asyncFailWh = Buffer.from(
      JSON.stringify({
        id: "evt_async_fail_1",
        type: "checkout.session.async_payment_failed",
        data: {
          object: {
            customer: "cus_async_fail_1",
            customer_email: "asyncfail@example.test",
            metadata: { hadron_session_id: asyncFailStart.session_id },
          },
        },
      }),
    );
    await fetch(`${baseUrl}/api/v1/webhooks/stripe`, {
      method: "POST",
      headers: { "stripe-signature": signStripeWebhook(asyncFailWh, STRIPE_WH_SECRET, Math.floor(Date.now() / 1000)) },
      body: asyncFailWh,
    });
    const asyncFailedStatus = await fetch(
      `${baseUrl}/api/v1/checkout/status?session_id=${encodeURIComponent(asyncFailStart.session_id)}`,
    ).then((r) => r.json());
    assert.equal(asyncFailedStatus.status, "expired");

    // Risk-side webhooks & customer.updated sync.
    const futureEnd = Math.floor(Date.now() / 1000) + 90 * 86_400;
    await store.saveSubscription({
      sub: "cus_risk_1",
      email: "old-risk@example.test",
      provider: "stripe",
      interval: "annual",
      status: "active",
      providerCustomerId: "cus_risk_1",
      providerSubscriptionId: "sub_risk_1",
      currentPeriodEnd: futureEnd,
      updatedAt: Math.floor(Date.now() / 1000),
    });
    const riskTok = mintEntitlementToken(TEST_SEED_HEX, {
      sub: "cus_risk_1",
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 3600,
    });

    const custUpdWh = Buffer.from(
      JSON.stringify({
        id: "evt_cust_upd_1",
        type: "customer.updated",
        data: { object: { id: "cus_risk_1", email: "new-risk@example.test" } },
      }),
    );
    await fetch(`${baseUrl}/api/v1/webhooks/stripe`, {
      method: "POST",
      headers: { "stripe-signature": signStripeWebhook(custUpdWh, STRIPE_WH_SECRET, Math.floor(Date.now() / 1000)) },
      body: custUpdWh,
    });
    assert.equal((await store.getSubscription("cus_risk_1")).email, "new-risk@example.test");

    // Early fraud warning resolves customer via charges.retrieve(ch_risk_1), sets past_due, and logs audit event.
    const efwWh = Buffer.from(
      JSON.stringify({
        id: "evt_efw_1",
        type: "radar.early_fraud_warning.created",
        data: { object: { id: "issfr_1", charge: "ch_risk_1" } },
      }),
    );
    await fetch(`${baseUrl}/api/v1/webhooks/stripe`, {
      method: "POST",
      headers: { "stripe-signature": signStripeWebhook(efwWh, STRIPE_WH_SECRET, Math.floor(Date.now() / 1000)) },
      body: efwWh,
    });
    assert.equal((await store.getSubscription("cus_risk_1")).status, "past_due");
    assert.equal(
      (await fetch(`${baseUrl}/api/v1/license/refresh`, {
        method: "POST",
        headers: { authorization: `Bearer ${riskTok}` },
      })).status,
      403,
    );
    assert.ok(store.auditEvents.some((e) => e.id === "evt_efw_1" && e.kind === "risk_hold"));

    // Dispute created also records risk_hold.
    const disputeWh = Buffer.from(
      JSON.stringify({
        id: "evt_dp_1",
        type: "charge.dispute.created",
        data: { object: { id: "dp_1", charge: "ch_risk_1" } },
      }),
    );
    await fetch(`${baseUrl}/api/v1/webhooks/stripe`, {
      method: "POST",
      headers: { "stripe-signature": signStripeWebhook(disputeWh, STRIPE_WH_SECRET, Math.floor(Date.now() / 1000)) },
      body: disputeWh,
    });
    assert.ok(store.auditEvents.some((e) => e.id === "evt_dp_1" && e.kind === "risk_hold"));

    // Full charge.refunded transitions subscription to canceled and logs refund_canceled.
    const refundWh = Buffer.from(
      JSON.stringify({
        id: "evt_ref_1",
        type: "charge.refunded",
        data: { object: { id: "ch_risk_1", customer: "cus_risk_1", refunded: true, amount: 4500, amount_refunded: 4500 } },
      }),
    );
    await fetch(`${baseUrl}/api/v1/webhooks/stripe`, {
      method: "POST",
      headers: { "stripe-signature": signStripeWebhook(refundWh, STRIPE_WH_SECRET, Math.floor(Date.now() / 1000)) },
      body: refundWh,
    });
    assert.equal((await store.getSubscription("cus_risk_1")).status, "canceled");
    assert.ok(store.auditEvents.some((e) => e.id === "evt_ref_1" && e.kind === "refund_canceled"));

    // Subscription deletion revokes refresh.
    const cancelWh = Buffer.from(
      JSON.stringify({
        type: "customer.subscription.deleted",
        data: { object: { id: "sub_stripe_1", customer: "cus_stripe_1" } },
      }),
    );
    const cancelSig = signStripeWebhook(cancelWh, STRIPE_WH_SECRET, Math.floor(Date.now() / 1000));
    const cancelResp = await fetch(`${baseUrl}/api/v1/webhooks/stripe`, {
      method: "POST",
      headers: { "stripe-signature": cancelSig },
      body: cancelWh,
    });
    assert.equal(cancelResp.status, 200);

    const deniedRef = await fetch(`${baseUrl}/api/v1/license/refresh`, {
      method: "POST",
      headers: { authorization: `Bearer ${claimed.token}` },
    });
    assert.equal(deniedRef.status, 403);
  });

  it("handles PayPal checkout and webhook activation", async () => {
    const startResp = await fetch(`${baseUrl}/api/v1/checkout/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "pp@example.test", interval: "monthly", provider: "paypal" }),
    });
    assert.equal(startResp.status, 200);
    const started = await startResp.json();
    assert.equal(started.checkout_url, "https://www.paypal.com/checkoutnow?token=I-PAYPAL-123");

    paypalSigValid = false;
    const badWh = await fetch(`${baseUrl}/api/v1/webhooks/paypal`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ event_type: "BILLING.SUBSCRIPTION.ACTIVATED", resource: {} }),
    });
    assert.equal(badWh.status, 400);

    paypalSigValid = true;
    const okWh = await fetch(`${baseUrl}/api/v1/webhooks/paypal`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        event_type: "BILLING.SUBSCRIPTION.ACTIVATED",
        resource: {
          id: "I-PAYPAL-123",
          custom_id: started.session_id,
          subscriber: { email_address: "pp@example.test", payer_id: "PAYER1" },
        },
      }),
    });
    assert.equal(okWh.status, 200);

    const claim = await fetch(`${baseUrl}/api/v1/checkout/status?session_id=${started.session_id}`).then(
      (r) => r.json(),
    );
    assert.equal(claim.status, "completed");
    assert.ok(claim.token.startsWith("hadron1."));
  });

  it("stores and isolates E2E FLUXSYNC1 blobs per subscriber, and validates Watchers + Boosts", async () => {
    const now = Math.floor(Date.now() / 1000);
    const tokA = mintEntitlementToken(TEST_SEED_HEX, { sub: "user_a", iat: now, exp: now + 3600 });
    const tokB = mintEntitlementToken(TEST_SEED_HEX, { sub: "user_b", iat: now, exp: now + 3600 });

    // Unauthenticated rejected.
    const unauth = await fetch(`${baseUrl}/api/v1/sync/blob`);
    assert.equal(unauth.status, 401);

    // Invalid blob magic rejected.
    const badMagic = await fetch(`${baseUrl}/api/v1/sync/blob`, {
      method: "PUT",
      headers: { authorization: `Bearer ${tokA}` },
      body: Buffer.from("NOTMAGIC"),
    });
    assert.equal(badMagic.status, 400);

    // Valid encrypted blob stored and isolated per user.
    const cipherBlob = Buffer.concat([Buffer.from("FLUXSYNC1", "ascii"), Buffer.from("salt+ciphertext")]);
    const putOk = await fetch(`${baseUrl}/api/v1/sync/blob`, {
      method: "PUT",
      headers: { authorization: `Bearer ${tokA}` },
      body: cipherBlob,
    });
    assert.equal(putOk.status, 204);

    const getA = await fetch(`${baseUrl}/api/v1/sync/blob`, {
      headers: { authorization: `Bearer ${tokA}` },
    });
    assert.equal(getA.status, 200);
    assert.deepEqual(Buffer.from(await getA.arrayBuffer()), cipherBlob);

    const getB = await fetch(`${baseUrl}/api/v1/sync/blob`, {
      headers: { authorization: `Bearer ${tokB}` },
    });
    assert.equal(getB.status, 404);

    // Watchers SSRF guard rejects private LAN / Tailscale targets.
    const badWatch = await fetch(`${baseUrl}/api/v1/watchers`, {
      method: "PUT",
      headers: { authorization: `Bearer ${tokA}`, "content-type": "application/json" },
      body: JSON.stringify([{ id: 1, url: "https://100.64.0.10/secret", title: "x", selector: null, interval_secs: 900, notify_mode: "semantic" }]),
    });
    assert.equal(badWatch.status, 400);

    const goodWatch = await fetch(`${baseUrl}/api/v1/watchers`, {
      method: "PUT",
      headers: { authorization: `Bearer ${tokA}`, "content-type": "application/json" },
      body: JSON.stringify([{ id: 1, url: "https://example.org/pricing", title: "Pricing", selector: "main", interval_secs: 3600, notify_mode: "semantic" }]),
    });
    assert.equal(goodWatch.status, 200);

    const manifest = await fetch(`${baseUrl}/api/v1/boosts/manifest`).then((r) => r.json());
    assert.equal(manifest.version, 1);
    assert.ok(manifest.packs.length >= 4);
  });

  it("claims a 1-year free launch pass without a card, idempotently re-issues, and enforces expiry/disable", async () => {
    const bad = await fetch(`${baseUrl}/api/v1/promo/claim-free-year`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "not-an-email" }),
    });
    assert.equal(bad.status, 400);

    const claim1Resp = await fetch(`${baseUrl}/api/v1/promo/claim-free-year`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "Launch.User@Example.Test" }),
    });
    assert.equal(claim1Resp.status, 200);
    const claim1 = await claim1Resp.json();
    assert.equal(claim1.status, "activated");
    assert.equal(claim1.plan, "launch-year");
    assert.equal(claim1.already_claimed, false);
    assert.ok(claim1.token.startsWith("hadron1."));

    const verified = verifyEntitlementToken(claim1.token, pubkeyHex);
    assert.equal(verified.payload.sub, "launch.user@example.test");
    assert.equal(verified.payload.plan, "launch-year");
    assert.equal(verified.payload.exp, claim1.expires_at);

    // Second claim returns same expiry idempotently.
    const claim2Resp = await fetch(`${baseUrl}/api/v1/promo/claim-free-year`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "launch.user@example.test" }),
    });
    assert.equal(claim2Resp.status, 200);
    const claim2 = await claim2Resp.json();
    assert.equal(claim2.already_claimed, true);
    assert.equal(claim2.expires_at, claim1.expires_at);

    // Unlocks sync & refresh, and gives clear 400 on billing portal.
    const refResp = await fetch(`${baseUrl}/api/v1/license/refresh`, {
      method: "POST",
      headers: { authorization: `Bearer ${claim1.token}` },
    });
    assert.equal(refResp.status, 200);

    const portalResp = await fetch(`${baseUrl}/api/v1/billing/portal`, {
      method: "POST",
      headers: { authorization: `Bearer ${claim1.token}` },
    });
    assert.equal(portalResp.status, 400);

    // Expired launch pass rejects claim (409) and refresh (403).
    const pastEnd = Math.floor(Date.now() / 1000) - 60;
    await store.saveSubscription({
      sub: "expired.launch@example.test",
      email: "expired.launch@example.test",
      provider: "launch_promo",
      interval: "launch_year",
      status: "active",
      currentPeriodEnd: pastEnd,
      updatedAt: pastEnd,
    });
    const expClaim = await fetch(`${baseUrl}/api/v1/promo/claim-free-year`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "expired.launch@example.test" }),
    });
    assert.equal(expClaim.status, 409);

    const expTok = mintEntitlementToken(TEST_SEED_HEX, {
      sub: "expired.launch@example.test",
      plan: "launch-year",
      iat: pastEnd - 100,
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    const expRefresh = await fetch(`${baseUrl}/api/v1/license/refresh`, {
      method: "POST",
      headers: { authorization: `Bearer ${expTok}` },
    });
    assert.equal(expRefresh.status, 403);

    // Disabled promo returns 403.
    const disabledServer = http.createServer(
      createApiHandler({
        store: new MemoryStore(),
        ed25519PrivateKey: TEST_SEED_HEX,
        billing: { publicBaseUrl: "https://hadron-browser.web.app" },
        launchPromo: { enabled: false, durationDays: 365, offerEndsAt: 1827792000 },
      }),
    );
    await new Promise((resolve) => disabledServer.listen(0, "127.0.0.1", resolve));
    const dAddr = disabledServer.address();
    try {
      const disResp = await fetch(`http://127.0.0.1:${dAddr.port}/api/v1/promo/claim-free-year`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "new@example.test" }),
      });
      assert.equal(disResp.status, 403);
    } finally {
      await new Promise((resolve) => disabledServer.close(resolve));
    }
  });
});
