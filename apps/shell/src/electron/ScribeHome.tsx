import { For, Show, createMemo, createSignal, type Component } from "solid-js";
import Icon from "../Icon";
import type { ScribePageSummary } from "./ipc";
import {
  activeScribePath,
  openScribeCanvas,
  openScribePageInStudio,
  scribeNotebooks,
  scribeStat,
} from "./state";

const NB_ACCENTS = [
  "#3dd6c6",
  "#e88255",
  "#9d8df1",
  "#5bc0eb",
  "#7cf5b0",
  "#ffcc66",
];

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

type PageFilter = "all" | "linked";
type PageSort = "recent" | "az";

const ScribeHome: Component = () => {
  const [query, setQuery] = createSignal("");
  const [selectedNotebook, setSelectedNotebook] = createSignal<string | null>(null);
  const [selectedSection, setSelectedSection] = createSignal<string | null>(null);
  const [pageFilter, setPageFilter] = createSignal<PageFilter>("all");
  const [pageSort, setPageSort] = createSignal<PageSort>("recent");

  const allPages = createMemo<ScribePageSummary[]>(() => {
    const out: ScribePageSummary[] = [];
    for (const nb of scribeNotebooks()) {
      for (const sec of nb.sections) {
        for (const p of sec.pages) out.push(p);
      }
    }
    return out;
  });

  const totalSections = createMemo(() =>
    scribeNotebooks().reduce((sum, nb) => sum + nb.sections.length, 0),
  );

  const notebookCards = createMemo(() =>
    scribeNotebooks().map((nb, idx) => {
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
        accent: NB_ACCENTS[idx % NB_ACCENTS.length]!,
      };
    }),
  );

  const activeNbObj = createMemo(() =>
    selectedNotebook() ? scribeNotebooks().find((n) => n.name === selectedNotebook()) ?? null : null,
  );

  const spotlightPage = createMemo<ScribePageSummary | null>(() => {
    const pages = allPages();
    if (pages.length === 0) return null;
    const curPath = activeScribePath();
    if (curPath) {
      const hit = pages.find((p) => p.path === curPath);
      if (hit) return hit;
    }
    return [...pages].sort((a, b) => b.modified - a.modified)[0] ?? null;
  });

  const filteredPages = createMemo(() => {
    const q = query().trim().toLowerCase();
    const nb = selectedNotebook();
    const sec = selectedSection();
    const pf = pageFilter();
    const sort = pageSort();

    let list = allPages().filter((p) => {
      if (nb && p.notebook !== nb) return false;
      if (sec && p.section !== sec) return false;
      if (pf === "linked" && p.links.length === 0) return false;
      if (q) {
        const hay = `${p.title} ${p.notebook} ${p.section} ${p.preview}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    if (sort === "az") {
      list = [...list].sort((a, b) => a.title.localeCompare(b.title));
    } else {
      list = [...list].sort((a, b) => b.modified - a.modified);
    }
    return list;
  });

  return (
    <div class="sc-home">
      <div class="sc-home-inner">
        <header class="sc-hero">
          <div>
            <div class="sc-eyebrow">SCRIBE PEN STUDIO</div>
            <h1 class="sc-title">Scribe</h1>
            <div class="sc-sub">
              {scribeNotebooks().length} notebooks · {totalSections()} sections · {allPages().length} pages
            </div>
          </div>
          <div class="sc-hero-actions">
            <div class="sc-search-box">
              <input
                class="el-search"
                placeholder="Filter ink pages…"
                value={query()}
                onInput={(e) => setQuery(e.currentTarget.value)}
              />
              <Show when={query()}>
                <button type="button" class="el-search-clear" onClick={() => setQuery("")}>
                  ✕
                </button>
              </Show>
            </div>
            <button
              type="button"
              class="el-btn-primary"
              onClick={() => openScribeCanvas(true)}
            >
              + New Page
            </button>
            <Show when={scribeStat()?.available}>
              <button
                type="button"
                class="el-mini-btn"
                onClick={() => openScribeCanvas(false)}
              >
                Open Canvas
              </button>
            </Show>
          </div>
        </header>

        <Show when={!query().trim() && spotlightPage()}>
          {(sp) => (
            <section class="sc-continue" aria-label="Continue writing">
              <div class="sc-continue-meta">
                <div class="sc-continue-crumb">
                  Continue writing · {sp().notebook} › {sp().section}
                </div>
                <h2 class="sc-continue-title">{sp().title}</h2>
                <Show when={sp().preview}>
                  <p class="sc-continue-preview">{sp().preview}</p>
                </Show>
                <div class="sc-continue-tags">
                  <span class="el-meta-pill">Updated {relativeTime(sp().modified)}</span>
                  <For each={sp().links.slice(0, 3)}>
                    {(lnk) => <span class="el-meta-pill">[[{lnk}]]</span>}
                  </For>
                </div>
              </div>
              <button
                type="button"
                class="el-home-continue"
                onClick={() => void openScribePageInStudio(sp().path)}
              >
                <span>Open in Canvas</span>
                <span>›</span>
              </button>
            </section>
          )}
        </Show>

        <Show when={notebookCards().length > 0}>
          <section class="sc-section" aria-label="Notebooks">
            <div class="el-home-card-head">
              <h2>Notebooks</h2>
              <Show when={selectedNotebook()}>
                <button
                  type="button"
                  class="el-home-link"
                  onClick={() => {
                    setSelectedNotebook(null);
                    setSelectedSection(null);
                  }}
                >
                  All notebooks
                </button>
              </Show>
            </div>
            <div class="sc-nb-grid">
              <For each={notebookCards()}>
                {(nb) => {
                  const isOn = () => selectedNotebook() === nb.name;
                  return (
                    <button
                      type="button"
                      classList={{ "sc-nb-card": true, active: isOn() }}
                      style={{ "--nb-accent": nb.accent }}
                      onClick={() => {
                        if (isOn()) {
                          setSelectedNotebook(null);
                          setSelectedSection(null);
                        } else {
                          setSelectedNotebook(nb.name);
                          setSelectedSection(null);
                        }
                      }}
                    >
                      <div class="sc-nb-head">
                        <Icon name="scribe" size={14} />
                        <span class="sc-nb-name">{nb.name}</span>
                      </div>
                      <div class="sc-nb-meta">
                        <span>{nb.sectionCount} {nb.sectionCount === 1 ? "section" : "sections"}</span>
                        <span>·</span>
                        <span>{nb.pageCount} {nb.pageCount === 1 ? "page" : "pages"}</span>
                      </div>
                      <Show when={nb.latest > 0}>
                        <div class="sc-nb-time">Updated {relativeTime(nb.latest)}</div>
                      </Show>
                    </button>
                  );
                }}
              </For>
            </div>

            <Show when={activeNbObj() && activeNbObj()!.sections.length > 1}>
              <div class="sc-sec-strip">
                <button
                  type="button"
                  classList={{ "sc-sec-pill": true, on: selectedSection() == null }}
                  onClick={() => setSelectedSection(null)}
                >
                  All sections
                </button>
                <For each={activeNbObj()!.sections}>
                  {(sec) => (
                    <button
                      type="button"
                      classList={{ "sc-sec-pill": true, on: selectedSection() === sec.name }}
                      onClick={() => setSelectedSection(selectedSection() === sec.name ? null : sec.name)}
                    >
                      <span>{sec.name}</span>
                      <span class="sc-sec-count">{sec.pages.length}</span>
                    </button>
                  )}
                </For>
              </div>
            </Show>
          </section>
        </Show>

        <section class="sc-section" aria-label="Ink pages">
          <div class="el-home-card-head">
            <h2>
              {selectedNotebook() ? `${selectedNotebook()} Pages` : "Recent Ink Pages"}
              <span class="el-home-dim" style={{ "margin-left": "8px" }}>
                {filteredPages().length}
              </span>
            </h2>
            <div class="sc-page-tools">
              <div class="el-mode-seg" role="group" aria-label="Filter pages">
                <button
                  type="button"
                  classList={{ on: pageFilter() === "all" }}
                  onClick={() => setPageFilter("all")}
                >
                  All
                </button>
                <button
                  type="button"
                  classList={{ on: pageFilter() === "linked" }}
                  onClick={() => setPageFilter("linked")}
                >
                  Linked
                </button>
              </div>
              <div class="el-mode-seg" role="group" aria-label="Sort pages">
                <button
                  type="button"
                  classList={{ on: pageSort() === "recent" }}
                  onClick={() => setPageSort("recent")}
                >
                  Recent
                </button>
                <button
                  type="button"
                  classList={{ on: pageSort() === "az" }}
                  onClick={() => setPageSort("az")}
                >
                  A–Z
                </button>
              </div>
            </div>
          </div>

          <Show
            when={filteredPages().length > 0}
            fallback={
              <div class="sc-empty">
                <Icon name="scribe" size={26} />
                <div>
                  {allPages().length === 0
                    ? "No Scribe notebooks found yet. Create a page to start sketching."
                    : "No matching Scribe pages for this filter."}
                </div>
                <button type="button" class="el-btn-primary" onClick={() => openScribeCanvas(true)}>
                  + Create Page
                </button>
              </div>
            }
          >
            <div class="sc-pages-grid">
              <For each={filteredPages()}>
                {(pg) => {
                  const isCloud = pg.preview.startsWith("In iCloud");
                  return (
                    <button
                      type="button"
                      class="sc-page-card"
                      onClick={() => void openScribePageInStudio(pg.path)}
                    >
                      <div class="sc-page-top">
                        <span class="sc-page-crumb">
                          {pg.notebook} · {pg.section}
                        </span>
                        <Show when={isCloud}>
                          <span class="sc-badge">iCloud</span>
                        </Show>
                      </div>
                      <div class="sc-page-title">{pg.title}</div>
                      <Show when={pg.preview && !isCloud}>
                        <div class="sc-page-preview">{pg.preview}</div>
                      </Show>
                      <div class="sc-page-foot">
                        <span>{relativeTime(pg.modified)}</span>
                        <Show when={pg.links.length > 0}>
                          <span class="sc-badge-link">{pg.links.length} links</span>
                        </Show>
                      </div>
                    </button>
                  );
                }}
              </For>
            </div>
          </Show>
        </section>
      </div>
    </div>
  );
};

export default ScribeHome;
