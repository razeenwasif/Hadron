#!/usr/bin/env node
/**
 * Open-source publish audit gate for Hadron Core.
 * Checks tracked/working text files for personal paths, private IPs/hostnames,
 * signing certificates, private keys, and missing open-core hygiene files.
 *
 * Usage: node scripts/oss-audit.mjs [rootDir]
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "target",
  "dist",
  "dist-preview",
  ".vite",
  ".claude",
  ".gemini",
  ".antigravity",
  ".neutrino",
  "vendor",
  "docs/audit",
  "crates/flux-core/gen",
  "research/papers",
]);

const SKIP_FILES = new Set([
  "SANDBOX_LOG.md",
  "VERDICT.md",
  "RESEARCH_PLAN.md",
  "AGENTS.md",
  "docs/status-plan/index.html",
  "dl-states.png",
  "Cargo.lock",
  "package-lock.json",
  "scripts/oss-audit.mjs",
  "scripts/oss-audit.test.mjs",
]);

const BINARY_EXTS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".mp4",
  ".mov",
  ".ico",
  ".icns",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".pdf",
  ".bin",
  ".zip",
  ".tar",
  ".gz",
  ".sqlite",
  ".db",
]);

const ALLOWED_MAC_USERS = new Set([
  "me",
  "you",
  "u",
  "x",
  "a",
  "preview",
  "runner",
  "ci",
  "example",
  "user",
  "...",
]);

const RULES = [
  {
    id: "personal-linux-home",
    re: /\/home\/amaterasu\b/g,
    msg: "Personal Linux home path (/home/amaterasu)",
  },
  {
    id: "personal-hostname",
    re: /\b(tsukuyomi|kagutsuchi)\b/gi,
    msg: "Personal workstation hostname",
  },
  {
    id: "personal-email",
    re: /(?:razeen\.wasif66@gmail\.com|razeen…@gmail\.com|razeen@example\.com)/gi,
    msg: "Personal or placeholder personal email address",
  },
  {
    id: "tailscale-ip",
    re: /\b(?:100\.97\.247\.34|100\.123\.2\.114|100\.109\.107\.16|100\.88\.173\.94|100\.108\.253\.94)\b/g,
    msg: "Personal Tailscale CGNAT IP",
  },
  {
    id: "apple-cert-id",
    re: /\b(?:C63K728GC6|J734XFZSZ9|F425EBEF029D5AD6AA1AFB329656F6F23960A9D9)\b/g,
    msg: "Apple Developer certificate or team identifier",
  },
  {
    id: "private-key-block",
    re: /-----BEGIN (?:RSA |EC |OPENSSH |ED25519 |DSA |ENCRYPTED )?PRIVATE KEY-----/g,
    msg: "Private key material",
  },
  {
    id: "personal-bundle-id",
    re: /\bdev\.razeen\.[a-z0-9._-]+/gi,
    msg: "Personal macOS bundle identifier",
  },
  {
    id: "personal-device-name",
    re: /\b(Izanagi|Izanami)\b/g,
    msg: "Personal device name",
  },
  {
    id: "tailscale-magicdns",
    re: /\b[a-z0-9-]+\.tail[a-f0-9]+\.ts\.net\b/gi,
    msg: "Personal Tailscale MagicDNS hostname",
  },
  {
    id: "stripe-api-key",
    re: /\b[sr]k_(?:live|test)_[0-9A-Za-z]{16,}\b/g,
    msg: "Stripe secret or restricted API key",
  },
  {
    id: "stripe-webhook-secret",
    re: /\bwhsec_[0-9A-Za-z]{16,}\b/g,
    msg: "Stripe webhook signing secret",
  },
];

export function auditWorkflow(relPath, text) {
  const findings = [];
  const lines = text.split(/\r?\n/);
  const hasTopPermissions = lines.some((l) => /^permissions:\s*/.test(l));
  if (!hasTopPermissions) {
    findings.push({
      file: relPath,
      line: 1,
      rule: "workflow-missing-permissions",
      match: "permissions:",
      message: "GitHub workflow missing top-level least-privilege permissions block",
    });
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNo = i + 1;
    if (/^\s*(?:-\s*)?uses:\s*/.test(line)) {
      const m = /uses:\s*([^\s#]+)/.exec(line);
      const ref = m ? m[1] : line.trim();
      if (!/@[0-9a-f]{40}\b/.test(ref)) {
        findings.push({
          file: relPath,
          line: lineNo,
          rule: "workflow-unpinned-action",
          match: ref,
          message: `Action reference must be pinned to a 40-char commit SHA (${ref})`,
        });
      }
      if (/actions\/checkout@/.test(ref)) {
        let hasPersistFalse = false;
        for (let j = i + 1; j < Math.min(lines.length, i + 8); j++) {
          if (/^\s*-\s/.test(lines[j]) || /^\s{0,4}[a-z_-]+:/.test(lines[j])) break;
          if (/persist-credentials:\s*false/.test(lines[j])) {
            hasPersistFalse = true;
            break;
          }
        }
        if (!hasPersistFalse) {
          findings.push({
            file: relPath,
            line: lineNo,
            rule: "workflow-persist-credentials",
            match: ref,
            message: "actions/checkout must set persist-credentials: false",
          });
        }
      }
    }
    if (/^\s*(?:contents|id-token|actions|security-events|packages|deployments):\s*write\b/.test(line) || /permissions:\s*write-all/.test(line)) {
      findings.push({
        file: relPath,
        line: lineNo,
        rule: "workflow-missing-permissions",
        match: line.trim(),
        message: "Workflow grants overly broad write permissions",
      });
    }
    if (/\bpull_request_target\b/.test(line) || /\$\{\{\s*github\.event\.[^}]*\.(?:title|body|head_ref|comment)\b/.test(line)) {
      findings.push({
        file: relPath,
        line: lineNo,
        rule: "workflow-pwn-request",
        match: line.trim(),
        message: "Dangerous pull_request_target or untrusted PR metadata interpolation",
      });
    }
  }
  return findings;
}

export function scanBinaryBuffer(label, buf) {
  const strings = [];
  let start = -1;
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i];
    if (b >= 0x20 && b <= 0x7e) {
      if (start === -1) start = i;
    } else if (start !== -1) {
      if (i - start >= 6) strings.push(buf.toString("ascii", start, i));
      start = -1;
    }
  }
  if (start !== -1 && buf.length - start >= 6) {
    strings.push(buf.toString("ascii", start, buf.length));
  }
  const findings = scanText(label, strings.join("\n"));
  return findings.filter((f) => {
    if (f.rule !== "private-key-block") return true;
    const run = strings[f.line - 1] || "";
    const markers =
      run.match(/-----BEGIN (?:RSA |EC |OPENSSH |ED25519 |DSA |ENCRYPTED )?PRIVATE KEY-----/g) || [];
    // Static PEM parser tables (e.g. russh) concatenate >=2 BEGIN headers with no key body.
    return markers.length < 2;
  });
}

