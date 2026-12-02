import { For, Show, createSignal, onCleanup, onMount, type Component } from "solid-js";
import { invoke } from "@tauri-apps/api/core";
import { visibleInterval } from "./poll";
import {
  onVpnStatus,
  vpnCheckIp,
  vpnConnect,
  vpnDeleteProfile,
  vpnDisconnect,
  vpnImportConf,
  vpnRotateWarp,
  vpnSetOptions,
  vpnStatus,
  type VpnStatus,
} from "./vpnIpc";
import "./VpnPop.css";

function fmtBytes(n: number): string {
  if (!n || n < 1024) return `${n || 0} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

const RefreshSvg: Component = () => (
  <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M13.5 8a5.5 5.5 0 1 1-1.4-3.7M13.5 2.5v2.6h-2.6" />
  </svg>
);

const TrashSvg: Component = () => (
  <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M3 4.5h10M6 4.5V3h4v1.5M5 4.5v8.2a1 1 0 0 0 1 1h4a1 1 0 0 0 1-1V4.5" />
  </svg>
);

const PlusSvg: Component = () => (
  <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M8 3v10M3 8h10" />
  </svg>
);

const VpnPop: Component<{ onClose?: () => void; inline?: boolean }> = (props) => {
  const [st, setSt] = createSignal<VpnStatus | null>(null);
  const [err, setErr] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [showImport, setShowImport] = createSignal(false);
  const [confName, setConfName] = createSignal("");
  const [confText, setConfText] = createSignal("");
  const [containers, setContainers] = createSignal<{ id: number; name: string }[]>([]);

  let fileEl: HTMLInputElement | undefined;

  const refresh = () => {
    void vpnStatus()
      .then((s) => setSt(s))
      .catch(() => {});
  };

  onMount(() => {
    refresh();
    void invoke<{ id: number; name: string }[]>("containers_list")
      .then((c) => setContainers(Array.isArray(c) ? c : []))
      .catch(() => {});
    const off = onVpnStatus((s) => setSt(s));
    visibleInterval(() => {
      if (st()?.state === "connected" || st()?.state === "connecting") refresh();
    }, 2000);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !props.inline && props.onClose) props.onClose();
    };
    const onDocClick = () => {
      if (!props.inline && props.onClose) props.onClose();
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("click", onDocClick);
    onCleanup(() => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("click", onDocClick);
      void off.then((fn) => fn());
    });
  });

  const isOn = () => {
    const s = st()?.state;
    return s === "connected" || s === "connecting";
  };

  const toggleMain = async () => {
    if (busy()) return;
    setErr("");
    setBusy(true);
    try {
      if (isOn()) {
        setSt(await vpnDisconnect());
      } else {
        setSt(await vpnConnect());
      }
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusy(false);
    }
  };

  const selectAndConnect = async (profileId: string) => {
    if (busy()) return;
    setErr("");
    setBusy(true);
    try {
      setSt(await vpnConnect(profileId));
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusy(false);
    }
  };

  const doImport = async () => {
    const body = confText().trim();
    if (!body) {
      setErr("Paste a WireGuard .conf or pick a file first.");
      return;
    }
    setErr("");
    setBusy(true);
    try {
      const updated = await vpnImportConf(confName().trim() || "WireGuard Profile", body);
      setSt(updated);
      setShowImport(false);
      setConfName("");
      setConfText("");
      if (updated.active_profile_id) {
        setSt(await vpnConnect(updated.active_profile_id));
      }
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusy(false);
    }
  };

  const toggleContainer = async (cid: number) => {
    const cur = st()?.routed_containers ?? [];
    const next = cur.includes(cid) ? cur.filter((x) => x !== cid) : [...cur, cid];
    try {
      setSt(await vpnSetOptions({ routedContainers: next }));
    } catch (e) {
      setErr(String(e));
    }
  };

  const content = (
    <>
      <div class="vpn-head">
        <div class="vpn-head-left">
          <span classList={{ "vpn-dot": true, [st()?.state ?? "disconnected"]: true }} />
          <div style={{ "min-width": 0 }}>
            <div class="vpn-title">Hadron VPN</div>
            <div class="vpn-sub">
              {st()?.state === "connected"
                ? `${st()?.active_profile_name ?? "Tunnel active"} · ${st()?.exit_ip ?? "verifying IP..."}`
                : st()?.state === "connecting"
                  ? "Connecting WireGuard tunnel..."
                  : "In-process WireGuard (no root needed)"}
            </div>
          </div>
        </div>
        <button
          type="button"
          role="switch"
          aria-label="Toggle Hadron VPN"
          aria-checked={isOn()}
          disabled={busy()}
          classList={{ "vpn-switch": true, on: isOn() }}
          onClick={() => void toggleMain()}
        >
          <span class="vpn-thumb" />
        </button>
      </div>

      <Show when={err() || st()?.last_error}>
        <div class="vpn-err">{err() || st()?.last_error}</div>
      </Show>

      <Show when={st()?.state === "connected"}>
        <div class="vpn-card">
          <div class="vpn-ip-row">
            <div style={{ display: "flex", "align-items": "center", gap: "6px" }}>
              <span class="vpn-ip">{st()?.exit_ip ?? "Checking egress IP..."}</span>
              <Show when={st()?.exit_country}>
                <span class="vpn-country">{st()?.exit_country}</span>
              </Show>
            </div>
            <button
              type="button"
              class="vpn-icon-btn"
              title="Re-check exit IP"
              onClick={() => void vpnCheckIp().then(setSt).catch((e) => setErr(String(e)))}
            >
              <RefreshSvg />
            </button>
          </div>
          <div class="vpn-stats">
            <span>RX {fmtBytes(st()?.rx_bytes ?? 0)}</span>
            <span>TX {fmtBytes(st()?.tx_bytes ?? 0)}</span>
            <span>{st()?.block_webrtc ? "WebRTC off" : "WebRTC on"}</span>
          </div>
        </div>
      </Show>

      <div class="vpn-profiles">
        <div class="vpn-kicker">Tunnels</div>
        <For each={st()?.profiles ?? []}>
          {(p) => {
            const active = () => st()?.active_profile_id === p.id;
            return (
              <div classList={{ "vpn-prof-row": true, active: active() }}>
                <button
                  type="button"
                  style={{
                    flex: 1,
                    display: "flex",
                    "align-items": "center",
                    gap: "6px",
                    border: "none",
                    background: "transparent",
                    color: "inherit",
                    padding: 0,
                    cursor: "pointer",
                    "text-align": "left",
                    "min-width": 0,
                  }}
                  onClick={() => void selectAndConnect(p.id)}
                >
                  <div class="vpn-prof-meta">
                    <span class="vpn-prof-name">{p.name}</span>
                    <span class="vpn-prof-ep">
                      {p.endpoint} · {p.address_v4}
                    </span>
                  </div>
                  <span class="vpn-tag">{p.kind === "warp" ? "Free" : "WG"}</span>
                </button>
                <Show when={p.kind !== "warp"}>
                  <button
                    type="button"
                    class="vpn-icon-btn"
                    title="Delete WireGuard profile"
                    onClick={() =>
                      void vpnDeleteProfile(p.id).then(setSt).catch((e) => setErr(String(e)))
                    }
                  >
                    <TrashSvg />
                  </button>
                </Show>
              </div>
            );
          }}
        </For>
      </div>

      <div class="vpn-actions">
        <button
          type="button"
          class="vpn-pill-btn"
          onClick={() => setShowImport((v) => !v)}
        >
          <PlusSvg />
          <span>Import .conf</span>
        </button>
        <button
          type="button"
          class="vpn-pill-btn"
          disabled={busy()}
          title="Register a fresh Cloudflare WARP WireGuard identity"
          onClick={() => {
            setErr("");
            setBusy(true);
            void vpnRotateWarp()
              .then(setSt)
              .catch((e) => setErr(String(e)))
              .finally(() => setBusy(false));
          }}
        >
          <RefreshSvg />
          <span>New WARP key</span>
        </button>
      </div>

      <Show when={showImport()}>
        <div class="vpn-import-box">
          <div style={{ display: "flex", "align-items": "center", gap: "6px" }}>
            <input
              class="vpn-input"
              placeholder="Profile name (e.g. Proton NL Free)"
              value={confName()}
              onInput={(e) => setConfName(e.currentTarget.value)}
            />
            <button
              type="button"
              class="vpn-pill-btn"
              style={{ "flex-shrink": 0 }}
              onClick={() => fileEl?.click()}
            >
              Browse...
            </button>
            <input
              ref={fileEl}
              type="file"
              accept=".conf,.txt"
              style={{ display: "none" }}
              onChange={(e) => {
                const f = e.currentTarget.files?.[0];
                if (!f) return;
                if (!confName()) setConfName(f.name.replace(/\.(?:conf|txt)$/i, ""));
                void f.text().then((t) => setConfText(t));
              }}
            />
          </div>
          <textarea
            class="vpn-textarea"
            spellcheck={false}
            placeholder="[Interface]&#10;PrivateKey = ...&#10;Address = 10.2.0.2/32&#10;&#10;[Peer]&#10;PublicKey = ...&#10;Endpoint = ...:51820"
            value={confText()}
            onInput={(e) => setConfText(e.currentTarget.value)}
          />
          <div style={{ display: "flex", "justify-content": "flex-end", gap: "6px" }}>
            <button type="button" class="vpn-pill-btn" onClick={() => setShowImport(false)}>
              Cancel
            </button>
            <button
              type="button"
              class="vpn-pill-btn primary"
              disabled={busy()}
              onClick={() => void doImport()}
            >
              Import & Connect
            </button>
          </div>
        </div>
      </Show>

      <div class="vpn-card">
        <div class="vpn-opt-row">
          <span>Kill switch (fail-closed)</span>
          <button
            type="button"
            role="switch"
            aria-checked={st()?.kill_switch ?? true}
            classList={{ "vpn-switch": true, on: st()?.kill_switch ?? true }}
            onClick={() =>
              void vpnSetOptions({ killSwitch: !(st()?.kill_switch ?? true) }).then(setSt)
            }
          >
            <span class="vpn-thumb" />
          </button>
        </div>
        <div class="vpn-opt-row">
          <span>Block WebRTC IP leaks</span>
          <button
            type="button"
            role="switch"
            aria-checked={st()?.block_webrtc ?? true}
            classList={{ "vpn-switch": true, on: st()?.block_webrtc ?? true }}
            onClick={() =>
              void vpnSetOptions({ blockWebrtc: !(st()?.block_webrtc ?? true) }).then(setSt)
            }
          >
            <span class="vpn-thumb" />
          </button>
        </div>
        <div class="vpn-opt-row">
          <span>Route scope</span>
          <div class="vpn-seg">
            <button
              type="button"
              classList={{ on: (st()?.routing_mode ?? "all") === "all" }}
              onClick={() => void vpnSetOptions({ routingMode: "all" }).then(setSt)}
            >
              All tabs
            </button>
            <button
              type="button"
              classList={{ on: st()?.routing_mode === "containers" }}
              onClick={() => void vpnSetOptions({ routingMode: "containers" }).then(setSt)}
            >
              Selected
            </button>
          </div>
        </div>

        <Show when={st()?.routing_mode === "containers"}>
          <div style={{ display: "flex", "flex-wrap": "wrap", gap: "5px", "padding-top": "4px" }}>
            <button
              type="button"
              class="vpn-pill-btn"
              style={{
                background: (st()?.route_ephemeral ?? true) ? "#1b1b20" : "#0a0a0c",
                color: (st()?.route_ephemeral ?? true) ? "#4ade80" : "#7c7c86",
              }}
              onClick={() =>
                void vpnSetOptions({ routeEphemeral: !(st()?.route_ephemeral ?? true) }).then(setSt)
              }
            >
              Burner tabs
            </button>
            <For each={containers()}>
              {(c) => {
                const picked = () => (st()?.routed_containers ?? []).includes(c.id);
                return (
                  <button
                    type="button"
                    class="vpn-pill-btn"
                    style={{
                      background: picked() ? "#1b1b20" : "#0a0a0c",
                      color: picked() ? "#4ade80" : "#7c7c86",
                    }}
                    onClick={() => void toggleContainer(c.id)}
                  >
                    {c.name}
                  </button>
                );
              }}
            </For>
          </div>
        </Show>
      </div>
    </>
  );

  return (
    <Show
      when={!props.inline}
      fallback={<div class="vpn-inline">{content}</div>}
    >
      <div
        class="shields-pop footer-pop vpn-pop"
        role="dialog"
        aria-label="Hadron VPN controls"
        onClick={(e) => e.stopPropagation()}
      >
        {content}
      </div>
    </Show>
  );
};

export default VpnPop;
