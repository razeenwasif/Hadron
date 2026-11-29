import { invoke } from "@tauri-apps/api/core";
import { For, Show, createSignal, type Component } from "solid-js";
import { Portal } from "solid-js/web";
import type { Workspace } from "./ipc";
import {
  activeWorkspace,
  generateWorkspaceIcon,
  recolorWorkspace,
  refreshWorkspaces,
  renameWorkspace,
  setWorkspaceIcon,
  setWsPanelOpen,
  workspaceColor,
  workspaces,
} from "./store";

export interface WorkspacePanelProps {
  editWs: number | null;
  setEditWs: (id: number | null) => void;
  onSwitchWorkspace: (id: number) => void;
  onNewWorkspace: () => void;
  onDeleteWorkspace: (id: number) => void;
}

const WS_PALETTE = [0x9d8df1, 0x5bc0eb, 0x7cf5b0, 0xffcc66, 0xff8a8a, 0x2ff3ff];

const wsIconSrc = (icon?: string | null) =>
  icon && icon.trimStart().startsWith("<svg")
    ? `data:image/svg+xml;utf8,${encodeURIComponent(icon)}`
    : null;

/** Portaled workspace switcher, context editor, and icon generator panel. */
const WorkspacePanel: Component<WorkspacePanelProps> = (props) => {
  const [ctxWs, setCtxWs] = createSignal<number | null>(null);
  const [ctxHost, setCtxHost] = createSignal("");
  const [ctxSession, setCtxSession] = createSignal("");
  const [ctxRoot, setCtxRoot] = createSignal("");
  const [wsIconBusy, setWsIconBusy] = createSignal<number | null>(null);

  const openCtxWs = (w: Workspace) => {
    if (ctxWs() === w.id) {
      setCtxWs(null);
      return;
    }
    setCtxWs(w.id);
    setCtxHost(w.tachyon_host ?? "");
    setCtxSession(w.tachyon_session ?? "");
    setCtxRoot(w.neutron_root ?? "");
  };

  const cycleWsColor = (w: Workspace) => {
    const i = WS_PALETTE.indexOf(w.color);
    void recolorWorkspace(w.id, WS_PALETTE[(i + 1) % WS_PALETTE.length]!);
  };

  return (
    <Portal>
      <div class="rail-ws-scrim" onClick={() => setWsPanelOpen(false)} />
      <div class="rail-ws-panel glass">
        <div class="rail-ws-head">Workspaces</div>
        <For each={workspaces()}>
          {(w) => (
            <>
              <div classList={{ "rail-ws-row": true, active: activeWorkspace() === w.id }}>
                <Show
                  when={w.icon}
                  fallback={
                    <span
                      class="ws-dot rail-ws-swatch"
                      title="Recolor"
                      style={{ background: workspaceColor(w) }}
                      onClick={() => cycleWsColor(w)}
                    />
                  }
                >
                  <span
                    class="rail-ws-swatch"
                    title="Recolor"
                    onClick={() => cycleWsColor(w)}
                  >
                    <Show
                      when={wsIconSrc(w.icon)}
                      fallback={<span class="ws-icon-glyph">{w.icon}</span>}
                    >
                      {(s) => <img class="ws-icon-svg" src={s()} alt="" />}
                    </Show>
                  </span>
                </Show>
                <Show
                  when={props.editWs === w.id}
                  fallback={
                    <button
                      classList={{ "rail-ws-item": true, active: activeWorkspace() === w.id }}
                      title={`Switch to ${w.name}`}
                      onDblClick={() => props.setEditWs(w.id)}
                      onClick={() => {
                        props.onSwitchWorkspace(w.id);
                        setWsPanelOpen(false);
                      }}
                    >
                      <span class="rail-ws-name">{w.name}</span>
                    </button>
                  }
                >
                  <input
                    class="inline-edit ws"
                    value={w.name}
                    autofocus
                    onClick={(e) => e.stopPropagation()}
                    onBlur={(e) => {
                      if (props.editWs !== w.id) return; // Escape cancelled it
                      const v = e.currentTarget.value.trim();
                      if (v) void renameWorkspace(w.id, v);
                      props.setEditWs(null);
                    }}
                    onKeyDown={(e) => {
                      e.stopPropagation();
                      if (e.key === "Enter") e.currentTarget.blur();
                      else if (e.key === "Escape") props.setEditWs(null);
                    }}
                  />
                </Show>
                {/* Rename was double-click-only on the old rail, which left the
                    destructive action as the only visible control. Give the
                    safe one an affordance too. */}
                <button class="rail-ws-edit" title="Workspace context (Tachyon & Neutron)" onClick={() => openCtxWs(w)}>
                  ⌘
                </button>
                <button class="rail-ws-edit" title="Rename workspace" onClick={() => props.setEditWs(w.id)}>
                  ✎
                </button>
                <button
                  class="rail-ws-x"
                  title="Delete workspace"
                  onClick={() => props.onDeleteWorkspace(w.id)}
                >
                  ✕
                </button>
              </div>
              <Show when={ctxWs() === w.id}>
                <div class="rail-ws-ctx" onKeyDown={(e) => e.stopPropagation()}>
                  <input
                    placeholder="Tachyon host (e.g. local)"
                    value={ctxHost()}
                    onInput={(e) => setCtxHost(e.currentTarget.value)}
                  />
                  <input
                    placeholder="Tachyon session"
                    value={ctxSession()}
                    onInput={(e) => setCtxSession(e.currentTarget.value)}
                  />
                  <input
                    placeholder="Neutron root (e.g. ~/Github)"
                    value={ctxRoot()}
                    onInput={(e) => setCtxRoot(e.currentTarget.value)}
                  />
                  <button
                    class="rail-ws-ctx-save"
                    onClick={() => {
                      void invoke("workspace_set_context", {
                        id: w.id,
                        tachyonHost: ctxHost().trim() || null,
                        tachyonSession: ctxSession().trim() || null,
                        neutronRoot: ctxRoot().trim() || null,
                      })
                        .then(() => refreshWorkspaces())
                        .then(() => setCtxWs(null))
                        .catch(() => {});
                    }}
                  >
                    Save
                  </button>
                  <button
                    class="rail-ws-ctx-save"
                    disabled={wsIconBusy() === w.id}
                    onClick={() => {
                      setWsIconBusy(w.id);
                      void generateWorkspaceIcon(w.id)
                        .catch(() => {})
                        .finally(() => setWsIconBusy(null));
                    }}
                  >
                    {wsIconBusy() === w.id ? "Creating icon…" : "✨ Generate icon"}
                  </button>
                  <Show when={w.icon}>
                    <button
                      class="rail-ws-ctx-save"
                      onClick={() => void setWorkspaceIcon(w.id, null).catch(() => {})}
                    >
                      Clear icon
                    </button>
                  </Show>
                </div>
              </Show>
            </>
          )}
        </For>
        <button
          class="rail-ws-item rail-ws-add"
          onClick={() => {
            props.onNewWorkspace();
            setWsPanelOpen(false);
          }}
        >
          <span class="ws-dot rail-ws-plus">+</span>
          <span class="rail-ws-name">New workspace</span>
        </button>
      </div>
    </Portal>
  );
};

export default WorkspacePanel;
