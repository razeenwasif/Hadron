import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { auditWorkflow, runAudit, scanBinaryBuffer, scanText } from "./oss-audit.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("scanText catches personal paths, hostnames, IPs, certs, and private keys", () => {
  const samples = [
    ["mac-home.md", "/Users/alicehome/Github/flux/Cargo.toml", "personal-macos-home"],
    ["linux-home.ts", 'const p = "/home/amaterasu/Vault";', "personal-linux-home"],
    ["host.ts", 'const h = "remote://kagutsuchi/Users/you";', "personal-hostname"],
    ["ip.md", "fetch('http://100.97.247.34/')", "tailscale-ip"],
    ["cert.log", "teamID='C63K728GC6'", "apple-cert-id"],
    ["key.pem", "-----BEGIN OPENSSH PRIVATE KEY-----", "private-key-block"],
    ["stripe-sk.ts", 'const k = "sk_live_abcdefghijklmnop1234";', "stripe-api-key"],
    ["stripe-rk.ts", 'const r = "rk_test_abcdefghijklmnop1234";', "stripe-api-key"],
    ["stripe-wh.env", "STRIPE_WEBHOOK_SECRET=whsec_abcdefghijklmnop1234", "stripe-webhook-secret"],
  ];

  for (const [file, text, rule] of samples) {
    const out = scanText(file, text);
    assert.ok(
      out.some((f) => f.rule === rule),
      `expected ${rule} on ${file}, got ${JSON.stringify(out)}`,
    );
  }
});

test("scanText allows generic fixtures and public GitHub repository URLs", () => {
  const safe = [
    'const path = "/Users/me/Books/paper.pdf";',
    'const work = "/Users/you/Github/Hadron";',
    'const remote = "remote://workstation/Users/you/Research";',
    'const cgnat = "http://100.64.0.42/test";',
    'const docExample = "rk_test_... and whsec_... and price_...";',
    'repository = "https://github.com/razeenwasif/Hadron"',
  ].join("\n");
  assert.deepEqual(scanText("safe.ts", safe), []);
});

test("workspace passes open-source publish audit cleanly", () => {
  const res = runAudit(REPO_ROOT);
  assert.ok(res.scanned > 100, `expected >100 scanned files, got ${res.scanned}`);
  assert.deepEqual(res.findings, []);
});

test("auditWorkflow enforces SHA pinning, permissions, and persist-credentials", () => {
  const bad = [
    "on: pull_request_target",
    "jobs:",
    "  test:",
    "    steps:",
    "      - uses: actions/checkout@v4",
    "      - run: echo ${{ github.event.pull_request.title }}",
  ].join("\n");
  const rules = new Set(auditWorkflow(".github/workflows/bad.yml", bad).map((f) => f.rule));
  assert.ok(rules.has("workflow-missing-permissions"));
  assert.ok(rules.has("workflow-unpinned-action"));
  assert.ok(rules.has("workflow-persist-credentials"));
  assert.ok(rules.has("workflow-pwn-request"));

  const good = [
    "on: [push]",
    "permissions:",
    "  contents: read",
    "jobs:",
    "  test:",
    "    steps:",
    "      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262",
    "        with:",
    "          persist-credentials: false",
  ].join("\n");
  assert.deepEqual(auditWorkflow(".github/workflows/good.yml", good), []);
});

test("scanBinaryBuffer flags leaked build paths and personal bundle IDs", () => {
  const dirty = Buffer.from(
    "\0/Users/alicehome/.cargo/registry/src/foo.rs\0dev.razeen.lyra\0-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk=\0",
  );
  const rules = new Set(scanBinaryBuffer("flux", dirty).map((f) => f.rule));
  assert.ok(rules.has("personal-macos-home"));
  assert.ok(rules.has("personal-bundle-id"));
  assert.ok(rules.has("private-key-block"));

  const clean = Buffer.from(
    "\0/src/crates/flux-core/src/main.rs\0/cargo/registry/src/foo.rs\0-----BEGIN OPENSSH PRIVATE KEY----------BEGIN RSA PRIVATE KEY-----\0",
  );
  assert.deepEqual(scanBinaryBuffer("flux", clean), []);
});
