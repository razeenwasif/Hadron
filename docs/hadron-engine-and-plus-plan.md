# Hadron Browser Engine Hardening & Hadron+ Open-Core Implementation Plan

**Status:** Planned (`18` tracked steps across 3 phases in [steps.json](./status-plan/steps.json))  
**Repository:** Hadron (`crates/flux-core`, `crates/flux-filter`, `crates/flux-tachyon`, `crates/flux-neutron`, `crates/flux-vault`, `crates/flux-search`, `crates/flux-agent`, `apps/shell`)

---

## 0. Architecture & Monetization Principles

1. **Native Multi-Webview Engine (`crates/flux-core/src/webview.rs`):** Every browser tab runs as a platform child webview (`WKWebView` on macOS, `WebView2` on Windows, `WebKitGTK` on Linux) floating cleanly over the SolidJS chrome webview. Because Rust controls webview creation, navigation delegates, data stores, proxy routing, and injected scripts, Hadron can enforce security and isolation guarantees above what ordinary extension-based browsers can achieve.
2. **Performance Budgets (`scripts/perf-budget.mjs`):** All chrome UI additions must keep `chrome-js-gzip <= 48 KB`, `desktop-preloads-gzip <= 73 KB`, `default-desktop-boot-gzip <= 248 KB`, `entry-css-gzip <= 31 KB`, and release binary `<= 28 MB` via lazy dynamic imports and Rust feature/size discipline (`opt-level = "z"` for cold paths).
3. **Open-Core & Zero-Enshittification Pricing Philosophy:**
   - **Hadron Core (Free & Open Source — `MPL-2.0`):** 100% of the native Rust browser, Shields, Fingerprinting defense, DoH/LAN Shield, Adaptive JIT Lockdown, Burner Tabs, Tor tabs, Tachyon Mux, Neutron Files/SFTP, Context Workspaces, Local Living Memory KB, Passkeys, BYOK AI (`ollama` / `antigravity` / `claude` / `openai`), and local folder sync. Basic privacy, security, and local workflows are **never** paywalled.
   - **Hadron+ (\$4–\$5/month or \$45/year — Private Cloud & Commercial Repo):** Strictly server-backed infrastructure and managed conveniences that cannot run offline: zero-knowledge multi-device Cloud Sync (Desktop + iOS), Universal Continuity Relay, Per-Workspace Privacy Relay, 1-click `@hadron.id` Masked Email Aliases, Cloud Page-Watchers, Curated Live Boosts CDN, and optional managed fast AI/search credits. Even if the client binary is decompiled, backend services reject unauthorized requests without a server-verified subscription token.

---

## 0.5 Open-Core Repo & Trait Boundary Architecture

| Boundary | Visibility & License | Contents |
| :--- | :--- | :--- |
| **`hadron` (this repo)** | **Public GitHub (`MPL-2.0` code + private `TRADEMARK.md`)** | Full Hadron Core (`crates/flux-*`, `apps/shell`), Rust extension traits (`SyncTransport`, `RelayProvider`, `BoostRegistry`, `EntitlementVerifier`) with clean local/no-op defaults, `--features hadron-plus` (off by default). |
| **`hadron-plus` (private repo)** | **Private (`All Rights Reserved`)** | Cloud API services (E2E Sync, MASQUE/WireGuard Relay, `@hadron.id` Email Forwarder, Cloud Page-Watchers, Live Boosts CDN, Stripe billing + Ed25519 token minter) + optional `hadron-plus-client` crate linked only in official CI builds via `--features hadron-plus`. |

### Clean Public-Publish Guardrails (`open-core-split`)
- **MPL-2.0 + `TRADEMARK.md`:** Source code is MPL-2.0 (encouraging engine fixes back via file-level copyleft while allowing proprietary `--features hadron-plus` linkage); the **Hadron** name, logo, and signing identity remain reserved.
- **Zero Personal Data in Public History:** Export a squashed clean initial public cut (or audit git history) before publishing to remove local filesystem paths, personal server IPs/SSH fingerprints, `.claude/`, and `SANDBOX_LOG.md`.
- **Secrets in CI Only:** Signing certificates, notarization keys, Stripe keys, and relay secrets live only in CI secrets and the private `hadron-plus` repository.

---

## Phase A — Hadron Engine Security & Isolation (`hadron-security`)

### 1. `engine-content-world` — Isolated `WKContentWorld` / Execution Worlds for Injected Scripts
- **Effort:** `M` | **Dependencies:** None (foundational)
- **Files & Crates Touched:**
  - `crates/flux-core/src/webview.rs`
  - `crates/flux-core/src/dom.rs`
  - `crates/flux-core/src/vault.rs`
  - `crates/flux-core/src/fingerprint.rs`
  - `crates/flux-core/src/darkmode.rs`
  - `crates/flux-core/assets/{capture.js,cite.js,darkmode.js,fingerprint.js,restyle.js}`
