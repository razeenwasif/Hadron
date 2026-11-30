/**
 * flux://passwords — the full-page password vault manager (BACKLOG #61).
 *
 * Rendered in the content card (no native webview, so it has the whole area —
 * unlike the cramped sidebar popover, which stays for contextual autofill). A
 * Proton-Pass-style two-pane: a searchable list on the left, a detail/edit pane
 * on the right, plus import + security. Passwords are fetched on demand
 * (`vault_reveal`), never listed in bulk to the chrome.
 */
import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount, type Component } from "solid-js";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { VaultImportReport } from "./bindings.gen";
import type { PasskeyMeta } from "./passkeyState";

import { visibleInterval } from "./poll";
import {
  VAULT_URL,
  axionOpen,
  axionStatus,
  axionSync,
  vaultAdd,
  vaultDisableMasterPassword,
  vaultExport,
  vaultImportProton,
  vaultList,
  vaultLock,
  vaultRemove,
  vaultReveal,
  vaultSetAutolock,
  vaultSetMasterPassword,
  vaultStatus,
  vaultUnlock,
  onVaultLocked,
  onVaultReady,
  type AxionStatus,
  type AxionTotp,
  type CredentialMeta,
  type VaultStatus,
} from "./ipc";
import { titleInternalTab } from "./store";
import { PASSWORD_MANAGERS, bytesToBase64 } from "./pwImportMeta";
import "./VaultPage.css";

type Pane = "detail" | "add" | "import" | "passkeys" | "export" | "security";

interface DetectedExport {
  path: string;
  filename: string;
  source_hint: string;
  size_bytes: number;
  modified_ms: number;
}

interface PasskeyImportReport {
  source: string;
  logins: number;
  passkeys: number;
  synced_to_axion: number;
  removed_source: boolean;
  imported_at_ms: number;
}

interface PasskeyTransferStatus {
  inbox_dir: string;
  passkey_count: number;
  vault_locked: boolean;
  axion_running: boolean;
  axion_locked: boolean;
  axion_mirror_present: boolean;
  detected_exports: DetectedExport[];
  last_auto_import: PasskeyImportReport | null;
}

interface PasskeyAxionSyncReport {
  rpc_supported: boolean;
  synced: number;
  mirror_written: boolean;
  mirror_path: string | null;
}

interface VaultBiometricStatus {
  available: boolean;
  kind: string;
  enabled: boolean;
}

