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
import {
  ArrowLeftSvg,
  CalendarSvg,
  CanvasSvg,
  ChevronSvg,
  CloseSvg,
  FolderPlusSvg,
  HomeSvg,
  NotePlusSvg,
  PenSvg,
  SettingsSvg,
  StarSvg,
  VaultSvg,
} from "./ElectronIcons";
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
  vault,
} from "./state";
import "./Electron.css";

const stemName = (name: string) => name.replace(/\.(?:md|markdown|mdx)$/i, "");
const INK_SWATCHES = ["#ea8558", "#f2aec4", "#a3cdf5", "#ade0cc", "#ccb0f2", "#f0db94"];

const DAYS_LONG = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS_LONG = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

const ElectronSidebar: Component<{ onExit: () => void }> = (props) => {
  const [filesOpen, setFilesOpen] = createSignal(true);
  const [bmOpen, setBmOpen] = createSignal(true);
  const [inkOpen, setInkOpen] = createSignal(true);
  const [tagsOpen, setTagsOpen] = createSignal(false);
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

  const todaySummary = createMemo(() => {
    const d = new Date();
    return {
      dayName: DAYS_LONG[d.getDay()]!,
      dayNum: d.getDate(),
      month: MONTHS_LONG[d.getMonth()]!,
    };
  });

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
          style={{ "padding-left": `${6 + p.depth * 11}px` }}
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
          <Show when={p.node.is_dir}>
            <span class="el-twisty">
              <ChevronSvg open={!isCollapsed()} />
            </span>
          </Show>
          <Show
            when={renaming() === p.node.path}
            fallback={
              <span class="el-tree-label" title={p.node.path}>
                <Show when={!p.node.is_dir && p.node.ext === "canvas"}>
                  <CanvasSvg size={11} />{" "}
                </Show>
                {p.node.is_dir ? p.node.name : stemName(p.node.name)}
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
            <span class="el-twisty" style={{ color: "var(--el-text-mute)" }}>
              <StarSvg filled size={11} />
            </span>
          </Show>
          <Show when={isActive()}>
            <span class="el-row-dot" />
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
          <ArrowLeftSvg size={13} />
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
                Scribe Library
              </span>
              <div class="el-vault-actions">
                <button type="button" class="el-mini-btn" title="Library home" onClick={() => openScribeHome()}>
                  <HomeSvg size={13} />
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
                placeholder="Search Scribe pages..."
                value={searchQuery()}
                onInput={(e) => void runUnifiedSearch(e.currentTarget.value)}
              />
              <Show when={searchQuery()}>
                <button type="button" class="el-search-clear" onClick={() => void runUnifiedSearch("")}>
                  <CloseSvg size={11} />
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
                <span>Folders</span>
                <span class="el-sec-count">{scribeNotebooks().length}</span>
              </div>
              <Show
                when={scribeNotebooks().length > 0}
                fallback={
                  <div style={{ padding: "4px 8px", "font-size": "11.5px", color: "var(--el-text-mute)" }}>
                    No Scribe notebooks found yet.
                  </div>
                }
              >
                <For each={scribeNotebooks()}>
                  {(nb, i) => {
                    const nbPageCount = () => nb.sections.reduce((acc, s) => acc + s.pages.length, 0);
                    return (
                      <>
                        <button type="button" class="el-tree-row" onClick={() => toggleNb(nb.path)}>
                          <span class="el-twisty">
                            <ChevronSvg open={!collapsedNbs()[nb.path]} />
                          </span>
                          <span
                            class="el-ink-swatch"
                            style={{ background: INK_SWATCHES[i() % INK_SWATCHES.length] }}
                          />
                          <span class="el-tree-label">{nb.name}</span>
                          <span class="el-sec-count">{nbPageCount()}</span>
                        </button>
                        <Show when={!collapsedNbs()[nb.path]}>
                          <For each={nb.sections}>
                            {(sec) => (
                              <>
                                <div class="el-tree-row" style={{ "padding-left": "20px", opacity: 0.72, cursor: "default" }}>
                                  <span class="el-twisty" />
                                  <span class="el-tree-label">{sec.name}</span>
                                  <span class="el-sec-count">{sec.pages.length}</span>
                                </div>
                                <For each={sec.pages}>
                                  {(pg) => (
                                    <button
                                      type="button"
                                      classList={{ "el-tree-row": true, active: activeScribePath() === pg.path }}
                                      style={{ "padding-left": "32px" }}
                                      onClick={() => void openScribePageInStudio(pg.path)}
                                    >
                                      <span class="el-twisty">
                                        <PenSvg size={11} />
                                      </span>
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
                {scribeNotebooks().length} folders ·{" "}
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
        {/* Obsidian-style Today Summary Card */}
        <button
          type="button"
          classList={{ "el-today-card": true, active: activeTab()?.kind === "home" }}
          onClick={() => openHomeTab()}
          title="Open Today dashboard"
        >
          <span class="el-today-icon">
            <CalendarSvg size={15} />
          </span>
          <div class="el-today-date">
            <span>{todaySummary().dayName}</span>
            <span>{todaySummary().dayNum} {todaySummary().month}</span>
          </div>
          <span class="el-today-open">
            {vault()?.todos.length ?? 0} open <span class="el-today-dot" />
          </span>
        </button>

        <div class="el-side-scroll">
          {/* PINNED Section */}
          <button type="button" class="el-sec-head" onClick={() => setBmOpen((v) => !v)}>
            <ChevronSvg open={bmOpen()} />
            <span>PINNED</span>
            <Show when={(vault()?.bookmarks.length ?? 0) > 0}>
              <span class="el-sec-count">{vault()?.bookmarks.length ?? 0}</span>
            </Show>
          </button>
          <Show when={bmOpen()}>
            <Show
              when={(vault()?.bookmarks.length ?? 0) > 0}
              fallback={
                <div class="el-pinned-hint">
                  Bookmark a note or right-click in Notes to pin it here.
                </div>
              }
            >
              <For each={vault()?.bookmarks ?? []}>
                {(bp) => (
                  <button
                    type="button"
                    classList={{ "el-tree-row": true, active: bp === activePath() }}
                    onClick={() => void openNote(bp)}
                  >
                    <span class="el-twisty" style={{ color: "var(--el-text-mute)" }}>
                      <StarSvg filled size={11} />
                    </span>
                    <span class="el-tree-label">{stemName(bp.split("/").pop() ?? bp)}</span>
                  </button>
                )}
              </For>
            </Show>
          </Show>

          {/* NOTES Section */}
          <div class="el-sec-head-row">
            <button type="button" class="el-sec-head" onClick={() => setFilesOpen((v) => !v)}>
              <ChevronSvg open={filesOpen()} />
              <span>NOTES</span>
              <span class="el-sec-count">{vault()?.notes.length ?? 0}</span>
            </button>
            <div class="el-sec-actions">
              <button type="button" class="el-mini-btn" title="New note" onClick={() => void createNote()}>
                <NotePlusSvg size={13} />
              </button>
              <button
                type="button"
                class="el-mini-btn"
                title="New folder"
                onClick={() => {
                  const folder = `Folder ${Date.now().toString().slice(-3)}`;
                  void createFolder(folder);
                }}
              >
                <FolderPlusSvg size={13} />
              </button>
            </div>
          </div>
          <Show when={filesOpen()}>
            <Show
              when={vault()?.exists}
              fallback={
                <div style={{ padding: "4px 8px", "font-size": "11.5px", color: "var(--el-text-mute)" }}>
                  No vault opened yet.
                </div>
              }
            >
              <For each={vault()?.tree.children ?? []}>
                {(node) => <TreeNode node={node} depth={0} />}
              </For>
            </Show>
          </Show>

          {/* INK Section (Scribe Notebooks with colored swatches matching Image 5) */}
          <button type="button" class="el-sec-head" onClick={() => setInkOpen((v) => !v)}>
            <ChevronSvg open={inkOpen()} />
            <span>INK</span>
            <span class="el-sec-count">{scribeNotebooks().length}</span>
          </button>
          <Show when={inkOpen()}>
            <Show
              when={scribeNotebooks().length > 0}
              fallback={
                <div style={{ padding: "4px 8px", "font-size": "11.5px", color: "var(--el-text-mute)" }}>
                  No notebooks in ~/Documents/Scribe Notebooks
                </div>
              }
            >
              <For each={scribeNotebooks()}>
                {(nb, i) => {
                  const nbPageCount = () => nb.sections.reduce((acc, s) => acc + s.pages.length, 0);
                  return (
                    <>
                      <button type="button" class="el-tree-row" onClick={() => toggleNb(nb.path)}>
                        <span
                          class="el-ink-swatch"
                          style={{ background: INK_SWATCHES[i() % INK_SWATCHES.length] }}
                        />
                        <span class="el-tree-label">{nb.name}</span>
                        <span class="el-sec-count">{nbPageCount()}</span>
                      </button>
                      <Show when={!collapsedNbs()[nb.path]}>
                        <For each={nb.sections}>
                          {(sec) => (
                            <For each={sec.pages}>
                              {(pg) => (
                                <button
                                  type="button"
                                  class="el-tree-row"
                                  style={{ "padding-left": "24px" }}
                                  onClick={() => void openScribePageInStudio(pg.path)}
                                >
                                  <span class="el-twisty">
                                    <PenSvg size={11} />
                                  </span>
                                  <span class="el-tree-label">{pg.title}</span>
                                </button>
                              )}
                            </For>
                          )}
                        </For>
                      </Show>
                    </>
                  );
                }}
              </For>
            </Show>
          </Show>

          {/* TAGS Section */}
          <Show when={tagCounts().length > 0}>
            <button type="button" class="el-sec-head" onClick={() => setTagsOpen((v) => !v)}>
              <ChevronSvg open={tagsOpen()} />
              <span>TAGS</span>
              <span class="el-sec-count">{tagCounts().length}</span>
            </button>
            <Show when={tagsOpen()}>
              <div class="el-tags-wrap">
                <For each={tagCounts()}>
                  {([tag, count]) => (
                    <button
                      type="button"
                      classList={{ "el-tag-chip": true, active: selectedTag() === tag }}
                      onClick={() => setSelectedTag((cur) => (cur === tag ? null : tag))}
                    >
                      #{tag} ({count})
                    </button>
                  )}
                </For>
              </div>
              <Show when={selectedTag()}>
                <For each={taggedNotes()}>
                  {(n) => (
                    <button type="button" class="el-tree-row" onClick={() => void openNote(n.path)}>
                      <span class="el-twisty" />
                      <span class="el-tree-label">{n.title}</span>
                    </button>
                  )}
                </For>
              </Show>
            </Show>
          </Show>
        </div>

        {/* Vault Switcher Footer (Image 1 & 5) */}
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
                class="el-btn-indigo"
                style={{ flex: 1 }}
                onClick={() =>
                  void switchVault(vaultDraft(), true).then(() => setVaultPickerOpen(false))
                }
              >
                Open / Create
              </button>
              <button type="button" class="el-mini-btn" onClick={() => setVaultPickerOpen(false)}>
                Cancel
              </button>
            </div>
          </div>
        </Show>

        <div class="el-side-foot">
          <button
            type="button"
            class="el-vault-switcher"
            title={`${vault()?.root ?? "OnyxVault"} — click to switch vault`}
            onClick={() => {
              setVaultDraft(vault()?.root ?? "~/OnyxVault");
              setVaultPickerOpen((v) => !v);
            }}
          >
            <span class="el-vault-badge">
              <VaultSvg size={12} />
            </span>
            <span class="el-tree-label">{vault()?.name ?? "OnyxVault"}</span>
            <span style={{ opacity: 0.55, display: "inline-flex" }}>
              <ChevronSvg open={vaultPickerOpen()} />
            </span>
          </button>
          <button
            type="button"
            class="el-mini-btn"
            title="Switch / Configure Vault"
            onClick={() => {
              setVaultDraft(vault()?.root ?? "~/OnyxVault");
              setVaultPickerOpen((v) => !v);
            }}
          >
            <SettingsSvg size={14} />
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
                    void openNote(c().node.path);
                    setCtx(null);
                  }}
                >
                  Open in new tab
                </button>
                <button
                  onClick={() => {
                    setSplitPath(c().node.path);
                    setCtx(null);
                  }}
                >
                  Open to the right
                </button>
                <div class="el-ctx-sep" />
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
                Rename…
              </button>
              <Show when={!c().node.is_dir}>
                <button
                  onClick={() => {
                    void toggleVaultBookmark(c().node.path);
                    setCtx(null);
                  }}
                >
                  {(vault()?.bookmarks ?? []).includes(c().node.path) ? "Unbookmark" : "Bookmark"}
                </button>
              </Show>
              <div class="el-ctx-sep" />
              <button
                style={{ color: "var(--el-coral)" }}
                onClick={() => {
                  void deleteVaultItem(c().node.path);
                  setCtx(null);
                }}
              >
                Delete
              </button>
            </div>
          </Portal>
        )}
      </Show>
    </div>
  );
};

export default ElectronSidebar;
