# Contributing to Hadron

Thank you for helping build **Hadron**! All browser engine, UI, security, and local-first features under **Hadron Core** are open source (`MPL-2.0`).

## Prerequisites

- **Rust** `>= 1.80` (`rustup`)
- **Node.js** `>= 20` (`npm`)
- **Platform webview & native toolchains:**
  - **macOS:** Xcode Command Line Tools (`xcode-select --install`); for iOS checks add `rustup target add aarch64-apple-ios`.
  - **Windows:** Visual Studio Build Tools ("Desktop development with C++") + Microsoft Edge WebView2 Runtime.
  - **Linux:** `libwebkit2gtk-4.1-dev`, `libssl-dev`, `libayatana-appindicator3-dev`, `librsvg2-dev`.

## Development & Test Commands

```sh
npm install
npm run dev                                  # Hot-reload Vite chrome + Tauri Rust core

cargo test -p flux-core --lib                # Core browser & engine unit tests
cargo test -p flux-core --test net_guard     # Network classification guard
cargo check -p flux-core --target aarch64-apple-ios
npm run typecheck --workspace apps/shell
npm test --workspace apps/shell

# Optional: Firebase Functions v2 Hadron+ backend
npm --prefix functions install && npm --prefix functions test
```

If you modify `specta::Type` IPC structs in Rust, regenerate TypeScript bindings:

```sh
FLUX_WRITE_BINDINGS=1 cargo test -p flux-core bindings
```

## Mandatory Pull Request Gates

1. **Performance Budgets (`npm run perf`):**
   Hadron strictly enforces 5 startup & binary size budgets in [scripts/perf-budget.mjs](scripts/perf-budget.mjs) (`chrome-js-gzip <= 48 KB`, `desktop-preloads-gzip <= 73 KB`, `default-desktop-boot-gzip <= 248 KB`, `entry-css-gzip <= 31 KB`, release binary `<= 28 MB`).
   - Keep `apps/shell/src/ipc.ts` and `apps/shell/src/theme.css` lean; put new pages/modals behind lazy `lazy(() => import(...))` chunks and call Tauri commands directly via `invoke(...)`.
2. **Open-Source Hygiene (`node scripts/oss-audit.mjs`):**
   - Never commit personal paths, private hostnames/IPs, certificates, or unpinned GitHub Actions (`@<40-char-SHA>` required in `.github/workflows/*.yml`).
   - Run `node scripts/oss-audit.mjs && node --test scripts/oss-audit.test.mjs` before opening a PR.

## Licensing, Trademarks & Security

- Code contributions are licensed under [LICENSE](LICENSE) (`MPL-2.0`).
- **Hadron** branding, logos, and official signing identities are covered by [TRADEMARK.md](TRADEMARK.md).
- To report a vulnerability responsibly, follow [SECURITY.md](SECURITY.md).
