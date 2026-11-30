import { createMemo, createSignal } from "solid-js";
import { setElectronApp } from "../electronOpen";
import {
  electronBacklinks,
  electronCreateFile,
  electronCreateFolder,
  electronDailyNote,
  electronDeletePath,
  electronReadFile,
  electronRenamePath,
  electronSearch,
  electronSetVault,
  electronToggleBookmark,
  electronToggleTask,
  electronVaultSnapshot,
  electronWriteFile,
  scribeListNotebooks,
  scribeOpenLink,
  scribeOpenPage,
  scribePerform,
  scribeReadPagePreview,
  scribeSearch,
  scribeStatus,
  type ElectronBacklink,
  type ElectronNoteMeta,
  type ElectronSearchHit,
  type ElectronVaultSnapshot,
  type ScribeNotebookSummary,
  type ScribePagePreview,
  type ScribeSearchHit,
  type ScribeStatus,
} from "./ipc";

export type StudioTab =
  | { id: string; kind: "home"; title: string }
  | { id: string; kind: "note"; title: string; path: string }
  | { id: string; kind: "canvas"; title: string; path: string }
  | { id: string; kind: "graph"; title: string };

export type EditorMode = "live" | "source" | "reading";

const [vault, setVault] = createSignal<ElectronVaultSnapshot | null>(null);
const [loading, setLoading] = createSignal(false);
const [error, setError] = createSignal<string | null>(null);
const [openTabs, setOpenTabs] = createSignal<StudioTab[]>([]);
const [activeTabId, setActiveTabId] = createSignal<string | null>(null);
const [lastNotePath, setLastNotePath] = createSignal<string | null>(null);
const [docs, setDocs] = createSignal<Record<string, string>>({});
const [dirtyPaths, setDirtyPaths] = createSignal<Record<string, boolean>>({});
const [splitPath, setSplitPath] = createSignal<string | null>(null);
const [editorMode, setEditorMode] = createSignal<EditorMode>("live");
const [inspectorOpen, setInspectorOpen] = createSignal(true);
const [backlinks, setBacklinks] = createSignal<ElectronBacklink[]>([]);
const [searchQuery, setSearchQuery] = createSignal("");
const [searchHits, setSearchHits] = createSignal<ElectronSearchHit[]>([]);
const [scribeHits, setScribeHits] = createSignal<ScribeSearchHit[]>([]);
const [selectedTag, setSelectedTag] = createSignal<string | null>(null);
const [scribeStat, setScribeStat] = createSignal<ScribeStatus | null>(null);
const [scribeNotebooks, setScribeNotebooks] = createSignal<ScribeNotebookSummary[]>([]);
const [activeScribePath, setActiveScribePath] = createSignal<string | null>(null);
const [activeScribePreview, setActiveScribePreview] = createSignal<ScribePagePreview | null>(null);
const [scribeViewMode, setScribeViewMode] = createSignal<"home" | "canvas">("home");

let initialized = false;
let explicitScribeCanvas = false;
const saveTimers = new Map<string, number>();

export function consumeExplicitScribeCanvas(): boolean {
  const v = explicitScribeCanvas;
  explicitScribeCanvas = false;
  return v;
}

export {
  vault,
  loading,
  error,
  openTabs,
  activeTabId,
  setActiveTabId,
  lastNotePath,
  docs,
  dirtyPaths,
  splitPath,
  setSplitPath,
  editorMode,
  setEditorMode,
  inspectorOpen,
  setInspectorOpen,
  backlinks,
  searchQuery,
  searchHits,
  scribeHits,
  selectedTag,
  setSelectedTag,
  scribeStat,
  scribeNotebooks,
  activeScribePath,
  activeScribePreview,
  scribeViewMode,
  setScribeViewMode,
};

export const activeTab = createMemo<StudioTab | null>(
  () => openTabs().find((t) => t.id === activeTabId()) ?? null,
);

