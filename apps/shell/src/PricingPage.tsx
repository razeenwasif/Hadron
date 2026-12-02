/**
 * hadron://pricing — Hadron+ Plans, Owner Admin Privileges & Checkout Preview UI.
 *
 * Loaded lazily via InternalPage.tsx so the pricing view and its CSS add zero
 * bytes to chrome-js-gzip or entry-css-gzip at startup. Payment backend wiring
 * is intentionally deferred; checkout runs in local UI preview mode.
 */
import { invoke } from "@tauri-apps/api/core";
import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount, type Component } from "solid-js";
import { Portal } from "solid-js/web";
import type {
  CheckoutClaimResult,
  CheckoutSessionInfo,
  CloudHealth,
  LicenseStatus,
} from "./bindings.gen";
import { PRICING_URL, SETTINGS_URL } from "./ipc";
import { titleInternalTab } from "./store";
import "./PricingPage.css";

type TierId = "core" | "plus";
type BillingInterval = "monthly" | "annual";
type PayMethod = "card" | "apple" | "google" | "link";

const PAY_METHOD_LABELS: Record<PayMethod, string> = {
  card: "Card",
  apple: "Apple Pay",
  google: "Google Pay",
  link: "Link",
};

interface TierDef {
  id: TierId;
  name: string;
  badge: string;
  featured?: boolean;
  monthly: number;
  annualMonthly: number;
  annualTotal: number;
  description: string;
  cta: string;
  features: string[];
}

const PLUS_TIER: TierDef = {
  id: "plus",
  name: "Hadron+",
  badge: "Most Popular",
  featured: true,
  monthly: 5,
  annualMonthly: 3.75,
  annualTotal: 45,
  description:
    "Server-backed cloud convenience layer: encrypted multi-device sync, priority privacy relay, email masks & managed AI.",
  cta: "Upgrade to Hadron+ →",
  features: [
    "Everything in Hadron Core",
    "Zero-knowledge E2E Cloud Sync (Desktop + iOS)",
    "Universal Continuity Relay & Priority WireGuard/MASQUE Privacy Relay",
    "1-Click @hadron.id Masked Email Aliases in forms & Vault",
    "Cloud Page-Watchers, Shared Boost Packs & Curated Live Boosts CDN",
    "Shared Context Workspaces & Tachyon/Neutron team presets",
    "Managed Fast Cloud AI gateway & Ad-Free Search",
  ],
};

const TIERS: TierDef[] = [
  {
    id: "core",
    name: "Hadron Core",
    badge: "MPL-2.0",
    monthly: 0,
    annualMonthly: 0,
    annualTotal: 0,
    description:
      "Full native Rust multi-webview browser, isolation engine, local workspaces, and BYOK AI forever.",
    cta: "Included Open Source",
    features: [
      "Isolated content worlds & Adaptive JIT Lockdown",
      "Non-MITM DoH proxy, CNAME uncloaking & LAN Shield",
      "Ephemeral Burner Tabs, Hardened Tor & WebRTC guard",
      "Tachyon Mux, Neutron Files/SFTP & Context Workspaces",
      "Local Living Memory KB, Vault, Passkeys & Folder Sync",
      "BYOK AI (Baryon / Ollama / Claude / Gemini / OpenAI)",
    ],
  },
  PLUS_TIER,
];

const MATRIX_ROWS: [string, string, string][] = [
  ["Rust Multi-Webview Engine & JIT Lockdown", "Included", "Included"],
  ["DoH / CNAME Uncloaking / LAN Shield", "Included", "Included"],
  ["BYOK AI, Tachyon Mux & Neutron SFTP", "Included", "Included"],
  ["Zero-Knowledge Cloud Sync & Continuity Relay", "—", "Included"],
  ["Priority WireGuard/MASQUE Workspace Relay", "—", "Included"],
  ["@hadron.id Masked Email Aliases", "—", "Included"],
  ["Cloud Watchers, Shared Boosts & Team Presets", "—", "Included"],
  ["Managed Fast AI & Ad-Free Search", "—", "Included"],
];

