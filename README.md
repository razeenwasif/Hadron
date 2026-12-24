<div align="center">
  <img src="site/assets/hadron-icon.png" alt="Hadron Logo" width="96" height="96" />
  <h1>Hadron</h1>
  <p>
    <strong>The AI-native, local-first browser with a built-in GPU terminal, file explorer, MCP server, and encrypted vault.</strong>
  </p>
  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MPL--2.0-7c5cff?style=flat-square" alt="License: MPL-2.0" /></a>
    <img src="https://img.shields.io/badge/Rust-1.80%2B-dea584?style=flat-square&logo=rust" alt="Rust 1.80+" />
    <img src="https://img.shields.io/badge/Core-Tauri%20v2%20%2B%20SolidJS-24c8db?style=flat-square" alt="Tauri v2 + SolidJS" />
    <img src="https://img.shields.io/badge/Platform-macOS%20%C2%B7%20Windows%20%C2%B7%20Linux%20%C2%B7%20iOS%20%C2%B7%20Android-22c55e?style=flat-square" alt="Platforms" />
    <a href="https://hadron-browser.web.app"><img src="https://img.shields.io/badge/Website-hadron--browser.web.app-e88255?style=flat-square" alt="Website" /></a>
  </p>
  <p>
    <a href="#why-hadron">Highlights</a> ·
    <a href="#benchmarks--performance-budgets">Benchmarks</a> ·
    <a href="#how-hadron-compares">Comparison</a> ·
    <a href="#hadron-mcp-server">MCP Server</a> ·
    <a href="#quick-start--install">Install</a> ·
    <a href="#architecture">Architecture</a> ·
    <a href="#deep-dive-documentation">Docs</a>
  </p>
</div>

<p align="center">
  <img src="docs/media/start-waves.gif" alt="Hadron Liquid Silk start page around the macOS notch" width="100%" />
</p>

