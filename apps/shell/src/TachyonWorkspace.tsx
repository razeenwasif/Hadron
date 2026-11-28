import "./TachyonWorkspace.css";

import {
  type Component,
  For,
  Show,
  Suspense,
  batch,
  createEffect,
  createMemo,
  createSignal,
  lazy,
  on,
  onCleanup,
  onMount,
} from "solid-js";

import { RESOURCES_URL } from "./ipc";
import {
  type BlockInfo,
  type CommandReceipt,
  type HostSummary,
  type LayoutNode,
  type ProgramState,
  type RewindFrame,
  type RewindPoint,
  type ServerSnapshot,
  type WindowInfo,
  onTachyonEvent,
  tachyonCapture,
  tachyonFocus,
  tachyonHosts,
  tachyonKill,
  tachyonReceipts,
  tachyonRename,
  tachyonResizeRatio,
  tachyonRewindFrame,
  tachyonRewindList,
  tachyonSend,
  tachyonSessionNew,
  tachyonSplit,
  tachyonState,
  tachyonSubscribe,
  tachyonWindowNew,
} from "./tachyon/ipc";
import { ratioAtPath, stageKey } from "./tachyon/layoutKey";

const TachyonView = lazy(() => import("./TachyonView"));
const TachyonSysMon = lazy(() => import("./tachyon/TachyonSysMon"));

const HOST_KEY = "flux.tachyon.workspaceHost";
const SIDEBAR_KEY = "flux.tachyon.workspaceSidebar";
const PANE_HEADERS_KEY = "flux.tachyon.paneHeaders";
const KEY_HINTS_KEY = "flux.tachyon.keyHints";
const FONT_SIZE_KEY = "flux.tachyon.fontSize";

type ModalKind = "mission" | "neutrino" | "cheatsheet" | "fairy" | "settings" | "sysmon" | null;
type FairyMsg = { role: "user" | "assistant" | "error"; text: string };

const FAIRY_QUICK: { label: string; prompt: string }[] = [
  { label: "Explain this", prompt: "Explain what's on my screen." },
  { label: "Why did it fail?", prompt: "Why did the last command fail, and how do I fix it?" },
  { label: "Fix it", prompt: "How do I fix this? Give me the commands to run." },
  { label: "Summarize", prompt: "Summarize the last command's output: what matters in it?" },
];

const STATE_RANK: Record<ProgramState, number> = {
  blocked: 5,
  error: 4,
  working: 3,
  done: 2,
  idle: 1,
};

function countLeaves(node: LayoutNode): number {
  return node.type === "leaf" ? 1 : countLeaves(node.a) + countLeaves(node.b);
}

function firstLeaf(node: LayoutNode): string {
  return node.type === "leaf" ? node.block_id : firstLeaf(node.a);
}

function highestBlockStatus(blocks: BlockInfo[]): BlockInfo["status"] {
  let bestRank = 0;
  let best: BlockInfo["status"] = null;
  for (const b of blocks) {
    if (!b.status) continue;
    const rank = STATE_RANK[b.status.state] ?? 0;
    if (rank > bestRank) {
      bestRank = rank;
      best = b.status;
    }
  }
  return best?.state === "idle" ? null : best;
}

function shortCwd(cwd: string | null | undefined): string {
  if (!cwd) return "~";
  return cwd.replace(/^\/Users\/[^/]+/, "~");
}

