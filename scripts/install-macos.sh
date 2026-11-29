#!/usr/bin/env bash
# Build Hadron on macOS and install BOTH:
#   • /Applications/Hadron.app — the double-clickable app (uses the current icon)
#   • ~/.cargo/bin/flux        — the `flux` command (on PATH), for terminal launches:
#                                a shim that runs the app's own binary, so updates reach it
#
# macOS uses the native WKWebView, so per-tab web browsing works here (unlike the
# Linux/WebKitGTK build). Shields uses native WKContentRuleList blocking on macOS.
# Per-request counters, policy switches, HTTPS-only upgrades, and the download
# interceptor still lack macOS support; see README.md for platform limitations.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

say() { printf '\033[1;35m==> %s\033[0m\n' "$*"; }
die() {
  printf '\033[1;31mflux: %s\033[0m\n' "$*" >&2
  exit 1
}

# ── Prerequisites ────────────────────────────────────────────────────────────
say "Checking prerequisites"
[ "$(uname -s)" = "Darwin" ] || die "this script is for macOS; use install-linux.sh / install-windows.ps1 elsewhere."

# Apple's C toolchain / linker (Tauri's Rust deps need it).
if ! xcode-select -p >/dev/null 2>&1; then
  die "Xcode Command Line Tools missing. Install them, then re-run:\n    xcode-select --install"
fi

command -v cargo >/dev/null 2>&1 || die "Rust (cargo) missing. Install it, then re-run:\n    curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh && source \$HOME/.cargo/env"
command -v npm >/dev/null 2>&1 || die "Node.js (npm) missing. Install it, then re-run:\n    brew install node   # or from nodejs.org"

# Rust must be ≥ 1.80 (workspace MSRV).
RUST_VER="$(cargo --version | awk '{print $2}')"
awk -v v="$RUST_VER" 'BEGIN{split(v,a,".");exit !(a[1]>1||(a[1]==1&&a[2]>=80))}' \
  || die "Rust $RUST_VER is too old — Flux needs ≥ 1.80. Update:  rustup update"

# ── Build (app bundle + CLI in one shot) ─────────────────────────────────────
if [ ! -d node_modules ]; then
  say "Installing JS dependencies (npm ci)"
  npm ci
fi

say "Building Hadron.app + the flux binary (release, LTO — takes a few minutes)"
# Strip local build/home/sysroot paths so compiled binaries leak nothing about
# the build machine's filesystem or username, and keep OUT_DIR outside $HOME so
# build.rs env!() macros (e.g. neutron-shell's helper path) stay home-free.
export CARGO_TARGET_DIR="${HADRON_RELEASE_TARGET_DIR:-/tmp/hadron-release-target}"
mkdir -p "$CARGO_TARGET_DIR"
CARGO_HOME_DIR="${CARGO_HOME:-$HOME/.cargo}"
RUST_SYSROOT="$(rustc --print sysroot 2>/dev/null || true)"
REMAP_FLAGS="--remap-path-prefix=$ROOT=/src --remap-path-prefix=$CARGO_TARGET_DIR=/target --remap-path-prefix=$CARGO_HOME_DIR=/cargo --remap-path-prefix=$HOME=/home"
if [ -n "$RUST_SYSROOT" ]; then
  REMAP_FLAGS="$REMAP_FLAGS --remap-path-prefix=$RUST_SYSROOT=/rustc"
fi
export RUSTFLAGS="${RUSTFLAGS:+$RUSTFLAGS }$REMAP_FLAGS"
# `npm run build` == `tauri build`: it runs the frontend build itself (embeds it)
# and produces BOTH <target>/release/flux (the CLI, custom-protocol on) and the
# macOS bundle under <target>/release/bundle/macos/Hadron.app. Only the .app: the
# .dmg isn't installed, and making one drives Finder through AppleScript, which
# can fail and leave its image mounted, stopping the install.
npm run build -- --bundles app

# Where cargo put them: target/ unless CARGO_TARGET_DIR or a cargo config's
# build.target-dir points elsewhere (a shared cache, say). Copying from a fixed
# target/ then installs whatever stale build was last left there.
TARGET_DIR="$(cargo metadata --format-version 1 --no-deps 2>/dev/null |
  sed -n 's/.*"target_directory":"\([^"]*\)".*/\1/p')"
