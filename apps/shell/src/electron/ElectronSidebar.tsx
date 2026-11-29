import {
  For,
  Show,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  onMount,
  type Component,
} from "solid-js";
import { Portal } from "solid-js/web";
import Icon from "../Icon";
import { electronApp, setElectronApp } from "../electronOpen";
import type { ElectronFileNode } from "./ipc";
import {
  activeScribePath,
  activeTab,
  createFolder,
  createNote,
  deleteVaultItem,
  flushSave,
  initElectron,
  openDailyNote,
  openGraph,
  openHomeTab,
  openNote,
  openScribeCanvas,
  openScribeHome,
  openScribePageInStudio,
  renameVaultItem,
  runUnifiedSearch,
  scribeHits,
  scribeNotebooks,
  scribeStat,
  searchHits,
  searchQuery,
  selectedTag,
  setSelectedTag,
  setSplitPath,
  switchVault,
  toggleVaultBookmark,
  toggleVaultTask,
  vault,
} from "./state";
import "./Electron.css";

const stemName = (name: string) => name.replace(/\.(?:md|markdown|mdx)$/i, "");

const ElectronSidebar: Component<{ onExit: () => void }> = (props) => {
  const [filesOpen, setFilesOpen] = createSignal(true);
  const [bmOpen, setBmOpen] = createSignal(true);
  const [tasksOpen, setTasksOpen] = createSignal(false);
  const [tagsOpen, setTagsOpen] = createSignal(false);
  const [scribeOpen, setScribeOpen] = createSignal(true);
  const [collapsedDirs, setCollapsedDirs] = createSignal<Record<string, boolean>>({});
  const [collapsedNbs, setCollapsedNbs] = createSignal<Record<string, boolean>>({});
  const [renaming, setRenaming] = createSignal<string | null>(null);
  const [dragOverDir, setDragOverDir] = createSignal<string | null>(null);
  const [ctx, setCtx] = createSignal<{ x: number; y: number; node: ElectronFileNode } | null>(null);
  const [vaultPickerOpen, setVaultPickerOpen] = createSignal(false);
  const [vaultDraft, setVaultDraft] = createSignal("");

  onMount(() => {
    void initElectron();
  });

  createEffect(() => {
    if (!ctx()) return;
    const close = () => setCtx(null);
    window.addEventListener("click", close);
    onCleanup(() => window.removeEventListener("click", close));
  });

  const activePath = () => {
    const t = activeTab();
    return t && (t.kind === "note" || t.kind === "canvas") ? t.path : null;
  };

  const toggleDir = (p: string) =>
    setCollapsedDirs((prev) => ({ ...prev, [p]: !prev[p] }));

  const toggleNb = (k: string) =>
    setCollapsedNbs((prev) => ({ ...prev, [k]: !prev[k] }));

  const tagCounts = createMemo(() => {
    const map = new Map<string, number>();
    for (const n of vault()?.notes ?? []) {
      for (const t of n.tags) {
        map.set(t, (map.get(t) ?? 0) + 1);
      }
    }
    return [...map.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  });

  const taggedNotes = createMemo(() => {
    const tag = selectedTag();
    if (!tag) return [];
    return (vault()?.notes ?? []).filter((n) => n.tags.includes(tag));
  });

  const commitRename = async (node: ElectronFileNode, rawName: string) => {
    setRenaming(null);
    const trimmed = rawName.trim();
    if (!trimmed || trimmed === node.name || trimmed === stemName(node.name)) return;
    const parent = node.path.includes("/") ? node.path.slice(0, node.path.lastIndexOf("/")) : "";
    const targetName =
      node.is_dir || trimmed.includes(".")
        ? trimmed
        : `${trimmed}.${node.ext ?? "md"}`;
    const to = parent ? `${parent}/${targetName}` : targetName;
    await renameVaultItem(node.path, to).catch(() => {});
  };

  const TreeNode: Component<{ node: ElectronFileNode; depth: number }> = (p) => {
    const isCollapsed = () => !!collapsedDirs()[p.node.path];
    const isActive = () => p.node.path === activePath();
    const isStarred = () => (vault()?.bookmarks ?? []).includes(p.node.path);

    return (
      <>
        <div
          classList={{
            "el-tree-row": true,
            active: isActive(),
            "drag-over": dragOverDir() === p.node.path,
          }}
          style={{ "padding-left": `${6 + p.depth * 12}px` }}
          draggable={renaming() !== p.node.path}
          onDragStart={(e) => {
            e.dataTransfer?.setData("text/electron-path", p.node.path);
          }}
          onDragOver={(e) => {
            if (!p.node.is_dir) return;
            e.preventDefault();
            setDragOverDir(p.node.path);
          }}
          onDragLeave={() => setDragOverDir((d) => (d === p.node.path ? null : d))}
          onDrop={(e) => {
            e.preventDefault();
            setDragOverDir(null);
            if (!p.node.is_dir) return;
            const from = e.dataTransfer?.getData("text/electron-path");
            if (!from || from === p.node.path || p.node.path.startsWith(`${from}/`)) return;
            const base = from.split("/").pop()!;
            void renameVaultItem(from, `${p.node.path}/${base}`).catch(() => {});
          }}
          onClick={() => {
            if (p.node.is_dir) toggleDir(p.node.path);
            else void openNote(p.node.path);
          }}
          onContextMenu={(e) => {
            e.preventDefault();
            setCtx({ x: e.clientX, y: e.clientY, node: p.node });
          }}
        >
          <span class="el-twisty">{p.node.is_dir ? (isCollapsed() ? "▸" : "▾") : "·"}</span>
          <Show
            when={renaming() === p.node.path}
            fallback={
              <span class="el-tree-label" title={p.node.path}>
                {p.node.is_dir ? p.node.name : p.node.ext === "canvas" ? `❖ ${stemName(p.node.name)}` : stemName(p.node.name)}
              </span>
            }
          >
            <input
              class="el-inline-input"
              autofocus
              value={p.node.is_dir ? p.node.name : stemName(p.node.name)}
              onClick={(e) => e.stopPropagation()}
              onBlur={(e) => void commitRename(p.node, e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") e.currentTarget.blur();
                else if (e.key === "Escape") setRenaming(null);
              }}
            />
          </Show>
          <Show when={isStarred()}>
            <span style={{ "font-size": "10px", color: "var(--flux-teal)" }}>★</span>
          </Show>
        </div>
        <Show when={p.node.is_dir && !isCollapsed()}>
          <For each={p.node.children}>{(ch) => <TreeNode node={ch} depth={p.depth + 1} />}</For>
        </Show>
      </>
    );
  };

  return (
    <div class="el-sidebar-root">
      <div class="el-side-top" data-tauri-drag-region="deep">
        <button
          type="button"
          class="el-back-btn"
          title="Return to Hadron browser tabs"
          onClick={() => {
            void flushSave();
            props.onExit();
          }}
        >
          ← Browser
        </button>
        <div class="el-app-seg" role="tablist" aria-label="Studio mode">
          <button
            type="button"
            classList={{ on: electronApp() === "electron" }}
            onClick={() => setElectronApp("electron")}
          >
            <Icon name="electron" size={12} />
            <span>Electron</span>
          </button>
          <button
            type="button"
            classList={{ on: electronApp() === "scribe" }}
            onClick={() => openScribeHome()}
          >
            <Icon name="scribe" size={12} />
            <span>Scribe</span>
          </button>
        </div>
      </div>

      <Show
        when={electronApp() === "electron"}
        fallback={
          <>
            <div class="el-vault-bar">
              <span class="el-vault-name" style={{ cursor: "default" }} title={scribeStat()?.root ?? ""}>
                Scribe
              </span>
              <div class="el-vault-actions">
                <button type="button" class="el-mini-btn" title="Scribe Home" onClick={() => openScribeHome()}>
                  ⌂
                </button>
                <Show when={scribeStat()?.available}>
                  <button
                    type="button"
                    class="el-mini-btn"
                    title="New Scribe page"
                    onClick={() => openScribeCanvas(true)}
                  >
                    +Page
                  </button>
                  <button
                    type="button"
                    class="el-mini-btn"
                    title="Open Canvas"
                    onClick={() => openScribeCanvas(false)}
                  >
                    Canvas
                  </button>
                </Show>
              </div>
            </div>

            <div class="el-search-wrap">
              <input
                class="el-search"
                placeholder="Search Scribe pages…"
                value={searchQuery()}
                onInput={(e) => void runUnifiedSearch(e.currentTarget.value)}
              />
              <Show when={searchQuery()}>
                <button type="button" class="el-search-clear" onClick={() => void runUnifiedSearch("")}>
                  ✕
                </button>
              </Show>
            </div>

            <div class="el-side-scroll">
              <Show when={searchQuery().trim().length > 0}>
                <div style={{ "margin-bottom": "6px" }}>
                  <div class="el-sec-head" style={{ cursor: "default" }}>
                    <span>Search Results</span>
                    <span class="el-sec-count">{scribeHits().length}</span>
                  </div>
                  <For each={scribeHits()}>
                    {(s) => (
                      <button
                        type="button"
                        classList={{ "el-tree-row": true, active: activeScribePath() === s.path }}
                        onClick={() => void openScribePageInStudio(s.path)}
                      >
                        <Icon name="scribe" size={11} />
                        <span class="el-tree-label">{s.title}</span>
                      </button>
                    )}
                  </For>
                </div>
              </Show>

              <div class="el-sec-head" style={{ cursor: "default" }}>
                <span>Notebooks</span>
                <span class="el-sec-count">{scribeNotebooks().length}</span>
              </div>
              <Show
                when={scribeNotebooks().length > 0}
                fallback={
                  <div style={{ padding: "4px 8px", "font-size": "11.5px", color: "var(--flux-text-mute)" }}>
                    No Scribe notebooks found yet.
                  </div>
                }
              >
                <For each={scribeNotebooks()}>
                  {(nb) => {
                    const nbPageCount = () => nb.sections.reduce((acc, s) => acc + s.pages.length, 0);
                    return (
                      <>
                        <button type="button" class="el-tree-row" onClick={() => toggleNb(nb.path)}>
                          <span class="el-twisty">{collapsedNbs()[nb.path] ? "▸" : "▾"}</span>
                          <Icon name="scribe" size={11} />
                          <span class="el-tree-label">{nb.name}</span>
                          <span class="el-sec-count">{nbPageCount()}</span>
                        </button>
                        <Show when={!collapsedNbs()[nb.path]}>
                          <For each={nb.sections}>
                            {(sec) => (
                              <>
                                <div class="el-tree-row" style={{ "padding-left": "18px", opacity: 0.78, cursor: "default" }}>
                                  <span class="el-twisty">·</span>
                                  <span class="el-tree-label">{sec.name}</span>
                                  <span class="el-sec-count">{sec.pages.length}</span>
                                </div>
                                <For each={sec.pages}>
                                  {(pg) => (
                                    <button
                                      type="button"
                                      classList={{ "el-tree-row": true, active: activeScribePath() === pg.path }}
                                      style={{ "padding-left": "30px" }}
                                      onClick={() => void openScribePageInStudio(pg.path)}
                                    >
                                      <span class="el-twisty">✎</span>
                                      <span class="el-tree-label">{pg.title}</span>
                                    </button>
                                  )}
                                </For>
                              </>
                            )}
                          </For>
                        </Show>
                      </>
                    );
                  }}
                </For>
              </Show>
            </div>

            <div class="el-side-foot">
              <span>
                {scribeNotebooks().length} notebooks ·{" "}
                {scribeNotebooks().reduce(
                  (sum, nb) => sum + nb.sections.reduce((s, sec) => s + sec.pages.length, 0),
                  0,
                )}{" "}
                pages
              </span>
              <Show when={scribeStat()?.available}>
                <button type="button" class="el-mini-btn" onClick={() => openScribeCanvas(true)}>
                  +Page
                </button>
              </Show>
            </div>
          </>
        }
      >

      <div class="el-vault-bar">
        <span
          class="el-vault-name"
          title={`${vault()?.root ?? "OnyxVault"} — click to switch vault`}
          onClick={() => {
            setVaultDraft(vault()?.root ?? "~/OnyxVault");
            setVaultPickerOpen((v) => !v);
          }}
        >
          {vault()?.name ?? "Electron"}
        </span>
        <div class="el-vault-actions">
          <button type="button" class="el-mini-btn" title="Home (Today view)" onClick={() => openHomeTab()}>
            ⌂
          </button>
          <button type="button" class="el-mini-btn" title="New note" onClick={() => void createNote()}>
            +Note
          </button>
          <button type="button" class="el-mini-btn" title="New canvas" onClick={() => void createNote("", ".canvas")}>
            ❖
          </button>
          <button type="button" class="el-mini-btn" title="Daily note" onClick={() => void openDailyNote()}>
            Today
          </button>
          <button type="button" class="el-mini-btn" title="Knowledge Graph" onClick={() => openGraph()}>
            ◎
          </button>
        </div>
      </div>

      <Show when={vaultPickerOpen()}>
        <div class="el-vault-popover">
          <input
            value={vaultDraft()}
            placeholder="~/OnyxVault"
            onInput={(e) => setVaultDraft(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                void switchVault(vaultDraft(), true).then(() => setVaultPickerOpen(false));
              }
            }}
          />
          <div style={{ display: "flex", gap: "6px" }}>
            <button
              type="button"
              class="el-btn-primary"
              style={{ flex: 1 }}
              onClick={() => void switchVault(vaultDraft(), true).then(() => setVaultPickerOpen(false))}
            >
              Open / Create
            </button>
            <button type="button" class="el-mini-btn" onClick={() => setVaultPickerOpen(false)}>
              Cancel
            </button>
          </div>
        </div>
      </Show>

      <div class="el-search-wrap">
        <input
          class="el-search"
          placeholder="Search notes & Scribe…"
          value={searchQuery()}
          onInput={(e) => void runUnifiedSearch(e.currentTarget.value)}
        />
        <Show when={searchQuery()}>
          <button type="button" class="el-search-clear" onClick={() => void runUnifiedSearch("")}>
            ✕
          </button>
        </Show>
      </div>

      <div class="el-side-scroll">
        <Show when={searchQuery().trim().length > 0}>
          <div style={{ "margin-bottom": "6px" }}>
            <div class="el-sec-head" style={{ cursor: "default" }}>
              <span>Search Results</span>
              <span class="el-sec-count">{searchHits().length + scribeHits().length}</span>
            </div>
            <For each={searchHits()}>
              {(h) => (
                <button type="button" class="el-tree-row" onClick={() => void openNote(h.path)}>
                  <span class="el-twisty">·</span>
                  <span class="el-tree-label">{h.title}</span>
                </button>
              )}
            </For>
            <For each={scribeHits()}>
              {(s) => (
                <button
                  type="button"
                  class="el-tree-row"
                  onClick={() => void openScribePageInStudio(s.path)}
                >
                  <Icon name="scribe" size={11} />
                  <span class="el-tree-label">{s.title}</span>
                </button>
              )}
            </For>
          </div>
        </Show>

        {/* Files Section */}
        <button type="button" class="el-sec-head" onClick={() => setFilesOpen((v) => !v)}>
          <span>{filesOpen() ? "▾" : "▸"} Files</span>
          <span class="el-sec-count">{vault()?.notes.length ?? 0}</span>
        </button>
        <Show when={filesOpen()}>
          <Show when={vault()?.exists} fallback={<div style={{ padding: "4px 8px", "font-size": "11.5px", color: "var(--flux-text-mute)" }}>No vault opened yet.</div>}>
            <For each={vault()?.tree.children ?? []}>
              {(node) => <TreeNode node={node} depth={0} />}
            </For>
          </Show>
        </Show>

        {/* Bookmarks Section */}
        <Show when={(vault()?.bookmarks.length ?? 0) > 0}>
          <button type="button" class="el-sec-head" onClick={() => setBmOpen((v) => !v)}>
            <span>{bmOpen() ? "▾" : "▸"} Bookmarks</span>
            <span class="el-sec-count">{vault()?.bookmarks.length ?? 0}</span>
          </button>
          <Show when={bmOpen()}>
            <For each={vault()?.bookmarks ?? []}>
              {(bp) => (
                <button
                  type="button"
                  classList={{ "el-tree-row": true, active: bp === activePath() }}
                  onClick={() => void openNote(bp)}
                >
                  <span class="el-twisty">★</span>
                  <span class="el-tree-label">{stemName(bp.split("/").pop() ?? bp)}</span>
                </button>
              )}
            </For>
          </Show>
        </Show>

        {/* Open Tasks Section */}
        <Show when={(vault()?.todos.length ?? 0) > 0}>
          <button type="button" class="el-sec-head" onClick={() => setTasksOpen((v) => !v)}>
            <span>{tasksOpen() ? "▾" : "▸"} Open Tasks</span>
            <span class="el-sec-count">{vault()?.todos.length ?? 0}</span>
          </button>
          <Show when={tasksOpen()}>
            <For each={(vault()?.todos ?? []).slice(0, 40)}>
              {(t) => (
                <div class="el-task-row">
                  <input
                    type="checkbox"
                    checked={false}
                    onChange={() => void toggleVaultTask(t.path, t.line)}
                  />
                  <span
                    class="el-task-text"
                    title={`${t.title}:${t.line}`}
                    onClick={() => void openNote(t.path)}
                  >
                    {t.text}
                  </span>
                </div>
              )}
            </For>
          </Show>
        </Show>

        {/* Tags Section */}
        <Show when={tagCounts().length > 0}>
          <button type="button" class="el-sec-head" onClick={() => setTagsOpen((v) => !v)}>
            <span>{tagsOpen() ? "▾" : "▸"} Tags</span>
            <span class="el-sec-count">{tagCounts().length}</span>
          </button>
          <Show when={tagsOpen()}>
            <div class="el-tags-wrap">
              <For each={tagCounts()}>
                {([tag, count]) => (
                  <button
                    type="button"
                    classList={{ "el-tag-chip": true, on: selectedTag() === tag }}
                    onClick={() => setSelectedTag((cur) => (cur === tag ? null : tag))}
                  >
                    #{tag} · {count}
                  </button>
                )}
              </For>
            </div>
            <Show when={selectedTag()}>
              <For each={taggedNotes()}>
                {(n) => (
                  <button type="button" class="el-tree-row" onClick={() => void openNote(n.path)}>
                    <span class="el-twisty">·</span>
                    <span class="el-tree-label">{n.title}</span>
                  </button>
                )}
              </For>
            </Show>
          </Show>
        </Show>

        {/* Scribe Notebooks Section */}
        <button type="button" class="el-sec-head" onClick={() => setScribeOpen((v) => !v)}>
          <span>{scribeOpen() ? "▾" : "▸"} Scribe Notebooks</span>
          <span class="el-sec-count">{scribeNotebooks().length}</span>
        </button>
        <Show when={scribeOpen()}>
          <Show
            when={scribeNotebooks().length > 0}
            fallback={
              <div style={{ padding: "4px 8px", "font-size": "11.5px", color: "var(--flux-text-mute)" }}>
                No notebooks in ~/Documents/Scribe Notebooks
              </div>
            }
          >
            <For each={scribeNotebooks()}>
              {(nb) => (
                <>
                  <button type="button" class="el-tree-row" onClick={() => toggleNb(nb.path)}>
                    <span class="el-twisty">{collapsedNbs()[nb.path] ? "▸" : "▾"}</span>
                    <Icon name="scribe" size={11} />
                    <span class="el-tree-label">{nb.name}</span>
                  </button>
                  <Show when={!collapsedNbs()[nb.path]}>
                    <For each={nb.sections}>
                      {(sec) => (
                        <>
                          <div class="el-tree-row" style={{ "padding-left": "18px", opacity: 0.78, cursor: "default" }}>
                            <span class="el-twisty">·</span>
                            <span class="el-tree-label">{sec.name}</span>
                          </div>
                          <For each={sec.pages}>
                            {(pg) => (
                              <button
                                type="button"
                                class="el-tree-row"
                                style={{ "padding-left": "30px" }}
                                onClick={() => void openScribePageInStudio(pg.path)}
                              >
                                <span class="el-twisty">✎</span>
                                <span class="el-tree-label">{pg.title}</span>
                              </button>
                            )}
                          </For>
                        </>
                      )}
                    </For>
                  </Show>
                </>
              )}
            </For>
          </Show>
        </Show>
      </div>

      <div class="el-side-foot">
        <span>
          {vault()?.notes.length ?? 0} notes · {tagCounts().length} tags
        </span>
        <button
          type="button"
          class="el-mini-btn"
          onClick={() => {
            const folder = `Folder ${Date.now().toString().slice(-3)}`;
            void createFolder(folder);
          }}
        >
          +Folder
        </button>
      </div>
      </Show>

      <Show when={ctx()}>
        {(c) => (
          <Portal>
            <div class="el-ctx-menu" style={{ left: `${c().x}px`, top: `${c().y}px` }}>
              <Show when={!c().node.is_dir}>
                <button
                  onClick={() => {
                    setSplitPath(c().node.path);
                    setCtx(null);
                  }}
                >
                  Open in split pane
                </button>
                <button
                  onClick={() => {
                    void toggleVaultBookmark(c().node.path);
                    setCtx(null);
                  }}
                >
                  {(vault()?.bookmarks ?? []).includes(c().node.path) ? "Remove bookmark" : "Bookmark note"}
                </button>
              </Show>
              <Show when={c().node.is_dir}>
                <button
                  onClick={() => {
                    void createNote(c().node.path);
                    setCtx(null);
                  }}
                >
                  New note here
                </button>
              </Show>
              <button
                onClick={() => {
                  setRenaming(c().node.path);
                  setCtx(null);
                }}
              >
                Rename
              </button>
              <button
                style={{ color: "var(--flux-warn)" }}
                onClick={() => {
                  void deleteVaultItem(c().node.path);
                  setCtx(null);
                }}
              >
                Move to Trash
              </button>
            </div>
          </Portal>
        )}
      </Show>
    </div>
  );
};

export default ElectronSidebar;
