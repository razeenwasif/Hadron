import { For, Show, createEffect, createSignal, on, onMount, type Component } from "solid-js";

import { visibleInterval } from "./poll";
import {
  netproxyAllowLan,
  tabXray,
  tabXrayKillProcess,
  tabXrayNukeSite,
  webviewReload,
  type TabXRay as TabXRayData,
} from "./ipc";
import { activeId } from "./store";
import "./TabXRay.css";

const TabXRay: Component<{ onBack: () => void }> = (props) => {
  const [data, setData] = createSignal<TabXRayData | null>(null);
  const [msg, setMsg] = createSignal("");

  const poll = () => {
    const id = activeId();
    if (id == null) return;
    void tabXray(id)
      .then((res) => {
        if (id === activeId()) setData(res);
      })
      .catch(() => {});
  };

  onMount(() => {
    poll();
    return visibleInterval(poll, 2000);
  });
  createEffect(on(activeId, poll));

  const killProc = async () => {
    const d = data();
    if (!d) return;
    const ok = await tabXrayKillProcess(d.tab_id).catch(() => false);
    setMsg(ok ? `Terminated WebContent PID ${d.pid}` : "Process already exited");
    poll();
  };

  const nukeSite = async () => {
    const d = data();
    if (!d?.host) return;
    await tabXrayNukeSite(d.host).catch(() => {});
    setMsg(`Cleared cookies & permissions for ${d.host}`);
    poll();
  };

  const allowLan = async () => {
    const d = data();
    if (!d?.host) return;
    await netproxyAllowLan(d.host, true).catch(() => {});
    setMsg(`Allowed local network access for ${d.host}`);
    await webviewReload(d.tab_id).catch(() => {});
    poll();
  };

  return (
    <div class="xray-pane">
      <div class="xray-head">
        <button type="button" class="xray-back" onClick={props.onBack}>
          ← Back
        </button>
        <div class="xray-title" title={data()?.url ?? ""}>
          {data()?.host ?? "Tab X-Ray"}
        </div>
        <span class="xray-mode">{data()?.mode ?? "—"}</span>
      </div>

      <Show when={data()} fallback={<div class="sp-hint">Inspecting tab…</div>}>
        {(d) => (
          <>
            <div class="xray-grid">
              <div class="xray-card">
                <span class="xray-k">Process</span>
                <span class="xray-v">
                  {d().pid ? `PID ${d().pid}` : "In-process"}
                  {d().mem_mb != null ? ` · ${d().mem_mb} MB` : ""}
                  {d().cpu != null ? ` · ${d().cpu!.toFixed(0)}%` : ""}
                </span>
              </div>
              <div class="xray-card">
                <span class="xray-k">DNS &amp; Ledger</span>
                <span class="xray-v">
                  {d().doh_provider} · {d().total_requests} req / {d().total_blocked} blk
                </span>
              </div>
            </div>

            <Show
              when={d().hosts.length > 0}
              fallback={<div class="sp-hint">No proxied hosts recorded yet on this page.</div>}
            >
              <ul class="xray-hosts" aria-label="Proxied hosts">
                <For each={d().hosts}>
                  {(h) => (
                    <li classList={{ "xray-host-row": true, blocked: h.blocked > 0 }}>
                      <div class="xray-host-main">
                        <span class="xray-host-name" title={h.host}>
                          {h.host}
                        </span>
                        <Show when={h.cname || h.reason}>
                          <span class="xray-host-sub">
                            {h.cname ? `→ ${h.cname}` : ""}
                            {h.reason ? ` (${h.reason})` : ""}
                          </span>
                        </Show>
                      </div>
                      <div class="xray-host-meta">
                        <Show when={h.blocked > 0}>
                          <span class="xray-tag">{h.reason ?? "blocked"}</span>
                        </Show>
                        <Show when={(h.reason === "lan-shield" || h.reason === "dns-rebind") && d().host}>
                          <button type="button" class="xray-mini-btn" onClick={() => void allowLan()}>
                            Allow LAN
                          </button>
                        </Show>
                        <span>
                          {h.requests}
                          {h.blocked > 0 ? `/${h.blocked}✕` : ""}
                        </span>
                      </div>
                    </li>
                  )}
                </For>
              </ul>
            </Show>

            <Show when={d().permissions.length > 0}>
              <div class="sp-hint">
                Permissions: {d().permissions.map((p) => `${p.kind}=${p.decision}`).join(", ")}
              </div>
            </Show>

            <div class="xray-foot">
              <Show when={d().pid}>
                <button type="button" class="xray-danger" onClick={() => void killProc()}>
                  Kill Process
                </button>
              </Show>
              <Show when={d().host}>
                <button type="button" class="xray-danger" onClick={() => void nukeSite()}>
                  Nuke Site Data
                </button>
              </Show>
            </div>
            <Show when={msg()}>
              <div class="sp-hint" role="status">
                {msg()}
              </div>
            </Show>
          </>
        )}
      </Show>
    </div>
  );
};

export default TabXRay;
