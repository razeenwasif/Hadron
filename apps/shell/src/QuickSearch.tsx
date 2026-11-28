import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount, type Component } from "solid-js";

import { historyRecent, historySearch, isStartUrl, searchResolve, type HistoryEntry, type TabMeta } from "./ipc";
import { looksLikeAddress } from "./launcherModel";
import { activeWorkspace, focusTab, openTab, tabs } from "./store";
import { Favicon, PanelIcon } from "./tabvisual";
import "./QuickSearch.css";

type Row =
  | { kind: "search"; key: string; query: string; label: string; isUrl: boolean }
  | { kind: "tab"; key: string; tab: TabMeta; title: string; displayUrl: string }
  | { kind: "url"; key: string; url: string; title: string; displayUrl: string };

function cleanUrl(raw: string): string {
  return raw
    .replace(/^https?:\/\//i, "")
    .replace(/^www\./i, "")
    .replace(/\/$/, "");
}

function normUrl(raw: string): string {
  return cleanUrl(raw).toLowerCase();
}

const QuickSearch: Component<{ onClose: () => void }> = (props) => {
  const [query, setQuery] = createSignal("");
  const [sel, setSel] = createSignal(0);
  const [recent, setRecent] = createSignal<HistoryEntry[]>([]);
  const [hits, setHits] = createSignal<HistoryEntry[]>([]);
  let input!: HTMLInputElement;
  let searchTimer: number | undefined;

  onMount(() => {
    input?.focus();
    void historyRecent(12)
      .then(setRecent)
      .catch(() => {});
  });

  createEffect(() => {
    const q = query().trim();
    clearTimeout(searchTimer);
    if (!q) {
      setHits([]);
      return;
    }
    searchTimer = window.setTimeout(() => {
      void historySearch(q, 10)
        .then((res) => {
          if (query().trim() === q) setHits(res);
        })
        .catch(() => {});
    }, 60);
  });

  onCleanup(() => clearTimeout(searchTimer));

  const rows = createMemo<Row[]>(() => {
    const q = query().trim();
    const ql = q.toLowerCase();
    const out: Row[] = [];
    const seen = new Set<string>();

    if (q) {
      const isUrl = looksLikeAddress(q);
      out.push({
        kind: "search",
        key: `search:${q}`,
        query: q,
        label: isUrl ? `Go to ${q}` : `Search ${q}`,
        isUrl,
      });
    }

    const wsId = activeWorkspace();
    const openTabs = tabs().filter((t) => t.workspace === wsId && !isStartUrl(t.url));
    const matchedTabs = q
      ? openTabs.filter((t) => t.title.toLowerCase().includes(ql) || t.url.toLowerCase().includes(ql))
      : openTabs;

    for (const t of matchedTabs.slice(0, q ? 4 : 5)) {
      const displayUrl = cleanUrl(t.url);
      if (t.url) seen.add(normUrl(t.url));
      out.push({
        kind: "tab",
        key: `tab:${t.id}`,
        tab: t,
        title: t.title || displayUrl || "Tab",
        displayUrl,
      });
    }

    const histPool = q ? hits() : recent();
    for (const h of histPool) {
      if (out.length >= 8) break;
      if (!h.url || isStartUrl(h.url)) continue;
      const n = normUrl(h.url);
      if (seen.has(n)) continue;
      seen.add(n);
      const displayUrl = cleanUrl(h.url);
      out.push({
        kind: "url",
        key: `hist:${h.url}`,
        url: h.url,
        title: h.title || displayUrl,
        displayUrl,
      });
    }

    return out;
  });

  createEffect(() => {
    const len = rows().length;
    if (sel() >= len) setSel(Math.max(0, len - 1));
  });

  const activate = async (row: Row, background = false) => {
    props.onClose();
    if (row.kind === "tab") {
      await focusTab(row.tab.id);
      return;
    }
    if (row.kind === "url") {
      await openTab("browser", row.url, false, background);
      return;
    }
    const resolved = await searchResolve(row.query)
      .then((r) => r.url)
      .catch(() => row.query);
    await openTab("browser", resolved, false, background);
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      props.onClose();
      return;
    }
    const list = rows();
    if (!list.length) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setSel((i) => (i + 1) % list.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setSel((i) => (i - 1 + list.length) % list.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      const target = list[sel()];
      if (target) void activate(target, e.metaKey);
    }
  };

  return (
    <div
      class="qs-scrim"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) props.onClose();
      }}
    >
      <div class="qs-box" role="dialog" aria-label="Search tabs and history" onKeyDown={onKeyDown}>
        <div class="qs-head">
          <span class="qs-search-ico" aria-hidden="true">
            <svg viewBox="0 0 20 20" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="8.5" cy="8.5" r="5.75" />
              <path d="M13 13l4 4" />
            </svg>
          </span>
          <input
            ref={input}
            class="qs-input"
            type="text"
            placeholder="Search..."
            value={query()}
            onInput={(e) => {
              setQuery(e.currentTarget.value);
              setSel(0);
            }}
          />
        </div>

        <div class="qs-list" role="listbox">
          <For
            each={rows()}
            fallback={<div class="qs-empty">Type a URL or search query…</div>}
          >
            {(row, idx) => (
              <button
                type="button"
                role="option"
                aria-selected={sel() === idx()}
                classList={{ "qs-row": true, on: sel() === idx() }}
                onMouseEnter={() => setSel(idx())}
                onClick={(e) => void activate(row, e.metaKey)}
              >
                <span class="qs-icon" aria-hidden="true">
                  {row.kind === "search" ? (
                    <svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                      <circle cx="8.5" cy="8.5" r="5.5" />
                      <path d="M12.8 12.8l3.7 3.7" />
                    </svg>
                  ) : row.kind === "tab" ? (
                    <Favicon tab={row.tab} />
                  ) : (
                    <PanelIcon url={row.url} />
                  )}
                </span>

                <span class="qs-main">
                  <Show
                    when={row.kind !== "search"}
                    fallback={<span class="qs-title">{row.kind === "search" ? row.label : ""}</span>}
                  >
                    <span class="qs-title">{row.kind !== "search" ? row.title : ""}</span>
                    <Show when={row.kind !== "search" && row.displayUrl && row.displayUrl !== row.title}>
                      <span class="qs-dash">—</span>
                      <span class="qs-url">{row.kind !== "search" ? row.displayUrl : ""}</span>
                    </Show>
                  </Show>
                </span>

                <Show when={row.kind === "tab"}>
                  <span class="qs-switch">
                    <span>Switch to Tab</span>
                    <span class="qs-arrow" aria-hidden="true">
                      →
                    </span>
                  </span>
                </Show>
              </button>
            )}
          </For>
        </div>
      </div>
    </div>
  );
};

export default QuickSearch;
