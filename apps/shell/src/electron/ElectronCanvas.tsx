import { For, createEffect, createSignal, type Component } from "solid-js";
import { docs, updateDocContent } from "./state";

interface CanvasNode {
  id: string;
  type?: string;
  text?: string;
  x: number;
  y: number;
  width: number;
  height: number;
  color?: string;
}

interface CanvasEdge {
  id: string;
  fromNode: string;
  toNode: string;
  label?: string;
}

interface CanvasDoc {
  nodes: CanvasNode[];
  edges: CanvasEdge[];
}

const parseCanvas = (raw: string | undefined): CanvasDoc => {
  if (!raw) return { nodes: [], edges: [] };
  try {
    const parsed = JSON.parse(raw) as Partial<CanvasDoc>;
    return {
      nodes: Array.isArray(parsed.nodes) ? parsed.nodes : [],
      edges: Array.isArray(parsed.edges) ? parsed.edges : [],
    };
  } catch {
    return { nodes: [], edges: [] };
  }
};

const ElectronCanvas: Component<{ path: string }> = (props) => {
  const [board, setBoard] = createSignal<CanvasDoc>(parseCanvas(docs()[props.path]));
  const [pan, setPan] = createSignal({ x: 0, y: 0 });
  const [dragId, setDragId] = createSignal<string | null>(null);
  let last = { x: 0, y: 0 };
  let panning = false;

  createEffect(() => {
    setBoard(parseCanvas(docs()[props.path]));
  });

  const commit = (next: CanvasDoc) => {
    setBoard(next);
    updateDocContent(props.path, JSON.stringify(next, null, 2));
  };

  const addCard = () => {
    const n: CanvasNode = {
      id: `card-${Date.now()}`,
      type: "text",
      text: "New idea",
      x: 80 - pan().x + board().nodes.length * 18,
      y: 80 - pan().y + board().nodes.length * 18,
      width: 220,
      height: 120,
    };
    commit({ ...board(), nodes: [...board().nodes, n] });
  };

  const removeCard = (id: string) => {
    commit({
      nodes: board().nodes.filter((n) => n.id !== id),
      edges: board().edges.filter((e) => e.fromNode !== id && e.toNode !== id),
    });
  };

  const updateCardText = (id: string, text: string) => {
    commit({
      ...board(),
      nodes: board().nodes.map((n) => (n.id === id ? { ...n, text } : n)),
    });
  };

  return (
    <div
      class="el-canvas-wrap"
      onPointerDown={(e) => {
        if ((e.target as HTMLElement).closest(".el-canvas-card, .el-canvas-hud")) return;
        panning = true;
        last = { x: e.clientX, y: e.clientY };
      }}
      onPointerMove={(e) => {
        const dx = e.clientX - last.x;
        const dy = e.clientY - last.y;
        last = { x: e.clientX, y: e.clientY };
        const did = dragId();
        if (did) {
          setBoard((cur) => ({
            ...cur,
            nodes: cur.nodes.map((n) => (n.id === did ? { ...n, x: n.x + dx, y: n.y + dy } : n)),
          }));
        } else if (panning) {
          setPan((p) => ({ x: p.x + dx, y: p.y + dy }));
        }
      }}
      onPointerUp={() => {
        if (dragId()) commit(board());
        setDragId(null);
        panning = false;
      }}
    >
      <div class="el-canvas-hud">
        <button class="el-btn-primary" onClick={addCard}>
          + Card
        </button>
        <span class="el-meta-pill">{board().nodes.length} cards</span>
      </div>

      <svg
        style={{
          position: "absolute",
          inset: 0,
          width: "100%",
          height: "100%",
          "pointer-events": "none",
        }}
      >
        <For each={board().edges}>
          {(edge) => {
            const from = () => board().nodes.find((n) => n.id === edge.fromNode);
            const to = () => board().nodes.find((n) => n.id === edge.toNode);
            const coords = () => {
              const a = from();
              const b = to();
              if (!a || !b) return null;
              return {
                x1: a.x + a.width / 2 + pan().x,
                y1: a.y + a.height / 2 + pan().y,
                x2: b.x + b.width / 2 + pan().x,
                y2: b.y + b.height / 2 + pan().y,
              };
            };
            return (
              <For each={coords() ? [coords()!] : []}>
                {(c) => (
                  <line
                    x1={c.x1}
                    y1={c.y1}
                    x2={c.x2}
                    y2={c.y2}
                    stroke="rgba(160, 175, 195, 0.45)"
                    stroke-width="1.8"
                  />
                )}
              </For>
            );
          }}
        </For>
      </svg>

      <For each={board().nodes}>
        {(node) => (
          <div
            class="el-canvas-card"
            style={{
              left: `${node.x + pan().x}px`,
              top: `${node.y + pan().y}px`,
              width: `${node.width}px`,
              height: `${node.height}px`,
            }}
            onPointerDown={(e) => {
              if ((e.target as HTMLElement).tagName === "TEXTAREA" || (e.target as HTMLElement).tagName === "BUTTON")
                return;
              e.stopPropagation();
              last = { x: e.clientX, y: e.clientY };
              setDragId(node.id);
            }}
          >
            <div style={{ display: "flex", "justify-content": "space-between", "margin-bottom": "4px" }}>
              <span style={{ "font-size": "10px", color: "var(--flux-text-mute)", cursor: "grab" }}>⠿ Card</span>
              <button
                class="el-tab-close"
                title="Delete card"
                onClick={() => removeCard(node.id)}
              >
                ✕
              </button>
            </div>
            <textarea
              value={node.text ?? ""}
              onInput={(e) => updateCardText(node.id, e.currentTarget.value)}
            />
          </div>
        )}
      </For>
    </div>
  );
};

export default ElectronCanvas;
