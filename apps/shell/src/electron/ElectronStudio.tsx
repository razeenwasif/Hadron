import {
  For,
  Match,
  Show,
  Switch,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  type Component,
  type JSX,
} from "solid-js";
import Icon from "../Icon";
import { loadKatex } from "../mathblock";
import { closeElectronStudio, electronApp, electronOpen, setElectronApp } from "../electronOpen";
import ElectronCanvas from "./ElectronCanvas";
import ElectronGraph from "./ElectronGraph";
import ElectronHome from "./ElectronHome";
import ScribeHome from "./ScribeHome";
import {
  onScribeLinksChanged,
  onScribeOpenNote,
  onScribeSwitch,
  scribeHide,
  scribePerform,
  scribeSetBounds,
  scribeShow,
} from "./ipc";
import {
  activeScribePreview,
  activeTab,
  backlinks,
  closeElectronTab,
  dirtyPaths,
  docs,
  editorMode,
  flushSave,
  inspectorOpen,
  noteByPath,
  openGraph,
  openHomeTab,
  openNote,
  openScribeCanvas,
  openScribeHome,
  openTabs,
  openWikilink,
  refreshScribe,
  refreshVault,
  scribeStat,
  scribeViewMode,
  setActiveTabId,
  setEditorMode,
  setInspectorOpen,
  setScribeViewMode,
  setSplitPath,
  splitPath,
  type StudioTab,
  switchVault,
  titleForPath,
  toggleVaultBookmark,
  toggleVaultTask,
  updateDocContent,
  vault,
} from "./state";
import "./Electron.css";

function stripFrontmatter(src: string): string {
  const s = src.startsWith("\uFEFF") ? src.slice(1) : src;
  if (!s.startsWith("---\n") && !s.startsWith("---\r\n")) return src;
  const end = s.indexOf("\n---", 3);
  if (end < 0) return src;
  return s.slice(end + 4).replace(/^\r?\n/, "");
}

function headingsOf(src: string): { level: number; text: string }[] {
  const out: { level: number; text: string }[] = [];
  let inFence = false;
  for (const line of stripFrontmatter(src).split("\n")) {
    const t = line.trim();
    if (t.startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = t.match(/^(#{1,4})\s+(.+)/);
    if (m) out.push({ level: m[1]!.length, text: m[2]!.trim() });
  }
  return out;
}

const InlineMd: Component<{ text: string }> = (props) => {
  const parts = createMemo(() => {
    const out: ({ k: "text"; v: string } | { k: "wiki"; target: string; label: string } | { k: "code"; v: string } | { k: "strong"; v: string } | { k: "em"; v: string } | { k: "mark"; v: string } | { k: "math"; v: string })[] = [];
    let rest = props.text;
    const tokenRe = /(\[\[[^\]]+\]\]|`[^`]+`|\*\*[^*]+\*\*|==[^=]+==|\$[^$\n]+\$|\*[^*\n]+\*)/;
    while (rest.length > 0) {
      const m = tokenRe.exec(rest);
      if (!m || m.index == null) {
        out.push({ k: "text", v: rest });
        break;
      }
      if (m.index > 0) out.push({ k: "text", v: rest.slice(0, m.index) });
      const tok = m[0]!;
      if (tok.startsWith("[[") && tok.endsWith("]]")) {
        const inner = tok.slice(2, -2);
        const [target, alias] = inner.split("|");
        const cleanTarget = (target ?? inner).trim();
        out.push({ k: "wiki", target: cleanTarget, label: (alias ?? cleanTarget).trim() });
      } else if (tok.startsWith("`")) {
        out.push({ k: "code", v: tok.slice(1, -1) });
      } else if (tok.startsWith("**")) {
        out.push({ k: "strong", v: tok.slice(2, -2) });
      } else if (tok.startsWith("==")) {
        out.push({ k: "mark", v: tok.slice(2, -2) });
      } else if (tok.startsWith("$")) {
        out.push({ k: "math", v: tok.slice(1, -1) });
      } else {
        out.push({ k: "em", v: tok.slice(1, -1) });
      }
      rest = rest.slice(m.index + tok.length);
    }
    return out;
  });

  return (
    <For each={parts()}>
      {(p): JSX.Element => {
        switch (p.k) {
          case "wiki": {
            const isScribe = p.target.toLowerCase().startsWith("scribe:");
            return (
              <button
                type="button"
                classList={{ "el-wikilink": true, scribe: isScribe }}
                onClick={() => void openWikilink(p.target)}
              >
                {p.label}
              </button>
            );
          }
          case "code":
            return <code>{p.v}</code>;
          case "strong":
            return <strong>{p.v}</strong>;
          case "em":
            return <em>{p.v}</em>;
          case "mark":
            return (
              <mark style={{ background: "rgba(var(--accent-teal-rgb, 61, 214, 198), 0.25)", color: "inherit", "border-radius": "3px", padding: "0 3px" }}>
                {p.v}
              </mark>
            );
          case "math": {
            const [html, setHtml] = createSignal<string | null>(null);
            void loadKatex()
              .then((kx) => setHtml(kx.renderToString(p.v, { throwOnError: false })))
              .catch(() => {});
            return (
              <Show when={html()} fallback={<span>${p.v}$</span>}>
                {(h) => (
                  // eslint-disable-next-line solid/no-innerhtml
                  <span innerHTML={h()} />
                )}
              </Show>
            );
          }
          default:
            return <>{p.v}</>;
        }
      }}
    </For>
  );
};

