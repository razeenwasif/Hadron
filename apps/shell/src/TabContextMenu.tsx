import { For, Show, createEffect, createMemo, createSignal, onCleanup, type Component } from "solid-js";
import { Portal } from "solid-js/web";
import type { TabGroup, TabMeta, Workspace } from "./ipc";
import {
  activeId,
  activeTab,
  activeWorkspace,
  closeTab,
  deleteGroup,
  folders,
  groupColor,
  groups,
  newFolderWithTab,
  newGroupWithTab,
  setTabFolder,
  setTabGroup,
  tabLabel,
  tileGroups,
  togglePin,
  untile,
  workspaceColor,
  workspaces,
} from "./store";
import { MAX_PANES } from "./tiles";
import "./TabContextMenu.css";

const groupOf = (id: number) => tileGroups().find((g) => g.tabs.includes(id)) ?? null;

export interface TabContextMenuProps {
  tab: TabMeta | null;
  group: TabGroup | null;
  pos: { x: number; y: number };
  tileSel: number[];
  onClose: () => void;
  canCopyUrl: (tab: TabMeta) => boolean;
  copyTabUrl: (tab: TabMeta) => void;
  beginTabRename: (tab: TabMeta) => void;
  toggleTiled: (tabId: number) => void;
  onBeginGroupRename: (groupId: number) => void;
  onCycleGroupColor: (group: TabGroup) => void;
  onSendTabToWorkspace: (tabId: number, workspaceId: number) => void;
  onSendGroupToWorkspace: (groupId: number, workspaceId: number) => void;
}

type Section = "group" | "folder" | "workspace" | "group-ws" | null;

const svgSrc = (icon?: string | null): string | null =>
  icon && icon.trimStart().startsWith("<svg") ? `data:image/svg+xml;utf8,${encodeURIComponent(icon)}` : null;

const WsGlyph: Component<{ w: Workspace }> = (p) => {
  const src = () => svgSrc(p.w.icon);
  return (
    <Show
      when={p.w.icon}
      fallback={<span class="ws-dot" style={{ background: workspaceColor(p.w) }} />}
    >
      <Show
        when={src()}
        fallback={<span class="ws-icon-glyph" aria-hidden="true">{p.w.icon}</span>}
      >
        {(s) => <img class="ws-icon-svg" src={s()} alt="" />}
      </Show>
    </Show>
  );
};

const hostLabel = (url: string): string => {
  try {
    const u = new URL(url);
    return u.hostname.replace(/^www\./, "") || url;
  } catch {
    return url;
  }
};