function formatExpiryDate(unixSecs: number | null | undefined): string {
  if (!unixSecs) return "";
  try {
    return new Date(unixSecs * 1000).toLocaleDateString(undefined, {
      month: "short",
      day: "numeric",
      year: "numeric",
    });
  } catch {
    return "";
  }
}

const INITIAL_LICENSE: LicenseStatus = {
  tier: "core",
  active: false,
  is_admin: false,
  account_email: null,
  in_grace: false,
  subject: null,
  expires_at: null,
  features: [],
  plus_build: false,
};

function formatCurrency(value: number): string {
  return Number.isInteger(value) ? `$${value}` : `$${value.toFixed(2)}`;
}

function formatCardDigits(raw: string): string {
  const digits = raw.replace(/\D/g, "").slice(0, 16);
  return digits.replace(/(\d{4})(?=\d)/g, "$1 ");
}

function formatExpiryDigits(raw: string): string {
  const digits = raw.replace(/\D/g, "").slice(0, 4);
  if (digits.length <= 2) return digits;
  return `${digits.slice(0, 2)} / ${digits.slice(2)}`;
}

const PricingPage: Component<{ onNavigate: (url: string) => void }> = (props) => {
  const [license, setLicense] = createSignal<LicenseStatus>(INITIAL_LICENSE);
  const [billing, setBilling] = createSignal<BillingInterval>("annual");
  const [selectedTier, setSelectedTier] = createSignal<TierId>("plus");
  const [checkoutOpen, setCheckoutOpen] = createSignal(false);
  const [payMethod, setPayMethod] = createSignal<PayMethod>("card");
  const [promoCode, setPromoCode] = createSignal("");
  const [promoApplied, setPromoApplied] = createSignal(false);
  const [billingEmail, setBillingEmail] = createSignal("");
  const [cardName, setCardName] = createSignal("");
  const [cardNumber, setCardNumber] = createSignal("");
  const [cardExpiry, setCardExpiry] = createSignal("");
  const [cardCvc, setCardCvc] = createSignal("");
  const [country, setCountry] = createSignal("AU");
  const [checkoutMsg, setCheckoutMsg] = createSignal<{ text: string; error: boolean } | null>(null);
  const [accountInput, setAccountInput] = createSignal("");
  const [accountMsg, setAccountMsg] = createSignal("");
  const [cloudHealth, setCloudHealth] = createSignal<CloudHealth | null>(null);
  const [pendingSession, setPendingSession] = createSignal<CheckoutSessionInfo | null>(null);
  const [busyCheckout, setBusyCheckout] = createSignal(false);
  const [promoClaimEmail, setPromoClaimEmail] = createSignal("");
  const [promoBusy, setPromoBusy] = createSignal(false);
  const [promoStatusMsg, setPromoStatusMsg] = createSignal<{ text: string; error: boolean } | null>(
    null,
  );
  let promoInputRef: HTMLInputElement | undefined;
  let pollTimer: ReturnType<typeof setInterval> | undefined;

  const stopCheckoutPoll = () => {
    if (pollTimer !== undefined) {
      clearInterval(pollTimer);
      pollTimer = undefined;
    }
  };

  const syncFromLicense = (st: LicenseStatus) => {
    setLicense(st);
    const email = st.account_email ?? "";
    setAccountInput(email);
    if (email && !billingEmail().trim()) {
      setBillingEmail(email);
    }
    if (email && !promoClaimEmail().trim()) {
      setPromoClaimEmail(email);
    }
  };

  const checkPendingSession = (sessionId: string) => {
    void invoke<CheckoutClaimResult>("license_claim_checkout", { sessionId })
      .then((res) => {
        if (res.status === "completed" && res.license) {
          stopCheckoutPoll();
          setPendingSession(null);
          syncFromLicense(res.license);
          setCheckoutMsg({
            text: "Payment confirmed — Hadron+ is now activated on this device.",
            error: false,
          });
        } else if (res.status === "expired") {
          stopCheckoutPoll();
          setPendingSession(null);
          setCheckoutMsg({
            text: "Checkout session expired before payment completed.",
            error: true,
          });
        }
      })
      .catch(() => {});
  };

  onMount(() => {
    titleInternalTab(PRICING_URL, "Hadron+ Pricing");
    void invoke<LicenseStatus>("license_status")
      .then(syncFromLicense)
      .catch(() => {});
    void invoke<CloudHealth>("license_cloud_health")
      .then(setCloudHealth)
      .catch(() => {});

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && checkoutOpen()) {
        stopCheckoutPoll();
        setCheckoutOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    onCleanup(() => {
      stopCheckoutPoll();
      window.removeEventListener("keydown", onKeyDown);
    });
  });

  createEffect(() => {
    const email = license().account_email;
    if (email && !billingEmail().trim()) {
      setBillingEmail(email);
    }
    if (email && !promoClaimEmail().trim()) {
      setPromoClaimEmail(email);
    }
  });

  const activeTierObj = createMemo<TierDef>(
    () => TIERS.find((t) => t.id === selectedTier()) ?? PLUS_TIER,
  );

  const orderTotals = createMemo(() => {
    const tier = activeTierObj();
    const isAnnual = billing() === "annual";
    const unitMonthly = isAnnual ? tier.annualMonthly : tier.monthly;
    const rawTotal = isAnnual ? tier.annualTotal : tier.monthly;
    const discount = promoApplied() ? Number((rawTotal * 0.2).toFixed(2)) : 0;
    const total = Math.max(0, Number((rawTotal - discount).toFixed(2)));
    return {
      unitMonthly,
      discount,
      total,
      periodLabel: isAnnual ? "/year" : "/month",
    };
  });

  const badgeText = createMemo(() => {
    const st = license();
    if (st.is_admin) return `Admin · ${st.account_email ?? "Owner"}`;
    if (st.active && st.tier === "launch-year") {
      const exp = formatExpiryDate(st.expires_at);
      return exp ? `Free Year · ends ${exp}` : "Hadron+ · Free Year";
    }
    if (st.active) return `Hadron+ · ${st.tier}`;
    return "Hadron Core · Free";
  });

  const openCheckout = (tierId: TierId) => {
    if (tierId === "core") return;
    stopCheckoutPoll();
    setPendingSession(null);
    setSelectedTier(tierId);
    setCheckoutMsg(null);
    if (!billingEmail().trim() && license().account_email) {
      setBillingEmail(license().account_email ?? "");
    }
    setCheckoutOpen(true);
  };

  const selectedProvider = () => "stripe";
  const liveProviderReady = () => Boolean(cloudHealth()?.online && cloudHealth()?.stripe);
  const freeYearAvailable = () => {
    const h = cloudHealth();
    return h ? h.free_year_promo : true;
  };

  const claimFreeYear = (rawEmail: string) => {
    const email = rawEmail.trim();
    if (!email || !email.includes("@")) {
      setPromoStatusMsg({ text: "Enter a valid email address to claim your free year.", error: true });
      promoInputRef?.focus();
      return;
    }
    setPromoBusy(true);
    setPromoStatusMsg(null);
    void invoke<LicenseStatus>("license_claim_free_year", { email })
      .then((st) => {
        syncFromLicense(st);
        const exp = formatExpiryDate(st.expires_at);
        setPromoStatusMsg({
          text: exp
            ? `Hadron+ unlocked free until ${exp} — saved to Keychain.`
            : "Hadron+ 1-Year Free Launch Pass activated and saved to Keychain.",
          error: false,
        });
      })
      .catch((err) => {
        setPromoStatusMsg({ text: String(err), error: true });
      })
      .finally(() => setPromoBusy(false));
  };

  const handleSaveAccount = (e: Event) => {
    e.preventDefault();
    setAccountMsg("");
    void invoke<LicenseStatus>("license_set_account_email", { email: accountInput().trim() })
      .then((st) => {
        syncFromLicense(st);
        setAccountMsg(
          st.is_admin
            ? "Owner admin privileges active — all Hadron+ features unlocked."
            : st.account_email
              ? `Saved billing account ${st.account_email}.`
              : "Cleared account email.",
        );
      })
      .catch((err) => setAccountMsg(String(err)));
  };

  const handleCheckoutSubmit = (e: Event) => {
    e.preventDefault();
    const email = billingEmail().trim();
    if (!email || !email.includes("@")) {
      setCheckoutMsg({ text: "Enter a valid billing email address.", error: true });
      return;
    }

    if (liveProviderReady()) {
      setBusyCheckout(true);
      setCheckoutMsg(null);
      void invoke<CheckoutSessionInfo>("license_start_checkout", {
        email,
        interval: billing(),
        provider: selectedProvider(),
        promoCode: promoCode().trim() || null,
      })
        .then((res) => {
          if (res.mode === "live" && res.checkout_url) {
            setPendingSession(res);
            props.onNavigate(res.checkout_url);
            setCheckoutMsg({
              text: "Hosted checkout opened. Complete payment there — Hadron activates automatically when done.",
              error: false,
            });
            stopCheckoutPoll();
            let polls = 0;
            pollTimer = setInterval(() => {
              polls += 1;
              if (polls > 75) {
                stopCheckoutPoll();
                return;
              }
              checkPendingSession(res.session_id);
            }, 4000);
          } else {
            const methodLabel = PAY_METHOD_LABELS[payMethod()];
            setCheckoutMsg({
              text: `Checkout preview (${methodLabel}) — provider keys are not configured on ${cloudHealth()?.base_url ?? "cloud"} yet. No charge was made.`,
              error: false,
            });
          }
        })
        .catch((err) => setCheckoutMsg({ text: String(err), error: true }))
        .finally(() => setBusyCheckout(false));
      return;
    }

    if (payMethod() === "card") {
      if (!cardName().trim()) {
        setCheckoutMsg({ text: "Enter the cardholder name for UI preview.", error: true });
        return;
      }
      const digits = cardNumber().replace(/\D/g, "");
      if (digits.length < 12) {
        setCheckoutMsg({
          text: "Enter at least 12 card digits (preview validation only — no charge made).",
          error: true,
        });
        return;
      }
    }
    const methodLabel = PAY_METHOD_LABELS[payMethod()];
    setCheckoutMsg({
      text: `Checkout UI preview complete (${methodLabel}) — backend not deployed yet. No charge was made.`,
      error: false,
    });
  };

  return (
    <div class="hp-page">
      <header class="hp-topbar">
        <div class="hp-brand">
          <strong>Hadron+ Plans &amp; Billing</strong>
          <span
            classList={{
              "hp-plan-badge": true,
              "is-admin": license().is_admin,
              "is-plus": license().active && !license().is_admin,
            }}
          >
            {badgeText()}
          </span>
        </div>

        <div class="hp-top-actions">
          <Show when={license().active && !license().is_admin}>
            <button
              type="button"
              class="hp-ghost-btn"
              onClick={() => {
                void invoke<LicenseStatus>("license_refresh")
                  .then((st) => {
                    syncFromLicense(st);
                    setAccountMsg("License token refreshed.");
                  })
                  .catch((err) => setAccountMsg(String(err)));
              }}
            >
              Refresh License
            </button>
            <Show when={license().tier !== "launch-year"}>
              <button
                type="button"
                class="hp-ghost-btn"
                onClick={() => {
                  void invoke<string>("license_billing_portal")
                    .then((url) => props.onNavigate(url))
                    .catch((err) => setAccountMsg(String(err)));
                }}
              >
                Manage Billing
              </button>
            </Show>
          </Show>
          <div class="hp-billing-toggle" role="group" aria-label="Billing interval">
            <button
              type="button"
              classList={{ "is-on": billing() === "monthly" }}
              onClick={() => setBilling("monthly")}
            >
              Monthly
            </button>
            <button
              type="button"
              classList={{ "is-on": billing() === "annual" }}
              onClick={() => setBilling("annual")}
            >
              Annual <em>-25%</em>
            </button>
          </div>
          <button
            type="button"
            class="hp-ghost-btn"
            onClick={() => props.onNavigate(SETTINGS_URL)}
          >
            ← Settings
          </button>
        </div>
      </header>

      <main class="hp-wrap">
        <section class="hp-hero">
          <span class="hp-kicker">OPEN CORE · FREE FOR 1 YEAR AT LAUNCH</span>
          <h1>Choose the Hadron workspace built for your flow</h1>
          <p>
            Every security boundary, privacy shield, local workspace, and BYOK AI tool stays free
            and open source under MPL-2.0. Claim Hadron+ free for 1 year with zero card required.
          </p>
        </section>

        <Show when={license().active && !license().is_admin}>
          <section class="hp-admin-banner" role="status">
            <div>
              <strong>
                {license().tier === "launch-year"
                  ? "Hadron+ 1-Year Free Launch Pass Active"
                  : `Hadron+ Active (${license().tier})`}
              </strong>
              <p>
                {license().subject ? `Activated for ${license().subject}` : "Activated on this device"}
                {formatExpiryDate(license().expires_at)
                  ? ` · Valid until ${formatExpiryDate(license().expires_at)}.`
                  : "."}
              </p>
            </div>
            <Show when={liveProviderReady()}>
              <button
                type="button"
                class="hp-ghost-btn"
                onClick={() => openCheckout("plus")}
              >
                Switch to Stripe Billing
              </button>
            </Show>
          </section>
        </Show>

        <Show when={(!license().active || license().is_admin) && freeYearAvailable()}>
          <section class="hp-promo-card" aria-label="Launch offer">
            <div class="hp-promo-head">
              <div>
                <span class="hp-promo-kicker">$0 FOR 12 MONTHS · NO CREDIT CARD REQUIRED</span>
                <h2>Everything in Hadron+ is free for your first year</h2>
                <p>
                  Enter your email to mint a signed 365-day Ed25519 entitlement pass immediately.
                  Stripe handles optional renewals after year 1 — nothing auto-charges.
                </p>
              </div>
            </div>
            <form
              class="hp-promo-form"
              onSubmit={(e) => {
                e.preventDefault();
                claimFreeYear(promoClaimEmail());
              }}
            >
              <input
                ref={promoInputRef}
                type="email"
                class="hp-input"
                required
                aria-label="Email for 1-year free Hadron+ pass"
                placeholder="you@domain.com"
                value={promoClaimEmail()}
                onInput={(e) => setPromoClaimEmail(e.currentTarget.value)}
              />
              <button type="submit" class="hp-promo-btn" disabled={promoBusy()}>
                {promoBusy() ? "Activating Free Year…" : "Claim 1 Year Free →"}
              </button>
            </form>
            <Show when={promoStatusMsg()}>
              {(msg) => (
                <div
                  classList={{ "hp-checkout-status": true, "is-error": msg().error }}
                  role="status"
                >
                  {msg().text}
                </div>
              )}
            </Show>
          </section>
        </Show>

        <Show when={license().is_admin}>
          <section class="hp-admin-banner" role="status">
            <div>
              <strong>Admin Privileges Active ({license().account_email})</strong>
              <p>
                Your Google account has owner-level admin access with all Hadron+ suites unlocked.
                Checkout below runs in UI preview mode until payments are wired.
              </p>
            </div>
            <button
              type="button"
              class="hp-ghost-btn"
              onClick={() => openCheckout("plus")}
            >
              Preview Checkout UI
            </button>
          </section>
        </Show>

        <section class="hp-account-bar" aria-label="Google billing account">
          <div class="hp-account-meta">
            <strong>Google Account &amp; Entitlement Identity</strong>
            <span>
              {accountMsg() ||
                (license().is_admin
                  ? "Matched owner Google account — billing bypass & all Hadron+ capabilities enabled."
                  : "Link your Google email for billing, cloud continuity, or owner admin privileges.")}
            </span>
          </div>
          <form class="hp-account-form" onSubmit={handleSaveAccount}>
            <input
              type="email"
              class="hp-input"
              aria-label="Google account email"
              placeholder="you@gmail.com"
              value={accountInput()}
              onInput={(e) => setAccountInput(e.currentTarget.value)}
            />
            <button type="submit" class="hp-ghost-btn">
              Save
            </button>
          </form>
        </section>

        <section class="hp-tiers" aria-label="Hadron plans">
          <For each={TIERS}>
            {(tier) => {
              const unit = () => (billing() === "annual" ? tier.annualMonthly : tier.monthly);
              const isCurrent = () =>
                (tier.id === "core" && !license().active) ||
                (tier.id === "plus" && (license().is_admin || license().active));
              const showPromoZero = () => tier.id === "plus" && freeYearAvailable() && !license().active;
              const pillLabel = () => {
                if (tier.id === "plus" && license().is_admin) return "Admin Unlocked";
                if (tier.id === "plus" && license().active && license().tier === "launch-year") {
                  return "Free Year Active";
                }
                if (isCurrent()) return "Current Plan";
                if (tier.id === "plus" && freeYearAvailable()) return "Free for 1 Year";
                return tier.badge;
              };
              const ctaText = () => {
                if (tier.id === "core") return tier.cta;
                if (license().is_admin) return `Preview ${tier.name} Checkout →`;
                if (license().active) return "Manage / Extend with Stripe →";
                if (freeYearAvailable()) return "Claim 1 Year Free →";
                return tier.cta;
              };

              return (
                <article classList={{ "hp-tier": true, "is-featured": !!tier.featured }}>
                  <div class="hp-tier-head">
                    <span class="hp-tier-name">{tier.name}</span>
                    <span
                      classList={{
                        "hp-tier-pill": true,
                        "is-admin": tier.id === "plus" && license().is_admin,
                      }}
                    >
                      {pillLabel()}
                    </span>
                  </div>

                  <div class="hp-price-row">
                    <strong>{showPromoZero() ? "$0" : formatCurrency(unit())}</strong>
                    <span>
                      {unit() === 0
                        ? "forever · MPL-2.0"
                        : showPromoZero()
                          ? (
                            <>
                              for year 1 · no card
                              <span class="hp-price-was">
                                {billing() === "annual"
                                  ? `${formatCurrency(unit())}/mo`
                                  : `${formatCurrency(unit())}/mo`}
                              </span>
                            </>
                          )
                          : billing() === "annual"
                            ? `/ mo · billed $${tier.annualTotal}/yr`
                            : "/ month"}
                    </span>
                  </div>

                  <p class="hp-tier-desc">{tier.description}</p>

                  <ul class="hp-features">
                    <For each={tier.features}>{(feat) => <li>{feat}</li>}</For>
                  </ul>

                  <button
                    type="button"
                    classList={{ "hp-tier-btn": true, "is-primary": !!tier.featured }}
                    disabled={tier.id === "core"}
                    onClick={() => {
                      if (tier.id === "plus" && !license().active && !license().is_admin && freeYearAvailable()) {
                        const targetEmail = (promoClaimEmail() || license().account_email || "").trim();
                        if (targetEmail && targetEmail.includes("@")) {
                          claimFreeYear(targetEmail);
                        } else {
                          promoInputRef?.scrollIntoView({ behavior: "smooth", block: "center" });
                          promoInputRef?.focus();
                        }
                        return;
                      }
                      openCheckout(tier.id);
                    }}
                  >
                    {ctaText()}
                  </button>
                  <Show when={tier.id === "plus" && !license().active && !license().is_admin && (liveProviderReady() || !freeYearAvailable())}>
                    <button
                      type="button"
                      class="hp-tier-sub-btn"
                      onClick={() => openCheckout("plus")}
                    >
                      Pay / Subscribe with Stripe
                    </button>
                  </Show>
                </article>
              );
            }}
          </For>
        </section>

        <section class="hp-matrix-card" aria-label="Capability comparison">
          <div class="hp-matrix-head">
            <span>Capability Comparison</span>
            <span style={{ color: "var(--hp-dim)", "font-weight": 400, "font-size": "12px" }}>
              Core local features never paywalled
            </span>
          </div>
          <div class="hp-matrix-scroll">
            <table class="hp-matrix">
              <thead>
                <tr>
                  <th>Capability</th>
                  <th>Hadron Core</th>
                  <th>Hadron+</th>
                </tr>
              </thead>
              <tbody>
                <For each={MATRIX_ROWS}>
                  {(row) => (
                    <tr>
                      <td>{row[0]}</td>
                      <td class={row[1] === "—" ? "hp-cell-no" : "hp-cell-yes"}>{row[1]}</td>
                      <td class={row[2] === "—" ? "hp-cell-no" : "hp-cell-yes"}>{row[2]}</td>
                    </tr>
                  )}
                </For>
              </tbody>
            </table>
          </div>
        </section>
      </main>

      <Portal>
        <Show when={checkoutOpen()}>
          <div
            class="hp-modal-backdrop"
            onClick={(e) => {
              if (e.target === e.currentTarget) setCheckoutOpen(false);
            }}
          >
          <div
            class="hp-checkout-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="hp-checkout-title"
          >
            <div class="hp-checkout-top">
              <div>
                <h2 id="hp-checkout-title">Checkout · {activeTierObj().name}</h2>
                <p>
                  {liveProviderReady()
                    ? `Live billing connected (${cloudHealth()?.base_url})`
                    : cloudHealth()?.online
                      ? "Cloud online — provider keys pending configuration (UI preview)."
                      : "Preview Mode — cloud backend not deployed yet."}
                </p>
              </div>
              <button
                type="button"
                class="hp-ghost-btn"
                onClick={() => {
                  stopCheckoutPoll();
                  setCheckoutOpen(false);
                }}
              >
                Close
              </button>
            </div>

            <div class="hp-checkout-grid">
              <div class="hp-summary-box">
                <strong style={{ "font-size": "13.5px" }}>Order Summary</strong>

                <div class="hp-summary-line">
                  <span>Plan</span>
                  <strong>
                    {activeTierObj().name} ({billing()})
                  </strong>
                </div>

                <div class="hp-summary-line">
                  <span>Rate</span>
                  <span>{formatCurrency(orderTotals().unitMonthly)}/mo</span>
                </div>

                <div class="hp-promo-row">
                  <input
                    type="text"
                    class="hp-input"
                    aria-label="Promo code"
                    placeholder="Promo code (e.g. FOUNDER20)"
                    value={promoCode()}
                    onInput={(e) => setPromoCode(e.currentTarget.value)}
                  />
                  <button
                    type="button"
                    class="hp-ghost-btn"
                    onClick={() => {
                      if (promoApplied()) {
                        setPromoApplied(false);
                        setPromoCode("");
                      } else if (promoCode().trim()) {
                        setPromoApplied(true);
                      }
                    }}
                  >
                    {promoApplied() ? "Remove (-20%)" : "Apply"}
                  </button>
                </div>

                <Show when={promoApplied()}>
                  <div class="hp-summary-line" style={{ color: "var(--hp-emerald)" }}>
                    <span>Promo discount (20%)</span>
                    <span>−{formatCurrency(orderTotals().discount)}</span>
                  </div>
                </Show>

                <div class="hp-summary-line hp-summary-total">
                  <span>Total due today</span>
                  <span>
                    {formatCurrency(orderTotals().total)}
                    {orderTotals().periodLabel}
                  </span>
                </div>
              </div>

              <form class="hp-pay-box" onSubmit={handleCheckoutSubmit}>
                <div class="hp-pay-tabs" role="tablist" aria-label="Payment method">
                  <For each={["card", "apple", "google", "link"] as PayMethod[]}>
                    {(method) => (
                      <button
                        type="button"
                        role="tab"
                        aria-selected={payMethod() === method}
                        classList={{ "is-on": payMethod() === method }}
                        onClick={() => setPayMethod(method)}
                      >
                        {PAY_METHOD_LABELS[method]}
                      </button>
                    )}
                  </For>
                </div>

                <label class="hp-field">
                  Billing email
                  <input
                    type="email"
                    class="hp-input"
                    required
                    placeholder="you@domain.com"
                    value={billingEmail()}
                    onInput={(e) => setBillingEmail(e.currentTarget.value)}
                  />
                </label>

                <Show
                  when={payMethod() === "card" && !liveProviderReady()}
                  fallback={
                    <p style={{ margin: "6px 0", "font-size": "12.5px", color: "var(--hp-dim)", "line-height": 1.45 }}>
                      {liveProviderReady()
                        ? "Stripe hosted Checkout supports Card, Apple Pay, Google Pay, and Link with zero card data stored on Hadron."
                        : payMethod() === "apple"
                          ? "Apple Pay express sheet will authorize payment once live Stripe billing keys are configured."
                          : payMethod() === "google"
                            ? "Google Pay express checkout will open your saved Google Wallet once live Stripe billing keys are configured."
                            : "Link 1-click checkout will authenticate your saved billing profile once live Stripe billing keys are configured."}
                    </p>
                  }
                >
                  <label class="hp-field">
                    Cardholder name
                    <input
                      type="text"
                      class="hp-input"
                      required
                      placeholder="Alex Rivera"
                      value={cardName()}
                      onInput={(e) => setCardName(e.currentTarget.value)}
                    />
                  </label>

                  <label class="hp-field">
                    Card number
                    <input
                      type="text"
                      class="hp-input"
                      inputMode="numeric"
                      maxLength={19}
                      placeholder="4242 4242 4242 4242"
                      value={cardNumber()}
                      onInput={(e) => {
                        const formatted = formatCardDigits(e.currentTarget.value);
                        e.currentTarget.value = formatted;
                        setCardNumber(formatted);
                      }}
                    />
                  </label>

                  <div class="hp-field-row">
                    <label class="hp-field">
                      Expiry
                      <input
                        type="text"
                        class="hp-input"
                        maxLength={7}
                        placeholder="12 / 29"
                        value={cardExpiry()}
                        onInput={(e) => {
                          const formatted = formatExpiryDigits(e.currentTarget.value);
                          e.currentTarget.value = formatted;
                          setCardExpiry(formatted);
                        }}
                      />
                    </label>
                    <label class="hp-field">
                      CVC
                      <input
                        type="text"
                        class="hp-input"
                        inputMode="numeric"
                        maxLength={4}
                        placeholder="424"
                        value={cardCvc()}
                        onInput={(e) => setCardCvc(e.currentTarget.value.replace(/\D/g, "").slice(0, 4))}
                      />
                    </label>
                  </div>
                </Show>

                <label class="hp-field">
                  Country / Region
                  <select
                    class="hp-select"
                    value={country()}
                    onChange={(e) => setCountry(e.currentTarget.value)}
                  >
                    <option value="AU">Australia</option>
                    <option value="US">United States</option>
                    <option value="GB">United Kingdom</option>
                    <option value="CA">Canada</option>
                  </select>
                </label>

                <Show when={checkoutMsg()}>
                  {(msg) => (
                    <div
                      classList={{ "hp-checkout-status": true, "is-error": msg().error }}
                      role="status"
                    >
                      {msg().text}
                    </div>
                  )}
                </Show>

                <Show when={pendingSession()}>
                  {(sess) => (
                    <div style={{ display: "flex", gap: "8px", "flex-wrap": "wrap" }}>
                      <button
                        type="button"
                        class="hp-ghost-btn"
                        onClick={() => checkPendingSession(sess().session_id)}
                      >
                        I&apos;ve completed payment — Activate
                      </button>
                      <Show when={sess().checkout_url}>
                        <button
                          type="button"
                          class="hp-ghost-btn"
                          onClick={() => props.onNavigate(sess().checkout_url)}
                        >
                          Re-open Checkout
                        </button>
                      </Show>
                    </div>
                  )}
                </Show>

                <button type="submit" class="hp-tier-btn is-primary" disabled={busyCheckout()}>
                  {busyCheckout()
                    ? "Starting Checkout…"
                    : liveProviderReady()
                      ? `Continue to ${PAY_METHOD_LABELS[payMethod()]} →`
                      : "Complete Checkout (Preview)"}
                </button>

                <button
                  type="button"
                  class="hp-link-inline"
                  onClick={() => {
                    setCheckoutOpen(false);
                    props.onNavigate(SETTINGS_URL);
                  }}
                >
                  Already have a hadron1 entitlement key? Activate in Settings
                </button>
              </form>
            </div>
          </div>
        </div>
        </Show>
      </Portal>
    </div>
  );
};

export default PricingPage;
