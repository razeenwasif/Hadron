// Where everything stands. Positions are in world units (100 CSS pixels each). `wide` is the desktop picture; `tall` is
// the phone's, which has its own, closer arrangement of the same panels.
const at = (o, x, y, z = 0, ry = 0, rx = 0, rz = 0) => { o.position.set(x, y, z); o.rotation.set(rx, ry, rz); return o; };
const TALL = { size: [1200, 1440], from: [-3.4, 1.4, 20], to: [0, 0, 0.4], fov: 27, lens: 0.07, fade: [0.04, 0.02, 0.04, 0.02] };
const WARM = '#ff7a38';

export const SCENES = {
  home: {
    async build(root, { slab, glow }) {
      root.add(at(await slab('h-main', { r: 32 }), 1.5, 0, 0), at(await slab('h-tabs', { r: 30 }), -5.75, 0, 0.7, 0.12), at(await slab('h-rail', { r: 30 }), -7.95, 0, 1.25, 0.16));
      root.add(at(await slab('h-find', { r: 30, edge: '#1c1c21' }), 5.6, -0.55, 2.7, -0.13), at(await slab('h-shield', { r: 28, edge: '#1c1c21' }), 6.6, 2.75, 1.7, -0.13));
    },
    wide: { size: [2560, 1440], from: [-6.6, 2.5, 23.6], to: [-0.1, -0.05, 0.6], fov: 25.6, lens: 0.075, focus: [1.5, 0, 1], clear: true },
    tall: { ...TALL, clear: true,
      async build(root, { slab }) { root.add(at(await slab('m-home', { r: 32 }), -0.35, 0.5, 0), at(await slab('h-find', { r: 30, edge: '#1c1c21' }), 0.8, -2.2, 2.0, -0.08)); } },
  },
  work: {
    async build(root, { slab, glow }) {
      root.add(at(await slab('w-files', { r: 30 }), -2.3, 0.85, -0.8, 0.08), at(await slab('w-lens', { r: 28, edge: '#1c1c21' }), 5.35, 1.55, 0.5, -0.14), at(await slab('w-term', { r: 28, edge: '#1a1a1f' }), 2.0, -2.25, 2.4, -0.05));
      root.add(at(glow(WARM, [24, 14], 0.22), 1, 0.2, -6));
    },
    wide: { size: [2560, 1440], from: [-7.4, 2.8, 23], to: [0.35, -0.3, 0.2], fov: 24, lens: 0.075, focus: [0.8, 0, 1.2] },
    tall: { ...TALL, fov: 28,
      async build(root, { slab, glow }) { root.add(at(await slab('w-lens', { r: 28, scale: 1.12, edge: '#1c1c21' }), -0.7, 2.2, 0), at(await slab('w-term', { r: 28, scale: 0.92, edge: '#1a1a1f' }), 0.15, -1.75, 1.5, -0.05), at(glow(WARM, [13, 14], 0.24), 0, 0, -4)); } },
  },
  research: {
    async build(root, { slab, glow }) {
      root.add(at(await slab('r-page', { r: 30 }), -4.0, 0.1, -0.6, 0.12), at(await slab('r-graph', { r: 28 }), 6.75, 2.0, -0.8, -0.18), at(await slab('r-agent', { r: 28, edge: '#1c1c21' }), 2.35, 0.95, 0.9, -0.05), at(await slab('r-scribe', { r: 28, edge: '#1c1c21' }), 5.85, -1.85, 2.0, -0.14));
      root.add(at(glow('#ff9a5c', [24, 14], 0.17), 1, 0.2, -6));
    },
    wide: { size: [2560, 1440], from: [6.6, 2.5, 23], to: [0.55, 0.0, 0.2], fov: 25.4, lens: 0.075, focus: [1.2, 0, 1] },
    tall: { ...TALL, from: [3.4, 1.4, 20], fov: 28,
      async build(root, { slab, glow }) { root.add(at(await slab('r-page', { r: 30, scale: 0.86 }), 0, 1.25, -0.4), at(await slab('r-agent', { r: 28, scale: 0.94, edge: '#1c1c21' }), 0.75, -1.9, 1.7, -0.06), at(glow('#ff9a5c', [13, 14], 0.2), 0, 0, -4)); } },
  },
  connect: {
    async build(root, { slab, glow, quarks }) {
      root.add(at(await slab('c-ask', { r: 28 }), -4.9, 0.2, 0.9, 0.2), at(await slab('c-mcp', { r: 28 }), 4.9, 0.1, 0.9, -0.2));
      root.add(at(glow(WARM, [10, 9], 0.42), 0, 0.2, -2.4), at(quarks(1.05), 0, 0.2, 1));
      for (const [i, [id, x, y, z, rz]] of [['claude', -1.55, 2.75, -1.0, 0.1], ['cursor', 1.35, 2.95, -1.6, -0.08], ['zedindustries', -1.35, -2.55, -1.4, -0.1], ['terminal', 1.5, -2.6, -0.8, 0.08]].entries()) root.add(at(await slab(`t-${id}`, { r: 46, d: 50, scale: 0.72, edge: '#1b1b20', gloss: 0.18, shine: 0.6 }), x, y, z, i % 2 ? -0.3 : 0.3, 0.1, rz));
    },
    wide: { size: [2560, 1300], from: [0, 1.6, 24], to: [0, 0.05, 0.2], fov: 20.5, lens: 0.09, focus: [0, 0, 1] },
    tall: { ...TALL, from: [-2.4, 1.2, 20],
      async build(root, { slab, glow, quarks }) { root.add(at(await slab('c-mcp', { r: 28, scale: 0.98 }), 0, -1.75, 0.2), at(quarks(0.92), 0, 2.75, 1), at(glow(WARM, [8, 5.4], 0.5), 0, 2.5, -1)); } },
  },
  guard: {
    async build(root, { slab, glow }) {
      root.add(at(await slab('g-page', { r: 30, dim: 0.8 }), 0, -0.1, -1.4), at(await slab('g-shield', { r: 28 }), -5.7, -0.75, 0.5, 0.2), at(await slab('g-vpn', { r: 28 }), 5.85, -1.35, 0.5, -0.2));
      root.add(at(await slab('g-sent', { r: 30, d: 20, edge: '#5e3216' }), 0, 1.75, 1.7));
      root.add(at(glow(WARM, [9, 4.6], 0.5), 0, 1.6, 0.2), at(glow(WARM, [22, 13], 0.2), 0, 0, -6));
    },
    wide: { size: [2560, 1440], from: [-5.4, 3.2, 23], to: [0, -0.25, 0], fov: 22, lens: 0.075, focus: [0, 1, 1.4] },
    tall: { ...TALL, fov: 28.4,
      async build(root, { slab, glow }) { root.add(at(await slab('g-page', { r: 30, scale: 0.8, dim: 0.8 }), 0, -0.95, -0.6), at(await slab('g-sent', { r: 30, d: 20, scale: 0.9, edge: '#5e3216' }), 0, 2.35, 1.4), at(await slab('g-shield', { r: 28, scale: 0.8 }), 1.75, -2.75, 1.5, -0.1), at(glow(WARM, [13, 14], 0.26), 0, 0, -4)); } },
  },
  iphone: {
    ambient: 0.62, key: 0.55,
    async build(root, { THREE, slab, glow, mat, cast, rounded }) {
      const phone = async (name, tint) => {
        const g = new THREE.Group(), screen = await slab(name, { r: 58, d: 4, edge: '#000', gloss: 0.05 }), { w, h } = screen.userData, bw = w + 0.24, bh = h + 0.24, b = 0.12;
        const body = new THREE.ExtrudeGeometry(rounded(bw - b * 2, bh - b * 2, 0.7 - b), { depth: 0.62 - b * 2, bevelEnabled: true, bevelThickness: b, bevelSize: b, bevelSegments: 12, curveSegments: 40 }); body.translate(0, 0, -0.62 + b);
        const metal = { metalness: 0.92, roughness: 0.3, envMapIntensity: 1.15, clearcoat: 0 };
        g.add(cast(new THREE.Mesh(body, mat(tint, metal))));
        const glass = cast(new THREE.Mesh(new THREE.ShapeGeometry(rounded(bw - 0.06, bh - 0.06, 0.67), 40), mat('#020203', { roughness: 0.3, envMapIntensity: 0.1, clearcoat: 0, specularIntensity: 0.2 })), false); glass.position.z = 0.004; g.add(glass);
        screen.position.z = 0.012; screen.scale.z = 0.1; g.add(screen);
        for (const [y, l] of [[1.9, 0.5], [1.15, 0.72], [0.3, 0.72]]) { const k = cast(new THREE.Mesh(new THREE.CapsuleGeometry(0.045, l, 8, 16), mat(tint, metal))); k.position.set(-bw / 2, y, -0.31); g.add(k); }
        return g;
      };
      root.add(at(await phone('p-tabs', '#5a5552'), -2.5, 0.3, -1.6, 0.44, 0, 0.05), at(await phone('p-notch', '#77706c'), 1.5, -0.1, 1, -0.32, 0, -0.035));
      root.add(at(glow(WARM, [15, 15], 0.34), -0.6, 0, -5));
    },
    wide: { size: [1800, 1800], from: [0, 0.8, 25], to: [-0.45, 0.05, 0], fov: 24, lens: 0.08, focus: [1.5, 0, 1] },
  },
  stack: {
    light: [-7, 9, 8], reach: 13, ambient: 0.5, key: 0.75,
    async build(root, { slab, glow }) {
      root.rotation.set(-1.0, 0, 0.6);
      for (const [i, n] of ['k-3', 'k-2', 'k-1'].entries()) root.add(at(await slab(n, { r: 52, d: 36, edge: '#1a1a1e', gloss: 0.12, shine: 0.5 }), 0, 0, (i - 1) * 4.3));
      root.add(at(glow('#ff6a26', [13, 8], 0.4, true), 0, 0.6, -4.28), at(glow('#d8d2cd', [13, 8], 0.16, true), 0, 0.6, 0.02), at(glow('#ffa468', [13, 8], 0.26, true), 0, 0.6, 4.32));
    },
    wide: { size: [2000, 1800], from: [0, 0, 44], to: [0, 0.1, 0], fov: 21.5, lens: 0.06 },
  },
};