export function auditBinary(binaryPath) {
  const abs = resolve(binaryPath);
  const buf = readFileSync(abs);
  return scanBinaryBuffer(binaryPath, buf);
}

export function scanText(relPath, text) {
  const findings = [];
  const lines = text.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNo = i + 1;

    for (const rule of RULES) {
      if (rule.id === "private-key-block" && relPath === "crates/flux-agent/src/steps.rs" && line.includes("MIIEow")) {
        continue;
      }
      rule.re.lastIndex = 0;
      const m = rule.re.exec(line);
      if (m) {
        findings.push({ file: relPath, line: lineNo, rule: rule.id, match: m[0], message: rule.msg });
      }
    }

    const macHomeRe = /\/Users\/([A-Za-z0-9._-]+)/g;
    let mm;
    while ((mm = macHomeRe.exec(line)) !== null) {
      const user = mm[1];
      if (!ALLOWED_MAC_USERS.has(user.toLowerCase())) {
        findings.push({
          file: relPath,
          line: lineNo,
          rule: "personal-macos-home",
          match: mm[0],
          message: `Non-generic macOS user home path (/Users/${user})`,
        });
      }
    }
  }
  return findings;
}

function walkFiles(rootDir, curDir = rootDir, out = []) {
  for (const name of readdirSync(curDir)) {
    const abs = join(curDir, name);
    const rel = relative(rootDir, abs).replace(/\\/g, "/");
    if (SKIP_DIRS.has(name) || SKIP_DIRS.has(rel)) continue;
    let st;
    try {
      st = statSync(abs);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      walkFiles(rootDir, abs, out);
    } else if (st.isFile()) {
      if (SKIP_FILES.has(rel)) continue;
      if (BINARY_EXTS.has(extname(name).toLowerCase())) continue;
      if (st.size > 4 * 1024 * 1024) continue;
      out.push({ abs, rel });
    }
  }
  return out;
}

