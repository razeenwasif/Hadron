/**
 * What the automated native checks share (native-smoke-hostile.mjs,
 * native-smoke-leak.mjs): finding Flux Smoke, waiting, and giving a run an
 * empty session of its own.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

if (process.platform !== "darwin") throw new Error("The native smoke build targets macOS.");
export const root = fileURLToPath(new URL("../", import.meta.url));
export const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** Flux Smoke's executable: `--app <bundle>`, or the one cargo built. */
export function appBinary() {
  const flag = process.argv.indexOf("--app");
  let app = flag > 0 ? process.argv[flag + 1] : null;
  if (!app) {
    const meta = JSON.parse(
      execFileSync("cargo", ["metadata", "--format-version", "1", "--no-deps"], {
        cwd: root,
        encoding: "utf8",
      }),
    );
    app = join(meta.target_directory, "debug/bundle/macos/Flux Smoke.app");
  }
  const dir = join(app, "Contents/MacOS");
  if (!existsSync(dir))
    throw new Error(`No Flux Smoke at ${app}. Build it: node scripts/native-smoke-build.mjs`);
  return join(dir, readdirSync(dir)[0]);
}

/** Whether a Flux Smoke is running. A run needs its own launch: a second one
 *  would only hand its arguments to the first. */
export function smokeIsRunning() {
  try {
    execFileSync("pgrep", ["-f", "Flux Smoke.app/Contents/MacOS"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/** `probe()` every quarter second until it returns something, or throw. */
export async function until(what, limit, probe) {
  const end = Date.now() + limit;
  while (Date.now() < end) {
    try {
      const value = await probe();
      if (value) return value;
    } catch {
      /* not up yet */
    }
    await sleep(250);
  }
  throw new Error(`timed out waiting for ${what}`);
}

const session = join(homedir(), "Library/Application Support/dev.flux.smoke/session.json");
const aside = `${session}.set-aside`;

/** Flux Smoke's saved session, set aside: the run starts from an empty one, so
 *  what a test page opens doesn't pile up in it (and reopen, and run again)
 *  run after run. Call the returned function once the app has quit. */
export function setSessionAside() {
  if (existsSync(session) && !existsSync(aside)) renameSync(session, aside);
  return () => {
    if (existsSync(aside)) renameSync(aside, session);
  };
}

/** Ask the app to quit, wait for it, and insist after five seconds. */
export async function quit(app) {
  if (!app || app.exitCode !== null) return;
  const gone = new Promise((done) => app.once("exit", done));
  app.kill();
  await Promise.race([gone, sleep(5000).then(() => app.kill("SIGKILL"))]);
  await sleep(300);
}
