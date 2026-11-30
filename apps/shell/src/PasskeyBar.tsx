import { Show, createEffect, createSignal, onCleanup, type Component } from "solid-js";
import { invoke } from "@tauri-apps/api/core";
import { passkeyRequest, setPasskeyRequest } from "./passkeyState";
import { activeId } from "./store";

const ARM_MS = 600;

const PasskeyBar: Component = () => {
  const [selectedId, setSelectedId] = createSignal("");
  const [masterPw, setMasterPw] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [err, setErr] = createSignal<string | null>(null);
  const [armed, setArmed] = createSignal(false);

  let armTimer: ReturnType<typeof setTimeout> | undefined;
  let lastReqId = "";

  createEffect(() => {
    const req = passkeyRequest();
    if (!req) {
      clearTimeout(armTimer);
      setArmed(false);
      setErr(null);
      setMasterPw("");
      lastReqId = "";
      return;
    }
    if (req.request_id !== lastReqId) {
      lastReqId = req.request_id;
      clearTimeout(armTimer);
      setArmed(false);
      setErr(null);
      setMasterPw("");
      armTimer = setTimeout(() => setArmed(true), ARM_MS);
    }
    if (req.choices.length > 0 && !req.choices.some((c) => c.id === selectedId())) {
      setSelectedId(req.choices[0]!.id);
    }
  });
  onCleanup(() => clearTimeout(armTimer));

  const visible = () => {
    const r = passkeyRequest();
    return r && r.tab === activeId() ? r : null;
  };

  const respond = async (
    action: "approve" | "unlock" | "fallback" | "cancel",
    includeUnlock = false,
  ) => {
    const r = visible();
    if (!r || busy()) return;
    if ((action === "approve" || action === "fallback") && !armed()) return;
    setBusy(true);
    setErr(null);
    try {
      await invoke("passkey_respond", {
        requestId: r.request_id,
        action,
        passkeyId: action === "approve" && r.kind === "get" ? selectedId() || null : null,
        masterPassword: includeUnlock && masterPw() ? masterPw() : null,
      });
      if (action !== "unlock") {
        setPasskeyRequest(null);
      } else {
        setMasterPw("");
      }
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Show when={visible()}>
      {(r) => (
        <div class="perm-bar" role="region" aria-label="Passkey prompt">
          <span class="perm-text">
            <strong>{r().rp_id}</strong>{" "}
            {r().kind === "create"
              ? `save new passkey${r().user_name ? ` for ${r().user_name}` : ""}`
              : r().locked
                ? "passkey requested — unlock Hadron Vault"
                : r().choices.length > 0
                  ? "sign in with Hadron passkey"
                  : "no Hadron passkey yet — use system key or import"}
          </span>

          <Show when={r().locked && r().requires_master_password}>
            <input
              type="password"
              class="perm-select"
              placeholder="Master password"
              value={masterPw()}
              onInput={(e) => setMasterPw(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void respond("unlock", true);
              }}
            />
            <button
              type="button"
              class="perm-btn perm-allow"
              disabled={busy() || !masterPw()}
              onClick={() => void respond("unlock", true)}
            >
              Unlock
            </button>
          </Show>

          <Show when={!r().locked && r().kind === "get" && r().choices.length > 1}>
            <select
              class="perm-select"
              aria-label="Choose passkey account"
              value={selectedId()}
              onChange={(e) => setSelectedId(e.currentTarget.value)}
            >
              {r().choices.map((c) => (
                <option value={c.id}>
                  {c.user_name || c.user_display_name || c.credential_id.slice(0, 12)} ({c.source})
                </option>
              ))}
            </select>
          </Show>

          <Show when={!r().locked && r().kind === "get" && r().choices.length === 1}>
            <span class="perm-text" style={{ opacity: "0.8" }}>
              · {r().choices[0]!.user_name || r().choices[0]!.user_display_name || "passkey"}
            </span>
          </Show>

          <Show when={err()}>
            <span class="perm-text" style={{ color: "var(--danger, #f38ba8)" }}>
              {err()}
            </span>
          </Show>

          <div class="perm-actions">
            <Show when={!r().locked && (r().kind === "create" || r().choices.length > 0)}>
              <button
                type="button"
                class="perm-btn perm-allow"
                disabled={busy() || !armed()}
                onClick={() => void respond("approve")}
              >
                {r().kind === "create" ? "Save passkey" : "Sign in"}
              </button>
            </Show>
            <button
              type="button"
              class="perm-btn perm-deny"
              disabled={busy() || !armed()}
              title="Forward request to macOS Passwords / Touch ID / security key"
              onClick={() => void respond("fallback")}
            >
              Use macOS / Key
            </button>
            <button
              type="button"
              class="perm-btn perm-deny"
              disabled={busy()}
              onClick={() => void respond("cancel")}
            >
              Cancel
            </button>
          </div>
        </div>
      )}
    </Show>
  );
};

export default PasskeyBar;
