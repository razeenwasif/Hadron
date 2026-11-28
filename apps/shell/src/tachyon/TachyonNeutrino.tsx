import {
  type Component,
  For,
  Match,
  Show,
  Switch,
  createEffect,
  createMemo,
  createSignal,
  on,
  onCleanup,
  onMount,
} from "solid-js";

import {
  type NeutrinoMirror,
  type NeutrinoRun,
  type NeutrinoSnapshot,
  tachyonNeutrinoAction,
  tachyonNeutrinoGitDiff,
  tachyonNeutrinoRunDetail,
  tachyonNeutrinoSnapshot,
} from "./ipc";

function shortenHome(p: string): string {
  return p.replace(/^\/Users\/[^/]+/, "~").replace(/^\/home\/[^/]+/, "~");
}

function shellQuoteSingle(p: string): string {
  return `'${p.replace(/'/g, "'\\''")}'`;
}

export interface TachyonNeutrinoProps {
  host: string;
  cwd: string | null;
  onRunInTerminal: (cmd: string) => void;
  onOpenUrl?: (url: string) => void;
}

function runGlyph(state: string): { glyph: string; cls: string } {
  switch (state) {
    case "success":
      return { glyph: "✓", cls: "ok" };
    case "failure":
      return { glyph: "✕", cls: "fail" };
    case "running":
      return { glyph: "●", cls: "running" };
    case "waiting":
      return { glyph: "⏸", cls: "warn" };
    case "queued":
      return { glyph: "○", cls: "muted" };
    default:
      return { glyph: "–", cls: "muted" };
  }
}

