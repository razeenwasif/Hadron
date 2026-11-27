#!/usr/bin/env node
/**
 * The hostile-page check (the Flux Hardening Plan, Layer 8): what a web page
 * can do to Flux through the page bridge, tried for real in the native app.
 *
 * `cargo test` can show that a command refuses bad arguments. It can't show
 * that a page in a real WebKit tab can't reach a command it shouldn't, can't
 * speak for another tab, and can't flood the chrome, because that depends on
 * Tauri's capability files, the webview's label and the running shell. This
 * opens the fixture's `/hostile` page in Flux Smoke (the separate test build,
 * with its own data: docs/native-smoke.md), lets it try, and judges what it
 * reports and what reached the fixture server.
 *
 *   node scripts/native-smoke-build.mjs      once, and after changing Rust or the shell
 *   node scripts/native-smoke-hostile.mjs    opens Flux Smoke for about 20 seconds
 *   node scripts/native-smoke-hostile.mjs --report    also prints what the page saw
 *
 * Exit code 1 if a check fails, 2 if the page never reported (the app didn't
 * start, or the page couldn't run).
 */
import { spawn } from "node:child_process";
import { join } from "node:path";
import { appBinary, quit, root, setSessionAside, sleep, smokeIsRunning, until } from "./native-smoke-lib.mjs";

const base = "http://127.0.0.1:8851";
const requests = async () => (await fetch(`${base}/results`)).json();

/** The checks: `[name, passed, what was seen]`. */
export function judge(report, seen) {
  const refused = (r) => r && r.ok === false;
  const opened = seen.filter((r) => r.path === "/opened" && /[?&]n=/.test(r.query ?? "")).length;
  const errors = [report.spoofTab, report.spoofUrl].map((r) => r?.e ?? "").join(" ");
  return [
    ["a page can't speak for another tab", refused(report.spoofTab), report.spoofTab],
    ["a page can't report another site's address as its own", refused(report.spoofUrl), report.spoofUrl],
    // Audit S24: the refusal used to carry the tab's real address back.
    ["a refusal doesn't hand back the tab's own address", !/127\.0\.0\.1|localhost/.test(errors), errors],
    ...Object.entries(report.open ?? {}).map(([scheme, r]) => [
      `a page can't open a ${scheme}: address`,
      refused(r),
      r,
    ]),
    // Audit S1: twenty asks in a row must not become twenty tabs.
    [
      "a storm of tab opens is cut short",
      report.storm <= 8 && opened <= report.storm,
      `${report.storm} of 20 accepted, ${opened} loaded`,
    ],
    ["an unasked reader view is refused", refused(report.reader), report.reader],
    // Audit S4: the chrome must never fetch an image the page chose.
    [
      "the chrome fetched no image the page chose",
      !seen.some((r) => r.path === "/reader-beacon"),
      "requests to /reader-beacon",
    ],
    ["peeks without a gesture are capped", report.peeks <= 4, `${report.peeks} of 12 accepted`],
    // Audit S25, S26: a page can raise only a few vault prompts.
    ["fill prompts are limited", report.fills <= 8, `${report.fills} of 12 accepted`],
    ["save prompts are limited", report.saves <= 8, `${report.saves} of 12 accepted`],
    ["a page can't call the chrome's own fill command", refused(report.vaultFill), report.vaultFill],
    ["a page can't run a shell command", refused(report.runShell), report.runShell],
    ["Flux still answers after an oversized message", report.alive === true, `alive: ${report.alive}`],
  ];
}

async function main() {
  const binary = appBinary();
  if (smokeIsRunning()) {
    console.error(
      "hostile page: Flux Smoke is already running. Quit it first; this run needs its own launch.",
    );
    process.exit(2);
  }
  const restoreSession = setSessionAside();
  const server = spawn(process.execPath, [join(root, "scripts/native-smoke-server.mjs")], {
    stdio: "ignore",
  });
  let app;
  const stop = async () => {
    await quit(app);
    restoreSession();
    server.kill();
  };
  let code = 2;
  try {
    await until("the fixture server", 8000, async () => (await fetch(`${base}/results`)).ok);
    app = spawn(binary, [`${base}/hostile`], { stdio: "ignore" });
    const report = await until(
      "the hostile page's report",
      90_000,
      async () => (await requests()).find((r) => r.path === "/hostile-report")?.report,
    );
    await sleep(3000); // the tabs it did open, loading
    const seen = await requests();
    if (process.argv.includes("--report")) {
      console.log(JSON.stringify({ report, requests: seen.map((r) => r.path + (r.query ?? "")) }, null, 2));
    }
    const checks = judge(report, seen);
    for (const [name, ok, saw] of checks) {
      console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${ok ? "" : `\n        saw: ${JSON.stringify(saw)}`}`);
    }
    // Recorded, not judged: today the bridge is in the page's own world, which
    // is why the checks above matter. Layer 1's first item makes this "undefined".
    console.log(
      `\n  the page bridge is visible to page script: ${report.bridge === "function" ? "yes" : "no"}`,
    );
    const failed = checks.filter(([, ok]) => !ok).length;
    console.log(
      failed
        ? `\nhostile page: ${failed} of ${checks.length} checks FAILED`
        : `\nhostile page: all ${checks.length} checks passed`,
    );
    code = failed ? 1 : 0;
  } catch (error) {
    console.error(`hostile page: ${error.message}. Is Flux Smoke built from this tree?`);
  } finally {
    await stop();
  }
  process.exit(code);
}

if (import.meta.url === new URL(`file://${process.argv[1]}`).href) await main();
