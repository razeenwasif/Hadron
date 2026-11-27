import { type Component, For, Show, createMemo, createSignal, onCleanup, onMount } from "solid-js";

import {
  type DiskInfo,
  type GpuInfo,
  type ProcInfo,
  type SysStats,
  gpuStats,
  tasksDisks,
  tasksList,
  tasksStats,
} from "../ipc";

export interface TachyonSysMonProps {
  hostLabel: string;
  onOpenResources?: () => void;
}

const SEGMENTS = 16;
const HISTORY_LEN = 24;

function fmtGb(mb: number): string {
  const gb = mb / 1024;
  return gb >= 100 ? gb.toFixed(0) : gb.toFixed(1);
}

function fmtProcMem(mb: number): string {
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)}G` : `${Math.round(mb)}M`;
}

function fmtRate(bps: number): string {
  if (bps < 1024) return `${Math.round(bps)} B/s`;
  if (bps < 1024 * 1024) return `${(bps / 1024).toFixed(1)} KB/s`;
  if (bps < 1024 * 1024 * 1024) return `${(bps / (1024 * 1024)).toFixed(1)} MB/s`;
  return `${(bps / (1024 * 1024 * 1024)).toFixed(2)} GB/s`;
}

function fmtUptime(secs: number): string {
  const d = Math.floor(secs / 86400);
  const h = Math.floor((secs % 86400) / 3600);
  const m = Math.floor((secs % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${Math.max(1, m)}m`;
}

function loadTone(pct: number): "ok" | "warn" | "hot" {
  if (pct >= 85) return "hot";
  if (pct >= 60) return "warn";
  return "ok";
}

function activeSegCount(pct: number): number {
  const clamped = Math.max(0, Math.min(100, pct));
  if (clamped <= 0) return 0;
  return Math.max(1, Math.round((clamped / 100) * SEGMENTS));
}