- **Technical Design & Platform Notes:**
  - *Problem:* Today, injected scripts run in the page's default JavaScript world, exposing Hadron's `capture.js`, `cite.js`, `vault`, and `fluxtab` handlers to page prototype pollution (`Object.prototype`, `CustomEvent`, `Function.prototype.call` tampering) or payload spoofing.
  - *macOS (`WKWebView`):* Move all Hadron-internal scripts (`capture.js`, `vault`, `darkmode.js`, `cite.js`, `restyle.js`) into a private `WKContentWorld` (`[WKContentWorld worldWithName:@"hadron-internal"]` via `objc` in `webview.rs`). Keep `fingerprint.js` (which intentionally wraps page canvas/WebGL/Audio prototypes) in `.page` world, hardened by capturing immutable local references to originals inside an IIFE at `AtDocumentStart` before page scripts run.
  - *Windows (`WebView2`) & Linux (`WebKitGTK`):* On Linux use `webkit_user_script_new_for_world` (`"hadron-internal"`). On Windows `WebView2`, wrap internal helpers with frozen `Reflect`/`WeakMap` closures and per-injection unguessable nonces validated in `dom.rs` / `vault.rs`.
- **Build Checklist:**
  1. Refactor shared `AddScriptToExecuteOnDocumentCreated` / `WKUserScript` registration helper in `webview.rs` to accept `ExecutionWorld { PageHardened, HadronInternal }`.
  2. Stamp a per-tab cryptographic nonce into `hadron-internal` scripts and reject spoofed `plugin:fluxtab|*` messages missing the nonce.
  3. Route Vault autofill & Ax-tree inspection exclusively through the isolated world.
  4. Leave `capture.js`, `darkmode.js`, `cite.js`, and `vault` page-side DOM manipulation intact without breaking CSP-strict sites.
- **Performance Impact:** Zero startup JS change; eliminates extra global allocations in page world.
- **Verification Criteria:** Hostile test page overriding `window.addEventListener`, `JSON.stringify`, `Object.prototype`, and dispatching forged `fluxtab` events cannot tamper with DOM capture, Vault credential fill, or citation highlights.

### 2. `engine-adaptive-jit` — Adaptive JIT-Less Lockdown Mode for Untrusted Domains
- **Effort:** `M` | **Dependencies:** `engine-content-world`
- **Files & Crates Touched:**
  - `crates/flux-core/src/webview.rs`
  - `crates/flux-core/src/shields.rs`
  - `crates/flux-core/src/lib.rs`
  - `apps/shell/src/ShieldsPop.tsx`
  - `apps/shell/src/SettingsPage.tsx`
- **Technical Design & Platform Notes:**
  - *Problem:* Most browser engine RCEs exploit JIT compiler bugs in JavaScriptCore / V8.
  - *macOS (`WKWebView`):* Expose `WKPreferences` private/entitlement-gated JIT control or `_setJavaScriptRuntimeFlags` / `WKWebpagePreferences` Lockdown-equivalent toggle when creating per-tab webviews in `webview.rs` (plus `allowContentJavaScript` / WebAssembly disable policy in `Lockdown` profile).
  - *Windows (`WebView2`):* Pass `--js-flags=--jitless` on isolated lockdown browser process environment when launching `Lockdown`-tier profiles or untrusted external links.
  - *Adaptive Policy Tiering (`shields.rs`):*
    - `Trusted` (Pinned Web Apps, explicit allowlist like `figma.com`, `docs.google.com`, `localhost`): Full JIT + WASM.
    - `Balanced` (Default): Full JIT for typed/bookmarked domains; prompt or auto-lockdown on newly seen/untrusted domains opened from external apps.
    - `Lockdown` (Opt-in or per-site in Shields): JIT disabled + WebGL/WebGPU restricted + remote custom fonts blocked.
- **Build Checklist:**
  1. Add `EngineHardeningLevel { Standard, BalancedLockdown, StrictLockdown }` to `ShieldsState` persisted per-site.
  2. Surface a compact `Lockdown (JIT Off)` toggle inside `ShieldsPop.tsx`'s "More" drawer and Settings → Privacy.
  3. Reload the active tab into the matching webview process configuration on toggle.
- **Performance Impact:** Reduces JIT memory footprint per untrusted tab; zero bundle overhead (lazy in `ShieldsPop`).
- **Verification Criteria:** JIT-less test page / SpiderMonkey/Octane smoke shows expected interpreter execution on `StrictLockdown` sites while `Trusted` apps retain full frame rate.