> **Hadron Core is 100% free & open source under `MPL-2.0`.** Built with Rust + Tauri v2, native OS webviews (`WKWebView` / `WebView2` / `WebKitGTK`), SolidJS chrome, the **Tachyon** GPU Canvas terminal, the **Neutron** file explorer, and **Axion**-ready local encryption — all guarded by CI-enforced byte and latency budgets ([Website](https://hadron-browser.web.app) · [ADR 0001](docs/adr/0001-architecture-and-performance-budgets.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)).

---

## Visual Tour

| Home & Vertical Browser Workspace | Neutron Files & Tachyon Terminal |
| :---: | :---: |
| <img src="docs/media/home-render.webp" alt="Hadron Start Page" width="100%" /> | <img src="docs/media/work-render.webp" alt="Neutron, its Storage Lens and the Tachyon terminal" width="100%" /> |
| **Start Dashboard (Liquid Glass / Silk)** | **Baryon & Local Agent Sidebar** |
| <img src="docs/media/start.jpg" alt="Hadron glassmorphic start page" width="100%" /> | <img src="docs/media/agent.jpg" alt="Hadron local AI agent sidebar" width="100%" /> |

<p align="center">
  <sub>A sharper clip of the animated Opal start page is available at <a href="docs/media/start-waves.mp4"><code>docs/media/start-waves.mp4</code></a>.</sub>
</p>

---

## Why Hadron

Most browsers bolt AI on top of an 800 MB Chromium shell. Hadron replaces Electron and bundled Chromium with your OS's native webview engine and a Rust core (`25.30 MB` binary, `47.2 KB` eager chrome JS) — leaving your RAM for your editor, builds, and local models.

- **⚡ Native OS Webviews, Zero Chromium Bloat** — Powered by `WKWebView` on macOS and `WebView2` on Windows inside a Stratus / Liquid Silk workspace layout (workspaces, tab groups, hibernated folders, split panes, web panels, and lazy chunk loading).
- **🖥️ Tachyon GPU Terminal (Mux v2)** — High-DPI Canvas terminal with ligatures (`=>`, `|>`, `!=`), Sixel/iTerm inline images, split-tree panes, persistent `dtach`/`tmux` + scrollback recovery, and live browser DOM context (`hadron dom`, `hadron url`, `hadron links`, `hadron extract-json`).
- **📁 Neutron File Explorer & Storage Lens** — Full List (virtualized), Grid, and Miller Columns file manager built right into Hadron with macOS copy/cut/paste, HTML5 multi-view drag-and-drop, Finder tags, Git/Neutrino VCS status badges, SFTP/FTP remote mounts, archive browsing/extraction, batch rename, and Storage Lens treemaps.
- **🤖 Local-First AI, BYOK & Agent Firewall** — Chat and stream with local **Gemma** via Ollama or `llama.cpp`, or connect **Baryon** (BYOK Claude, Codex, Gemini, DeepSeek). Every `/act`, `/task`, or `/note` action uses JSON-Schema constraints inside isolated content worlds with a 4-tier approval firewall (`Read`, `Write`, `Exec`, `Blocked`).
- **🔌 First-Class MCP Server (`hadron --mcp`)** — Expose active page context, open tabs, bookmarks, history, indexed PDF text, and Neutron file tools to any MCP client over headless stdio JSON-RPC 2.0.
- **🛡️ Hardened Privacy & Security** — Native `WKContentRuleList` / WebView2 Shields, one-click **🔥 Burner Tabs** (ephemeral storage, WebRTC disabled, zero history/DOM capture), **Tor** hardening mode, **Tab X-Ray** live security/tracker inspection, and AES-256-GCM **Axion Vault** with direct import from Chrome, Safari, Firefox, Edge, Brave + 8 password managers (Bitwarden, Proton Pass, 1Password, Apple Passwords, LastPass, Dashlane, KeePassXC, Chrome/Firefox/NordPass).
- **📄 Built-in PDF Studio & OCR** — CORS-free Rust byte streaming, persisted per-file zoom/annotations, page reorder/rotate/merge, AcroForm filling, and local `tesseract` OCR for scanned documents.

---

## Benchmarks & Performance Budgets

Hadron treats bloat as a regression bug: **5 artifact & binary budgets block every merge** via [`scripts/perf-budget.mjs`](scripts/perf-budget.mjs), backed by runtime IPC benches ([`crates/flux-core/benches/ipc.rs`](crates/flux-core/benches/ipc.rs)) and a repeatable cross-browser RSS methodology ([`docs/perf/memory-benchmark.md`](docs/perf/memory-benchmark.md)).

### CI-Gated Build & Binary Footprint (Measured)

> Measured on release builds via `npm run perf` (`vite` production build + LTO release binary).

| Metric | Measured | Enforced Ceiling | What It Guards |
| :--- | :---: | :---: | :--- |
| **Core Chrome JS (eager, gzip)** | **`47.2 KB`** | `48.0 KB` | First-paint window chrome JavaScript |
| **Desktop Preloads (gzip)** | **`73.0 KB`** | `73.0 KB` | Core shell + sidebar + dock + icons bundle |
| **Default Desktop Boot (gzip)** | **`156.9 KB`** | `248.0 KB` | Full default layout (chrome + Agent + Tachyon chunks) |
| **Entry Stylesheet (gzip)** | **`29.0 KB`** | `31.0 KB` | Startup CSS payload (`theme.css`) |
| **Release Binary Size (LTO, fat)** | **`25.30 MB`** | `28.00 MB` | Self-contained Rust binary (incl. embedded shell) |

### Runtime & Architecture Targets (ADR 0001)

| Benchmark / Target | Target | Mechanism | Reference |
| :--- | :---: | :--- | :--- |
| **IPC Roundtrip (`1 KB`)** | `< 1 ms` (p99) | Lock-free `AtomicU64` + sharded `DashMap` | [`benches/ipc.rs`](crates/flux-core/benches/ipc.rs) |
| **DOM Snapshot Transfer (`5 MB`)** | `< 12 ms` (p99) | Raw `ArrayBuffer` zero-copy IPC + `Arc<DomSnapshot>` | [`ADR 0001`](docs/adr/0001-architecture-and-performance-budgets.md) |
| **Idle Shell + Daemon RSS** | `< 150 MB` | Native OS webviews (vs `300–500 MB` typical Chromium idle process tree) | [`memory-benchmark.md`](docs/perf/memory-benchmark.md) |
| **Tab Wake / Sleep Overhead** | `~0 MB` dormant | Automatic per-tab hibernation & memory-pressure trim | `crates/flux-core/src/hibernate.rs` |

<details>
<summary>Run the reproducible benchmark & RSS comparison suite yourself</summary>

```sh
# 1. Verify all 5 bundle & binary size budgets
npm run perf

# 2. Run Criterion IPC & 5 MB DOM snapshot latency benchmarks
cargo bench -p flux-core --bench ipc

# 3. Inspect per-process resident memory inside Hadron
# Open flux://tasks (⌘K → "Open Task manager") and compare Chrome / Edge
# on the 10-tab fixed set in docs/perf/memory-benchmark.md
```

</details>

---

## How Hadron Compares

| Capability | **Hadron** | Chrome / Brave | Arc | Zen (Firefox) |
| :--- | :---: | :---: | :---: | :---: |
| **Engine & Core** | Rust + Native OS WebView (`25.3 MB`) | Bundled Chromium | Bundled Chromium | Bundled Gecko |
| **CI Bundle Budgets** | Enforced (`47.2 KB` eager JS) | — | — | — |
| **Built-in GPU Terminal** | **Tachyon Mux v2** (DOM-aware) | — | — | — |
| **Built-in File Explorer** | **Neutron** (List/Grid/Miller/SFTP/Lens) | — | — | — |
| **Local AI + BYOK** | Gemma / `llama.cpp` / Ollama / Baryon | Cloud only | Cloud only | Sidebar webview |
| **Prompt-Injection Firewall** | **Isolated Content World + 4-Tier Gate** | — | — | — |
| **Headless MCP Server** | **`hadron --mcp` (10 stdio tools)** | Extension / CDP | — | — |
| **Ephemeral Burner Tabs** | **One-click WebRTC-off Burner Tabs** | Incognito window | Incognito window | Container / Private |
| **Password Vault & Importers** | **Axion AES-256-GCM + 8 Managers** | Chromium Manager | Chromium Manager | Firefox Lockwise |
| **Zero-Knowledge Sync** | **BYO Folder (`Argon2id` + `AES-GCM`)** | Google / Brave Sync | Account required | Mozilla Account |
| **Core License** | **MPL-2.0 Open Source** | Proprietary / MPL-2.0 | Proprietary | MPL-2.0 |

---

## Open-Core Model (`MPL-2.0` Core + Optional `Hadron+`)

| Layer | Availability | What's Included |
| :--- | :---: | :--- |
| **Hadron Core** | **Free & Open Source (`MPL-2.0`)** | Native multi-webview browser, Workspaces, Split View, Shields, Burner Tabs, Tor hardening, Tachyon Terminal, Neutron File Explorer, `hadron --mcp`, Axion Password Vault, PDF Studio + OCR, Local Gemma AI / Baryon BYOK, BYO Folder Sync (`flux-sync.enc`). |
| **Hadron+** | Optional Cloud (`--features hadron-plus`) | Hosted encrypted multi-device sync, managed fast cloud AI gateway, privacy-preserving relay, and curated Boost registry — wired cleanly behind Rust trait boundaries (`license.rs`, `sync.rs`, `functions/`). Self-hostable or disabled by default. |

---

## Hadron MCP Server

Connect **Claude Desktop**, **Antigravity**, **Cursor**, or any stdio MCP client directly to Hadron without launching a browser window:

```json
{
  "mcpServers": {
    "hadron": {
      "command": "/Applications/Hadron.app/Contents/MacOS/flux",
      "args": ["--mcp"],
      "disabled": false
    }
  }
}
```

<details>
<summary>All 10 exposed MCP tools (stdio JSON-RPC 2.0, <code>protocolVersion: 2024-11-05</code>)</summary>

| Tool | Description |
| :--- | :--- |
| `hadron_get_active_page` | Reads the active tab's URL, title, visible text, and links (strictly redacted on Private / Burner tabs) |
| `hadron_list_tabs` | Lists open tabs and workspaces in the current Hadron session |
| `hadron_open_url` | Opens a validated `http://` or `https://` URL inside Hadron |
| `hadron_search_bookmarks` | Searches saved bookmarks by title, URL, or folder |
| `hadron_search_history` | Searches browsing history ranked by recency and visits |
| `hadron_search_pdfs` | Searches extracted & OCR'd text across indexed PDFs |
| `hadron_neutron_list` | Lists local, `archive://`, or `remote://` directories via Neutron |
| `hadron_neutron_fuzzy_find` | Fuzzy-finds files and folders beneath a root directory |
| `hadron_neutron_preview` | Inspects file metadata, text/code/markdown/table previews |
| `hadron_neutron_places` | Lists Known folders, Neutron pins, drives, and cloud folders |

</details>

---

## Quick Start & Install

### Prerequisites
- **Rust** ≥ `1.80` (`rustup`) & **Node.js** ≥ `20`
- **macOS:** Xcode Command Line Tools (`xcode-select --install`) — `WKWebView` is built in.
- **Windows:** MSVC C++ Build Tools + Edge WebView2 Runtime (already on Win 10/11).
- **Linux:** `libwebkit2gtk-4.1-dev build-essential curl wget file libssl-dev libayatana-appindicator3-dev librsvg2-dev`.

### One-Command Desktop Install

```sh
# macOS → builds LTO release, signs & installs /Applications/Hadron.app + ~/.cargo/bin/hadron
bash scripts/install-macos.sh

# Linux → installs ~/.cargo/bin/flux + desktop entry
bash scripts/install-linux.sh
```

```powershell
# Windows (PowerShell, WebView2 build)
.\scripts\install-windows.ps1
```

### Run from CLI & Development Mode

```sh
hadron                          # launch with the start dashboard
hadron https://example.com      # open URL (or add tab to running instance)
hadron -t                       # open with Tachyon terminal focused
hadron --ask "summarize this"   # query notes / local model over active page
hadron --mcp                    # start headless stdio MCP server
```

```sh
# Local development (Vite HMR + Cargo)
npm install
npm run dev

# UI-only preview without Rust runtime (http://localhost:8847)
npm run preview:ui --workspace apps/shell

# Verification & CI gates
cargo test --workspace
npm run typecheck --workspace apps/shell
npm test --workspace apps/shell
npm run perf
node scripts/oss-audit.mjs
```

> **Platform Note:** Avoid developing web browsing under WSL2 (WebKitGTK multi-webview positioning stacks tabs at the bottom). Build natively on **macOS (`WKWebView`)** or **Windows (`WebView2`)** for multi-webview tab layouts.

---

## Architecture

```text
flux/
├── Cargo.toml                  # Rust workspace root (fat LTO + panic=abort + lints)
├── package.json                # npm workspace root (Tauri v2 CLI + perf gates)
├── apps/
│   └── shell/                  # SolidJS chrome, Liquid Silk UI, Tachyon Canvas, NeutronView
├── crates/
│   ├── flux-core/              # Tauri v2 daemon: windows, FluxState, zero-copy IPC, Shields, MCP
│   ├── flux-agent/             # Local LLM planner → JSON-Schema DOM actions & playbooks
│   ├── flux-embed/             # EmbeddingGemma / hashing embeddings + mmap VecStore
│   ├── flux-filter/            # Adblock & content-rule filter engine
│   ├── flux-import/            # Multi-browser importer (Chrome, Safari, Firefox, Edge, Brave)
│   ├── flux-neutron/           # Headless Neutron file engine, fuzzy finder, SFTP & Storage Lens
│   ├── flux-search/            # Pluggable search backends & !bang routing
│   ├── flux-tachyon/           # Tachyon Mux v2 terminal daemon & binary cell protocol
│   └── flux-vault/             # Argon2id + AES-256-GCM vault + 8 password-manager CSV/JSON importers
├── functions/                  # Optional Hadron+ Firebase Functions v2 API (Node 22)
├── site/                       # Landing page & checkout return pages (hadron-browser.web.app)
└── docs/
    ├── adr/                    # Architecture Decision Records (0001 perf … 0021 iOS)
    └── perf/                   # Reproducible memory benchmark & startup profiling guides
```

---

## Deep-Dive Documentation

<details>
<summary><strong>Browser Context in Tachyon Terminal</strong> (<code>hadron url|title|dom|links|extract-json</code>)</summary>

Inside any embedded Tachyon terminal (`$FLUX_RPC_DIR` is populated automatically for non-private tabs):

```sh
hadron url            # print the active page URL
hadron title          # print the active page title
hadron dom            # print the active page's visible text
hadron links          # print http(s) links, one per line
hadron extract-json   # print full active context as JSON (pipe to jq)
```

</details>

<details>
<summary><strong>PDF Studio & Local OCR</strong> (<code>flux://pdf</code>)</summary>

- **Zero-CORS Rust Byte Channel:** PDFs travel over Tauri's raw binary IPC channel directly into an in-memory `Uint8Array` up to `256 MB`.
- **Per-File State & Non-Destructive Notes:** Zoom level, scroll position, bookmarks, and per-page comments are stored locally per file without mutating the PDF.
- **Destructive Editor & AcroForm Fill:** Highlight, pen, text, shapes, arrows, page reorder/rotate/delete/merge, and AcroForm flattening burn into a clean copy saved to Downloads.
- **Scanned PDF OCR:** Detects image-only PDFs automatically and runs local `tesseract` OCR (indexed separately under `pdf-ocr` for transparent citations).

</details>

<details>
<summary><strong>Local AI, Ollama, Baryon & Voice Stack</strong></summary>

Pull a local Gemma model and run Ollama:

```sh
ollama pull gemma4:12b-it-qat   # or e4b-it-qat / e2b-it-qat
ollama serve                    # http://localhost:11434
```

| Capability | Config / Cargo Feature | Behavior |
| :--- | :--- | :--- |
| **Ollama / Local Model** | `FLUX_MODEL`, `FLUX_OLLAMA_URL` | Defaults to `gemma4:12b-it-qat` at `localhost:11434`; **Unloads from VRAM** on demand (`⏏`) |
| **Embedded llama.cpp** | `--features llama`, `FLUX_MODEL_PATH` | In-process GGUF inference without a separate Ollama daemon |
| **Voice Recognition** | `--features voice`, `FLUX_VOSK_MODEL` / `FLUX_WHISPER_MODEL` | Offline push-to-talk & wake word via Vosk / Whisper (`whisper-cli`) |
| **Neural TTS** | `FLUX_PIPER_MODEL`, `FLUX_PIPER_BIN` | Local Piper `.onnx` neural voices with automatic OS speech fallback |
| **Baryon Companion** | Unix socket (`flux.sock`) | Routes questions cleanly to your macOS assistant app with explicit network disclosure |

</details>

<details>
<summary><strong>Pluggable Search & <code>flux://omni</code> Index Dashboard</strong></summary>

Configure search engines in `search.json` (DuckDuckGo, Google, Bing seeded by default; supports `!bang` prefixes and custom suggest URLs). If pointing at an [Omni](https://github.com) index, open **`flux://omni`** for live health metrics (live docs, segments, embeddings, ANN, PageRank authority). Override endpoint via `FLUX_OMNI_URL`.

</details>

<details>
<summary><strong>Zero-Knowledge BYO Folder Sync (ADR 0017) & Importers</strong></summary>

- **BYO Folder Sync (`flux://sync`):** Stores bookmarks, sessions, workspaces, history, tasks, and calendars as a single `Argon2id` + `AES-256-GCM` ciphertext blob (`flux-sync.enc`) inside any replicated folder (iCloud Drive, Syncthing, Dropbox, USB). Merges use additive sets + deletion tombstones. Password vault blobs remain isolated unless synced through Axion/Hadron+.
- **Welcome & Password Manager Import:** Onboarding scans Chrome, Safari, Firefox, Edge, and Brave profiles automatically. Axion's importer (`crates/flux-vault`) parses exports from **Bitwarden, Proton Pass, 1Password, Apple Passwords / Safari, LastPass, Dashlane, KeePassXC, Chrome, Firefox, and NordPass** directly into the encrypted vault.

</details>

<details>
<summary><strong>Mobile Builds (iOS ADR 0021 & Android ADR 0012)</strong></summary>

```sh
# iOS (Apple Development identity + xcodegen + aarch64-apple-ios)
bash scripts/build-ios.sh
bash scripts/build-ios.sh --no-install

# Android APK (NDK r27 + Temurin JDK + aarch64-linux-android)
bash scripts/build-apk.sh
adb install -r flux-arm64.apk
```

</details>

<details>
<summary><strong>Terminal Session Persistence, Updates, Code Style & Troubleshooting</strong></summary>

- **Terminal Persistence:** Enable *Settings → Terminal → Keep sessions across restarts* (`dtach` preferred over `tmux` for live processes + capped 256 KB scrollback replay; `FLUX_TERM_ENGINE=dtach|tmux`).
- **Auto-Updates (macOS):** Release builds check GitHub releases against Minisign public key (`crates/flux-core/tauri.conf.json`), signed via macOS Keychain password (`security add-generic-password -s flux-updater-key -a "$USER" -w`).
- **Formatting & Lints:** `cargo fmt --all`, `cargo clippy --workspace --all-targets`, and `npx prettier --write "apps/shell/src/**/*.{ts,tsx,css}"`. Never hand-edit `apps/shell/src/bindings.gen.ts` (generated by `specta`).
- **Windows WebView2 Troubleshooting:** Inspect `"$env:LOCALAPPDATA\dev.flux.browser\flux.log"`, bisect injected scripts with `$env:FLUX_PAGE_SCRIPTS = "none"`, test `--disable-gpu` via `FLUX_WEBVIEW2_ARGS`, or disable HTTP/3 with `$env:FLUX_NO_QUIC = "1"`.

</details>

---

## Community & License

- **Roadmap:** [`BACKLOG.md`](BACKLOG.md) (stable-numbered items referenced as `BACKLOG #n`)
- **Releases:** [`CHANGELOG.md`](CHANGELOG.md) & [`docs/open-source-release.md`](docs/open-source-release.md)
- **Contributing:** [`CONTRIBUTING.md`](CONTRIBUTING.md) & [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md)
- **Security:** [`SECURITY.md`](SECURITY.md) & [`TRADEMARK.md`](TRADEMARK.md)
- **License:** Mozilla Public License 2.0 ([`LICENSE`](LICENSE))
