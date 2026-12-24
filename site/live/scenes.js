// Where everything stands. Positions are in units of 100 CSS pixels. Every scene has two states: `flat`, where its panels
// make up one Hadron window, and `at`, where they have come apart. The page moves between the two as you scroll.
//
// A panel:  n      its picture, /assets/panels/<n>.webp, made by tools/site-renders
//           turn   its turn once apart; r and d are its corner radius and thickness in CSS pixels
//           pop    not in the flat window at all: it rises out of it
//           phone  a phone's body around the screen, in this metal
//           on     a picture with no slab, lying on the panel of this index
// A scene:  win    the size of the flat window, or null when there isn't one
//           anchor where the logo floats; lean, how the whole scene leans; swing, how far the mouse swings the camera
const G = 0.04; // half the gap between the panes of a flat window
const WIDE = { size: [2560, 1440], swing: 1 };
const TALL = { size: [1200, 1440], from: [-3.4, 1.4, 20], to: [0, 0, 0.4], fov: 27, swing: 0.8, win: null };
const RAISED = "#1b1b1f",
  WARM = "#5e3216";
const tile = (n, x, y, z, i) => ({
  n: `t-${n}`,
  flat: [x * 0.8, y * 0.8, z],
  at: [x, y, z],
  turn: [0.1, i % 2 ? -0.3 : 0.3, i % 3 ? -0.09 : 0.1],
  r: 46,
  d: 50,
  scale: 0.72,
  edge: RAISED,
  shine: 1.4,
});

