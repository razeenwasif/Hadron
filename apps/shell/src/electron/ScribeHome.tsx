import { For, Show, createMemo, createSignal, type Component } from "solid-js";
import Icon from "../Icon";
import { setElectronApp } from "../electronOpen";
import { ChevronSvg, CloseSvg, SortSvg } from "./ElectronIcons";
import type { ScribePageSummary } from "./ipc";
import {
  activeScribePath,
  openScribeCanvas,
  openScribePageInStudio,
  scribeNotebooks,
  scribeStat,
  setScribeViewMode,
} from "./state";

const FOLDER_PASTELS = [
  "#f2bfa0", // peach
  "#f2aec4", // rose
  "#a3cdf5", // sky
  "#ade0cc", // mint
  "#f0db94", // butter
  "#b8bec9", // slate
  "#ccb0f2", // lavender
  "#bdcca8", // sage
  "#9c7bf2", // violet
];

type FolderSort = "recent" | "az";

function relativeTime(epochSecs: number): string {
  if (!epochSecs) return "recently";
  const diff = Math.max(0, Math.floor(Date.now() / 1000) - epochSecs);
  if (diff < 60) return "just now";
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  const days = Math.floor(diff / 86400);
  if (days === 1) return "yesterday";
  if (days < 30) return `${days}d ago`;
  return `${Math.floor(days / 30)}mo ago`;
}