export const noteByPath = (path: string): ElectronNoteMeta | undefined =>
  vault()?.notes.find((n) => n.path === path);

export const titleForPath = (path: string): string =>
  noteByPath(path)?.title ??
  (path.split("/").pop() ?? path).replace(/\.(?:md|markdown|mdx|canvas)$/i, "");

export async function refreshScribe(): Promise<void> {
  const [st, nbs] = await Promise.all([
    scribeStatus().catch(() => null),
    scribeListNotebooks().catch(() => [] as ScribeNotebookSummary[]),
  ]);
  if (st) setScribeStat(st);
  setScribeNotebooks(nbs);
}

async function openScribePagePreviewOnly(path: string): Promise<void> {
  setActiveScribePath(path);
  const preview = await scribeReadPagePreview(path).catch(() => null);
  setActiveScribePreview(preview);
}

export async function refreshVault(preferredPath?: string): Promise<void> {
  setLoading(true);
  setError(null);
  try {
    const snap = await electronVaultSnapshot(preferredPath);
    setVault(snap);
    if (snap.exists && openTabs().length === 0) {
      openHomeTab();
    }
  } catch (e) {
    setError(String(e));
  } finally {
    setLoading(false);
  }
}

export async function initElectron(): Promise<void> {
  if (initialized) {
    void refreshScribe();
    return;
  }
  initialized = true;
  await Promise.all([refreshVault(), refreshScribe()]);
}

export async function flushSave(relPath?: string): Promise<void> {
  const targets = relPath ? [relPath] : Object.keys(dirtyPaths()).filter((k) => dirtyPaths()[k]);
  for (const p of targets) {
    const t = saveTimers.get(p);
    if (t != null) {
      clearTimeout(t);
      saveTimers.delete(p);
    }
    const content = docs()[p];
    if (content == null) continue;
    await electronWriteFile(p, content).catch((e) => setError(String(e)));
    setDirtyPaths((prev) => ({ ...prev, [p]: false }));
  }
  if (targets.length > 0) {
    const snap = await electronVaultSnapshot().catch(() => null);
    if (snap) setVault(snap);
    const cur = activeTab();
    if (cur && cur.kind === "note") {
      void electronBacklinks(cur.path).then(setBacklinks).catch(() => setBacklinks([]));
    }
  }
}

export async function ensureDocLoaded(relPath: string): Promise<string> {
  const cached = docs()[relPath];
  if (cached != null) return cached;
  const text = await electronReadFile(relPath).catch(() => "");
  setDocs((prev) => ({ ...prev, [relPath]: text }));
  return text;
}

export async function openNote(relPath: string): Promise<void> {
  setElectronApp("electron");
  const isCanvas = relPath.toLowerCase().endsWith(".canvas");
  const id = isCanvas ? `canvas:${relPath}` : `note:${relPath}`;
  if (!openTabs().some((t) => t.id === id)) {
    setOpenTabs((prev) => [
      ...prev,
      isCanvas
        ? { id, kind: "canvas", title: titleForPath(relPath), path: relPath }
        : { id, kind: "note", title: titleForPath(relPath), path: relPath },
    ]);
  }
  setActiveTabId(id);

  if (docs()[relPath] == null) {
    await ensureDocLoaded(relPath);
  }
  if (!isCanvas) {
    setLastNotePath(relPath);
    void electronBacklinks(relPath).then(setBacklinks).catch(() => setBacklinks([]));
  } else {
    setBacklinks([]);
  }
}

export function openHomeTab(): void {
  setElectronApp("electron");
  const id = "home";
  if (!openTabs().some((t) => t.id === id)) {
    setOpenTabs((prev) => [{ id, kind: "home", title: "Home" }, ...prev]);
  }
  setActiveTabId(id);
  setBacklinks([]);
}