function avatarColor(name: string): string {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) % 360;
  return `hsl(${h} 55% 42%)`;
}
function hostLabel(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

const VaultPage: Component<{ onNavigate: (url: string) => void }> = (props) => {
  const [status, setStatus] = createSignal<VaultStatus | null>(null);
  const [axion, setAxion] = createSignal<AxionStatus | null>(null);
  const [list, setList] = createSignal<CredentialMeta[]>([]);
  const [query, setQuery] = createSignal("");
  const [selId, setSelId] = createSignal<string | null>(null);
  const [pane, setPane] = createSignal<Pane>("detail");
  const [pw, setPw] = createSignal<string | null>(null); // revealed password of selection
  const [totp, setTotp] = createSignal<AxionTotp | null>(null);
  const [showPw, setShowPw] = createSignal(false);
  const [msg, setMsg] = createSignal<string | null>(null);
  let msgTimer: ReturnType<typeof setTimeout> | undefined;
  createEffect(() => {
    const cur = msg();
    clearTimeout(msgTimer);
    if (cur) {
      msgTimer = setTimeout(() => setMsg(null), 6000);
    }
  });
  onCleanup(() => clearTimeout(msgTimer));
  // forms
  const [unlockPw, setUnlockPw] = createSignal("");
  const [form, setForm] = createSignal({ name: "", url: "", username: "", password: "" });
  const [impPath, setImpPath] = createSignal("");
  const [impPass, setImpPass] = createSignal("");
  const [expPath, setExpPath] = createSignal("");
  const [expFormat, setExpFormat] = createSignal<"encrypted" | "csv">("encrypted");
  const [expPass, setExpPass] = createSignal("");
  const [expPass2, setExpPass2] = createSignal("");
  const [expAck, setExpAck] = createSignal(false); // plaintext-CSV acknowledgement
  const [mpw, setMpw] = createSignal("");
  const [mpw2, setMpw2] = createSignal("");
  // passkeys & transfer hub
  const [passkeys, setPasskeys] = createSignal<PasskeyMeta[]>([]);
  const [pkStatus, setPkStatus] = createSignal<PasskeyTransferStatus | null>(null);
  const [pkQuery, setPkQuery] = createSignal("");
  const [pkPassphrase, setPkPassphrase] = createSignal("");
  const [pkBusy, setPkBusy] = createSignal(false);
  const [bio, setBio] = createSignal<VaultBiometricStatus | null>(null);
  const [bioBusy, setBioBusy] = createSignal(false);

  const locked = () => !!status()?.locked;
  const protection = () => status()?.protection ?? "keychain";

  // Live 1s countdown & rollover refresh for 2FA TOTP codes.
  let totpTimer: ReturnType<typeof setInterval> | undefined;
  createEffect(() => {
    clearInterval(totpTimer);
    const cur = selected();
    const isDetail = pane() === "detail";
    if (!isDetail || !cur?.has_totp || locked()) return;
    totpTimer = setInterval(() => {
      const t = totp();
      if (!t) return;
      if (t.remaining <= 1) {
        void invoke<AxionTotp | null>("vault_totp", { id: cur.id })
          .then((next) => setTotp(next))
          .catch(() => {});
      } else {
        setTotp({ ...t, remaining: t.remaining - 1 });
      }
    }, 1000);
  });
  onCleanup(() => clearInterval(totpTimer));

  const refresh = () => {
    void vaultStatus()
      .then(setStatus)
      .catch(() => {});
    void axionStatus()
      .then(setAxion)
      .catch(() => setAxion(null));
    void vaultList()
      .then(setList)
      .catch(() => setList([]));
    void invoke<PasskeyMeta[]>("passkey_list")
      .then(setPasskeys)
      .catch(() => setPasskeys([]));
    void invoke<PasskeyTransferStatus>("passkey_transfer_status")
      .then(setPkStatus)
      .catch(() => {});
    void invoke<VaultBiometricStatus>("vault_biometric_status")
      .then(setBio)
      .catch(() => setBio(null));
  };
  onMount(() => {
    titleInternalTab(VAULT_URL, "Passwords");
    visibleInterval(refresh, 4000);
    // Cleanup is wired before anything resolves: after an `await` there is no
    // owner, so an onCleanup there never ran and every visit leaked both listeners.
    const subs = [
      onVaultLocked(() => {
        setPw(null);
        refresh();
      }),
      onVaultReady(() => refresh()),
      listen("flux://passkeys-updated", () => refresh()),
    ];
    onCleanup(() => {
      for (const p of subs) void p.then((un) => un()).catch(() => {});
    });
  });

  const filtered = createMemo(() => {
    const q = query().trim().toLowerCase();
    const items = [...list()].sort((a, b) => a.name.localeCompare(b.name));
    if (!q) return items;
    return items.filter(
      (c) =>
        c.name.toLowerCase().includes(q) ||
        c.username.toLowerCase().includes(q) ||
        c.urls.some((u) => u.toLowerCase().includes(q)),
    );
  });
  const selected = () => list().find((c) => c.id === selId()) ?? null;

  const filteredPasskeys = createMemo(() => {
    const q = pkQuery().trim().toLowerCase();
    const items = [...passkeys()].sort((a, b) => a.rp_id.localeCompare(b.rp_id));
    if (!q) return items;
    return items.filter(
      (p) =>
        p.rp_id.toLowerCase().includes(q) ||
        p.rp_name.toLowerCase().includes(q) ||
        p.user_name.toLowerCase().includes(q) ||
        p.source.toLowerCase().includes(q),
    );
  });

  const openInboxFolder = async () => {
    setMsg(null);
    try {
      const dir = await invoke<string>("passkey_open_inbox");
      setMsg(`Opened passkey inbox: ${dir}`);
    } catch (e) {
      setMsg(String(e));
    }
  };

  const scanInboxNow = async () => {
    setPkBusy(true);
    setMsg(null);
    try {
      const reps = await invoke<PasskeyImportReport[]>("passkey_scan_inbox");
      const totalPk = reps.reduce((acc, r) => acc + r.passkeys, 0);
      const totalLogins = reps.reduce((acc, r) => acc + r.logins, 0);
      refresh();
      setMsg(
        reps.length === 0
          ? "No new export files found in passkey inbox."
          : `Auto-imported ${totalPk} passkeys and ${totalLogins} logins (${reps.length} file${reps.length === 1 ? "" : "s"}, plaintext wiped).`,
      );
    } catch (e) {
      setMsg(String(e));
    } finally {
      setPkBusy(false);
    }
  };

  const importDetectedFile = async (exp: DetectedExport, deleteAfter: boolean) => {
    setPkBusy(true);
    setMsg(null);
    try {
      const rep = await invoke<PasskeyImportReport>("passkey_import_file", {
        path: exp.path,
        passphrase: pkPassphrase().trim() || null,
        deleteAfter,
      });
      setPkPassphrase("");
      refresh();
      setMsg(
        `Imported ${rep.passkeys} passkey(s) & ${rep.logins} login(s) from ${exp.filename}` +
          (rep.synced_to_axion ? ` (${rep.synced_to_axion} synced/mirrored to Axion)` : "") +
          (rep.removed_source ? " — plaintext export wiped." : "."),
      );
    } catch (e) {
      setMsg(String(e));
    } finally {
      setPkBusy(false);
    }
  };

  const syncPasskeysToAxion = async () => {
    setPkBusy(true);
    setMsg(null);
    try {
      const rep = await invoke<PasskeyAxionSyncReport>("passkey_sync_axion");
      refresh();
      setMsg(
        rep.rpc_supported
          ? `Synced ${rep.synced} passkey(s) live to Axion daemon.`
          : rep.mirror_written
            ? `Updated encrypted Axion passkey mirror (${rep.synced} passkey(s) at ${rep.mirror_path}).`
            : "Axion directory not found locally; passkeys remain sealed in Hadron Vault.",
      );
    } catch (e) {
      setMsg(String(e));
    } finally {
      setPkBusy(false);
    }
  };

  const removePasskey = async (id: string) => {
    setPkBusy(true);
    try {
      await invoke("passkey_remove", { id });
      refresh();
    } catch (e) {
      setMsg(String(e));
    } finally {
      setPkBusy(false);
    }
  };

  const select = async (c: CredentialMeta) => {
    setSelId(c.id);
    setPane("detail");
    setShowPw(false);
    setPw(null);
    setTotp(null);
    try {
      setPw(await vaultReveal(c.id));
    } catch (e) {
      setMsg(String(e));
    }
    if (c.has_totp) {
      setTotp(await invoke<AxionTotp | null>("vault_totp", { id: c.id }).catch(() => null));
    }
  };
  const syncAxion = async () => {
    try {
      const r = await axionSync();
      setMsg(`Synced with Axion (${r.total_flux_logins} logins)`);
      refresh();
    } catch (e) {
      setMsg(String(e));
    }
  };

  const unlock = async () => {
    if (!unlockPw()) return;
    try {
      await vaultUnlock(unlockPw());
      setUnlockPw("");
      setMsg(null);
      refresh();
    } catch (e) {
      setMsg(String(e));
    }
  };
  const copy = async (text: string | null, label: string) => {
    if (text == null) return;
    await navigator.clipboard.writeText(text).catch(() => {});
    setMsg(`Copied ${label}`);
    setTimeout(() => setMsg(null), 1400);
  };
  const remove = async (c: CredentialMeta) => {
    await vaultRemove(c.id).catch((e) => setMsg(String(e)));
    setSelId(null);
    refresh();
  };
  const submitAdd = async () => {
    const f = form();
    if (!f.name.trim() && !f.url.trim()) return;
    try {
      await vaultAdd(f.name || f.url, f.url, f.username, f.password);
      setForm({ name: "", url: "", username: "", password: "" });
      setPane("detail");
      refresh();
    } catch (e) {
      setMsg(String(e));
    }
  };
  /** Formats whose import needs a passphrase: PGP (Proton) and Flux's own. */
  const [impSource, setImpSource] = createSignal("bitwarden");
  const [pickedFile, setPickedFile] = createSignal<{ name: string; b64: string } | null>(null);
  let impFileEl!: HTMLInputElement;
  const needsPass = () => /\.(pgp|gpg|fluxvault)$/i.test((pickedFile()?.name || impPath()).trim());
  const runImport = async () => {
    const f = pickedFile();
    if (f) {
      try {
        const rep = await invoke<VaultImportReport>("vault_import_passwords_data", {
          filename: f.name,
          contentBase64: f.b64,
          passphrase: needsPass() ? impPass() : null,
        });
        setPickedFile(null);
        setImpPass("");
        if (impFileEl) impFileEl.value = "";
        setMsg(
          `Imported ${rep.imported} login${rep.imported === 1 ? "" : "s"}${
            rep.axion_connected ? " · synced to Axion ✓" : ""
          }`,
        );
        refresh();
      } catch (e) {
        setMsg(String(e));
      }
      return;
    }
    if (!impPath().trim()) return;
    try {
      const n = await vaultImportProton(impPath().trim(), needsPass() ? impPass() : undefined);
      setImpPath("");
      setImpPass("");
      setMsg(
        `Imported ${n} login${n === 1 ? "" : "s"}${
          axion()?.running && !axion()?.locked ? " · synced to Axion ✓" : ""
        }`,
      );
      refresh();
    } catch (e) {
      setMsg(String(e));
    }
  };
  /** Keep the filename's extension honest when the format changes. */
  const swapExt = (fmt: "encrypted" | "csv") => {
    const want = fmt === "csv" ? ".csv" : ".fluxvault";
    const p = expPath().trim();
    if (p) setExpPath(p.replace(/\.(fluxvault|csv)$/i, "") + want);
  };
  const runExport = async () => {
    const path = expPath().trim();
    if (!path) return;
    if (expFormat() === "encrypted") {
      if (expPass().length < 8) {
        setMsg("use a passphrase of at least 8 characters");
        return;
      }
      if (expPass() !== expPass2()) {
        setMsg("passphrases don't match");
        return;
      }
    } else if (!expAck()) {
      setMsg("tick the box to confirm an unencrypted export");
      return;
    }
    try {
      const n = await vaultExport(
        path,
        expFormat(),
        expFormat() === "encrypted" ? expPass() : undefined,
      );
      setExpPass("");
      setExpPass2("");
      setExpAck(false);
      setMsg(`Exported ${n} login${n === 1 ? "" : "s"} to ${path}`);
    } catch (e) {
      setMsg(String(e));
    }
  };
  const setMaster = async () => {
    // Always confirm, including on a change: vault_set_master_password re-wraps
    // the data key under exactly what was typed and deletes every other copy, so
    // an unconfirmed typo would lock the vault for good.
    if (!mpw() || mpw() !== mpw2()) {
      setMsg("passwords don't match");
      return;
    }
    try {
      await vaultSetMasterPassword(mpw());
      setMpw("");
      setMpw2("");
      setMsg("Master password saved");
      refresh();
    } catch (e) {
      setMsg(String(e));
    }
  };
  const disableMaster = async () => {
    if (!mpw()) {
      setMsg("enter your master password");
      return;
    }
    try {
      await vaultDisableMasterPassword(mpw());
      setMpw("");
      setMpw2("");
      setMsg("Master password removed");
      refresh();
    } catch (e) {
      setMsg(String(e));
    }
  };

  return (
    <div class="vault-page">
      {/* ── Locked ── */}
      <Show when={locked()}>
        <div class="vault-lock">
          <div class="vault-lock-card glass">
            <div class="vault-lock-icon">🔒</div>
            <h2>Vault locked</h2>
            <p>Enter your master password to unlock.</p>
            <input
              class="vault-input"
              type="password"
              placeholder="Master password"
              value={unlockPw()}
              autofocus
              onInput={(e) => setUnlockPw(e.currentTarget.value)}
              onKeyDown={(e) => e.key === "Enter" && void unlock()}
            />
            <button class="vault-btn primary" disabled={!unlockPw()} onClick={() => void unlock()}>
              Unlock
            </button>
            <Show when={msg()}>
              <div class="vault-msg err">{msg()}</div>
            </Show>
          </div>
        </div>
      </Show>

      {/* ── Unlocked ── */}
      <Show when={!locked()}>
        <header class="vault-head">
          <div class="vault-title">
            🔑 Passwords <span class="vault-count">{list().length}</span>
            <Show when={axion()?.running}>
              <span
                class="vault-count"
                style={{ color: "#5CE1CA", border: "1px solid rgba(92,225,202,0.32)" }}
                title={`Connected to Axion (${axion()?.total_count ?? 0} total vault items)`}
              >
                ⬡ Axion Live
              </span>
            </Show>
          </div>
          <input
            class="vault-search"
            placeholder="Search logins…"
            value={query()}
            onInput={(e) => setQuery(e.currentTarget.value)}
          />
          <div class="vault-head-actions">
            <Show when={axion()?.running}>
              <button class="vault-btn" title="Two-way merge logins with Axion Vault" onClick={() => void syncAxion()}>
                ↻ Sync Axion
              </button>
            </Show>
            <Show when={axion()?.installed || axion()?.running}>
              <button
                class="vault-btn"
                title="Open Axion Sensitive Info Vault"
                onClick={() => void axionOpen().catch((e) => setMsg(String(e)))}
              >
                ⬡ Axion ↗
              </button>
            </Show>
            <button
              class="vault-btn"
              classList={{ on: pane() === "add" }}
              onClick={() => {
                setPane("add");
                setSelId(null);
              }}
            >
              + New
            </button>
            <button
              class="vault-btn"
              classList={{ on: pane() === "import" }}
              onClick={() => {
                setPane("import");
                setSelId(null);
              }}
            >
              Import
            </button>
            <button
              class="vault-btn"
              classList={{ on: pane() === "passkeys" }}
              onClick={() => {
                setPane("passkeys");
                setSelId(null);
              }}
            >
              Passkeys ({pkStatus()?.passkey_count ?? passkeys().length})
            </button>
            <button
              class="vault-btn"
              classList={{ on: pane() === "export" }}
              onClick={() => {
                setPane("export");
                setSelId(null);
              }}
            >
              Export
            </button>
            <button
              class="vault-btn"
              classList={{ on: pane() === "security" }}
              onClick={() => {
                setPane("security");
                setSelId(null);
              }}
            >
              Security
            </button>
            <Show when={protection() === "password"}>
              <button class="vault-btn" onClick={() => void vaultLock().then(refresh)}>
                🔒 Lock
              </button>
            </Show>
          </div>
        </header>

        <div class="vault-body">
          {/* List */}
          <div class="vault-list">
            <Show
              when={filtered().length > 0}
              fallback={
                <div class="vault-empty">
                  {list().length === 0
                    ? "No logins yet — add one or import from Proton Pass, Chrome, or Bitwarden."
                    : "No matches."}
                </div>
              }
            >
              <For each={filtered()}>
                {(c) => (
                  <button
                    classList={{ "vault-item": true, sel: selId() === c.id }}
                    onClick={() => void select(c)}
                  >
                    <span
                      class="vault-avatar"
                      style={{ background: avatarColor(c.name || c.urls[0] || "?") }}
                    >
                      {(c.name || c.urls[0] || "?").charAt(0).toUpperCase()}
                    </span>
                    <span class="vault-item-text">
                      <span class="vault-item-name">{c.name || hostLabel(c.urls[0] ?? "")}</span>
                      <span class="vault-item-sub">{c.username || hostLabel(c.urls[0] ?? "")}</span>
                    </span>
                    <Show when={c.has_totp}>
                      <span class="vault-totp" title="Has TOTP">
                        ⏱
                      </span>
                    </Show>
                  </button>
                )}
              </For>
            </Show>
          </div>

          {/* Right pane */}
          <div class="vault-detail">
            <Show when={pane() === "add"}>
              <h3>New login</h3>
              <label class="vault-field">
                <span>Name</span>
                <input
                  class="vault-input"
                  value={form().name}
                  onInput={(e) => setForm((f) => ({ ...f, name: e.currentTarget.value }))}
                />
              </label>
              <label class="vault-field">
                <span>Website</span>
                <input
                  class="vault-input"
                  placeholder="https://site.com"
                  value={form().url}
                  onInput={(e) => setForm((f) => ({ ...f, url: e.currentTarget.value }))}
                />
              </label>
              <label class="vault-field">
                <span>Username / email</span>
                <input
                  class="vault-input"
                  value={form().username}
                  onInput={(e) => setForm((f) => ({ ...f, username: e.currentTarget.value }))}
                />
              </label>
              <label class="vault-field">
                <span>Password</span>
                <input
                  class="vault-input"
                  type="password"
                  value={form().password}
                  onInput={(e) => setForm((f) => ({ ...f, password: e.currentTarget.value }))}
                />
              </label>
              <div class="vault-row">
                <button class="vault-btn primary" onClick={() => void submitAdd()}>
                  Save
                </button>
                <button class="vault-btn" onClick={() => setPane("detail")}>
                  Cancel
                </button>
              </div>
            </Show>

            <Show when={pane() === "import"}>
              <h3>Import passwords {axion()?.running ? "→ Axion" : ""}</h3>
              <div style={{ display: "flex", "flex-wrap": "wrap", gap: "6px", "margin-bottom": "10px" }}>
                <For each={PASSWORD_MANAGERS}>
                  {(src) => (
                    <button
                      type="button"
                      classList={{ "vault-btn": true, primary: impSource() === src.id }}
                      onClick={() => setImpSource(src.id)}
                    >
                      {src.name}
                    </button>
                  )}
                </For>
              </div>
              <p class="vault-hint">
                {PASSWORD_MANAGERS.find((s) => s.id === impSource())?.tip}{" "}
                Formats supported: Bitwarden, Proton Pass, 1Password, Apple Passwords, LastPass,
                Dashlane, KeePassXC, Browser CSV, and Hadron <code>.fluxvault</code>.
                {axion()?.running && !axion()?.locked
                  ? " Imported logins sync automatically to Axion."
                  : ""}
              </p>
              <div class="vault-row" style={{ "margin-bottom": "8px" }}>
                <input
                  ref={impFileEl}
                  type="file"
                  accept=".csv,.json,.zip,.pgp,.gpg,.fluxvault"
                  style={{ display: "none" }}
                  onChange={async (e) => {
                    const f = e.currentTarget.files?.[0];
                    if (!f) return;
                    setPickedFile({ name: f.name, b64: bytesToBase64(await f.arrayBuffer()) });
                    setImpPath("");
                  }}
                />
                <button
                  type="button"
                  class="vault-btn"
                  onClick={() => impFileEl?.click()}
                >
                  {pickedFile() ? `Selected: ${pickedFile()!.name}` : "Choose export file…"}
                </button>
                <Show when={pickedFile()}>
                  <button
                    type="button"
                    class="vault-btn"
                    onClick={() => {
                      setPickedFile(null);
                      if (impFileEl) impFileEl.value = "";
                    }}
                  >
                    Clear file
                  </button>
                </Show>
              </div>
              <Show when={!pickedFile()}>
                <label class="vault-field">
                  <span>Or paste file path</span>
                  <input
                    class="vault-input"
                    placeholder="/path/to/export.csv (.fluxvault / .zip / .pgp / .json)"
                    value={impPath()}
                    onInput={(e) => setImpPath(e.currentTarget.value)}
                  />
                </label>
              </Show>
              <Show when={needsPass()}>
                <label class="vault-field">
                  <span>Passphrase</span>
                  <input
                    class="vault-input"
                    type="password"
                    value={impPass()}
                    onInput={(e) => setImpPass(e.currentTarget.value)}
                  />
                </label>
              </Show>
              <div class="vault-row">
                <button
                  class="vault-btn primary"
                  disabled={!pickedFile() && !impPath().trim()}
                  onClick={() => void runImport()}
                >
                  Import
                </button>
              </div>
            </Show>

            <Show when={pane() === "export"}>
              <h3>Export passwords</h3>
              <p class="vault-hint">
                The vault is deliberately left out of sync, so moving it to another device is an
                explicit act. Write a file here, carry it over, and open it on the other device's{" "}
                <b>Import</b> screen — the format is detected automatically.
              </p>
              <label class="vault-field">
                <span>Format</span>
                <select
                  class="vault-input"
                  value={expFormat()}
                  onChange={(e) => {
                    const f = e.currentTarget.value as "encrypted" | "csv";
                    setExpFormat(f);
                    swapExt(f);
                  }}
                >
                  <option value="encrypted">Encrypted (.fluxvault) — for another Hadron</option>
                  <option value="csv">Plain CSV — for another password manager</option>
                </select>
              </label>
              <label class="vault-field">
                <span>Save to</span>
                <input
                  class="vault-input"
                  placeholder={
                    expFormat() === "csv"
                      ? "/path/to/passwords.csv"
                      : "/path/to/flux-vault.fluxvault"
                  }
                  value={expPath()}
                  onInput={(e) => setExpPath(e.currentTarget.value)}
                />
              </label>

              <Show when={expFormat() === "encrypted"}>
                <p class="vault-hint">
                  Sealed with Argon2id + AES-256-GCM under the passphrase below — not with this
                  device's key, so the other device needs nothing but the passphrase. Lose it and the
                  file is gone; there is no recovery.
                </p>
                <label class="vault-field">
                  <span>Passphrase</span>
                  <input
                    class="vault-input"
                    type="password"
                    value={expPass()}
                    onInput={(e) => setExpPass(e.currentTarget.value)}
                  />
                </label>
                <label class="vault-field">
                  <span>Confirm passphrase</span>
                  <input
                    class="vault-input"
                    type="password"
                    value={expPass2()}
                    onInput={(e) => setExpPass2(e.currentTarget.value)}
                    onKeyDown={(e) => e.key === "Enter" && void runExport()}
                  />
                </label>
              </Show>

              <Show when={expFormat() === "csv"}>
                <div class="vault-danger">
                  <b>⚠ This file holds every password in plain text.</b> Anything that can read the
                  file — another user on this machine, a backup, a sync folder, an indexer — can read
                  your logins. Import it on the other device and delete it immediately.
                </div>
                <label class="vault-check">
                  <input
                    type="checkbox"
                    checked={expAck()}
                    onChange={(e) => setExpAck(e.currentTarget.checked)}
                  />
                  <span>I understand this export is not encrypted.</span>
                </label>
              </Show>

              <div class="vault-row">
                <button
                  class="vault-btn primary"
                  disabled={!expPath().trim() || (expFormat() === "csv" && !expAck())}
                  onClick={() => void runExport()}
                >
                  Export {status()?.count ?? 0} login{(status()?.count ?? 0) === 1 ? "" : "s"}
                </button>
              </div>
            </Show>

            <Show when={pane() === "passkeys"}>
              <h3>Passkeys & Automated Transfer</h3>
              <p class="vault-hint">
                Drop any <strong>Proton Pass</strong> (<code>.json</code> / <code>.zip</code>) or{" "}
                <strong>macOS Passwords</strong> (<code>.cxf</code> / <code>.zip</code> /{" "}
                <code>.json</code>) export into the watched inbox below — Hadron automatically
                imports your passkey private keys & logins, mirrors them encrypted to Axion, and
                securely wipes the plaintext export.
              </p>

              <div class="vault-row" style={{ "flex-wrap": "wrap", gap: "8px", "margin-bottom": "10px" }}>
                <button
                  type="button"
                  class="vault-btn primary"
                  disabled={pkBusy()}
                  onClick={() => void openInboxFolder()}
                >
                  Open Drop Folder
                </button>
                <button
                  type="button"
                  class="vault-btn"
                  disabled={pkBusy()}
                  onClick={() => void scanInboxNow()}
                >
                  Scan Drop Folder Now
                </button>
                <button
                  type="button"
                  class="vault-btn"
                  onClick={() => void invoke("passkey_open_source", { source: "proton_pass" })}
                >
                  Open Proton Pass ↗
                </button>
                <button
                  type="button"
                  class="vault-btn"
                  onClick={() => void invoke("passkey_open_source", { source: "apple_passwords" })}
                >
                  Open macOS Passwords ↗
                </button>
                <Show when={axion()?.installed || axion()?.running || pkStatus()?.axion_mirror_present}>
                  <button
                    type="button"
                    class="vault-btn"
                    disabled={pkBusy() || passkeys().length === 0}
                    onClick={() => void syncPasskeysToAxion()}
                  >
                    Sync to Axion
                  </button>
                </Show>
              </div>

              <Show when={pkStatus()}>
                {(st) => (
                  <p class="vault-hint">
                    Watched folder: <code>{st().inbox_dir}</code>
                    <Show when={axion()?.installed || st().axion_running || st().axion_mirror_present}>
                      {" · Axion: "}
                      {st().axion_running
                        ? st().axion_locked
                          ? "running (locked)"
                          : st().axion_mirror_present
                            ? "connected + sealed mirror active"
                            : "connected"
                        : "sealed mirror present (~/.axion/hadron-passkeys.enc)"}
                    </Show>
                  </p>
                )}
              </Show>

              <Show when={(pkStatus()?.detected_exports.length ?? 0) > 0}>
                <div style={{ "margin-top": "12px", "margin-bottom": "14px" }}>
                  <h4 style={{ margin: "0 0 6px" }}>Detected exports in ~/Downloads</h4>
                  <label class="vault-field" style={{ "margin-bottom": "8px" }}>
                    <span>Export passphrase (only needed for encrypted .pgp / .fluxvault)</span>
                    <input
                      class="vault-input"
                      type="password"
                      placeholder="Optional passphrase"
                      value={pkPassphrase()}
                      onInput={(e) => setPkPassphrase(e.currentTarget.value)}
                    />
                  </label>
                  <For each={pkStatus()?.detected_exports ?? []}>
                    {(exp) => (
                      <div
                        class="vault-row"
                        style={{
                          "justify-content": "space-between",
                          padding: "6px 0",
                          "border-bottom": "1px solid var(--border, rgba(255,255,255,0.08))",
                        }}
                      >
                        <div>
                          <strong>{exp.filename}</strong>{" "}
                          <span class="vault-hint">
                            ({exp.source_hint} · {Math.max(1, Math.round(exp.size_bytes / 1024))} KB)
                          </span>
                        </div>
                        <div class="vault-row" style={{ gap: "6px" }}>
                          <button
                            type="button"
                            class="vault-btn primary"
                            disabled={pkBusy()}
                            onClick={() => void importDetectedFile(exp, true)}
                          >
                            Import & Wipe
                          </button>
                          <button
                            type="button"
                            class="vault-btn"
                            disabled={pkBusy()}
                            onClick={() => void importDetectedFile(exp, false)}
                          >
                            Keep File
                          </button>
                        </div>
                      </div>
                    )}
                  </For>
                </div>
              </Show>

              <div style={{ "margin-top": "14px" }}>
                <div class="vault-row" style={{ "justify-content": "space-between", "margin-bottom": "8px" }}>
                  <h4 style={{ margin: 0 }}>Stored Passkeys ({filteredPasskeys().length})</h4>
                  <input
                    class="vault-input"
                    style={{ "max-width": "220px" }}
                    placeholder="Filter site or user…"
                    value={pkQuery()}
                    onInput={(e) => setPkQuery(e.currentTarget.value)}
                  />
                </div>
                <Show
                  when={filteredPasskeys().length > 0}
                  fallback={
                    <div class="vault-empty">
                      No passkeys stored yet. Export from Proton Pass or macOS Passwords into the
                      drop folder, or register a new passkey on any website (e.g. github.com) and
                      click "Save passkey" in Hadron's top prompt bar.
                    </div>
                  }
                >
                  <For each={filteredPasskeys()}>
                    {(pk) => (
                      <div
                        class="vault-row"
                        style={{
                          "justify-content": "space-between",
                          padding: "8px 0",
                          "border-bottom": "1px solid var(--border, rgba(255,255,255,0.08))",
                        }}
                      >
                        <div>
                          <div>
                            <strong>{pk.rp_id}</strong>{" "}
                            <span class="vault-hint">
                              · {pk.user_name || pk.user_display_name || "default account"}
                            </span>
                          </div>
                          <div class="vault-hint">
                            source: {pk.source} · {pk.alg === -8 ? "EdDSA" : "ES256"} · uses:{" "}
                            {pk.sign_count}
                          </div>
                        </div>
                        <button
                          type="button"
                          class="vault-btn danger"
                          disabled={pkBusy()}
                          onClick={() => void removePasskey(pk.id)}
                        >
                          Delete
                        </button>
                      </div>
                    )}
                  </For>
                </Show>
              </div>
            </Show>

            <Show when={pane() === "security"}>
              <h3>Security</h3>
              <p class="vault-hint">
                Protection: <strong>{protection() === "password" ? "Master password" : "OS keychain"}</strong>
                . A master password (Argon2id) seals the vault even from your logged-in account and removes
                the key from the keychain.
              </p>
              <Show when={bio()?.available}>
                <label class="vault-check" style={{ "margin-bottom": "12px" }}>
                  <input
                    type="checkbox"
                    disabled={bioBusy()}
                    checked={!!bio()?.enabled}
                    onChange={async (e) => {
                      const next = e.currentTarget.checked;
                      setBioBusy(true);
                      setMsg(null);
                      try {
                        await invoke("vault_set_biometrics", { enabled: next });
                        refresh();
                        setMsg(
                          next
                            ? "Touch ID enabled for passkeys & password reveals."
                            : "Touch ID requirement disabled.",
                        );
                      } catch (err) {
                        e.currentTarget.checked = !next;
                        setMsg(String(err));
                      } finally {
                        setBioBusy(false);
                      }
                    }}
                  />
                  <span>Require Touch ID for passkeys &amp; password reveals</span>
                </label>
              </Show>
              <Show when={protection() === "password"}>
                <label class="vault-field">
                  <span>Auto-lock when idle</span>
                  <select
                    class="vault-input"
                    value={String(status()?.autolock_minutes ?? 0)}
                    onChange={(e) => void vaultSetAutolock(Number(e.currentTarget.value)).then(refresh)}
                  >
                    <option value="0">Never</option>
                    <option value="1">1 min</option>
                    <option value="5">5 min</option>
                    <option value="15">15 min</option>
                    <option value="30">30 min</option>
                  </select>
                </label>
              </Show>
              <label class="vault-field">
                <span>
                  {protection() === "password" ? "New / current master password" : "Master password"}
                </span>
                <input
                  class="vault-input"
                  type="password"
                  value={mpw()}
                  onInput={(e) => setMpw(e.currentTarget.value)}
                />
              </label>
              <label class="vault-field">
                <span>{protection() === "password" ? "Confirm new password" : "Confirm"}</span>
                <input
                  class="vault-input"
                  type="password"
                  value={mpw2()}
                  onInput={(e) => setMpw2(e.currentTarget.value)}
                />
              </label>
              <div class="vault-row">
                <button class="vault-btn primary" onClick={() => void setMaster()}>
                  {protection() === "password" ? "Change password" : "Set master password"}
                </button>
                <Show when={protection() === "password"}>
                  <button class="vault-btn danger" onClick={() => void disableMaster()}>
                    Remove
                  </button>
                </Show>
              </div>
            </Show>

            <Show when={pane() === "detail"}>
              <Show
                when={selected()}
                fallback={<div class="vault-empty big">Select a login to view its details.</div>}
              >
                {(c) => (
                  <>
                    <div class="vault-detail-head">
                      <span class="vault-avatar lg" style={{ background: avatarColor(c().name || "?") }}>
                        {(c().name || "?").charAt(0).toUpperCase()}
                      </span>
                      <h3>{c().name || hostLabel(c().urls[0] ?? "")}</h3>
                    </div>
                    <div class="vault-field">
                      <span>Username</span>
                      <div class="vault-value">
                        <code>{c().username || "—"}</code>
                        <button
                          class="vault-mini"
                          title="Copy"
                          onClick={() => void copy(c().username, "username")}
                        >
                          ⧉
                        </button>
                      </div>
                    </div>
                    <div class="vault-field">
                      <span>Password</span>
                      <div class="vault-value">
                        <code>{showPw() ? (pw() ?? "…") : "••••••••••"}</code>
                        <button class="vault-mini" title="Reveal" onClick={() => setShowPw((v) => !v)}>
                          👁
                        </button>
                        <button class="vault-mini" title="Copy" onClick={() => void copy(pw(), "password")}>
                          ⧉
                        </button>
                      </div>
                    </div>
                    <Show when={c().urls.length > 0}>
                      <div class="vault-field">
                        <span>Websites</span>
                        <div class="vault-urls">
                          <For each={c().urls}>
                            {(u) => (
                              <button class="vault-url" onClick={() => props.onNavigate(u)}>
                                {hostLabel(u)} ↗
                              </button>
                            )}
                          </For>
                        </div>
                      </div>
                    </Show>
                    <Show when={c().has_totp}>
                      <div class="vault-field">
                        <span>TOTP (2FA)</span>
                        <div class="vault-value">
                          <code>
                            {totp()
                              ? `${totp()!.code.slice(0, 3)} ${totp()!.code.slice(3)} (${totp()!.remaining}s)`
                              : "stored ⏱"}
                          </code>
                          <Show when={totp()}>
                            <button
                              class="vault-mini"
                              title="Copy 2FA code"
                              onClick={() => void copy(totp()!.code, "2FA code")}
                            >
                              ⧉
                            </button>
                          </Show>
                        </div>
                      </div>
                    </Show>
                    <div class="vault-row" style={{ "margin-top": "16px" }}>
                      <button class="vault-btn danger" onClick={() => void remove(c())}>
                        Delete login
                      </button>
                    </div>
                  </>
                )}
              </Show>
            </Show>
          </div>
        </div>

        <Show when={msg()}>
          <div class="vault-toast glass" role="status" onClick={() => setMsg(null)}>
            <span>{msg()}</span>
            <button
              type="button"
              class="vault-btn"
              aria-label="Dismiss notification"
              style={{ "margin-left": "10px", padding: "2px 6px" }}
              onClick={(e) => {
                e.stopPropagation();
                setMsg(null);
              }}
            >
              ×
            </button>
          </div>
        </Show>
      </Show>
    </div>
  );
};

export default VaultPage;
