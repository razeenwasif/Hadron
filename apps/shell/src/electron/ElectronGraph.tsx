import { createMemo, createSignal, onCleanup, onMount, type Component } from "solid-js";
import { openNote, openScribeLinkedPage, openWikilink, setSelectedTag, vault } from "./state";

interface SimNode {
  id: string;
  title: string;
  kind: string;
  degree: number;
  x: number;
  y: number;
  vx: number;
  vy: number;
}

const ElectronGraph: Component = () => {
  let canvas!: HTMLCanvasElement;
  const [filter, setFilter] = createSignal("");
  const [hovered, setHovered] = createSignal<string | null>(null);
  const graphData = createMemo(() => vault()?.graph ?? { nodes: [], links: [] });

  onMount(() => {
    const style = getComputedStyle(document.documentElement);
    const teal = style.getPropertyValue("--flux-teal").trim() || "#3dd6c6";
    const violet = style.getPropertyValue("--flux-violet").trim() || "#9d8df1";
    const text = style.getPropertyValue("--flux-text").trim() || "#e8ecf2";
    const mute = style.getPropertyValue("--flux-text-mute").trim() || "#8b95a7";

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

    const initNodes = () => {
      const data = graphData();
      const prev = new Map(simNodes.map((n) => [n.id, n]));
      simNodes = data.nodes.map((n, i) => {
        const old = prev.get(n.id);
        if (old) {
          return { ...old, title: n.title, kind: n.kind, degree: n.degree };
        }
        const a = (i / Math.max(1, data.nodes.length)) * Math.PI * 2;
        const rad = 80 + (i % 5) * 35;
        return {
          id: n.id,
          title: n.title,
          kind: n.kind,
          degree: n.degree,
          x: Math.cos(a) * rad,
          y: Math.sin(a) * rad,
          vx: 0,
          vy: 0,
        };
      });
    };

    initNodes();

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
        const r = Math.min(12, 4 + n.degree * 0.8) + 4;
        if ((n.x - wx) ** 2 + (n.y - wy) ** 2 <= r * r) return i;
      }
      return null;
    };

    const step = () => {
      const data = graphData();
      if (simNodes.length !== data.nodes.length) initNodes();

      // Simple spring + repulsion physics
      for (let i = 0; i < simNodes.length; i++) {
        const a = simNodes[i]!;
        if (dragIdx === i) continue;
        a.vx -= a.x * 0.0025;
        a.vy -= a.y * 0.0025;
        for (let j = i + 1; j < simNodes.length; j++) {
          const b = simNodes[j]!;
          const dx = a.x - b.x;
          const dy = a.y - b.y;
          const d2 = Math.max(36, dx * dx + dy * dy);
          const f = 140 / d2;
          const fx = (dx / Math.sqrt(d2)) * f;
          const fy = (dy / Math.sqrt(d2)) * f;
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
        const targetLen = l.kind === "tag" ? 65 : 95;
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

      for (let i = 0; i < simNodes.length; i++) {
        const n = simNodes[i]!;
        if (dragIdx === i) continue;
        n.vx *= 0.84;
        n.vy *= 0.84;
        n.x += n.vx;
        n.y += n.vy;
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
        ctx.clearRect(0, 0, rect.width, rect.height);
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
          ctx.strokeStyle = activeEdge ? teal : "rgba(255,255,255,0.12)";
          ctx.beginPath();
          ctx.moveTo(s.x, s.y);
          ctx.lineTo(t.x, t.y);
          ctx.stroke();
        }

        ctx.font = `${11 / Math.max(0.65, zoom)}px system-ui, sans-serif`;
        ctx.textAlign = "center";
        for (const n of simNodes) {
          const matched = !q || n.title.toLowerCase().includes(q);
          const r = Math.min(11, 4.2 + n.degree * 0.7);
          ctx.globalAlpha = matched ? 1 : 0.2;
          ctx.fillStyle =
            n.kind === "scribe"
              ? violet
              : n.kind === "tag"
                ? "#ffcc66"
                : n.kind === "unresolved"
                  ? mute
                  : teal;
          ctx.beginPath();
          ctx.arc(n.x, n.y, r, 0, Math.PI * 2);
          ctx.fill();

          if (n.id === hov || zoom >= 0.85) {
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
      if (hit != null) dragIdx = hit;
      else panning = true;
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
      zoom = Math.max(0.25, Math.min(3.5, zoom * (e.deltaY < 0 ? 1.08 : 0.92)));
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
          style={{ width: "170px", padding: "4px 8px" }}
          placeholder="Filter graph…"
          value={filter()}
          onInput={(e) => setFilter(e.currentTarget.value)}
        />
        <span class="el-meta-pill">
          {graphData().nodes.length} nodes · {graphData().links.length} links
        </span>
      </div>
      <canvas ref={canvas} style={{ width: "100%", height: "100%", display: "block", cursor: hovered() ? "pointer" : "grab" }} />
    </div>
  );
};

export default ElectronGraph;
