import "./NeutronView.css";

import {
  type Component,
  For,
  Show,
  createEffect,
  createMemo,
  createSignal,
  on,
  onCleanup,
  onMount,
  untrack,
} from "solid-js";
import { Portal } from "solid-js/web";

import { toFileUrl } from "./filepaths";
import { isPdfUrl, pdfViewerUrl } from "./ipc";
import {
  canDropPathsInto,
  isLocalPath,
  resolveDragSelection,
} from "./neutron/dragDrop";
import {
  FINDER_TAG_COLORS,
  buildBatchRenamePlan,
  formatBytes,
  formatDate,
  hasTagColor,
  highlightFuzzyName,
  parseBreadcrumbs,
  parseDelimitedTable,
  parseInlineMd,
  parseJsonlTable,
  parseMarkdownBlocks,
  prettyJsonPreview,
} from "./neutron/format";
import {
  type FolderVcsDto,
  type FuzzyHit,
  type NeutronEntry,
  type NeutronListing,
  type NeutronPlace,
  type NeutronPlaces,
  type PreviewData,
  type RecentFile,
  type RemoteStorageGroup,
  type SortBy,
  type SortDir,
  type StorageEntryDto,
  type StorageScanDto,
  type TransformBatchResultDto,
  type TransformCapsDto,
  neutronArchiveCreate,
  neutronArchiveExtract,
  neutronBatchRename,
  neutronCompress,
  neutronConvert,
  neutronCopy,
  neutronCreateFile,
  neutronDelete,
  neutronFuzzy,
  neutronList,
  neutronMkdir,
  neutronMove,
  neutronOpen,
  neutronPinToggle,
  neutronPlaces,
  neutronPreview,
  neutronRecent,
  neutronRemoteVolumes,
  neutronRename,
  neutronReveal,
  neutronStorageLens,
  neutronTagToggle,
  neutronTransformCaps,
  neutronTrash,
  neutronUndo,
  neutronUnwatch,
  neutronVcs,
  neutronWatch,
  onNeutronWatch,
} from "./neutron/ipc";
import { openTab } from "./store";

export interface NeutronViewProps {
  id: number;
  path: string;
  onPathChange: (path: string) => void;
  onOpenInTab?: (url: string) => void;
}

type ViewMode = "list" | "miller" | "grid";

const VIEW_KEY = "flux.neutron.view";
const HIDDEN_KEY = "flux.neutron.hidden";
const INSPECTOR_KEY = "flux.neutron.inspector";
const SIDEBAR_KEY = "flux.neutron.sidebar";
const THEME_KEY = "flux.neutron.theme.v2";
const ROW_H = 30;
const OVERSCAN = 12;

type NeutronThemeMode = "stratus" | "obsidian" | "flux" | "fairy" | "aura" | "gruvbox" | "light";

const NEUTRON_THEMES: { id: NeutronThemeMode; label: string }[] = [
  { id: "stratus", label: "Stratus" },
  { id: "obsidian", label: "Obsidian" },
  { id: "flux", label: "Flux" },
  { id: "fairy", label: "Fairy" },
  { id: "aura", label: "Aura Dark" },
  { id: "gruvbox", label: "Gruvbox" },
  { id: "light", label: "Light" },
];

interface MenuState {
  x: number;
  y: number;
  entry: NeutronEntry | null;
}

interface PromptState {
  mode: "mkdir" | "file" | "rename";
  label: string;
  value: string;
  targetPath?: string;
}

const EntryIcon: Component<{ kind: NeutronEntry["kind"]; size?: number }> = (p) => {
  const s = () => p.size ?? 15;
  if (p.kind === "dir") {
    return (
      <svg width={s()} height={s()} viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
          d="M1.8 4.2c0-.7.5-1.2 1.2-1.2h3.1l1.2 1.3H13c.7 0 1.2.5 1.2 1.2v6.3c0 .7-.5 1.2-1.2 1.2H3c-.7 0-1.2-.5-1.2-1.2V4.2Z"
          fill="rgba(var(--nv-accent-rgb, 162, 119, 255), 0.22)"
          stroke="var(--nv-tint-folder, #a277ff)"
          stroke-width="1.2"
        />
      </svg>
    );
  }
  if (p.kind === "archive") {
    return (
      <svg width={s()} height={s()} viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <rect x="2.5" y="2.5" width="11" height="11" rx="2" stroke="var(--nv-tint-archive, #ffca85)" stroke-width="1.2" />
        <path d="M8 3v10M6.5 5.5h3M6.5 8h3M6.5 10.5h3" stroke="var(--nv-tint-archive, #ffca85)" stroke-width="1.2" />
      </svg>
    );
  }
  if (p.kind === "symlink") {
    return (
      <svg width={s()} height={s()} viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
          d="M6.5 9.5 9.5 6.5M6 5.5H4.2a2.2 2.2 0 1 0 0 4.4H6M10 6h1.8a2.2 2.2 0 1 1 0 4.4H10"
          stroke="var(--nv-tint-code, #61ffca)"
          stroke-width="1.2"
          stroke-linecap="round"
        />
      </svg>
    );
  }
  return (
    <svg width={s()} height={s()} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M3.8 2.2h5.5l2.9 2.9v8.7a.8.8 0 0 1-.8.8H3.8a.8.8 0 0 1-.8-.8V3a.8.8 0 0 1 .8-.8Z"
        stroke="var(--nv-icon, #9da2b0)"
        stroke-width="1.2"
      />
      <path d="M9 2.4v3h3" stroke="var(--nv-icon, #9da2b0)" stroke-width="1.2" />
    </svg>
  );
};

function greetingText(): string {
  const h = new Date().getHours();
  if (h < 12) return "Good morning";
  if (h < 18) return "Good afternoon";
  return "Good evening";
}

function shortenHomePath(path: string, homePath: string): string {
  if (!homePath) return path;
  if (path === homePath) return "~";
  if (path.startsWith(`${homePath}/`)) return `~${path.slice(homePath.length)}`;
  return path;
}

function parentFolderName(parent: string): string {
  const parts = parent.split("/").filter(Boolean);
  return parts.length ? parts[parts.length - 1]! : parent || "/";
}

function recentKindTone(ext: string): "code" | "doc" | "media" | "archive" | "neutral" {
  if (["json", "ts", "tsx", "js", "jsx", "rs", "py", "toml", "yaml", "yml", "sh", "css"].includes(ext)) {
    return "code";
  }
  if (["pdf", "txt", "md", "doc", "docx", "rtf", "csv"].includes(ext)) {
    return "doc";
  }
  if (["png", "jpg", "jpeg", "webp", "gif", "svg", "heic", "mp4", "mov"].includes(ext)) {
    return "media";
  }
  if (["zip", "tar", "gz", "7z", "rar", "dmg"].includes(ext)) {
    return "archive";
  }
  return "neutral";
}

const QuickAccessIcon: Component<{ name: string; size?: number }> = (p) => {
  const n = () => p.name.toLowerCase();
  const sz = () => p.size ?? 16;
  if (n() === "home") {
    return (
      <svg width={sz()} height={sz()} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5.5v-6.5h-5V21H4a1 1 0 0 1-1-1v-9.5Z" />
      </svg>
    );
  }
  if (n() === "desktop") {
    return (
      <svg width={sz()} height={sz()} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <rect x="3" y="4" width="18" height="12" rx="2" />
        <path d="M8 20h8M12 16v4" />
      </svg>
    );
  }
  if (n() === "downloads") {
    return (
      <svg width={sz()} height={sz()} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M12 4v11m0 0-4-4m4 4 4-4M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" />
      </svg>
    );
  }
  if (n() === "documents") {
    return (
      <svg width={sz()} height={sz()} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8l-5-5Z" />
        <path d="M14 3v5h5M9 13h6M9 17h4" />
      </svg>
    );
  }
  if (n() === "pictures") {
    return (
      <svg width={sz()} height={sz()} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <rect x="3" y="4" width="18" height="16" rx="2" />
        <circle cx="8.5" cy="9.5" r="1.5" />
        <path d="m21 15-4.5-4.5L7 20" />
      </svg>
    );
  }
  if (n() === "music") {
    return (
      <svg width={sz()} height={sz()} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M9 18V6l11-2v12" />
        <circle cx="6.5" cy="18" r="2.5" />
        <circle cx="17.5" cy="16" r="2.5" />
      </svg>
    );
  }
  if (n() === "movies") {
    return (
      <svg width={sz()} height={sz()} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <rect x="3" y="5" width="18" height="14" rx="2" />
        <path d="M7 5v14M17 5v14M3 9.5h4M17 9.5h4M3 14.5h4M17 14.5h4" />
      </svg>
    );
  }
  if (n() === "applications") {
    return (
      <svg width={sz()} height={sz()} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <rect x="4" y="4" width="6.5" height="6.5" rx="1.5" />
        <rect x="13.5" y="4" width="6.5" height="6.5" rx="1.5" />
        <rect x="4" y="13.5" width="6.5" height="6.5" rx="1.5" />
        <rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.5" />
      </svg>
    );
  }
  return (
    <svg width={sz()} height={sz()} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M3 6a2 2 0 0 1 2-2h4.2l2 2H19a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6Z" />
    </svg>
  );
};

const PlaceIcon: Component<{ kind: "places" | "pinned" | "servers" | "cloud" | "drives"; name: string }> = (p) => {
  if (p.kind === "places") return <QuickAccessIcon name={p.name} size={14} />;
  if (p.kind === "servers") {
    return (
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <circle cx="12" cy="12" r="8.5" />
        <path d="M3.8 12h16.4M12 3.5a12.5 12.5 0 0 1 0 17M12 3.5a12.5 12.5 0 0 0 0 17" />
      </svg>
    );
  }
  if (p.kind === "cloud") {
    return (
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M7.5 18.5h9.2a4.3 4.3 0 0 0 .6-8.55A5.8 5.8 0 0 0 6 10.6a4 4 0 0 0 1.5 7.9Z" />
      </svg>
    );
  }
  if (p.kind === "drives") {
    return (
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <rect x="3.5" y="4.5" width="17" height="6" rx="1.6" />
        <rect x="3.5" y="13.5" width="17" height="6" rx="1.6" />
        <path d="M7.5 7.5h.01M7.5 16.5h.01" />
      </svg>
    );
  }
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M3 6.5A2 2 0 0 1 5 4.5h4.2l2 2H19a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-11Z" />
    </svg>
  );
};

const DriveGlyph: Component = () => (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <rect x="3.5" y="4.5" width="17" height="6" rx="1.6" />
    <rect x="3.5" y="13.5" width="17" height="6" rx="1.6" />
    <path d="M7.5 7.5h.01M7.5 16.5h.01" />
  </svg>
);

const CloudGlyph: Component = () => (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M7.5 18.5h9.2a4.3 4.3 0 0 0 .6-8.55A5.8 5.8 0 0 0 6 10.6a4 4 0 0 0 1.5 7.9Z" />
  </svg>
);

const ServerGlyph: Component = () => (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <circle cx="12" cy="12" r="8.5" />
    <path d="M3.8 12h16.4M12 3.5a12.5 12.5 0 0 1 0 17M12 3.5a12.5 12.5 0 0 0 0 17" />
  </svg>
);

function vcsBadgeMeta(code: string | undefined): { label: string; tone: string } | null {
  if (!code) return null;
  if (code === "repo_dirty") return { label: "●", tone: "modified" };
  if (code === "repo_clean") return { label: "✓", tone: "clean" };
  if (code === "M") return { label: "M", tone: "modified" };
  if (code === "A" || code === "R") return { label: code, tone: "added" };
  if (code === "?") return { label: "?", tone: "untracked" };
  if (code === "D" || code === "U") return { label: code, tone: "danger" };
  return { label: code, tone: "modified" };
}

const VcsEntryBadge: Component<{ code?: string }> = (p) => {
  const meta = createMemo(() => vcsBadgeMeta(p.code));
  return (
    <Show when={meta()}>
      {(m) => (
        <span class={`nv-vcs-badge tone-${m().tone}`} title={`Git status: ${m().label}`}>
          {m().label}
        </span>
      )}
    </Show>
  );
};

const MdInlineText: Component<{ text: string }> = (p) => (
  <For each={parseInlineMd(p.text)}>
    {(span) =>
      span.kind === "code" ? (
        <code class="nv-md-code-inline">{span.text}</code>
      ) : span.kind === "bold" ? (
        <strong>{span.text}</strong>
      ) : (
        <>{span.text}</>
      )
    }
  </For>
);

const NEUTRON_CLIP_MIME = "application/x-hadron-neutron";
const NEUTRON_DRAG_MIME = "application/x-hadron-neutron-paths";

const [sharedClipboard, setSharedClipboard] = createSignal<{
  mode: "copy" | "cut";
  paths: string[];
} | null>(null);