function formatAge(createdAtSec: number, nowSec: number): string {
  const diff = Math.max(0, Math.floor(nowSec - createdAtSec));
  if (diff < 60) return `${diff}s`;
  const mins = Math.floor(diff / 60);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hrs}h ${remMins}m`;
}

function formatDurationUs(us: number): string {
  if (us < 1000) return `${us}µs`;
  if (us < 1_000_000) return `${Math.round(us / 1000)}ms`;
  const secs = us / 1_000_000;
  return secs < 60 ? `${secs.toFixed(1)}s` : `${Math.floor(secs / 60)}m${Math.round(secs % 60)}s`;
}

interface DetectedAgent {
  name: string;
  state: ProgramState;
  detail: string;
}

function detectAgent(b: BlockInfo): DetectedAgent | null {
  const raw = `${b.status?.app ?? ""} ${b.command ?? ""} ${b.title ?? ""} ${b.label ?? ""}`.toLowerCase();
  const st = b.status?.state ?? null;

  const matchName = (s: string): string | null => {
    if (s.includes("antigravity") || s.includes("agy")) return "Antigravity";
    if (s.includes("claude")) return "Claude Code";
    if (s.includes("codex")) return "Codex";
    if (s.includes("gemini")) return "Gemini";
    if (s.includes("aider")) return "Aider";
    if (s.includes("opencode")) return "OpenCode";
    return null;
  };

  const name = matchName(raw) ?? (b.status?.app ? b.status.app : null);
  if (!name && (!st || st === "idle")) return null;

  const resolvedState: ProgramState = st ?? (b.command_running ? "working" : "idle");
  const detail = b.status?.msg || b.command || b.title || "";
  return {
    name: name ?? "Agent",
    state: resolvedState,
    detail,
  };
}

function smartWindowTitle(win: WindowInfo, blocks: BlockInfo[], idx: number): { title: string; initial: string } {
  if (win.name && !/^win\s+\d+$/i.test(win.name.trim())) {
    const t = win.name.trim();
    return { title: t, initial: t[0]?.toUpperCase() || "T" };
  }
  const primary = blocks.find((b) => b.id === win.focused_block) ?? blocks[0];
  if (primary) {
    const ag = detectAgent(primary);
    if (ag) return { title: ag.name, initial: ag.name[0]!.toUpperCase() };
    const candidate = primary.label || primary.title || primary.command || shortCwd(primary.cwd);
    const cleaned = candidate.trim() || `win ${idx + 1}`;
    return { title: cleaned, initial: cleaned[0]?.toUpperCase() || "T" };
  }
  return { title: `win ${idx + 1}`, initial: "W" };
}

interface LiveAgentItem {
  hostAlias: string;
  hostDisplay: string;
  isRemote: boolean;
  sessionId: string;
  windowId: string;
  block: BlockInfo;
  agent: DetectedAgent;
  cwdShort: string;
  age: string;
}

const CHEATSHEET_GROUPS = [
  {
    category: "Workspace & Multi-Host",
    items: [
      { keys: "⌘T", title: "New window / tab", id: "new-window" },
      { keys: "⌘N", title: "New session", id: "new-session" },
      { keys: "⌘W", title: "Close focused pane", id: "close-pane" },
      { keys: "⌘⇧A", title: "Agent Mission Control", id: "mission" },
    ],
  },
  {
    category: "Panes & Splits",
    items: [
      { keys: "⌘D", title: "Split right", id: "split-right" },
      { keys: "⌘⇧D", title: "Split down", id: "split-down" },
      { keys: "⌘⇧↩", title: "Zoom / restore pane", id: "zoom" },
      { keys: "Drag", title: "Resize split divider", id: "" },
    ],
  },
  {
    category: "Cards & Tools",
    items: [
      { keys: "⌘⇧N", title: "Neutrino card", id: "neutrino" },
      { keys: "⌥⌘U", title: "System monitor", id: "sysmon" },
      { keys: "⌥⌘I", title: "Ask Fairy", id: "fairy" },
      { keys: "⌘[", title: "Rewind screen", id: "rewind" },
    ],
  },
  {
    category: "Commands & Output",
    items: [
      { keys: "⌘F", title: "Find in terminal", id: "find" },
      { keys: "⌥⌘O", title: "Copy command output", id: "copy-output" },
      { keys: "⌥⌘C", title: "Receipts & metrics", id: "receipts" },
      { keys: "⌘↑", title: "Previous command", id: "prev-cmd" },
    ],
  },
];

export interface TachyonWorkspaceProps {
  tabId: number;
  active: boolean;
  visible: boolean;
  tiled?: boolean;
  onToggleAgent?: () => void;
  onNavigate?: (url: string) => void;
}

const TachyonWorkspace: Component<TachyonWorkspaceProps> = (props) => {
  const [hosts, setHosts] = createSignal<HostSummary[]>([]);
  const [snapshotsByHost, setSnapshotsByHost] = createSignal<Record<string, ServerSnapshot>>({});
  const [hostErrors, setHostErrors] = createSignal<Record<string, string>>({});
  const [host, setHost] = createSignal<string>(localStorage.getItem(HOST_KEY) || "local");
  const [activeSessionId, setActiveSessionId] = createSignal<string | null>(null);
  const [activeWindowId, setActiveWindowId] = createSignal<string | null>(null);
  const [activeBlockId, setActiveBlockId] = createSignal<string | null>(null);
  const [dragRatio, setDragRatio] = createSignal<{ key: string; ratio: number } | null>(null);
  const [zoomed, setZoomed] = createSignal(false);

  const [sidebarPref, setSidebarPref] = createSignal<boolean>(localStorage.getItem(SIDEBAR_KEY) !== "0");
  const sidebarOpen = () => !props.tiled && sidebarPref();
  const [showPaneHeaders, setShowPaneHeaders] = createSignal<boolean>(localStorage.getItem(PANE_HEADERS_KEY) === "1");
  const [showKeyHints, setShowKeyHints] = createSignal<boolean>(localStorage.getItem(KEY_HINTS_KEY) !== "0");
  const [fontSize, setFontSize] = createSignal<number>(
    (() => {
      const n = Number(localStorage.getItem(FONT_SIZE_KEY));
      return Number.isFinite(n) && n >= 9 && n <= 24 ? n : 13;
    })(),
  );

  const [filterQuery, setFilterQuery] = createSignal("");
  const [agentsOnly, setAgentsOnly] = createSignal(false);
  const [hostsMenuOpen, setHostsMenuOpen] = createSignal(false);
  const [modal, setModal] = createSignal<ModalKind>(null);
  const [missionFilter, setMissionFilter] = createSignal<"all" | "working" | "attention">("all");
  const [missionPreview, setMissionPreview] = createSignal("");
  const [neutrinoOut, setNeutrinoOut] = createSignal("");
  const [fairyMsgs, setFairyMsgs] = createSignal<FairyMsg[]>([]);
  const [fairyInput, setFairyInput] = createSignal("");
  const [fairyBusy, setFairyBusy] = createSignal(false);
  const [nowSec, setNowSec] = createSignal<number>(Math.floor(Date.now() / 1000));

  const [renaming, setRenaming] = createSignal<{ hostAlias: string; kind: "session" | "window"; id: string } | null>(null);
  const [renameDraft, setRenameDraft] = createSignal("");

  const [findOpen, setFindOpen] = createSignal(false);
  const [findQuery, setFindQuery] = createSignal("");
  const [findText, setFindText] = createSignal("");
  const [toast, setToast] = createSignal<string | null>(null);

  const [drawerOpen, setDrawerOpen] = createSignal(false);
  const [drawerTab, setDrawerTab] = createSignal<"receipts" | "rewind">("receipts");
  const [receipts, setReceipts] = createSignal<CommandReceipt[]>([]);
  const [rewindPoints, setRewindPoints] = createSignal<RewindPoint[]>([]);
  const [rewindIdx, setRewindIdx] = createSignal(0);
  const [rewindFrame, setRewindFrame] = createSignal<RewindFrame | null>(null);

  const blockSessions = new Map<string, number>();
  let nextSubSession = 0xe000_0000 + ((props.tabId & 0xffff) << 8);
  let disposed = false;
  let fairyGen = 0;

  const togglePanel = (kind: Exclude<ModalKind, null>) => {
    setModal((cur) => (cur === kind ? null : kind));
  };

  const showToast = (msg: string) => {
    setToast(msg);
    window.setTimeout(() => {
      if (!disposed) setToast((cur) => (cur === msg ? null : cur));
    }, 2000);
  };

  const sessionForBlock = (blockId: string, isPrimary: boolean): number => {
    const key = `${host()}:${blockId}`;
    const existing = blockSessions.get(key);
    if (existing !== undefined) return existing;
    const assigned =
      isPrimary && ![...blockSessions.values()].includes(props.tabId)
        ? props.tabId
        : ++nextSubSession;
    blockSessions.set(key, assigned);
    return assigned;
  };

  const hostLabel = (alias: string): string => {
    if (alias !== "local") return alias;
    const raw = snapshotsByHost()["local"]?.host?.hostname?.replace(/\.local$/i, "") ?? "";
    if (!raw || raw.toLowerCase() === "localhost") return "Tsukuyomi";
    return raw;
  };

  const snapshot = createMemo(() => snapshotsByHost()[host()] ?? null);

  const syncSelectionFromSnapshot = (snap: ServerSnapshot, targetHost: string) => {
    if (targetHost !== host()) return;
    const curSess =
      snap.sessions.find((s) => s.id === activeSessionId()) ??
      snap.sessions.find((s) => s.name === "hadron" || s.name === "flux") ??
      snap.sessions[0] ??
      null;
    if (!curSess) {
      setActiveSessionId(null);
      setActiveWindowId(null);
      setActiveBlockId(null);
      return;
    }
    setActiveSessionId(curSess.id);

    const curWin =
      snap.windows.find((w) => w.session_id === curSess.id && w.id === activeWindowId()) ??
      snap.windows.find((w) => w.id === curSess.active_window) ??
      snap.windows.find((w) => w.session_id === curSess.id) ??
      null;
    if (!curWin) {
      setActiveWindowId(null);
      setActiveBlockId(null);
      return;
    }
    setActiveWindowId(curWin.id);

    const winBlockIds = new Set(snap.blocks.filter((b) => b.window_id === curWin.id).map((b) => b.id));
    const curBlock = activeBlockId();
    if (!curBlock || !winBlockIds.has(curBlock)) {
      setActiveBlockId(winBlockIds.has(curWin.focused_block) ? curWin.focused_block : firstLeaf(curWin.layout));
    }
  };

  const refreshHost = async (alias: string, ensureLocalSession = false) => {
    try {
      let snap = await tachyonState(alias);
      if (disposed) return;
      if (ensureLocalSession && alias === "local" && snap.sessions.length === 0) {
        await tachyonSessionNew({ host: "local", name: "hadron" });
        snap = await tachyonState("local");
        if (disposed) return;
      }
      setSnapshotsByHost((prev) => ({ ...prev, [alias]: snap }));
      setHostErrors((prev) => {
        if (!(alias in prev)) return prev;
        const copy = { ...prev };
        delete copy[alias];
        return copy;
      });
      syncSelectionFromSnapshot(snap, alias);
    } catch (err) {
      if (disposed) return;
      const msg = err instanceof Error ? err.message : String(err);
      setHostErrors((prev) => ({ ...prev, [alias]: msg }));
    }
  };

  const refreshAllHosts = async (ensureLocalSession = false) => {
    let list = hosts();
    try {
      list = await tachyonHosts();
      if (!disposed && list.length > 0) setHosts(list);
    } catch {
      /* keep current host list */
    }
    const aliases = list.length > 0 ? list.map((h) => h.alias) : ["local"];
    if (!aliases.includes("local")) aliases.unshift("local");

    await Promise.allSettled(
      aliases.map(async (alias) => {
        await refreshHost(alias, ensureLocalSession && alias === "local");
        void tachyonSubscribe(alias).catch(() => {});
      }),
    );
  };

  onMount(() => {
    let unEvent: (() => void) | null = null;
    const timers = new Map<string, number>();

    const ageTick = window.setInterval(() => {
      if (!disposed) setNowSec(Math.floor(Date.now() / 1000));
    }, 15_000);

    (async () => {
      await refreshAllHosts(true);
      try {
        unEvent = await onTachyonEvent((payload) => {
          if (disposed) return;
          const h = payload.host || "local";
          const existing = timers.get(h);
          if (existing !== undefined) clearTimeout(existing);
          timers.set(
            h,
            window.setTimeout(() => void refreshHost(h, false), 40),
          );
        });
      } catch {
        /* ignore in non-Tauri preview */
      }
    })();

    onCleanup(() => {
      disposed = true;
      clearInterval(ageTick);
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
      unEvent?.();
    });
  });

  const orderedHosts = createMemo(() => {
    const list = hosts();
    if (list.length > 0) return list;
    return [{ alias: "local", kind: "local", address: null, reachable: !hostErrors()["local"] }];
  });

  const blocksById = createMemo(() => {
    const m = new Map<string, BlockInfo>();
    for (const b of snapshot()?.blocks ?? []) m.set(b.id, b);
    return m;
  });

  const activeWindow = createMemo(() => {
    const snap = snapshot();
    const wid = activeWindowId();
    return snap && wid ? snap.windows.find((w) => w.id === wid) ?? null : null;
  });

  const activeStageKey = createMemo(() =>
    stageKey(host(), activeWindow(), { zoomed: zoomed(), activeBlockId: activeBlockId() }),
  );

  const leafCount = createMemo(() => {
    const w = activeWindow();
    return w ? countLeaves(w.layout) : 0;
  });

  createEffect(() => {
    if (leafCount() <= 1 && zoomed()) setZoomed(false);
  });

  const liveAgents = createMemo<LiveAgentItem[]>(() => {
    const items: LiveAgentItem[] = [];
    const snaps = snapshotsByHost();
    const now = nowSec();
    for (const h of orderedHosts()) {
      const snap = snaps[h.alias];
      if (!snap) continue;
      for (const b of snap.blocks) {
        const ag = detectAgent(b);
        if (!ag) continue;
        items.push({
          hostAlias: h.alias,
          hostDisplay: hostLabel(h.alias),
          isRemote: h.alias !== "local",
          sessionId: b.session_id,
          windowId: b.window_id,
          block: b,
          agent: ag,
          cwdShort: shortCwd(b.cwd),
          age: formatAge(b.created_at, now),
        });
      }
    }
    return items.sort((a, b) => (STATE_RANK[b.agent.state] ?? 0) - (STATE_RANK[a.agent.state] ?? 0));
  });

  const groupedAgents = createMemo(() => {
    const q = filterQuery().trim().toLowerCase();
    const map = new Map<string, { key: string; hostDisplay: string; isRemote: boolean; cwdShort: string; items: LiveAgentItem[] }>();
    for (const item of liveAgents()) {
      if (q) {
        const hay = `${item.agent.name} ${item.agent.detail} ${item.cwdShort} ${item.hostDisplay}`.toLowerCase();
        if (!hay.includes(q)) continue;
      }
      const key = `${item.hostAlias}:${item.cwdShort}`;
      let grp = map.get(key);
      if (!grp) {
        grp = { key, hostDisplay: item.hostDisplay, isRemote: item.isRemote, cwdShort: item.cwdShort, items: [] };
        map.set(key, grp);
      }
      grp.items.push(item);
    }
    return [...map.values()];
  });

  const overallHealth = createMemo<"ok" | "warn" | "err">(() => {
    if (hostErrors()["local"]) return "err";
    const remoteDown = orderedHosts().some((h) => h.alias !== "local" && !h.reachable);
    return remoteDown ? "warn" : "ok";
  });

  const selectTarget = (targetHost: string, win: WindowInfo, blockId?: string) => {
    const nextBlock = blockId || win.focused_block || firstLeaf(win.layout);
    batch(() => {
      setHost(targetHost);
      setActiveSessionId(win.session_id);
      setActiveWindowId(win.id);
      setActiveBlockId(nextBlock);
      setZoomed(false);
    });
    localStorage.setItem(HOST_KEY, targetHost);
    void tachyonFocus(targetHost, win.id, nextBlock).catch(() => {});
  };

  const focusBlock = (blockId: string) => {
    setActiveBlockId(blockId);
    const wid = activeWindowId();
    if (wid) void tachyonFocus(host(), wid, blockId).catch(() => {});
  };

  const newSessionOn = async (targetHost = host()) => {
    const created = await tachyonSessionNew({ host: targetHost }).catch(() => null);
    if (!created) return;
    setHost(targetHost);
    localStorage.setItem(HOST_KEY, targetHost);
    setActiveSessionId(created.session.id);
    setActiveWindowId(created.window.id);
    setActiveBlockId(created.block.id);
    setZoomed(false);
    await refreshHost(targetHost, false);
  };

  const newWindowInSession = async (targetHost: string, sessionId: string) => {
    const res = await tachyonWindowNew({ host: targetHost, sessionId }).catch(() => null);
    if (!res) return;
    setHost(targetHost);
    setActiveSessionId(sessionId);
    setActiveWindowId(res.window.id);
    setActiveBlockId(res.block.id);
    setZoomed(false);
    await refreshHost(targetHost, false);
  };

  const splitActive = async (dir: "right" | "down") => {
    const bid = activeBlockId();
    if (!bid) return;
    const res = await tachyonSplit({ host: host(), blockId: bid, dir }).catch(() => null);
    if (!res) return;
    setActiveWindowId(res.window.id);
    setActiveBlockId(res.block.id);
    setZoomed(false);
    await refreshHost(host(), false);
  };

  const killTarget = async (targetHost: string, kind: "block" | "window" | "session", id: string) => {
    await tachyonKill(targetHost, kind, id).catch(() => {});
    if (kind === "block" && leafCount() <= 2) setZoomed(false);
    await refreshHost(targetHost, false);
  };

  const commitRename = async () => {
    const cur = renaming();
    if (!cur) return;
    const next = renameDraft().trim();
    setRenaming(null);
    if (!next) return;
    await tachyonRename(cur.hostAlias, cur.kind, cur.id, next).catch(() => {});
    await refreshHost(cur.hostAlias, false);
  };

  const toggleSidebar = () => {
    const next = !sidebarPref();
    setSidebarPref(next);
    localStorage.setItem(SIDEBAR_KEY, next ? "1" : "0");
  };

  const copyCommandOutput = async () => {
    const bid = activeBlockId();
    if (!bid) return;
    const text = await tachyonCapture(host(), bid, 120, false).catch(() => "");
    if (text) {
      await navigator.clipboard.writeText(text);
      showToast("Copied pane output to clipboard");
    }
  };

  const runFind = async (q = findQuery()) => {
    const bid = activeBlockId();
    if (!bid) return;
    const cap = await tachyonCapture(host(), bid, 400, false).catch(() => "");
    if (!q.trim()) {
      setFindText(cap.split("\n").slice(-30).join("\n"));
      return;
    }
    const low = q.toLowerCase();
    const matches = cap.split("\n").filter((line) => line.toLowerCase().includes(low));
    setFindText(matches.length ? matches.slice(-40).join("\n") : "No matching lines.");
  };

  const loadDrawer = async (tab = drawerTab(), bid = activeBlockId()) => {
    if (!drawerOpen() || !bid) return;
    if (tab === "receipts") {
      const list = await tachyonReceipts(host(), bid, 30).catch(() => []);
      if (!disposed) setReceipts(list);
    } else {
      const pts = await tachyonRewindList(host(), bid).catch(() => []);
      if (disposed) return;
      setRewindPoints(pts);
      if (pts.length > 0) {
        const idx = pts.length - 1;
        setRewindIdx(idx);
        const frame = await tachyonRewindFrame(host(), bid, pts[idx]!.seq, true, false).catch(() => null);
        if (!disposed) setRewindFrame(frame);
      } else {
        setRewindFrame(null);
      }
    }
  };

  createEffect(
    on([drawerOpen, drawerTab, activeBlockId], ([open, tab, bid]) => {
      if (open && bid) void loadDrawer(tab, bid);
    }),
  );

  const runNeutrinoCmd = async (cmd: string) => {
    const bid = activeBlockId();
    if (!bid) return;
    await tachyonSend(host(), bid, new TextEncoder().encode(`${cmd}\n`)).catch(() => {});
    window.setTimeout(async () => {
      const cap = await tachyonCapture(host(), bid, 36, false).catch(() => "");
      if (!disposed) setNeutrinoOut(cap);
    }, 350);
  };

  const askFairy = async (question: string) => {
    const q = question.trim();
    if (!q) return;
    const gen = ++fairyGen;
    setFairyBusy(true);
    setFairyMsgs((prev) => [...prev, { role: "user", text: q }, { role: "assistant", text: "…" }]);
    const updateLast = (msg: FairyMsg) => {
      if (disposed || gen !== fairyGen) return;
      setFairyMsgs((prev) => (prev.length ? [...prev.slice(0, -1), msg] : [msg]));
    };

    try {
      const bid = activeBlockId();
      const cap = bid ? await tachyonCapture(host(), bid, 80, false).catch(() => "") : "";
      const tail = cap.trim().slice(-4000);
      const blk = bid ? blocksById().get(bid) : undefined;
      const prompt = tail
        ? `Terminal context (${hostLabel(host())}${blk?.cwd ? ` · ${shortCwd(blk.cwd)}` : ""}):\n\`\`\`\n${tail}\n\`\`\`\n\n${q}`
        : q;
      const { fairyAsk } = await import("./fairy");
      const r = await fairyAsk(prompt, null, (soFar) => {
        if (soFar) updateLast({ role: "assistant", text: soFar });
      });
      updateLast({ role: "assistant", text: r.text.trim() || "(no response)" });
    } catch (err) {
      updateLast({ role: "error", text: String(err) });
    } finally {
      if (!disposed && gen === fairyGen) setFairyBusy(false);
    }
  };

  const stopFairy = () => {
    fairyGen++;
    setFairyBusy(false);
    void import("./fairy").then((m) => m.fairyStop()).catch(() => {});
  };

  const resetFairy = () => {
    fairyGen++;
    setFairyBusy(false);
    setFairyMsgs([]);
    void import("./fairy").then((m) => m.fairyNew()).catch(() => {});
  };

  const runActionById = (id: string) => {
    switch (id) {
      case "new-window":
        setModal(null);
        if (activeSessionId()) void newWindowInSession(host(), activeSessionId()!);
        else void newSessionOn(host());
        break;
      case "new-session":
        setModal(null);
        void newSessionOn(host());
        break;
      case "close-pane":
        setModal(null);
        if (activeBlockId() && leafCount() > 1) void killTarget(host(), "block", activeBlockId()!);
        break;
      case "split-right":
        setModal(null);
        void splitActive("right");
        break;
      case "split-down":
        setModal(null);
        void splitActive("down");
        break;
      case "zoom":
        setModal(null);
        if (leafCount() > 1) setZoomed((z) => !z);
        break;
      case "mission":
        togglePanel("mission");
        break;
      case "neutrino":
        togglePanel("neutrino");
        break;
      case "sysmon":
        togglePanel("sysmon");
        break;
      case "fairy":
        togglePanel("fairy");
        break;
      case "rewind":
        setModal(null);
        setDrawerTab("rewind");
        setDrawerOpen(true);
        break;
      case "receipts":
        setModal(null);
        setDrawerTab("receipts");
        setDrawerOpen(true);
        break;
      case "find":
        setModal(null);
        setFindOpen(true);
        void runFind();
        break;
      case "copy-output":
        setModal(null);
        void copyCommandOutput();
        break;
      case "prev-cmd":
        setModal(null);
        showToast("Use ⌘↑ in shell to jump prompts");
        break;
    }
  };

  const handleWorkspaceKeyDown = (e: KeyboardEvent) => {
    const tag = (e.target as HTMLElement | null)?.tagName;
    const inInput = tag === "INPUT" || tag === "TEXTAREA";

    if (e.key === "Escape") {
      if (modal()) {
        e.preventDefault();
        e.stopPropagation();
        setModal(null);
        return;
      }
      if (hostsMenuOpen()) {
        e.preventDefault();
        setHostsMenuOpen(false);
        return;
      }
      if (findOpen()) {
        e.preventDefault();
        setFindOpen(false);
        return;
      }
      if (drawerOpen()) {
        e.preventDefault();
        setDrawerOpen(false);
        return;
      }
    }
    if (!e.metaKey || e.ctrlKey) return;
    const k = e.key.toLowerCase();
    if (inInput && !(e.altKey && k === "i")) return;
    if (e.altKey) {
      if (k === "i") {
        e.preventDefault();
        togglePanel("fairy");
      } else if (k === "u") {
        e.preventDefault();
        togglePanel("sysmon");
      } else if (k === "o") {
        e.preventDefault();
        void copyCommandOutput();
      } else if (k === "c") {
        e.preventDefault();
        setDrawerTab("receipts");
        setDrawerOpen((o) => !o);
      }
      return;
    }
    if (e.shiftKey) {
      if (k === "d") {
        e.preventDefault();
        void splitActive("down");
      } else if (k === "a") {
        e.preventDefault();
        togglePanel("mission");
      } else if (k === "n") {
        e.preventDefault();
        togglePanel("neutrino");
      } else if (e.key === "Enter" && leafCount() > 1) {
        e.preventDefault();
        setZoomed((z) => !z);
      }
      return;
    }
    if (k === "d") {
      e.preventDefault();
      void splitActive("right");
    } else if (k === "/") {
      e.preventDefault();
      togglePanel("cheatsheet");
    } else if (k === ",") {
      e.preventDefault();
      togglePanel("settings");
    } else if (k === "f") {
      e.preventDefault();
      setFindOpen((f) => !f);
      if (!findOpen()) void runFind();
    } else if (k === "[") {
      e.preventDefault();
      setDrawerTab("rewind");
      setDrawerOpen((o) => !o);
    }
  };

  const startRatioDrag = (
    e: PointerEvent,
    windowId: string,
    path: boolean[],
    horizontal: boolean,
    initialRatio: number,
    containerEl: HTMLDivElement,
  ) => {
    e.preventDefault();
    e.stopPropagation();
    const total = horizontal ? containerEl.clientWidth : containerEl.clientHeight;
    if (total <= 0) return;

    const key = path.map((b) => (b ? "1" : "0")).join(",");
    const minFrac = Math.min(0.25, 60 / total);
    const startPos = horizontal ? e.clientX : e.clientY;
    const basePx = initialRatio * total;
    let latestRatio = initialRatio;
    document.body.classList.add("busy");

    const move = (ev: PointerEvent) => {
      const pos = horizontal ? ev.clientX : ev.clientY;
      latestRatio = Math.max(minFrac, Math.min(1 - minFrac, (basePx + (pos - startPos)) / total));
      setDragRatio({ key, ratio: latestRatio });
    };

    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      document.body.classList.remove("busy");
      setDragRatio(null);
      void tachyonResizeRatio(host(), windowId, path, latestRatio).then(() =>
        refreshHost(host(), false),
      );
    };

    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  const renderLeaf = (bid: string, firstId: string) => {
    const blk = () => blocksById().get(bid);
    const st = () => blk()?.status ?? null;
    const multi = () => leafCount() > 1;

    return (
      <div
        classList={{ "tw-pane": true, active: activeBlockId() === bid }}
        onPointerDown={() => focusBlock(bid)}
      >
        <Show when={showPaneHeaders()}>
          <div class="tw-pane-head">
            <span>{blk()?.label || shortCwd(blk()?.cwd)}</span>
            <Show when={st() && st()!.state !== "idle"}>
              <span>{st()!.app || st()!.state}</span>
            </Show>
          </div>
        </Show>

        <div class="tw-pane-body">
          <Show when={bid} keyed>
            {(id) => (
              <Suspense>
                <TachyonView
                  host={host()}
                  blockId={id}
                  session={sessionForBlock(id, id === firstId)}
                  active={props.active && props.visible && activeBlockId() === id}
                  visible={props.visible}
                  background={false}
                  onFocusBlock={focusBlock}
                />
              </Suspense>
            )}
          </Show>
        </div>
      </div>
    );
  };

  const renderNode = (node: LayoutNode, windowId: string, path: boolean[], firstId: string) => {
    if (node.type === "leaf") return renderLeaf(node.block_id, firstId);
    const horizontal = node.dir === "right";
    const key = path.map((b) => (b ? "1" : "0")).join(",");
    const ratio = () => {
      const d = dragRatio();
      return d && d.key === key ? d.ratio : ratioAtPath(activeWindow()?.layout, path, node.ratio);
    };
    let boxEl!: HTMLDivElement;
    return (
      <div ref={boxEl} class="tw-split" style={{ "flex-direction": horizontal ? "row" : "column" }}>
        <div style={{ display: "flex", "min-width": 0, "min-height": 0, "flex-grow": String(ratio()), "flex-basis": "0", "flex-shrink": "1" }}>
          {renderNode(node.a, windowId, [...path, false], firstId)}
        </div>
        <div
          classList={{ "tw-seam": true, vert: horizontal }}
          title="Drag to resize"
          onPointerDown={(e) => startRatioDrag(e, windowId, path, horizontal, ratio(), boxEl)}
        />
        <div style={{ display: "flex", "min-width": 0, "min-height": 0, "flex-grow": String(1 - ratio()), "flex-basis": "0", "flex-shrink": "1" }}>
          {renderNode(node.b, windowId, [...path, true], firstId)}
        </div>
      </div>
    );
  };

  const HINT_ITEMS = [
    { key: "⌥⌘I", label: "ask Fairy", id: "fairy" },
    { key: "⌘T", label: "new tab", id: "new-window" },
    { key: "⌘D", label: "split", id: "split-right" },
    { key: "⌘F", label: "find", id: "find" },
    { key: "⌘[", label: "rewind", id: "rewind" },
    { key: "⌥⌘O", label: "copy output", id: "copy-output" },
    { key: "⌥⌘C", label: "chart", id: "receipts" },
    { key: "⌥⌘T", label: "reopen tab", id: "new-window" },
    { key: "⌘↑", label: "previous command", id: "prev-cmd" },
  ];

  return (
    <div class="tw-root" tabIndex={-1} onKeyDown={handleWorkspaceKeyDown}>
      <div class="tw-body">
        <Show when={sidebarOpen()}>
          <aside class="tw-side" aria-label="Tachyon sidebar">
            <div class="tw-side-top">
              <div class="tw-side-top-left">
                <button
                  type="button"
                  class="tw-sym-btn"
                  title="Hide sidebar"
                  aria-label="Hide sidebar"
                  onClick={toggleSidebar}
                >
                  <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35">
                    <rect x="2" y="2.5" width="12" height="11" rx="2" />
                    <path d="M6 2.5v11" />
                  </svg>
                </button>
              </div>
              <div class="tw-side-top-right">
                <button
                  type="button"
                  classList={{ "tw-sym-btn": true, active: hostsMenuOpen() }}
                  title="Hosts & refresh"
                  aria-label="Hosts and refresh"
                  onClick={() => setHostsMenuOpen((v) => !v)}
                >
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75">
                    <circle cx="12" cy="12" r="8.5" />
                    <path d="M3.8 12h16.4M12 3.5a12.5 12.5 0 0 1 0 17M12 3.5a12.5 12.5 0 0 0 0 17" />
                  </svg>
                </button>
                <button
                  type="button"
                  classList={{ "tw-sym-btn": true, active: modal() === "cheatsheet" }}
                  title="Shortcuts & commands (⌘/)"
                  aria-label="Shortcuts"
                  onClick={() => togglePanel("cheatsheet")}
                >
                  <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round">
                    <path d="M5.5 3v10M10.5 3v10M3 5.5h10M3 10.5h10" />
                  </svg>
                </button>
                <button
                  type="button"
                  class="tw-sym-btn"
                  title="New session"
                  aria-label="New session"
                  onClick={() => void newSessionOn(host())}
                >
                  <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round">
                    <path d="M8 3.2v9.6M3.2 8h9.6" />
                  </svg>
                </button>
              </div>
            </div>

            <Show when={hostsMenuOpen()}>
              <div class="tw-hosts-pop">
                <button
                  type="button"
                  class="tw-pop-item"
                  onClick={() => {
                    setHostsMenuOpen(false);
                    void refreshAllHosts(false);
                  }}
                >
                  <span>↻ Refresh All Hosts</span>
                </button>
                <For each={orderedHosts()}>
                  {(h) => (
                    <button
                      type="button"
                      class="tw-pop-item"
                      onClick={() => {
                        setHostsMenuOpen(false);
                        setHost(h.alias);
                        localStorage.setItem(HOST_KEY, h.alias);
                        void refreshHost(h.alias, false);
                      }}
                    >
                      <span classList={{ "tw-health-dot": true, ok: h.reachable && !hostErrors()[h.alias] }} />
                      <span>{hostLabel(h.alias)}</span>
                    </button>
                  )}
                </For>
              </div>
            </Show>

            <div class="tw-filter-row">
              <div class="tw-search-pill">
                <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" aria-hidden="true">
                  <circle cx="7" cy="7" r="4.5" />
                  <path d="m10.5 10.5 3 3" stroke-linecap="round" />
                </svg>
                <input
                  class="tw-search-input"
                  placeholder="Filter spaces & agents…"
                  value={filterQuery()}
                  onInput={(e) => setFilterQuery(e.currentTarget.value)}
                />
              </div>
              <button
                type="button"
                classList={{ "tw-sym-btn": true, "tw-filter-spark": true, active: agentsOnly() }}
                title="Filter sidebar to coding agents (⌘⇧A for Mission Control)"
                aria-label="Filter agents"
                onClick={() => setAgentsOnly((v) => !v)}
              >
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linejoin="round">
                  <path d="m12 3 1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9Z" />
                </svg>
              </button>
            </div>

            {/* Zone 1: Multi-Host Spaces Tree */}
            <div class="tw-spaces-scroll">
              <For each={orderedHosts()}>
                {(h) => {
                  const snap = () => snapshotsByHost()[h.alias];
                  const isOk = () => h.reachable && !hostErrors()[h.alias];
                  const q = () => filterQuery().trim().toLowerCase();

                  return (
                    <div class="tw-host-block">
                      <div class="tw-host-head">
                        <span class="tw-host-ico">
                          <Show
                            when={h.alias === "local"}
                            fallback={
                              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65">
                                <circle cx="12" cy="12" r="8.5" />
                                <path d="M3.8 12h16.4M12 3.5a12.5 12.5 0 0 1 0 17M12 3.5a12.5 12.5 0 0 0 0 17" />
                              </svg>
                            }
                          >
                            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round">
                              <rect x="3" y="4" width="18" height="12" rx="2" />
                              <path d="M2 19h20" />
                            </svg>
                          </Show>
                        </span>
                        <span class="tw-host-name">{hostLabel(h.alias)}</span>
                        <Show when={h.alias !== "local" && isOk()}>
                          <span class="tw-host-rtt">live</span>
                        </Show>
                        <div class="tw-host-right">
                          <span classList={{ "tw-health-dot": true, ok: isOk() }} />
                          <button
                            type="button"
                            class="tw-mini-op"
                            title={`New session on ${hostLabel(h.alias)}`}
                            onClick={() => void newSessionOn(h.alias)}
                          >
                            +
                          </button>
                        </div>
                      </div>

                      <For each={snap()?.sessions ?? []}>
                        {(sess) => {
                          const sessWins = () =>
                            (snap()?.windows ?? []).filter((w) => w.session_id === sess.id);

                          return (
                            <div class="tw-sess-block">
                              <div class="tw-sess-label-row">
                                <Show
                                  when={!(renaming()?.hostAlias === h.alias && renaming()?.kind === "session" && renaming()?.id === sess.id)}
                                  fallback={
                                    <input
                                      class="tw-rename-input"
                                      value={renameDraft()}
                                      onInput={(e) => setRenameDraft(e.currentTarget.value)}
                                      onBlur={() => void commitRename()}
                                      onKeyDown={(e) => {
                                        if (e.key === "Enter") void commitRename();
                                        if (e.key === "Escape") setRenaming(null);
                                      }}
                                      autofocus
                                    />
                                  }
                                >
                                  <span
                                    class="tw-sess-label"
                                    onDblClick={() => {
                                      setRenaming({ hostAlias: h.alias, kind: "session", id: sess.id });
                                      setRenameDraft(sess.name);
                                    }}
                                  >
                                    {sess.name}
                                  </span>
                                </Show>
                                <div class="tw-sess-ops">
                                  <button
                                    type="button"
                                    class="tw-mini-op"
                                    title="New window"
                                    onClick={() => void newWindowInSession(h.alias, sess.id)}
                                  >
                                    +
                                  </button>
                                  <button
                                    type="button"
                                    class="tw-mini-op danger"
                                    title="Kill session"
                                    onClick={() => void killTarget(h.alias, "session", sess.id)}
                                  >
                                    ×
                                  </button>
                                </div>
                              </div>

                              <For each={sessWins()}>
                                {(win, idx) => {
                                  const winBlocks = () =>
                                    (snap()?.blocks ?? []).filter((b) => b.window_id === win.id);
                                  const meta = () => smartWindowTitle(win, winBlocks(), idx());
                                  const st = () => highestBlockStatus(winBlocks());
                                  const panesN = () => countLeaves(win.layout);
                                  const hasAgent = () => winBlocks().some((b) => detectAgent(b) != null);
                                  const matchesFilter = () => {
                                    if (agentsOnly() && !hasAgent()) return false;
                                    const query = q();
                                    if (!query) return true;
                                    return `${meta().title} ${sess.name} ${hostLabel(h.alias)}`.toLowerCase().includes(query);
                                  };
                                  const isWinActive = () => host() === h.alias && activeWindowId() === win.id;

                                  return (
                                    <Show when={matchesFilter()}>
                                      <div
                                        classList={{ "tw-win-card": true, active: isWinActive() }}
                                        onClick={() => selectTarget(h.alias, win)}
                                      >
                                        <span classList={{ "tw-avatar": true, attention: st()?.state === "blocked" }}>
                                          {meta().initial}
                                        </span>
                                        <Show
                                          when={!(renaming()?.hostAlias === h.alias && renaming()?.kind === "window" && renaming()?.id === win.id)}
                                          fallback={
                                            <input
                                              class="tw-rename-input"
                                              value={renameDraft()}
                                              onClick={(e) => e.stopPropagation()}
                                              onInput={(e) => setRenameDraft(e.currentTarget.value)}
                                              onBlur={() => void commitRename()}
                                              onKeyDown={(e) => {
                                                if (e.key === "Enter") void commitRename();
                                                if (e.key === "Escape") setRenaming(null);
                                              }}
                                              autofocus
                                            />
                                          }
                                        >
                                          <span
                                            class="tw-win-title"
                                            onDblClick={(e) => {
                                              e.stopPropagation();
                                              setRenaming({ hostAlias: h.alias, kind: "window", id: win.id });
                                              setRenameDraft(meta().title);
                                            }}
                                          >
                                            {meta().title}
                                          </span>
                                        </Show>
                                        <div class="tw-win-ops" onClick={(e) => e.stopPropagation()}>
                                          <button
                                            type="button"
                                            class="tw-mini-op danger"
                                            title="Close window"
                                            onClick={() => void killTarget(h.alias, "window", win.id)}
                                          >
                                            ×
                                          </button>
                                        </div>
                                        <Show when={panesN() > 1} fallback={<Show when={st()}><span class={`tw-status-dot ${st()!.state}`} /></Show>}>
                                          <span class="tw-count-pill">{panesN()}</span>
                                        </Show>
                                      </div>
                                    </Show>
                                  );
                                }}
                              </For>
                            </div>
                          );
                        }}
                      </For>
                    </div>
                  );
                }}
              </For>
            </div>

            {/* Zone 2: LIVE AGENTS */}
            <div class="tw-agents-zone">
              <button
                type="button"
                class="tw-agents-head"
                title="Open Agent Mission Control (⌘⇧A)"
                onClick={() => togglePanel("mission")}
              >
                <span>LIVE AGENTS</span>
                <span class="tw-count-pill">{liveAgents().length}</span>
              </button>
              <div class="tw-agents-scroll">
                <Show when={groupedAgents().length > 0} fallback={<div class="tw-empty">No live agents</div>}>
                  <For each={groupedAgents()}>
                    {(grp) => (
                      <div>
                        <div class="tw-agent-group-head">
                          <span class="tw-agent-cwd">• {grp.cwdShort}</span>
                          <Show when={grp.isRemote}>
                            <span class="tw-agent-remote">{grp.hostDisplay}</span>
                          </Show>
                        </div>
                        <For each={grp.items}>
                          {(item) => {
                            const active = () => host() === item.hostAlias && activeBlockId() === item.block.id;
                            const glyph = () =>
                              item.agent.state === "done"
                                ? "✓"
                                : item.agent.state === "blocked"
                                  ? "!"
                                  : item.agent.state === "error"
                                    ? "✕"
                                    : item.agent.state === "working"
                                      ? "●"
                                      : "○";
                            return (
                              <button
                                type="button"
                                classList={{ "tw-agent-row": true, active: active() }}
                                onClick={() => {
                                  const win = snapshotsByHost()[item.hostAlias]?.windows.find((w) => w.id === item.windowId);
                                  if (win) selectTarget(item.hostAlias, win, item.block.id);
                                }}
                              >
                                <span class={`tw-agent-glyph ${item.agent.state}`}>{glyph()}</span>
                                <span class="tw-agent-label">
                                  {item.agent.name}
                                  {item.agent.detail ? ` · ${item.agent.detail}` : ""}
                                </span>
                                <span class="tw-agent-age">{item.age}</span>
                              </button>
                            );
                          }}
                        </For>
                      </div>
                    )}
                  </For>
                </Show>
              </div>
            </div>

            {/* Zone 3: Settings, Shortcuts & 5-Button Tool Dock */}
            <div class="tw-util-foot">
              <div class="tw-util-rows">
                <button
                  type="button"
                  class="tw-util-row"
                  onClick={() => togglePanel("settings")}
                >
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round">
                    <circle cx="12" cy="12" r="3" />
                    <path d="M19.4 15a1.6 1.6 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.6 1.6 0 0 0-1.8-.3 1.6 1.6 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.2a1.6 1.6 0 0 0-1-1.5 1.6 1.6 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.6 1.6 0 0 0 .3-1.8 1.6 1.6 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.2a1.6 1.6 0 0 0 1.5-1 1.6 1.6 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.6 1.6 0 0 0 1.8.3h.1a1.6 1.6 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.2a1.6 1.6 0 0 0 1 1.5 1.6 1.6 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.6 1.6 0 0 0-.3 1.8v.1a1.6 1.6 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.2a1.6 1.6 0 0 0-1.5 1Z" />
                  </svg>
                  <span class="tw-util-row-label">Settings</span>
                  <span class={`tw-health-dot ${overallHealth()}`} />
                  <span class="tw-util-row-key">⌘,</span>
                </button>
                <button
                  type="button"
                  class="tw-util-row"
                  onClick={() => togglePanel("cheatsheet")}
                >
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round">
                    <rect x="2.5" y="5.5" width="19" height="13" rx="2.5" />
                    <path d="M6.5 10h2M11 10h2M15.5 10h2M7 14.5h10" />
                  </svg>
                  <span class="tw-util-row-label">Shortcuts</span>
                  <span class="tw-util-row-key">⌘/</span>
                </button>
              </div>

              <div class="tw-tool-dock" role="toolbar" aria-label="Tachyon tools">
                <button
                  type="button"
                  classList={{ "tw-dock-btn": true, active: modal() === "mission" }}
                  title="Agent Mission Control (⌘⇧A)"
                  aria-label="Agent Mission Control"
                  onClick={() => togglePanel("mission")}
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M4 13h16M7 13l2-6h6l2 6M8 13v4M16 13v4M10 17h4" />
                  </svg>
                </button>
                <button
                  type="button"
                  classList={{ "tw-dock-btn": true, active: modal() === "neutrino" }}
                  title="Neutrino (⌘⇧N)"
                  aria-label="Neutrino"
                  onClick={() => togglePanel("neutrino")}
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M4 16V8l6.5 8V8M14 8v8h6" />
                  </svg>
                </button>
                <button
                  type="button"
                  classList={{ "tw-dock-btn": true, active: modal() === "cheatsheet" }}
                  title="Cheatsheet & Shortcuts (⌘/)"
                  aria-label="Cheatsheet"
                  onClick={() => togglePanel("cheatsheet")}
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M9.5 9.2a2.6 2.6 0 1 1 3.7 2.4c-.9.4-1.2 1-1.2 2v.4M12 17.5h.01" />
                    <circle cx="12" cy="12" r="9" />
                  </svg>
                </button>
                <button
                  type="button"
                  classList={{ "tw-dock-btn": true, active: modal() === "fairy" }}
                  title="Fairy (⌥⌘I)"
                  aria-label="Fairy"
                  onClick={() => togglePanel("fairy")}
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round">
                    <path d="m12 3 1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9Z" />
                  </svg>
                </button>
                <button
                  type="button"
                  classList={{ "tw-dock-btn": true, active: modal() === "sysmon" }}
                  title="System Monitor (⌥⌘U)"
                  aria-label="System Monitor"
                  onClick={() => togglePanel("sysmon")}
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M12 13v-2M5 12a7 7 0 1 1 14 0M12 13l3.5-3.5" />
                    <circle cx="12" cy="12" r="9" />
                  </svg>
                </button>
              </div>
            </div>
          </aside>
        </Show>

        {/* Right Frameless Split Stage */}
        <div class="tw-stage-wrap">
          <Show when={!sidebarOpen() && !props.tiled}>
            <button
              type="button"
              class="tw-sym-btn tw-float-sidebar-btn"
              title="Show Tachyon sidebar"
              onClick={toggleSidebar}
            >
              ◧
            </button>
          </Show>

          <div class="tw-stage">
            <Show
              when={activeStageKey()}
              keyed
              fallback={
                <div class="tw-empty">
                  {hostErrors()[host()]
                    ? `Tachyon (${hostLabel(host())}): ${hostErrors()[host()]}`
                    : "Connecting to Tachyon…"}
                </div>
              }
            >
              {(_key) => {
                const w = activeWindow();
                if (!w) return null;
                return zoomed() && activeBlockId()
                  ? renderLeaf(activeBlockId()!, firstLeaf(w.layout))
                  : renderNode(w.layout, w.id, [], firstLeaf(w.layout));
              }}
            </Show>
          </div>

          <Show when={findOpen()}>
            <div class="tw-find-bar">
              <div class="tw-find-head">
                <input
                  class="tw-find-input"
                  placeholder="Find in terminal…"
                  value={findQuery()}
                  autofocus
                  onInput={(e) => {
                    setFindQuery(e.currentTarget.value);
                    void runFind(e.currentTarget.value);
                  }}
                />
                <button type="button" class="tw-mini-op" onClick={() => setFindOpen(false)}>
                  ×
                </button>
              </div>
              <pre class="tw-find-results">{findText() || "Type to filter capture…"}</pre>
            </div>
          </Show>

          <Show when={toast()}>
            {(t) => <div class="tw-toast">{t()}</div>}
          </Show>

          <Show when={drawerOpen()}>
            <div class="tw-drawer">
              <div class="tw-drawer-head">
                <div class="tw-tabs">
                  <button
                    type="button"
                    classList={{ "tw-btn": true, active: drawerTab() === "receipts" }}
                    onClick={() => setDrawerTab("receipts")}
                  >
                    Receipts &amp; Chart ({receipts().length})
                  </button>
                  <button
                    type="button"
                    classList={{ "tw-btn": true, active: drawerTab() === "rewind" }}
                    onClick={() => setDrawerTab("rewind")}
                  >
                    Rewind ({rewindPoints().length})
                  </button>
                </div>
                <button type="button" class="tw-mini-op" onClick={() => setDrawerOpen(false)}>
                  ×
                </button>
              </div>
              <div class="tw-drawer-body">
                <Show
                  when={drawerTab() === "receipts"}
                  fallback={
                    <Show when={rewindPoints().length > 0} fallback={<div class="tw-empty">No rewind snapshots yet.</div>}>
                      <div class="tw-rewind-box">
                        <div class="tw-rewind-bar">
                          <input
                            type="range"
                            min={0}
                            max={Math.max(0, rewindPoints().length - 1)}
                            value={rewindIdx()}
                            onInput={async (e) => {
                              const idx = Number(e.currentTarget.value);
                              setRewindIdx(idx);
                              const pt = rewindPoints()[idx];
                              if (pt && activeBlockId()) {
                                const f = await tachyonRewindFrame(host(), activeBlockId()!, pt.seq, true, false).catch(() => null);
                                if (!disposed) setRewindFrame(f);
                              }
                            }}
                          />
                          <span class="tw-receipt-meta">seq #{rewindPoints()[rewindIdx()]?.seq ?? 0}</span>
                        </div>
                        <pre class="tw-pre">{rewindFrame()?.text ?? "(empty snapshot)"}</pre>
                      </div>
                    </Show>
                  }
                >
                  <For each={receipts()} fallback={<div class="tw-empty">No command receipts recorded yet.</div>}>
                    {(r) => (
                      <div class="tw-receipt-row">
                        <span classList={{ "tw-receipt-chip": true, ok: r.exit_code === 0, fail: r.exit_code != null && r.exit_code !== 0 }}>
                          {r.exit_code === 0 ? "✓ 0" : `✕ ${r.exit_code ?? "?"}`}
                        </span>
                        <span class="tw-receipt-cmdline">{r.cmdline || "(command)"}</span>
                        <span class="tw-receipt-meta">{formatDurationUs(r.wall_us)}</span>
                      </div>
                    )}
                  </For>
                </Show>
              </div>
            </div>
          </Show>

          <Show when={modal()}>
            {(m) => {
              const title = () =>
                m() === "mission"
                  ? "Agent Mission Control"
                  : m() === "neutrino"
                    ? "Neutrino"
                    : m() === "cheatsheet"
                      ? "Tachyon Shortcuts"
                      : m() === "fairy"
                        ? "Fairy"
                        : m() === "sysmon"
                          ? "System Monitor"
                          : "Tachyon Settings";
              return (
                <div
                  classList={{
                    "tw-corner-card": true,
                    wide: m() === "cheatsheet" || m() === "mission",
                    compact: m() === "settings",
                    "above-drawer": drawerOpen(),
                  }}
                  role="dialog"
                  aria-label={title()}
                >
                  <div class="tw-card-head">
                    <span>{title()}</span>
                    <div class="tw-card-head-actions">
                      <Show when={m() === "fairy"}>
                        <button type="button" class="tw-btn" onClick={() => void resetFairy()}>
                          New
                        </button>
                      </Show>
                      <button type="button" class="tw-mini-op" title="Close (Esc)" onClick={() => setModal(null)}>
                        ×
                      </button>
                    </div>
                  </div>

                  <div class="tw-card-body">
                    <Show when={m() === "mission"}>
                      <div class="tw-tabs">
                        {(["all", "working", "attention"] as const).map((f) => (
                          <button
                            type="button"
                            classList={{ "tw-btn": true, active: missionFilter() === f }}
                            onClick={() => setMissionFilter(f)}
                          >
                            {f === "all" ? "All" : f === "working" ? "Working" : "Attention"}
                          </button>
                        ))}
                      </div>
                      <For
                        each={liveAgents().filter((it) =>
                          missionFilter() === "all"
                            ? true
                            : missionFilter() === "working"
                              ? it.agent.state === "working"
                              : it.agent.state === "blocked" || it.agent.state === "error",
                        )}
                        fallback={<div class="tw-empty">No agents match this filter.</div>}
                      >
                        {(item) => (
                          <div class="tw-receipt-row">
                            <span class={`tw-status-dot ${item.agent.state}`} />
                            <span class="tw-receipt-cmdline">
                              <strong>{item.agent.name}</strong> ({item.hostDisplay} · {item.cwdShort})
                              {item.agent.detail ? ` — ${item.agent.detail}` : ""}
                            </span>
                            <button
                              type="button"
                              class="tw-btn"
                              onClick={async () => {
                                const cap = await tachyonCapture(item.hostAlias, item.block.id, 24, false).catch(() => "");
                                setMissionPreview(cap);
                              }}
                            >
                              Peek
                            </button>
                            <button
                              type="button"
                              class="tw-btn active"
                              onClick={() => {
                                const win = snapshotsByHost()[item.hostAlias]?.windows.find((w) => w.id === item.windowId);
                                if (win) selectTarget(item.hostAlias, win, item.block.id);
                                setModal(null);
                              }}
                            >
                              Focus
                            </button>
                          </div>
                        )}
                      </For>
                      <Show when={missionPreview()}>
                        <pre class="tw-pre">{missionPreview()}</pre>
                      </Show>
                    </Show>

                    <Show when={m() === "neutrino"}>
                      <div class="tw-tabs">
                        <button type="button" class="tw-btn" onClick={() => void runNeutrinoCmd("ntr status")}>
                          ntr status
                        </button>
                        <button type="button" class="tw-btn" onClick={() => void runNeutrinoCmd("ntr mirror status")}>
                          ntr mirror status
                        </button>
                        <button type="button" class="tw-btn" onClick={() => void runNeutrinoCmd("git status -sb")}>
                          git status -sb
                        </button>
                      </div>
                      <pre class="tw-pre">{neutrinoOut() || "Click a command above to run it in the focused pane and preview output."}</pre>
                    </Show>

                    <Show when={m() === "cheatsheet"}>
                      <div class="tw-sheet-grid">
                        <For each={CHEATSHEET_GROUPS}>
                          {(grp) => (
                            <div class="tw-sheet-cat">
                              <div class="tw-sheet-cat-title">{grp.category}</div>
                              <For each={grp.items}>
                                {(it) => (
                                  <button
                                    type="button"
                                    class="tw-sheet-row"
                                    onClick={() => it.id && runActionById(it.id)}
                                  >
                                    <span>{it.title}</span>
                                    <span class="tw-sheet-kbd">{it.keys}</span>
                                  </button>
                                )}
                              </For>
                            </div>
                          )}
                        </For>
                      </div>
                    </Show>

                    <Show when={m() === "fairy"}>
                      <div class="tw-fairy-quick">
                        <For each={FAIRY_QUICK}>
                          {(q) => (
                            <button
                              type="button"
                              class="tw-btn"
                              disabled={fairyBusy()}
                              onClick={() => void askFairy(q.prompt)}
                            >
                              {q.label}
                            </button>
                          )}
                        </For>
                      </div>
                      <div class="tw-fairy-feed">
                        <For
                          each={fairyMsgs()}
                          fallback={
                            <div class="tw-empty">
                              Ask Fairy about this terminal — your active pane output is attached automatically.
                            </div>
                          }
                        >
                          {(msg) => <div class={`tw-fairy-msg ${msg.role}`}>{msg.text}</div>}
                        </For>
                      </div>
                      <div class="tw-fairy-composer">
                        <input
                          class="tw-fairy-input"
                          placeholder="Ask Fairy about this terminal…"
                          value={fairyInput()}
                          autofocus
                          onInput={(e) => setFairyInput(e.currentTarget.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" && !e.shiftKey) {
                              e.preventDefault();
                              const q = fairyInput();
                              setFairyInput("");
                              void askFairy(q);
                            }
                          }}
                        />
                        <Show
                          when={fairyBusy()}
                          fallback={
                            <button
                              type="button"
                              class="tw-btn active"
                              disabled={!fairyInput().trim()}
                              onClick={() => {
                                const q = fairyInput();
                                setFairyInput("");
                                void askFairy(q);
                              }}
                            >
                              Ask
                            </button>
                          }
                        >
                          <button type="button" class="tw-btn active" onClick={stopFairy}>
                            Stop
                          </button>
                        </Show>
                      </div>
                    </Show>

                    <Show when={m() === "settings"}>
                      <div class="tw-setting-row">
                        <span>Terminal font size (applies to new panes)</span>
                        <div class="tw-tabs">
                          <button
                            type="button"
                            class="tw-btn"
                            onClick={() => {
                              const next = Math.max(9, fontSize() - 1);
                              setFontSize(next);
                              localStorage.setItem(FONT_SIZE_KEY, String(next));
                            }}
                          >
                            −
                          </button>
                          <span class="tw-receipt-meta">{fontSize()} px</span>
                          <button
                            type="button"
                            class="tw-btn"
                            onClick={() => {
                              const next = Math.min(24, fontSize() + 1);
                              setFontSize(next);
                              localStorage.setItem(FONT_SIZE_KEY, String(next));
                            }}
                          >
                            +
                          </button>
                        </div>
                      </div>
                      <div class="tw-setting-row">
                        <span>Show minimal per-pane headers</span>
                        <button
                          type="button"
                          classList={{ "tw-btn": true, active: showPaneHeaders() }}
                          onClick={() => {
                            const next = !showPaneHeaders();
                            setShowPaneHeaders(next);
                            localStorage.setItem(PANE_HEADERS_KEY, next ? "1" : "0");
                          }}
                        >
                          {showPaneHeaders() ? "On" : "Off"}
                        </button>
                      </div>
                      <div class="tw-setting-row">
                        <span>Show bottom key hints strip</span>
                        <button
                          type="button"
                          classList={{ "tw-btn": true, active: showKeyHints() }}
                          onClick={() => {
                            const next = !showKeyHints();
                            setShowKeyHints(next);
                            localStorage.setItem(KEY_HINTS_KEY, next ? "1" : "0");
                          }}
                        >
                          {showKeyHints() ? "On" : "Off"}
                        </button>
                      </div>
                      <div class="tw-setting-row">
                        <span>Hosts ({orderedHosts().length})</span>
                        <button type="button" class="tw-btn" onClick={() => void refreshAllHosts(false)}>
                          ↻ Refresh All
                        </button>
                      </div>
                    </Show>

                    <Show when={m() === "sysmon"}>
                      <Suspense fallback={<div class="tw-empty">Sampling telemetry…</div>}>
                        <TachyonSysMon
                          hostLabel={hostLabel("local")}
                          onOpenResources={
                            props.onNavigate
                              ? () => {
                                  props.onNavigate?.(RESOURCES_URL);
                                  setModal(null);
                                }
                              : undefined
                          }
                        />
                      </Suspense>
                    </Show>
                  </div>
                </div>
              );
            }}
          </Show>
        </div>
      </div>

      {/* Bottom Key Hints Bar */}
      <Show when={showKeyHints()}>
        <footer class="tw-hints-bar" aria-label="Tachyon key hints">
          <For each={HINT_ITEMS}>
            {(h) => (
              <button type="button" class="tw-hint-btn" onClick={() => runActionById(h.id)}>
                <span class="tw-hint-key">{h.key}</span>
                <span class="tw-hint-label">{h.label}</span>
              </button>
            )}
          </For>
        </footer>
      </Show>
    </div>
  );
};

export default TachyonWorkspace;
