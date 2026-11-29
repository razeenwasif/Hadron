import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

export interface ElectronFileNode {
  path: string;
  name: string;
  is_dir: boolean;
  children: ElectronFileNode[];
  mtime: number;
  ext: string | null;
}

export interface ElectronNoteMeta {
  path: string;
  title: string;
  outgoing: string[];
  unresolved: string[];
  tags: string[];
  aliases: string[];
  properties: [string, string[]][];
  mtime: number;
  size: number;
  word_count: number;
}

export interface ElectronOpenTask {
  path: string;
  title: string;
  line: number;
  text: string;
  mtime: number;
}

export interface ElectronGraphNode {
  id: string;
  title: string;
  kind: "note" | "unresolved" | "tag" | "attachment" | "scribe" | string;
  degree: number;
  folder: string;
  tags: string[];
}

export interface ElectronGraphLink {
  source: number;
  target: number;
  kind: string;
}

export interface ElectronGraphData {
  nodes: ElectronGraphNode[];
  links: ElectronGraphLink[];
}

export interface ElectronVaultSnapshot {
  root: string;
  name: string;
  exists: boolean;
  tree: ElectronFileNode;
  notes: ElectronNoteMeta[];
  bookmarks: string[];
  todos: ElectronOpenTask[];
  graph: ElectronGraphData;
}

export interface ElectronSearchHit {
  path: string;
  title: string;
  line: number;
  snippet: string;
  score: number;
}

export interface ElectronBacklink {
  path: string;
  title: string;
  line: number;
  text: string;
}

export interface ScribeStatus {
  available: boolean;
  native_loaded: boolean;
  root: string;
  dylib_path: string | null;
  detail: string;
}

export interface ScribePageSummary {
  id: string;
  title: string;
  path: string;
  notebook: string;
  section: string;
  modified: number;
  preview: string;
  links: string[];
}

export interface ScribeSectionSummary {
  name: string;
  path: string;
  pages: ScribePageSummary[];
}

export interface ScribeNotebookSummary {
  name: string;
  path: string;
  sections: ScribeSectionSummary[];
}

export interface ScribeSearchHit {
  id: string;
  title: string;
  path: string;
  notebook: string;
  section: string;
  snippet: string;
}

export interface ScribePagePreview {
  id: string;
  title: string;
  path: string;
  notebook: string;
  section: string;
  blocks: string[];
  stroke_count: number;
  image_count: number;
  links: string[];
}

export const electronVaultSnapshot = (vaultPath?: string) =>
  invoke<ElectronVaultSnapshot>("electron_vault_snapshot", { vaultPath: vaultPath ?? null });

export const electronSetVault = (path: string, createIfMissing = false) =>
  invoke<ElectronVaultSnapshot>("electron_set_vault", { path, createIfMissing });

export const electronReadFile = (relPath: string) =>
  invoke<string>("electron_read_file", { relPath });

export const electronWriteFile = (relPath: string, content: string) =>
  invoke<ElectronNoteMeta>("electron_write_file", { relPath, content });

export const electronCreateFile = (relPath: string, content?: string) =>
  invoke<string>("electron_create_file", { relPath, content: content ?? null });

export const electronCreateFolder = (relPath: string) =>
  invoke<void>("electron_create_folder", { relPath });

export const electronRenamePath = (from: string, to: string) =>
  invoke<string[]>("electron_rename_path", { from, to });

export const electronDeletePath = (relPath: string) =>
  invoke<void>("electron_delete_path", { relPath });

export const electronSearch = (query: string) =>
  invoke<ElectronSearchHit[]>("electron_search", { query });

export const electronBacklinks = (relPath: string) =>
  invoke<ElectronBacklink[]>("electron_backlinks", { relPath });

export const electronToggleTask = (relPath: string, line: number) =>
  invoke<string>("electron_toggle_task", { relPath, line });

export const electronToggleBookmark = (relPath: string) =>
  invoke<string[]>("electron_toggle_bookmark", { relPath });

export const electronDailyNote = () =>
  invoke<string>("electron_daily_note");

export const scribeStatus = () => invoke<ScribeStatus>("scribe_status");

export const scribeShow = (
  x: number,
  y: number,
  width: number,
  height: number,
  cornerRadius: number,
  vaultPath?: string | null,
) =>
  invoke<void>("scribe_show", {
    x,
    y,
    width,
    height,
    cornerRadius,
    vaultPath: vaultPath ?? null,
  });

export const scribeSetBounds = (
  x: number,
  y: number,
  width: number,
  height: number,
  cornerRadius: number,
) => invoke<void>("scribe_set_bounds", { x, y, width, height, cornerRadius });

export const scribeHide = () => invoke<void>("scribe_hide");

export const scribeSearch = (query: string) =>
  invoke<ScribeSearchHit[]>("scribe_search", { query });

export const scribeOpenPage = (path: string) =>
  invoke<void>("scribe_open_page", { path });

export const scribeOpenLink = (pageId: string, x = 0, y = 0, width = 0, height = 0) =>
  invoke<void>("scribe_open_link", { pageId, x, y, width, height });

export const scribeListNotebooks = () =>
  invoke<ScribeNotebookSummary[]>("scribe_list_notebooks");

export const scribeReadPagePreview = (path: string) =>
  invoke<ScribePagePreview>("scribe_read_page_preview", { path });

export const scribePerform = (action: string) =>
  invoke<boolean>("scribe_perform", { action });

export const onScribeSwitch = (fn: () => void): Promise<UnlistenFn> =>
  listen("flux://scribe-switch", () => fn());

export const onScribeLinksChanged = (fn: () => void): Promise<UnlistenFn> =>
  listen("flux://scribe-links-changed", () => fn());

export const onScribeOpenNote = (fn: (rel: string) => void): Promise<UnlistenFn> =>
  listen<string>("flux://scribe-open-note", (e) => fn(e.payload));
