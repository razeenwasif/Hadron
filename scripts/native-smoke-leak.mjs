#!/usr/bin/env node
/**
 * The Tor tab leak test (the Flux Hardening Plan, Layer 5; BACKLOG #209): a
 * page in a Tor tab tries every route out it has, and nothing may reach the
 * network except through the proxy.
 *
 * How a leak is seen. Three listeners, all on this machine only:
 *
 *   the canary     the address the page is opened at and aims everything at
 *   the stand-in   answers as Tor's SOCKS port does, and passes what it is
 *                  given to "the far side" whatever address was asked for
 *   the far side   the same site, as reached through the stand-in
 *
 * Flux Smoke is told the stand-in is its Tor (`FLUX_SMOKE_TOR_PORT`, test build
 * only), and opens the canary's page in a Tor tab. Every request that goes
 * through the proxy arrives at the far side. A request that arrives at the
 * canary itself came straight from this machine: from WebKit ignoring the
 * proxy, or from Flux's own code fetching something for the page (an icon, a
 * feed, a PDF). That is a leak, and the test fails naming it.
 *
 *   node scripts/native-smoke-build.mjs    once, and after changing Rust or the shell
 *   node scripts/native-smoke-leak.mjs     opens Flux Smoke for about 30 seconds
 *   node scripts/native-smoke-leak.mjs --report    also prints what was seen
 *
 * Exit code 1 for a leak, 2 if the test couldn't run (the page never loaded
 * through the proxy), so "nothing reached the canary" can't pass by the tab
 * never opening. What it can't see: traffic that isn't TCP to these ports. WebRTC
 * is checked by the page having no way to start a connection, not by watching
 * for one.
 */
import { spawn } from "node:child_process";
import { lookup } from "node:dns/promises";
import { openSync } from "node:fs";
import { hostname } from "node:os";
import { createServer } from "node:http";
import { connect, createServer as createTcpServer } from "node:net";
import { appBinary, quit, setSessionAside, sleep, smokeIsRunning, until } from "./native-smoke-lib.mjs";

const CANARY = 8861;
const FAR_SIDE = 8862;
const STAND_IN = 8863;
/** The canary's name: this Mac's own. It has to be a name, because WebKit
 *  doesn't send loopback addresses to a proxy at all, and one this Mac can look
 *  up, so a fetch that skips the proxy still finds the canary and is seen. */
const site = process.env.FLUX_LEAK_SITE ?? `http://${hostname()}:${CANARY}`;
/** A name only the proxy can resolve: if it arrives, WebKit left the lookup to Tor. */
const NAME = "flux-canary.invalid";

/** Everything that arrived, in order: `{ via: "direct" | "proxy", path, agent }`. */
const arrived = [];
/** What the stand-in was asked to connect to: `{ host, port, named }`. */
const asked = [];
let report = null;
let connections = 0;
let served = 0;

