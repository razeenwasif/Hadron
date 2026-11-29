/**
 * The welcome & first-run setup flow: 5 quiet matte-charcoal steps, each
 * skippable, preserving all existing import/sites/agent/form-help IPC and
 * localStorage state. openWelcome(0) starts at Welcome, openWelcome(1) at Import.
 */
import { invoke } from "@tauri-apps/api/core";
import {
  For,
  Match,
  Show,
  Switch,
  createMemo,
  createSignal,
  onCleanup,
  onMount,
  type Component,
} from "solid-js";

import type {
  AxionStatus,
  FormHelpPrefs,
  FoundBrowser,
  ImportPick,
  ImportResult,
  SiteSuggestion,
  VaultImportReport,
  VaultStatus,
} from "./bindings.gen";
import { holdDialog } from "./dialogs";
import { keyOf } from "./keyLabel";
import { PASSWORD_MANAGERS, bytesToBase64 } from "./pwImportMeta";
import "./Welcome.css";

const FEATURED_BROWSERS: { id: string; name: string }[] = [
  { id: "chrome", name: "Chrome" },
  { id: "safari", name: "Safari" },
  { id: "firefox", name: "Firefox" },
  { id: "edge", name: "Edge" },
  { id: "brave", name: "Brave" },
];

const STEPS = ["Hadron", "Import", "Pinned sites", "Agent", "Shortcuts"];

/** The new tab's shortcut tiles (StartPage.tsx keeps them in flux.shortcuts). */
type Shortcut = { label: string; url: string; tint: string };
const TINTS = ["#7b61ff", "#ec4be0", "#2ff3ff", "#ff9f45", "#ff6b4a", "#5ce08a", "#f3b6d3", "#c9b5ff"];
const MAX_PINS = 8;

const fmt = (n: number) => n.toLocaleString();
const plural = (n: number, one: string, many = `${one}s`) => `${fmt(n)} ${n === 1 ? one : many}`;

/** Two letters per tile, none the same: GitHub "GI", GitLab "GT". */
const labels = (hosts: string[]): string[] => {
  const used = new Set<string>();
  return hosts.map((host) => {
    const n =
      (host.replace(/^www\./, "").split(".")[0] ?? host).toUpperCase().replace(/[^A-Z0-9]/g, "") || "?";
    const tries = [...n.slice(1)]
      .map((c) => n.charAt(0) + c)
      .concat([...Array(9)].map((_, i) => n.charAt(0) + (i + 1)));
    const label = tries.find((t) => !used.has(t)) ?? n.slice(0, 2);
    used.add(label);
    return label;
  });
};