const NeutronView: Component<NeutronViewProps> = (props) => {
  let rootEl!: HTMLDivElement;
  let scrollEl!: HTMLDivElement;
  let millerEl!: HTMLDivElement;
  let filterInputEl!: HTMLInputElement;

  const [places, setPlaces] = createSignal<NeutronPlaces>({
    known: [],
    pins: [],
    drives: [],
    cloud: [],
    servers: [],
  });
  const [recentFiles, setRecentFiles] = createSignal<RecentFile[]>([]);
  const [remoteStorage, setRemoteStorage] = createSignal<RemoteStorageGroup[]>([]);
  const [showDashboard, setShowDashboard] = createSignal(!props.path?.trim());
  const [listing, setListing] = createSignal<NeutronListing | null>(null);
  const [loading, setLoading] = createSignal(false);
  const [err, setErr] = createSignal<string | null>(null);
  const [statusNote, setStatusNote] = createSignal<string | null>(null);

  const [viewMode, setViewMode] = createSignal<ViewMode>(
    (localStorage.getItem(VIEW_KEY) as ViewMode) || "list",
  );
  const [sortBy, setSortBy] = createSignal<SortBy>("name");
  const [sortDir, setSortDir] = createSignal<SortDir>("asc");
  const [showHidden, setShowHidden] = createSignal(localStorage.getItem(HIDDEN_KEY) === "1");
  const [filter, setFilter] = createSignal("");
  const [showInspector, setShowInspector] = createSignal(
    localStorage.getItem(INSPECTOR_KEY) !== "0",
  );
  const [showSidebar, setShowSidebar] = createSignal(localStorage.getItem(SIDEBAR_KEY) !== "0");
  const savedTheme = localStorage.getItem(THEME_KEY) as NeutronThemeMode | null;
  const [neutronTheme, setNeutronTheme] = createSignal<NeutronThemeMode>(
    NEUTRON_THEMES.some((t) => t.id === savedTheme) ? savedTheme! : "stratus",
  );
  const cycleNeutronTheme = () => {
    const idx = NEUTRON_THEMES.findIndex((t) => t.id === neutronTheme());
    const next = NEUTRON_THEMES[(idx + 1) % NEUTRON_THEMES.length]!.id;
    setNeutronTheme(next);
    localStorage.setItem(THEME_KEY, next);
  };
  const currentThemeLabel = () =>
    NEUTRON_THEMES.find((t) => t.id === neutronTheme())?.label ?? "Stratus";

  const [backStack, setBackStack] = createSignal<string[]>([]);
  const [fwdStack, setFwdStack] = createSignal<string[]>([]);
  const [editingPath, setEditingPath] = createSignal(false);
  const [pathDraft, setPathDraft] = createSignal("");

  const [selected, setSelected] = createSignal<Set<string>>(new Set());
  const [cursorPath, setCursorPath] = createSignal<string | null>(null);
  const [anchorIdx, setAnchorIdx] = createSignal<number>(0);

  const [scrollTop, setScrollTop] = createSignal(0);
  const [viewportH, setViewportH] = createSignal(540);

  const [millerCols, setMillerCols] = createSignal<
    { path: string; label: string; entries: NeutronEntry[] }[]
  >([]);

  const [preview, setPreview] = createSignal<PreviewData | null>(null);
  const clipboard = sharedClipboard;
  const setClipboard = setSharedClipboard;
  const [dragPaths, setDragPaths] = createSignal<string[]>([]);
  const [dropTarget, setDropTarget] = createSignal<string | null>(null);
  const [dropMode, setDropMode] = createSignal<"move" | "copy">("move");

  const [menu, setMenu] = createSignal<MenuState | null>(null);
  const [promptState, setPromptState] = createSignal<PromptState | null>(null);
  const [confirmDelete, setConfirmDelete] = createSignal<string[] | null>(null);

  // Fuzzy Finder (⌘P)
  const [fuzzyOpen, setFuzzyOpen] = createSignal(false);
  const [fuzzyQuery, setFuzzyQuery] = createSignal("");
  const [fuzzyHits, setFuzzyHits] = createSignal<FuzzyHit[]>([]);
  const [fuzzyIdx, setFuzzyIdx] = createSignal(0);

  // Batch Rename Modal
  const [batchOpen, setBatchOpen] = createSignal(false);
  const [batchFind, setBatchFind] = createSignal("");
  const [batchReplace, setBatchReplace] = createSignal("");
  const [batchPrefix, setBatchPrefix] = createSignal("");
  const [batchSuffix, setBatchSuffix] = createSignal("");

  // Convert & Compress Studio Modal
  const [studioOpen, setStudioOpen] = createSignal(false);
  const [studioTab, setStudioTab] = createSignal<"convert" | "compress">("convert");
  const [studioCaps, setStudioCaps] = createSignal<TransformCapsDto | null>(null);
  const [studioTarget, setStudioTarget] = createSignal("");
  const [studioCompressMode, setStudioCompressMode] = createSignal<"smart" | "archive">("smart");
  const [studioPreset, setStudioPreset] = createSignal<"fast" | "balanced" | "max">("balanced");
  const [studioArchiveFmt, setStudioArchiveFmt] = createSignal("zip");
  const [studioQuality, setStudioQuality] = createSignal(80);
  const [studioMaxDim, setStudioMaxDim] = createSignal<number | null>(null);
  const [studioKeepSmaller, setStudioKeepSmaller] = createSignal(true);
  const [studioReplace, setStudioReplace] = createSignal(false);
  const [studioBusy, setStudioBusy] = createSignal(false);
  const [studioResult, setStudioResult] = createSignal<TransformBatchResultDto | null>(null);
  const [studioErr, setStudioErr] = createSignal<string | null>(null);

  // Git & Neutrino awareness + Storage Lens + Rich Preview state
  const [vcs, setVcs] = createSignal<FolderVcsDto | null>(null);
  const [lensOpen, setLensOpen] = createSignal(false);
  const [lensData, setLensData] = createSignal<StorageScanDto | null>(null);
  const [lensLoading, setLensLoading] = createSignal(false);
  const [lensHistory, setLensHistory] = createSignal<string[]>([]);
  const [lensConfirmTrash, setLensConfirmTrash] = createSignal<string | null>(null);
  const [mdRaw, setMdRaw] = createSignal(false);

  let activeWatchId: number | null = null;
  let watchPath: string | null = null;
  let watchGen = 0;
  let loadGen = 0;
  let vcsGen = 0;
  let lensGen = 0;
  let lastReportedPath = "";
  let disposed = false;
  let previewTimer: number | null = null;

  const entries = createMemo(() => listing()?.entries ?? []);
  const currentLocation = createMemo(() => listing()?.location ?? (props.path || "~"));
  const currentScheme = createMemo(() => listing()?.scheme ?? "local");
  const isLocal = createMemo(() => currentScheme() === "local");

  const breadcrumbs = createMemo(() => {
    const l = listing();
    if (!l) return [];
    return parseBreadcrumbs(l.location, l.scheme, l.site);
  });

  const primarySelected = createMemo(() => {
    const cur = cursorPath();
    const sel = selected();
    const list = entries();
    if (cur) {
      const found = list.find((e) => e.path === cur);
      if (found) return found;
    }
    if (sel.size > 0) {
      const first = sel.values().next().value;
      const found = list.find((e) => e.path === first);
      if (found) return found;
    }
    return null;
  });

  const selectedList = createMemo(() => {
    const sel = selected();
    const list = entries();
    return list.filter((e) => sel.has(e.path));
  });

  const isCurrentPinned = createMemo(() => {
    const loc = currentLocation();
    return places().pins.some((p) => p.path === loc);
  });

  const primaryDrive = createMemo(
    () => places().drives.find((d) => (d.capacity_total ?? 0) > 0) ?? null,
  );
  const homeDirPath = createMemo(
    () => places().known.find((k) => k.name.toLowerCase() === "home")?.path ?? "",
  );

  const refreshPlaces = async () => {
    try {
      const next = await neutronPlaces();
      if (!disposed) setPlaces(next);
    } catch {
      // Ignore places enumeration error during preview/boot.
    }
  };

  const refreshRecent = async () => {
    try {
      const next = await neutronRecent();
      if (!disposed) setRecentFiles(next);
    } catch {
      // Ignore recent-files enumeration error during preview/boot.
    }
  };

  const refreshRemoteStorage = async () => {
    try {
      const next = await neutronRemoteVolumes();
      if (!disposed) setRemoteStorage(next);
    } catch {
      // Ignore remote storage enumeration error if offline.
    }
  };

  const syncWatch = async (loc: string, scheme: string) => {
    const gen = ++watchGen;
    if (watchPath === loc && activeWatchId !== null) return;
    if (activeWatchId !== null) {
      const staleId = activeWatchId;
      activeWatchId = null;
      watchPath = null;
      void neutronUnwatch(staleId);
    }
    if (scheme !== "local" || !loc) return;
    try {
      const id = await neutronWatch(loc);
      if (disposed || gen !== watchGen) {
        void neutronUnwatch(id);
        return;
      }
      activeWatchId = id;
      watchPath = loc;
    } catch {
      // Watching may be unsupported on virtual/unreadable paths.
    }
  };

  const openDashboard = () => {
    vcsGen++;
    lensGen++;
    setVcs(null);
    setLensOpen(false);
    setMenu(null);
    setEditingPath(false);
    setErr(null);
    setShowDashboard(true);
    void syncWatch("", "dashboard");
    void refreshPlaces();
    void refreshRecent();
    void refreshRemoteStorage();
  };

  const openStorageLens = async (
    targetLoc: string,
    opts?: { pushHistory?: boolean; resetHistory?: boolean },
  ) => {
    const loc = targetLoc.trim();
    if (!loc) return;
    const prevRoot = lensData()?.root;
    if (opts?.resetHistory) {
      setLensHistory([]);
    } else if (opts?.pushHistory && prevRoot && prevRoot !== loc) {
      setLensHistory((h) => [...h.slice(-24), prevRoot]);
    }
    const gen = ++lensGen;
    setMenu(null);
    setShowDashboard(false);
    setLensOpen(true);
    setLensLoading(true);
    setLensConfirmTrash(null);
    try {
      const scan = await neutronStorageLens(loc);
      if (disposed || gen !== lensGen) return;
      setLensData(scan);
    } catch (e) {
      if (disposed || gen !== lensGen) return;
      setLensData({
        root: loc,
        label: loc,
        total_bytes: 0,
        entries: [],
        error: e instanceof Error ? e.message : String(e),
      });
    } finally {
      if (!disposed && gen === lensGen) setLensLoading(false);
    }
  };

  const closeStorageLens = () => {
    lensGen++;
    setLensOpen(false);
    setLensConfirmTrash(null);
    if (!listing()) {
      openDashboard();
    }
  };

  const goLensUp = () => {
    const hist = lensHistory();
    if (hist.length > 0) {
      const prev = hist[hist.length - 1]!;
      setLensHistory(hist.slice(0, -1));
      void openStorageLens(prev);
      return;
    }
    const root = lensData()?.root ?? "";
    if (!root || root === "/") return;
    if (root.startsWith("remote://")) {
      const rest = root.slice("remote://".length).replace(/\/+$/, "");
      const idx = rest.lastIndexOf("/");
      if (idx > rest.indexOf("/")) {
        void openStorageLens(`remote://${rest.slice(0, idx)}`);
      }
      return;
    }
    const trimmed = root.replace(/\/+$/, "");
    const slash = trimmed.lastIndexOf("/");
    const parent = slash > 0 ? trimmed.slice(0, slash) : "/";
    if (parent !== root) void openStorageLens(parent);
  };

  const trashLensEntry = async (entry: StorageEntryDto) => {
    if (entry.path.startsWith("remote://")) return;
    if (lensConfirmTrash() !== entry.path) {
      setLensConfirmTrash(entry.path);
      return;
    }
    setLensConfirmTrash(null);
    try {
      await neutronTrash([entry.path]);
      setStatusNote(`Moved ${entry.name} to Trash`);
      const root = lensData()?.root;
      if (root) await openStorageLens(root);
    } catch (e) {
      setErr(String(e));
    }
  };


  const loadDirectory = async (
    targetLoc: string,
    opts?: { pushHistory?: boolean; focusPath?: string },
  ) => {
    const loc = targetLoc.trim() || "~";
    const gen = ++loadGen;
    const prevLoc = listing()?.location;
    setShowDashboard(false);
    setLoading(true);
    setErr(null);

    try {
      const res = await neutronList({
        location: loc,
        sortBy: sortBy(),
        sortDir: sortDir(),
        dirsFirst: true,
        showHidden: showHidden(),
        filter: filter(),
      });
      if (disposed || gen !== loadGen) return;

      if (opts?.pushHistory && prevLoc && prevLoc !== res.location) {
        setBackStack((s) => [...s.slice(-49), prevLoc]);
        setFwdStack([]);
      }

      lastReportedPath = res.location;
      setListing(res);
      if (res.location !== props.path) {
        props.onPathChange(res.location);
      }

      if (opts?.focusPath && res.entries.some((e) => e.path === opts.focusPath)) {
        setSelected(new Set([opts.focusPath]));
        setCursorPath(opts.focusPath);
      } else {
        setSelected(new Set<string>());
        setCursorPath(null);
      }
      if (scrollEl) scrollEl.scrollTop = 0;

      void syncWatch(res.location, res.scheme);
      if (res.scheme !== "archive") {
        const vGen = ++vcsGen;
        void neutronVcs(res.location)
          .then((info) => {
            if (!disposed && vGen === vcsGen) setVcs(info);
          })
          .catch(() => {
            if (!disposed && vGen === vcsGen) setVcs(null);
          });
      } else {
        vcsGen++;
        setVcs(null);
      }
    } catch (e) {
      if (!disposed && gen === loadGen) {
        setErr(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (!disposed && gen === loadGen) setLoading(false);
    }
  };

  const refreshCurrent = async (focusPath?: string) => {
    await loadDirectory(currentLocation(), { focusPath });
  };

  // Load Miller column chain whenever in Miller mode and listing changes.
  createEffect(() => {
    const l = listing();
    if (viewMode() !== "miller" || showDashboard() || !l) return;
    const crumbs = parseBreadcrumbs(l.location, l.scheme, l.site);
    const tail = crumbs.slice(-4);
    let cancelled = false;
    (async () => {
      const loaded = await Promise.all(
        tail.map(async (c, idx) => {
          if (idx === tail.length - 1) {
            return { path: c.path, label: c.label, entries: l.entries };
          }
          try {
            const sub = await neutronList({
              location: c.path,
              sortBy: sortBy(),
              sortDir: sortDir(),
              dirsFirst: true,
              showHidden: showHidden(),
            });
            return { path: c.path, label: c.label, entries: sub.entries };
          } catch {
            return { path: c.path, label: c.label, entries: [] as NeutronEntry[] };
          }
        }),
      );
      if (!cancelled) {
        setMillerCols(loaded);
        requestAnimationFrame(() => {
          if (millerEl) millerEl.scrollLeft = millerEl.scrollWidth;
        });
      }
    })();
    onCleanup(() => {
      cancelled = true;
    });
  });

  // Load preview for active item when Inspector is open.
  createEffect(() => {
    if (!showInspector() || showDashboard()) return;
    const item = primarySelected();
    const target = item?.path ?? currentLocation();
    setMdRaw(false);
    if (previewTimer !== null) clearTimeout(previewTimer);
    previewTimer = window.setTimeout(async () => {
      try {
        const data = await neutronPreview(target);
        if (!disposed) setPreview(data);
      } catch {
        if (!disposed) setPreview(null);
      }
    }, 60);
  });

  // React to sort / hidden / filter changes without tracking listing() or pushing history.
  createEffect(
    on(
      [sortBy, sortDir, showHidden, filter],
      () => {
        if (untrack(showDashboard)) return;
        void loadDirectory(untrack(currentLocation));
      },
      { defer: true },
    ),
  );

  // React only to external prop navigation (when user pastes/navigates tab URL).
  createEffect(
    on(
      () => props.path?.trim() ?? "",
      (nextPath) => {
        if (!nextPath) return;
        if (nextPath === lastReportedPath || nextPath === untrack(() => listing()?.location)) {
          return;
        }
        void loadDirectory(nextPath);
      },
      { defer: true },
    ),
  );

  onMount(() => {
    const initial = props.path?.trim();
    if (initial) {
      void refreshPlaces();
      void loadDirectory(initial);
    } else {
      openDashboard();
    }

    let watchDebounce: number | null = null;
    let unWatch: (() => void) | null = null;
    void onNeutronWatch((payload) => {
      if (disposed || payload.path !== currentLocation()) return;
      if (watchDebounce !== null) clearTimeout(watchDebounce);
      watchDebounce = window.setTimeout(() => void refreshCurrent(), 180);
    })
      .then((fn) => {
        unWatch = fn;
      })
      .catch(() => {});

    let ro: ResizeObserver | null = null;
    if (scrollEl) {
      setViewportH(scrollEl.clientHeight || 540);
      ro = new ResizeObserver(() => {
        if (scrollEl) setViewportH(scrollEl.clientHeight || 540);
      });
      ro.observe(scrollEl);
    }

    // macOS native Edit menu items dispatch DOM copy/cut/paste events instead of
    // keydown events; catch them when this Neutron pane owns focus (or body has
    // focus while Neutron is visible), while leaving text inputs/selections intact.
    const ownsClipboardFocus = (isCopyOrCut: boolean) => {
      if (!rootEl || !rootEl.isConnected || rootEl.offsetParent === null) return false;
      const ae = document.activeElement as HTMLElement | null;
      if (ae && (ae.tagName === "INPUT" || ae.tagName === "TEXTAREA" || ae.isContentEditable)) {
        return false;
      }
      if (isCopyOrCut) {
        const textSel = window.getSelection()?.toString();
        if (textSel && textSel.length > 0) return false;
      }
      const closestRoot = ae?.closest(".nv-root");
      if (closestRoot) return closestRoot === rootEl;
      if (!ae || ae === document.body) {
        const visibleRoots = [...document.querySelectorAll<HTMLElement>(".nv-root")].filter(
          (el) => el.isConnected && el.offsetParent !== null,
        );
        return visibleRoots.at(-1) === rootEl;
      }
      return false;
    };
    const onDocCopy = (e: ClipboardEvent) => {
      if (e.defaultPrevented || !ownsClipboardFocus(true)) return;
      performCopy(e);
    };
    const onDocCut = (e: ClipboardEvent) => {
      if (e.defaultPrevented || !ownsClipboardFocus(true)) return;
      performCut(e);
    };
    const onDocPaste = (e: ClipboardEvent) => {
      if (e.defaultPrevented || !ownsClipboardFocus(false)) return;
      void performPaste(e);
    };
    document.addEventListener("copy", onDocCopy);
    document.addEventListener("cut", onDocCut);
    document.addEventListener("paste", onDocPaste);

    onCleanup(() => {
      disposed = true;
      document.removeEventListener("copy", onDocCopy);
      document.removeEventListener("cut", onDocCut);
      document.removeEventListener("paste", onDocPaste);
      ro?.disconnect();
      unWatch?.();
      if (watchDebounce !== null) clearTimeout(watchDebounce);
      if (previewTimer !== null) clearTimeout(previewTimer);
      if (activeWatchId !== null) {
        void neutronUnwatch(activeWatchId);
        activeWatchId = null;
      }
    });
  });

  const navigate = (loc: string, pushHistory = true) => {
    setMenu(null);
    setEditingPath(false);
    setLensOpen(false);
    void loadDirectory(loc, { pushHistory });
  };

  const goBack = () => {
    const b = backStack();
    if (!b.length) return;
    const prev = b[b.length - 1]!;
    setBackStack(b.slice(0, -1));
    setFwdStack((f) => [...f, currentLocation()]);
    void loadDirectory(prev);
  };

  const goForward = () => {
    const f = fwdStack();
    if (!f.length) return;
    const next = f[f.length - 1]!;
    setFwdStack(f.slice(0, -1));
    setBackStack((b) => [...b, currentLocation()]);
    void loadDirectory(next);
  };

  const goUp = () => {
    const p = listing()?.parent;
    if (p) navigate(p, true);
  };

  const openEntry = (entry: NeutronEntry) => {
    if (entry.kind === "dir") {
      navigate(entry.path, true);
      return;
    }
    if (entry.kind === "archive" && isLocal()) {
      navigate(`archive://${entry.path}!`, true);
      return;
    }
    if (isLocal() && entry.kind === "file") {
      const fileUrl = toFileUrl(entry.path);
      if (isPdfUrl(fileUrl) && props.onOpenInTab) {
        props.onOpenInTab(pdfViewerUrl(fileUrl));
        return;
      }
    }
    if (isLocal()) {
      void neutronOpen(entry.path).catch((e) => setErr(String(e)));
    } else {
      setStatusNote("Remote files cannot be opened in-place yet");
    }
  };

  const selectEntry = (entry: NeutronEntry, index: number, e?: MouseEvent) => {
    setMenu(null);
    rootEl?.focus({ preventScroll: true });
    if (e?.metaKey || e?.ctrlKey) {
      const next = new Set(selected());
      if (next.has(entry.path)) next.delete(entry.path);
      else next.add(entry.path);
      setSelected(next);
      setCursorPath(entry.path);
      setAnchorIdx(index);
      return;
    }
    if (e?.shiftKey) {
      const list = entries();
      const lo = Math.min(anchorIdx(), index);
      const hi = Math.max(anchorIdx(), index);
      const next = new Set<string>();
      for (let i = lo; i <= hi; i++) {
        const it = list[i];
        if (it) next.add(it.path);
      }
      setSelected(next);
      setCursorPath(entry.path);
      return;
    }
    setSelected(new Set([entry.path]));
    setCursorPath(entry.path);
    setAnchorIdx(index);
  };

  const toggleSort = (col: SortBy) => {
    if (sortBy() === col) {
      setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortBy(col);
      setSortDir(col === "size" || col === "modified" ? "desc" : "asc");
    }
  };

  const switchView = (mode: ViewMode) => {
    setViewMode(mode);
    localStorage.setItem(VIEW_KEY, mode);
  };

  const toggleHidden = () => {
    const next = !showHidden();
    setShowHidden(next);
    localStorage.setItem(HIDDEN_KEY, next ? "1" : "0");
  };

  const toggleInspector = () => {
    const next = !showInspector();
    setShowInspector(next);
    localStorage.setItem(INSPECTOR_KEY, next ? "1" : "0");
  };

  const toggleSidebar = () => {
    const next = !showSidebar();
    setShowSidebar(next);
    localStorage.setItem(SIDEBAR_KEY, next ? "1" : "0");
  };

  const handlePinCurrent = async () => {
    const loc = currentLocation();
    const l = listing();
    const site = l?.scheme === "remote" ? l.site : null;
    try {
      await neutronPinToggle(loc, site);
      await refreshPlaces();
    } catch (e) {
      setErr(String(e));
    }
  };


  const openInTachyon = (targetPath?: string) => {
    const p = targetPath ?? (primarySelected()?.kind === "dir" ? primarySelected()!.path : currentLocation());
    if (p.startsWith("remote://") || p.startsWith("archive://")) {
      setStatusNote("Open in Tachyon works on local directories");
      return;
    }
    void openTab("terminal", p);
  };

  const submitPrompt = async (val: string) => {
    const p = promptState();
    const trimmed = val.trim();
    setPromptState(null);
    if (!p || !trimmed) return;
    try {
      if (p.mode === "mkdir") {
        const created = await neutronMkdir(currentLocation(), trimmed);
        await refreshCurrent(created);
      } else if (p.mode === "file") {
        const created = await neutronCreateFile(currentLocation(), trimmed);
        await refreshCurrent(created);
      } else if (p.mode === "rename" && p.targetPath) {
        const renamed = await neutronRename(p.targetPath, trimmed);
        await refreshCurrent(renamed);
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  };

  const performCopy = (e?: ClipboardEvent) => {
    const paths = [...selected()];
    if (!paths.length) return;
    if (e) {
      e.preventDefault();
      try {
        e.clipboardData?.setData("text/plain", paths.join("\n"));
        e.clipboardData?.setData(
          NEUTRON_CLIP_MIME,
          JSON.stringify({ mode: "copy", paths }),
        );
      } catch {
        // Ignore restricted clipboardData in embedded views.
      }
    }
    setClipboard({ mode: "copy", paths });
    setStatusNote(`Copied ${paths.length} item(s)`);
  };

  const performCut = (e?: ClipboardEvent) => {
    const paths = [...selected()];
    if (!paths.length) return;
    if (e) {
      e.preventDefault();
      try {
        e.clipboardData?.setData("text/plain", paths.join("\n"));
        e.clipboardData?.setData(
          NEUTRON_CLIP_MIME,
          JSON.stringify({ mode: "cut", paths }),
        );
      } catch {
        // Ignore restricted clipboardData in embedded views.
      }
    }
    setClipboard({ mode: "cut", paths });
    setStatusNote(`Cut ${paths.length} item(s)`);
  };

  const readEventClipboard = (
    e?: ClipboardEvent,
  ): { mode: "copy" | "cut"; paths: string[] } | null => {
    const sig = clipboard();
    if (sig && sig.paths.length) return sig;
    const raw = e?.clipboardData?.getData(NEUTRON_CLIP_MIME);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as { mode?: unknown; paths?: unknown };
      if (
        (parsed.mode === "copy" || parsed.mode === "cut") &&
        Array.isArray(parsed.paths) &&
        parsed.paths.every((p) => typeof p === "string") &&
        parsed.paths.length > 0
      ) {
        return { mode: parsed.mode, paths: parsed.paths };
      }
    } catch {
      // Ignore malformed payload.
    }
    return null;
  };

  const performPaste = async (e?: ClipboardEvent) => {
    const cb = readEventClipboard(e);
    if (!cb || !cb.paths.length || !isLocal()) return;
    e?.preventDefault();
    try {
      if (cb.mode === "copy") {
        await neutronCopy(cb.paths, currentLocation());
        setStatusNote(`Pasted ${cb.paths.length} item(s)`);
      } else {
        await neutronMove(cb.paths, currentLocation());
        setClipboard(null);
        setStatusNote(`Moved ${cb.paths.length} item(s)`);
      }
      await refreshCurrent();
    } catch (errVal) {
      setErr(String(errVal));
    }
  };

  const clearDrag = () => {
    setDragPaths([]);
    setDropTarget(null);
  };

  const resolveDraggedPaths = (dt: DataTransfer | null): string[] => {
    const inMem = dragPaths();
    if (inMem.length) return inMem;
    const raw = dt?.getData(NEUTRON_DRAG_MIME);
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        return parsed.filter((p): p is string => typeof p === "string" && p.length > 0);
      }
    } catch {
      // Ignore invalid drag payload.
    }
    return [];
  };

  const startDrag = (entry: NeutronEntry, e: DragEvent) => {
    if (!isLocal()) {
      e.preventDefault();
      return;
    }
    const paths = resolveDragSelection(entry.path, selected());
    if (!selected().has(entry.path)) {
      setSelected(new Set(paths));
      setCursorPath(entry.path);
    }
    setDragPaths(paths);
    if (e.dataTransfer) {
      e.dataTransfer.effectAllowed = "copyMove";
      try {
        e.dataTransfer.setData("text/plain", paths.join("\n"));
        e.dataTransfer.setData(NEUTRON_DRAG_MIME, JSON.stringify(paths));
      } catch {
        // Ignore restricted dataTransfer.
      }
    }
  };

  const handleDragOver = (destDir: string, e: DragEvent) => {
    const paths = resolveDraggedPaths(e.dataTransfer);
    const mode: "move" | "copy" = e.altKey ? "copy" : "move";
    if (!canDropPathsInto(paths, destDir, mode)) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer) e.dataTransfer.dropEffect = mode;
    if (dropTarget() !== destDir) setDropTarget(destDir);
    if (dropMode() !== mode) setDropMode(mode);
  };

  const handleDragLeave = (destDir: string, e: DragEvent) => {
    const cur = e.currentTarget as HTMLElement | null;
    const rel = e.relatedTarget as Node | null;
    if (cur && rel && cur.contains(rel)) return;
    if (dropTarget() === destDir) setDropTarget(null);
  };

  const handleDrop = async (destDir: string, e: DragEvent) => {
    const paths = resolveDraggedPaths(e.dataTransfer);
    const mode: "move" | "copy" = e.altKey ? "copy" : "move";
    clearDrag();
    if (!canDropPathsInto(paths, destDir, mode)) return;
    e.preventDefault();
    e.stopPropagation();
    try {
      if (mode === "copy") {
        await neutronCopy(paths, destDir);
        setStatusNote(`Copied ${paths.length} item(s)`);
      } else {
        await neutronMove(paths, destDir);
        setStatusNote(`Moved ${paths.length} item(s)`);
      }
      await refreshCurrent();
    } catch (errVal) {
      setErr(String(errVal));
    }
  };

  const openTransformStudio = async (tab: "convert" | "compress") => {
    const paths = [...selected()];
    if (!paths.length || !isLocal()) return;
    setMenu(null);
    setStudioTab(tab);
    setStudioResult(null);
    setStudioErr(null);
    setStudioOpen(true);
    try {
      const caps = await neutronTransformCaps(paths);
      if (disposed) return;
      setStudioCaps(caps);
      if (caps.convert_targets.length > 0) {
        setStudioTarget(caps.convert_targets[0]!);
      } else {
        setStudioTarget("");
        if (tab === "convert") setStudioTab("compress");
      }
      if (!caps.supports_smart_shrink) {
        setStudioCompressMode("archive");
      } else {
        setStudioCompressMode("smart");
      }
      if (caps.archive_formats.length > 0 && !caps.archive_formats.includes(studioArchiveFmt())) {
        setStudioArchiveFmt(caps.archive_formats[0]!);
      }
    } catch (e) {
      if (!disposed) setStudioErr(String(e));
    }
  };

  const runTransformStudio = async () => {
    const paths = [...selected()];
    if (!paths.length || studioBusy()) return;
    setStudioBusy(true);
    setStudioErr(null);
    setStudioResult(null);
    try {
      const res =
        studioTab() === "convert"
          ? await neutronConvert({
              paths,
              target_format: studioTarget(),
              quality: studioQuality(),
              max_dimension: studioMaxDim(),
              replace_original: studioReplace(),
            })
          : await neutronCompress({
              paths,
              mode: studioCompressMode(),
              preset: studioPreset(),
              archive_format: studioArchiveFmt(),
              quality: studioQuality(),
              max_dimension: studioMaxDim(),
              keep_smaller_only: studioKeepSmaller(),
              replace_original: studioReplace(),
            });
      if (disposed) return;
      setStudioResult(res);
      const firstOut = res.items.find((i) => i.output)?.output;
      if (res.failed > 0 && res.succeeded === 0) {
        setStudioErr(res.items.find((i) => i.error)?.error ?? "Transform failed");
      } else {
        const verb = studioTab() === "convert" ? "Converted" : "Compressed";
        setStatusNote(
          `${verb} ${res.succeeded} item(s) in ${res.elapsed_ms}ms (${res.saved_pct >= 0 ? `-${res.saved_pct}%` : `+${Math.abs(res.saved_pct)}%`})`,
        );
        await refreshCurrent(firstOut ?? undefined);
      }
    } catch (e) {
      if (!disposed) setStudioErr(String(e));
    } finally {
      if (!disposed) setStudioBusy(false);
    }
  };

  const performTrash = async (paths: string[]) => {
    if (!paths.length || !isLocal()) return;
    try {
      await neutronTrash(paths);
      setStatusNote(`Moved ${paths.length} item(s) to Trash`);
      await refreshCurrent();
    } catch (e) {
      setErr(String(e));
    }
  };


  const performPermanentDelete = async (paths: string[]) => {
    setConfirmDelete(null);
    if (!paths.length) return;
    try {
      await neutronDelete(paths);
      setStatusNote(`Deleted ${paths.length} item(s)`);
      await refreshCurrent();
    } catch (e) {
      setErr(String(e));
    }
  };


  const performUndo = async () => {
    try {
      const msg = await neutronUndo();
      if (msg) {
        setStatusNote(msg);
        await refreshCurrent();
      }
    } catch (e) {
      setErr(String(e));
    }
  };


  // Fuzzy modal search effect
  let fuzzyDebounce: number | null = null;
  createEffect(() => {
    if (!fuzzyOpen()) return;
    const q = fuzzyQuery();
    const root = isLocal() ? currentLocation() : places().known[0]?.path || "~";
    if (fuzzyDebounce !== null) clearTimeout(fuzzyDebounce);
    fuzzyDebounce = window.setTimeout(async () => {
      try {
        const hits = await neutronFuzzy(root, q, 60);
        if (!disposed) {
          setFuzzyHits(hits);
          setFuzzyIdx(0);
        }
      } catch {
        if (!disposed) setFuzzyHits([]);
      }
    }, 35);
    onCleanup(() => {
      if (fuzzyDebounce !== null) clearTimeout(fuzzyDebounce);
    });
  });

  const acceptFuzzyHit = (hit: FuzzyHit) => {
    setFuzzyOpen(false);
    if (hit.is_dir) {
      navigate(hit.path, true);
    } else if (hit.parent) {
      void loadDirectory(hit.parent, { pushHistory: true, focusPath: hit.path });
    }
  };

  const batchPlan = createMemo(() =>
    buildBatchRenamePlan(selectedList(), {
      find: batchFind(),
      replace: batchReplace(),
      prefix: batchPrefix(),
      suffix: batchSuffix(),
    }),
  );

  const applyBatchRename = async () => {
    const pairs = batchPlan()
      .filter((r) => r.changed)
      .map((r) => {
        const slash = r.from.lastIndexOf("/");
        const dir = slash >= 0 ? r.from.slice(0, slash) : currentLocation();
        return { from: r.from, to: `${dir}/${r.newName}` };
      });
    setBatchOpen(false);
    if (!pairs.length) return;
    try {
      const res = await neutronBatchRename(pairs);
      setStatusNote(
        res.errors.length
          ? `Renamed ${res.renamed} (${res.errors.length} error)`
          : `Renamed ${res.renamed} item(s)`,
      );
      await refreshCurrent();
    } catch (e) {
      setErr(String(e));
    }
  };


  const handleKeyDown = (e: KeyboardEvent) => {
    const activeTag = (document.activeElement as HTMLElement | null)?.tagName;
    const inInput = activeTag === "INPUT" || activeTag === "TEXTAREA";

    if (e.key === "Escape") {
      if (menu()) return setMenu(null);
      if (fuzzyOpen()) return setFuzzyOpen(false);
      if (batchOpen()) return setBatchOpen(false);
      if (studioOpen()) return setStudioOpen(false);
      if (confirmDelete()) return setConfirmDelete(null);
      if (promptState()) return setPromptState(null);
      if (lensOpen()) return closeStorageLens();
      if (editingPath()) return setEditingPath(false);
      if (filter()) return setFilter("");
      return;
    }

    if (fuzzyOpen()) {
      const hits = fuzzyHits();
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setFuzzyIdx((i) => Math.min(hits.length - 1, i + 1));
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setFuzzyIdx((i) => Math.max(0, i - 1));
      } else if (e.key === "Enter" && hits[fuzzyIdx()]) {
        e.preventDefault();
        acceptFuzzyHit(hits[fuzzyIdx()]!);
      }
      return;
    }

    if (inInput) return;

    if (e.metaKey && e.key.toLowerCase() === "p") {
      e.preventDefault();
      setFuzzyQuery("");
      setFuzzyOpen(true);
      return;
    }
    if (e.metaKey && e.key.toLowerCase() === "f") {
      e.preventDefault();
      filterInputEl?.focus();
      return;
    }
    if (e.metaKey && e.key === ".") {
      e.preventDefault();
      toggleHidden();
      return;
    }
    if (e.metaKey && e.key === "[") {
      e.preventDefault();
      goBack();
      return;
    }
    if (e.metaKey && e.key === "]") {
      e.preventDefault();
      goForward();
      return;
    }
    if (e.metaKey && e.key === "ArrowUp") {
      e.preventDefault();
      goUp();
      return;
    }
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.key.toLowerCase() === "a") {
      e.preventDefault();
      setSelected(new Set(entries().map((x) => x.path)));
      return;
    }
    if (mod && e.key.toLowerCase() === "c") {
      const sel = window.getSelection()?.toString();
      if (sel && sel.length > 0) return;
      if (selected().size > 0) {
        e.preventDefault();
        performCopy();
      }
      return;
    }
    if (mod && e.key.toLowerCase() === "x") {
      if (selected().size > 0) {
        e.preventDefault();
        performCut();
      }
      return;
    }
    if (mod && e.key.toLowerCase() === "v") {
      if (clipboard()) {
        e.preventDefault();
        void performPaste();
      }
      return;
    }
    if (mod && e.key.toLowerCase() === "z") {
      e.preventDefault();
      void performUndo();
      return;
    }
    if (e.metaKey && e.key === "Backspace") {
      e.preventDefault();
      const paths = [...selected()];
      if (!paths.length) return;
      if (e.shiftKey) setConfirmDelete(paths);
      else void performTrash(paths);
      return;
    }
    if (e.key === "F2") {
      const target = primarySelected();
      if (target) {
        e.preventDefault();
        setPromptState({
          mode: "rename",
          label: "Rename",
          value: target.name,
          targetPath: target.path,
        });
      }
      return;
    }
    if (e.key === " ") {
      e.preventDefault();
      toggleInspector();
      return;
    }
    if (e.key === "Enter") {
      const target = primarySelected();
      if (target) {
        e.preventDefault();
        openEntry(target);
      }
      return;
    }
    if (e.key === "Backspace") {
      e.preventDefault();
      goUp();
      return;
    }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      const list = entries();
      if (!list.length) return;
      e.preventDefault();
      const curIdx = list.findIndex((x) => x.path === cursorPath());
      const nextIdx =
        e.key === "ArrowDown"
          ? Math.min(list.length - 1, curIdx < 0 ? 0 : curIdx + 1)
          : Math.max(0, curIdx < 0 ? 0 : curIdx - 1);
      const item = list[nextIdx];
      if (item) {
        selectEntry(item, nextIdx);
        if (viewMode() === "list" && scrollEl) {
          const top = nextIdx * ROW_H;
          if (top < scrollEl.scrollTop) scrollEl.scrollTop = top;
          else if (top + ROW_H > scrollEl.scrollTop + viewportH()) {
            scrollEl.scrollTop = top + ROW_H - viewportH();
          }
        }
      }
    }
  };

  // Virtual slice indices for List view
  const virtualRange = createMemo(() => {
    const total = entries().length;
    const start = Math.max(0, Math.floor(scrollTop() / ROW_H) - OVERSCAN);
    const end = Math.min(total, Math.ceil((scrollTop() + viewportH()) / ROW_H) + OVERSCAN);
    return { total, start, end };
  });

  const visibleRows = createMemo(() => {
    const { start, end } = virtualRange();
    return entries().slice(start, end).map((entry, offset) => ({
      entry,
      index: start + offset,
    }));
  });

  const renderPlaceRow = (
    pl: NeutronPlace,
    kind: "places" | "pinned" | "servers" | "cloud" | "drives",
  ) => {
    const pct =
      pl.capacity_total && pl.capacity_free != null && pl.capacity_total > 0
        ? Math.min(
            100,
            Math.round(((pl.capacity_total - pl.capacity_free) / pl.capacity_total) * 100),
          )
        : null;
    const active = () => !showDashboard() && currentLocation() === pl.path;
    const isRemotePin = () =>
      kind === "pinned" && (pl.path.startsWith("remote://") || /\([^)]+\)$/.test(pl.name));
    return (
      <button
        type="button"
        classList={{
          "nv-place": true,
          active: active(),
          "nv-drop-target": dropTarget() === pl.path,
        }}
        title={pl.path}
        onClick={() => navigate(pl.path, true)}
        onDragOver={(e) => {
          if (isLocalPath(pl.path)) handleDragOver(pl.path, e);
        }}
        onDragLeave={(e) => handleDragLeave(pl.path, e)}
        onDrop={(e) => {
          if (isLocalPath(pl.path)) void handleDrop(pl.path, e);
        }}
      >
        <div class="nv-place-row">
          <span class="nv-place-ico">
            <PlaceIcon kind={kind} name={pl.name} />
          </span>
          <span class="nv-place-name">{pl.name}</span>
          <Show when={isRemotePin()}>
            <span class="nv-place-remote" title="Remote location" aria-hidden="true">
              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round">
                <circle cx="12" cy="12" r="8.5" />
                <path d="M3.8 12h16.4M12 3.5a12.5 12.5 0 0 1 0 17M12 3.5a12.5 12.5 0 0 0 0 17" />
              </svg>
            </span>
          </Show>
          <Show when={active()}>
            <span class="nv-place-dot" aria-hidden="true" />
          </Show>
        </div>
        <Show when={pct !== null}>
          <div class="nv-cap-track">
            <div class="nv-cap-fill" style={{ width: `${pct}%` }} />
          </div>
        </Show>
      </button>
    );
  };

  const renderPlaceGroup = (
    title: string,
    items: NeutronPlace[],
    kind: "places" | "pinned" | "servers" | "cloud" | "drives",
  ) => (
    <Show when={items.length > 0}>
      <div class="nv-side-group">
        <div class="nv-side-head">{title}</div>
        <For each={items}>{(pl) => renderPlaceRow(pl, kind)}</For>
      </div>
    </Show>
  );

  return (
    <div
      ref={rootEl}
      class="nv-root"
      data-nv-theme={neutronTheme()}
      tabIndex={0}
      onKeyDown={handleKeyDown}
      onMouseDown={(e) => {
        const tgt = e.target as HTMLElement | null;
        if (tgt && (tgt.tagName === "INPUT" || tgt.tagName === "TEXTAREA")) return;
        rootEl?.focus({ preventScroll: true });
      }}
      onContextMenu={(e) => {
        if ((e.target as HTMLElement).closest(".nv-row, .nv-tile, .nv-miller-item")) return;
        e.preventDefault();
        setMenu({ x: e.clientX, y: e.clientY, entry: null });
      }}
    >
      <div class="nv-body">
        <Show when={showSidebar()}>
          <aside class="nv-side">
            <div class="nv-brand-card">
              <span class="nv-brand-tile">
                <img class="nv-brand-icon" src="/app-neutron.png" alt="Neutron" />
              </span>
              <div class="nv-brand-meta">
                <span class="nv-brand-title">Neutron</span>
                <span class="nv-brand-sub">files &amp; servers</span>
              </div>
            </div>

            <button
              type="button"
              class="nv-find-pill"
              title="Jump to file (⌘P)"
              onClick={() => {
                setFuzzyQuery("");
                setFuzzyOpen(true);
              }}
            >
              <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <circle cx="7" cy="7" r="4.8" stroke="currentColor" stroke-width="1.35" />
                <path d="m10.7 10.7 3 3" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" />
              </svg>
              <span>Jump to file…</span>
              <kbd class="nv-keycap">⌘P</kbd>
            </button>

            <div class="nv-side-scroll">
              <div class="nv-side-group">
                <div class="nv-side-head">Places</div>
                <button
                  type="button"
                  classList={{ "nv-place": true, active: showDashboard() }}
                  title="Neutron Dashboard"
                  onClick={openDashboard}
                >
                  <div class="nv-place-row">
                    <span class="nv-place-ico">
                      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                        <rect x="2.2" y="2.2" width="4.8" height="4.8" rx="1.1" stroke="currentColor" stroke-width="1.3" />
                        <rect x="9" y="2.2" width="4.8" height="4.8" rx="1.1" stroke="currentColor" stroke-width="1.3" />
                        <rect x="2.2" y="9" width="4.8" height="4.8" rx="1.1" stroke="currentColor" stroke-width="1.3" />
                        <rect x="9" y="9" width="4.8" height="4.8" rx="1.1" stroke="currentColor" stroke-width="1.3" />
                      </svg>
                    </span>
                    <span class="nv-place-name">Dashboard</span>
                    <Show when={showDashboard()}>
                      <span class="nv-place-dot" aria-hidden="true" />
                    </Show>
                  </div>
                </button>
                <For each={places().known}>{(pl) => renderPlaceRow(pl, "places")}</For>
              </div>
              {renderPlaceGroup("Pinned", places().pins, "pinned")}
              {renderPlaceGroup("Servers", places().servers, "servers")}
              {renderPlaceGroup("Cloud", places().cloud, "cloud")}
              {renderPlaceGroup("Drives", places().drives, "drives")}
            </div>

            <footer class="nv-side-foot">
              <Show when={primaryDrive()}>
                {(drv) => {
                  const total = () => drv().capacity_total ?? 0;
                  const free = () => drv().capacity_free ?? 0;
                  const pct = () =>
                    total() > 0 ? Math.min(100, Math.round(((total() - free()) / total()) * 100)) : 0;
                  return (
                    <div class="nv-foot-card" title={drv().path}>
                      <div class="nv-foot-disk-row">
                        <span class="nv-foot-disk-name">{drv().name}</span>
                        <span>{pct()}%</span>
                      </div>
                      <div class="nv-cap-track">
                        <div class="nv-cap-fill" style={{ width: `${pct()}%` }} />
                      </div>
                      <div class="nv-foot-disk-sub">
                        {formatBytes(free())} free of {formatBytes(total())}
                      </div>
                    </div>
                  );
                }}
              </Show>
              <button
                type="button"
                class="nv-theme-btn"
                title="Cycle Neutron theme"
                onClick={cycleNeutronTheme}
              >
                <span class="nv-theme-dot" aria-hidden="true" />
                <span>{currentThemeLabel()}</span>
              </button>
            </footer>
          </aside>
        </Show>

        {/* Left Quick Action Rail (between sidebar and main pane) */}
        <aside class="nv-rail" aria-label="Quick actions">
          <button
            type="button"
            class="nv-rail-btn"
            disabled={showDashboard() || selected().size === 0}
            title="Copy selected (⌘C)"
            onClick={() => performCopy()}
          >
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <rect width="14" height="14" x="8" y="8" rx="2" ry="2" />
              <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
            </svg>
            <span>Copy</span>
          </button>

          <button
            type="button"
            class="nv-rail-btn"
            disabled={showDashboard() || selected().size === 0}
            title="Cut selected (⌘X)"
            onClick={() => performCut()}
          >
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <circle cx="6" cy="6" r="3" />
              <path d="M8.12 8.12 12 12" />
              <path d="M20 4 8.12 15.88" />
              <circle cx="6" cy="18" r="3" />
              <path d="M14.8 14.8 20 20" />
            </svg>
            <span>Cut</span>
          </button>

          <button
            type="button"
            class="nv-rail-btn"
            disabled={showDashboard() || !clipboard() || !isLocal()}
            title="Paste clipboard (⌘V)"
            onClick={() => void performPaste()}
          >
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M11 14h10" />
              <path d="M16 4h2a2 2 0 0 1 2 2v1.344" />
              <path d="m17 18 4-4-4-4" />
              <path d="M8 4H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 1.793-1.113" />
              <rect x="8" y="2" width="8" height="4" rx="1" />
            </svg>
            <span>Paste</span>
          </button>

          <div class="nv-rail-sep" />

          <button
            type="button"
            class="nv-rail-btn"
            disabled={showDashboard() || !primarySelected()}
            title={selected().size >= 2 && isLocal() ? "Batch Rename" : "Rename (F2)"}
            onClick={() => {
              if (selected().size >= 2 && isLocal()) {
                setBatchOpen(true);
                return;
              }
              const target = primarySelected();
              if (target) {
                setPromptState({
                  mode: "rename",
                  label: "Rename",
                  value: target.name,
                  targetPath: target.path,
                });
              }
            }}
          >
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M12 20h9" />
              <path d="M16.376 3.622a1 1 0 0 1 3.002 3.002L7.368 18.635a2 2 0 0 1-.855.506l-2.872.838a.5.5 0 0 1-.62-.62l.838-2.872a2 2 0 0 1 .506-.854z" />
              <path d="m15 5 3 3" />
            </svg>
            <span>Rename</span>
          </button>

          <button
            type="button"
            class="nv-rail-btn danger"
            disabled={showDashboard() || selected().size === 0 || !isLocal()}
            title="Move to Trash (⌘⌫)"
            onClick={() => void performTrash([...selected()])}
          >
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M3 6h18" />
              <path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" />
              <path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" />
              <line x1="10" x2="10" y1="11" y2="17" />
              <line x1="14" x2="14" y1="11" y2="17" />
            </svg>
            <span>Trash</span>
          </button>

          <button
            type="button"
            class="nv-rail-btn"
            disabled={showDashboard() || currentScheme() === "archive"}
            title="New Folder"
            onClick={() => setPromptState({ mode: "mkdir", label: "New Folder", value: "" })}
          >
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M12 10v6" />
              <path d="M9 13h6" />
              <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
            </svg>
            <span>Folder</span>
          </button>

          <div class="nv-rail-sep" />

          <button
            type="button"
            class="nv-rail-btn"
            disabled={showDashboard() || !isLocal() || primarySelected()?.kind !== "archive"}
            title="Extract Archive"
            onClick={() => {
              const target = primarySelected();
              if (!target || target.kind !== "archive") return;
              void neutronArchiveExtract(target.path)
                .then((r) => {
                  setStatusNote(`Extracted ${r.files} file(s)`);
                  return refreshCurrent();
                })
                .catch((e) => setErr(String(e)));
            }}
          >
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M12 22v-9" />
              <path d="M15.17 2.21a1.67 1.67 0 0 1 1.63 0L21 4.57a1.93 1.93 0 0 1 0 3.36L8.82 14.79a1.655 1.655 0 0 1-1.64 0L3 12.43a1.93 1.93 0 0 1 0-3.36z" />
              <path d="M20 13v3.87a2.06 2.06 0 0 1-1.11 1.83l-6 3.08a1.93 1.93 0 0 1-1.78 0l-6-3.08A2.06 2.06 0 0 1 4 16.87V13" />
              <path d="M21 12.43a1.93 1.93 0 0 0 0-3.36L8.83 2.2a1.64 1.64 0 0 0-1.63 0L3 4.57a1.93 1.93 0 0 0 0 3.36l12.18 6.86a1.636 1.636 0 0 0 1.63 0z" />
            </svg>
            <span>Extract</span>
          </button>

          <button
            type="button"
            class="nv-rail-btn"
            disabled={showDashboard() || selected().size === 0 || !isLocal()}
            title="Convert file format (Image / Data / Video / Audio / Archive)"
            onClick={() => void openTransformStudio("convert")}
          >
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M16 3h5v5" />
              <path d="M21 3 9 15" />
              <path d="M8 21H3v-5" />
              <path d="m3 21 6-6" />
            </svg>
            <span>Convert</span>
          </button>

          <button
            type="button"
            class="nv-rail-btn"
            disabled={showDashboard() || selected().size === 0 || !isLocal()}
            title="Compress & shrink file size"
            onClick={() => void openTransformStudio("compress")}
          >
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M4 14h6v6" />
              <path d="m3 21 7-7" />
              <path d="M20 10h-6V4" />
              <path d="m21 3-7 7" />
            </svg>
            <span>Shrink</span>
          </button>

          <button
            type="button"
            class="nv-rail-btn"
            disabled={showDashboard() || selected().size === 0 || !isLocal()}
            title="Compress selected (.zip)"
            onClick={() => {
              const paths = [...selected()];
              if (!paths.length) return;
              void neutronArchiveCreate(paths)
                .then((r) => {
                  setStatusNote(`Created ${r.destination}`);
                  return refreshCurrent();
                })
                .catch((e) => setErr(String(e)));
            }}
          >
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M10 12v-1" />
              <path d="M10 18v-2" />
              <path d="M10 7V6" />
              <path d="M14 2v4a2 2 0 0 0 2 2h4" />
              <path d="M15.5 22H18a2 2 0 0 0 2-2V7l-5-5H6a2 2 0 0 0-2 2v16a2 2 0 0 0 .274 1.01" />
              <circle cx="10" cy="20" r="2" />
            </svg>
            <span>Zip</span>
          </button>
        </aside>

        <div class="nv-pane-col">
          {/* Minimal pane-embedded toolbar (`header.rs`) */}
          <header classList={{ "nv-bar": true, dash: showDashboard() }}>
            <div class="nv-nav-group">
              <button
                type="button"
                class="nv-icon-btn"
                disabled={!backStack().length}
                title="Back (⌘[)"
                onClick={goBack}
              >
                ←
              </button>
              <button
                type="button"
                class="nv-icon-btn"
                disabled={!fwdStack().length}
                title="Forward (⌘])"
                onClick={goForward}
              >
                →
              </button>
              <button
                type="button"
                class="nv-icon-btn"
                disabled={!listing()?.parent}
                title="Up (⌘↑)"
                onClick={goUp}
              >
                ↑
              </button>
            </div>

            <Show
              when={editingPath()}
              fallback={
                <div
                  classList={{ "nv-crumbs": true, dash: showDashboard() }}
                  onDblClick={() => {
                    setPathDraft(currentLocation());
                    setEditingPath(true);
                  }}
                >
                  <Show
                    when={!showDashboard()}
                    fallback={<span class="nv-crumb current">Dashboard</span>}
                  >
                    <For each={breadcrumbs()}>
                      {(c, i) => (
                        <>
                          <Show when={i() > 0}>
                            <span class="nv-crumb-sep">›</span>
                          </Show>
                          <button
                            type="button"
                            classList={{
                              "nv-crumb": true,
                              current: i() === breadcrumbs().length - 1,
                              "nv-drop-target": dropTarget() === c.path,
                            }}
                            onClick={() => navigate(c.path, true)}
                            onDragOver={(e) => {
                              if (isLocalPath(c.path)) handleDragOver(c.path, e);
                            }}
                            onDragLeave={(e) => handleDragLeave(c.path, e)}
                            onDrop={(e) => {
                              if (isLocalPath(c.path)) void handleDrop(c.path, e);
                            }}
                          >
                            {c.label}
                          </button>
                        </>
                      )}
                    </For>
                  </Show>
                </div>
              }
            >
              <input
                class="nv-path-input"
                value={pathDraft()}
                autofocus
                onInput={(e) => setPathDraft(e.currentTarget.value)}
                onBlur={() => setEditingPath(false)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    navigate(pathDraft(), true);
                  }
                }}
              />
            </Show>

            <Show when={!showDashboard()}>
              <div class="nv-filter-wrap">
                <input
                  ref={filterInputEl}
                  class="nv-filter-input"
                  placeholder="Filter…"
                  value={filter()}
                  onInput={(e) => setFilter(e.currentTarget.value)}
                />
              </div>

              <Show when={selectedList().length >= 2 && isLocal()}>
                <button
                  type="button"
                  class="nv-chip-btn"
                  title="Batch rename selected items"
                  onClick={() => setBatchOpen(true)}
                >
                  Batch Rename ({selectedList().length})
                </button>
              </Show>

              <Show when={isLocal()}>
                <button
                  type="button"
                  class="nv-chip-btn"
                  title="Open current directory in Tachyon terminal"
                  onClick={() => openInTachyon(currentLocation())}
                >
                  Tachyon
                </button>
              </Show>

              <Show when={currentScheme() !== "archive"}>
                <button
                  type="button"
                  classList={{ "nv-chip-btn": true, active: lensOpen() }}
                  title="Inspect folder disk usage (Storage Lens)"
                  onClick={() => {
                    if (lensOpen()) closeStorageLens();
                    else void openStorageLens(currentLocation(), { resetHistory: true });
                  }}
                >
                  Lens
                </button>
              </Show>

              <div class="nv-seg" role="group" aria-label="View mode">
                <button
                  type="button"
                  classList={{ "nv-seg-btn": true, active: viewMode() === "list" }}
                  onClick={() => switchView("list")}
                >
                  List
                </button>
                <button
                  type="button"
                  classList={{ "nv-seg-btn": true, active: viewMode() === "miller" }}
                  onClick={() => switchView("miller")}
                >
                  Cols
                </button>
                <button
                  type="button"
                  classList={{ "nv-seg-btn": true, active: viewMode() === "grid" }}
                  onClick={() => switchView("grid")}
                >
                  Grid
                </button>
              </div>

              <button
                type="button"
                class="nv-icon-btn"
                classList={{ active: isCurrentPinned() }}
                title={isCurrentPinned() ? "Unpin location" : "Pin location"}
                onClick={() => void handlePinCurrent()}
              >
                ★
              </button>
              <button
                type="button"
                class="nv-icon-btn"
                classList={{ active: showHidden() }}
                title="Toggle hidden files (⌘.)"
                onClick={toggleHidden}
              >
                ◌
              </button>
            </Show>

            <button
              type="button"
              class="nv-icon-btn"
              classList={{ active: showSidebar() }}
              title="Toggle sidebar"
              onClick={toggleSidebar}
            >
              ◧
            </button>
            <button
              type="button"
              class="nv-icon-btn"
              classList={{ active: showInspector() }}
              title="Toggle Inspector (Space)"
              onClick={toggleInspector}
            >
              ◨
            </button>
          </header>

          <div class="nv-pane-content">
            <main class="nv-main">
              <Show when={!showDashboard() && !lensOpen()}>
                <div class="nv-pane-title-row">
                  <div class="nv-pane-title-left">
                    <h1 class="nv-pane-title">{breadcrumbs().at(-1)?.label ?? "/"}</h1>
                    <Show when={vcs()}>
                      {(v) => (
                        <div class="nv-vcs-strip">
                          <Show when={v().branch}>
                            <span class="nv-vcs-pill branch">⎇ {v().branch}</span>
                          </Show>
                          <Show when={v().ahead > 0 || v().behind > 0}>
                            <span class="nv-vcs-pill">
                              {v().ahead > 0 ? `↑${v().ahead}` : ""}
                              {v().ahead > 0 && v().behind > 0 ? " " : ""}
                              {v().behind > 0 ? `↓${v().behind}` : ""}
                            </span>
                          </Show>
                          <Show when={v().dirty_count > 0}>
                            <span class="nv-vcs-pill dirty">{v().dirty_count} dirty</span>
                          </Show>
                          <Show when={v().ntr}>
                            {(ntr) => (
                              <span
                                class={`nv-vcs-pill ntr-${ntr().ci_state ?? "unknown"}`}
                                title={`Neutrino ${ntr().slug}`}
                              >
                                {ntr().slug}
                                {ntr().ci_state ? ` · ${ntr().ci_state}` : ""}
                                {ntr().open_prs > 0 ? ` · ${ntr().open_prs} PR` : ""}
                                {ntr().mirror_ok === false ? " · mirror!" : ""}
                              </span>
                            )}
                          </Show>
                        </div>
                      )}
                    </Show>
                  </div>
                  <span class="nv-pane-count">{entries().length} items</span>
                </div>
              </Show>
          <Show
            when={!showDashboard()}
            fallback={
              <div class="nv-dash">
                <div class="nv-dash-head">
                  <div>
                    <h2 class="nv-dash-title">{greetingText()}</h2>
                    <p class="nv-dash-sub">
                      Everything on this Mac, and everywhere you have connected.
                    </p>
                  </div>
                </div>

                {/* Primary Local Storage Hero Card */}
                <Show when={primaryDrive()}>
                  {(drv) => {
                    const total = () => drv().capacity_total ?? 0;
                    const free = () => drv().capacity_free ?? 0;
                    const used = () => Math.max(0, total() - free());
                    const pct = () =>
                      total() > 0 ? Math.min(100, Math.round((used() / total()) * 100)) : 0;
                    return (
                      <button
                        class="nv-dash-hero"
                        title={drv().path}
                        onClick={() => navigate(drv().path, true)}
                      >
                        <div class="nv-dash-hero-left">
                          <span class="nv-dash-hero-label">{drv().name}</span>
                          <div class="nv-dash-hero-stat">
                            <span class="nv-dash-hero-big">{formatBytes(free())}</span>
                            <span class="nv-dash-hero-of">free of {formatBytes(total())}</span>
                          </div>
                        </div>
                        <div class="nv-dash-hero-right">
                          <div class="nv-dash-bar lg">
                            <div class="nv-dash-bar-fill" style={{ width: `${pct()}%` }} />
                          </div>
                          <div class="nv-dash-hero-legend">
                            <span>
                              <i class="nv-dot used" />
                              {formatBytes(used())} used
                            </span>
                            <span>
                              <i class="nv-dot free" />
                              {formatBytes(free())} free
                            </span>
                            <span
                              role="button"
                              tabIndex={0}
                              class="nv-dash-inspect-pill"
                              title={`Inspect storage usage for ${drv().path}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                void openStorageLens(drv().path, { resetHistory: true });
                              }}
                              onKeyDown={(e) => {
                                if (e.key === "Enter" || e.key === " ") {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  void openStorageLens(drv().path, { resetHistory: true });
                                }
                              }}
                            >
                              Inspect
                            </span>
                          </div>
                        </div>
                      </button>
                    );
                  }}
                </Show>

                {/* Remote Machine Storage Groups */}
                <For each={remoteStorage()}>
                  {(grp) => (
                    <section class="nv-dash-section">
                      <div class="nv-dash-sec-head">{grp.label} · STORAGE</div>
                      <div class="nv-dash-storage-grid">
                        <For each={grp.volumes}>
                          {(vol) => {
                            const used = Math.max(0, vol.total - vol.free);
                            const pct =
                              vol.total > 0
                                ? Math.min(100, Math.round((used / vol.total) * 100))
                                : 0;
                            return (
                              <button
                                class="nv-dash-card storage"
                                title={`remote://${grp.site_id}${vol.path}`}
                                onClick={() => navigate(`remote://${grp.site_id}${vol.path}`, true)}
                              >
                                <div class="nv-dash-storage-top">
                                  <div class="nv-dash-icon-box drive">
                                    <DriveGlyph />
                                  </div>
                                  <div class="nv-dash-storage-info">
                                    <div class="nv-dash-card-name">{vol.name}</div>
                                    <div class="nv-dash-card-sub">
                                      {formatBytes(vol.free)} free of {formatBytes(vol.total)} ·{" "}
                                      {formatBytes(used)} used
                                    </div>
                                  </div>
                                  <span class="nv-dash-badge">{pct}%</span>
                                  <span
                                    role="button"
                                    tabIndex={0}
                                    class="nv-dash-inspect-pill"
                                    title={`Inspect storage on ${grp.label}`}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      void openStorageLens(`remote://${grp.site_id}${vol.path}`, {
                                        resetHistory: true,
                                      });
                                    }}
                                    onKeyDown={(e) => {
                                      if (e.key === "Enter" || e.key === " ") {
                                        e.preventDefault();
                                        e.stopPropagation();
                                        void openStorageLens(`remote://${grp.site_id}${vol.path}`, {
                                          resetHistory: true,
                                        });
                                      }
                                    }}
                                  >
                                    Inspect
                                  </span>
                                </div>
                                <div class="nv-dash-bar">
                                  <div class="nv-dash-bar-fill" style={{ width: `${pct}%` }} />
                                </div>
                              </button>
                            );
                          }}
                        </For>
                      </div>
                    </section>
                  )}
                </For>

                {/* Quick Access Known Folders */}
                <Show when={places().known.length > 0}>
                  <section class="nv-dash-section">
                    <div class="nv-dash-sec-head">QUICK ACCESS</div>
                    <div class="nv-dash-qa-grid">
                      <For each={places().known}>
                        {(pl) => (
                          <button
                            class="nv-dash-qa-card"
                            title={pl.path}
                            onClick={() => navigate(pl.path, true)}
                          >
                            <div class="nv-dash-icon-box accent">
                              <QuickAccessIcon name={pl.name} />
                            </div>
                            <div class="nv-dash-qa-meta">
                              <div class="nv-dash-card-name">{pl.name}</div>
                              <div class="nv-dash-card-sub">
                                {shortenHomePath(pl.path, homeDirPath())}
                              </div>
                            </div>
                          </button>
                        )}
                      </For>
                    </div>
                  </section>
                </Show>

                {/* Recent Files */}
                <section class="nv-dash-section">
                  <div class="nv-dash-sec-head">RECENT FILES</div>
                  <Show
                    when={recentFiles().length > 0}
                    fallback={<div class="nv-dash-empty">No recent files recorded yet</div>}
                  >
                    <div class="nv-dash-recent-grid">
                      <For each={recentFiles().slice(0, 8)}>
                        {(rf) => {
                          const tone = recentKindTone(rf.ext);
                          return (
                            <button
                              class="nv-dash-recent-card"
                              classList={{ missing: !rf.exists }}
                              title={rf.path}
                              onClick={() => {
                                if (!rf.exists) {
                                  setStatusNote("File is no longer on disk");
                                  return;
                                }
                                void neutronOpen(rf.path).catch((e) => setErr(String(e)));
                              }}
                            >
                              <div class="nv-dash-recent-top">
                                <div class={`nv-dash-icon-box tone-${tone}`}>
                                  <Show
                                    when={tone === "media"}
                                    fallback={
                                      <Show
                                        when={tone === "code"}
                                        fallback={
                                          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                                            <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8l-5-5Z" />
                                            <path d="M14 3v5h5M9 13h6M9 17h4" />
                                          </svg>
                                        }
                                      >
                                        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                                          <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8l-5-5Z" />
                                          <path d="m10.5 13-2 2 2 2M13.5 13l2 2-2 2" />
                                        </svg>
                                      </Show>
                                    }
                                  >
                                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                                      <rect x="3" y="4" width="18" height="16" rx="2" />
                                      <circle cx="8.5" cy="9.5" r="1.5" />
                                      <path d="m21 15-4.5-4.5L7 20" />
                                    </svg>
                                  </Show>
                                </div>
                                <Show when={rf.parent}>
                                  <span
                                    class="nv-dash-reveal-pill"
                                    title={`Open ${rf.parent}`}
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      void loadDirectory(rf.parent, {
                                        pushHistory: true,
                                        focusPath: rf.path,
                                      });
                                    }}
                                  >
                                    Show
                                  </span>
                                </Show>
                              </div>
                              <div class="nv-dash-card-name">{rf.name}</div>
                              <div class="nv-dash-card-sub">
                                {parentFolderName(rf.parent)}
                                {rf.at_ms ? ` · ${formatDate(rf.at_ms)}` : ""}
                              </div>
                            </button>
                          );
                        }}
                      </For>
                    </div>
                  </Show>
                </section>

                {/* Drives and Servers */}
                <Show
                  when={
                    places().drives.length > 0 ||
                    places().cloud.length > 0 ||
                    places().servers.length > 0
                  }
                >
                  <section class="nv-dash-section">
                    <div class="nv-dash-sec-head">DRIVES AND SERVERS</div>
                    <div class="nv-dash-ds-grid">
                      <For each={places().drives}>
                        {(drv) => {
                          const total = drv.capacity_total ?? 0;
                          const free = drv.capacity_free ?? 0;
                          const pct =
                            total > 0
                              ? Math.min(100, Math.round(((total - free) / total) * 100))
                              : 0;
                          return (
                            <button
                              class="nv-dash-ds-card"
                              title={drv.path}
                              onClick={() => navigate(drv.path, true)}
                            >
                              <div class="nv-dash-icon-box drive">
                                <DriveGlyph />
                              </div>
                              <div class="nv-dash-ds-meta">
                                <div class="nv-dash-ds-top">
                                  <span class="nv-dash-card-name">{drv.name}</span>
                                  <Show when={total > 0}>
                                    <span class="nv-dash-badge">{pct}%</span>
                                  </Show>
                                </div>
                                <Show
                                  when={total > 0}
                                  fallback={<span class="nv-dash-card-sub">Local drive</span>}
                                >
                                  <div class="nv-dash-bar">
                                    <div class="nv-dash-bar-fill" style={{ width: `${pct}%` }} />
                                  </div>
                                </Show>
                              </div>
                            </button>
                          );
                        }}
                      </For>

                      <For each={places().cloud}>
                        {(cld) => (
                          <button
                            class="nv-dash-ds-card"
                            title={cld.path}
                            onClick={() => navigate(cld.path, true)}
                          >
                            <div class="nv-dash-icon-box muted">
                              <CloudGlyph />
                            </div>
                            <div class="nv-dash-ds-meta">
                              <div class="nv-dash-card-name">{cld.name}</div>
                              <div class="nv-dash-card-sub">Cloud storage</div>
                            </div>
                          </button>
                        )}
                      </For>

                      <For each={places().servers}>
                        {(srv) => (
                          <button
                            class="nv-dash-ds-card"
                            title={srv.path}
                            onClick={() => navigate(srv.path, true)}
                          >
                            <div class="nv-dash-icon-box muted">
                              <ServerGlyph />
                            </div>
                            <div class="nv-dash-ds-meta">
                              <div class="nv-dash-card-name">{srv.name}</div>
                              <div class="nv-dash-card-sub">Server</div>
                            </div>
                          </button>
                        )}
                      </For>
                    </div>
                  </section>
                </Show>
              </div>
            }
          >
          <Show
            when={!lensOpen()}
            fallback={
              <div class="nv-lens">
                <div class="nv-lens-head">
                  <div class="nv-lens-title-col">
                    <span class="nv-lens-kicker">STORAGE LENS</span>
                    <div class="nv-lens-title">
                      {lensData()?.root ?? currentLocation()}
                    </div>
                  </div>
                  <div class="nv-lens-actions">
                    <button
                      type="button"
                      class="nv-chip-btn"
                      onClick={goLensUp}
                    >
                      ← Up
                    </button>
                    <button
                      type="button"
                      class="nv-chip-btn"
                      onClick={() => {
                        const root = lensData()?.root ?? currentLocation();
                        void openStorageLens(root);
                      }}
                    >
                      Rescan
                    </button>
                    <Show when={lensData()?.root}>
                      {(root) => (
                        <button
                          type="button"
                          class="nv-chip-btn"
                          onClick={() => navigate(root(), true)}
                        >
                          Open Folder
                        </button>
                      )}
                    </Show>
                    <button
                      type="button"
                      class="nv-chip-btn"
                      onClick={closeStorageLens}
                    >
                      Close
                    </button>
                  </div>
                </div>

                <Show
                  when={!lensLoading()}
                  fallback={
                    <div class="nv-empty">
                      <span>Scanning storage usage…</span>
                    </div>
                  }
                >
                  <Show when={lensData()}>
                    {(scan) => (
                      <Show
                        when={!scan().error}
                        fallback={
                          <div class="nv-empty">
                            <span class="nv-status-error">{scan().error}</span>
                          </div>
                        }
                      >
                        <div class="nv-lens-summary">
                          <span>
                            {scan().label} · {formatBytes(scan().total_bytes)} across{" "}
                            {scan().entries.length} item(s)
                          </span>
                        </div>
                        <div class="nv-lens-list">
                          <Show
                            when={scan().entries.length > 0}
                            fallback={<div class="nv-empty"><span>Empty folder</span></div>}
                          >
                            <For each={scan().entries}>
                              {(ent) => {
                                const maxBytes = () => scan().entries[0]?.size || 1;
                                const barPct = () =>
                                  ent.size > 0
                                    ? Math.max(2, Math.round((ent.size / maxBytes()) * 100))
                                    : 0;
                                const totalPct = () =>
                                  scan().total_bytes > 0
                                    ? ((ent.size / scan().total_bytes) * 100).toFixed(1)
                                    : "0.0";
                                const isRemoteEntry = () => ent.path.startsWith("remote://");
                                return (
                                  <div
                                    class="nv-lens-row"
                                    classList={{ clickable: ent.is_dir }}
                                    onClick={() => {
                                      if (ent.is_dir) {
                                        void openStorageLens(ent.path, { pushHistory: true });
                                      }
                                    }}
                                  >
                                    <div class="nv-lens-row-main">
                                      <div class="nv-lens-row-top">
                                        <span class="nv-lens-name-wrap">
                                          <EntryIcon kind={ent.is_dir ? "dir" : "file"} size={14} />
                                          <span class="nv-lens-name">{ent.name}</span>
                                          <Show when={ent.is_heavy_cache}>
                                            <span class="nv-lens-cache">cache</span>
                                          </Show>
                                        </span>
                                        <span class="nv-lens-size">
                                          {formatBytes(ent.size)} ({totalPct()}%)
                                        </span>
                                      </div>
                                      <div class="nv-lens-bar-track">
                                        <div
                                          class="nv-lens-bar-fill"
                                          classList={{ cache: ent.is_heavy_cache }}
                                          style={{ width: `${barPct()}%` }}
                                        />
                                      </div>
                                    </div>
                                    <div
                                      class="nv-lens-row-btns"
                                      onClick={(e) => e.stopPropagation()}
                                    >
                                      <Show when={ent.is_dir}>
                                        <button
                                          type="button"
                                          class="nv-chip-btn"
                                          onClick={() => navigate(ent.path, true)}
                                        >
                                          Open
                                        </button>
                                      </Show>
                                      <Show when={!isRemoteEntry()}>
                                        <button
                                          type="button"
                                          classList={{
                                            "nv-chip-btn": true,
                                            danger: lensConfirmTrash() === ent.path,
                                          }}
                                          onClick={() => void trashLensEntry(ent)}
                                        >
                                          {lensConfirmTrash() === ent.path ? "Confirm Trash" : "Trash"}
                                        </button>
                                      </Show>
                                    </div>
                                  </div>
                                );
                              }}
                            </For>
                          </Show>
                        </div>
                      </Show>
                    )}
                  </Show>
                </Show>
              </div>
            }
          >
          <Show when={promptState()}>
            {(ps) => (
              <div class="nv-inline-prompt">
                <span>{ps().label}:</span>
                <input
                  class="nv-inline-input"
                  value={ps().value}
                  autofocus
                  onInput={(e) =>
                    setPromptState((cur) => (cur ? { ...cur, value: e.currentTarget.value } : null))
                  }
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void submitPrompt(e.currentTarget.value);
                    }
                  }}
                />
                <button class="nv-chip-btn" onClick={() => void submitPrompt(ps().value)}>
                  Save
                </button>
                <button class="nv-chip-btn" onClick={() => setPromptState(null)}>
                  Cancel
                </button>
              </div>
            )}
          </Show>

          <Show when={viewMode() === "list"}>
            <div class="nv-cols-head">
              <button
                classList={{ "nv-col-btn": true, sorted: sortBy() === "name" }}
                onClick={() => toggleSort("name")}
              >
                Name {sortBy() === "name" ? (sortDir() === "asc" ? "↑" : "↓") : ""}
              </button>
              <button
                classList={{ "nv-col-btn": true, sorted: sortBy() === "modified" }}
                onClick={() => toggleSort("modified")}
              >
                Modified {sortBy() === "modified" ? (sortDir() === "asc" ? "↑" : "↓") : ""}
              </button>
              <button
                classList={{ "nv-col-btn right": true, sorted: sortBy() === "size" }}
                onClick={() => toggleSort("size")}
              >
                Size {sortBy() === "size" ? (sortDir() === "asc" ? "↑" : "↓") : ""}
              </button>
              <button
                classList={{ "nv-col-btn": true, sorted: sortBy() === "kind" }}
                onClick={() => toggleSort("kind")}
              >
                Kind {sortBy() === "kind" ? (sortDir() === "asc" ? "↑" : "↓") : ""}
              </button>
            </div>
          </Show>

          <Show
            when={!err()}
            fallback={
              <div class="nv-empty">
                <span class="nv-status-error">{err()}</span>
                <button class="nv-chip-btn" onClick={() => void refreshCurrent()}>
                  Retry
                </button>
              </div>
            }
          >
            <Show when={viewMode() === "miller"} fallback={
              <div
                ref={(el) => {
                  scrollEl = el;
                  queueMicrotask(() => el && setViewportH(el.clientHeight || 540));
                }}
                classList={{
                  "nv-scroll": true,
                  "nv-drop-target": dropTarget() === currentLocation(),
                }}
                onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
                onDragOver={(e) => {
                  if (isLocal()) handleDragOver(currentLocation(), e);
                }}
                onDragLeave={(e) => handleDragLeave(currentLocation(), e)}
                onDrop={(e) => {
                  if (isLocal()) void handleDrop(currentLocation(), e);
                }}
              >
                <Show
                  when={entries().length > 0 || loading()}
                  fallback={
                    <div class="nv-empty">
                      <span>{filter() ? "No matching entries" : "Empty folder"}</span>
                    </div>
                  }
                >
                  <Show
                    when={viewMode() === "list"}
                    fallback={
                      <div class="nv-grid">
                        <For each={entries()}>
                          {(entry, idx) => (
                            <div
                              classList={{
                                "nv-tile": true,
                                selected: selected().has(entry.path),
                                "nv-dragging": dragPaths().includes(entry.path),
                                "nv-drop-target":
                                  entry.kind === "dir" && dropTarget() === entry.path,
                              }}
                              draggable={isLocal()}
                              onDragStart={(e) => startDrag(entry, e)}
                              onDragEnd={clearDrag}
                              onDragOver={(e) => {
                                if (entry.kind === "dir") handleDragOver(entry.path, e);
                              }}
                              onDragLeave={(e) => handleDragLeave(entry.path, e)}
                              onDrop={(e) => {
                                if (entry.kind === "dir") void handleDrop(entry.path, e);
                              }}
                              onClick={(e) => selectEntry(entry, idx(), e)}
                              onDblClick={() => openEntry(entry)}
                              onContextMenu={(e) => {
                                e.preventDefault();
                                e.stopPropagation();
                                if (!selected().has(entry.path)) selectEntry(entry, idx());
                                setMenu({ x: e.clientX, y: e.clientY, entry });
                              }}
                            >
                              <EntryIcon kind={entry.kind} size={28} />
                              <span class="nv-tile-name">{entry.name}</span>
                              <VcsEntryBadge code={vcs()?.entries[entry.name]} />
                            </div>
                          )}
                        </For>
                      </div>
                    }
                  >
                    <div
                      class="nv-spacer"
                      style={{ height: `${virtualRange().total * ROW_H}px` }}
                    >
                      <For each={visibleRows()}>
                        {(item) => (
                          <div
                            classList={{
                              "nv-row": true,
                              dir: item.entry.kind === "dir",
                              selected: selected().has(item.entry.path),
                              "hidden-entry": item.entry.hidden,
                              "nv-dragging": dragPaths().includes(item.entry.path),
                              "nv-drop-target":
                                item.entry.kind === "dir" && dropTarget() === item.entry.path,
                            }}
                            style={{ top: `${item.index * ROW_H}px` }}
                            draggable={isLocal()}
                            onDragStart={(e) => startDrag(item.entry, e)}
                            onDragEnd={clearDrag}
                            onDragOver={(e) => {
                              if (item.entry.kind === "dir") handleDragOver(item.entry.path, e);
                            }}
                            onDragLeave={(e) => handleDragLeave(item.entry.path, e)}
                            onDrop={(e) => {
                              if (item.entry.kind === "dir") void handleDrop(item.entry.path, e);
                            }}
                            onClick={(e) => selectEntry(item.entry, item.index, e)}
                            onDblClick={() => openEntry(item.entry)}
                            onContextMenu={(e) => {
                              e.preventDefault();
                              e.stopPropagation();
                              if (!selected().has(item.entry.path)) {
                                selectEntry(item.entry, item.index);
                              }
                              setMenu({ x: e.clientX, y: e.clientY, entry: item.entry });
                            }}
                          >
                            <div class="nv-cell-name">
                              <EntryIcon kind={item.entry.kind} />
                              <span class="nv-name-text">{item.entry.name}</span>
                              <VcsEntryBadge code={vcs()?.entries[item.entry.name]} />
                              <Show when={item.entry.tag_mask > 0}>
                                <span class="nv-tags">
                                  <For each={FINDER_TAG_COLORS}>
                                    {(c) => (
                                      <Show when={hasTagColor(item.entry.tag_mask, c.bit)}>
                                        <span
                                          class="nv-tag-dot"
                                          style={{ background: c.hex }}
                                          title={c.name}
                                        />
                                      </Show>
                                    )}
                                  </For>
                                </span>
                              </Show>
                            </div>
                            <span class="nv-cell-muted">{formatDate(item.entry.modified_ms)}</span>
                            <span class="nv-cell-muted right">
                              {item.entry.kind === "dir" ? "—" : formatBytes(item.entry.size)}
                            </span>
                            <span class="nv-cell-muted">{item.entry.kind_label}</span>
                          </div>
                        )}
                      </For>
                    </div>
                  </Show>
                </Show>
              </div>
            }>
              <div ref={millerEl} class="nv-miller">
                <For each={millerCols()}>
                  {(col) => (
                    <div
                      classList={{
                        "nv-miller-col": true,
                        "nv-drop-target": dropTarget() === col.path,
                      }}
                      onDragOver={(e) => {
                        if (isLocalPath(col.path)) handleDragOver(col.path, e);
                      }}
                      onDragLeave={(e) => handleDragLeave(col.path, e)}
                      onDrop={(e) => {
                        if (isLocalPath(col.path)) void handleDrop(col.path, e);
                      }}
                    >
                      <For each={col.entries}>
                        {(entry) => (
                          <div
                            classList={{
                              "nv-miller-item": true,
                              active:
                                currentLocation() === entry.path ||
                                currentLocation().startsWith(entry.path + "/") ||
                                selected().has(entry.path),
                              "nv-dragging": dragPaths().includes(entry.path),
                              "nv-drop-target":
                                entry.kind === "dir" && dropTarget() === entry.path,
                            }}
                            draggable={isLocalPath(entry.path)}
                            onDragStart={(e) => startDrag(entry, e)}
                            onDragEnd={clearDrag}
                            onDragOver={(e) => {
                              if (entry.kind === "dir") handleDragOver(entry.path, e);
                            }}
                            onDragLeave={(e) => handleDragLeave(entry.path, e)}
                            onDrop={(e) => {
                              if (entry.kind === "dir") void handleDrop(entry.path, e);
                            }}
                            onClick={() => {
                              rootEl?.focus({ preventScroll: true });
                              if (entry.kind === "dir") navigate(entry.path, true);
                              else {
                                setSelected(new Set([entry.path]));
                                setCursorPath(entry.path);
                              }
                            }}
                            onDblClick={() => openEntry(entry)}
                          >
                            <EntryIcon kind={entry.kind} />
                            <span class="nv-miller-name">{entry.name}</span>
                            <Show when={entry.kind === "dir"}>
                              <span style={{ color: "#5b6172", "font-size": "10px" }}>›</span>
                            </Show>
                          </div>
                        )}
                      </For>
                    </div>
                  )}
                </For>
              </div>
            </Show>
          </Show>
          </Show>
          </Show>
        </main>

        <Show when={showInspector() && !showDashboard()}>
          <aside class="nv-inspector">
            <div class="nv-insp-head">
              <div class="nv-insp-title">
                {primarySelected()?.name ?? breadcrumbs().at(-1)?.label ?? "Folder"}
              </div>
              <div class="nv-insp-sub">
                {primarySelected()?.kind_label ?? currentScheme().toUpperCase()}
              </div>
            </div>

            <Show when={preview()}>
              {(pv) => (
                <>
                  <Show when={pv().kind === "image" && pv().data_url}>
                    <div class="nv-preview-box">
                      <img src={pv().data_url!} alt={primarySelected()?.name ?? "Preview"} />
                    </div>
                  </Show>

                  <Show when={pv().kind === "text" && pv().text !== null}>
                    <Show when={pv().language || pv().format}>
                      <div class="nv-pv-head">
                        <span class="nv-pv-lang">{pv().language ?? pv().format}</span>
                        <Show when={pv().format === "markdown"}>
                          <button
                            type="button"
                            class="nv-pv-toggle"
                            onClick={() => setMdRaw((v) => !v)}
                          >
                            {mdRaw() ? "Rendered" : "Raw"}
                          </button>
                        </Show>
                      </div>
                    </Show>
                    <div class="nv-preview-box rich">
                      <Show
                        when={!(pv().format === "markdown" && !mdRaw())}
                        fallback={
                          <div class="nv-md-view">
                            <For each={parseMarkdownBlocks(pv().text!)}>
                              {(blk) => {
                                if (blk.type === "heading") {
                                  return (
                                    <div class={`nv-md-h nv-md-h${Math.min(blk.level, 3)}`}>
                                      <MdInlineText text={blk.text} />
                                    </div>
                                  );
                                }
                                if (blk.type === "code") {
                                  return (
                                    <pre class="nv-md-code">{blk.code}</pre>
                                  );
                                }
                                if (blk.type === "bullet") {
                                  return (
                                    <div
                                      class="nv-md-bullet"
                                      style={{ "padding-left": `${blk.indent * 10 + 10}px` }}
                                    >
                                      <MdInlineText text={blk.text} />
                                    </div>
                                  );
                                }
                                if (blk.type === "quote") {
                                  return (
                                    <blockquote class="nv-md-quote">
                                      <MdInlineText text={blk.text} />
                                    </blockquote>
                                  );
                                }
                                if (blk.type === "rule") {
                                  return <hr class="nv-md-rule" />;
                                }
                                return (
                                  <p class="nv-md-p">
                                    <MdInlineText text={blk.text} />
                                  </p>
                                );
                              }}
                            </For>
                          </div>
                        }
                      >
                        <Show
                          when={
                            pv().format === "csv" ||
                            pv().format === "tsv" ||
                            pv().format === "jsonl"
                          }
                          fallback={
                            <Show
                              when={pv().format === "json"}
                              fallback={
                                <Show
                                  when={pv().format === "code"}
                                  fallback={
                                    <pre
                                      classList={{
                                        "nv-preview-text": true,
                                        "nv-tensor-card":
                                          pv().format === "safetensors" ||
                                          pv().format === "gguf",
                                      }}
                                    >
                                      {pv().text}
                                    </pre>
                                  }
                                >
                                  <div class="nv-code-lines">
                                    <For each={pv().text!.split(/\r?\n/).slice(0, 220)}>
                                      {(line, i) => (
                                        <div class="nv-code-row">
                                          <span class="nv-code-ln">{i() + 1}</span>
                                          <span class="nv-code-txt">{line || " "}</span>
                                        </div>
                                      )}
                                    </For>
                                  </div>
                                </Show>
                              }
                            >
                              <pre class="nv-preview-text">
                                {prettyJsonPreview(pv().text!) ?? pv().text}
                              </pre>
                            </Show>
                          }
                        >
                          {(() => {
                            const tbl =
                              pv().format === "jsonl"
                                ? parseJsonlTable(pv().text!, 25)
                                : parseDelimitedTable(
                                    pv().text!,
                                    pv().format === "tsv" ? "\t" : ",",
                                    40,
                                  );
                            if (!tbl.columns.length) {
                              return <pre class="nv-preview-text">{pv().text}</pre>;
                            }
                            return (
                              <div class="nv-csv-wrap">
                                <table class="nv-csv-table">
                                  <thead>
                                    <tr>
                                      <For each={tbl.columns}>{(c) => <th>{c}</th>}</For>
                                    </tr>
                                  </thead>
                                  <tbody>
                                    <For each={tbl.rows}>
                                      {(row) => (
                                        <tr>
                                          <For each={row}>{(cell) => <td>{cell}</td>}</For>
                                        </tr>
                                      )}
                                    </For>
                                  </tbody>
                                </table>
                              </div>
                            );
                          })()}
                        </Show>
                      </Show>
                    </div>
                  </Show>

                  <div class="nv-meta-grid">
                    <span class="nv-meta-k">Size</span>
                    <span class="nv-meta-v">
                      {pv().kind === "dir"
                        ? `${pv().child_count ?? 0} items`
                        : formatBytes(pv().size)}
                    </span>
                    <span class="nv-meta-k">Modified</span>
                    <span class="nv-meta-v">{formatDate(pv().modified_ms)}</span>
                    <span class="nv-meta-k">Created</span>
                    <span class="nv-meta-v">{formatDate(pv().created_ms)}</span>
                    <span class="nv-meta-k">Path</span>
                    <span class="nv-meta-v">{primarySelected()?.path ?? currentLocation()}</span>
                  </div>

                  <Show when={isLocal() && primarySelected()}>
                    {(sel) => (
                      <div class="nv-side-group">
                        <div class="nv-side-head" style={{ padding: "4px 0" }}>
                          Finder Tags
                        </div>
                        <div class="nv-tag-picker">
                          <For each={FINDER_TAG_COLORS}>
                            {(c) => {
                              const active = () => hasTagColor(sel().tag_mask, c.bit);
                              return (
                                <button
                                  classList={{ "nv-tag-swatch": true, active: active() }}
                                  style={{ background: c.hex }}
                                  title={`${c.name} tag`}
                                  onClick={() =>
                                    void neutronTagToggle([sel().path], c.bit, !active()).then(() =>
                                      refreshCurrent(sel().path),
                                    )
                                  }
                                />
                              );
                            }}
                          </For>
                        </div>
                      </div>
                    )}
                  </Show>

                  <div class="nv-insp-actions">
                    <Show when={primarySelected()}>
                      {(sel) => (
                        <>
                          <button class="nv-chip-btn" onClick={() => openEntry(sel())}>
                            Open
                          </button>
                          <Show when={isLocal()}>
                            <button
                              class="nv-chip-btn"
                              onClick={() => void neutronReveal([sel().path])}
                            >
                              Reveal
                            </button>
                          </Show>
                          <Show when={sel().kind === "dir" && isLocal()}>
                            <button class="nv-chip-btn" onClick={() => openInTachyon(sel().path)}>
                              Open in Tachyon
                            </button>
                          </Show>
                          <Show when={sel().kind === "archive" && isLocal()}>
                            <button
                              class="nv-chip-btn"
                              onClick={() =>
                                void neutronArchiveExtract(sel().path).then((r) => {
                                  setStatusNote(`Extracted ${r.files} file(s)`);
                                  return refreshCurrent();
                                })
                              }
                            >
                              Extract
                            </button>
                          </Show>
                          <Show when={isLocal()}>
                            <button
                              class="nv-chip-btn"
                              onClick={() => void openTransformStudio("convert")}
                            >
                              Convert
                            </button>
                            <button
                              class="nv-chip-btn"
                              onClick={() => void openTransformStudio("compress")}
                            >
                              Shrink
                            </button>
                          </Show>
                        </>
                      )}
                    </Show>
                  </div>
                </>
              )}
            </Show>
          </aside>
        </Show>
      </div>

      {/* Bottom status bar */}
      <Show when={!showDashboard()}>
        <footer class="nv-status">
          <span>
            {entries().length} items
            {listing()?.hidden_count && !showHidden()
              ? ` (${listing()!.hidden_count} hidden)`
              : ""}
            {selected().size ? ` · ${selected().size} selected` : ""}
          </span>
          <span classList={{ "nv-status-error": !!err() }}>
            {statusNote() || (loading() ? "Loading…" : listing()?.display_path ?? "")}
          </span>
        </footer>
      </Show>
        </div>
      </div>

      {/* Context Menu */}
      <Show when={menu()}>
        {(m) => (
          <Portal>
            <div class="nv-menu-backdrop" onClick={() => setMenu(null)} />
            <div
              class="nv-menu"
              style={{
                left: `${Math.min(m().x, window.innerWidth - 220)}px`,
                top: `${Math.min(m().y, window.innerHeight - 280)}px`,
              }}
            >
              <Show when={m().entry}>
                {(ent) => (
                  <>
                    <button
                      class="nv-menu-item"
                      onClick={() => {
                        setMenu(null);
                        openEntry(ent());
                      }}
                    >
                      <span>Open</span>
                      <span class="nv-menu-key">↵</span>
                    </button>
                    <Show when={ent().kind === "dir" && isLocal()}>
                      <button
                        class="nv-menu-item"
                        onClick={() => {
                          setMenu(null);
                          openInTachyon(ent().path);
                        }}
                      >
                        <span>Open in Tachyon</span>
                      </button>
                    </Show>
                    <Show when={isLocal()}>
                      <button
                        class="nv-menu-item"
                        onClick={() => {
                          setMenu(null);
                          void neutronReveal([ent().path]);
                        }}
                      >
                        <span>Reveal in Finder</span>
                      </button>
                    </Show>
                    <div class="nv-menu-sep" />
                    <button
                      class="nv-menu-item"
                      onClick={() => {
                        setMenu(null);
                        performCopy();
                      }}
                    >
                      <span>Copy</span>
                      <span class="nv-menu-key">⌘C</span>
                    </button>
                    <button
                      class="nv-menu-item"
                      onClick={() => {
                        setMenu(null);
                        performCut();
                      }}
                    >
                      <span>Cut</span>
                      <span class="nv-menu-key">⌘X</span>
                    </button>
                    <button
                      class="nv-menu-item"
                      onClick={() => {
                        setMenu(null);
                        setPromptState({
                          mode: "rename",
                          label: "Rename",
                          value: ent().name,
                          targetPath: ent().path,
                        });
                      }}
                    >
                      <span>Rename</span>
                      <span class="nv-menu-key">F2</span>
                    </button>
                    <Show when={selected().size >= 2 && isLocal()}>
                      <button
                        class="nv-menu-item"
                        onClick={() => {
                          setMenu(null);
                          setBatchOpen(true);
                        }}
                      >
                        <span>Batch Rename…</span>
                      </button>
                    </Show>
                    <Show when={isLocal()}>
                      <button
                        class="nv-menu-item"
                        onClick={() => void openTransformStudio("convert")}
                      >
                        <span>Convert Type…</span>
                      </button>
                      <button
                        class="nv-menu-item"
                        onClick={() => void openTransformStudio("compress")}
                      >
                        <span>Compress / Shrink…</span>
                      </button>
                      <button
                        class="nv-menu-item"
                        onClick={() => {
                          setMenu(null);
                          void neutronArchiveCreate([...selected()]).then((r) => {
                            setStatusNote(`Created ${r.destination}`);
                            return refreshCurrent();
                          });
                        }}
                      >
                        <span>Quick Zip (.zip)</span>
                      </button>
                    </Show>
                    <Show when={ent().kind === "archive" && isLocal()}>
                      <button
                        class="nv-menu-item"
                        onClick={() => {
                          setMenu(null);
                          void neutronArchiveExtract(ent().path).then((r) => {
                            setStatusNote(`Extracted ${r.files} file(s)`);
                            return refreshCurrent();
                          });
                        }}
                      >
                        <span>Extract Archive</span>
                      </button>
                    </Show>
                    <div class="nv-menu-sep" />
                    <Show when={isLocal()}>
                      <button
                        class="nv-menu-item danger"
                        onClick={() => {
                          setMenu(null);
                          void performTrash([...selected()]);
                        }}
                      >
                        <span>Move to Trash</span>
                        <span class="nv-menu-key">⌘⌫</span>
                      </button>
                    </Show>
                    <button
                      class="nv-menu-item danger"
                      onClick={() => {
                        setMenu(null);
                        setConfirmDelete([...selected()]);
                      }}
                    >
                      <span>Delete Permanently</span>
                      <span class="nv-menu-key">⇧⌘⌫</span>
                    </button>
                  </>
                )}
              </Show>

              <Show when={!m().entry}>
                <button
                  class="nv-menu-item"
                  onClick={() => {
                    setMenu(null);
                    setPromptState({ mode: "mkdir", label: "New Folder", value: "" });
                  }}
                >
                  <span>New Folder</span>
                </button>
                <Show when={isLocal()}>
                  <button
                    class="nv-menu-item"
                    onClick={() => {
                      setMenu(null);
                      setPromptState({ mode: "file", label: "New File", value: "" });
                    }}
                  >
                    <span>New File</span>
                  </button>
                </Show>
                <Show when={clipboard()}>
                  <button
                    class="nv-menu-item"
                    onClick={() => {
                      setMenu(null);
                      void performPaste();
                    }}
                  >
                    <span>Paste</span>
                    <span class="nv-menu-key">⌘V</span>
                  </button>
                </Show>
                <Show when={isLocal()}>
                  <button
                    class="nv-menu-item"
                    onClick={() => {
                      setMenu(null);
                      openInTachyon(currentLocation());
                    }}
                  >
                    <span>Open in Tachyon</span>
                  </button>
                </Show>
              </Show>
            </div>
          </Portal>
        )}
      </Show>

      {/* ⌘P Fuzzy Finder Modal */}
      <Show when={fuzzyOpen()}>
        <Portal>
          <div class="nv-backdrop" onClick={() => setFuzzyOpen(false)}>
            <div class="nv-modal" onClick={(e) => e.stopPropagation()}>
              <div class="nv-modal-head">
                <input
                  class="nv-fuzzy-input"
                  placeholder="Jump to file or folder…"
                  value={fuzzyQuery()}
                  autofocus
                  onInput={(e) => setFuzzyQuery(e.currentTarget.value)}
                />
                <span class="nv-menu-key">Esc</span>
              </div>
              <div class="nv-modal-list">
                <Show
                  when={fuzzyHits().length > 0}
                  fallback={<div class="nv-empty">No matches</div>}
                >
                  <For each={fuzzyHits()}>
                    {(hit, i) => (
                      <button
                        classList={{ "nv-fuzzy-hit": true, active: i() === fuzzyIdx() }}
                        onClick={() => acceptFuzzyHit(hit)}
                      >
                        <div class="nv-cell-name">
                          <EntryIcon kind={hit.is_dir ? "dir" : "file"} />
                          <span>
                            <For each={highlightFuzzyName(hit.name, [])}>
                              {(seg) => <span>{seg.text}</span>}
                            </For>
                          </span>
                        </div>
                        <span class="nv-fuzzy-parent">{hit.parent}</span>
                      </button>
                    )}
                  </For>
                </Show>
              </div>
            </div>
          </div>
        </Portal>
      </Show>

      {/* Batch Rename Modal */}
      <Show when={batchOpen()}>
        <Portal>
          <div class="nv-backdrop" onClick={() => setBatchOpen(false)}>
            <div class="nv-modal" onClick={(e) => e.stopPropagation()}>
              <div class="nv-modal-head">
                <span>Batch Rename ({selectedList().length} items)</span>
              </div>
              <div class="nv-batch-fields">
                <label class="nv-batch-field">
                  Find
                  <input value={batchFind()} onInput={(e) => setBatchFind(e.currentTarget.value)} />
                </label>
                <label class="nv-batch-field">
                  Replace
                  <input
                    value={batchReplace()}
                    onInput={(e) => setBatchReplace(e.currentTarget.value)}
                  />
                </label>
                <label class="nv-batch-field">
                  Prefix (supports {"{n}"})
                  <input
                    value={batchPrefix()}
                    onInput={(e) => setBatchPrefix(e.currentTarget.value)}
                  />
                </label>
                <label class="nv-batch-field">
                  Suffix (before ext)
                  <input
                    value={batchSuffix()}
                    onInput={(e) => setBatchSuffix(e.currentTarget.value)}
                  />
                </label>
              </div>
              <div class="nv-modal-list">
                <For each={batchPlan()}>
                  {(row) => (
                    <div class="nv-fuzzy-hit">
                      <span style={{ color: "#858b9c" }}>{row.oldName}</span>
                      <span style={{ color: row.changed ? "#93c5fd" : "#6b7280" }}>
                        → {row.newName}
                      </span>
                    </div>
                  )}
                </For>
              </div>
              <div class="nv-modal-foot">
                <button class="nv-chip-btn" onClick={() => setBatchOpen(false)}>
                  Cancel
                </button>
                <button class="nv-btn-primary" onClick={() => void applyBatchRename()}>
                  Rename
                </button>
              </div>
            </div>
          </div>
        </Portal>
      </Show>

      {/* Convert & Compress Studio Modal */}
      <Show when={studioOpen()}>
        <Portal>
          <div class="nv-backdrop" onClick={() => setStudioOpen(false)}>
            <div class="nv-modal nv-studio-modal" onClick={(e) => e.stopPropagation()}>
              <div class="nv-modal-head nv-studio-head">
                <div class="nv-seg" role="tablist" aria-label="Transform mode">
                  <button
                    type="button"
                    classList={{ "nv-seg-btn": true, active: studioTab() === "convert" }}
                    onClick={() => {
                      setStudioTab("convert");
                      setStudioResult(null);
                      setStudioErr(null);
                    }}
                  >
                    Convert Type
                  </button>
                  <button
                    type="button"
                    classList={{ "nv-seg-btn": true, active: studioTab() === "compress" }}
                    onClick={() => {
                      setStudioTab("compress");
                      setStudioResult(null);
                      setStudioErr(null);
                    }}
                  >
                    Compress / Shrink
                  </button>
                </div>
                <Show when={studioCaps()}>
                  {(caps) => (
                    <span class="nv-studio-meta">
                      {caps().item_count} item(s) · {formatBytes(caps().total_bytes)} · {caps().category}
                    </span>
                  )}
                </Show>
              </div>

              <Show when={studioCaps()}>
                {(caps) => (
                  <div class="nv-studio-accels">
                    <For each={caps().accelerators}>
                      {(acc) => <span class="nv-studio-chip">{acc}</span>}
                    </For>
                  </div>
                )}
              </Show>

              <div class="nv-studio-body">
                <Show
                  when={studioTab() === "convert"}
                  fallback={
                    <>
                      <div class="nv-studio-row">
                        <span class="nv-studio-lbl">Mode</span>
                        <div class="nv-pill-group">
                          <Show when={studioCaps()?.supports_smart_shrink !== false}>
                            <button
                              type="button"
                              classList={{
                                "nv-chip-btn": true,
                                active: studioCompressMode() === "smart",
                              }}
                              onClick={() => setStudioCompressMode("smart")}
                            >
                              Smart Shrink (keep usable)
                            </button>
                          </Show>
                          <button
                            type="button"
                            classList={{
                              "nv-chip-btn": true,
                              active: studioCompressMode() === "archive",
                            }}
                            onClick={() => setStudioCompressMode("archive")}
                          >
                            Pack Archive
                          </button>
                        </div>
                      </div>

                      <Show when={studioCompressMode() === "archive"}>
                        <div class="nv-studio-row">
                          <span class="nv-studio-lbl">Archive Format</span>
                          <div class="nv-pill-group">
                            <For each={studioCaps()?.archive_formats ?? ["zip", "tar.gz"]}>
                              {(fmt) => (
                                <button
                                  type="button"
                                  classList={{
                                    "nv-chip-btn": true,
                                    active: studioArchiveFmt() === fmt,
                                  }}
                                  onClick={() => setStudioArchiveFmt(fmt)}
                                >
                                  .{fmt}
                                </button>
                              )}
                            </For>
                          </div>
                        </div>
                      </Show>

                      <div class="nv-studio-row">
                        <span class="nv-studio-lbl">Speed / Ratio Preset</span>
                        <div class="nv-pill-group">
                          {(["fast", "balanced", "max"] as const).map((p) => (
                            <button
                              type="button"
                              classList={{
                                "nv-chip-btn": true,
                                active: studioPreset() === p,
                              }}
                              onClick={() => setStudioPreset(p)}
                            >
                              {p === "fast" ? "Fast" : p === "balanced" ? "Balanced" : "Max Shrink"}
                            </button>
                          ))}
                        </div>
                      </div>

                      <Show
                        when={
                          studioCompressMode() === "smart" &&
                          (studioCaps()?.category === "image" ||
                            studioCaps()?.category === "video" ||
                            studioCaps()?.category === "mixed")
                        }
                      >
                        <div class="nv-studio-row">
                          <span class="nv-studio-lbl">Quality ({studioQuality()})</span>
                          <input
                            class="nv-studio-slider"
                            type="range"
                            min="30"
                            max="98"
                            value={studioQuality()}
                            onInput={(e) => setStudioQuality(Number(e.currentTarget.value))}
                          />
                        </div>
                      </Show>

                      <div class="nv-studio-toggles">
                        <label class="nv-studio-check">
                          <input
                            type="checkbox"
                            checked={studioKeepSmaller()}
                            onChange={(e) => setStudioKeepSmaller(e.currentTarget.checked)}
                          />
                          <span>Only keep output if smaller than original</span>
                        </label>
                        <label class="nv-studio-check">
                          <input
                            type="checkbox"
                            checked={studioReplace()}
                            onChange={(e) => setStudioReplace(e.currentTarget.checked)}
                          />
                          <span>Replace original (moves original to Trash)</span>
                        </label>
                      </div>
                    </>
                  }
                >
                  <Show
                    when={(studioCaps()?.convert_targets.length ?? 0) > 0}
                    fallback={
                      <div class="nv-studio-note">
                        Mixed folders/unknown binary files cannot convert formats directly — switch to <strong>Compress / Shrink</strong> to pack or shrink them.
                      </div>
                    }
                  >
                    <div class="nv-studio-row">
                      <span class="nv-studio-lbl">Target Format</span>
                      <div class="nv-pill-group">
                        <For each={studioCaps()?.convert_targets ?? []}>
                          {(fmt) => (
                            <button
                              type="button"
                              classList={{
                                "nv-chip-btn": true,
                                active: studioTarget() === fmt,
                              }}
                              onClick={() => setStudioTarget(fmt)}
                            >
                              .{fmt}
                            </button>
                          )}
                        </For>
                      </div>
                    </div>

                    <Show
                      when={
                        studioCaps()?.category === "image" || studioCaps()?.category === "video"
                      }
                    >
                      <div class="nv-studio-row">
                        <span class="nv-studio-lbl">Quality ({studioQuality()})</span>
                        <input
                          class="nv-studio-slider"
                          type="range"
                          min="30"
                          max="100"
                          value={studioQuality()}
                          onInput={(e) => setStudioQuality(Number(e.currentTarget.value))}
                        />
                      </div>
                    </Show>

                    <Show when={studioCaps()?.category === "image"}>
                      <div class="nv-studio-row">
                        <span class="nv-studio-lbl">Max Dimension</span>
                        <div class="nv-pill-group">
                          {[
                            { label: "Original", val: null },
                            { label: "2560px", val: 2560 },
                            { label: "1920px", val: 1920 },
                            { label: "1280px", val: 1280 },
                            { label: "800px", val: 800 },
                          ].map((opt) => (
                            <button
                              type="button"
                              classList={{
                                "nv-chip-btn": true,
                                active: studioMaxDim() === opt.val,
                              }}
                              onClick={() => setStudioMaxDim(opt.val)}
                            >
                              {opt.label}
                            </button>
                          ))}
                        </div>
                      </div>
                    </Show>

                    <div class="nv-studio-toggles">
                      <label class="nv-studio-check">
                        <input
                          type="checkbox"
                          checked={studioReplace()}
                          onChange={(e) => setStudioReplace(e.currentTarget.checked)}
                        />
                        <span>Move original file(s) to Trash after conversion</span>
                      </label>
                    </div>
                  </Show>
                </Show>

                <Show when={studioErr()}>
                  {(e) => <div class="nv-studio-err">{e()}</div>}
                </Show>

                <Show when={studioResult()}>
                  {(res) => (
                    <div class="nv-studio-result">
                      <div class="nv-studio-res-top">
                        <strong>
                          {formatBytes(res().total_original_bytes)} →{" "}
                          {formatBytes(res().total_output_bytes)}
                        </strong>
                        <span class="nv-studio-res-pct">
                          {res().total_saved_bytes >= 0
                            ? `-${res().saved_pct}% saved`
                            : `+${Math.abs(res().saved_pct)}%`}
                        </span>
                      </div>
                      <div class="nv-studio-res-sub">
                        {res().succeeded} done
                        {res().skipped ? ` · ${res().skipped} skipped (already optimal)` : ""}
                        {res().failed ? ` · ${res().failed} failed` : ""} · {res().elapsed_ms} ms ·{" "}
                        {res().throughput_mb_s} MB/s
                      </div>
                    </div>
                  )}
                </Show>
              </div>

              <div class="nv-modal-foot">
                <button
                  type="button"
                  class="nv-chip-btn"
                  onClick={() => setStudioOpen(false)}
                >
                  Close
                </button>
                <button
                  type="button"
                  class="nv-btn-primary"
                  disabled={
                    studioBusy() ||
                    (studioTab() === "convert" && !studioTarget())
                  }
                  onClick={() => void runTransformStudio()}
                >
                  {studioBusy()
                    ? "Running…"
                    : studioTab() === "convert"
                      ? `Convert to .${studioTarget()}`
                      : studioCompressMode() === "archive"
                        ? `Pack .${studioArchiveFmt()}`
                        : "Shrink Now"}
                </button>
              </div>
            </div>
          </div>
        </Portal>
      </Show>

      {/* Permanent Delete Confirm Modal */}
      <Show when={confirmDelete()}>
        {(paths) => (
          <Portal>
            <div class="nv-backdrop" onClick={() => setConfirmDelete(null)}>
              <div class="nv-modal" style={{ width: "380px" }} onClick={(e) => e.stopPropagation()}>
                <div class="nv-modal-head">Delete permanently?</div>
                <div style={{ padding: "12px 14px", color: "#9ba1b2", "font-size": "12.5px" }}>
                  This removes {paths().length} item(s) permanently and cannot be undone.
                </div>
                <div class="nv-modal-foot">
                  <button class="nv-chip-btn" onClick={() => setConfirmDelete(null)}>
                    Cancel
                  </button>
                  <button
                    class="nv-btn-primary danger"
                    onClick={() => void performPermanentDelete(paths())}
                  >
                    Delete
                  </button>
                </div>
              </div>
            </div>
          </Portal>
        )}
      </Show>
    </div>
  );
};

export default NeutronView;
