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

  before(async () => {
    store = new MemoryStore();

    const mockFetch = async (url, init) => {
      const u = String(url);
      if (u.includes("api.stripe.com/v1/checkout/sessions")) {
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
    assert.equal(j.pubkey_hex, pubkeyHex);
    assert.equal(j.providers.stripe, true);
    assert.equal(j.providers.paypal, true);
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
});