const Welcome: Component<{ start: number; onClose: () => void }> = (props) => {
  const [step, setStep] = createSignal(Math.min(Math.max(props.start, 0), STEPS.length - 1));
  const release = holdDialog();
  onCleanup(release);
  let card!: HTMLDivElement;
  const next = () => (step() < STEPS.length - 1 ? setStep(step() + 1) : props.onClose());

  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      props.onClose();
    }
  };
  onMount(() => window.addEventListener("keydown", onKey));
  onCleanup(() => window.removeEventListener("keydown", onKey));

  const focusStep = () =>
    queueMicrotask(() =>
      card?.querySelector<HTMLElement>(".wl-body input, .wl-body button, .wl-primary")?.focus(),
    );

  // ── 0. Name ──
  const [name, setName] = createSignal(localStorage.getItem("flux.user.name") ?? "");
  const saveName = () => {
    const v = name().trim();
    if (v) localStorage.setItem("flux.user.name", v);
    else localStorage.removeItem("flux.user.name");
  };

  // ── 1. Import ──
  const [browsers, setBrowsers] = createSignal<FoundBrowser[] | null>(null);
  const [picked, setPicked] = createSignal<Record<string, string>>({});
  const [bring, setBring] = createSignal({ bookmarks: true, history: true, pinned: true, tabGroups: true });
  const [importing, setImporting] = createSignal(false);
  const [imported, setImported] = createSignal<ImportResult | null>(null);

  // ── 1b. Passwords → Axion ──
  const [axion, setAxion] = createSignal<AxionStatus | null>(null);
  const [vaultSt, setVaultSt] = createSignal<VaultStatus | null>(null);
  const [pwManager, setPwManager] = createSignal("bitwarden");
  const [pwFile, setPwFile] = createSignal<{ name: string; b64: string } | null>(null);
  const [pwPassphrase, setPwPassphrase] = createSignal("");
  const [vaultUnlockPw, setVaultUnlockPw] = createSignal("");
  const [pwBusy, setPwBusy] = createSignal(false);
  const [pwResult, setPwResult] = createSignal<{ text: string; err?: boolean } | null>(null);
  let pwFileInput!: HTMLInputElement;

  const refreshVaultState = () => {
    void invoke<AxionStatus>("axion_status")
      .then(setAxion)
      .catch(() => setAxion(null));
    void invoke<VaultStatus>("vault_status")
      .then(setVaultSt)
      .catch(() => setVaultSt(null));
  };

  const scan = () => {
    setBrowsers(null);
    void invoke<FoundBrowser[]>("import_scan")
      .then((list) => {
        setBrowsers(list);
        const pick: Record<string, string> = {};
        for (const b of list) {
          const p = b.profiles.find((x) => x.in_use) ?? b.profiles[0];
          if (b.state === "ready" && p && (p.bookmarks || p.history || p.pinned || p.tab_groups)) {
            pick[b.id] = p.dir;
          }
        }
        setPicked(pick);
      })
      .catch(() => setBrowsers([]));
  };

  const allBrowsers = createMemo<FoundBrowser[]>(() => {
    const list = browsers() ?? [];
    const byId = new Map(list.map((b) => [b.id, b]));
    const ordered: FoundBrowser[] = FEATURED_BROWSERS.map(
      (f) =>
        byId.get(f.id) ?? {
          id: f.id,
          name: f.name,
          state: "missing",
          detail: "Not installed",
          profiles: [],
        },
    );
    for (const b of list) {
      if (!FEATURED_BROWSERS.some((f) => f.id === b.id)) ordered.push(b);
    }
    return ordered;
  });
  const readyBrowsers = createMemo(() => (browsers() ?? []).filter((b) => b.state === "ready"));
  const lockedBrowsers = createMemo(() => (browsers() ?? []).filter((b) => b.state === "locked"));
  const selectedManagerObj = createMemo(
    () => PASSWORD_MANAGERS.find((m) => m.id === pwManager()) ?? PASSWORD_MANAGERS[0]!,
  );
  const pwNeedsPassphrase = () => {
    const n = pwFile()?.name ?? "";
    return /\.(pgp|gpg|fluxvault)$/i.test(n);
  };

  const unlockForImport = async () => {
    if (!vaultUnlockPw()) return;
    setPwResult(null);
    try {
      await invoke("vault_unlock", { password: vaultUnlockPw() });
      setVaultUnlockPw("");
      refreshVaultState();
    } catch (e) {
      setPwResult({ text: String(e), err: true });
    }
  };

  const handlePwFilePick = async (file: File | undefined) => {
    if (!file) return;
    setPwResult(null);
    const b64 = bytesToBase64(await file.arrayBuffer());
    setPwFile({ name: file.name, b64 });
  };

  const runPasswordImport = async () => {
    const f = pwFile();
    if (!f) return;
    setPwBusy(true);
    setPwResult(null);
    try {
      const rep = await invoke<VaultImportReport>("vault_import_passwords_data", {
        filename: f.name,
        contentBase64: f.b64,
        passphrase: pwNeedsPassphrase() ? pwPassphrase() : null,
      });
      setPwFile(null);
      setPwPassphrase("");
      if (pwFileInput) pwFileInput.value = "";
      refreshVaultState();
      const target = rep.axion_connected
        ? `synced to Axion ✓`
        : "saved to Hadron Vault";
      setPwResult({
        text: `Imported ${plural(rep.imported, "login")} · ${target}.`,
      });
    } catch (e) {
      setPwResult({ text: String(e), err: true });
    } finally {
      setPwBusy(false);
    }
  };
  const profileOf = (b: FoundBrowser) => b.profiles.find((p) => p.dir === picked()[b.id]);
  const chosen = createMemo(() => readyBrowsers().filter((b) => picked()[b.id]));

  const totals = createMemo(() => {
    let bookmarks = 0;
    let history = 0;
    let pinned = 0;
    let tabGroups = 0;
    for (const b of chosen()) {
      const p = profileOf(b);
      bookmarks += p?.bookmarks ?? 0;
      history += p?.history ?? 0;
      pinned += p?.pinned ?? 0;
      tabGroups += p?.tab_groups ?? 0;
    }
    return { bookmarks, history, pinned, tabGroups };
  });

  const bookmarkFrom = () =>
    chosen()
      .filter((b) => profileOf(b)?.bookmarks)
      .map((b) => b.name);

  const runImport = async () => {
    const picks: ImportPick[] = chosen().map((b) => ({ browser: b.id, dir: picked()[b.id]! }));
    const b = bring();
    if (!picks.length || !(b.bookmarks || b.history || b.pinned || b.tabGroups)) return;
    setImporting(true);
    try {
      const r = await invoke<ImportResult>("import_run", {
        picks,
        bookmarks: bring().bookmarks,
        history: bring().history,
        pinned: bring().pinned,
        tabGroups: bring().tabGroups,
      });
      setImported(r);
      window.dispatchEvent(new Event("flux:bookmarks-changed"));
      loadSites();
    } catch (e) {
      setImported({ bookmarks: 0, history: 0, pinned: 0, tab_group_pages: 0, failed: [String(e)] });
    } finally {
      setImporting(false);
    }
  };

  const importSummary = () => {
    const r = imported()!;
    const parts = [
      r.bookmarks && plural(r.bookmarks, "bookmark"),
      r.history && plural(r.history, "page"),
      r.pinned && plural(r.pinned, "pinned site"),
      r.tab_group_pages && plural(r.tab_group_pages, "page") + " from saved tab groups",
    ].filter(Boolean);
    return parts.length ? `Brought ${parts.join(", ")}.` : "Nothing new to bring: it's all here already.";
  };

  // ── 2. Pinned sites ──
  const [sites, setSites] = createSignal<SiteSuggestion[] | null>(null);
  const savedShortcuts = (): Shortcut[] | null => {
    try {
      const s = localStorage.getItem("flux.shortcuts");
      return s ? (JSON.parse(s) as Shortcut[]) : null;
    } catch {
      return null;
    }
  };
  const [pins, setPins] = createSignal<string[]>([]);
  const loadSites = () =>
    void invoke<SiteSuggestion[]>("import_top_sites", { limit: 16 })
      .then((s) => {
        setSites(s);
        const saved = savedShortcuts();
        setPins(saved?.length ? saved.map((x) => x.url) : s.slice(0, 5).map((x) => x.url));
      })
      .catch(() => setSites([]));

  const hostOf = (url: string) => {
    try {
      return new URL(url).hostname.replace(/^www\./, "");
    } catch {
      return url;
    }
  };

  const tiles = createMemo(() => {
    const list = [...(sites() ?? [])];
    for (const s of savedShortcuts() ?? []) {
      if (!list.some((x) => hostOf(x.url) === hostOf(s.url))) {
        list.push({ url: s.url, host: hostOf(s.url), title: s.label });
      }
    }
    return list;
  });

  const tileLabels = createMemo(() => {
    const hosts = tiles().map((t) => t.host);
    const tags = labels(hosts);
    return new Map(hosts.map((h, i) => [h, tags[i]!]));
  });

  const togglePin = (url: string) =>
    setPins((p) => (p.includes(url) ? p.filter((u) => u !== url) : p.length < MAX_PINS ? [...p, url] : p));

  const savePins = () => {
    if (!sites()) return;
    const tags = labels(pins().map(hostOf));
    const list: Shortcut[] = pins().map((url, i) => ({
      label: tags[i]!,
      url,
      tint: TINTS[i % TINTS.length]!,
    }));
    localStorage.setItem("flux.shortcuts", JSON.stringify(list));
    window.dispatchEvent(new Event("flux:shortcuts-changed"));
  };

  // ── 3. Agent & Form Help ──
  const [models, setModels] = createSignal<string[] | null>(null);
  const [formHelp, setFormHelp] = createSignal<FormHelpPrefs | null>(null);
  const toggleFormHelp = () => {
    const p = formHelp();
    if (!p) return;
    void invoke<FormHelpPrefs>("formhelp_set_settings", { prefs: { ...p, enabled: !p.enabled } })
      .then(setFormHelp)
      .catch(() => {});
  };

  onMount(() => {
    scan();
    refreshVaultState();
    loadSites();
    void invoke<string[]>("agent_models")
      .then(setModels)
      .catch(() => setModels([]));
    void invoke<FormHelpPrefs>("formhelp_settings", {})
      .then(setFormHelp)
      .catch(() => {});
    focusStep();
  });

  const go = (to: number) => {
    if (step() === 0) saveName();
    if (step() === 2) savePins();
    setStep(to);
    focusStep();
  };

  const primary = () => {
    if (step() === 0) saveName();
    if (step() === 2) savePins();
    next();
    focusStep();
  };

  const primaryLabel = () => (step() === STEPS.length - 1 ? "Start browsing" : "Continue");

  const shortcuts = () => [
    { keys: "⌘T", desc: "A new tab. Type a place, or words to search." },
    {
      keys: keyOf("palette") || "⌘K",
      desc: "Open the launcher: tabs, history, notes, and every command (@tabs, @history, @notes, >).",
    },
    { keys: "⌘,", desc: "Settings, including passwords, sync, and updates." },
    {
      keys: keyOf("toggle-agent") || "⌘⇧A",
      desc: "Local AI agent in a side panel beside the page.",
    },
    {
      keys: "⌘↵ · ⌥↵",
      desc: "Open a launcher result in the background, or keep what you typed as a task.",
    },
    { keys: "⌘1–9", desc: "Jump straight to an open tab or space by number." },
    { keys: "Esc", desc: "Close overlays and return straight to the page." },
  ];

  return (
    <div class="wl-scrim">
      <div class="wl-glow" aria-hidden="true" />
      <div class="wl" role="dialog" aria-modal="true" aria-labelledby="wl-title" ref={card}>
        <header class="wl-top" data-tauri-drag-region>
          <button
            type="button"
            class="wl-close"
            aria-label="Close setup"
            title="Close setup (Esc)"
            onClick={props.onClose}
          >
            ✕
          </button>
        </header>

        <section class="wl-main">
          <div classList={{ "wl-body": true, "wl-center": step() === 0 }}>
            <Switch>
              <Match when={step() === 0}>
                <img class="wl-logo" src="/hadron-logo.png" alt="Hadron" />
                <h1 id="wl-title">Hadron</h1>
                <p class="wl-sub">
                  A browser with nothing in the way. Native WebKit, local AI, terminal workspace, and as
                  little around the page as we could manage.
                </p>
                <label class="wl-name">
                  <span class="wl-sr">Your name</span>
                  <input
                    value={name()}
                    placeholder="What should Hadron call you? (optional)"
                    autocomplete="given-name"
                    onInput={(e) => setName(e.currentTarget.value)}
                    onKeyDown={(e) => e.key === "Enter" && primary()}
                  />
                </label>
              </Match>

              <Match when={step() === 1}>
                <h1 id="wl-title">Bring things over.</h1>
                <p class="wl-sub">
                  <Show when={browsers()} fallback="Looking for other browsers on this Mac…">
                    {(list) =>
                      list().some((b) => b.state === "ready")
                        ? "Bookmarks, history, and saved tab groups come along. Nothing in the other browser changes."
                        : "Hadron couldn't read another browser automatically. You can import again anytime in Settings → Data."
                    }
                  </Show>
                </p>

                <Show when={browsers()}>
                  <div class="wl-seg-row">
                    <div class="wl-seg" role="group" aria-label="Browsers to import">
                      <For each={allBrowsers()}>
                        {(b) => {
                          const isReady = () => b.state === "ready";
                          const isLocked = () => b.state === "locked";
                          const on = () => isReady() && !!picked()[b.id];
                          const p = () => profileOf(b) ?? b.profiles.find((x) => x.in_use) ?? b.profiles[0];
                          return (
                            <button
                              type="button"
                              classList={{
                                "wl-seg-btn": true,
                                on: on(),
                                "is-locked": isLocked(),
                                "is-unavailable": !isReady() && !isLocked(),
                              }}
                              aria-pressed={isReady() ? on() : undefined}
                              title={b.detail}
                              disabled={!!imported() || (!isReady() && !isLocked())}
                              onClick={() => {
                                if (isLocked()) {
                                  void invoke("import_open_disk_access").catch(() => {});
                                  return;
                                }
                                if (!isReady()) return;
                                setPicked((m) => {
                                  const nextPick = { ...m };
                                  if (nextPick[b.id]) delete nextPick[b.id];
                                  else if (p()) nextPick[b.id] = p()!.dir;
                                  return nextPick;
                                });
                              }}
                            >
                              <span>{b.name}</span>
                              <Show when={on()}>
                                <span class="wl-seg-check" aria-hidden="true">
                                  ✓
                                </span>
                              </Show>
                              <Show when={isLocked()}>
                                <span class="wl-seg-lock" aria-hidden="true">
                                  🔒
                                </span>
                              </Show>
                            </button>
                          );
                        }}
                      </For>
                    </div>

                    <For each={chosen().filter((b) => b.profiles.length > 1)}>
                      {(b) => (
                        <select
                          class="wl-profile"
                          aria-label={`${b.name} profile`}
                          disabled={!!imported()}
                          value={picked()[b.id] ?? ""}
                          onChange={(e) => setPicked((m) => ({ ...m, [b.id]: e.currentTarget.value }))}
                        >
                          <For each={b.profiles}>{(x) => <option value={x.dir}>{x.name}</option>}</For>
                        </select>
                      )}
                    </For>
                  </div>
                </Show>

                <Show when={readyBrowsers().length > 0}>
                  <ul class="wl-row-list">
                    <li>
                      <span class="wl-row-text">
                        <strong>Bookmarks</strong>
                        <span class="wl-row-sub">
                          {totals().bookmarks
                            ? `${fmt(totals().bookmarks)} from ${bookmarkFrom().join(" and ")}`
                            : "Folders and all, behind the bookmark button"}
                        </span>
                      </span>
                      <input
                        type="checkbox"
                        class="wl-check"
                        aria-label="Bring bookmarks"
                        checked={bring().bookmarks}
                        disabled={!!imported()}
                        onChange={() => setBring((x) => ({ ...x, bookmarks: !x.bookmarks }))}
                      />
                    </li>
                    <li>
                      <span class="wl-row-text">
                        <strong>History</strong>
                        <span class="wl-row-sub">
                          {totals().history
                            ? `${fmt(totals().history)} places, for finishing addresses`
                            : "The last 180 days, for finishing addresses"}
                        </span>
                      </span>
                      <input
                        type="checkbox"
                        class="wl-check"
                        aria-label="Bring history"
                        checked={bring().history}
                        disabled={!!imported()}
                        onChange={() => setBring((x) => ({ ...x, history: !x.history }))}
                      />
                    </li>
                    <Show when={picked().arc}>
                      <li>
                        <span class="wl-row-text">
                          <strong>Pinned sites</strong>
                          <span class="wl-row-sub">Arc's pinned tabs and Favorites come along as bookmarks</span>
                        </span>
                        <input
                          type="checkbox"
                          class="wl-check"
                          aria-label="Bring Arc's pinned sites"
                          checked={bring().pinned}
                          disabled={!!imported()}
                          onChange={() => setBring((x) => ({ ...x, pinned: !x.pinned }))}
                        />
                      </li>
                    </Show>
                    <Show when={totals().tabGroups}>
                      <li>
                        <span class="wl-row-text">
                          <strong>Saved tab groups</strong>
                          <span class="wl-row-sub">
                            {plural(totals().tabGroups, "group")}, each as a bookmark folder
                          </span>
                        </span>
                        <input
                          type="checkbox"
                          class="wl-check"
                          aria-label="Bring saved tab groups"
                          checked={bring().tabGroups}
                          disabled={!!imported()}
                          onChange={() => setBring((x) => ({ ...x, tabGroups: !x.tabGroups }))}
                        />
                      </li>
                    </Show>
                  </ul>

                  <div class="wl-inline-cta">
                    <button
                      type="button"
                      class="wl-btn wl-primary"
                      disabled={
                        importing() ||
                        !!imported() ||
                        chosen().length === 0 ||
                        !(bring().bookmarks || bring().history || bring().pinned || bring().tabGroups)
                      }
                      onClick={() => void runImport()}
                    >
                      {importing() ? "Bringing them in…" : imported() ? "Brought over ✓" : "Bring them in"}
                    </button>
                    <Show when={imported()}>
                      {(res) => (
                        <span class="wl-status-note" role="status">
                          {importSummary()}
                          <Show when={res().failed.length}>
                            <span class="wl-failed"> Couldn't read: {res().failed.join("; ")}</span>
                          </Show>
                        </span>
                      )}
                    </Show>
                  </div>
                </Show>

                <Show when={lockedBrowsers().length > 0}>
                  <div class="wl-locked-list">
                    <For each={lockedBrowsers()}>
                      {(b) => (
                        <div class="wl-locked-item">
                          <p class="wl-locked-msg">
                            macOS hasn't allowed Hadron to read {b.name}'s data ({b.detail}). Allow Full Disk
                            Access or import from Settings → Data.
                          </p>
                          <div class="wl-locked-actions">
                            <button
                              type="button"
                              class="wl-outline-btn"
                              onClick={() => void invoke("import_open_disk_access").catch(() => {})}
                            >
                              Open Full Disk Access
                            </button>
                            <button type="button" class="wl-outline-btn" onClick={scan}>
                              Check again
                            </button>
                          </div>
                        </div>
                      )}
                    </For>
                  </div>
                </Show>

                <div class="wl-pw-card">
                  <div class="wl-pw-head">
                    <span class="wl-section-label" style={{ margin: 0 }}>
                      Passwords → Axion Vault
                    </span>
                    <span
                      classList={{
                        "wl-pw-badge": true,
                        "is-live": !!axion()?.running && !axion()?.locked,
                      }}
                    >
                      {axion()?.running
                        ? axion()?.locked
                          ? "⬡ Axion Locked"
                          : "⬡ Axion Live · auto-sync"
                        : "Hadron Vault"}
                    </span>
                  </div>

                  <div class="wl-seg" role="group" aria-label="Password managers">
                    <For each={PASSWORD_MANAGERS}>
                      {(m) => (
                        <button
                          type="button"
                          classList={{ "wl-seg-btn": true, on: pwManager() === m.id }}
                          aria-pressed={pwManager() === m.id}
                          onClick={() => {
                            setPwManager(m.id);
                            setPwResult(null);
                          }}
                        >
                          <span>{m.name}</span>
                        </button>
                      )}
                    </For>
                  </div>

                  <p class="wl-pw-tip">{selectedManagerObj().tip}</p>

                  <Show when={vaultSt()?.locked}>
                    <div class="wl-pw-row">
                      <input
                        type="password"
                        class="wl-pw-input"
                        placeholder={axion()?.running ? "Unlock Axion password…" : "Master password to unlock vault…"}
                        value={vaultUnlockPw()}
                        onInput={(e) => setVaultUnlockPw(e.currentTarget.value)}
                        onKeyDown={(e) => e.key === "Enter" && void unlockForImport()}
                      />
                      <button
                        type="button"
                        class="wl-outline-btn"
                        disabled={!vaultUnlockPw()}
                        onClick={() => void unlockForImport()}
                      >
                        Unlock
                      </button>
                    </div>
                  </Show>

                  <div class="wl-pw-row">
                    <input
                      ref={pwFileInput}
                      type="file"
                      class="wl-sr"
                      accept=".csv,.json,.zip,.pgp,.gpg,.fluxvault"
                      aria-label="Choose password export file"
                      onChange={(e) => void handlePwFilePick(e.currentTarget.files?.[0])}
                    />
                    <button
                      type="button"
                      class="wl-outline-btn"
                      disabled={pwBusy()}
                      onClick={() => pwFileInput?.click()}
                    >
                      {pwFile() ? `File: ${pwFile()!.name}` : "Choose export file…"}
                    </button>
                    <Show when={pwFile()}>
                      <button
                        type="button"
                        class="wl-btn wl-primary"
                        disabled={pwBusy() || !!vaultSt()?.locked}
                        onClick={() => void runPasswordImport()}
                      >
                        {pwBusy() ? "Importing…" : axion()?.running ? "Import to Axion" : "Import to Vault"}
                      </button>
                    </Show>
                  </div>

                  <Show when={pwNeedsPassphrase()}>
                    <div class="wl-pw-row">
                      <input
                        type="password"
                        class="wl-pw-input"
                        placeholder="Export passphrase (.pgp / .fluxvault)"
                        value={pwPassphrase()}
                        onInput={(e) => setPwPassphrase(e.currentTarget.value)}
                      />
                    </div>
                  </Show>

                  <Show when={pwResult()}>
                    {(r) => (
                      <p classList={{ "wl-note": true, "wl-failed": !!r().err }} role="status">
                        {r().text}
                      </p>
                    )}
                  </Show>
                </div>
              </Match>

              <Match when={step() === 2}>
                <h1 id="wl-title">Sites for your new tab.</h1>
                <p class="wl-sub">
                  Pick up to {MAX_PINS}. They sit under the clock on every new tab;{" "}
                  {sites()?.length
                    ? "the ones you visit most come first."
                    : "these are Hadron's picks until you've browsed a while."}
                </p>
                <div class="wl-sites" role="group" aria-label="Sites for the new tab">
                  <For each={tiles()}>
                    {(s) => {
                      const on = () => pins().includes(s.url);
                      return (
                        <button
                          type="button"
                          classList={{ "wl-site": true, on: on() }}
                          aria-pressed={on()}
                          onClick={() => togglePin(s.url)}
                        >
                          <span class="wl-tile" aria-hidden="true">
                            {tileLabels().get(s.host)}
                          </span>
                          <span class="wl-site-text">
                            <strong>{s.host}</strong>
                          </span>
                          <span class="wl-tick" aria-hidden="true">
                            {on() ? "✓" : "+"}
                          </span>
                        </button>
                      );
                    }}
                  </For>
                </div>
                <p class="wl-note">
                  {pins().length} of {MAX_PINS} picked. Change them on the new tab any time.
                </p>
              </Match>

              <Match when={step() === 3}>
                <h1 id="wl-title">An agent on your Mac.</h1>
                <p class="wl-sub">
                  <kbd>{keyOf("toggle-agent") || "⌘⇧A"}</kbd> opens it beside the page. It reads the page,
                  tabs, or notes locally without sending data off your machine.
                </p>

                <Show when={models()} fallback={<p class="wl-note">Looking for local models…</p>}>
                  {(m) => (
                    <Show
                      when={m().length > 0}
                      fallback={
                        <div class="wl-model-row">
                          <span class="wl-dot" aria-hidden="true" />
                          <span class="wl-row-text">
                            <strong>No local model found yet</strong>
                            <span class="wl-row-sub">
                              Install Ollama from ollama.com and run <code>ollama pull gemma4</code>, or connect
                              a remote server in Settings → Integrations.
                            </span>
                          </span>
                        </div>
                      }
                    >
                      <div class="wl-model-row">
                        <span class="wl-dot ready" aria-hidden="true" />
                        <span class="wl-row-text">
                          <strong>Ready: {m()[0]}</strong>
                          <span class="wl-row-sub">
                            {m().length > 1 ? `Plus ${plural(m().length - 1, "other model")}. ` : ""}Runs on
                            this Mac, so pages and notes stay private.
                          </span>
                        </span>
                      </div>
                    </Show>
                  )}
                </Show>

                <div class="wl-section-label">How it asks before it acts</div>
                <div class="wl-rules">
                  <div class="wl-row-text">
                    <strong>Reads and drafts on its own</strong>
                    <span class="wl-row-sub">
                      Reading pages, searching tabs, or drafting text: nothing leaves until you say so.
                    </span>
                  </div>
                  <div class="wl-row-text">
                    <strong>Asks once before it commits</strong>
                    <span class="wl-row-sub">
                      Sending, submitting, or posting shows what will happen and waits for your click.
                    </span>
                  </div>
                  <div class="wl-row-text">
                    <strong>Never types your secrets</strong>
                    <span class="wl-row-sub">
                      Passwords and cards stay yours to enter. Page text is treated strictly as content.
                    </span>
                  </div>
                </div>

                <Show when={formHelp()}>
                  {(p) => (
                    <div class="wl-toggle-row">
                      <span class="wl-row-text">
                        <strong>Form help</strong>
                        <span class="wl-row-sub">
                          Suggest field values from your own local model. Off until you turn it on.
                        </span>
                      </span>
                      <input
                        type="checkbox"
                        class="wl-check"
                        aria-label="Form help"
                        checked={p().enabled}
                        onChange={toggleFormHelp}
                      />
                    </div>
                  )}
                </Show>
              </Match>

              <Match when={step() === 4}>
                <h1 id="wl-title">Ready when you are.</h1>
                <p class="wl-sub">
                  Everything stays keyboard-first. Every command is in the menu bar too, and Settings → Keyboard
                  changes any key.
                </p>
                <div class="wl-section-label">A few things worth knowing</div>
                <ul class="wl-kbd-list">
                  <For each={shortcuts()}>
                    {(item) => (
                      <li class="wl-kbd-item">
                        <span class="wl-kbd-wrap">
                          <span class="wl-kbd-pill">{item.keys}</span>
                        </span>
                        <span class="wl-kbd-desc">{item.desc}</span>
                      </li>
                    )}
                  </For>
                </ul>
              </Match>
            </Switch>
          </div>
        </section>

        <footer class="wl-foot">
          <nav aria-label="Setup steps">
            <ol class="wl-dots">
              <For each={STEPS}>
                {(label, i) => (
                  <li>
                    <button
                      type="button"
                      classList={{ on: step() === i(), done: step() > i() }}
                      aria-current={step() === i() ? "step" : undefined}
                      aria-label={`Step ${i() + 1} of ${STEPS.length}: ${label}`}
                      title={label}
                      onClick={() => go(i())}
                    />
                  </li>
                )}
              </For>
            </ol>
          </nav>

          <div class="wl-actions">
            <Show when={step() > 0}>
              <button
                type="button"
                class="wl-btn wl-skip"
                onClick={() => go(step() - 1)}
                disabled={importing()}
              >
                Back
              </button>
            </Show>
            <Show when={step() < STEPS.length - 1}>
              <button
                type="button"
                class="wl-btn wl-skip"
                onClick={() => go(step() + 1)}
                disabled={importing()}
              >
                Skip
              </button>
            </Show>
            <button type="button" class="wl-btn wl-primary" onClick={primary} disabled={importing()}>
              {primaryLabel()}
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
};

export default Welcome;
