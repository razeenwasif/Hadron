#!/usr/bin/env node
/**
 * The long run of the hostile-input tests (the Flux Hardening Plan, Phase 1).
 *
 * Every `cargo test` feeds each parser a few hundred damaged inputs from a
 * fixed seed (crates/flux-core/src/hostile.rs). This runs the same tests with
 * many more, from a seed nobody has used, so each run tries inputs no run has
 * tried. A failure prints the rounds and the seed; the same two numbers give
 * the same failing input on any machine:
 *
 *   FLUX_HOSTILE_ROUNDS=<n> FLUX_HOSTILE_SEED=<seed> cargo test -p <crate> <test>
 *
 * It takes minutes of every core, so it belongs on the Mac mini, not here:
 *
 *   nexus cpu --cpus 10 --mem 6 --detach node scripts/hostile-soak.mjs
 *
 *   node scripts/hostile-soak.mjs [--rounds 200000] [--seed 12345]
 *
 * Std tooling only (node and cargo), and no shell, so the same command runs on
 * macOS and Windows.
 */
import { spawnSync } from "node:child_process";
import { randomInt } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const arg = (name, otherwise) => {
  const at = process.argv.indexOf(name);
  return at > 0 ? process.argv[at + 1] : otherwise;
};
const rounds = String(Number(arg("--rounds", "200000")) || 200000);
const seed = String(Number(arg("--seed", "")) || randomInt(1, 2 ** 47));

console.log(`hostile soak: ${rounds} damaged inputs per parser, seed ${seed}`);
const started = Date.now();
// The tests are the ones every crate names `hostile_input::…`.
// A debug build on purpose: it is quicker to make, and it panics on arithmetic
// overflow, which a release build lets wrap. An overflow is a bug either way.
// A job on the cluster doesn't get a login shell's PATH, so cargo may be
// installed and still not found by name: look where rustup puts it too.
const exe = process.platform === "win32" ? "cargo.exe" : "cargo";
const installed = join(process.env.CARGO_HOME ?? join(homedir(), ".cargo"), "bin", exe);
const onPath = spawnSync("cargo", ["--version"], { encoding: "utf8" }).status === 0;
const cargo = onPath ? "cargo" : existsSync(installed) ? installed : null;
const out = process.env.DUET_OUTPUT_DIR;
if (!cargo) {
  const why = `hostile soak: could not run. cargo is not on PATH (${process.env.PATH}) and not at ${installed}. Install Rust on this machine (https://rustup.rs), then run it again.`;
  console.error(why);
  if (out) {
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "hostile-soak.txt"), `${why}\n`);
  }
  process.exit(2);
}
const run = spawnSync(
  cargo,
  ["test", "--workspace", "--locked", "hostile_input", "--", "--test-threads", "4"],
  {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, FLUX_HOSTILE_ROUNDS: rounds, FLUX_HOSTILE_SEED: seed },
    maxBuffer: 256 * 1024 * 1024,
  },
);
const output = `${run.stdout ?? ""}\n${run.stderr ?? ""}`;
const passed = [...output.matchAll(/^test result: ok\. (\d+) passed/gm)].reduce(
  (n, m) => n + Number(m[1]),
  0,
);
const failures = [...output.matchAll(/^test (\S+) \.\.\. FAILED$/gm)].map((m) => m[1]);
const minutes = ((Date.now() - started) / 60000).toFixed(1);
const ok = run.status === 0 && failures.length === 0 && passed > 0;
const unstarted = run.error ? `\ncargo did not run: ${run.error.message}` : "";
const summary = [
  `hostile soak: ${ok ? "passed" : "FAILED"} in ${minutes} min`,
  `rounds ${rounds}, seed ${seed}, ${passed} tests passed, ${failures.length} failed`,
  ...failures.map((name) => `  failed: ${name}`),
  unstarted,
  ok
    ? ""
    : `\nTo see it again:\n  FLUX_HOSTILE_ROUNDS=${rounds} FLUX_HOSTILE_SEED=${seed} cargo test --workspace hostile_input`,
].join("\n");
console.log(summary);
if (!ok) console.log(output.slice(-6000));

// On the cluster, what a job writes here is what comes back (`nexus outputs <id>`).
if (out) {
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "hostile-soak.txt"), `${summary}\n\n${ok ? "" : output}`);
}
process.exit(ok ? 0 : 1);