const MarkdownPreview: Component<{ path: string; content: string }> = (props) => {
  const blocks = createMemo(() => {
    const rawLines = props.content.split("\n");
    const body = stripFrontmatter(props.content);
    const bodyOffset = rawLines.length - body.split("\n").length;
    const lines = body.split("\n");
    const out: JSX.Element[] = [];
    let i = 0;
    while (i < lines.length) {
      const line = lines[i]!;
      const lineNo = bodyOffset + i + 1;
      const trimmed = line.trim();

      if (trimmed.startsWith("```")) {
        const codeLines: string[] = [];
        i++;
        while (i < lines.length && !lines[i]!.trim().startsWith("```")) {
          codeLines.push(lines[i]!);
          i++;
        }
        out.push(
          <pre>
            <code>{codeLines.join("\n")}</code>
          </pre>,
        );
        i++;
        continue;
      }

      if (trimmed.startsWith("$$")) {
        const mathLines: string[] = [];
        const single = trimmed.slice(2);
        if (single.endsWith("$$") && single.length > 2) {
          mathLines.push(single.slice(0, -2));
          i++;
        } else {
          i++;
          while (i < lines.length && !lines[i]!.trim().endsWith("$$")) {
            mathLines.push(lines[i]!);
            i++;
          }
          i++;
        }
        const tex = mathLines.join("\n");
        const [html, setHtml] = createSignal<string | null>(null);
        void loadKatex()
          .then((kx) => setHtml(kx.renderToString(tex, { displayMode: true, throwOnError: false })))
          .catch(() => {});
        out.push(
          <Show when={html()} fallback={<pre>$${tex}$$</pre>}>
            {(h) => (
              // eslint-disable-next-line solid/no-innerhtml
              <div innerHTML={h()} style={{ margin: "12px 0", "overflow-x": "auto" }} />
            )}
          </Show>,
        );
        continue;
      }

      const callout = trimmed.match(/^>\s*\[!(\w+)\]\s*(.*)$/i);
      if (callout) {
        const bodyLines: string[] = [];
        if (callout[2]) bodyLines.push(callout[2]);
        i++;
        while (i < lines.length && lines[i]!.trim().startsWith(">")) {
          bodyLines.push(lines[i]!.trim().replace(/^>\s?/, ""));
          i++;
        }
        out.push(
          <div class="el-callout">
            <div class="el-callout-title">{callout[1]}</div>
            <div>
              <InlineMd text={bodyLines.join(" ")} />
            </div>
          </div>,
        );
        continue;
      }

      if (trimmed.startsWith(">")) {
        out.push(
          <blockquote>
            <InlineMd text={trimmed.replace(/^>\s?/, "")} />
          </blockquote>,
        );
        i++;
        continue;
      }

      const h = trimmed.match(/^(#{1,4})\s+(.+)/);
      if (h) {
        const lvl = h[1]!.length;
        const txt = h[2]!;
        if (lvl === 1) out.push(<h1><InlineMd text={txt} /></h1>);
        else if (lvl === 2) out.push(<h2><InlineMd text={txt} /></h2>);
        else out.push(<h3><InlineMd text={txt} /></h3>);
        i++;
        continue;
      }

      const task = trimmed.match(/^[-*]\s+\[([ xX])\]\s+(.*)$/);
      if (task) {
        const checked = task[1] !== " ";
        out.push(
          <label style={{ display: "flex", "align-items": "center", gap: "8px", margin: "4px 0", cursor: "pointer" }}>
            <input
              type="checkbox"
              checked={checked}
              onChange={() => void toggleVaultTask(props.path, lineNo)}
            />
            <span style={{ "text-decoration": checked ? "line-through" : "none", opacity: checked ? 0.6 : 1 }}>
              <InlineMd text={task[2]!} />
            </span>
          </label>,
        );
        i++;
        continue;
      }

      if (trimmed.startsWith("- ") || trimmed.startsWith("* ")) {
        out.push(
          <div style={{ display: "flex", gap: "8px", "padding-left": "8px", margin: "2px 0" }}>
            <span>•</span>
            <span><InlineMd text={trimmed.slice(2)} /></span>
          </div>,
        );
        i++;
        continue;
      }

      if (trimmed === "---" || trimmed === "***") {
        out.push(<hr style={{ border: "none", "border-top": "1px solid var(--glass-rim-soft)", margin: "14px 0" }} />);
        i++;
        continue;
      }

      if (trimmed.length > 0) {
        out.push(<p><InlineMd text={line} /></p>);
      }
      i++;
    }
    return out;
  });

  return <div class="el-render-pane">{blocks()}</div>;
};

const NotePane: Component<{ path: string; primary?: boolean }> = (props) => {
  const content = () => docs()[props.path] ?? "";
  const meta = () => noteByPath(props.path);
  const [ac, setAc] = createSignal<{ kind: "wiki" | "tag"; query: string; x: number; y: number } | null>(null);
  let taRef!: HTMLTextAreaElement;

  const suggestions = createMemo(() => {
    const a = ac();
    if (!a) return [];
    const q = a.query.toLowerCase();
    if (a.kind === "wiki") {
      return (vault()?.notes ?? [])
        .map((n) => n.path.split("/").pop()!.replace(/\.md$/, ""))
        .filter((name) => name.toLowerCase().includes(q))
        .slice(0, 8);
    }
    const tags = new Set<string>();
    for (const n of vault()?.notes ?? []) for (const t of n.tags) tags.add(t);
    return [...tags].filter((t) => t.toLowerCase().includes(q)).slice(0, 8);
  });

  const handleInput = (val: string, selStart: number) => {
    updateDocContent(props.path, val);
    const before = val.slice(0, selStart);
    const wm = before.match(/\[\[([^\]\n]*)$/);
    const tm = before.match(/(?:^|\s)#([A-Za-z0-9_-]*)$/);
    if (wm) {
      const r = taRef.getBoundingClientRect();
      setAc({ kind: "wiki", query: wm[1]!, x: r.left + 28, y: r.top + 48 });
    } else if (tm) {
      const r = taRef.getBoundingClientRect();
      setAc({ kind: "tag", query: tm[1]!, x: r.left + 28, y: r.top + 48 });
    } else {
      setAc(null);
    }
  };

  const applySuggestion = (choice: string) => {
    const a = ac();
    if (!a || !taRef) return;
    const pos = taRef.selectionStart;
    const val = content();
    const before = val.slice(0, pos);
    const after = val.slice(pos);
    let replaced = before;
    if (a.kind === "wiki") {
      replaced = before.replace(/\[\[([^\]\n]*)$/, `[[${choice}]]`);
    } else {
      replaced = before.replace(/#([A-Za-z0-9_-]*)$/, `#${choice} `);
    }
    updateDocContent(props.path, replaced + after);
    setAc(null);
    requestAnimationFrame(() => {
      taRef.focus();
      taRef.setSelectionRange(replaced.length, replaced.length);
    });
  };

  return (
    <div class="el-editor-pane">
      <div class="el-note-head">
        <span class="el-note-title">{titleForPath(props.path)}</span>
        <For each={meta()?.properties ?? []}>
          {([k, vals]) => (
            <span class="el-meta-pill">
              {k}: {vals.join(", ")}
            </span>
          )}
        </For>
        <For each={meta()?.tags ?? []}>
          {(t) => <span class="el-meta-pill">#{t}</span>}
        </For>
        <span class="el-meta-pill">{meta()?.word_count ?? 0} words</span>
        <button
          type="button"
          class="el-mini-btn"
          title="Bookmark note"
          onClick={() => void toggleVaultBookmark(props.path)}
        >
          {(vault()?.bookmarks ?? []).includes(props.path) ? "★" : "☆"}
        </button>
        <Show when={!props.primary}>
          <button type="button" class="el-mini-btn" onClick={() => setSplitPath(null)}>
            Close split
          </button>
        </Show>
      </div>

      <div class="el-editor-split">
        <Show when={editorMode() !== "reading"}>
          <textarea
            ref={taRef}
            class="el-source-area"
            spellcheck={false}
            value={content()}
            onInput={(e) => handleInput(e.currentTarget.value, e.currentTarget.selectionStart)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
                e.preventDefault();
                void flushSave(props.path);
              } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "e") {
                e.preventDefault();
                setEditorMode((m) => (m === "reading" ? "live" : "reading"));
              } else if (e.key === "Escape") {
                setAc(null);
              }
            }}
          />
        </Show>
        <Show when={editorMode() !== "source"}>
          <MarkdownPreview path={props.path} content={content()} />
        </Show>
      </div>

      <Show when={ac() && suggestions().length > 0}>
        <div class="el-autocomplete" style={{ left: `${ac()!.x}px`, top: `${ac()!.y}px` }}>
          <For each={suggestions()}>
            {(s) => (
              <button type="button" onClick={() => applySuggestion(s)}>
                {ac()!.kind === "wiki" ? `[[${s}]]` : `#${s}`}
              </button>
            )}
          </For>
        </div>
      </Show>
    </div>
  );
};

const ScribeView: Component = () => {
  let stageEl: HTMLDivElement | undefined;
  const [boundsReady, setBoundsReady] = createSignal(false);
  const [nativeErr, setNativeErr] = createSignal<string | null>(null);

  const pushBounds = (initial: boolean) => {
    if (!stageEl || !scribeStat()?.available) return;
    const r = stageEl.getBoundingClientRect();
    if (r.width < 20 || r.height < 20) return;
    const radius = parseFloat(getComputedStyle(stageEl).borderRadius) || 12;
    if (initial) {
      setNativeErr(null);
      void scribeShow(r.left, r.top, r.width, r.height, radius, vault()?.root ?? null).catch((e) => {
        setNativeErr(String(e));
      });
    } else {
      void scribeSetBounds(r.left, r.top, r.width, r.height, radius).catch(() => {});
    }
  };

  createEffect(() => {
    const active = electronOpen() && electronApp() === "scribe" && scribeViewMode() === "canvas";
    if (!active) {
      void scribeHide().catch(() => {});
      setBoundsReady(false);
      return;
    }
    if (scribeStat()?.available) {
      requestAnimationFrame(() => {
        pushBounds(true);
        setBoundsReady(true);
      });
    }
    void refreshScribe().then(() => {
      if (electronOpen() && electronApp() === "scribe" && scribeViewMode() === "canvas" && scribeStat()?.available) {
        requestAnimationFrame(() => {
          pushBounds(true);
          setBoundsReady(true);
        });
      }
    });
  });

  createEffect(() => {
    if (!electronOpen() || electronApp() !== "scribe" || scribeViewMode() !== "canvas" || !stageEl) return;
    const ro = new ResizeObserver(() => pushBounds(!boundsReady()));
    ro.observe(stageEl);
    const onWin = () => pushBounds(false);
    window.addEventListener("resize", onWin);

    const unlistenPromise = Promise.all([
      onScribeSwitch(() => setElectronApp("electron")),
      onScribeLinksChanged(() => void refreshVault()),
      onScribeOpenNote((rel) => {
        setElectronApp("electron");
        void openNote(rel);
      }),
    ]);

    onCleanup(() => {
      ro.disconnect();
      window.removeEventListener("resize", onWin);
      void unlistenPromise.then((fns) => fns.forEach((f) => f()));
      void scribeHide().catch(() => {});
    });
  });

  return (
    <div class="el-scribe-wrap">
      <div class="el-topbar">
        <div style={{ display: "flex", "align-items": "center", gap: "8px" }}>
          <Icon name="scribe" size={16} />
          <strong style={{ "font-size": "13px" }}>Scribe Pen Studio</strong>
          <span class="el-meta-pill">
            {scribeViewMode() === "home"
              ? "Home"
              : scribeStat()?.available
                ? "Native SwiftUI Canvas"
                : "Notebook Reader"}
          </span>
        </div>
        <div class="el-top-controls">
          <Show when={scribeViewMode() === "canvas"}>
            <button type="button" class="el-mini-btn" onClick={() => openScribeHome()}>
              ← Scribe Home
            </button>
          </Show>
          <Show when={scribeViewMode() === "home" && scribeStat()?.available}>
            <button type="button" class="el-mini-btn" onClick={() => setScribeViewMode("canvas")}>
              Canvas
            </button>
          </Show>
          <Show when={scribeStat()?.available}>
            <button type="button" class="el-mini-btn" onClick={() => openScribeCanvas(true)}>
              + Page
            </button>
            <Show when={scribeViewMode() === "canvas"}>
              <button type="button" class="el-mini-btn" onClick={() => void scribePerform("fitWidth")}>
                Fit Width
              </button>
              <button type="button" class="el-mini-btn" onClick={() => void scribePerform("focus")}>
                Focus
              </button>
            </Show>
          </Show>
          <button type="button" class="el-mini-btn" onClick={() => setElectronApp("electron")}>
            ← Electron
          </button>
          <button type="button" class="el-back-btn" onClick={closeElectronStudio}>
            ← Browser
          </button>
        </div>
      </div>

      <Show when={scribeViewMode() === "canvas"} fallback={<ScribeHome />}>
        <div id="flux-scribe-stage" ref={stageEl} class="el-scribe-stage">
          <Show when={!scribeStat()?.available || nativeErr() != null}>
            <div class="el-scribe-fallback">
              <div class="el-scribe-banner">
                {nativeErr() ?? scribeStat()?.detail ?? "Browsing Scribe notebooks from ~/Documents/Scribe Notebooks"}
              </div>
              <Show
                when={activeScribePreview()}
                fallback={
                  <div class="el-empty-state">
                    <Icon name="scribe" size={28} />
                    <div>Select a Scribe page from the sidebar to preview its notes, handwriting stats, and links.</div>
                  </div>
                }
              >
                {(pg) => (
                  <div>
                    <h1 style={{ margin: "0 0 6px" }}>{pg().title}</h1>
                    <div style={{ display: "flex", gap: "8px", "margin-bottom": "18px" }}>
                      <span class="el-meta-pill">
                        {pg().notebook} / {pg().section}
                      </span>
                      <span class="el-meta-pill">{pg().stroke_count} ink strokes</span>
                      <Show when={pg().image_count > 0}>
                        <span class="el-meta-pill">{pg().image_count} images</span>
                      </Show>
                    </div>
                    <For each={pg().blocks}>
                      {(b) => (
                        <p style={{ margin: "0 0 12px", "line-height": 1.65 }}>
                          <InlineMd text={b} />
                        </p>
                      )}
                    </For>
                    <Show when={pg().links.length > 0}>
                      <div style={{ "margin-top": "20px", "padding-top": "12px", "border-top": "1px solid var(--glass-rim-soft)" }}>
                        <div class="el-insp-title">Links on this Scribe page</div>
                        <div style={{ display: "flex", "flex-wrap": "wrap", gap: "6px" }}>
                          <For each={pg().links}>
                            {(lnk) => (
                              <button type="button" class="el-meta-pill el-wikilink" onClick={() => void openWikilink(lnk)}>
                                [[{lnk}]]
                              </button>
                            )}
                          </For>
                        </div>
                      </div>
                    </Show>
                  </div>
                )}
              </Show>
            </div>
          </Show>
        </div>
      </Show>
    </div>
  );
};

const ElectronStudio: Component = () => {
  const [vaultInput, setVaultInput] = createSignal("~/OnyxVault");

  const activeHeadings = createMemo(() => {
    const t = activeTab();
    if (!t || t.kind !== "note") return [];
    return headingsOf(docs()[t.path] ?? "");
  });

  return (
    <section class="el-studio" aria-label="Electron and Scribe Studio">
      <Show when={electronApp() === "electron"} fallback={<ScribeView />}>
        <div class="el-topbar">
          <div class="el-tabs">
            <For each={openTabs()}>
              {(tab) => (
                <button
                  type="button"
                  classList={{ "el-tab": true, active: activeTab()?.id === tab.id }}
                  onClick={() => setActiveTabId(tab.id)}
                >
                  <span class="el-tab-title">
                    {tab.kind === "home" ? "⌂ " : tab.kind === "graph" ? "◎ " : tab.kind === "canvas" ? "❖ " : ""}
                    {tab.title}
                  </span>
                  <Show when={(tab.kind === "note" || tab.kind === "canvas") && dirtyPaths()[tab.path]}>
                    <span class="el-tab-dirty" title="Saving…" />
                  </Show>
                  <span
                    class="el-tab-close"
                    onClick={(e) => {
                      e.stopPropagation();
                      closeElectronTab(tab.id);
                    }}
                  >
                    ×
                  </span>
                </button>
              )}
            </For>
          </div>

          <div class="el-top-controls">
            <Show when={activeTab()?.kind === "note"}>
              <div class="el-mode-seg">
                <button
                  type="button"
                  classList={{ on: editorMode() === "live" }}
                  onClick={() => setEditorMode("live")}
                >
                  Live
                </button>
                <button
                  type="button"
                  classList={{ on: editorMode() === "source" }}
                  onClick={() => setEditorMode("source")}
                >
                  Source
                </button>
                <button
                  type="button"
                  classList={{ on: editorMode() === "reading" }}
                  onClick={() => setEditorMode("reading")}
                >
                  Reading
                </button>
              </div>
              <button
                type="button"
                class="el-mini-btn"
                title="Toggle split pane"
                onClick={() => {
                  const t = activeTab();
                  if (splitPath()) setSplitPath(null);
                  else if (t?.kind === "note") setSplitPath(t.path);
                }}
              >
                ◫
              </button>
              <button
                type="button"
                class="el-mini-btn"
                title="Toggle inspector"
                onClick={() => setInspectorOpen((v) => !v)}
              >
                ☰
              </button>
            </Show>
            <button type="button" class="el-mini-btn" onClick={() => openHomeTab()} title="Home">
              ⌂ Home
            </button>
            <button type="button" class="el-mini-btn" onClick={() => openGraph()}>
              Graph
            </button>
            <button
              type="button"
              class="el-mini-btn"
              onClick={() => openScribeHome()}
              title="Switch to Scribe Pen Studio"
            >
              Scribe
            </button>
          </div>
        </div>

        <Show
          when={vault()?.exists}
          fallback={
            <div class="el-empty-state">
              <Icon name="electron" size={32} />
              <h2 style={{ margin: 0, color: "var(--flux-text)" }}>Open or Create an Electron Vault</h2>
              <p style={{ margin: 0, "max-width": "420px" }}>
                Hadron shares your plain-Markdown vault with Electron Desktop, TUI, and Scribe links.
              </p>
              <div style={{ display: "flex", gap: "8px", width: "360px", "max-width": "90%" }}>
                <input
                  class="el-search"
                  value={vaultInput()}
                  onInput={(e) => setVaultInput(e.currentTarget.value)}
                />
                <button
                  type="button"
                  class="el-btn-primary"
                  onClick={() => void switchVault(vaultInput(), true)}
                >
                  Create / Open
                </button>
              </div>
            </div>
          }
        >
          <Show
            when={activeTab()}
            fallback={<ElectronHome />}
          >
            {(tab) => (
              <div class="el-work-row">
                <div class="el-panes">
                  <Switch>
                    <Match when={tab().kind === "home"}>
                      <ElectronHome />
                    </Match>
                    <Match when={tab().kind === "graph"}>
                      <ElectronGraph />
                    </Match>
                    <Match when={tab().kind === "canvas" && tab()}>
                      {(c) => <ElectronCanvas path={(c() as Extract<StudioTab, { kind: "canvas" }>).path} />}
                    </Match>
                    <Match when={tab().kind === "note" && tab()}>
                      {(n) => {
                        const p = () => (n() as Extract<StudioTab, { kind: "note" }>).path;
                        return <NotePane path={p()} primary />;
                      }}
                    </Match>
                  </Switch>
                  <Show when={splitPath()}>
                    {(sp) => <NotePane path={sp()} />}
                  </Show>
                </div>

                <Show when={inspectorOpen() && tab().kind === "note"}>
                  <aside class="el-inspector">
                    <div>
                      <div class="el-insp-title">Backlinks ({backlinks().length})</div>
                      <Show
                        when={backlinks().length > 0}
                        fallback={<div style={{ "font-size": "11.5px", color: "var(--flux-text-mute)" }}>No backlinks yet.</div>}
                      >
                        <For each={backlinks()}>
                          {(b) => (
                            <button type="button" class="el-insp-item" onClick={() => void openNote(b.path)}>
                              <span>{b.title}</span>
                              <span class="el-insp-sub">{b.text}</span>
                            </button>
                          )}
                        </For>
                      </Show>
                    </div>
                    <div>
                      <div class="el-insp-title">Outline ({activeHeadings().length})</div>
                      <For each={activeHeadings()}>
                        {(h) => (
                          <div
                            class="el-insp-item"
                            style={{ "padding-left": `${6 + (h.level - 1) * 10}px`, cursor: "default" }}
                          >
                            {h.text}
                          </div>
                        )}
                      </For>
                    </div>
                  </aside>
                </Show>
              </div>
            )}
          </Show>
        </Show>
      </Show>
    </section>
  );
};

export default ElectronStudio;