const TachyonSysMon: Component<TachyonSysMonProps> = (props) => {
  const [stats, setStats] = createSignal<SysStats | null>(null);
  const [cpuHistory, setCpuHistory] = createSignal<number[]>([]);
  const [procs, setProcs] = createSignal<ProcInfo[]>([]);
  const [disks, setDisks] = createSignal<DiskInfo[]>([]);
  const [gpus, setGpus] = createSignal<GpuInfo[]>([]);

  onMount(() => {
    let disposed = false;

    const sampleFast = () => {
      if (disposed) return;
      void tasksStats()
        .then((s) => {
          if (disposed) return;
          setStats(s);
          setCpuHistory((prev) => [...prev.slice(-(HISTORY_LEN - 1)), Math.max(0, Math.min(100, s.cpu))]);
        })
        .catch(() => {});
      void tasksList()
        .then((list) => {
          if (disposed) return;
          setProcs(list);
        })
        .catch(() => {});
    };

    const sampleSlow = () => {
      if (disposed) return;
      void tasksDisks()
        .then((d) => {
          if (disposed) return;
          setDisks(d ?? []);
        })
        .catch(() => {});
      void gpuStats()
        .then((g) => {
          if (disposed) return;
          setGpus(g ?? []);
        })
        .catch(() => {});
    };

    sampleFast();
    sampleSlow();

    const fastTimer = window.setInterval(() => {
      if (!document.hidden) sampleFast();
    }, 2000);
    const slowTimer = window.setInterval(() => {
      if (!document.hidden) sampleSlow();
    }, 15_000);

    onCleanup(() => {
      disposed = true;
      clearInterval(fastTimer);
      clearInterval(slowTimer);
    });
  });

  const primaryDisk = createMemo(() => disks().find((d) => d.mount === "/") ?? disks()[0] ?? null);
  const topProcs = createMemo(() =>
    [...procs()]
      .sort((a, b) => b.cpu - a.cpu || b.mem_mb - a.mem_mb)
      .slice(0, 5),
  );
  const segIndices = Array.from({ length: SEGMENTS }, (_, i) => i);

  return (
    <div class="tw-sm">
      <div class="tw-sm-meta">
        <span>
          {props.hostLabel} · {stats()?.cores ?? "—"}c
          <Show when={stats()?.uptime_secs != null}> · up {fmtUptime(stats()!.uptime_secs)}</Show>
        </span>
        <span class="tw-sm-live">
          <span class="tw-sm-live-dot" />
          LIVE
        </span>
      </div>

      <Show
        when={stats()}
        fallback={<div class="tw-empty">Sampling telemetry…</div>}
      >
        {(s) => {
          const cpuPct = () => Math.max(0, Math.min(100, s().cpu));
          const cpuLit = () => activeSegCount(cpuPct());
          const cpuTone = () => loadTone(cpuPct());

          const memPct = () => Math.max(0, Math.min(100, s().mem_pct));
          const memLit = () => activeSegCount(memPct());
          const memTone = () => (memPct() >= 90 ? "hot" : memPct() >= 80 ? "warn" : "mem");

          return (
            <>
              <div class="tw-sm-hero-grid">
                <section class="tw-sm-tile">
                  <div class="tw-sm-tile-top">
                    <span class="tw-sm-k">CPU</span>
                    <span class="tw-sm-big">{Math.round(cpuPct())}%</span>
                  </div>
                  <div class="tw-sm-segs" aria-hidden="true">
                    <For each={segIndices}>
                      {(i) => (
                        <span
                          classList={{
                            "tw-sm-seg": true,
                            [cpuTone()]: i < cpuLit(),
                          }}
                        />
                      )}
                    </For>
                  </div>
                  <Show when={cpuHistory().length > 1}>
                    <div class="tw-sm-spark" aria-label="CPU history">
                      <For each={cpuHistory()}>
                        {(val) => (
                          <span
                            class={`tw-sm-spark-bar ${loadTone(val)}`}
                            style={{ height: `${Math.max(12, Math.round(val))}%` }}
                          />
                        )}
                      </For>
                    </div>
                  </Show>
                  <Show when={s().per_core.length > 0}>
                    <div class="tw-sm-cores" aria-label="Per-core utilization">
                      <For each={s().per_core}>
                        {(core) => (
                          <span
                            class={`tw-sm-core-bar ${loadTone(core)}`}
                            style={{ height: `${Math.max(14, Math.min(100, Math.round(core)))}%` }}
                            title={`${Math.round(core)}%`}
                          />
                        )}
                      </For>
                    </div>
                  </Show>
                  <div class="tw-sm-sub" title={s().cpu_brand || "Processor"}>
                    <span>{s().cpu_brand || "Processor"}</span>
                  </div>
                </section>

                <section class="tw-sm-tile">
                  <div class="tw-sm-tile-top">
                    <span class="tw-sm-k">Memory</span>
                    <span class="tw-sm-big">{Math.round(memPct())}%</span>
                  </div>
                  <div class="tw-sm-segs" aria-hidden="true">
                    <For each={segIndices}>
                      {(i) => (
                        <span
                          classList={{
                            "tw-sm-seg": true,
                            [memTone()]: i < memLit(),
                          }}
                        />
                      )}
                    </For>
                  </div>
                  <div class="tw-sm-sub">
                    <span>
                      {fmtGb(s().mem_used_mb)} / {fmtGb(s().mem_total_mb)} GB
                    </span>
                  </div>
                  <div class="tw-sm-sub">
                    <span>
                      {s().swap_used_mb > 0
                        ? `Swap ${fmtGb(s().swap_used_mb)} GB`
                        : "Swap 0 · Nominal"}
                    </span>
                  </div>
                </section>
              </div>

              <Show when={gpus().length > 0}>
                <For each={gpus()}>
                  {(g) => (
                    <section class="tw-sm-tile">
                      <div class="tw-sm-tile-top">
                        <span class="tw-sm-k">{g.name || "GPU"}</span>
                        <span class="tw-sm-big">{Math.round(g.util_pct)}%</span>
                      </div>
                      <div class="tw-sm-sub">
                        <span>
                          VRAM {fmtGb(g.mem_used_mb)} / {fmtGb(g.mem_total_mb)} GB
                        </span>
                        <span>
                          {Math.round(g.temp_c)}°C · {Math.round(g.power_w)}W
                        </span>
                      </div>
                    </section>
                  )}
                </For>
              </Show>

              <div class="tw-sm-io-grid">
                <section class="tw-sm-tile">
                  <div class="tw-sm-tile-top">
                    <span class="tw-sm-k">Network</span>
                  </div>
                  <div class="tw-sm-net-rows">
                    <div class="tw-sm-net-row">
                      <span class="tw-sm-arrow rx">↓</span>
                      <span>{fmtRate(s().net_rx_bps)}</span>
                    </div>
                    <div class="tw-sm-net-row">
                      <span class="tw-sm-arrow tx">↑</span>
                      <span>{fmtRate(s().net_tx_bps)}</span>
                    </div>
                  </div>
                </section>

                <section class="tw-sm-tile">
                  <Show
                    when={primaryDisk()}
                    fallback={
                      <>
                        <div class="tw-sm-tile-top">
                          <span class="tw-sm-k">Storage</span>
                        </div>
                        <div class="tw-sm-sub">
                          <span>Scanning disks…</span>
                        </div>
                      </>
                    }
                  >
                    {(d) => {
                      const total = () => Math.max(1, d().total_mb);
                      const used = () => Math.max(0, total() - d().avail_mb);
                      const pct = () => Math.min(100, Math.round((used() / total()) * 100));
                      return (
                        <>
                          <div class="tw-sm-tile-top">
                            <span class="tw-sm-k">{d().name || "Storage"}</span>
                            <span class="tw-sm-pct-sm">{pct()}%</span>
                          </div>
                          <div class="tw-sm-track">
                            <div class="tw-sm-track-fill" style={{ width: `${pct()}%` }} />
                          </div>
                          <div class="tw-sm-sub">
                            <span>
                              {fmtGb(d().avail_mb)} GB free of {fmtGb(d().total_mb)} GB
                            </span>
                          </div>
                        </>
                      );
                    }}
                  </Show>
                </section>
              </div>
            </>
          );
        }}
      </Show>

      <section class="tw-sm-procs">
        <div class="tw-sm-proc-head">
          <span>TOP PROCESSES</span>
          <span class="tw-sm-right">CPU</span>
          <span class="tw-sm-right">MEM</span>
        </div>
        <Show
          when={topProcs().length > 0}
          fallback={<div class="tw-empty">Sampling processes…</div>}
        >
          <For each={topProcs()}>
            {(p) => (
              <div class="tw-sm-proc-row">
                <span class="tw-sm-proc-name" title={p.name}>
                  {p.name}
                </span>
                <span class="tw-sm-right">{p.cpu.toFixed(1)}%</span>
                <span class="tw-sm-right">{fmtProcMem(p.mem_mb)}</span>
              </div>
            )}
          </For>
        </Show>
      </section>

      <Show when={props.onOpenResources}>
        <div class="tw-tabs">
          <button type="button" class="tw-btn" onClick={() => props.onOpenResources?.()}>
            Open full Resource Monitor →
          </button>
        </div>
      </Show>
    </div>
  );
};

export default TachyonSysMon;