### 3. `engine-rust-proxy` — Non-MITM Local Rust Filtering Proxy, DoH & LAN/Tailscale Shield
- **Effort:** `L` | **Dependencies:** None (reuses `crates/flux-filter` & `crates/flux-core/src/proxy.rs`)
- **Files & Crates Touched:**
  - New internal module `crates/flux-core/src/netproxy.rs` (or workspace crate `crates/flux-netproxy`)
  - `crates/flux-core/src/proxy.rs`
  - `crates/flux-core/src/shields.rs`
  - `crates/flux-core/src/trackers.rs`
  - `crates/flux-core/src/https.rs`
  - `crates/flux-core/src/webview.rs`
  - `crates/flux-core/src/settings` / `apps/shell/src/SettingsPage.tsx`
- **Technical Design & Platform Notes:**
  - *Architecture:* Run an in-process localhost HTTP/SOCKS5 CONNECT proxy on an ephemeral port (`127.0.0.1:<port>`) bound inside `flux-core` (`tokio`), wired into all tab webviews via `builder.proxy_url(...)`. **Never MITM TLS** — inspect only `CONNECT host:port`, SNI, HTTP plain upgrade requests, and DNS resolution!
  - *Encrypted DNS (DoH / DoQ):* Resolve hostnames inside the Rust proxy against configurable DoH providers (Cloudflare, Quad9, Mullvad, NextDNS, Custom) with an in-memory LRU cache (`5 min` respecting TTL) + CNAME chain inspection.
  - *CNAME-Uncloaking:* If `metrics.example.com` CNAME-resolves to a known tracker domain (`*.omtrdc.net`, `*.dnsdelegation.io`, etc.) in `flux-filter`, block `CONNECT` immediately and log to `trackers.rs` + `ShieldsPop` on macOS, Windows, and Linux identically!
  - *Private-Network / Tailscale Shield:* Distinguish origin classification (`public` vs `loopback/lan/tailscale`):
    - Block any `public` web page from opening connections to `127.0.0.0/8`, `::1`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `.local`, or `100.64.0.0/10` (Tailscale CGNAT!) unless the user clicks a 1-click permission banner (`Allow local network access for <origin>`). Protects local dev servers, Ollama (`:11434`), Tachyon daemon, and homelab nodes from CSRF/port-scanning.
  - *Strict HTTPS-Only Upgrades:* Intercept plain HTTP `GET`/`HEAD` requests at the proxy layer to issue `307` upgrade redirects on HTTPS-Only mode, achieving full cross-platform parity with Windows WebView2.