const TachyonNeutrino: Component<TachyonNeutrinoProps> = (props) => {
  const [snap, setSnap] = createSignal<NeutrinoSnapshot | null>(null);
  const [tab, setTab] = createSignal<"repo" | "repos" | "mirrors">("repo");
  const [loading, setLoading] = createSignal(false);
  const [actionBusy, setActionBusy] = createSignal(false);
  const [note, setNote] = createSignal<string | null>(null);

  const [mirrorExpanded, setMirrorExpanded] = createSignal(false);
  const [expandedMirrors, setExpandedMirrors] = createSignal<Set<string>>(new Set());
  const [branchPickerOpen, setBranchPickerOpen] = createSignal(false);
  const [newBranchName, setNewBranchName] = createSignal("");
  const [commitsExpanded, setCommitsExpanded] = createSignal(false);
  const [repoFilter, setRepoFilter] = createSignal("");
  const [prComposerOpen, setPrComposerOpen] = createSignal(false);
  const [prTitle, setPrTitle] = createSignal("");
  const [prSource, setPrSource] = createSignal("");
  const [prTarget, setPrTarget] = createSignal("");
  const [mergeStrategy, setMergeStrategy] = createSignal<"merge" | "squash" | "rebase" | "ff">("merge");
  const [confirmMergePrKey, setConfirmMergePrKey] = createSignal<string | null>(null);
  const [confirmClosePrKey, setConfirmClosePrKey] = createSignal<string | null>(null);
  const [changesExpanded, setChangesExpanded] = createSignal(true);
  const [workflowsExpanded, setWorkflowsExpanded] = createSignal(false);
  const [commitMsg, setCommitMsg] = createSignal("");
  const [confirmDiscardPath, setConfirmDiscardPath] = createSignal<string | null>(null);

  const [diffTarget, setDiffTarget] = createSignal<string | null>(null);
  const [diffText, setDiffText] = createSignal("");
  const [diffLoading, setDiffLoading] = createSignal(false);

  const [expandedRunKey, setExpandedRunKey] = createSignal<string | null>(null);
  const [runDetailText, setRunDetailText] = createSignal("");
  const [runDetailLoading, setRunDetailLoading] = createSignal(false);

  const [expandedPrKey, setExpandedPrKey] = createSignal<string | null>(null);
  const [prDetailText, setPrDetailText] = createSignal("");
  const [prDetailLoading, setPrDetailLoading] = createSignal(false);

  const [confirmApproveKey, setConfirmApproveKey] = createSignal<string | null>(null);
  const [confirmRejectKey, setConfirmRejectKey] = createSignal<string | null>(null);

  let disposed = false;
  let loadGen = 0;

  const refresh = async (silent = false) => {
    const gen = ++loadGen;
    if (!silent) setLoading(true);
    try {
      const next = await tachyonNeutrinoSnapshot(props.cwd, props.host);
      if (!disposed && gen === loadGen) setSnap(next);
    } catch (e) {
      if (!disposed && gen === loadGen) {
        setNote(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (!disposed && gen === loadGen) setLoading(false);
    }
  };

  createEffect(
    on([() => props.host, () => props.cwd], () => {
      setDiffTarget(null);
      setBranchPickerOpen(false);
      setPrComposerOpen(false);
      setExpandedRunKey(null);
      setExpandedPrKey(null);
      setConfirmDiscardPath(null);
      setConfirmApproveKey(null);
      setConfirmRejectKey(null);
      setConfirmMergePrKey(null);
      setConfirmClosePrKey(null);
      void refresh();
    }),
  );

  onMount(() => {
    const timer = window.setInterval(() => {
      if (!document.hidden) void refresh(true);
    }, 30_000);
    onCleanup(() => {
      disposed = true;
      clearInterval(timer);
    });
  });

  const isLocal = () => props.host === "local";

  const showNote = (msg: string) => {
    setNote(msg);
    window.setTimeout(() => {
      if (!disposed) setNote((cur) => (cur === msg ? null : cur));
    }, 3500);
  };

  const runAction = async (opts: {
    action:
      | "push"
      | "pull"
      | "stage"
      | "stage_all"
      | "commit"
      | "unstage"
      | "discard"
      | "checkout"
      | "branch_create"
      | "stash"
      | "stash_pop"
      | "mirror_now"
      | "rerun"
      | "approve"
      | "reject"
      | "cancel"
      | "pr_merge"
      | "pr_close"
      | "pr_create"
      | "start_workflow";
    repo?: string | null;
    number?: number | null;
    path?: string | null;
    extra?: string | null;
    successMsg?: string;
    onSuccess?: () => void;
  }) => {
    setActionBusy(true);
    try {
      const msg = await tachyonNeutrinoAction({
        action: opts.action,
        cwd: props.cwd,
        repo: opts.repo,
        number: opts.number,
        path: opts.path,
        extra: opts.extra,
      });
      opts.onSuccess?.();
      showNote(opts.successMsg || msg);
      await refresh(true);
    } catch (e) {
      showNote(e instanceof Error ? e.message : String(e));
    } finally {
      if (!disposed) setActionBusy(false);
    }
  };

  const toggleDiff = async (path: string) => {
    if (!props.cwd) return;
    if (diffTarget() === path) {
      setDiffTarget(null);
      return;
    }
    setDiffTarget(path);
    setDiffText("");
    setDiffLoading(true);
    try {
      const txt = await tachyonNeutrinoGitDiff(props.cwd, path);
      if (!disposed && diffTarget() === path) setDiffText(txt);
    } catch (e) {
      if (!disposed && diffTarget() === path) setDiffText(String(e));
    } finally {
      if (!disposed) setDiffLoading(false);
    }
  };

  const toggleRunPeek = async (run: NeutrinoRun, repoOverride?: string | null) => {
    const repo = repoOverride ?? run.repo ?? null;
    const key = `${repo ?? "_"}:${run.number}`;
    if (expandedRunKey() === key) {
      setExpandedRunKey(null);
      return;
    }
    setExpandedRunKey(key);
    setRunDetailText("");
    setRunDetailLoading(true);
    try {
      const detail = await tachyonNeutrinoRunDetail(repo, run.number, props.cwd);
      if (!disposed && expandedRunKey() === key) setRunDetailText(detail);
    } catch (e) {
      if (!disposed && expandedRunKey() === key) setRunDetailText(String(e));
    } finally {
      if (!disposed) setRunDetailLoading(false);
    }
  };

  const togglePrPeek = async (repo: string | null, number: number, keyOverride?: string) => {
    const key = keyOverride ?? `${repo ?? "_"}#${number}`;
    if (expandedPrKey() === key) {
      setExpandedPrKey(null);
      return;
    }
    setExpandedPrKey(key);
    setConfirmMergePrKey(null);
    setConfirmClosePrKey(null);
    setPrDetailText("");
    setPrDetailLoading(true);
    try {
      const detail = await tachyonNeutrinoAction({
        action: "pr_show",
        cwd: props.cwd,
        repo,
        number,
      });
      if (!disposed && expandedPrKey() === key) setPrDetailText(detail);
    } catch (e) {
      if (!disposed && expandedPrKey() === key) setPrDetailText(String(e));
    } finally {
      if (!disposed) setPrDetailLoading(false);
    }
  };

  const submitBranchCreate = () => {
    const branch = newBranchName().trim();
    if (!branch || actionBusy()) return;
    void runAction({
      action: "branch_create",
      extra: branch,
      successMsg: `Created & switched to ${branch}`,
      onSuccess: () => {
        setNewBranchName("");
        setBranchPickerOpen(false);
      },
    });
  };

  const submitPrCreate = () => {
    const title = prTitle().trim();
    const src = (prSource().trim() || snap()?.repo?.branch || "").trim();
    const tgt = prTarget().trim();
    if (!title || !src || actionBusy()) return;
    const branchSpec = tgt ? `${src}->${tgt}` : src;
    void runAction({
      action: "pr_create",
      path: branchSpec,
      extra: title,
      successMsg: `Created PR from ${src}`,
      onSuccess: () => {
        setPrTitle("");
        setPrTarget("");
        setPrComposerOpen(false);
      },
    });
  };

  const renderPrActionBar = (prRepo: string | null, prNumber: number, key: string) => (
    <div class="tw-ntr-pr-actions">
      <select
        class="tw-ntr-select"
        aria-label="Merge strategy"
        value={mergeStrategy()}
        onChange={(e) =>
          setMergeStrategy(e.currentTarget.value as "merge" | "squash" | "rebase" | "ff")
        }
      >
        <option value="merge">merge</option>
        <option value="squash">squash</option>
        <option value="rebase">rebase</option>
        <option value="ff">ff</option>
      </select>
      <Show
        when={confirmMergePrKey() === key}
        fallback={
          <button
            type="button"
            class="tw-btn"
            disabled={actionBusy()}
            onClick={() => {
              setConfirmClosePrKey(null);
              setConfirmMergePrKey(key);
            }}
          >
            Merge
          </button>
        }
      >
        <button
          type="button"
          class="tw-btn active"
          disabled={actionBusy()}
          onClick={() => {
            const strat = mergeStrategy();
            setConfirmMergePrKey(null);
            void runAction({
              action: "pr_merge",
              repo: prRepo,
              number: prNumber,
              extra: strat,
              successMsg: `Merged #${prNumber} (${strat})`,
            });
          }}
        >
          Confirm
        </button>
      </Show>
      <Show
        when={confirmClosePrKey() === key}
        fallback={
          <button
            type="button"
            class="tw-mini-btn danger"
            disabled={actionBusy()}
            onClick={() => {
              setConfirmMergePrKey(null);
              setConfirmClosePrKey(key);
            }}
          >
            Close
          </button>
        }
      >
        <button
          type="button"
          class="tw-mini-btn danger active"
          disabled={actionBusy()}
          onClick={() => {
            setConfirmClosePrKey(null);
            void runAction({
              action: "pr_close",
              repo: prRepo,
              number: prNumber,
              successMsg: `Closed #${prNumber}`,
            });
          }}
        >
          Sure?
        </button>
      </Show>
    </div>
  );

  const toggleMirrorCard = (repo: string) => {
    setExpandedMirrors((prev) => {
      const next = new Set(prev);
      if (next.has(repo)) next.delete(repo);
      else next.add(repo);
      return next;
    });
  };

  const mirrorFor = (repoName: string): NeutrinoMirror | null =>
    snap()?.mirrors.find((m) => m.repo.toLowerCase() === repoName.toLowerCase()) ?? null;

  const mirrorWebFor = (repoName: string): string | null => mirrorFor(repoName)?.web_url ?? null;

  const activeRepos = createMemo(() => (snap()?.repos ?? []).filter((r) => r.exists));
  const filteredRepos = createMemo(() => {
    const q = repoFilter().trim().toLowerCase();
    if (!q) return activeRepos();
    return activeRepos().filter(
      (r) =>
        r.name.toLowerCase().includes(q) ||
        r.branch.toLowerCase().includes(q) ||
        r.path.toLowerCase().includes(q),
    );
  });

  const stagedCount = createMemo(() => snap()?.repo?.changed.filter((f) => f.staged).length ?? 0);
  const dispatchableWorkflows = createMemo(() =>
    (snap()?.workflows ?? []).filter((w) => w.dispatchable),
  );
  const failingMirrorCount = createMemo(
    () => (snap()?.mirrors ?? []).filter((m) => m.status !== "ok").length,
  );
  const sortedMirrors = createMemo(() =>
    [...(snap()?.mirrors ?? [])].sort((a, b) => {
      const af = a.status !== "ok" ? 0 : 1;
      const bf = b.status !== "ok" ? 0 : 1;
      if (af !== bf) return af - bf;
      return a.repo.localeCompare(b.repo);
    }),
  );

  const syncSummary = createMemo(() => {
    const r = snap()?.repo;
    if (!r) return "";
    if (!r.upstream) return "no upstream";
    if (r.ahead === 0 && r.behind === 0) return `up to date with ${r.upstream}`;
    return `↑${r.ahead} ↓${r.behind} against ${r.upstream}`;
  });

  const submitCommit = () => {
    const msg = commitMsg().trim();
    if (!msg || stagedCount() === 0 || actionBusy()) return;
    void runAction({
      action: "commit",
      extra: msg,
      successMsg: "Committed staged changes",
      onSuccess: () => setCommitMsg(""),
    });
  };

  const renderRunRow = (run: NeutrinoRun, keyPrefix: string) => {
    const mark = runGlyph(run.state);
    const repo = run.repo ?? null;
    const key = `${repo ?? "_"}:${run.number}`;
    const isOpen = () => expandedRunKey() === key;
    const canCancel = () => run.state === "running" || run.state === "queued" || run.state === "waiting";
    const logsCmd = repo ? `ntr -r ${repo} run logs ${run.number} -f` : `ntr run logs ${run.number} -f`;
    const commitBase = () => (repo ? mirrorWebFor(repo) : snap()?.mirror?.web_url ?? null);

    return (
      <div class="tw-ntr-run-wrap" data-key={`${keyPrefix}-${key}`}>
        <button
          type="button"
          classList={{ "tw-ntr-row": true, active: isOpen() }}
          onClick={() => void toggleRunPeek(run)}
        >
          <span class={`tw-ntr-glyph ${mark.cls}`}>{mark.glyph}</span>
          <span class="tw-ntr-row-main">
            <Show when={run.repo}>
              <span class="tw-ntr-repo-tag">{run.repo}</span>
            </Show>
            <span>#{run.number} {run.name}</span>
          </span>
          <Show when={run.sha && commitBase() && props.onOpenUrl}>
            <span
              role="button"
              tabIndex={0}
              class="tw-ntr-sha-btn"
              title={`Open commit ${run.sha} on GitHub`}
              onClick={(e) => {
                e.stopPropagation();
                props.onOpenUrl?.(`${commitBase()!}/commit/${run.sha!}`);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.stopPropagation();
                  props.onOpenUrl?.(`${commitBase()!}/commit/${run.sha!}`);
                }
              }}
            >
              {run.sha} ↗
            </span>
          </Show>
          <span class="tw-ntr-row-meta">
            {run.state}
            <Show when={run.ago}> · {run.ago}</Show>
          </span>
        </button>

        <Show when={isOpen()}>
          <div class="tw-ntr-peek">
            <div class="tw-ntr-peek-actions">
              <button
                type="button"
                class="tw-btn"
                disabled={actionBusy()}
                onClick={() =>
                  void runAction({
                    action: "rerun",
                    repo,
                    number: run.number,
                    successMsg: `Re-queued #${run.number}`,
                  })
                }
              >
                ↻ Re-run
              </button>
              <Show when={canCancel()}>
                <button
                  type="button"
                  class="tw-btn"
                  disabled={actionBusy()}
                  onClick={() =>
                    void runAction({
                      action: "cancel",
                      repo,
                      number: run.number,
                      successMsg: `Cancelled #${run.number}`,
                    })
                  }
                >
                  Cancel
                </button>
              </Show>
              <button
                type="button"
                class="tw-btn"
                onClick={() => props.onRunInTerminal(logsCmd)}
              >
                Follow in shell
              </button>
            </div>
            <pre class="tw-pre">
              {runDetailLoading() ? "Loading run logs…" : runDetailText() || "(no output)"}
            </pre>
          </div>
        </Show>
      </div>
    );
  };

  return (
    <div class="tw-ntr">
      {/* Top Bar: Graviton CI runner status + Nexus link + manual refresh */}
      <div class="tw-ntr-top">
        <div class="tw-ntr-top-left">
          <Show
            when={snap()?.ci}
            fallback={<span class="tw-ntr-ci-pill muted">Neutrino CLI</span>}
          >
            {(ci) => (
              <span
                classList={{
                  "tw-ntr-ci-pill": true,
                  ok: ci().graviton.toLowerCase().includes("answer"),
                }}
                title={ci().budget ?? undefined}
              >
                <span class="tw-ntr-ci-dot" />
                <span>
                  Graviton · {ci().in_use || ci().graviton}
                  {ci().queued > 0 ? ` · ${ci().queued} queued` : ""}
                </span>
              </span>
            )}
          </Show>
          <Show when={snap()?.ci?.nexus_url && props.onOpenUrl}>
            <button
              type="button"
              class="tw-btn"
              title={snap()!.ci!.nexus_url!}
              onClick={() => props.onOpenUrl?.(snap()!.ci!.nexus_url!)}
            >
              Nexus ↗
            </button>
          </Show>
        </div>

        <button
          type="button"
          class="tw-btn"
          disabled={loading()}
          title="Refresh Neutrino status"
          onClick={() => void refresh()}
        >
          {loading() ? "Refreshing…" : "↻ Refresh"}
        </button>
      </div>

      {/* Sub-navigation: This Repo vs Registered Repos vs All Mirrors Radar */}
      <div class="tw-ntr-tabs">
        <button
          type="button"
          classList={{ "tw-btn": true, active: tab() === "repo" }}
          onClick={() => setTab("repo")}
        >
          This Repo
        </button>
        <button
          type="button"
          classList={{ "tw-btn": true, active: tab() === "repos" }}
          onClick={() => setTab("repos")}
        >
          Repos ({activeRepos().length})
        </button>
        <button
          type="button"
          classList={{ "tw-btn": true, active: tab() === "mirrors" }}
          onClick={() => setTab("mirrors")}
        >
          <span>Mirrors ({snap()?.mirrors.length ?? 0})</span>
          <Show when={failingMirrorCount() > 0}>
            <span class="tw-ntr-fail-badge">{failingMirrorCount()}!</span>
          </Show>
        </button>
      </div>

      <Show when={note()}>
        {(msg) => <div class="tw-ntr-note">{msg()}</div>}
      </Show>

      <Show when={!snap() && loading()}>
        <div class="tw-empty">Reading git &amp; Neutrino status…</div>
      </Show>

      <Show when={snap()}>
        {(s) => (
          <Switch>
            <Match when={tab() === "mirrors"}>
              {/* Mirrors Radar Tab */}
              <div class="tw-ntr-list">
                <Show
                  when={sortedMirrors().length > 0}
                  fallback={<div class="tw-empty">No Neutrino mirrors reported.</div>}
                >
                  <For each={sortedMirrors()}>
                    {(mir) => {
                      const isExpanded = () => expandedMirrors().has(mir.repo);
                      return (
                        <div class="tw-ntr-mirror-card">
                          <div class="tw-ntr-mirror-card-top">
                            <button
                              type="button"
                              class="tw-ntr-row"
                              onClick={() => toggleMirrorCard(mir.repo)}
                            >
                              <span
                                classList={{
                                  "tw-ntr-ci-dot": true,
                                  ok: mir.status === "ok",
                                  fail: mir.status !== "ok",
                                }}
                              />
                              <span class="tw-ntr-row-main">
                                <strong>{mir.repo}</strong>
                                <span class="tw-ntr-row-meta">
                                  {" "}· {mir.status}
                                  <Show when={mir.synced_ago}> · copied {mir.synced_ago}</Show>
                                </span>
                              </span>
                              <Show when={mir.detail}>
                                <span class="tw-ntr-row-meta">{isExpanded() ? "▾" : "▸"}</span>
                              </Show>
                            </button>
                            <button
                              type="button"
                              class="tw-mini-btn"
                              disabled={actionBusy()}
                              title="Sync mirror now"
                              onClick={() =>
                                void runAction({
                                  action: "mirror_now",
                                  repo: mir.repo,
                                  successMsg: `Synced mirror ${mir.repo}`,
                                })
                              }
                            >
                              Sync
                            </button>
                            <Show when={mir.web_url && props.onOpenUrl}>
                              <button
                                type="button"
                                class="tw-mini-btn"
                                title={mir.web_url!}
                                onClick={() => props.onOpenUrl?.(mir.web_url!)}
                              >
                                GitHub ↗
                              </button>
                            </Show>
                          </div>
                          <Show when={isExpanded() && mir.detail}>
                            <pre class="tw-pre">{mir.detail}</pre>
                          </Show>
                        </div>
                      );
                    }}
                  </For>
                </Show>
              </div>
            </Match>

            <Match when={tab() === "repos"}>
              {/* Registered Repos Radar Tab */}
              <div class="tw-ntr-list">
                <input
                  class="tw-ntr-filter"
                  placeholder="Filter repos…"
                  value={repoFilter()}
                  onInput={(e) => setRepoFilter(e.currentTarget.value)}
                />
                <Show
                  when={filteredRepos().length > 0}
                  fallback={
                    <div class="tw-empty">
                      {activeRepos().length > 0
                        ? "No matching registered repos."
                        : "No registered Neutrino repos."}
                    </div>
                  }
                >
                  <For each={filteredRepos()}>
                    {(r) => {
                      const mir = () => mirrorFor(r.name);
                      return (
                        <div class="tw-ntr-repo-card">
                          <div class="tw-ntr-repo-head">
                            <div class="tw-ntr-repo-title">
                              <Show when={mir()}>
                                {(m) => (
                                  <span
                                    classList={{
                                      "tw-ntr-ci-dot": true,
                                      ok: m().status === "ok",
                                      fail: m().status !== "ok",
                                    }}
                                    title={`mirror ${m().status}`}
                                  />
                                )}
                              </Show>
                              <span>{r.name}</span>
                              <Show when={r.branch}>
                                <span class="tw-ntr-repo-tag">⎇ {r.branch}</span>
                              </Show>
                            </div>
                          </div>
                          <div class="tw-ntr-repo-path" title={r.path}>
                            {shortenHome(r.path)}
                          </div>
                          <div class="tw-ntr-repo-actions">
                            <button
                              type="button"
                              class="tw-mini-btn"
                              onClick={() => props.onRunInTerminal(`cd ${shellQuoteSingle(r.path)}`)}
                            >
                              cd
                            </button>
                            <Show when={mir()?.web_url && props.onOpenUrl}>
                              <button
                                type="button"
                                class="tw-mini-btn"
                                title={mir()!.web_url!}
                                onClick={() => props.onOpenUrl?.(mir()!.web_url!)}
                              >
                                GitHub ↗
                              </button>
                            </Show>
                          </div>
                        </div>
                      );
                    }}
                  </For>
                </Show>
              </div>
            </Match>

            <Match when={tab() === "repo"}>
            {/* This Repo Tab */}
            <section class="tw-ntr-sec">
              <Show
                when={s().repo}
                fallback={
                  <div class="tw-empty">
                    This pane&apos;s folder ({s().place || "~"}) is not a git repository.
                  </div>
                }
              >
                {(repo) => (
                  <>
                    <div class="tw-ntr-repo-head">
                      <Show
                        when={isLocal()}
                        fallback={<span class="tw-ntr-branch">⎇ {repo().branch}</span>}
                      >
                        <button
                          type="button"
                          class="tw-ntr-branch-btn"
                          title="Switch or create local branch"
                          disabled={actionBusy()}
                          onClick={() => setBranchPickerOpen((v) => !v)}
                        >
                          <span>⎇ {repo().branch}</span>
                          <span>{branchPickerOpen() ? "▴" : "▾"}</span>
                        </button>
                      </Show>
                      <div class="tw-ntr-repo-badges">
                        <Show when={s().mirror}>
                          {(mir) => (
                            <button
                              type="button"
                              classList={{
                                "tw-ntr-mirror-pill": true,
                                ok: mir().status === "ok",
                                fail: mir().status !== "ok",
                              }}
                              title="Toggle mirror details"
                              onClick={() => setMirrorExpanded((v) => !v)}
                            >
                              mirror {mir().status}
                            </button>
                          )}
                        </Show>
                        <Show when={s().mirror?.web_url && props.onOpenUrl}>
                          <button
                            type="button"
                            class="tw-btn"
                            onClick={() => props.onOpenUrl?.(s().mirror!.web_url!)}
                          >
                            GitHub ↗
                          </button>
                        </Show>
                      </div>
                    </div>

                    <div class="tw-ntr-subrow">
                      <span class="tw-ntr-path">{s().place}</span>
                      <span class="tw-ntr-sync">{syncSummary()}</span>
                    </div>

                    <Show when={branchPickerOpen() && isLocal()}>
                      <div class="tw-ntr-branch-list">
                        <For each={s().branches}>
                          {(b) => {
                            const isCurrent = () => b === repo().branch;
                            return (
                              <button
                                type="button"
                                classList={{ "tw-ntr-branch-opt": true, active: isCurrent() }}
                                disabled={actionBusy() || isCurrent()}
                                onClick={() => {
                                  setBranchPickerOpen(false);
                                  if (!isCurrent()) {
                                    void runAction({
                                      action: "checkout",
                                      extra: b,
                                      successMsg: `Switched to ${b}`,
                                    });
                                  }
                                }}
                              >
                                <span>{b}</span>
                                <Show when={isCurrent()}>
                                  <span>✓</span>
                                </Show>
                              </button>
                            );
                          }}
                        </For>
                        <div class="tw-ntr-branch-create">
                          <input
                            class="tw-ntr-commit-input"
                            placeholder="+ New branch…"
                            value={newBranchName()}
                            onInput={(e) => setNewBranchName(e.currentTarget.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") {
                                e.preventDefault();
                                submitBranchCreate();
                              }
                            }}
                          />
                          <button
                            type="button"
                            class="tw-mini-btn active"
                            disabled={actionBusy() || !newBranchName().trim()}
                            onClick={submitBranchCreate}
                          >
                            Create
                          </button>
                        </div>
                      </div>
                    </Show>

                    <Show when={isLocal() && (repo().ahead > 0 || repo().behind > 0)}>
                      <div class="tw-ntr-git-ops">
                        <Show when={repo().ahead > 0}>
                          <button
                            type="button"
                            class="tw-btn active"
                            disabled={actionBusy()}
                            onClick={() =>
                              void runAction({ action: "push", successMsg: "Pushed to remote" })
                            }
                          >
                            ↑ Push ({repo().ahead})
                          </button>
                        </Show>
                        <Show when={repo().behind > 0}>
                          <button
                            type="button"
                            class="tw-btn"
                            disabled={actionBusy()}
                            onClick={() =>
                              void runAction({ action: "pull", successMsg: "Pulled fast-forward" })
                            }
                          >
                            ↓ Pull ({repo().behind})
                          </button>
                        </Show>
                      </div>
                    </Show>

                    <Show when={mirrorExpanded() && s().mirror}>
                      {(mir) => (
                        <div class="tw-ntr-mirror-box">
                          <div class="tw-ntr-subrow">
                            <span>{mir().remote_url}</span>
                            <div class="tw-ntr-repo-badges">
                              <Show when={mir().synced_ago}>
                                <span>copied {mir().synced_ago}</span>
                              </Show>
                              <button
                                type="button"
                                class="tw-mini-btn"
                                disabled={actionBusy()}
                                onClick={() =>
                                  void runAction({
                                    action: "mirror_now",
                                    repo: mir().repo,
                                    successMsg: `Synced mirror ${mir().repo}`,
                                  })
                                }
                              >
                                ↻ Sync now
                              </button>
                            </div>
                          </div>
                          <Show when={mir().detail}>
                            <pre class="tw-pre">{mir().detail}</pre>
                          </Show>
                        </div>
                      )}
                    </Show>

                    <Show
                      when={repo().changed.length > 0}
                      fallback={
                        <div class="tw-ntr-stash-bar">
                          <span class="tw-ntr-clean">clean</span>
                          <Show when={isLocal() && s().stash_count > 0}>
                            <button
                              type="button"
                              class="tw-mini-btn"
                              disabled={actionBusy()}
                              onClick={() =>
                                void runAction({
                                  action: "stash_pop",
                                  successMsg: "Popped top stash",
                                })
                              }
                            >
                              Pop stash ({s().stash_count})
                            </button>
                          </Show>
                        </div>
                      }
                    >
                      <div class="tw-ntr-changes-head">
                        <button
                          type="button"
                          class="tw-ntr-changes-toggle"
                          onClick={() => setChangesExpanded((v) => !v)}
                        >
                          {changesExpanded() ? "▾" : "▸"} {repo().changed.length} changed
                        </button>
                        <div class="tw-ntr-repo-badges">
                          <Show when={isLocal() && s().stash_count > 0}>
                            <button
                              type="button"
                              class="tw-mini-btn"
                              disabled={actionBusy()}
                              title="Apply & drop top stash"
                              onClick={() =>
                                void runAction({
                                  action: "stash_pop",
                                  successMsg: "Popped top stash",
                                })
                              }
                            >
                              Pop ({s().stash_count})
                            </button>
                          </Show>
                          <Show when={isLocal()}>
                            <button
                              type="button"
                              class="tw-mini-btn"
                              disabled={actionBusy()}
                              title="Stash modified & untracked changes"
                              onClick={() =>
                                void runAction({
                                  action: "stash",
                                  successMsg: "Stashed working changes",
                                })
                              }
                            >
                              Stash
                            </button>
                          </Show>
                          <Show when={isLocal() && repo().changed.some((f) => f.unstaged)}>
                            <button
                              type="button"
                              class="tw-mini-btn"
                              disabled={actionBusy()}
                              onClick={() =>
                                void runAction({
                                  action: "stage_all",
                                  successMsg: "Staged all changes",
                                })
                              }
                            >
                              Stage all
                            </button>
                          </Show>
                        </div>
                      </div>

                      <Show when={changesExpanded()}>
                        <div class="tw-ntr-files">
                          <For each={repo().changed.slice(0, 15)}>
                            {(f) => (
                              <div class="tw-ntr-file-block">
                                <div class="tw-ntr-file-row">
                                  <span
                                    classList={{
                                      "tw-ntr-xy": true,
                                      staged: f.staged && !f.unstaged,
                                      untracked: f.xy === "??",
                                    }}
                                  >
                                    {f.xy}
                                  </span>
                                  <span class="tw-ntr-file-path" title={f.path}>
                                    {f.path}
                                  </span>
                                  <Show when={isLocal()}>
                                    <button
                                      type="button"
                                      classList={{ "tw-mini-btn": true, active: diffTarget() === f.path }}
                                      onClick={() => void toggleDiff(f.path)}
                                    >
                                      Diff
                                    </button>
                                    <Show when={f.unstaged}>
                                      <button
                                        type="button"
                                        class="tw-mini-btn"
                                        disabled={actionBusy()}
                                        title="Stage file"
                                        onClick={() =>
                                          void runAction({
                                            action: "stage",
                                            path: f.path,
                                            successMsg: `Staged ${f.path}`,
                                          })
                                        }
                                      >
                                        +
                                      </button>
                                    </Show>
                                    <Show when={f.staged}>
                                      <button
                                        type="button"
                                        class="tw-mini-btn"
                                        disabled={actionBusy()}
                                        title="Unstage file"
                                        onClick={() =>
                                          void runAction({
                                            action: "unstage",
                                            path: f.path,
                                            successMsg: `Unstaged ${f.path}`,
                                          })
                                        }
                                      >
                                        −
                                      </button>
                                    </Show>
                                    <Show
                                      when={confirmDiscardPath() === f.path}
                                      fallback={
                                        <button
                                          type="button"
                                          class="tw-mini-btn danger"
                                          disabled={actionBusy()}
                                          title="Discard changes"
                                          onClick={() => setConfirmDiscardPath(f.path)}
                                        >
                                          ✕
                                        </button>
                                      }
                                    >
                                      <button
                                        type="button"
                                        class="tw-mini-btn danger active"
                                        disabled={actionBusy()}
                                        onClick={() => {
                                          setConfirmDiscardPath(null);
                                          void runAction({
                                            action: "discard",
                                            path: f.path,
                                            successMsg: `Discarded ${f.path}`,
                                          });
                                        }}
                                      >
                                        Sure?
                                      </button>
                                    </Show>
                                  </Show>
                                </div>
                                <Show when={diffTarget() === f.path}>
                                  <pre class="tw-pre">
                                    {diffLoading() ? "Loading diff…" : diffText()}
                                  </pre>
                                </Show>
                              </div>
                            )}
                          </For>
                          <Show when={repo().changed.length > 15}>
                            <div class="tw-empty">… and {repo().changed.length - 15} more</div>
                          </Show>
                        </div>

                        <Show when={isLocal()}>
                          <div class="tw-ntr-commit-bar">
                            <input
                              class="tw-ntr-commit-input"
                              placeholder={
                                stagedCount() > 0
                                  ? `Commit ${stagedCount()} staged file(s)…`
                                  : "Stage files to commit…"
                              }
                              value={commitMsg()}
                              onInput={(e) => setCommitMsg(e.currentTarget.value)}
                              onKeyDown={(e) => {
                                if (e.key === "Enter" && !e.shiftKey) {
                                  e.preventDefault();
                                  submitCommit();
                                }
                              }}
                            />
                            <button
                              type="button"
                              class="tw-btn active"
                              disabled={actionBusy() || stagedCount() === 0 || !commitMsg().trim()}
                              onClick={submitCommit}
                            >
                              Commit
                            </button>
                          </div>
                        </Show>
                      </Show>
                    </Show>
                  </>
                )}
              </Show>
            </section>

            {/* Recent Commits */}
            <Show when={s().commits.length > 0}>
              <section class="tw-ntr-sec">
                <div class="tw-ntr-changes-head">
                  <button
                    type="button"
                    class="tw-ntr-changes-toggle"
                    onClick={() => setCommitsExpanded((v) => !v)}
                  >
                    {commitsExpanded() ? "▾" : "▸"} Recent commits ({s().commits.length})
                  </button>
                </div>
                <Show when={commitsExpanded()}>
                  <div class="tw-ntr-list">
                    <For each={s().commits}>
                      {(c) => (
                        <div class="tw-ntr-commit-row">
                          <Show
                            when={s().mirror?.web_url && props.onOpenUrl}
                            fallback={<span class="tw-ntr-commit-sha">{c.sha}</span>}
                          >
                            <button
                              type="button"
                              class="tw-ntr-sha-btn"
                              title={`Open commit ${c.sha} on GitHub`}
                              onClick={() => props.onOpenUrl?.(`${s().mirror!.web_url!}/commit/${c.sha}`)}
                            >
                              {c.sha} ↗
                            </button>
                          </Show>
                          <span class="tw-ntr-commit-subj" title={c.subject}>
                            {c.subject}
                          </span>
                          <span class="tw-ntr-commit-ago">{c.ago}</span>
                        </div>
                      )}
                    </For>
                  </div>
                </Show>
              </section>
            </Show>

            {/* Pull Requests (This Repo) */}
            <Show when={s().repo || s().prs.length > 0}>
              <section class="tw-ntr-sec">
                <div class="tw-ntr-changes-head">
                  <div class="tw-ntr-sec-title">
                    Pull requests{s().prs.length > 0 ? ` (${s().prs.length})` : ""}
                  </div>
                  <Show when={isLocal() && s().repo}>
                    <button
                      type="button"
                      class="tw-mini-btn"
                      onClick={() => {
                        const next = !prComposerOpen();
                        setPrComposerOpen(next);
                        if (next && !prSource() && s().repo?.branch) {
                          setPrSource(s().repo!.branch);
                        }
                      }}
                    >
                      {prComposerOpen() ? "Cancel" : "+ New PR"}
                    </button>
                  </Show>
                </div>

                <Show when={prComposerOpen()}>
                  <div class="tw-ntr-pr-composer">
                    <input
                      class="tw-ntr-commit-input"
                      placeholder="PR title…"
                      value={prTitle()}
                      onInput={(e) => setPrTitle(e.currentTarget.value)}
                    />
                    <div class="tw-ntr-pr-branches">
                      <input
                        class="tw-ntr-commit-input"
                        placeholder="Source branch"
                        value={prSource()}
                        onInput={(e) => setPrSource(e.currentTarget.value)}
                      />
                      <span class="tw-ntr-row-meta">→</span>
                      <input
                        class="tw-ntr-commit-input"
                        placeholder="Target (default)"
                        value={prTarget()}
                        onInput={(e) => setPrTarget(e.currentTarget.value)}
                      />
                      <button
                        type="button"
                        class="tw-btn active"
                        disabled={
                          actionBusy() ||
                          !prTitle().trim() ||
                          !(prSource().trim() || s().repo?.branch)
                        }
                        onClick={submitPrCreate}
                      >
                        Create PR
                      </button>
                    </div>
                  </div>
                </Show>

                <Show when={s().prs.length > 0}>
                  <div class="tw-ntr-list">
                    <For each={s().prs}>
                      {(pr) => {
                        const key = `self#${pr.number}`;
                        const prWebUrl = () => {
                          const base = s().mirror?.web_url;
                          return base ? `${base}/pull/${pr.number}` : null;
                        };
                        return (
                          <div class="tw-ntr-run-wrap">
                            <div class="tw-ntr-pr-row">
                              <button
                                type="button"
                                classList={{ "tw-ntr-row": true, active: expandedPrKey() === key }}
                                onClick={() => void togglePrPeek(null, pr.number, key)}
                              >
                                <span
                                  classList={{
                                    "tw-ntr-glyph": true,
                                    ok: pr.state === "open",
                                    muted: pr.state !== "open",
                                  }}
                                >
                                  {pr.state === "open" ? "◦" : "✓"}
                                </span>
                                <span class="tw-ntr-row-main">
                                  #{pr.number} {pr.title}
                                  <span class="tw-ntr-row-meta">
                                    {" "}· {pr.source} → {pr.target}
                                  </span>
                                </span>
                                <span class="tw-ntr-row-meta">
                                  {pr.state}
                                  <Show when={pr.ago}> · {pr.ago}</Show>
                                </span>
                              </button>
                              <Show when={prWebUrl() && props.onOpenUrl}>
                                <button
                                  type="button"
                                  class="tw-mini-btn"
                                  title="Open in Hadron tab"
                                  onClick={() => props.onOpenUrl?.(prWebUrl()!)}
                                >
                                  ↗
                                </button>
                              </Show>
                            </div>
                            <Show when={expandedPrKey() === key}>
                              <div class="tw-ntr-peek">
                                <Show when={pr.state === "open"}>
                                  {renderPrActionBar(null, pr.number, key)}
                                </Show>
                                <pre class="tw-pre">
                                  {prDetailLoading() ? "Loading PR…" : prDetailText() || "(empty)"}
                                </pre>
                              </div>
                            </Show>
                          </div>
                        );
                      }}
                    </For>
                  </div>
                </Show>
              </section>
            </Show>

            {/* Recent Runs & Dispatchable Workflows */}
            <Show when={s().recent_runs.length > 0 || dispatchableWorkflows().length > 0}>
              <section class="tw-ntr-sec">
                <div class="tw-ntr-changes-head">
                  <div class="tw-ntr-sec-title">Recent runs</div>
                  <Show when={dispatchableWorkflows().length > 0}>
                    <button
                      type="button"
                      class="tw-mini-btn"
                      onClick={() => setWorkflowsExpanded((v) => !v)}
                    >
                      Run workflow {workflowsExpanded() ? "▾" : "▸"}
                    </button>
                  </Show>
                </div>

                <Show when={workflowsExpanded() && dispatchableWorkflows().length > 0}>
                  <div class="tw-ntr-wf-list">
                    <For each={dispatchableWorkflows()}>
                      {(wf) => (
                        <div class="tw-ntr-wf-row">
                          <span class="tw-ntr-row-main">
                            <strong>{wf.name}</strong>
                            <Show when={wf.jobs}>
                              <span class="tw-ntr-row-meta"> · {wf.jobs}</span>
                            </Show>
                          </span>
                          <button
                            type="button"
                            class="tw-mini-btn active"
                            disabled={actionBusy()}
                            onClick={() =>
                              void runAction({
                                action: "start_workflow",
                                path: wf.name,
                                extra: s().repo?.branch ?? null,
                                successMsg: `Started ${wf.name}`,
                              })
                            }
                          >
                            ▶ Run
                          </button>
                        </div>
                      )}
                    </For>
                  </div>
                </Show>

                <div class="tw-ntr-list">
                  <For each={s().recent_runs}>
                    {(r) => renderRunRow(r, "recent")}
                  </For>
                </div>
              </section>
            </Show>

            {/* Inbox: Deploy Approvals + PRs + Running Jobs */}
            <section class="tw-ntr-sec">
              <div class="tw-ntr-sec-title">Inbox</div>
              <Show
                when={s().inbox}
                fallback={
                  <div class="tw-empty">
                    {s().error || "Unable to read Neutrino inbox."}
                  </div>
                }
              >
                {(inbox) => {
                  const isEmpty = () =>
                    inbox().approvals.length === 0 &&
                    inbox().pulls.length === 0 &&
                    inbox().running.length === 0;
                  return (
                    <Show
                      when={!isEmpty()}
                      fallback={<div class="tw-empty">Nothing needs you.</div>}
                    >
                      <div class="tw-ntr-list">
                        <For each={inbox().approvals}>
                          {(ap) => {
                            const key = `${ap.repo}:${ap.number}`;
                            return (
                              <div class="tw-ntr-approve-row">
                                <span class="tw-ntr-glyph warn">⏸</span>
                                <span class="tw-ntr-row-main">
                                  approve <strong>{ap.repo}</strong> #{ap.number}: {ap.what}
                                </span>
                                <Show
                                  when={confirmApproveKey() === key}
                                  fallback={
                                    <button
                                      type="button"
                                      class="tw-btn"
                                      onClick={() => {
                                        setConfirmRejectKey(null);
                                        setConfirmApproveKey(key);
                                      }}
                                    >
                                      Approve
                                    </button>
                                  }
                                >
                                  <button
                                    type="button"
                                    class="tw-btn active"
                                    disabled={actionBusy()}
                                    onClick={() => {
                                      setConfirmApproveKey(null);
                                      void runAction({
                                        action: "approve",
                                        repo: ap.repo,
                                        number: ap.number,
                                        successMsg: `Approved ${ap.repo} #${ap.number}`,
                                      });
                                    }}
                                  >
                                    Confirm
                                  </button>
                                </Show>
                                <Show
                                  when={confirmRejectKey() === key}
                                  fallback={
                                    <button
                                      type="button"
                                      class="tw-mini-btn danger"
                                      onClick={() => {
                                        setConfirmApproveKey(null);
                                        setConfirmRejectKey(key);
                                      }}
                                    >
                                      Reject
                                    </button>
                                  }
                                >
                                  <button
                                    type="button"
                                    class="tw-mini-btn danger active"
                                    disabled={actionBusy()}
                                    onClick={() => {
                                      setConfirmRejectKey(null);
                                      void runAction({
                                        action: "reject",
                                        repo: ap.repo,
                                        number: ap.number,
                                        successMsg: `Rejected ${ap.repo} #${ap.number}`,
                                      });
                                    }}
                                  >
                                    Sure?
                                  </button>
                                </Show>
                              </div>
                            );
                          }}
                        </For>

                        <For each={inbox().pulls}>
                          {(pr) => {
                            const key = `${pr.repo}#${pr.number}`;
                            const prWebUrl = () => {
                              const base = mirrorWebFor(pr.repo);
                              return base ? `${base}/pull/${pr.number}` : null;
                            };
                            return (
                              <div class="tw-ntr-run-wrap">
                                <div class="tw-ntr-pr-row">
                                  <button
                                    type="button"
                                    classList={{ "tw-ntr-row": true, active: expandedPrKey() === key }}
                                    onClick={() => void togglePrPeek(pr.repo, pr.number)}
                                  >
                                    <span class="tw-ntr-glyph ok">{pr.ready ? "⇡" : "◦"}</span>
                                    <span class="tw-ntr-row-main">
                                      <span class="tw-ntr-repo-tag">{pr.repo}</span> #{pr.number} {pr.title}
                                    </span>
                                    <span class="tw-ntr-row-meta">{pr.ready ? "ready" : "open"}</span>
                                  </button>
                                  <Show when={prWebUrl() && props.onOpenUrl}>
                                    <button
                                      type="button"
                                      class="tw-mini-btn"
                                      title="Open in Hadron tab"
                                      onClick={() => props.onOpenUrl?.(prWebUrl()!)}
                                    >
                                      ↗
                                    </button>
                                  </Show>
                                </div>
                                <Show when={expandedPrKey() === key}>
                                  <div class="tw-ntr-peek">
                                    {renderPrActionBar(pr.repo, pr.number, key)}
                                    <pre class="tw-pre">
                                      {prDetailLoading() ? "Loading PR…" : prDetailText() || "(empty)"}
                                    </pre>
                                  </div>
                                </Show>
                              </div>
                            );
                          }}
                        </For>

                        <For each={inbox().running}>
                          {(r) => renderRunRow(r, "inbox")}
                        </For>
                      </div>
                    </Show>
                  );
                }}
              </Show>
            </section>
            </Match>
          </Switch>
        )}
      </Show>
    </div>
  );
};

export default TachyonNeutrino;
