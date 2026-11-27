import "./TachyonWorkspace.css";

import {
  type Component,
  For,
  Show,
  Suspense,
  createEffect,
  createMemo,
  createSignal,
  lazy,
  on,
  onCleanup,
  onMount,
} from "solid-js";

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
  tachyonFocus,
  tachyonHosts,
  tachyonKill,
  tachyonReceipts,
  tachyonRename,
  tachyonResizeRatio,
  tachyonRewindFrame,
  tachyonRewindList,
  tachyonSessionNew,
  tachyonSplit,
  tachyonState,
  tachyonSubscribe,
  tachyonWindowNew,
} from "./tachyon/ipc";

const TachyonView = lazy(() => import("./TachyonView"));

const HOST_KEY = "flux.tachyon.workspaceHost";
const SIDEBAR_KEY = "flux.tachyon.workspaceSidebar";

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

function formatDurationUs(us: number): string {
  if (us < 1000) return `${us}µs`;
  if (us < 1_000_000) return `${Math.round(us / 1000)}ms`;
  const secs = us / 1_000_000;
  return secs < 60 ? `${secs.toFixed(1)}s` : `${Math.floor(secs / 60)}m${Math.round(secs % 60)}s`;
}

function formatBytes(bytes: number | null): string {
  if (bytes == null) return "";
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export interface TachyonWorkspaceProps {
  tabId: number;
  active: boolean;
  visible: boolean;
  tiled?: boolean;
}

const TachyonWorkspace: Component<TachyonWorkspaceProps> = (props) => {
  const [hosts, setHosts] = createSignal<HostSummary[]>([]);
  const [host, setHost] = createSignal<string>(localStorage.getItem(HOST_KEY) || "local");
  const [snapshot, setSnapshot] = createSignal<ServerSnapshot | null>(null);
  const [activeSessionId, setActiveSessionId] = createSignal<string | null>(null);
  const [activeWindowId, setActiveWindowId] = createSignal<string | null>(null);
  const [activeBlockId, setActiveBlockId] = createSignal<string | null>(null);
  const [connError, setConnError] = createSignal<string | null>(null);
  const [dragRatio, setDragRatio] = createSignal<{ key: string; ratio: number } | null>(null);
  const [zoomed, setZoomed] = createSignal(false);

  const savedSidebar = localStorage.getItem(SIDEBAR_KEY);
  const [sidebarPref, setSidebarPref] = createSignal<boolean>(savedSidebar !== "0");
  const sidebarOpen = () => !props.tiled && sidebarPref();

  // Inline rename state for sessions and windows.
  const [renaming, setRenaming] = createSignal<{ kind: "session" | "window"; id: string } | null>(null);
  const [renameDraft, setRenameDraft] = createSignal("");

  // Receipts & Rewind inspector drawer state.
  const [inspectorOpen, setInspectorOpen] = createSignal(false);
  const [inspectorTab, setInspectorTab] = createSignal<"receipts" | "rewind">("receipts");
  const [receipts, setReceipts] = createSignal<CommandReceipt[]>([]);
  const [rewindPoints, setRewindPoints] = createSignal<RewindPoint[]>([]);
  const [rewindIdx, setRewindIdx] = createSignal(0);
  const [rewindFrame, setRewindFrame] = createSignal<RewindFrame | null>(null);
  const [inspectorBusy, setInspectorBusy] = createSignal(false);

  const blockSessions = new Map<string, number>();
  let nextSubSession = 0xe000_0000 + ((props.tabId & 0xffff) << 8);
  let disposed = false;

  const sessionForBlock = (blockId: string, isPrimary: boolean): number => {
    const existing = blockSessions.get(blockId);
    if (existing !== undefined) return existing;
    const assigned =
      isPrimary && ![...blockSessions.values()].includes(props.tabId)
        ? props.tabId
        : ++nextSubSession;
    blockSessions.set(blockId, assigned);
    return assigned;
  };

  const syncSelectionFromSnapshot = (snap: ServerSnapshot) => {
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

    const winBlockIds = new Set(
      snap.blocks.filter((b) => b.window_id === curWin.id).map((b) => b.id),
    );
    const curBlock = activeBlockId();
    if (!curBlock || !winBlockIds.has(curBlock)) {
      const nextBlock = winBlockIds.has(curWin.focused_block)
        ? curWin.focused_block
        : firstLeaf(curWin.layout);
      setActiveBlockId(nextBlock);
    }
  };

  const refreshState = async (targetHost = host(), ensureSession = false) => {
    try {
      setConnError(null);
      let snap = await tachyonState(targetHost);
      if (disposed || targetHost !== host()) return;
      if (ensureSession && snap.sessions.length === 0) {
        await tachyonSessionNew({ host: targetHost, name: "hadron" });
        snap = await tachyonState(targetHost);
        if (disposed || targetHost !== host()) return;
      }
      setSnapshot(snap);
      syncSelectionFromSnapshot(snap);
    } catch (err) {
      if (!disposed) {
        setConnError(err instanceof Error ? err.message : String(err));
      }
    }
  };

  const connectHost = async (targetHost: string) => {
    setHost(targetHost);
    localStorage.setItem(HOST_KEY, targetHost);
    setActiveSessionId(null);
    setActiveWindowId(null);
    setActiveBlockId(null);
    setZoomed(false);
    await refreshState(targetHost, true);
    void tachyonSubscribe(targetHost).catch(() => {});
  };

  onMount(() => {
    let refreshTimer: number | null = null;
    let unEvent: (() => void) | null = null;

    (async () => {
      try {
        const list = await tachyonHosts();
        if (!disposed) setHosts(list);
      } catch {
        // Ignore host enumeration errors in non-daemon environments.
      }
      await refreshState(host(), true);
      void tachyonSubscribe(host()).catch(() => {});

      try {
        unEvent = await onTachyonEvent((payload) => {
          if (disposed || payload.host !== host()) return;
          if (refreshTimer !== null) clearTimeout(refreshTimer);
          refreshTimer = window.setTimeout(() => void refreshState(host(), false), 40);
        });
      } catch {
        // Non-Tauri preview environments may skip events.
      }
    })();

    onCleanup(() => {
      disposed = true;
      if (refreshTimer !== null) clearTimeout(refreshTimer);
      unEvent?.();
    });
  });

  const blocksById = createMemo(() => {
    const m = new Map<string, BlockInfo>();
    for (const b of snapshot()?.blocks ?? []) m.set(b.id, b);
    return m;
  });

  const activeSession = createMemo(() => {
    const snap = snapshot();
    const sid = activeSessionId();
    return snap && sid ? snap.sessions.find((s) => s.id === sid) ?? null : null;
  });

  const activeWindow = createMemo(() => {
    const snap = snapshot();
    const wid = activeWindowId();
    return snap && wid ? snap.windows.find((w) => w.id === wid) ?? null : null;
  });

  const leafCount = createMemo(() => {
    const w = activeWindow();
    return w ? countLeaves(w.layout) : 0;
  });

  createEffect(() => {
    if (leafCount() <= 1 && zoomed()) setZoomed(false);
  });

  const loadInspector = async (tab = inspectorTab(), bid = activeBlockId()) => {
    if (!inspectorOpen() || !bid) return;
    setInspectorBusy(true);
    try {
      if (tab === "receipts") {
        const list = await tachyonReceipts(host(), bid, 30);
        if (!disposed) setReceipts(list);
      } else {
        const pts = await tachyonRewindList(host(), bid);
        if (disposed) return;
        setRewindPoints(pts);
        if (pts.length > 0) {
          const latestIdx = pts.length - 1;
          setRewindIdx(latestIdx);
          const frame = await tachyonRewindFrame(host(), bid, pts[latestIdx]!.seq, true, false);
          if (!disposed) setRewindFrame(frame);
        } else {
          setRewindFrame(null);
        }
      }
    } catch {
      if (!disposed) {
        if (tab === "receipts") setReceipts([]);
        else setRewindFrame(null);
      }
    } finally {
      if (!disposed) setInspectorBusy(false);
    }
  };

  createEffect(
    on([inspectorOpen, inspectorTab, activeBlockId], ([open, tab, bid]) => {
      if (open && bid) void loadInspector(tab, bid);
    }),
  );

  const selectRewindIdx = async (idx: number) => {
    const bid = activeBlockId();
    const pt = rewindPoints()[idx];
    setRewindIdx(idx);
    if (!bid || !pt) return;
    try {
      const frame = await tachyonRewindFrame(host(), bid, pt.seq, true, false);
      if (!disposed) setRewindFrame(frame);
    } catch {
      /* keep previous frame */
    }
  };

  const focusBlock = (blockId: string) => {
    setActiveBlockId(blockId);
    const wid = activeWindowId();
    if (wid) void tachyonFocus(host(), wid, blockId).catch(() => {});
  };

  const selectWindow = (win: WindowInfo) => {
    setActiveSessionId(win.session_id);
    setActiveWindowId(win.id);
    const nextBlock = win.focused_block || firstLeaf(win.layout);
    setActiveBlockId(nextBlock);
    setZoomed(false);
    void tachyonFocus(host(), win.id, nextBlock).catch(() => {});
  };

  const newSession = async () => {
    const created = await tachyonSessionNew({ host: host() }).catch(() => null);
    if (!created) return;
    setActiveSessionId(created.session.id);
    setActiveWindowId(created.window.id);
    setActiveBlockId(created.block.id);
    setZoomed(false);
    await refreshState(host(), false);
  };

  const newWindowInSession = async (sessionId: string) => {
    const res = await tachyonWindowNew({ host: host(), sessionId }).catch(() => null);
    if (!res) return;
    setActiveSessionId(sessionId);
    setActiveWindowId(res.window.id);
    setActiveBlockId(res.block.id);
    setZoomed(false);
    await refreshState(host(), false);
  };

  const newWindow = async () => {
    const sid = activeSessionId();
    if (!sid) {
      await newSession();
      return;
    }
    await newWindowInSession(sid);
  };

  const splitBlock = async (blockId: string, dir: "right" | "down") => {
    const res = await tachyonSplit({ host: host(), blockId, dir }).catch(() => null);
    if (!res) return;
    setActiveWindowId(res.window.id);
    setActiveBlockId(res.block.id);
    setZoomed(false);
    await refreshState(host(), false);
  };

  const killTarget = async (kind: "block" | "window" | "session", id: string) => {
    await tachyonKill(host(), kind, id).catch(() => {});
    if (kind === "block" && leafCount() <= 2) setZoomed(false);
    await refreshState(host(), false);
  };

  const beginRename = (kind: "session" | "window", id: string, currentName: string) => {
    setRenaming({ kind, id });
    setRenameDraft(currentName);
  };

  const commitRename = async () => {
    const cur = renaming();
    if (!cur) return;
    const next = renameDraft().trim();
    setRenaming(null);
    if (!next) return;
    await tachyonRename(host(), cur.kind, cur.id, next).catch(() => {});
    await refreshState(host(), false);
  };

  const toggleSidebar = () => {
    const next = !sidebarPref();
    setSidebarPref(next);
    localStorage.setItem(SIDEBAR_KEY, next ? "1" : "0");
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
        refreshState(host(), false),
      );
    };

    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  const renderLeaf = (bid: string, firstId: string) => {
    const blk = () => blocksById().get(bid);
    const st = () => blk()?.status ?? null;
    const receipt = () => blk()?.last_receipt ?? null;
    const multi = () => leafCount() > 1;

    return (
      <div
        classList={{ "tw-pane": true, active: activeBlockId() === bid }}
        onPointerDown={() => focusBlock(bid)}
      >
        <div class="tw-pane-head">
          <div class="tw-pane-head-left">
            <span class={`tw-dot ${st()?.state ?? ""}`} />
            <span class="tw-pane-cwd" title={blk()?.cwd ?? ""}>
              {blk()?.label || shortCwd(blk()?.cwd)}
            </span>
            <Show when={st() && st()!.state !== "idle"} fallback={
              <Show when={blk()?.command_running && blk()?.command}>
                <span class="tw-pane-cmd" title={blk()?.command ?? ""}>{blk()?.command}</span>
              </Show>
            }>
              <span class={`tw-status-pill ${st()!.state}`} title={st()!.msg ?? st()!.state}>
                {st()!.app ? `${st()!.app}: ` : ""}
                {st()!.msg || st()!.state}
              </span>
            </Show>
          </div>

          <div class="tw-pane-head-right">
            <Show when={receipt()}>
              {(r) => (
                <span
                  classList={{
                    "tw-receipt-chip": true,
                    ok: r().exit_code === 0,
                    fail: r().exit_code != null && r().exit_code !== 0,
                  }}
                  title={r().cmdline ?? "Last command"}
                >
                  {r().exit_code === 0 ? "✓" : `✕ ${r().exit_code ?? "?"}`} {formatDurationUs(r().wall_us)}
                </span>
              )}
            </Show>

            <div class="tw-pane-ops">
              <button
                type="button"
                class="tw-mini-op"
                title="Split right"
                aria-label="Split right"
                onClick={(e) => {
                  e.stopPropagation();
                  void splitBlock(bid, "right");
                }}
              >
                ◫
              </button>
              <button
                type="button"
                class="tw-mini-op"
                title="Split down"
                aria-label="Split down"
                onClick={(e) => {
                  e.stopPropagation();
                  void splitBlock(bid, "down");
                }}
              >
                ⊟
              </button>
              <button
                type="button"
                class="tw-mini-op"
                title="Receipts & rewind"
                aria-label="Receipts and rewind"
                onClick={(e) => {
                  e.stopPropagation();
                  focusBlock(bid);
                  setInspectorOpen(true);
                }}
              >
                ↺
              </button>
              <Show when={multi()}>
                <button
                  type="button"
                  class="tw-mini-op danger"
                  title="Close pane"
                  aria-label="Close pane"
                  onClick={(e) => {
                    e.stopPropagation();
                    void killTarget("block", bid);
                  }}
                >
                  ×
                </button>
              </Show>
            </div>
          </div>
        </div>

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
                  background={!multi() && !props.tiled}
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
    if (node.type === "leaf") {
      return renderLeaf(node.block_id, firstId);
    }

    const horizontal = node.dir === "right";
    const key = path.map((b) => (b ? "1" : "0")).join(",");
    const ratio = () => {
      const d = dragRatio();
      return d && d.key === key ? d.ratio : node.ratio;
    };
    let boxEl!: HTMLDivElement;

    return (
      <div
        ref={boxEl}
        class="tw-split"
        style={{ "flex-direction": horizontal ? "row" : "column" }}
      >
        <div
          style={{
            display: "flex",
            "min-width": 0,
            "min-height": 0,
            "flex-grow": String(ratio()),
            "flex-basis": "0",
            "flex-shrink": "1",
          }}
        >
          {renderNode(node.a, windowId, [...path, false], firstId)}
        </div>
        <div
          classList={{ "tw-seam": true, vert: horizontal }}
          title="Drag to resize"
          onPointerDown={(e) => startRatioDrag(e, windowId, path, horizontal, ratio(), boxEl)}
        />
        <div
          style={{
            display: "flex",
            "min-width": 0,
            "min-height": 0,
            "flex-grow": String(1 - ratio()),
            "flex-basis": "0",
            "flex-shrink": "1",
          }}
        >
          {renderNode(node.b, windowId, [...path, true], firstId)}
        </div>
      </div>
    );
  };

  return (
    <div class="tw-shell">
      <Show when={sidebarOpen()}>
        <aside class="tw-side" aria-label="Tachyon overview">
          <div class="tw-side-head">
            <div class="tw-brand">
              <img class="tw-brand-icon" src="/app-tachyon.png" alt="" />
              <div class="tw-brand-meta">
                <span class="tw-brand-title">Tachyon</span>
                <span class="tw-brand-sub">
                  {hosts().length || 1} host{hosts().length === 1 ? "" : "s"} ·{" "}
                  {snapshot()?.blocks.length ?? 0} panes
                </span>
              </div>
            </div>
            <div class="tw-side-actions">
              <button
                type="button"
                class="tw-btn icon"
                title="Refresh Tachyon state"
                aria-label="Refresh Tachyon state"
                onClick={() => void refreshState(host(), false)}
              >
                ↻
              </button>
              <button
                type="button"
                class="tw-btn"
                title="New Tachyon session"
                onClick={() => void newSession()}
              >
                + Session
              </button>
            </div>
          </div>

          <div class="tw-side-scroll">
            <Show when={hosts().length > 0}>
              <div>
                <div class="tw-sec-label">Hosts</div>
                <div class="tw-hosts">
                  <For each={hosts()}>
                    {(h) => (
                      <button
                        type="button"
                        classList={{ "tw-host-row": true, active: host() === h.alias }}
                        onClick={() => void connectHost(h.alias)}
                      >
                        <span classList={{ "tw-reach-dot": true, ok: h.reachable }} />
                        <span>{h.alias}</span>
                        <span class="tw-host-kind">{h.kind}</span>
                      </button>
                    )}
                  </For>
                </div>
              </div>
            </Show>

            <div>
              <div class="tw-sec-label">
                <span>Sessions &amp; Windows</span>
                <span>{snapshot()?.sessions.length ?? 0}</span>
              </div>
              <Show
                when={(snapshot()?.sessions.length ?? 0) > 0}
                fallback={<div class="tw-empty">No active sessions.</div>}
              >
                <div class="tw-sessions">
                  <For each={snapshot()?.sessions ?? []}>
                    {(sess) => {
                      const sessWins = () =>
                        (snapshot()?.windows ?? []).filter((w) => w.session_id === sess.id);
                      const sessBlocks = () =>
                        (snapshot()?.blocks ?? []).filter((b) => b.session_id === sess.id);
                      const sessStatus = () => highestBlockStatus(sessBlocks());
                      const isRenamingSess = () =>
                        renaming()?.kind === "session" && renaming()?.id === sess.id;

                      return (
                        <div class="tw-sess-group">
                          <div class="tw-sess-row">
                            <span class={`tw-dot ${sessStatus()?.state ?? ""}`} />
                            <Show
                              when={!isRenamingSess()}
                              fallback={
                                <form
                                  class="tw-rename-form"
                                  onSubmit={(e) => {
                                    e.preventDefault();
                                    void commitRename();
                                  }}
                                >
                                  <input
                                    class="tw-rename-input"
                                    value={renameDraft()}
                                    onInput={(e) => setRenameDraft(e.currentTarget.value)}
                                    onBlur={() => void commitRename()}
                                    onKeyDown={(e) => e.key === "Escape" && setRenaming(null)}
                                    autofocus
                                  />
                                </form>
                              }
                            >
                              <span
                                class="tw-sess-name"
                                title="Double-click to rename session"
                                onDblClick={() => beginRename("session", sess.id, sess.name)}
                                onClick={() => {
                                  const firstWin = sessWins()[0];
                                  if (firstWin) selectWindow(firstWin);
                                }}
                              >
                                {sess.name}
                              </span>
                            </Show>
                            <div class="tw-row-ops">
                              <button
                                type="button"
                                class="tw-mini-op"
                                title="Rename session"
                                aria-label="Rename session"
                                onClick={() => beginRename("session", sess.id, sess.name)}
                              >
                                ✎
                              </button>
                              <button
                                type="button"
                                class="tw-mini-op"
                                title="New window in session"
                                aria-label="New window in session"
                                onClick={() => void newWindowInSession(sess.id)}
                              >
                                +
                              </button>
                              <button
                                type="button"
                                class="tw-mini-op danger"
                                title="Kill session"
                                aria-label="Kill session"
                                onClick={() => void killTarget("session", sess.id)}
                              >
                                ×
                              </button>
                            </div>
                          </div>

                          <For each={sessWins()}>
                            {(win, idx) => {
                              const winBlocks = () =>
                                (snapshot()?.blocks ?? []).filter((b) => b.window_id === win.id);
                              const winStatus = () => highestBlockStatus(winBlocks());
                              const panesN = () => countLeaves(win.layout);
                              const isRenamingWin = () =>
                                renaming()?.kind === "window" && renaming()?.id === win.id;
                              const label = () => win.name || `win ${idx() + 1}`;

                              return (
                                <div
                                  classList={{ "tw-win-row": true, active: activeWindowId() === win.id }}
                                  onClick={() => selectWindow(win)}
                                >
                                  <span class={`tw-dot ${winStatus()?.state ?? ""}`} />
                                  <Show
                                    when={!isRenamingWin()}
                                    fallback={
                                      <form
                                        class="tw-rename-form"
                                        onClick={(e) => e.stopPropagation()}
                                        onSubmit={(e) => {
                                          e.preventDefault();
                                          void commitRename();
                                        }}
                                      >
                                        <input
                                          class="tw-rename-input"
                                          value={renameDraft()}
                                          onInput={(e) => setRenameDraft(e.currentTarget.value)}
                                          onBlur={() => void commitRename()}
                                          onKeyDown={(e) => e.key === "Escape" && setRenaming(null)}
                                          autofocus
                                        />
                                      </form>
                                    }
                                  >
                                    <div class="tw-win-main">
                                      <div class="tw-win-top">
                                        <span class="tw-win-title">{label()}</span>
                                        <Show when={panesN() > 1}>
                                          <span class="tw-pane-badge">{panesN()}</span>
                                        </Show>
                                      </div>
                                      <Show when={winStatus() || winBlocks()[0]?.cwd}>
                                        <div class="tw-win-sub">
                                          {winStatus()
                                            ? `${winStatus()!.app || winStatus()!.state}: ${winStatus()!.msg || winStatus()!.state}`
                                            : shortCwd(winBlocks()[0]?.cwd)}
                                        </div>
                                      </Show>
                                    </div>
                                  </Show>
                                  <div class="tw-row-ops" onClick={(e) => e.stopPropagation()}>
                                    <button
                                      type="button"
                                      class="tw-mini-op"
                                      title="Rename window"
                                      aria-label="Rename window"
                                      onClick={() => beginRename("window", win.id, label())}
                                    >
                                      ✎
                                    </button>
                                    <button
                                      type="button"
                                      class="tw-mini-op danger"
                                      title="Kill window"
                                      aria-label="Kill window"
                                      onClick={() => void killTarget("window", win.id)}
                                    >
                                      ×
                                    </button>
                                  </div>
                                </div>
                              );
                            }}
                          </For>
                        </div>
                      );
                    }}
                  </For>
                </div>
              </Show>
            </div>
          </div>
        </aside>
      </Show>

      <div class="tw-main">
        <div class="tw-topbar">
          <div class="tw-topbar-left">
            <Show when={!props.tiled}>
              <button
                type="button"
                classList={{ "tw-btn": true, icon: true, active: sidebarOpen() }}
                title="Toggle Tachyon overview sidebar"
                aria-label="Toggle Tachyon overview sidebar"
                onClick={toggleSidebar}
              >
                ◧
              </button>
            </Show>
            <div class="tw-crumb">
              <span>{host()}</span>
              <Show when={activeSession()}>
                {(s) => (
                  <>
                    <span class="tw-crumb-sep">/</span>
                    <strong>{s().name}</strong>
                  </>
                )}
              </Show>
              <Show when={activeWindow()}>
                {(w) => (
                  <>
                    <span class="tw-crumb-sep">/</span>
                    <span>{w().name || "window"}</span>
                  </>
                )}
              </Show>
              <Show when={leafCount() > 1}>
                <span class="tw-pane-badge">{leafCount()} panes</span>
              </Show>
            </div>
          </div>

          <div class="tw-topbar-right">
            <button
              type="button"
              class="tw-btn"
              title="Split focused pane right"
              onClick={() => {
                const bid = activeBlockId();
                if (bid) void splitBlock(bid, "right");
              }}
            >
              Split →
            </button>
            <button
              type="button"
              class="tw-btn"
              title="Split focused pane down"
              onClick={() => {
                const bid = activeBlockId();
                if (bid) void splitBlock(bid, "down");
              }}
            >
              Split ↓
            </button>
            <button
              type="button"
              class="tw-btn"
              title="New window in active session"
              onClick={() => void newWindow()}
            >
              + Window
            </button>
            <Show when={leafCount() > 1}>
              <button
                type="button"
                classList={{ "tw-btn": true, active: zoomed() }}
                title="Zoom focused pane"
                onClick={() => setZoomed((z) => !z)}
              >
                {zoomed() ? "Unzoom" : "Zoom"}
              </button>
            </Show>
            <button
              type="button"
              classList={{ "tw-btn": true, active: inspectorOpen() }}
              title="Toggle command receipts & rewind inspector"
              onClick={() => setInspectorOpen((v) => !v)}
            >
              Receipts &amp; Rewind
            </button>
            <Show when={leafCount() > 1}>
              <button
                type="button"
                class="tw-btn danger"
                title="Close focused pane"
                onClick={() => {
                  const bid = activeBlockId();
                  if (bid) void killTarget("block", bid);
                }}
              >
                Close pane
              </button>
            </Show>
          </div>
        </div>

        <div class="tw-stage">
          <Show
            when={!connError()}
            fallback={
              <div class="term-col-error">
                <span>Tachyon unavailable: {connError()}</span>
                <button
                  type="button"
                  class="tw-btn"
                  onClick={() => void refreshState(host(), true)}
                >
                  Retry connection
                </button>
              </div>
            }
          >
            <Show
              when={activeWindow()}
              fallback={<div class="tw-empty">Connecting to Tachyon…</div>}
            >
              {(w) =>
                zoomed() && activeBlockId()
                  ? renderLeaf(activeBlockId()!, firstLeaf(w().layout))
                  : renderNode(w().layout, w().id, [], firstLeaf(w().layout))
              }
            </Show>
          </Show>
        </div>

        <Show when={inspectorOpen()}>
          <div class="tw-drawer">
            <div class="tw-drawer-head">
              <div class="tw-tabs">
                <button
                  type="button"
                  classList={{ "tw-btn": true, active: inspectorTab() === "receipts" }}
                  onClick={() => setInspectorTab("receipts")}
                >
                  Receipts ({receipts().length})
                </button>
                <button
                  type="button"
                  classList={{ "tw-btn": true, active: inspectorTab() === "rewind" }}
                  onClick={() => setInspectorTab("rewind")}
                >
                  Rewind ({rewindPoints().length})
                </button>
              </div>
              <div class="tw-side-actions">
                <button
                  type="button"
                  class="tw-btn icon"
                  title="Reload inspector"
                  aria-label="Reload inspector"
                  onClick={() => void loadInspector()}
                >
                  ↻
                </button>
                <button
                  type="button"
                  class="tw-btn icon"
                  title="Close inspector"
                  aria-label="Close inspector"
                  onClick={() => setInspectorOpen(false)}
                >
                  ×
                </button>
              </div>
            </div>

            <div class="tw-drawer-body">
              <Show when={!inspectorBusy()} fallback={<div class="tw-empty">Loading…</div>}>
                <Show
                  when={inspectorTab() === "receipts"}
                  fallback={
                    <Show
                      when={rewindPoints().length > 0}
                      fallback={<div class="tw-empty">No rewind snapshots recorded for this pane yet.</div>}
                    >
                      <div class="tw-rewind-box">
                        <div class="tw-rewind-bar">
                          <input
                            type="range"
                            min={0}
                            max={Math.max(0, rewindPoints().length - 1)}
                            value={rewindIdx()}
                            onInput={(e) => void selectRewindIdx(Number(e.currentTarget.value))}
                          />
                          <span class="tw-receipt-meta">
                            seq #{rewindPoints()[rewindIdx()]?.seq ?? 0} ·{" "}
                            {Math.round((rewindPoints()[rewindIdx()]?.age_ms ?? 0) / 1000)}s ago
                          </span>
                          <Show when={rewindFrame()?.text}>
                            <button
                              type="button"
                              class="tw-btn"
                              onClick={() =>
                                void navigator.clipboard.writeText(rewindFrame()?.text ?? "")
                              }
                            >
                              Copy frame
                            </button>
                          </Show>
                        </div>
                        <pre class="tw-rewind-pre">
                          {rewindFrame()?.text ?? "(empty frame snapshot)"}
                        </pre>
                      </div>
                    </Show>
                  }
                >
                  <Show
                    when={receipts().length > 0}
                    fallback={<div class="tw-empty">No command receipts recorded for this pane yet.</div>}
                  >
                    <div class="tw-receipt-list">
                      <For each={receipts()}>
                        {(r) => (
                          <div class="tw-receipt-row">
                            <span
                              classList={{
                                "tw-receipt-chip": true,
                                ok: r.exit_code === 0,
                                fail: r.exit_code != null && r.exit_code !== 0,
                              }}
                            >
                              {r.exit_code === 0 ? "✓ 0" : `✕ ${r.exit_code ?? "?"}`}
                            </span>
                            <span class="tw-receipt-cmdline" title={r.cmdline ?? ""}>
                              {r.cmdline || "(command)"}
                            </span>
                            <span class="tw-receipt-meta">
                              {formatDurationUs(r.wall_us)}
                              {r.peak_bytes ? ` · ${formatBytes(r.peak_bytes)}` : ""}
                            </span>
                            <Show when={r.cmdline}>
                              <button
                                type="button"
                                class="tw-btn"
                                onClick={() => void navigator.clipboard.writeText(r.cmdline ?? "")}
                              >
                                Copy
                              </button>
                            </Show>
                          </div>
                        )}
                      </For>
                    </div>
                  </Show>
                </Show>
              </Show>
            </div>
          </div>
        </Show>
      </div>
    </div>
  );
};

export default TachyonWorkspace;