export async function openWikilink(target: string): Promise<void> {
  const trimmed = target.trim();
  if (!trimmed) return;
  if (trimmed.toLowerCase().startsWith("scribe:")) {
    const pageId = trimmed.slice(7).trim();
    if (pageId) {
      await openScribeLinkedPage(pageId);
    }
    return;
  }
  const list = vault()?.notes ?? [];
  const low = trimmed.toLowerCase();
  const match =
    list.find((n) => n.path.toLowerCase() === low || n.path.toLowerCase() === `${low}.md`) ??
    list.find((n) => {
      const base = (n.path.split("/").pop() ?? n.path).replace(/\.[^.]+$/, "").toLowerCase();
      return base === low || n.title.toLowerCase() === low || n.aliases.some((a) => a.toLowerCase() === low);
    });
  if (match) {
    await openNote(match.path);
  } else {
    const created = await electronCreateFile(trimmed);
    const snap = await electronVaultSnapshot().catch(() => null);
    if (snap) setVault(snap);
    await openNote(created);
  }
}

export function openGraph(): void {
  setElectronApp("electron");
  const id = "graph:vault";
  if (!openTabs().some((t) => t.id === id)) {
    setOpenTabs((prev) => [...prev, { id, kind: "graph", title: "Knowledge Graph" }]);
  }
  setActiveTabId(id);
}

export function closeElectronTab(id: string): void {
  const tab = openTabs().find((t) => t.id === id);
  if (tab && (tab.kind === "note" || tab.kind === "canvas")) {
    void flushSave(tab.path);
  }
  const next = openTabs().filter((t) => t.id !== id);
  setOpenTabs(next);
  if (activeTabId() === id) {
    const last = next[next.length - 1];
    if (last) {
      setActiveTabId(last.id);
      if (last.kind === "note") {
        void electronBacklinks(last.path).then(setBacklinks).catch(() => setBacklinks([]));
      }
    } else {
      setActiveTabId(null);
      setBacklinks([]);
    }
  }
}

export function updateDocContent(relPath: string, content: string): void {
  setDocs((prev) => ({ ...prev, [relPath]: content }));
  setDirtyPaths((prev) => ({ ...prev, [relPath]: true }));
  const prevTimer = saveTimers.get(relPath);
  if (prevTimer != null) clearTimeout(prevTimer);
  const timer = window.setTimeout(() => {
    void flushSave(relPath);
  }, 420);
  saveTimers.set(relPath, timer);
}

export async function createNote(folder = "", ext = ".md"): Promise<void> {
  const base = folder ? `${folder}/Untitled${ext}` : `Untitled${ext}`;
  const defaultBody =
    ext === ".canvas"
      ? JSON.stringify({ nodes: [], edges: [] }, null, 2)
      : `# Untitled\n\n`;
  const created = await electronCreateFile(base, defaultBody);
  const snap = await electronVaultSnapshot().catch(() => null);
  if (snap) setVault(snap);
  await openNote(created);
}

export async function createFolder(relPath: string): Promise<void> {
  const clean = relPath.trim();
  if (!clean) return;
  await electronCreateFolder(clean);
  await refreshVault();
}

export async function openDailyNote(): Promise<void> {
  const rel = await electronDailyNote();
  const snap = await electronVaultSnapshot().catch(() => null);
  if (snap) setVault(snap);
  await openNote(rel);
}

export async function openDailyForDate(ymd: string): Promise<void> {
  const rel = `Daily/${ymd}.md`;
  const exists = vault()?.notes.some((n) => n.path === rel);
  if (!exists) {
    await electronCreateFile(rel, `# ${ymd}\n\n## Focus\n- [ ] \n\n## Notes\n`);
    const snap = await electronVaultSnapshot().catch(() => null);
    if (snap) setVault(snap);
  }
  await openNote(rel);
}