export const SCENES = {
  home: {
    wide: {
      ...WIDE,
      from: [-6.6, 2.5, 23.6],
      to: [0, -0.15, 0.6],
      fov: 25.6,
      win: [13.78, 7.8],
      anchor: { flat: [4.6, 1.9, 0.9], at: [4.85, 1.95, 1.3], w: 3.1 },
      panels: [
        { n: "h-main", flat: [1.55 + G, 0, 0], at: [1.6, 0, -0.3], r: 28 },
        { n: "h-tabs", flat: [-5.3 - G, 0, 0], at: [-5.85, 0.05, 0.9], turn: [0, 0.14, 0], r: 28 },
        {
          n: "h-find",
          pop: true,
          flat: [2.6, -2, 0.1],
          at: [4.3, -2.3, 2.8],
          turn: [0, -0.1, 0],
          edge: RAISED,
        },
      ],
    },
    tall: {
      ...TALL,
      win: [6, 7.6],
      anchor: { flat: [1.9, 3.1, 0.9], at: [1.85, 3.3, 1.5], w: 2 },
      panels: [
        { n: "m-home", flat: [0, 0, 0], at: [-0.35, 0.35, 0], r: 30 },
        {
          n: "h-find",
          pop: true,
          flat: [0.2, -2, 0.1],
          at: [0.55, -2.55, 2],
          turn: [0, -0.08, 0],
          scale: 0.8,
          edge: RAISED,
        },
      ],
    },
  },
  work: {
    wide: {
      ...WIDE,
      from: [-7.4, 2.8, 23],
      to: [0.5, -0.25, 0.2],
      fov: 24.6,
      win: [11.8, 6.8],
      panels: [
        { n: "w-files", flat: [0, 0, 0], at: [-1.1, 0.7, -1], turn: [0, 0.07, 0] },
        {
          n: "w-lens",
          pop: true,
          flat: [3.6, 1.2, 0.1],
          at: [5.5, 1.75, 1],
          turn: [0, -0.14, 0],
          edge: RAISED,
        },
        {
          n: "w-term",
          pop: true,
          flat: [1.6, -1.6, 0.12],
          at: [2.5, -2.45, 2.4],
          turn: [0, -0.05, 0],
          edge: RAISED,
        },
      ],
    },
    tall: {
      ...TALL,
      fov: 28,
      panels: [
        { n: "w-lens", flat: [-0.3, 1.8, 0], at: [-0.6, 2.2, 0], scale: 1.12, edge: RAISED },
        {
          n: "w-term",
          pop: true,
          flat: [0, -1.2, 0.1],
          at: [0.15, -1.75, 1.5],
          turn: [0, -0.05, 0],
          scale: 0.92,
          edge: RAISED,
        },
      ],
    },
  },
  research: {
    wide: {
      ...WIDE,
      from: [6.8, 2.5, 23],
      to: [0.15, -0.1, 0.2],
      fov: 24.6,
      win: [12.38, 6.8],
      panels: [
        { n: "r-agent", flat: [-3.9 - G, 0, 0], at: [-5.1, -0.1, 0.8], turn: [0, 0.16, 0] },
        { n: "r-page", flat: [2.25 + G, 0, 0], at: [0.6, 0.25, -0.9], turn: [0, 0.03, 0] },
        {
          n: "r-graph",
          pop: true,
          flat: [4, 1.5, 0.1],
          at: [5.85, 2.1, 0.5],
          turn: [0, -0.16, 0],
          edge: RAISED,
        },
        {
          n: "r-scribe",
          pop: true,
          flat: [3.6, -1.2, 0.12],
          at: [4.7, -1.9, 2.1],
          turn: [0, -0.12, 0],
          edge: RAISED,
        },
      ],
    },
    tall: {
      ...TALL,
      from: [3.4, 1.4, 20],
      fov: 28,
      panels: [
        { n: "r-page", flat: [0, 1, 0], at: [-0.1, 1.45, -0.6], scale: 0.84 },
        {
          n: "r-scribe",
          pop: true,
          flat: [0.3, -1.4, 0.1],
          at: [0.65, -2.35, 1.8],
          turn: [0, -0.06, 0],
          edge: RAISED,
        },
      ],
    },
  },
  connect: {
    wide: {
      ...WIDE,
      size: [2560, 1300],
      from: [0, 1.6, 24],
      to: [0, 0.05, 0.2],
      fov: 20.5,
      win: null,
      swing: 1.6,
      anchor: { at: [0, 0.2, 1], w: 3.5 },
      panels: [
        { n: "c-ask", flat: [-4.7, 0.2, 0], at: [-4.9, 0.2, 0.9], turn: [0, 0.2, 0], edge: RAISED },
        { n: "c-mcp", flat: [4.7, 0.1, 0], at: [4.9, 0.1, 0.9], turn: [0, -0.2, 0] },
        tile("claude", -1.75, 2.85, -1, 0),
        tile("cursor", 1.45, 3, -1.6, 1),
        tile("zedindustries", -1.5, -2.6, -1.4, 2),
        tile("terminal", 1.65, -2.65, -0.8, 3),
      ],
    },
    tall: {
      ...TALL,
      from: [-2.4, 1.2, 20],
      anchor: { at: [0, 2.75, 1], w: 3.4 },
      panels: [{ n: "c-mcp", flat: [0, -1.6, 0], at: [0, -1.75, 0.2] }],
    },
  },
  guard: {
    wide: {
      ...WIDE,
      from: [-5.4, 3.2, 23],
      to: [0, -0.25, 0],
      fov: 22,
      win: [8.2, 7],
      panels: [
        { n: "g-page", flat: [0, 0, 0], at: [0, -0.1, -1.4], r: 30 },
        { n: "g-shield", pop: true, flat: [-2.3, 1.2, 0.1], at: [-5.7, -0.75, 0.6], turn: [0, 0.2, 0] },
        { n: "g-vpn", pop: true, flat: [2.4, -1, 0.1], at: [5.85, -1.35, 0.5], turn: [0, -0.2, 0] },
        {
          n: "g-sent",
          pop: true,
          flat: [0, 1.4, 0.14],
          at: [0, 1.92, 1.7],
          scale: 0.95,
          r: 30,
          d: 20,
          edge: WARM,
        },
        { n: "count", on: 1, flat: [0, 0, 0], at: [-1.11, 0.755, 0.004] },
      ],
    },
    tall: {
      ...TALL,
      fov: 28.4,
      panels: [
        { n: "g-page", flat: [0, -0.7, 0], at: [0, -0.95, -0.6], scale: 0.8, r: 30 },
        {
          n: "g-shield",
          pop: true,
          flat: [0.8, -2, 0.1],
          at: [1.4, -2.75, 1.5],
          turn: [0, -0.1, 0],
          scale: 0.9,
        },
        {
          n: "g-sent",
          pop: true,
          flat: [0, 1.8, 0.14],
          at: [0, 2.35, 1.4],
          scale: 0.9,
          r: 30,
          d: 20,
          edge: WARM,
        },
        { n: "count", on: 1, flat: [0, 0, 0], at: [-1, 0.68, 0.004], scale: 0.9 },
      ],
    },
  },
  iphone: {
    wide: {
      size: [1800, 1800],
      from: [0, 0.8, 25],
      to: [-0.45, 0.05, 0],
      fov: 24,
      win: null,
      swing: 1.3,
      panels: [
        {
          n: "p-tabs",
          phone: "#4a4543",
          flat: [-2.5, 0, 0],
          at: [-2.5, 0.3, -1.6],
          turn: [0, 0.44, 0.05],
          r: 58,
        },
        {
          n: "p-notch",
          phone: "#6b625e",
          flat: [1.75, 0, 0],
          at: [1.5, -0.1, 1],
          turn: [0, -0.32, -0.035],
          r: 58,
        },
      ],
    },
  },
  stack: {
    wide: {
      size: [2000, 1800],
      from: [0, 0, 44],
      to: [0, 0.1, 0],
      fov: 21.5,
      win: null,
      lean: [-1, 0, 0.6],
      swing: 1.3,
      panels: ["k-3", "k-2", "k-1"].map((n, i) => ({
        n,
        flat: [0, 0, (i - 1) * 0.5],
        at: [0, 0, (i - 1) * 4.3],
        r: 52,
        d: 36,
        edge: "#1a1a1e",
        shine: 1.3,
      })),
    },
  },
};