const ScribeHome: Component = () => {
  const [selectedFolder, setSelectedFolder] = createSignal<string | null>(null);
  const [selectedSection, setSelectedSection] = createSignal<string | null>(null);
  const [folderSort, setFolderSort] = createSignal<FolderSort>("recent");

  const allPages = createMemo<ScribePageSummary[]>(() => {
    const out: ScribePageSummary[] = [];
    for (const nb of scribeNotebooks()) {
      for (const sec of nb.sections) {
        for (const p of sec.pages) out.push(p);
      }
    }
    return out;
  });

  const recentPages = createMemo(() =>
    [...allPages()].sort((a, b) => b.modified - a.modified).slice(0, 14),
  );

  const folderCards = createMemo(() => {
    const mapped = scribeNotebooks().map((nb, idx) => {
      let pageCount = 0;
      let latest = 0;
      for (const sec of nb.sections) {
        pageCount += sec.pages.length;
        for (const pg of sec.pages) {
          if (pg.modified > latest) latest = pg.modified;
        }
      }
      return {
        name: nb.name,
        path: nb.path,
        sectionCount: nb.sections.length,
        pageCount,
        latest,
        color: FOLDER_PASTELS[idx % FOLDER_PASTELS.length]!,
      };
    });
    if (folderSort() === "az") {
      return [...mapped].sort((a, b) => a.name.localeCompare(b.name));
    }
    return [...mapped].sort((a, b) => b.latest - a.latest || a.name.localeCompare(b.name));
  });

  const activeFolderObj = createMemo(() =>
    selectedFolder() ? scribeNotebooks().find((n) => n.name === selectedFolder()) ?? null : null,
  );

  const activeFolderPages = createMemo(() => {
    const nb = activeFolderObj();
    if (!nb) return [];
    const secFilter = selectedSection();
    const pages: ScribePageSummary[] = [];
    for (const sec of nb.sections) {
      if (secFilter && sec.name !== secFilter) continue;
      for (const p of sec.pages) pages.push(p);
    }
    return pages.sort((a, b) => b.modified - a.modified);
  });

  const handleDone = () => {
    if (activeScribePath() && scribeStat()?.available) {
      setScribeViewMode("canvas");
    } else {
      setElectronApp("electron");
    }
  };

  return (
    <div class="sc-home">
      <div class="sc-home-inner">
        <header class="sc-hero">
          <div>
            <div class="sc-eyebrow">Scribe</div>
            <h1 class="sc-title">Library</h1>
          </div>
          <div class="sc-hero-actions">
            <button
              type="button"
              class="sc-plus-btn"
              title="New Scribe page"
              aria-label="New Scribe page"
              onClick={() => openScribeCanvas(true)}
            >
              +
            </button>
            <button type="button" class="sc-done-btn" onClick={handleDone}>
              Done
            </button>
          </div>
        </header>

        <section class="sc-section" aria-label="Recent ink pages">
          <div class="sc-row-head">
            <h2 class="sc-sec-kicker">RECENT</h2>
          </div>
          <Show
            when={recentPages().length > 0}
            fallback={
              <div class="sc-empty-mini">
                No recent ink pages yet — click <strong>+</strong> to start sketching on the canvas.
              </div>
            }
          >
            <div class="sc-recent-rail">
              <For each={recentPages()}>
                {(pg) => {
                  const isCloud = pg.preview.startsWith("In iCloud");
                  return (
                    <button
                      type="button"
                      class="sc-thumb-card"
                      onClick={() => void openScribePageInStudio(pg.path)}
                    >
                      <div class="sc-paper">
                        <div class="sc-paper-margin" />
                        <div class="sc-paper-ink">
                          <Show when={pg.preview && !isCloud} fallback={<span class="sc-paper-mark">{pg.title}</span>}>
                            {pg.preview}
                          </Show>
                        </div>
                        <Show when={pg.links.length > 0}>
                          <span class="sc-paper-link-dot" title={`${pg.links.length} links`} />
                        </Show>
                      </div>
                      <div class="sc-thumb-title" title={pg.title}>
                        {pg.title}
                      </div>
                      <div class="sc-thumb-sub" title={`${pg.notebook} · ${pg.section}`}>
                        {pg.section || pg.notebook}
                      </div>
                    </button>
                  );
                }}
              </For>
            </div>
          </Show>
        </section>

        <section class="sc-section" aria-label="Folders">
          <div class="sc-row-head">
            <h2 class="sc-sec-kicker">FOLDERS</h2>
            <button
              type="button"
              class="sc-sort-pill"
              onClick={() => setFolderSort((s) => (s === "recent" ? "az" : "recent"))}
              title="Toggle folder sort"
            >
              <SortSvg size={12} />
              <span>{folderSort() === "recent" ? "Recent" : "A–Z"}</span>
              <span style={{ opacity: 0.65, display: "inline-flex" }}>
                <ChevronSvg open />
              </span>
            </button>
          </div>

          <div class="sc-folder-grid">
            <For each={folderCards()}>
              {(nb) => {
                const isOn = () => selectedFolder() === nb.name;
                return (
                  <div class="sc-folder-slot">
                    <button
                      type="button"
                      classList={{ "sc-folder-card": true, active: isOn() }}
                      style={{ "--folder-bg": nb.color }}
                      onClick={() => {
                        if (isOn()) {
                          setSelectedFolder(null);
                          setSelectedSection(null);
                        } else {
                          setSelectedFolder(nb.name);
                          setSelectedSection(null);
                        }
                      }}
                    >
                      <span class="sc-folder-title">{nb.name}</span>
                    </button>
                    <div class="sc-folder-cap">
                      {nb.pageCount} {nb.pageCount === 1 ? "notebook" : "notebooks"}
                    </div>
                  </div>
                );
              }}
            </For>

            <div class="sc-folder-slot">
              <button
                type="button"
                class="sc-folder-add"
                title="Create new Scribe page"
                onClick={() => openScribeCanvas(true)}
              >
                <span>+</span>
              </button>
              <div class="sc-folder-cap" style={{ opacity: 0.55 }}>
                New page
              </div>
            </div>
          </div>

          <Show when={activeFolderObj()}>
            {(nb) => (
              <div class="sc-folder-drawer">
                <div class="sc-drawer-head">
                  <div style={{ display: "flex", "align-items": "center", gap: "8px", "flex-wrap": "wrap" }}>
                    <Icon name="scribe" size={14} />
                    <strong>{nb().name}</strong>
                    <span class="sc-thumb-sub" style={{ "margin-top": 0 }}>
                      {activeFolderPages().length} pages
                    </span>
                  </div>
                  <button
                    type="button"
                    class="el-mini-btn"
                    onClick={() => {
                      setSelectedFolder(null);
                      setSelectedSection(null);
                    }}
                  >
                    <CloseSvg size={11} />
                    <span>Close</span>
                  </button>
                </div>

                <Show when={nb().sections.length > 1}>
                  <div class="sc-sec-strip">
                    <button
                      type="button"
                      classList={{ "sc-sec-pill": true, on: selectedSection() == null }}
                      onClick={() => setSelectedSection(null)}
                    >
                      All sections
                    </button>
                    <For each={nb().sections}>
                      {(sec) => (
                        <button
                          type="button"
                          classList={{ "sc-sec-pill": true, on: selectedSection() === sec.name }}
                          onClick={() =>
                            setSelectedSection(selectedSection() === sec.name ? null : sec.name)
                          }
                        >
                          <span>{sec.name}</span>
                          <span class="sc-sec-count">{sec.pages.length}</span>
                        </button>
                      )}
                    </For>
                  </div>
                </Show>

                <div class="sc-recent-rail" style={{ "padding-top": "4px" }}>
                  <For each={activeFolderPages()}>
                    {(pg) => (
                      <button
                        type="button"
                        class="sc-thumb-card"
                        onClick={() => void openScribePageInStudio(pg.path)}
                      >
                        <div class="sc-paper">
                          <div class="sc-paper-margin" />
                          <div class="sc-paper-ink">
                            {pg.preview && !pg.preview.startsWith("In iCloud")
                              ? pg.preview
                              : pg.title}
                          </div>
                        </div>
                        <div class="sc-thumb-title">{pg.title}</div>
                        <div class="sc-thumb-sub">
                          {pg.section} · {relativeTime(pg.modified)}
                        </div>
                      </button>
                    )}
                  </For>
                </div>
              </div>
            )}
          </Show>
        </section>
      </div>
    </div>
  );
};

export default ScribeHome;
