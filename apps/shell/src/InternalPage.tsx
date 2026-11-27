/**
 * Flux's own pages, rendered as DOM.
 *
 * Extracted from ContentArea so more than one surface can host them. A web page
 * is a native webview the chrome positions; a `flux://` page is a Solid component
 * with no URL for a webview to load — which is why "pin the Trail as a web panel"
 * needed this to exist rather than being a URL change.
 *
 * Parameterized by tab, not by "the active tab": split view renders several of
 * these at once, and the web-panel column renders one that isn't active at all.
 * Every component here is lazy, so a surface pays only for the page it shows.
 */
import { Match, Show, Switch, createEffect, lazy, onCleanup, onMount, type Component } from "solid-js";

import {
  isStartUrl,
  normalizeInternalUrl,
  APPS_URL,
  ARCHIVE_URL,
  BOOKMARKS_URL,
  FEEDS_URL,
  HISTORY_URL,
  NOTEBOOK_URL,
  OMNI_URL,
  PDF_URL,
  PERMISSIONS_URL,
  PRICING_URL,
  RESOURCES_URL,
  SENTINEL_URL,
  SESSIONS_URL,
  SETTINGS_URL,
  SPEEDTEST_URL,
  SYNC_URL,
  TASKS_URL,
  ACTIVITY_URL,
  TIME_URL,
  TRAIL_URL,
  VAULT_URL,
} from "./ipc";
import { focusCover } from "./focusGate";
import { domPublishInternal } from "./ipc";
import { tabs, updateTabTitle, updateTabUrl } from "./store";
import { basename } from "./tabvisual";
import { pageStill } from "./pageStill";
import type { TabMeta } from "./ipc";

const AppsPage = lazy(() => import("./AppsPage"));
const ArchivePage = lazy(() => import("./ArchivePage"));
const BookmarksPage = lazy(() => import("./BookmarksPage"));
const FeedsPage = lazy(() => import("./FeedsPage"));
const NeutronView = lazy(() => import("./NeutronView"));
const HistoryPage = lazy(() => import("./HistoryPage"));
const NotebookPage = lazy(() => import("./NotebookPage"));
const OmniDashboard = lazy(() => import("./OmniDashboard"));
const PdfViewer = lazy(() => import("./PdfViewer"));
const PermissionsPage = lazy(() => import("./PermissionsPage"));
const PricingPage = lazy(() => import("./PricingPage"));
const ResourcesPage = lazy(() => import("./ResourcesPage"));
const SentinelAuditPage = lazy(() => import("./SentinelAuditPage"));
const SessionsPage = lazy(() => import("./SessionsPage"));
const SettingsPage = lazy(() => import("./SettingsPage"));
const SpeedtestPage = lazy(() => import("./SpeedtestPage"));
const StartPage = lazy(() => import("./StartPage"));
const SyncPage = lazy(() => import("./SyncPage"));
const TasksPage = lazy(() => import("./TasksPage"));
const TodosPage = lazy(() => import("./TodosPage"));
const TimePage = lazy(() => import("./TimePage"));
const FocusCover = lazy(() => import("./FocusCover"));
const TrailPage = lazy(() => import("./TrailPage"));
const VaultPage = lazy(() => import("./VaultPage"));

export type InternalPageProps = {
  /** The tab to render. An accessor so navigation stays reactive without
   *  remounting the page component. */
  tab: () => TabMeta | null | undefined;
  onNavigate: (url: string) => void;
  onNewTerminal: () => void;
  onToggleAgent: () => void;
  onOpenMap: () => void;
  onSleepBackground: () => void;
};

/** True when this tab has an internal page at all — i.e. rendering it here shows
 *  something rather than the placeholder a native webview covers. */
export const isInternalPage = (url: string | undefined | null): boolean => !!url && isStartUrl(url);

/** Longest snapshot we'll send. Matches what the backend caps at anyway, and
 *  keeps a long Files listing from dominating the agent's context. */
const MAX_TEXT = 40_000;
/** A live page (the task manager, the speedtest) mutates constantly; without a
 *  floor it would republish forever. */
const MIN_INTERVAL_MS = 5_000;