export async function renameVaultItem(from: string, to: string): Promise<void> {
  await flushSave(from);
  await electronRenamePath(from, to);
  const oldContent = docs()[from];
  if (oldContent != null) {
    setDocs((prev) => {
      const next = { ...prev, [to]: oldContent };
      delete next[from];
      return next;
    });
  }
  setOpenTabs((prev) =>
    prev.map((t) => {
      if ((t.kind === "note" || t.kind === "canvas") && t.path === from) {
        return {
          ...t,
          id: `${t.kind}:${to}`,
          path: to,
          title: to.split("/").pop()?.replace(/\.(?:md|canvas)$/i, "") ?? to,
        };
      }
      return t;
    }),
  );
  if (activeTabId() === `note:${from}`) setActiveTabId(`note:${to}`);
  if (activeTabId() === `canvas:${from}`) setActiveTabId(`canvas:${to}`);
  if (splitPath() === from) setSplitPath(to);
  await refreshVault();
}

export async function deleteVaultItem(relPath: string): Promise<void> {
  await electronDeletePath(relPath);
  closeElectronTab(`note:${relPath}`);
  closeElectronTab(`canvas:${relPath}`);
  if (splitPath() === relPath) setSplitPath(null);
  await refreshVault();
}

export async function toggleVaultBookmark(relPath: string): Promise<void> {
  const bookmarks = await electronToggleBookmark(relPath);
  setVault((prev) => (prev ? { ...prev, bookmarks } : prev));
}

export async function toggleVaultTask(relPath: string, line: number): Promise<void> {
  const updated = await electronToggleTask(relPath, line);
  setDocs((prev) => ({ ...prev, [relPath]: updated }));
  const snap = await electronVaultSnapshot().catch(() => null);
  if (snap) setVault(snap);
}

export async function runUnifiedSearch(query: string): Promise<void> {
  setSearchQuery(query);
  const q = query.trim();
  if (!q) {
    setSearchHits([]);
    setScribeHits([]);
    return;
  }
  const [notes, scribe] = await Promise.all([
    electronSearch(q).catch(() => [] as ElectronSearchHit[]),
    scribeSearch(q).catch(() => [] as ScribeSearchHit[]),
  ]);
  setSearchHits(notes);
  setScribeHits(scribe);
}

export async function switchVault(path: string, createIfMissing = false): Promise<void> {
  await flushSave();
  setOpenTabs([]);
  setActiveTabId(null);
  setDocs({});
  setDirtyPaths({});
  setSplitPath(null);
  setSelectedTag(null);
  const snap = await electronSetVault(path, createIfMissing);
  setVault(snap);
  if (snap.exists) {
    openHomeTab();
  }
}

export function openScribeHome(): void {
  explicitScribeCanvas = false;
  setElectronApp("scribe");
  setScribeViewMode("home");
}

export function openScribeCanvas(createNewPage = false): void {
  explicitScribeCanvas = true;
  setElectronApp("scribe");
  setScribeViewMode("canvas");
  if (createNewPage) {
    window.setTimeout(() => {
      void scribePerform("newPage").catch(() => {});
    }, 120);
  }
}

export async function openScribePageInStudio(path: string): Promise<void> {
  explicitScribeCanvas = true;
  setElectronApp("scribe");
  setScribeViewMode("canvas");
  setActiveScribePath(path);
  void scribeOpenPage(path).catch(() => {});
  const preview = await scribeReadPagePreview(path).catch(() => null);
  setActiveScribePreview(preview);
}

export async function openScribeLinkedPage(pageId: string): Promise<void> {
  explicitScribeCanvas = true;
  setElectronApp("scribe");
  setScribeViewMode("canvas");
  void scribeOpenLink(pageId).catch(() => {});
  for (const nb of scribeNotebooks()) {
    for (const sec of nb.sections) {
      const p = sec.pages.find((pg) => pg.id === pageId);
      if (p) {
        await openScribePagePreviewOnly(p.path);
        return;
      }
    }
  }
}