export function runAudit(rootDir) {
  const root = resolve(rootDir);
  const findings = [];
  let scanned = 0;

  // Verify required open-core files & .gitignore rules.
  const licensePath = join(root, "LICENSE");
  if (!existsSync(licensePath) || !readFileSync(licensePath, "utf8").includes("Mozilla Public License")) {
    findings.push({ file: "LICENSE", line: 1, rule: "license-check", match: "LICENSE", message: "Missing MPL-2.0 LICENSE" });
  }
  if (!existsSync(join(root, "TRADEMARK.md"))) {
    findings.push({ file: "TRADEMARK.md", line: 1, rule: "trademark-check", match: "TRADEMARK.md", message: "Missing TRADEMARK.md" });
  }
  const gitignorePath = join(root, ".gitignore");
  const gitignore = existsSync(gitignorePath) ? readFileSync(gitignorePath, "utf8") : "";
  for (const req of [".claude/", "SANDBOX_LOG.md", "crates/flux-core/gen"]) {
    if (!gitignore.includes(req)) {
      findings.push({ file: ".gitignore", line: 1, rule: "gitignore-check", match: req, message: `.gitignore missing '${req}'` });
    }
  }

  for (const { abs, rel } of walkFiles(root)) {
    const raw = readFileSync(abs);
    if (raw.includes(0)) continue; // binary content guard
    scanned++;
    const text = raw.toString("utf8");
    findings.push(...scanText(rel, text));
    if (rel.startsWith(".github/workflows/") && (rel.endsWith(".yml") || rel.endsWith(".yaml"))) {
      findings.push(...auditWorkflow(rel, text));
    }
  }

  return { scanned, findings };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args[0] === "--binary") {
    const target = args[1];
    if (!target) {
      console.error("Usage: node scripts/oss-audit.mjs --binary <path>");
      process.exit(2);
    }
    const findings = auditBinary(target);
    if (findings.length > 0) {
      console.error(`OSS binary audit FAILED (${findings.length} finding(s) in ${target}):`);
      for (const f of findings.slice(0, 50)) {
        console.error(`  ${f.file} [${f.rule}] ${f.message} (${f.match})`);
      }
      process.exit(1);
    }
    console.log(`OSS binary audit OK — ${target} scanned, 0 findings.`);
    process.exit(0);
  }
  const root = args[0] || ".";
  const { scanned, findings } = runAudit(root);
  if (findings.length > 0) {
    console.error(`OSS audit FAILED (${findings.length} finding(s) across ${scanned} files):`);
    for (const f of findings.slice(0, 50)) {
      console.error(`  ${f.file}:${f.line} [${f.rule}] ${f.message} (${f.match})`);
    }
    process.exit(1);
  }
  console.log(`OSS audit OK — ${scanned} files scanned, 0 findings.`);
}