const InternalPage: Component<InternalPageProps> = (props) => {
  const tab = () => props.tab();
  const pageUrl = () => normalizeInternalUrl(tab()?.url ?? "");

  // ── make Flux's own pages readable by the agent (#108 follow-up) ──
  //
  // `display: contents` so this wrapper adds no box and cannot affect any page's
  // layout; the text is read from its children, which are the real page roots.
  let host: HTMLDivElement | undefined;
  let timer: number | undefined;
  let lastText = "";
  let lastAt = 0;

  const publish = () => {
    const t = tab();
    if (!t || !host) return;
    // Only Flux's own DOM pages are published from here. For a web tab this host
    // holds the "title / loading…" placeholder its native webview covers, and
    // publishing that overwrote capture.js's real snapshot in dom_cache. A page
    // shown in a web panel carries a synthetic negative id, which is not a TabId.
    const internal = t.kind === "files" || (t.kind === "browser" && isInternalPage(t.url));
    if (!internal || t.id < 0) return;
    // The PDF viewer publishes the DOCUMENT's text itself (`pdf_publish_text`),
    // and this would publish the *chrome* on top of it — filename, "3 / 35",
    // "140%", the mode buttons. That is exactly what the agent then reported it
    // could see: "only the interface elements of your PDF viewer, like the page
    // count and zoom level". And because this is driven by a MutationObserver,
    // and the page readout changes on every scroll, it overwrote the real
    // snapshot again and again rather than losing one race at startup.
    //
    // A page that publishes a better snapshot than its own DOM must opt out
    // here, not hope to win a timing fight.
    if (t.url.startsWith(PDF_URL)) return;
    // Throttled, never dropped: a change inside the floor is published once the
    // floor has passed. Returning outright lost whatever a page rendered within
    // 5 s of its previous publish for as long as the page then stayed still.
    // Checked before innerText, which forces a layout over up to 40 k chars.
    const wait = MIN_INTERVAL_MS - (Date.now() - lastAt);
    if (wait > 0) {
      clearTimeout(timer);
      timer = window.setTimeout(publish, wait);
      return;
    }
    const text = Array.from(host.children)
      .map((c) => (c as HTMLElement).innerText ?? "")
      .join("\n")
      .trim()
      .slice(0, MAX_TEXT);
    // Unchanged text is not worth an IPC round trip, and a live-updating page
    // would otherwise republish on every tick.
    if (!text || text === lastText) return;
    lastText = text;
    lastAt = Date.now();
    // dom_publish_internal emits no flux://dom-updated (unlike dom_publish), so
    // tell the chrome's own listeners (the connections rail) once it has landed.
    void domPublishInternal(t.id, t.url, text)
      .then(() => window.dispatchEvent(new CustomEvent("flux:internal-published", { detail: t.id })))
      .catch(() => {});
  };

  const schedule = () => {
    clearTimeout(timer);
    // Long enough that a page still settling (lazy chunk, first fetch) is read
    // once it has something to say, rather than while it says "loading…".
    timer = window.setTimeout(publish, 900);
  };

  onMount(() => {
    const mo = new MutationObserver(schedule);
    if (host) mo.observe(host, { childList: true, subtree: true, characterData: true });
    schedule();
    onCleanup(() => {
      mo.disconnect();
      clearTimeout(timer);
    });
  });
  // Navigating this surface to another internal page is a different document.
  createEffect(() => {
    tab()?.url;
    lastText = "";
    lastAt = 0;
    schedule();
  });

  return (
    <div ref={host} class="internal-page">
      <Switch
        fallback={
          <Show
            when={pageStill(tab()?.id)}
            fallback={
              <span
                aria-hidden={tab()?.kind === "browser" && /^https?:/i.test(tab()?.url ?? "")}
                style={{ "text-align": "center", "line-height": 1.8 }}
              >
                <strong style={{ color: "var(--flux-text)" }}>{tab()?.title || "Hadron"}</strong>
                <br />
                loading…
              </span>
            }
          >
            {/* A tab waking from an unload: the page as it was, until it draws. */}
            <img
              src={pageStill(tab()?.id)}
              alt=""
              aria-hidden="true"
              style={{
                position: "absolute",
                inset: "0",
                width: "100%",
                height: "100%",
                "object-fit": "cover",
                "object-position": "top left",
              }}
            />
          </Show>
        }
      >
        {/* A blocked site while you focus: the cover, where the page would be. */}
        <Match when={focusCover(tab())}>
          {(c) => <FocusCover tab={tab()!.id} cover={c()} onNavigate={props.onNavigate} />}
        </Match>
        <Match when={tab()?.kind === "files"}>
          {/* Key on the tab id (stable) so navigation patching the tab object doesn't
          remount NeutronView into a reload loop — only a tab switch should. */}
          <Show when={tab()?.id} keyed>
            {(id) => (
              <NeutronView
                id={id}
                path={tabs().find((t) => t.id === id)?.url ?? ""}
                onPathChange={(p) => {
                  updateTabUrl(id, p);
                  updateTabTitle(id, basename(p));
                }}
                onOpenInTab={props.onNavigate}
              />
            )}
          </Show>
        </Match>
        <Match when={pageUrl() === OMNI_URL}>
          <OmniDashboard onNavigate={props.onNavigate} />
        </Match>
        <Match when={pageUrl() === NOTEBOOK_URL}>
          <NotebookPage />
        </Match>
        <Match when={pageUrl() === TRAIL_URL}>
          <TrailPage onNavigate={props.onNavigate} />
        </Match>
        <Match when={pageUrl() === VAULT_URL}>
          <VaultPage onNavigate={props.onNavigate} />
        </Match>
        <Match when={pageUrl() === HISTORY_URL}>
          <HistoryPage onNavigate={props.onNavigate} />
        </Match>
        <Match when={pageUrl() === BOOKMARKS_URL}>
          <BookmarksPage onNavigate={props.onNavigate} />
        </Match>
        <Match when={pageUrl() === SESSIONS_URL}>
          <SessionsPage onNavigate={props.onNavigate} />
        </Match>
        <Match when={pageUrl() === RESOURCES_URL}>
          <ResourcesPage onNavigate={props.onNavigate} onSleepBackground={props.onSleepBackground} />
        </Match>
        <Match when={pageUrl() === TASKS_URL}>
          <TodosPage />
        </Match>
        <Match when={pageUrl() === TIME_URL}>
          <TimePage />
        </Match>
        <Match when={pageUrl() === ACTIVITY_URL}>
          <TasksPage />
        </Match>
        <Match when={pageUrl() === SPEEDTEST_URL}>
          <SpeedtestPage />
        </Match>
        <Match when={pageUrl() === PERMISSIONS_URL}>
          <PermissionsPage />
        </Match>
        <Match when={pageUrl() === SENTINEL_URL}>
          <SentinelAuditPage />
        </Match>
        <Match when={pageUrl().startsWith(PDF_URL)}>
          {/* Keyed on the tab id (a primitive — never the tab object, which would
          remount in a loop) so each PDF tab gets its OWN viewer. Sharing one
          instance made every PDF tab show whichever file was opened last. */}
          <Show when={tab()?.id} keyed>
            {(id) => <PdfViewer tabId={id} />}
          </Show>
        </Match>
        <Match when={pageUrl() === ARCHIVE_URL}>
          <ArchivePage onNavigate={props.onNavigate} />
        </Match>
        <Match when={pageUrl() === FEEDS_URL}>
          <FeedsPage />
        </Match>
        <Match when={pageUrl() === SYNC_URL}>
          <SyncPage />
        </Match>
        <Match when={pageUrl() === APPS_URL}>
          <AppsPage />
        </Match>
        <Match when={pageUrl() === SETTINGS_URL}>
          <SettingsPage onNavigate={props.onNavigate} />
        </Match>
        <Match when={pageUrl() === PRICING_URL}>
          <PricingPage onNavigate={props.onNavigate} />
        </Match>
        <Match when={tab() && isStartUrl(tab()!.url)}>
          <StartPage
            onNavigate={props.onNavigate}
            onNewTerminal={props.onNewTerminal}
            onToggleAgent={props.onToggleAgent}
            onOpenMap={props.onOpenMap}
          />
        </Match>
      </Switch>
    </div>
  );
};

export default InternalPage;
