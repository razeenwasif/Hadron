// The little linear algebra the stage needs. Matrices are column-major, the way WebGL reads them.

export const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));
export const mix = (a, b, t) => a + (b - a) * t;
export const mix3 = (a, b, t) => [mix(a[0], b[0], t), mix(a[1], b[1], t), mix(a[2], b[2], t)];
export const smooth = (t) => {
  const k = clamp(t);
  return k * k * (3 - 2 * k);
};
export const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const add = (a, b, k = 1) => [a[0] + b[0] * k, a[1] + b[1] * k, a[2] + b[2] * k];
export const cross = (a, b) => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
export const norm = (a) => {
  const l = Math.hypot(a[0], a[1], a[2]) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};

/** Turn about x, then y, then z, and move: a panel's place in its scene. */
export function pose(p, r) {
  const [sx, sy, sz] = r.map(Math.sin);
  const [cx, cy, cz] = r.map(Math.cos);
  // R = Rx · Ry · Rz
  return new Float32Array([
    cy * cz,
    cx * sz + sx * sy * cz,
    sx * sz - cx * sy * cz,
    0,
    -cy * sz,
    cx * cz - sx * sy * sz,
    sx * cz + cx * sy * sz,
    0,
    sy,
    -sx * cy,
    cx * cy,
    0,
    p[0],
    p[1],
    p[2],
    1,
  ]);
}

export function mul(a, b) {
  const o = new Float32Array(16);
  for (let c = 0; c < 4; c++)
    for (let r = 0; r < 4; r++) {
      let s = 0;
      for (let k = 0; k < 4; k++) s += (a[k * 4 + r] ?? 0) * (b[c * 4 + k] ?? 0);
      o[c * 4 + r] = s;
    }
  return o;
}

/** The inverse of a turn-and-move, which is all a panel ever has. */
export function unpose(m) {
  const g = (i) => m[i] ?? 0;
  const x = g(12),
    y = g(13),
    z = g(14);
  return new Float32Array([
    g(0),
    g(4),
    g(8),
    0,
    g(1),
    g(5),
    g(9),
    0,
    g(2),
    g(6),
    g(10),
    0,
    -(g(0) * x + g(1) * y + g(2) * z),
    -(g(4) * x + g(5) * y + g(6) * z),
    -(g(8) * x + g(9) * y + g(10) * z),
    1,
  ]);
}

export function apply(m, p, w = 1) {
  const row = (i) =>
    (m[i] ?? 0) * p[0] + (m[4 + i] ?? 0) * p[1] + (m[8 + i] ?? 0) * p[2] + (m[12 + i] ?? 0) * w;
  return [row(0), row(1), row(2)];
}

export function camera(eye, to, fov, aspect) {
  const back = norm(sub(eye, to)),
    right = norm(cross([0, 1, 0], back)),
    up = cross(back, right),
    tan = Math.tan((fov * Math.PI) / 360),
    near = 1,
    far = 140;
  const view = unpose(new Float32Array([...right, 0, ...up, 0, ...back, 0, ...eye, 1]));
  const proj = new Float32Array(16);
  proj[0] = 1 / (tan * aspect);
  proj[5] = 1 / tan;
  proj[10] = (far + near) / (near - far);
  proj[11] = -1;
  proj[14] = (2 * far * near) / (near - far);
  return { eye, right, up, back, tan, aspect, vp: mul(proj, view) };
}

/** Where a point of the scene lands on the picture, both from 0 to 1, with y down. */
export function project(c, p) {
  const q = apply(c.vp, p),
    w = -((p[0] - c.eye[0]) * c.back[0] + (p[1] - c.eye[1]) * c.back[1] + (p[2] - c.eye[2]) * c.back[2]);
  return [(q[0] / w) * 0.5 + 0.5, 0.5 - (q[1] / w) * 0.5];
}

/** The direction from the eye through a point of the picture. */
export const ray = (c, u, v) =>
  norm(
    add(add(add([0, 0, 0], c.back, -1), c.right, (u * 2 - 1) * c.tan * c.aspect), c.up, (1 - v * 2) * c.tan),
  );