[ -n "$TARGET_DIR" ] || TARGET_DIR="target"

# ── Sign the app bundle ──────────────────────────────────────────────────────
# sign_app, shared with release.sh so an update is signed like an install.
# shellcheck source=macos-sign.sh
. "$ROOT/scripts/macos-sign.sh"

# ── Install the app bundle ───────────────────────────────────────────────────
APP_SRC="$TARGET_DIR/release/bundle/macos/Hadron.app"
if [ -d "$APP_SRC" ]; then
  NEUTRON_HELPER="$(ls -t "$TARGET_DIR"/release/build/neutron-shell-*/out/neutron-macos 2>/dev/null | head -n 1 || true)"
  if [ -n "$NEUTRON_HELPER" ] && [ -x "$NEUTRON_HELPER" ]; then
    install -m 755 "$NEUTRON_HELPER" "$APP_SRC/Contents/MacOS/neutron-macos"
  fi
  SCRIBE_STAGE="$ROOT/../onyx/desktop/scribe-embed"
  if [ -f "$SCRIBE_STAGE/libScribeEmbed.dylib" ]; then
    say "Bundling Scribe (libScribeEmbed.dylib + SwiftUI resource bundles)"
    mkdir -p "$APP_SRC/Contents/Resources/scribe-embed"
    cp "$SCRIBE_STAGE/libScribeEmbed.dylib" "$APP_SRC/Contents/Resources/scribe-embed/"
    for sb in "$SCRIBE_STAGE"/*.bundle; do
      [ -e "$sb" ] || continue
      cp -R "$sb" "$APP_SRC/Contents/Resources/scribe-embed/"
      cp -R "$sb" "$APP_SRC/Contents/Resources/"
    done
  fi
  node "$ROOT/scripts/oss-audit.mjs" --binary "$APP_SRC/Contents/MacOS/flux"
  sign_app "$APP_SRC"
  rm -rf "/Applications/Hadron.app"
  cp -R "$APP_SRC" "/Applications/Hadron.app"
  # Local unsigned build: clear the quarantine flag so Gatekeeper won't block it.
  xattr -dr com.apple.quarantine "/Applications/Hadron.app" 2>/dev/null || true
  say "Installed app: /Applications/Hadron.app"
else
  echo "warn: $APP_SRC not found — the .app bundle didn't build; the CLI is still installed." >&2
fi

# ── Install the CLI ──────────────────────────────────────────────────────────
# A shim that runs the binary inside Hadron.app, rather than a copy of it: an
# update replaces Hadron.app (update.rs), and the `hadron` command (plus legacy
# `flux` alias) runs whatever that now is. Without the app, the binary itself.
DEST="${CARGO_HOME:-$HOME/.cargo}/bin"
mkdir -p "$DEST"
APP_BIN="/Applications/Hadron.app/Contents/MacOS/flux"
rm -f "$DEST/hadron" "$DEST/flux"
if [ -x "$APP_BIN" ]; then
  printf '#!/bin/sh\nexec "%s" "$@"\n' "$APP_BIN" >"$DEST/hadron"
else
  install -m 755 "$TARGET_DIR/release/flux" "$DEST/hadron"
fi
chmod 755 "$DEST/hadron"
printf '#!/bin/sh\nexec "%s/hadron" "$@"\n' "$DEST" >"$DEST/flux"
chmod 755 "$DEST/flux"
say "Installed CLI: $DEST/hadron (compat alias: $DEST/flux)"

echo
if command -v hadron >/dev/null 2>&1; then
  hadron --version || true
  echo "Done — launch Hadron.app from Applications, or run 'hadron' from any directory (hadron example.com · hadron -t)."
else
  echo "Done. Hadron.app is in /Applications. To use the 'hadron' command, add ~/.cargo/bin to PATH:"
  echo "    echo 'export PATH=\"$DEST:\$PATH\"' >> ~/.zshrc && source ~/.zshrc"
fi
