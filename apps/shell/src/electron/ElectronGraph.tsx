import { createMemo, createSignal, onCleanup, onMount, type Component } from "solid-js";
import { openNote, openScribeLinkedPage, openWikilink, setSelectedTag, vault } from "./state";

interface SimNode {
  id: string;
  title: string;
  kind: string;
  degree: number;
  folder: string;
  color: string;
  x: number;
  y: number;
  vx: number;
  vy: number;
}

const PASTEL_CLUSTER_PALETTE = [
  "#f4a7b9",
  "#a6e3a1",
  "#89b4fa",
  "#cba6f7",
  "#f9e2af",
  "#fab387",
  "#94e2d5",
  "#f38ba8",
] as const;

function hashString(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function nodeColor(kind: string, folder: string): string {
  if (kind === "scribe") return "#ea8558";
  if (kind === "tag") return "#f9e2af";
  if (kind === "unresolved") return "#5e6478";
  const topFolder = folder.split("/")[0] || "root";
  return PASTEL_CLUSTER_PALETTE[hashString(topFolder) % PASTEL_CLUSTER_PALETTE.length]!;
}

const ElectronGraph: Component = () => {
  let canvas!: HTMLCanvasElement;
  const [filter, setFilter] = createSignal("");
  const [hovered, setHovered] = createSignal<string | null>(null);
  const graphData = createMemo(() => vault()?.graph ?? { nodes: [], links: [] });

  let applyZoom: (factor: number) => void = () => {};
  let resetView: () => void = () => {};

  onMount(() => {
    const style = getComputedStyle(document.documentElement);
    const indigo = style.getPropertyValue("--el-indigo").trim() || "#7c86ff";
    const text = style.getPropertyValue("--el-text").trim() || "#eef0f6";
    const mute = style.getPropertyValue("--el-text-mute").trim() || "#8a90a2";

    let simNodes: SimNode[] = [];
    let zoom = 1;
    let panX = 0;
    let panY = 0;
    let dragIdx: number | null = null;
    let panning = false;
    let lastX = 0;
    let lastY = 0;
    let moved = false;
    let raf = 0;
    let settled = false;
    let frameTick = 0;

    const wake = () => {
      settled = false;
    };

    const initNodes = () => {
      const data = graphData();
      const prev = new Map(simNodes.map((n) => [n.id, n]));
      simNodes = data.nodes.map((n, i) => {
        const folder = n.folder || "";
        const color = nodeColor(n.kind, folder);
        const old = prev.get(n.id);
        if (old) {
          return { ...old, title: n.title, kind: n.kind, degree: n.degree, folder, color };
        }
        const topFolder = folder.split("/")[0] || "root";
        const clusterAngle = ((hashString(topFolder) % 360) / 360) * Math.PI * 2;
        const spreadAngle = ((i % 29) / 29) * Math.PI * 2;
        const baseRad = folder ? 135 : 40;
        const localRad = 22 + ((i * 17) % 68);
        return {
          id: n.id,
          title: n.title,
          kind: n.kind,
          degree: n.degree,
          folder,
          color,
          x: Math.cos(clusterAngle) * baseRad + Math.cos(spreadAngle) * localRad,
          y: Math.sin(clusterAngle) * baseRad + Math.sin(spreadAngle) * localRad,
          vx: 0,
          vy: 0,
        };
      });
      wake();
    };

    initNodes();

    applyZoom = (factor: number) => {
      zoom = Math.max(0.2, Math.min(3.8, zoom * factor));
    };

    resetView = () => {
      zoom = 1;
      panX = 0;
      panY = 0;
    };

    const toWorld = (cx: number, cy: number) => {
      const r = canvas.getBoundingClientRect();
      return {
        x: (cx - r.left - r.width / 2 - panX) / zoom,
        y: (cy - r.top - r.height / 2 - panY) / zoom,
      };
    };

    const hitNode = (wx: number, wy: number): number | null => {
      for (let i = simNodes.length - 1; i >= 0; i--) {
        const n = simNodes[i]!;
        const r = Math.min(11, 3.6 + n.degree * 0.65) + 4;
        if ((n.x - wx) ** 2 + (n.y - wy) ** 2 <= r * r) return i;
      }
      return null;
    };

    const step = () => {
      const data = graphData();
      if (simNodes.length !== data.nodes.length) initNodes();

      if (!settled || dragIdx != null) {
        const nCount = simNodes.length;
        const largeVault = nCount > 260;
        const stride = largeVault ? Math.max(2, Math.floor(nCount / 140)) : 1;
        const phase = frameTick++ % stride;

        for (let i = 0; i < nCount; i++) {
          const a = simNodes[i]!;
          if (dragIdx === i) continue;
          a.vx -= a.x * 0.0024;
          a.vy -= a.y * 0.0024;
          const jStart = largeVault ? i + 1 + ((phase + i) % stride) : i + 1;
          for (let j = jStart; j < nCount; j += stride) {
            const b = simNodes[j]!;
            const dx = a.x - b.x;
            const dy = a.y - b.y;
            const d2 = Math.max(36, dx * dx + dy * dy);
            const f = (135 * stride) / d2;
            const dist = Math.sqrt(d2);
            const fx = (dx / dist) * f;
            const fy = (dy / dist) * f;
            a.vx += fx;
            a.vy += fy;
            if (dragIdx !== j) {
              b.vx -= fx;
              b.vy -= fy;
            }
          }
        }

        for (const l of data.links) {
          const s = simNodes[l.source];
          const t = simNodes[l.target];
          if (!s || !t) continue;
          const dx = t.x - s.x;
          const dy = t.y - s.y;
          const d = Math.max(1, Math.hypot(dx, dy));
          const targetLen = l.kind === "tag" ? 62 : 90;
          const pull = (d - targetLen) * 0.015;
          const px = (dx / d) * pull;
          const py = (dy / d) * pull;
          if (dragIdx !== l.source) {
            s.vx += px;
            s.vy += py;
          }
          if (dragIdx !== l.target) {
            t.vx -= px;
            t.vy -= py;
          }
        }

        let energy = 0;
        for (let i = 0; i < nCount; i++) {
          const n = simNodes[i]!;
          if (dragIdx === i) continue;
          n.vx *= 0.84;
          n.vy *= 0.84;
          n.x += n.vx;
          n.y += n.vy;
          energy += Math.abs(n.vx) + Math.abs(n.vy);
        }
        if (nCount > 0 && energy / nCount < 0.02 && dragIdx == null) {
          settled = true;
        }
      }

      const rect = canvas.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      const w = Math.max(1, Math.floor(rect.width * dpr));
      const h = Math.max(1, Math.floor(rect.height * dpr));
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }

      const ctx = canvas.getContext("2d");
      if (ctx) {
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.fillStyle = "#06060a";
        ctx.fillRect(0, 0, rect.width, rect.height);
        ctx.translate(rect.width / 2 + panX, rect.height / 2 + panY);
        ctx.scale(zoom, zoom);

        const q = filter().trim().toLowerCase();
        const hov = hovered();

        ctx.lineWidth = 1 / Math.max(0.5, zoom);
        for (const l of data.links) {
          const s = simNodes[l.source];
          const t = simNodes[l.target];
          if (!s || !t) continue;
          const activeEdge = hov != null && (s.id === hov || t.id === hov);
          ctx.strokeStyle = activeEdge ? indigo : "rgba(255,255,255,0.085)";
          ctx.beginPath();
          ctx.moveTo(s.x, s.y);
          ctx.lineTo(t.x, t.y);
          ctx.stroke();
        }

        ctx.font = `${11 / Math.max(0.65, zoom)}px -apple-system, BlinkMacSystemFont, "Inter", sans-serif`;
        ctx.textAlign = "center";
        for (const n of simNodes) {
          const matched = !q || n.title.toLowerCase().includes(q);
          const r = Math.min(10.5, 3.4 + n.degree * 0.62);
          ctx.globalAlpha = matched ? (n.kind === "unresolved" ? 0.55 : 0.94) : 0.14;
          ctx.fillStyle = n.color;
          ctx.beginPath();
          ctx.arc(n.x, n.y, r, 0, Math.PI * 2);
          ctx.fill();

          if (n.id === hov || zoom >= 0.92) {
            ctx.globalAlpha = matched ? 1 : 0.25;
            ctx.fillStyle = n.id === hov ? text : mute;
            ctx.fillText(n.title, n.x, n.y + r + 12 / Math.max(0.7, zoom));
          }
        }
        ctx.globalAlpha = 1;
      }

      raf = requestAnimationFrame(step);
    };

    const onDown = (e: PointerEvent) => {
      const w = toWorld(e.clientX, e.clientY);
      const hit = hitNode(w.x, w.y);
      moved = false;
      lastX = e.clientX;
      lastY = e.clientY;
      if (hit != null) {
        dragIdx = hit;
        wake();
      } else {
        panning = true;
      }
    };

    const onMove = (e: PointerEvent) => {
      const w = toWorld(e.clientX, e.clientY);
      if (Math.abs(e.clientX - lastX) > 3 || Math.abs(e.clientY - lastY) > 3) moved = true;
      if (dragIdx != null) {
        const n = simNodes[dragIdx];
        if (n) {
          n.x = w.x;
          n.y = w.y;
          n.vx = 0;
          n.vy = 0;
          wake();
        }
      } else if (panning) {
        panX += e.clientX - lastX;
        panY += e.clientY - lastY;
      } else {
        const h = hitNode(w.x, w.y);
        setHovered(h != null ? simNodes[h]!.id : null);
      }
      lastX = e.clientX;
      lastY = e.clientY;
    };

    const onUp = () => {
      if (!moved && dragIdx != null) {
        const n = simNodes[dragIdx];
        if (n) {
          if (n.kind === "note") void openNote(n.id);
          else if (n.kind === "unresolved") void openWikilink(n.title);
          else if (n.kind === "tag") setSelectedTag(n.title.replace(/^#/, ""));
          else if (n.kind === "scribe") void openScribeLinkedPage(n.id.replace(/^scribe:/, ""));
        }
      }
      dragIdx = null;
      panning = false;
    };

    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      zoom = Math.max(0.2, Math.min(3.8, zoom * (e.deltaY < 0 ? 1.08 : 0.92)));
    };

    canvas.addEventListener("pointerdown", onDown);
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    canvas.addEventListener("wheel", onWheel, { passive: false });
    raf = requestAnimationFrame(step);

    onCleanup(() => {
      cancelAnimationFrame(raf);
      canvas.removeEventListener("pointerdown", onDown);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      canvas.removeEventListener("wheel", onWheel);
    });
  });

  return (
    <div class="el-graph-wrap">
      <div class="el-graph-hud">
        <input
          class="el-search"
          style={{ width: "176px", padding: "5px 10px" }}
          placeholder="Filter graph…"
          value={filter()}
          onInput={(e) => setFilter(e.currentTarget.value)}
        />
      </div>
      <div class="el-graph-controls">
        <button class="el-mini-btn" title="Zoom in" onClick={() => applyZoom(1.22)}>
          +
        </button>
        <button class="el-mini-btn" title="Zoom out" onClick={() => applyZoom(0.82)}>
          −
        </button>
        <button class="el-mini-btn" title="Reset view" onClick={() => resetView()}>
          Reset
        </button>
      </div>
      <canvas
        ref={canvas}
        style={{ width: "100%", height: "100%", display: "block", cursor: hovered() ? "pointer" : "grab" }}
      />
      <div class="el-graph-stats">
        {graphData().nodes.length} nodes · {graphData().links.length} links
      </div>
    </div>
  );
};

export default ElectronGraph;
