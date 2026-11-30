import { For, Show, createEffect, createMemo, createSignal, onCleanup, type Component } from "solid-js";
import { electronDailyNote } from "./ipc";
import {
  docs,
  ensureDocLoaded,
  openDailyForDate,
  openNote,
  openScribePageInStudio,
  refreshVault,
  scribeNotebooks,
  toggleVaultTask,
  updateDocContent,
  vault,
} from "./state";

const DAY_MS = 86_400_000;
const DAYS_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const DAYS_LONG = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS_LONG = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

function greetingFor(d: Date): string {
  const h = d.getHours();
  if (h < 5) return "Still up";
  if (h < 12) return "Good morning";
  if (h < 18) return "Good afternoon";
  return "Good evening";
}

function isoDay(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function longDate(d: Date): string {
  return `${DAYS_LONG[d.getDay()]} ${d.getDate()} ${MONTHS_LONG[d.getMonth()]}`;
}

function weekOf(d: Date): Date[] {
  const start = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  start.setDate(start.getDate() - ((start.getDay() + 6) % 7));
  return Array.from({ length: 7 }, (_, i) => new Date(start.getTime() + i * DAY_MS));
}

function sameDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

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

type RecentFilter = "all" | "notes" | "ink";

const ElectronHome: Component = () => {
  const [now, setNow] = createSignal(new Date());
  const [capture, setCapture] = createSignal("");
  const [quickTodo, setQuickTodo] = createSignal("");
  const [creatingDaily, setCreatingDaily] = createSignal(false);
  const [filter, setFilter] = createSignal<RecentFilter>("all");

  createEffect(() => {
    const id = window.setInterval(() => setNow(new Date()), 60_000);
    onCleanup(() => window.clearInterval(id));
  });

  const todayIso = createMemo(() => isoDay(now()));
  const dailyPath = createMemo(() => `Daily/${todayIso()}.md`);
  const dailyExists = createMemo(() => vault()?.notes.some((n) => n.path === dailyPath()) ?? false);

  createEffect(() => {
    if (dailyExists()) {
      void ensureDocLoaded(dailyPath());
    }
  });

  const dailyContent = () => docs()[dailyPath()] ?? "";
  const dailyHead = () => /^# .*\n\n?/.exec(dailyContent())?.[0] ?? "";
  const dailyBody = () => dailyContent().slice(dailyHead().length);

  const writeDailyBody = async (nextBody: string) => {
    const rel = dailyPath();
    if (!dailyExists() && !creatingDaily()) {
      setCreatingDaily(true);
      try {
        await electronDailyNote();
        await refreshVault();
        updateDocContent(rel, `# ${todayIso()}\n\n${nextBody}`);
      } finally {
        setCreatingDaily(false);
      }
      return;
    }
    const head = dailyHead() || `# ${todayIso()}\n\n`;
    updateDocContent(rel, head + nextBody);
  };

  const appendDailyLine = (entry: string) => {
    const cur = dailyBody();
    const sep = cur && !cur.endsWith("\n") ? "\n" : "";
    void writeDailyBody(`${cur}${sep}${entry}\n`);
  };

  const addCapture = () => {
    const line = capture().trim();
    if (!line) return;
    setCapture("");
    const entry = /^\[ ?\]\s*/.test(line)
      ? `- [ ] ${line.replace(/^\[ ?\]\s*/, "")}`
      : `- ${line}`;
    appendDailyLine(entry);
  };

  const addQuickTodo = () => {
    const line = quickTodo().trim();
    if (!line) return;
    setQuickTodo("");
    appendDailyLine(`- [ ] ${line}`);
  };

  const todayTasks = createMemo(() => {
    const p = dailyPath();
    return (vault()?.todos ?? []).filter((t) => t.path === p).slice(0, 5);
  });

  const weekDays = createMemo(() => weekOf(now()));

  const scribePages = createMemo(() => {
    const pages: Array<{
      id: string;
      title: string;
      path: string;
      notebook: string;
      section: string;
      modified: number;
    }> = [];
    for (const nb of scribeNotebooks()) {
      for (const sec of nb.sections) {
        for (const p of sec.pages) {
          pages.push({
            id: p.id,
            title: p.title,
            path: p.path,
            notebook: nb.name,
            section: sec.name,
            modified: p.modified,
          });
        }
      }
    }
    return pages;
  });

  const recentItems = createMemo(() => {
    const recentNotes = (vault()?.notes ?? [])
      .filter((m) => !m.path.startsWith(".onyx/"))
      .slice(0, 12)
      .map((m) => ({
        kind: "note" as const,
        at: m.mtime,
        key: `note:${m.path}`,
        folder: m.path.includes("/") ? m.path.split("/")[0]! : "",
        title: m.title,
        path: m.path,
      }));
    const recentInk = [...scribePages()]
      .sort((a, b) => b.modified - a.modified)
      .slice(0, 12)
      .map((p) => ({
        kind: "ink" as const,
        at: p.modified,
        key: `ink:${p.id}`,
        folder: p.notebook || p.section,
        title: p.title,
        path: p.path,
      }));
    const f = filter();
    const pool = f === "notes" ? recentNotes : f === "ink" ? recentInk : [...recentNotes, ...recentInk];
    return pool.sort((a, b) => b.at - a.at).slice(0, 8);
  });

  const openTasks = createMemo(() => (vault()?.todos ?? []).slice(0, 6));

  return (
    <div class="el-home">
      <div class="el-home-inner">
        <header class="el-home-head">
          <div>
            <div class="el-home-date">{longDate(now())}</div>
            <h1 class="el-home-title">{greetingFor(now())}</h1>
          </div>
        </header>

        <div class="el-home-grid">
          <div class="el-home-main">
            <section class="el-home-card" aria-label="Today's note">
              <div class="el-home-card-head">
                <h2>Today's note</h2>
                <button
                  type="button"
                  class="el-home-link"
                  onClick={() => void openDailyForDate(todayIso())}
                >
                  {dailyPath()}
                </button>
              </div>
              <textarea
                class="el-home-textarea"
                aria-label="Today's note"
                placeholder="Write here…"
                value={dailyBody()}
                onInput={(e) => void writeDailyBody(e.currentTarget.value)}
              />
              <label class="el-home-capture">
                <span class="el-home-cap-plus">+</span>
                <input
                  placeholder="Capture a thought, or [] a task…"
                  value={capture()}
                  onInput={(e) => setCapture(e.currentTarget.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      addCapture();
                    }
                  }}
                />
                <kbd>↵</kbd>
              </label>
            </section>

            <section class="el-home-recent" aria-label="Pick up where you left off">
              <div class="el-home-card-head">
                <h2>Pick up where you left off</h2>
                <div class="el-mode-seg" role="group" aria-label="Show recent items">
                  <For each={["all", "notes", "ink"] as RecentFilter[]}>
                    {(f) => (
                      <button
                        type="button"
                        classList={{ on: filter() === f }}
                        onClick={() => setFilter(f)}
                      >
                        {f === "all" ? "All" : f === "notes" ? "Notes" : "Ink"}
                      </button>
                    )}
                  </For>
                </div>
              </div>
              <div class="el-home-tiles">
                <For each={recentItems()}>
                  {(item) => (
                    <button
                      type="button"
                      classList={{ "el-home-tile": true, "is-ink": item.kind === "ink" }}
                      onClick={() => {
                        if (item.kind === "note") void openNote(item.path);
                        else void openScribePageInStudio(item.path);
                      }}
                    >
                      <span class="el-home-tile-kind">
                        {item.kind === "ink"
                          ? `Ink · ${item.folder}`
                          : item.folder
                            ? `Note · ${item.folder}`
                            : "Note"}
                      </span>
                      <span class="el-home-tile-title">{item.title}</span>
                      <span class="el-home-tile-when">
                        {item.kind === "ink" ? "Written" : "Edited"} {relativeTime(item.at)}
                      </span>
                    </button>
                  )}
                </For>
                <Show when={recentItems().length === 0}>
                  <div class="el-home-dim">Nothing edited here yet.</div>
                </Show>
              </div>
            </section>
          </div>

          <div class="el-home-side">
            <section class="el-home-card" aria-label="This week">
              <div class="el-home-card-head">
                <h2>This week</h2>
                <button
                  type="button"
                  class="el-home-link"
                  onClick={() => void openDailyForDate(todayIso())}
                >
                  Daily
                </button>
              </div>
              <div class="el-home-week">
                <For each={weekDays()}>
                  {(d) => {
                    const ymd = isoDay(d);
                    const hasNote =
                      vault()?.notes.some((n) => n.path === `Daily/${ymd}.md`) ?? false;
                    return (
                      <button
                        type="button"
                        classList={{ "el-home-day": true, "is-today": sameDay(d, now()) }}
                        onClick={() => void openDailyForDate(ymd)}
                        title={ymd}
                      >
                        <span class="el-home-day-name">{DAYS_SHORT[d.getDay()]}</span>
                        <span class="el-home-day-num">{d.getDate()}</span>
                        <span class="el-home-day-dots">
                          <Show when={hasNote || sameDay(d, now())}>
                            <span class="el-home-dot" />
                          </Show>
                        </span>
                      </button>
                    );
                  }}
                </For>
              </div>
            </section>

            <section class="el-home-card" aria-label="To do">
              <div class="el-home-card-head">
                <h2>To do</h2>
                <span class="el-home-dim">
                  {todayTasks().length} today
                </span>
              </div>
              <div class="el-home-capture" style={{ padding: "6px 10px" }}>
                <input
                  placeholder="Add a todo…"
                  value={quickTodo()}
                  onInput={(e) => setQuickTodo(e.currentTarget.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      addQuickTodo();
                    }
                  }}
                />
                <kbd>↵</kbd>
              </div>
              <Show
                when={todayTasks().length > 0}
                fallback={<div class="el-home-dim">No tasks in Today's note yet.</div>}
              >
                <ul class="el-home-tasks">
                  <For each={todayTasks()}>
                    {(t) => (
                      <li>
                        <input
                          type="checkbox"
                          aria-label={`Done: ${t.text}`}
                          onChange={() => void toggleVaultTask(t.path, t.line)}
                        />
                        <span class="el-home-task-text" onClick={() => void openNote(t.path)}>
                          {t.text}
                        </span>
                      </li>
                    )}
                  </For>
                </ul>
              </Show>
            </section>

            <section class="el-home-card" aria-label="Tasks across the vault">
              <div class="el-home-card-head">
                <h2>Tasks across the vault</h2>
                <span class="el-home-dim">{vault()?.todos.length ?? 0} open</span>
              </div>
              <Show
                when={openTasks().length > 0}
                fallback={<div class="el-home-dim">Nothing open. Add one with [] above.</div>}
              >
                <ul class="el-home-tasks">
                  <For each={openTasks()}>
                    {(t) => (
                      <li>
                        <input
                          type="checkbox"
                          aria-label={`Done: ${t.text}`}
                          onChange={() => void toggleVaultTask(t.path, t.line)}
                        />
                        <span class="el-home-task-text" onClick={() => void openNote(t.path)}>
                          {t.text}
                        </span>
                        <button
                          type="button"
                          class="el-home-task-note"
                          onClick={() => void openNote(t.path)}
                        >
                          {t.title}
                        </button>
                      </li>
                    )}
                  </For>
                </ul>
              </Show>
            </section>
          </div>
        </div>
      </div>
    </div>
  );
};

export default ElectronHome;