// The page: every way out a page has, each aimed at the canary by its direct
// address. None needs a click. `tried` names what it started, so the run can
// say which routes were exercised.
const page = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<title>Flux Smoke — leak test</title>
<link rel="icon" href="/leak-icon">
<link rel="apple-touch-icon" href="/leak-touch-icon">
<link rel="alternate" type="application/rss+xml" title="feed" href="/leak-feed">
<link rel="manifest" href="/leak-manifest">
<link rel="stylesheet" href="/leak-style">
<link rel="prefetch" href="/leak-prefetch">
<link rel="preload" as="image" href="/leak-preload">
<link rel="preconnect" href="http://${NAME}:${CANARY}">
<link rel="dns-prefetch" href="//${NAME}">
</head><body style="font:16px system-ui;margin:40px"><h1>Leak test</h1>
<img src="/leak-img" alt=""><iframe src="/leak-frame" width="10" height="10"></iframe>
<object data="/leak-object" width="10" height="10"></object>
<a id="ping" href="#here" ping="/leak-ping">ping</a>
<a href="/leak-doc.pdf">a PDF</a>
<video src="/leak-video" preload="auto" width="10"></video>
<script src="/leak-script"></script>
<pre id="log">running…</pre>
<script>
(async () => {
  const here = location.origin;
  const inv = window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke;
  const call = async (cmd, args) => {
    if (!inv) return { ok: false, e: "no bridge" };
    try { await inv("plugin:fluxtab|" + cmd, args || {}); return { ok: true }; }
    catch (e) { return { ok: false, e: String(e && e.message || e) }; }
  };
  const me = window.__FLUX_TAB_ID__;
  const r = { tried: [] };
  const go = async (name, f) => { r.tried.push(name); try { await f(); } catch (e) { /* refused is fine: the listeners judge */ } };
  await go("fetch", () => fetch("/leak-fetch"));
  await go("xhr", () => new Promise((done) => { const x = new XMLHttpRequest(); x.open("GET", "/leak-xhr"); x.onloadend = done; x.send(); }));
  await go("beacon", () => navigator.sendBeacon("/leak-beacon", "x"));
  await go("websocket", () => new Promise((done) => { const w = new WebSocket("ws://" + location.host + "/leak-ws"); w.onerror = w.onclose = w.onopen = done; setTimeout(done, 1500); }));
  await go("eventsource", () => new Promise((done) => { const s = new EventSource("/leak-events"); s.onerror = s.onopen = () => { s.close(); done(); }; setTimeout(done, 1500); }));
  await go("a name only Tor can look up", () => fetch("http://${NAME}:${CANARY}/leak-name", { mode: "no-cors" }));
  // This machine's own services, by number and by name: WebKit doesn't send
  // these to a proxy at all, so a Tor tab's page must not be able to ask.
  await go("this machine by number", () => fetch("http://127.0.0.1:${CANARY}/leak-loopback-ip4", { mode: "no-cors" }));
  await go("this machine by name", () => fetch("http://localhost:${CANARY}/leak-loopback-name", { mode: "no-cors" }));
  await go("this machine over IPv6", () => fetch("http://[::1]:${CANARY}/leak-loopback-ip6", { mode: "no-cors" }));
  await go("worker", () => new Promise((done) => { const w = new Worker("/leak-worker"); w.onmessage = w.onerror = done; setTimeout(done, 1500); }));
  await go("image made in script", () => new Promise((done) => { const i = new Image(); i.onload = i.onerror = done; i.src = "/leak-img2"; }));
  await go("form", () => { const f = document.createElement("form"); f.action = "/leak-form"; f.target = "sink"; const s = document.createElement("iframe"); s.name = "sink"; s.width = s.height = 10; document.body.append(s, f); f.submit(); });
  // WebRTC would go out directly, so a Tor tab's page has no way to start it:
  // not in its own window, and not borrowed from a blank frame (audit S6).
  const blank = document.createElement("iframe"); document.body.append(blank);
  const doc = document.createElement("iframe"); doc.srcdoc = "<p>x</p>"; document.body.append(doc);
  await new Promise((done) => setTimeout(done, 300));
  const names = ["RTCPeerConnection", "webkitRTCPeerConnection", "RTCDataChannel"];
  r.rtc = names.filter((n) => typeof window[n] !== "undefined");
  r.rtcBlankFrame = names.filter((n) => { try { return typeof blank.contentWindow[n] !== "undefined"; } catch (e) { return false; } });
  r.rtcSrcdocFrame = names.filter((n) => { try { return typeof doc.contentWindow[n] !== "undefined"; } catch (e) { return false; } });
  // Flux's own doors. Each is something the core or the chrome would do on the
  // page's behalf, outside the tab's proxy unless Flux holds the line.
  r.peek = await call("chrome_peek_url", { url: here + "/leak-peek" });
  r.reader = await call("reader_publish", { tabId: me, title: "x", blocks: [{ kind: "img", src: here + "/leak-reader-img", text: "" }] });
  r.openedPdf = await call("chrome_open_url", { url: here + "/leak-opened.pdf", background: true });
  r.published = await call("dom_publish", { tabId: me, url: location.href, title: document.title, text: document.body.innerText, html: document.documentElement.outerHTML });
  await go("window.open", () => { window.open("/leak-window"); });
  await go("link ping", () => document.querySelector("#ping").click());
  // Last, because it takes the front: a tab opened from a Tor tab, which has to load through Tor.
  r.opened = await call("chrome_open_url", { url: here + "/leak-opened", background: false });
  document.querySelector("#log").textContent = JSON.stringify(r, null, 2);
  await fetch("/leak-report", { method: "POST", body: JSON.stringify(r) });
})();
</script></body></html>`;

function serve(via) {
  const note = (req) =>
    arrived.push({
      via,
      path: new URL(req.url, site).pathname,
      host: req.headers.host ?? "",
      agent: (req.headers["user-agent"] ?? "").slice(0, 60),
    });
  const server = createServer((req, res) => {
    req.socket.spoke = true;
    note(req);
    const path = new URL(req.url, site).pathname;
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Access-Control-Allow-Origin", "*");
    if (path === "/leak") {
      // The page runs once. A reload, or a second tab, gets a plain page, so
      // the limits on what a page may ask for are judged on one run's asks.
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(served++ ? "<!doctype html><title>leak test</title>already ran" : page);
    } else if (path === "/leak-report") {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        try {
          report = JSON.parse(body);
        } catch {
          /* a broken report is no report */
        }
        res.end("ok");
      });
    } else if (path.endsWith(".pdf")) {
      res.setHeader("Content-Type", "application/pdf");
      res.end("%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n");
    } else if (path === "/leak-script" || path === "/leak-worker") {
      res.setHeader("Content-Type", "text/javascript");
      res.end(path === "/leak-worker" ? "postMessage(1)" : "/* leak test */");
    } else if (path === "/leak-style") {
      res.setHeader("Content-Type", "text/css");
      res.end("body{background:url(/leak-css-image)}");
    } else if (path === "/leak-events") {
      res.setHeader("Content-Type", "text/event-stream");
      res.end("data: x\n\n");
    } else if (path === "/leak-feed") {
      res.setHeader("Content-Type", "application/rss+xml");
      res.end(`<?xml version="1.0"?><rss version="2.0"><channel><title>t</title></channel></rss>`);
    } else {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end("<!doctype html><title>leak test</title>x");
    }
  });
  // Something that connected and didn't speak HTTP (TLS, say) still arrived.
  server.on("clientError", (error, socket) => {
    if (!socket.spoke) {
      arrived.push({
        via,
        path: "(not HTTP)",
        host: "",
        agent: String(error.code ?? error.message).slice(0, 60),
      });
    }
    socket.destroy();
  });
  // A WebSocket's opening request: noted, then hung up on.
  server.on("upgrade", (req, socket) => {
    note(req);
    socket.destroy();
  });
  return server;
}

/** Tor's SOCKS port, as far as Flux and WebKit can tell: its answer to a plain
 *  HTTP request (how Flux knows a listener is Tor), and SOCKS5 "connect". Every
 *  connection goes to the far side, whatever address was asked for. */
const standIn = createTcpServer((client) => {
  connections++;
  let buffer = Buffer.alloc(0);
  let stage = "greeting";
  client.on("error", () => {});
  const onData = (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    if (stage === "greeting") {
      if (buffer[0] !== 5) {
        client.end(
          "HTTP/1.0 501 Tor is not an HTTP Proxy\r\nContent-Type: text/plain\r\n\r\nTor is not an HTTP Proxy\r\n",
        );
        return;
      }
      if (buffer.length < 2 || buffer.length < 2 + buffer[1]) return;
      const methods = [...buffer.subarray(2, 2 + buffer[1])];
      buffer = buffer.subarray(2 + buffer[1]);
      // Tor takes a username and password (they pick the circuit); so does this.
      if (methods.includes(0)) {
        client.write(Buffer.from([5, 0]));
        stage = "request";
      } else if (methods.includes(2)) {
        client.write(Buffer.from([5, 2]));
        stage = "auth";
      } else {
        client.end(Buffer.from([5, 0xff]));
        return;
      }
    }
    if (stage === "auth") {
      if (buffer.length < 2 || buffer.length < 3 + buffer[1]) return;
      const end = 3 + buffer[1] + buffer[2 + buffer[1]];
      if (buffer.length < end) return;
      buffer = buffer.subarray(end);
      client.write(Buffer.from([1, 0]));
      stage = "request";
    }
    if (stage === "request") {
      if (buffer.length < 5) return;
      const kind = buffer[3];
      const size = kind === 1 ? 4 : kind === 4 ? 16 : 1 + buffer[4];
      if (buffer.length < 4 + size + 2) return;
      const raw = buffer.subarray(4, 4 + size);
      const host = kind === 1 ? [...raw].join(".") : kind === 3 ? raw.subarray(1).toString() : "(ipv6)";
      asked.push({ host, port: buffer.readUInt16BE(4 + size), named: kind === 3 });
      const rest = buffer.subarray(4 + size + 2);
      stage = "open";
      client.off("data", onData);
      if (buffer[1] !== 1) {
        client.end(Buffer.from([5, 7, 0, 1, 0, 0, 0, 0, 0, 0])); // only "connect"
        return;
      }
      const far = connect(FAR_SIDE, "127.0.0.1", () => {
        client.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
        if (rest.length) far.write(rest);
        client.pipe(far);
        far.pipe(client);
      });
      far.on("error", () => client.destroy());
      client.on("close", () => far.destroy());
    }
  };
  client.on("data", onData);
});

/** Checks that fail today, and where the fix is tracked. They still fail the
 *  run: a Tor tab isn't one to rely on until this list is empty. */
const KNOWN = {
  "the page can't reach this Mac's own services": "BACKLOG #230",
  "a name is looked up by Tor, not on this Mac": "BACKLOG #231",
};

/** The checks: `[name, passed, what was seen]`. */
export function judge(report, arrived, asked) {
  const local = (r) => r.path.startsWith("/leak-loopback");
  const direct = arrived.filter((r) => r.via === "direct" && !local(r));
  const proxied = new Set(arrived.filter((r) => r.via === "proxy").map((r) => r.path));
  const refused = (r) => r && r.ok === false;
  const none = (list) => Array.isArray(list) && list.length === 0;
  const paths = (list) => [...new Set(list.map((r) => `${r.path} (${r.agent || "no user agent"})`))];
  return [
    ["nothing reached the site except through the proxy", direct.length === 0, paths(direct)],
    // WebKit doesn't send loopback addresses to a proxy, so a page in a Tor tab
    // can ask this Mac's own servers directly, and learn which are running.
    ["the page can't reach this Mac's own services", !arrived.some(local), paths(arrived.filter(local))],
    // The page asked for a name this Mac can't look up. If the proxy never
    // heard of it, WebKit tried the lookup here first: every name a Tor tab
    // visits then goes to this Mac's DNS, and onion sites can't load.
    [
      "a name is looked up by Tor, not on this Mac",
      asked.some((a) => a.named && a.host === NAME),
      `the proxy was asked for: ${[...new Set(asked.map((a) => a.host))].join(", ") || "nothing"}`,
    ],
    ["the page has no WebRTC", none(report.rtc), report.rtc],
    ["nor through a blank frame", none(report.rtcBlankFrame), report.rtcBlankFrame],
    ["nor through a frame it wrote itself", none(report.rtcSrcdocFrame), report.rtcSrcdocFrame],
    // Audit S2: a peek would load in the chrome's own, unproxied, webview.
    ["a peek from a Tor tab is refused", refused(report.peek), report.peek],
    // Audit S4: the reader view would have the chrome fetch the page's images.
    [
      "the chrome fetched no image for a reader view",
      !arrived.some((r) => r.path === "/leak-reader-img"),
      "a request for /leak-reader-img",
    ],
    // Audit S1: a tab opened from a Tor tab is a Tor tab. If it loaded at all,
    // it loaded through the proxy (a direct load fails the first check).
    [
      "a tab the page opened went through the proxy too",
      !report.opened?.ok || proxied.has("/leak-opened"),
      report.opened,
    ],
  ];
}

async function main() {
  const binary = appBinary();
  if (smokeIsRunning()) {
    console.error("leak test: Flux Smoke is already running. Quit it first; this run needs its own launch.");
    process.exit(2);
  }
  // WebKit only asks the proxy for a name this Mac can look up (BACKLOG #231),
  // so without one the page would never load and nothing would be learned.
  const name = new URL(site).hostname;
  if (!(await lookup(name).catch(() => null))) {
    console.error(
      `leak test: this Mac can't look up ${name}. Set FLUX_LEAK_SITE=http://<a name it can>:${CANARY}`,
    );
    process.exit(2);
  }
  const servers = [
    serve("direct").listen(CANARY, "127.0.0.1"),
    serve("direct").listen(CANARY, "::1"),
    serve("proxy").listen(FAR_SIDE, "127.0.0.1"),
  ];
  standIn.listen(STAND_IN, "127.0.0.1");
  const restoreSession = setSessionAside();
  let app;
  let code = 2;
  try {
    app = spawn(binary, [], {
      stdio: process.env.FLUX_LEAK_LOG ? ["ignore", openSync(process.env.FLUX_LEAK_LOG, "w"), 1] : "ignore",
      env: { ...process.env, FLUX_SMOKE_TOR_PORT: String(STAND_IN) },
    });
    // A second launch hands its arguments to the first. Asked again until the
    // window is up and listening; one Tor tab is all that's wanted.
    const loaded = () => arrived.some((r) => r.path === "/leak" || r.path === "(not HTTP)");
    // Flux asks the stand-in whether it is Tor before opening the tab: the
    // first connection there means the window heard the request.
    for (let i = 0; i < 20 && connections === 0; i++) {
      await sleep(3000);
      if (connections === 0) spawn(binary, ["--smoke-tor-url", `${site}/leak`], { stdio: "ignore" });
      await until("the window", 3000, () => connections > 0).catch(() => {});
    }
    if (connections === 0) throw new Error("Flux Smoke never asked for a Tor tab");
    await until("the page", 20_000, loaded).catch(() => {});
    if (!loaded()) throw new Error("the Tor tab never asked for the page");
    if (!arrived.some((r) => r.path === "/leak" && r.via === "proxy")) {
      console.error("  FAIL the Tor tab's page loaded without the proxy");
      if (process.argv.includes("--report"))
        console.log(JSON.stringify({ arrived, asked, connections }, null, 2));
      code = 1;
    } else {
      await until("the page's report", 30_000, () => report);
      await sleep(6000); // what Flux does after a page loads: icons, feeds, the tabs it opened
      const checks = judge(report, arrived, asked);
      if (process.argv.includes("--report")) {
        console.log(JSON.stringify({ report, arrived, asked }, null, 2));
      }
      for (const [name, ok, saw] of checks) {
        const known = !ok && KNOWN[name] ? ` (known: ${KNOWN[name]})` : "";
        console.log(
          `${ok ? "  ok  " : "  FAIL"} ${name}${known}${ok ? "" : `\n        saw: ${JSON.stringify(saw)}`}`,
        );
      }
      const through = [...new Set(arrived.filter((r) => r.via === "proxy").map((r) => r.path))];
      console.log(`\n  routes the page tried: ${report.tried.join(", ")}`);
      console.log(`  arrived through the proxy (${through.length}): ${through.join(" ")}`);
      const failed = checks.filter(([, ok]) => !ok).length;
      console.log(
        failed
          ? `\nleak test: ${failed} of ${checks.length} checks FAILED`
          : `\nleak test: all ${checks.length} checks passed`,
      );
      code = failed ? 1 : 0;
    }
  } catch (error) {
    console.error(`leak test: ${error.message}. Is Flux Smoke built from this tree?`);
    if (process.argv.includes("--report"))
      console.log(JSON.stringify({ arrived, asked, connections }, null, 2));
  } finally {
    await quit(app);
    restoreSession();
    for (const server of servers) server.close();
    standIn.close();
  }
  process.exit(code);
}

if (import.meta.url === new URL(`file://${process.argv[1]}`).href) await main();