const TabContextMenu: Component<TabContextMenuProps> = (props) => {
  const [openSection, setOpenSection] = createSignal<Section>(null);
  const [filter, setFilter] = createSignal("");
  let menuEl: HTMLDivElement | undefined;

  const clampMenu = (el?: HTMLDivElement) => {
    const target = el ?? menuEl;
    if (!target) return;
    requestAnimationFrame(() => {
      const r = target.getBoundingClientRect();
      const pad = 8;
      let { x, y } = props.pos;
      const webArea = document.getElementById("flux-web-area");
      const rightBound = (webArea ? webArea.getBoundingClientRect().left : window.innerWidth) - pad;
      if (x + r.width > rightBound) x = rightBound - r.width;
      if (y + r.height > window.innerHeight - pad) y = window.innerHeight - r.height - pad;
      target.style.left = `${Math.max(pad, x)}px`;
      target.style.top = `${Math.max(pad, y)}px`;
    });
  };

  createEffect(() => {
    // Reset accordion & filter whenever target tab/group changes.
    props.tab?.id;
    props.group?.id;
    setOpenSection(null);
    setFilter("");
    clampMenu();
  });

  createEffect(() => {
    const esc = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        props.onClose();
      }
    };
    document.addEventListener("keydown", esc, true);
    onCleanup(() => document.removeEventListener("keydown", esc, true));
  });

  const toggle = (s: Exclude<Section, null>) => {
    setFilter("");
    setOpenSection((cur) => (cur === s ? null : s));
    clampMenu();
  };

  const q = createMemo(() => filter().trim().toLowerCase());
  const otherWorkspacesForTab = createMemo(() => {
    const t = props.tab;
    if (!t) return [];
    return workspaces().filter((w) => w.id !== t.workspace);
  });
  const otherWorkspacesForGroup = createMemo(() =>
    workspaces().filter((w) => w.id !== activeWorkspace()),
  );

  const filteredGroups = createMemo(() => {
    const s = q();
    return s ? groups().filter((g) => g.name.toLowerCase().includes(s)) : groups();
  });
  const filteredFolders = createMemo(() => {
    const s = q();
    return s ? folders().filter((f) => f.name.toLowerCase().includes(s)) : folders();
  });
  const filteredTabWorkspaces = createMemo(() => {
    const s = q();
    const list = otherWorkspacesForTab();
    return s ? list.filter((w) => w.name.toLowerCase().includes(s)) : list;
  });
  const filteredGroupWorkspaces = createMemo(() => {
    const s = q();
    const list = otherWorkspacesForGroup();
    return s ? list.filter((w) => w.name.toLowerCase().includes(s)) : list;
  });

  return (
    <Portal>
      <div
        class="ctx-backdrop"
        onClick={() => props.onClose()}
        onContextMenu={(e) => {
          e.preventDefault();
          props.onClose();
        }}
      />

      <Show when={props.tab}>
        {(t) => {
          const curGroup = () => groups().find((g) => g.id === t().group);
          const curFolder = () => folders().find((f) => f.id === t().folder);
          const canSplit = () => activeTab() != null && activeId() !== t().id && !props.tileSel.includes(t().id);
          const isTiled = () => groupOf(t().id) != null;

          return (
            <div
              class="tab-ctx tab-ctx-rich glass"
              ref={(el) => {
                menuEl = el;
                clampMenu(el);
              }}
              style={{ left: `${props.pos.x}px`, top: `${props.pos.y}px` }}
            >
              <div class="tab-ctx-head">
                <div class="tab-ctx-title" title={tabLabel(t())}>
                  {tabLabel(t())}
                </div>
                <Show when={t().url}>
                  <div class="tab-ctx-sub" title={t().url}>
                    {hostLabel(t().url)}
                  </div>
                </Show>
              </div>

              <div class="tab-ctx-quick">
                <Show when={props.canCopyUrl(t())}>
                  <button
                    class="tab-ctx-pill"
                    onClick={() => {
                      props.copyTabUrl(t());
                      props.onClose();
                    }}
                  >
                    Copy link
                  </button>
                </Show>
                <button
                  class="tab-ctx-pill"
                  onClick={() => {
                    void togglePin(t());
                    props.onClose();
                  }}
                >
                  {t().pinned ? "Unpin" : "Pin tab"}
                </button>
                <button
                  class="tab-ctx-pill"
                  onClick={() => {
                    const tab = t();
                    props.onClose();
                    props.beginTabRename(tab);
                  }}
                >
                  Rename
                </button>
              </div>

              <Show when={canSplit() || isTiled()}>
                <div class="ctx-sep" />
                <Show when={canSplit()}>
                  <button
                    disabled={props.tileSel.length >= MAX_PANES}
                    onClick={() => {
                      props.toggleTiled(t().id);
                      props.onClose();
                    }}
                  >
                    ⊟ Split with current tab
                  </button>
                </Show>
                <Show when={isTiled()}>
                  <button
                    onClick={() => {
                      untile(t().id);
                      props.onClose();
                    }}
                  >
                    Exit split view
                  </button>
                </Show>
              </Show>

              <div class="ctx-sep" />

              {/* Collapsible Group section */}
              <button
                class="tab-ctx-acc-trigger"
                aria-expanded={openSection() === "group"}
                onClick={() => toggle("group")}
              >
                <span class="tab-ctx-acc-left">
                  <Show when={curGroup()}>
                    {(g) => <span class="tab-group-dot" style={{ background: groupColor(g()) }} />}
                  </Show>
                  <span>Group</span>
                </span>
                <span class="tab-ctx-acc-right">
                  <span class="tab-ctx-count">{groups().length}</span>
                  <span classList={{ "tab-ctx-chev": true, open: openSection() === "group" }}>▸</span>
                </span>
              </button>
              <Show when={openSection() === "group"}>
                <div class="tab-ctx-acc-body">
                  <button
                    onClick={() => {
                      void newGroupWithTab(t().id);
                      props.onClose();
                    }}
                  >
                    + New group with tab
                  </button>
                  <Show when={t().group != null}>
                    <button
                      onClick={() => {
                        void setTabGroup(t().id, null);
                        props.onClose();
                      }}
                    >
                      Remove from group
                    </button>
                  </Show>
                  <Show when={groups().length > 6}>
                    <input
                      class="tab-ctx-filter"
                      placeholder="Filter groups…"
                      value={filter()}
                      onInput={(e) => {
                        setFilter(e.currentTarget.value);
                        clampMenu();
                      }}
                      onClick={(e) => e.stopPropagation()}
                    />
                  </Show>
                  <Show when={groups().length > 0}>
                    <div class="tab-ctx-scroll">
                      <For
                        each={filteredGroups()}
                        fallback={<div class="tab-ctx-empty">No matching groups</div>}
                      >
                        {(g) => (
                          <button
                            onClick={() => {
                              void setTabGroup(t().id, g.id);
                              props.onClose();
                            }}
                          >
                            <span class="tab-group-dot" style={{ background: groupColor(g) }} />
                            <span class="tab-ctx-item-label">{g.name}</span>
                            <Show when={t().group === g.id}>
                              <span class="tab-ctx-active-mark">✓</span>
                            </Show>
                          </button>
                        )}
                      </For>
                    </div>
                  </Show>
                </div>
              </Show>

              {/* Collapsible Folder section */}
              <button
                class="tab-ctx-acc-trigger"
                aria-expanded={openSection() === "folder"}
                title="Folders hibernate tabs to save RAM"
                onClick={() => toggle("folder")}
              >
                <span class="tab-ctx-acc-left">
                  <span>{curFolder() ? `Folder · ${curFolder()!.name}` : "Move to folder"}</span>
                </span>
                <span class="tab-ctx-acc-right">
                  <span class="tab-ctx-count">{folders().length}</span>
                  <span classList={{ "tab-ctx-chev": true, open: openSection() === "folder" }}>▸</span>
                </span>
              </button>
              <Show when={openSection() === "folder"}>
                <div class="tab-ctx-acc-body">
                  <button
                    onClick={() => {
                      void newFolderWithTab(t().id);
                      props.onClose();
                    }}
                  >
                    + New folder (sleeps tab)
                  </button>
                  <Show when={t().folder != null}>
                    <button
                      onClick={() => {
                        void setTabFolder(t().id, null);
                        props.onClose();
                      }}
                    >
                      Take out of folder
                    </button>
                  </Show>
                  <Show when={folders().length > 6}>
                    <input
                      class="tab-ctx-filter"
                      placeholder="Filter folders…"
                      value={filter()}
                      onInput={(e) => {
                        setFilter(e.currentTarget.value);
                        clampMenu();
                      }}
                      onClick={(e) => e.stopPropagation()}
                    />
                  </Show>
                  <Show when={folders().length > 0}>
                    <div class="tab-ctx-scroll">
                      <For
                        each={filteredFolders()}
                        fallback={<div class="tab-ctx-empty">No matching folders</div>}
                      >
                        {(f) => (
                          <button
                            onClick={() => {
                              void setTabFolder(t().id, f.id);
                              props.onClose();
                            }}
                          >
                            <span aria-hidden="true">🗂</span>
                            <span class="tab-ctx-item-label">{f.name}</span>
                            <Show when={t().folder === f.id}>
                              <span class="tab-ctx-active-mark">✓</span>
                            </Show>
                          </button>
                        )}
                      </For>
                    </div>
                  </Show>
                </div>
              </Show>

              {/* Collapsible Workspace section */}
              <Show when={otherWorkspacesForTab().length > 0}>
                <button
                  class="tab-ctx-acc-trigger"
                  aria-expanded={openSection() === "workspace"}
                  onClick={() => toggle("workspace")}
                >
                  <span class="tab-ctx-acc-left">
                    <span>Send to workspace</span>
                  </span>
                  <span class="tab-ctx-acc-right">
                    <span class="tab-ctx-count">{otherWorkspacesForTab().length}</span>
                    <span classList={{ "tab-ctx-chev": true, open: openSection() === "workspace" }}>
                      ▸
                    </span>
                  </span>
                </button>
                <Show when={openSection() === "workspace"}>
                  <div class="tab-ctx-acc-body">
                    <Show when={otherWorkspacesForTab().length > 6}>
                      <input
                        class="tab-ctx-filter"
                        placeholder="Filter workspaces…"
                        value={filter()}
                        onInput={(e) => {
                          setFilter(e.currentTarget.value);
                          clampMenu();
                        }}
                        onClick={(e) => e.stopPropagation()}
                      />
                    </Show>
                    <div class="tab-ctx-scroll">
                      <For
                        each={filteredTabWorkspaces()}
                        fallback={<div class="tab-ctx-empty">No matching workspaces</div>}
                      >
                        {(w) => (
                          <button
                            onClick={() => {
                              props.onSendTabToWorkspace(t().id, w.id);
                              props.onClose();
                            }}
                          >
                            <WsGlyph w={w} />
                            <span class="tab-ctx-item-label">{w.name}</span>
                          </button>
                        )}
                      </For>
                    </div>
                  </div>
                </Show>
              </Show>

              <div class="ctx-sep" />
              <button
                class="tab-ctx-danger"
                onClick={() => {
                  void closeTab(t().id);
                  props.onClose();
                }}
              >
                Close tab
              </button>
            </div>
          );
        }}
      </Show>

      <Show when={!props.tab && props.group}>
        {(g) => (
          <div
            class="tab-ctx tab-ctx-rich glass"
            ref={(el) => {
              menuEl = el;
              clampMenu(el);
            }}
            style={{ left: `${props.pos.x}px`, top: `${props.pos.y}px` }}
          >
            <div class="tab-ctx-head">
              <div class="tab-ctx-title" title={g().name}>
                <span class="tab-group-dot" style={{ background: groupColor(g()), "margin-right": "6px" }} />
                {g().name}
              </div>
            </div>
            <button
              onClick={() => {
                props.onBeginGroupRename(g().id);
                props.onClose();
              }}
            >
              Rename group
            </button>
            <button
              onClick={() => {
                props.onCycleGroupColor(g());
                props.onClose();
              }}
            >
              Change color
            </button>
            <Show when={otherWorkspacesForGroup().length > 0}>
              <div class="ctx-sep" />
              <button
                class="tab-ctx-acc-trigger"
                aria-expanded={openSection() === "group-ws"}
                onClick={() => toggle("group-ws")}
              >
                <span class="tab-ctx-acc-left">
                  <span>Send group to workspace</span>
                </span>
                <span class="tab-ctx-acc-right">
                  <span class="tab-ctx-count">{otherWorkspacesForGroup().length}</span>
                  <span classList={{ "tab-ctx-chev": true, open: openSection() === "group-ws" }}>▸</span>
                </span>
              </button>
              <Show when={openSection() === "group-ws"}>
                <div class="tab-ctx-acc-body">
                  <Show when={otherWorkspacesForGroup().length > 6}>
                    <input
                      class="tab-ctx-filter"
                      placeholder="Filter workspaces…"
                      value={filter()}
                      onInput={(e) => {
                        setFilter(e.currentTarget.value);
                        clampMenu();
                      }}
                      onClick={(e) => e.stopPropagation()}
                    />
                  </Show>
                  <div class="tab-ctx-scroll">
                    <For
                      each={filteredGroupWorkspaces()}
                      fallback={<div class="tab-ctx-empty">No matching workspaces</div>}
                    >
                      {(w) => (
                        <button
                          onClick={() => {
                            props.onSendGroupToWorkspace(g().id, w.id);
                            props.onClose();
                          }}
                        >
                          <WsGlyph w={w} />
                          <span class="tab-ctx-item-label">{w.name}</span>
                        </button>
                      )}
                    </For>
                  </div>
                </div>
              </Show>
            </Show>
            <div class="ctx-sep" />
            <button
              class="tab-ctx-danger"
              onClick={() => {
                void deleteGroup(g().id);
                props.onClose();
              }}
            >
              Ungroup
            </button>
          </div>
        )}
      </Show>
    </Portal>
  );
};

export default TabContextMenu;