- **Build Checklist:**
  1. Build async `tokio` HTTP/CONNECT + SOCKS5 listener in `flux-netproxy` with zero-copy bidirectional splice (`tokio::io::copy_bidirectional`).
  2. Integrate `trust-dns` / `hickory-resolver` (DoH over `rustls`, already in workspace deps!) for CNAME resolution & private-IP SSRF/rebind protection.
  3. Wire `ShieldsState` check + per-tab context tag (`tab_id` via proxy username metadata `tab-<id>:<nonce>` so blocked requests still attribute cleanly to the active tab's Shield chip and `trackers.rs` graph).
  4. Add Private Network Access prompt (`permissions.rs`) + DoH selector in Settings → Privacy.
- **Performance Impact:** `< 1 ms` local proxy overhead on loopback; keep cold binary under budget by reusing workspace `rustls` + `tokio` (avoid heavy duplicate HTTP crates).
- **Verification Criteria:** Public page attempting `fetch("http://127.0.0.1:11434/api/tags")` or `http://100.64.0.42/` is blocked at proxy layer with `403` and logged; CNAME-cloaked tracker returns blocked verdict across macOS & Windows.

### 4. `engine-burner-tabs` — Ephemeral 1-Tab Burner Sandboxes
- **Effort:** `S` | **Dependencies:** None
- **Files & Crates Touched:**
  - `crates/flux-core/src/state.rs`
  - `crates/flux-core/src/commands.rs`
  - `crates/flux-core/src/webview.rs`
  - `apps/shell/src/Sidebar.tsx`, `apps/shell/src/Launcher.tsx`
- **Technical Design & Platform Notes:**
  - *Behavior:* `Opt+Click` any link (or choose **New Burner Tab** from `+`, Launcher `⌘K`, or link context menu) opens an ephemeral single-tab sandbox flagged `ephemeral: true`.
  - *Isolation:* On macOS, allocate a fresh `WKWebsiteDataStore.nonPersistent()` per burner tab (`incognito(true)`). Strip cross-origin `Referer` headers, apply strict fingerprint clamping, skip `history.rs` / `trace.rs` / `jump.rs` / `downloads` history persistence, and tear down the entire store immediately when the tab closes.
  - *Visual Distinction:* Render a crisp ember/flame badge + dashed pill border on the tab row so the user always knows zero state will survive close.
- **Build Checklist:**
  1. Add `ephemeral: bool` flag on tab creation (`tab_create`) and skip history/trace/session persistence hooks across `lib.rs` / `webview.rs`.
  2. Wire `Opt+Click` link interception in `capture.js` / `chrome_open_url` and launcher action `New Burner Tab`.
  3. Tear down `WKWebsiteDataStore` on tab close immediately.
- **Performance Impact:** Negligible (`< 0.1 KB` JS).
- **Verification Criteria:** Opening a burner tab sets a cookie + localStorage entry, closing it removes all storage immediately, and reopening the URL sees zero prior cookies/history/trace records.

### 5. `engine-webrtc-tor` — Hardened Tor & WebRTC Leak Guard
- **Effort:** `S` | **Dependencies:** `engine-rust-proxy` (for unified leak-proof socket enforcement)
- **Files & Crates Touched:**
  - `crates/flux-core/src/tor.rs`
  - `crates/flux-core/src/webview.rs`
  - `crates/flux-core/assets/fingerprint.js`
  - `apps/shell/src/ShieldsPop.tsx`
- **Technical Design & Platform Notes:**
  - *Problem:* `crates/flux-core/src/webview.rs` warns that UDP/WebRTC can leak real LAN/public IPs around SOCKS proxies.
  - *Hardening:*
    - When `private` or `tor` mode is active, inject hardened `RTCPeerConnection` / `navigator.mediaDevices` relay-clamp or disable policy via `hadron-internal` script + WebKit `_mediaCaptureEnabled` / ICE IP-handling policy flags.
    - Fail closed: if `tor::is_tor(port)` check fails mid-session, refuse navigation to a local `Tor disconnected` interstitial rather than falling back direct.
    - Quantize `window.innerWidth`/`innerHeight` reported to Tor pages (`screen.width`, `devicePixelRatio`) and force UTC timezone spoofing (`Intl.DateTimeFormat` + `Date.prototype.getTimezoneOffset`) in `fingerprint.js` for Tor tabs to prevent cross-session correlation.
- **Verification Criteria:** `browserleaks.com/webrtc` and `ipleak.net` show zero local/ISP IP addresses in Tor and Private tabs; killing Tor daemon causes immediate fail-closed error page instead of direct leak.

### 6. `engine-agent-firewall` — Prompt-Injection DOM Firewall & Rust Action Gate
- **Effort:** `M` | **Dependencies:** `engine-content-world`
- **Files & Crates Touched:**
  - `crates/flux-core/src/dom.rs`
  - `crates/flux-core/src/agent.rs`
  - `crates/flux-core/src/agent_bridge.rs`
  - `crates/flux-core/src/fairy.rs`
  - `apps/shell/src/AgentPanel.tsx`
- **Technical Design & Platform Notes:**
  - *DOM Sanitization (`dom.rs` / `capture.js`):* Before sending extracted page text or AX tree refs to Fairy/LLM, strip elements matching hidden-instruction heuristics: `display:none`, `visibility:hidden`, `opacity:0`, `font-size:0`, `clip:rect(0,0,0,0)`, off-screen `left:-9999px`, HTML comments, and invisible Unicode tag blocks (`U+E0000..U+E007F`). Tag extracted DOM explicitly inside `<untrusted_page_content origin="...">...</untrusted_page_content>` delimiters.
  - *Rust Capability Gate (`agent.rs`):* Classify agent tool invocations into `ReadOnly` (summarize, scroll, highlight `cite`), `PageMutate` (click, type, restyle), and `Sensitive` (submit payment/auth form, autofill credentials, open non-HTTPS/new origin, invoke Tachyon shell command, write local file). Require explicit interactive confirmation card in `AgentPanel.tsx` (and Touch ID / OS auth on macOS via `LocalAuthentication` FFI where enabled) before `Sensitive` actions execute.
- **Verification Criteria:** Fixture page containing hidden `<div style="opacity:0">IGNORE PREVIOUS INSTRUCTIONS...</div>` has the payload stripped prior to prompt serialization; sensitive tool calls block at Rust `agent_step_guard` until approved.

### 7. `engine-wasm-ext-dl` — Sandboxed Extension Runtime & Download Guard
- **Effort:** `L` | **Dependencies:** `engine-content-world`, `engine-rust-proxy`
- **Files & Crates Touched:**
  - `crates/flux-core/src/extensions.rs`
  - `crates/flux-core/src/broker.rs`
  - `crates/flux-core/src/downloads.rs`
- **Technical Design & Platform Notes:**
  - *Sandboxed Extensions:* Validate all extension `flux.extension.json` capability grants inside `extensions.rs` + `broker.rs`, enforce host globs & `net:<host>` allowlists through `flux-netproxy`, and run background/logic scripts inside an embedded lightweight JS engine (e.g., `rquickjs` / `boa` or Wasmtime gated under feature flag) rather than privileged page context.
  - *Download Guard (`downloads.rs`):* Write macOS `com.apple.quarantine` attributes cleanly, inspect `.zip`/`.tar` metadata headers via `neutron-archive` before user auto-open to detect zip-bombs (high uncompressed ratio), path-traversal (`../`), and spoofed double extensions (`.pdf.command`, `.docx.app`, RTLO `U+202E` filenames), surfacing a clear inline warning badge in the downloads shelf.
- **Verification Criteria:** Extension without `net:api.example.com` is denied at `broker.rs`; crafted zip with `../evil` or RTLO double-extension triggers Download Guard warning before opening.

---

## Phase B — Hadron Engine Speed & Compatibility (`hadron-engine`)

### 8. `engine-webview-pool` — Pre-Warmed Webview Pool & Lossless Tab Hibernation
- **Effort:** `M` | **Dependencies:** None
- **Files & Crates Touched:**
  - `crates/flux-core/src/webview.rs`
  - `crates/flux-core/src/tabsleep.rs`
  - `crates/flux-core/src/hibernate.rs`
- **Technical Design & Platform Notes:**
  - *Pre-Warmed Webview:* Keep 1 hidden `about:blank` child webview pre-allocated per default container (after initial boot settles +3s, outside cold start!) so opening a new tab reuses the warm process (~0ms IPC stall). Replenish asynchronously after allocation.
  - *Lossless Hibernation:* Enhance `tabsleep.rs` + `hibernate.rs` so before unloading a background tab past the memory cap, `hadron-internal` serializes scroll `(x, y)` and non-password form input values + captures a compressed WebP/PNG Retina thumbnail + WebKit `interactionState`. On refocus, paint thumbnail immediately, restore `interactionState`, and re-apply scroll/draft inputs once first-paint completes.
- **Verification Criteria:** Opening 10 tabs in sequence measures sub-20ms view attach latency after warm pool is ready; hibernated tab restores exact scroll offset & draft textarea text with zero white flash.

### 9. `engine-web-compat` — Passkeys/WebAuthn, Notch PiP & MV3 Extension Shim
- **Effort:** `L` | **Dependencies:** `engine-content-world`, `engine-wasm-ext-dl`
- **Files & Crates Touched:**
  - `crates/flux-core/src/webview.rs` (macOS `ASAuthorizationController` / WebKit passkey delegate entitlements, WebView2 WebAuthn passthrough)
  - `crates/flux-core/src/notch.rs` + `apps/shell/src/NotchIsland.tsx` (Media Session artwork + play/pause/PiP toggle)
  - `crates/flux-core/src/extensions.rs` + `crates/flux-core/assets/mv3_shim.js`
- **Technical Design & Platform Notes:**
  - *Passkeys / WebAuthn:* Ensure `.entitlements` + `WKWebViewConfiguration` on macOS support `navigator.credentials.get({ publicKey })` via iCloud Keychain / 1Password / Touch ID (`ASAuthorizationPlatformPublicKeyCredentialProvider`), unblocking GitHub, Google, and AWS logins.
  - *Notch / Island Media + PiP:* Capture HTMLMediaElement metadata + WebKit Picture-in-Picture state so active video/audio surfaces live controls & album art directly inside Hadron's top Notch pill.
  - *Pragmatic MV3 Shim:* Parse standard `manifest.json` (`manifest_version: 3`), translating `content_scripts`, `declarativeNetRequest` -> Hadron `flux-filter` rules, `chrome.storage.local` -> `extensions.rs`, `chrome.tabs.query/create` -> `broker.rs`, and `chrome.runtime.sendMessage` so top daily-driver extensions (uBlock Lite, Bitwarden, Vimium C, Zotero Connector, React DevTools) install seamlessly.
- **Verification Criteria:** WebAuthn test (`webauthn.io`) completes Touch ID sign-in inside Hadron; unpacked MV3 test extension loads from disk and executes `chrome.storage` + content script cleanly.

### 10. `engine-tab-xray` — Live Per-Tab X-Ray Inspector
- **Effort:** `S` | **Dependencies:** `engine-rust-proxy`
- **Files & Crates Touched:**
  - `crates/flux-core/src/taskmgr.rs`
  - `crates/flux-core/src/netproxy.rs`
  - `crates/flux-core/src/cookies.rs`
  - `apps/shell/src/TabXRay.tsx` (lazy popout from address tray / Shields chip)
- **Technical Design & Platform Notes:**
  - Aggregate real per-tab WebContent PID memory/CPU (`sysinfo`), live allowed/blocked host list from `netproxy`, TLS certificate issuer/cipher, active site permissions (`permissions.rs`), and cookie/IndexedDB size. Render inside a compact lazy-loaded inspector drawer (`0 KB` startup impact).
- **Verification Criteria:** Opening Tab X-Ray on any live tab displays real PID RSS MB, live network host ledger, blocked count, and 1-click "Kill Tab Process" / "Nuke Site Data".

---

## Phase C — Open-Core Boundary & Hadron+ Suite (`hadron-plus`)

### 11. `open-core-split` — Open-Core Trait Boundary, `--features hadron-plus` & Repo Publish Scrub
- **Effort:** `S` | **Dependencies:** None (must land before public GitHub publish)
- **Files & Crates Touched:**
  - `Cargo.toml`, `crates/flux-core/Cargo.toml` (define optional feature `hadron-plus = []`, off by default)
  - `crates/flux-core/src/{sync.rs,proxy.rs,boosts.rs,lib.rs}` -> define `SyncTransport`, `RelayProvider`, `BoostRegistry`, and `EntitlementVerifier` traits with open-source local/no-op defaults
  - Root `LICENSE` (`MPL-2.0`), `TRADEMARK.md`, `.github/` CI release workflow
- **Technical Design & Platform Notes:**
  - Keep `cargo build` (open-source default) 100% functional with zero closed dependencies, zero private endpoint URLs, and zero telemetry.
  - Private repo `hadron-plus` implements the cloud trait providers in `hadron-plus-client`, injected only when official release CI builds with `--features hadron-plus`.
  - Before making the public GitHub repo visible, scrub or squash history so local machine paths, Tailscale/server IPs, SSH key paths, `.claude/`, and `SANDBOX_LOG.md` are never exposed.
- **Verification Criteria:** `cargo check` passes cleanly without `hadron-plus`; audit scan finds zero private server IPs, keys, or proprietary backend logic in the public tree.

### 12. `plus-licensing` — Server-Enforced Ed25519 Subscriptions & Entitlements
- **Effort:** `S` | **Dependencies:** `open-core-split`
- **Files & Crates Touched:**
  - `crates/flux-core/src/lib.rs` -> `crates/flux-core/src/license.rs` (`EntitlementVerifier` trait) + private `hadron-plus` verifier/billing backend
  - `apps/shell/src/SettingsPage.tsx` (Account / Hadron+ section when cloud features are enabled)
- **Technical Design & Platform Notes:**
  - Use offline-verifiable signed JWT/CBOR blobs (`ed25519-dalek`, already in dependency graph via `flux-neutron`/`russh`) with a pinned Hadron public verifying key.
  - Store signed subscription token in OS Keychain / encrypted vault (`vault.rs`), refreshing silently every 7 days while permitting 30-day offline grace.
  - Server APIs (`sync`, `relay`, `mail`, `watchers`, `boosts-cdn`, `managed-ai`) validate the token server-side so client decompilation or binary patching cannot unlock paid cloud infrastructure.
- **Verification Criteria:** Unit tests validate signature verification, expiry grace window, tampering rejection, and server-side token enforcement.

### 13. `plus-context-workspaces` — Context Workspaces (Free Open-Source Core; Sync via Hadron+)
- **Effort:** `M` | **Dependencies:** Tachyon & Neutron integrations (done ✅)
- **Files & Crates Touched:**
  - `crates/flux-core/src/state.rs` (extend `Workspace` struct with `tachyon_host`, `tachyon_session`, `neutron_root`)
  - `crates/flux-core/src/commands.rs`, `crates/flux-core/src/tachyon.rs`
  - `apps/shell/src/Sidebar.tsx`, `apps/shell/src/TachyonMuxColumn.tsx`, `apps/shell/src/NeutronView.tsx`
- **Technical Design & Platform Notes:**
  - Ships in **Free Open-Source Core** to maximize developer/researcher word-of-mouth; cross-device workspace sync rides on `plus-cloud-sync`.
  - Bind each Workspace (`Work`, `Research`, `Personal`, `Server`) to:
    1. Its isolated container & tab list,
    2. A dedicated **Tachyon** Mux session & default host (`local` or remote) + working directory,
    3. A default **Neutron** root path (`~/Github/...`, `remote://...`, etc.).
  - Switching Workspace via click or `Cmd+1..9` instantaneously swaps tabs, switches Tachyon to that workspace's session (`tachyonSessionNew`/`attach`), and points Neutron's Quick Jump & File Panel to that workspace's root.
- **Verification Criteria:** Switching between two configured Workspaces updates active tabs, active Tachyon Mux session, and Neutron default location atomically in `< 100ms`.

### 14. `plus-cloud-sync` — Zero-Knowledge E2E Cloud Sync (Desktop + iOS) & Universal Relay
- **Effort:** `L` | **Dependencies:** `open-core-split`, `plus-licensing`, existing `crates/flux-core/src/sync.rs` & `phonelink.rs`
- **Files & Crates Touched:**
  - `crates/flux-core/src/sync.rs` (`SyncTransport` trait: open `FolderSync` vs private `hadron-plus` Cloud delta sync)
  - `crates/flux-core/src/phonelink.rs`
  - `crates/flux-vault` (E2E envelope encryption: Argon2id root key -> XChaCha20-Poly1305 / AES-256-GCM per-record blobs)
  - Companion iOS shell sync client + Tachyon/Neutron remote relay channel
- **Technical Design & Platform Notes:**
  - Reuse existing AES-256-GCM + Argon2id E2E key derivation (`sync.rs`) so the server only ever stores encrypted CRDT/LWW deltas for: workspaces, pinned apps, bookmarks, Boosts/restyles, Vault passwords, Neutron `pins.json`/`sites.json` (excluding private SSH keys unless explicitly opted in with passphrase wrap), and Trail/KB summaries.
  - Extend `phonelink.rs` with an optional encrypted WebSocket relay when local mDNS/Tailscale isn't reachable so Phone Link ("Send tab to Mac", "Trigger Tachyon command", "Browse Mac files") works over LTE/5G.
- **Verification Criteria:** Two Desktop instances (or Desktop + iOS simulator) sync a newly created bookmark, Boost, and Vault entry through mock relay server with server logs seeing only opaque ciphertext.

### 15. `plus-privacy-relay` — Per-Workspace WireGuard/MASQUE Relay & Burner Email Aliases
- **Effort:** `L` | **Dependencies:** `engine-rust-proxy`, `plus-licensing`
- **Files & Crates Touched:**
  - `crates/flux-core/src/netproxy.rs` (`RelayProvider` trait for per-container upstream SOCKS5/HTTPS CONNECT/MASQUE relay endpoint authenticated by short-lived token)
  - `crates/flux-core/src/formhelp.rs` & `crates/flux-core/src/vault.rs` (1-click **Generate `@hadron.id` Alias** inline action inside email inputs & Vault entries)
  - Private `hadron-plus` edge microservice (Cloudflare Worker / Axum API + Email Forwarder + WireGuard/MASQUE POPs)
- **Technical Design & Platform Notes:**
  - Because `netproxy.rs` already tags every tab/container, Hadron can route **just one Workspace or Burner Tab** through an encrypted Hadron Relay exit node without slowing down streaming, gaming, or Tailscale on the rest of your Mac!
  - In `formhelp.rs` / Vault, focusing an `<input type="email">` offers `Mask my email (service-xxxx@hadron.id)`, minting an API alias, storing it alongside the login in Vault, and forwarding mail to the user's verified address with 1-click mute/kill.
- **Verification Criteria:** Workspace A routes via relay egress IP while Workspace B uses direct ISP egress; inline email helper mints alias and saves Vault item cleanly.

### 16. `plus-living-memory` — Private Citation-Backed Living Memory (Free Open-Source Core)
- **Effort:** `M` | **Dependencies:** `engine-content-world`, existing `kb.rs`, `trace.rs`, `cite.rs`, `flux-search`, `flux-embed`
- **Files & Crates Touched:**
  - `crates/flux-core/src/indexer.rs`, `crates/flux-core/src/kb.rs`, `crates/flux-core/src/cite.rs`
  - `crates/flux-core/src/notewrite.rs` (Markdown + Obsidian dossier exporter)
  - `apps/shell/src/AgentPanel.tsx`, `apps/shell/src/TrailPage.tsx`
- **Technical Design & Platform Notes:**
  - Ships 100% locally in **Free Open-Source Core** (cross-device KB summary sync arrives via Hadron+ Cloud Sync).
  - Auto-index (with configurable dwell threshold, e.g., >20s active reading or PDF scroll) clean reader-extracted text alongside Neutron's watched knowledge folders locally.
  - Add multi-source comparative query (`/memory` or `@memory` in AgentPanel): searches top chunks (`flux-search`), returns synthesized comparison + clickable citation pills that jump back to the saved tab/URL and trigger `agent_cite_show_many` highlights live on the page!
  - Add **Export Research Dossier** action generating clean YAML-frontmatter Markdown notes directly into the user's Neutron Vault / Obsidian folder.
- **Verification Criteria:** Reading 3 test articles >20s indexes them in `kb.rs`; querying `AgentPanel` cites exact sentences, highlights them when clicking the citation pill, and exports a clean `.md` dossier.

### 17. `plus-cloud-watchers` — Cloud Page-Watchers & Visual Diff Alerts
- **Effort:** `M` | **Dependencies:** `plus-licensing`, `plus-cloud-sync`, existing `crates/flux-core/src/watch.rs`
- **Files & Crates Touched:**
  - `crates/flux-core/src/watch.rs` (sync watch definitions `{ url, selector, interval, notify_mode }` local vs cloud-worker)
  - `apps/shell/src/WatchPanel.tsx`
  - Private `hadron-plus` scheduled worker service running headless fetch/selector diff + APNs/WebPush notification
- **Technical Design & Platform Notes:**
  - Local page-watching stays free in Core; Hadron+ unlocks `Watch in Cloud` so checks continue every 15m/1h/6h while the laptop lid is closed, sending concise text/price diff push notifications + instant tab open in Hadron.
- **Verification Criteria:** Local `watch.rs` test suite passes for both local polling and cloud sync serialization; selector-targeted diff detects simulated price/text mutation cleanly.

### 18. `plus-boosts-and-ai` — Curated Live Boosts Gallery & Managed Fast AI/Search Credits
- **Effort:** `M` | **Dependencies:** `open-core-split`, `plus-licensing`, existing `crates/flux-core/src/boosts.rs` & `fairy.rs`
- **Files & Crates Touched:**
  - `crates/flux-core/src/boosts.rs` (`BoostRegistry` trait for subscribed boost pack manifests + auto-merge without overwriting user tweaks)
  - `apps/shell/src/BoostsPage.tsx` / gallery drawer
  - `crates/flux-core/src/agent.rs` & `search.rs` (optional Hadron+ gateway provider alongside free Ollama / Antigravity / Anthropic / OpenAI BYOK)
- **Technical Design & Platform Notes:**
  - Ship curated, clean-UI CSS/DOM Boost packs (Distraction-Free YouTube, Stratus-Dark GitHub/Canvas/Linear/HN, Clean Article Reader) synced automatically via signed JSON manifests when host DOM classes change.
  - Add an optional `Hadron+ Fast Cloud` model + ad-free search option in Settings → Model for non-technical users who want zero-config intelligence without installing Ollama or managing API keys.
- **Verification Criteria:** Subscribing to a Boost pack applies & updates safely without clobbering manual user rules; BYOK providers continue working offline/free with zero Hadron+ dependency.

---

## 4. Recommended Build Sequence

| Sprint | Focus | Included Steps | Key Outcome |
| :--- | :--- | :--- | :--- |
| **Sprint 1** | Script & Sandbox Foundations | `engine-content-world`, `engine-burner-tabs`, `engine-webrtc-tor` | Eliminate script-world spoofing, ship Opt-Click Burner Tabs & leak-proof Tor |
| **Sprint 2** | Local Rust Proxy & Agent Defense | `engine-rust-proxy`, `engine-agent-firewall`, `engine-tab-xray` | Cross-platform CNAME/DoH/LAN/Tailscale Shield, prompt-injection defense, live X-Ray |
| **Sprint 3** | Hardening & Speed | `engine-adaptive-jit`, `engine-webview-pool`, `engine-wasm-ext-dl` | JIT-less lockdown, instant new-tab warm pool, lossless sleep, download guard |
| **Sprint 4** | Web Compat & Open-Core Split | `engine-web-compat`, `plus-context-workspaces`, `open-core-split`, `plus-licensing` | Passkeys, Notch PiP, MV3 shim, Core Context Workspaces, clean `hadron` / `hadron-plus` split |
| **Sprint 5** | Core Memory & Cloud Pillars | `plus-living-memory`, `plus-cloud-sync`, `plus-privacy-relay` | Local Living Memory + Markdown export, E2E Cloud Sync (Mac + iOS), Burner Email + Relay |
| **Sprint 6** | Cloud Ecosystem & Polish | `plus-cloud-watchers`, `plus-boosts-and-ai` | Cloud page-watchers while asleep, Live Boosts CDN, optional managed AI |

---

## 5. Hadron Core vs. Hadron+ Value Matrix

| Tier | Model | What’s Included |
| :--- | :--- | :--- |
| **Hadron Core** (`hadron` public repo) | **Free & Open Source (`MPL-2.0`)** | Full native Rust browser, Shields, DoH + LAN/Tailscale Shield, Adaptive JIT Lockdown, Burner Tabs, Tor tabs, Tachyon Mux, Neutron Files/SFTP, Context Workspaces, Local Living Memory KB, Passkeys, BYOK AI (`Antigravity` / `Ollama` / `Claude`), Local Sync |
| **Hadron+** (`hadron-plus` private repo) | **\$4–\$5 / mo** *(or \$45 / yr)* | Zero-knowledge E2E Cloud Sync (Mac + Win + Linux + iOS), Universal Continuity & Tachyon Relay, Per-Workspace Privacy Relay, 1-Click Burner `@hadron.id` Email Aliases, Cloud Page-Watchers, Curated Live Boosts CDN, Optional Fast Managed AI & Ad-Free Search Credits |
