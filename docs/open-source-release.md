# Open-Source Core & Release Guide

Hadron splits **Hadron Core** (`MPL-2.0`, free open-source browser engine, Workspaces, Local Living Memory, Baryon/Ollama BYOK agent) from optional **Hadron+** cloud services (`--features hadron-plus`, private billing/relay backends).

## 1. Open-Core Build vs. Hadron+ Feature Build

```sh
# Open-source default (zero closed dependencies or commercial cloud endpoints)
cargo check --workspace
cargo test -p flux-core --lib

# Official Hadron+ release feature check (trait boundary + Ed25519 entitlement checks)
cargo check -p flux-core --features hadron-plus
cargo test -p flux-core --features hadron-plus --lib -- plus:: license::
```

Trait extension points live in [`crates/flux-core/src/plus.rs`](../crates/flux-core/src/plus.rs):
- `SyncTransport` (`LocalFolderTransport` default vs. zero-knowledge `CloudSyncTransport`)
- `RelayProvider` (`DirectRelayProvider` default vs. per-container/burner proxy relay)
- `BoostRegistry` (`LocalBoostRegistry` / curated inert gallery vs. signed CDN manifests)
- `EntitlementVerifier` (offline Ed25519 verification with 30-day grace + server-side validation)

## 2. Pre-Publish Audit Gate

Before pushing to a public repository or cutting a release:

```sh
node scripts/oss-audit.mjs
node --test scripts/oss-audit.test.mjs
```

If this repository had private history containing local logs or `.claude/` scratch artifacts, create a clean public snapshot or scrub git history before switching repository visibility:

```sh
# Option A: Fresh single-commit public export branch
git checkout --orphan public-v0.3.0
git rm -rf --cached .claude SANDBOX_LOG.md VERDICT.md RESEARCH_PLAN.md AGENTS.md 2>/dev/null || true
git add -A && node scripts/oss-audit.mjs && git commit -m "Hadron Core open-source release (MPL-2.0)"

# Option B: Rewrite history on a cloned mirror with git-filter-repo
# git filter-repo --invert-paths --path .claude --path SANDBOX_LOG.md --path VERDICT.md --path RESEARCH_PLAN.md --path AGENTS.md
```

## 3. Verifying & Cutting macOS Releases

```sh
# Smoke-test release packaging without Keychain signing keys
bash scripts/release.sh --verify-pack /Applications/Hadron.app 0.3.0 /tmp/hadron-pack-check

# Full signed release build + updater archive (Flux_<version>_<arch>.app.tar.gz)
bash scripts/release.sh 0.3.1 "Release notes"
```

Note that auto-update archives keep the `Flux_<version>_<arch>.app.tar.gz` filename prefix verified by `update::signed_for` in `crates/flux-core/src/update.rs`.
