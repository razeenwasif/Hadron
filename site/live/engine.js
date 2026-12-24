import {
  add,
  apply,
  camera,
  clamp,
  mix,
  mix3,
  mul,
  norm,
  pose,
  project,
  ray,
  smooth,
  sub,
  unpose,
} from "./math.js";
import { DECAL_FS, GLOW_FS, GLOW_VS, MAX_PANELS, SLAB_FS, SLAB_VS } from "./shaders.js";

// The stage: draws one scene of matte panels with real thickness, live. What moves it is one state a frame; the page
// (mount.js) decides what that is, and tools/site-renders draws its stills through the same code.
//   apart  0 is the flat window, 1 is fully apart
//   x, y   the mouse, from -1 to 1 across the page
//   t      seconds, for the slow drift
//   lift   how far each panel is lifted by the mouse, 0 to 1
const U = 0.01; // a CSS pixel, in scene units
const DENSITY = 2; // the panels' pictures are twice their size
const LIGHT = norm([-0.44, 0.62, 0.78]);
const BEZEL = 0.12;

const linear = (hex) => {
  const n = Number.parseInt(hex.slice(1), 16);
  const f = (v) => {
    const s = v / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return [f(n >> 16), f((n >> 8) & 255), f(n & 255)];
};

/** A rounded slab: a face, a bevel and sides. Each vertex is position, normal, picture and whether it is the face. */
export function slab(w, h, D, r, b) {
  const out = [],
    SEG = 10;
  const ring = (inset) => {
    const pts = [],
      R = Math.max(0.001, r - inset),
      x = w / 2 - inset - R,
      y = h / 2 - inset - R;
    for (const [i, [sx, sy]] of [
      [1, 1],
      [-1, 1],
      [-1, -1],
      [1, -1],
    ].entries())
      for (let k = 0; k <= SEG; k++) {
        const a = ((i + k / SEG) * Math.PI) / 2,
          c = Math.cos(a),
          s = Math.sin(a);
        pts.push([sx * x + c * R, sy * y + s * R, c, s]);
      }
    return pts;
  };
  const put = (x, y, z, n, face) => {
    out.push(x, y, z, n[0], n[1], n[2], x / w + 0.5, 0.5 - y / h, face);
  };
  const front = ring(b);
  front.forEach((p, i) => {
    const q = front[(i + 1) % front.length] ?? p;
    put(0, 0, 0, [0, 0, 1], 1);
    put(p[0], p[1], 0, [0, 0, 1], 1);
    put(q[0], q[1], 0, [0, 0, 1], 1);
  });
  // the bevel turns from facing out of the picture to facing sideways in four steps, then the side runs to the back
  const steps = [0, 1, 2, 3, 4].map((k) => {
    const a = (k / 4) * (Math.PI / 2);
    return {
      inset: b * (1 - Math.sin(a)),
      z: -b * (1 - Math.cos(a)),
      side: Math.sin(a),
      up: Math.cos(a),
    };
  });
  steps.push({ inset: 0, z: -D, side: 1, up: 0 });
  const rings = steps.map((s) => ring(s.inset));
  for (let k = 0; k + 1 < steps.length; k++) {
    const A = rings[k],
      B = rings[k + 1],
      sa = steps[k],
      sb = steps[k + 1];
    if (!A || !B || !sa || !sb) continue;
    A.forEach((p, i) => {
      const j = (i + 1) % A.length,
        p2 = A[j] ?? p,
        q = B[i] ?? p,
        q2 = B[j] ?? p;
      const v = (o, s) =>
        put(o[0] ?? 0, o[1] ?? 0, s.z, [(o[2] ?? 0) * s.side, (o[3] ?? 0) * s.side, s.up], 0);
      v(p, sa);
      v(q, sb);
      v(p2, sa);
      v(p2, sa);
      v(q, sb);
      v(q2, sb);
    });
  }
  return new Float32Array(out);
}

export function createStage(canvas, scene, pictures, { solid = false } = {}) {
  const context = canvas.getContext("webgl2", {
    alpha: true,
    antialias: true,
    premultipliedAlpha: true,
    preserveDrawingBuffer: solid,
    powerPreference: "high-performance",
  });
  if (!context) throw new Error("No WebGL2 here.");
  const gl = context;

  const program = (vs, fs) => {
    const p = gl.createProgram();
    for (const [type, src] of [
      [gl.VERTEX_SHADER, vs],
      [gl.FRAGMENT_SHADER, fs],
    ]) {
      const s = gl.createShader(type);
      if (!s) throw new Error("No shader.");
      gl.shaderSource(s, src);
      gl.compileShader(s);
      gl.attachShader(p, s);
    }
    for (const [i, n] of ["aPos", "aNrm", "aUv", "aFace"].entries()) gl.bindAttribLocation(p, i, n);
    gl.bindAttribLocation(p, 0, "aAt");
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
      const why = gl
        .getAttachedShaders(p)
        ?.map((s) => gl.getShaderInfoLog(s))
        .join("\n");
      throw new Error(gl.getProgramInfoLog(p) || why || "The stage’s shader didn’t link.");
    }
    const where = new Map();
    const u = (n) => {
      if (!where.has(n)) where.set(n, gl.getUniformLocation(p, n));
      return where.get(n) ?? null;
    };
    return { p, u };
  };
  const slabs = program(SLAB_VS, SLAB_FS),
    decals = program(SLAB_VS, DECAL_FS),
    glows = program(GLOW_VS, GLOW_FS);

  const aniso = gl.getExtension("EXT_texture_filter_anisotropic");
  const texture = (img) => {
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    if (!img) {
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.RGBA,
        1,
        1,
        0,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        new Uint8Array([0, 0, 0, 255]),
      );
      return t;
    }
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.SRGB8_ALPHA8, gl.RGBA, gl.UNSIGNED_BYTE, img);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    if (aniso) gl.texParameteri(gl.TEXTURE_2D, aniso.TEXTURE_MAX_ANISOTROPY_EXT, 8);
    return t;
  };
  const mesh = (data) => {
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    for (const [i, [n, at]] of [
      [3, 0],
      [3, 3],
      [2, 6],
      [1, 8],
    ].entries()) {
      gl.enableVertexAttribArray(i);
      gl.vertexAttribPointer(i, n, gl.FLOAT, false, 36, at * 4);
    }
    return vao;
  };

  const blank = pose([0, 0, 0], [0, 0, 0]);
  const parts = scene.panels.map((p) => {
    const img = pictures.get(p.n);
    if (!img) throw new Error(`No picture of ${p.n}.`);
    const s = p.scale ?? 1,
      extra = p.phone ? BEZEL * 2 : 0;
    const w = (img.width / DENSITY) * U * s + extra,
      h = (img.height / DENSITY) * U * s + extra,
      r = (p.r ?? 28) * U * s + extra / 2,
      D = p.phone ? 0.62 : (p.d ?? 14) * U;
    const data = slab(
      w,
      h,
      D,
      p.on === undefined ? r : 0.001,
      p.on !== undefined ? 0.0001 : p.phone ? 0.1 : Math.min(0.035, D / 3),
    );
    return {
      p,
      w,
      h,
      r,
      tex: texture(img),
      vao: mesh(data),
      count: p.on === undefined ? data.length / 9 : 44 * 3, // a decal is only a face
      edge: linear(p.phone ?? p.edge ?? "#131317"),
      m: blank,
      inv: blank,
      alpha: 1,
    };
  });
  const back = scene.win
    ? (() => {
        const data = slab(scene.win[0], scene.win[1], 0.12, 0.4, 0.035);
        return { vao: mesh(data), count: data.length / 9, tex: texture(null) };
      })()
    : null;

  const square = gl.createVertexArray();
  gl.bindVertexArray(square);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

  let cam = camera(scene.from, scene.to, scene.fov, 1.6),
    apart = 1,
    W = 0,
    H = 0;

  function place(s) {
    const n = parts.length,
      e = (apart = smooth(s.apart)),
      swing = scene.swing ?? 1;
    // The flat window is seen from straight ahead, just far enough back to fit.
    const gap = sub(scene.from, scene.to),
      far = Math.hypot(...gap),
      tan = Math.tan((scene.fov * Math.PI) / 360);
    const fit = scene.win
      ? Math.max(scene.win[0] / (2 * tan * (W / H)), scene.win[1] / (2 * tan)) * 1.12
      : far * 1.02;
    const to = mix3([0, 0, 0], scene.to, e),
      dir = norm(mix3([0, 0, 1], norm(gap), scene.win ? e : 0.35 + 0.65 * e)),
      dist = mix(fit, far, e);
    // The mouse swings the camera round whatever it is looking at.
    const yaw = s.x * 0.15 * swing * mix(0.35, 1, e),
      tip = -s.y * 0.1 * swing * mix(0.35, 1, e);
    const a = Math.atan2(dir[0], dir[2]) + yaw,
      b = clamp(Math.asin(dir[1]) + tip, -1.2, 1.2);
    const eye = add(to, [Math.sin(a) * Math.cos(b), Math.sin(b), Math.cos(a) * Math.cos(b)], dist);
    cam = camera(eye, to, scene.fov, W / H);
    const lean = scene.lean
      ? pose([0, 0, 0], mix3([scene.lean[0] * 0.55, 0, scene.lean[2] * 0.55], scene.lean, e))
      : null;
    parts.forEach((q, i) => {
      const { p } = q;
      if (p.on !== undefined) return;
      // they leave one after another
      const k = smooth(clamp(s.apart * 1.35 - (0.35 * i) / Math.max(1, n - 1))),
        lift = s.lift?.[i] ?? 0;
      const drift = 0.045 * k * Math.sin(s.t * 0.7 + i * 1.9);
      let at = add(mix3(p.flat, p.at, k), [0, drift, 0]),
        turn = mix3(p.rest ?? [0, 0, 0], p.turn ?? [0, 0, 0], k);
      if (lift) {
        at = add(at, lean ? [0, 0, 1] : cam.back, 0.75 * lift);
        turn = add(turn, [s.y * 0.05, s.x * 0.06, 0], lift);
      }
      q.m = lean ? mul(lean, pose(at, turn)) : pose(at, turn);
      q.inv = unpose(q.m);
      q.alpha = p.pop ? smooth(clamp(k * 3.2)) : 1;
    });
    for (const q of parts) {
      const host = q.p.on === undefined ? undefined : parts[q.p.on];
      if (!host) continue;
      q.m = mul(host.m, pose(q.p.at, [0, 0, 0]));
      q.inv = unpose(q.m);
      q.alpha = host.alpha;
    }
  }

  const common = (u) => {
    gl.uniform2f(u("uRes"), W, H);
    gl.uniform4f(u("uFade"), 0.03, 0.03, 0.03, 0.03);
    gl.uniform1f(u("uSolid"), solid ? 1 : 0);
    gl.uniformMatrix4fv(u("uVP"), false, cam.vp);
  };

  function draw(s) {
    if (!W || !H) return;
    place(s);
    gl.viewport(0, 0, W, H);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

    // light first, behind everything
    gl.disable(gl.DEPTH_TEST);
    gl.useProgram(glows.p);
    common(glows.u);
    gl.bindVertexArray(square);
    gl.blendFunc(gl.ONE, gl.ONE);
    for (const g of scene.glows ?? []) {
      const c = linear(g.c);
      gl.uniform3f(glows.u("uCol"), c[0] * g.k, c[1] * g.k, c[2] * g.k);
      gl.uniform1f(glows.u("uAlpha"), mix(0.35, 1, smooth(s.apart)));
      gl.uniform3fv(glows.u("uC"), g.at);
      gl.uniform3fv(
        glows.u("uR"),
        cam.right.map((v) => (v * g.size[0]) / 2),
      );
      gl.uniform3fv(
        glows.u("uU"),
        cam.up.map((v) => (v * g.size[1]) / 2),
      );
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.enable(gl.DEPTH_TEST);

    const solidParts = parts.filter((q) => q.p.on === undefined);
    const shade = scene.shadows === false ? [] : solidParts.slice(0, MAX_PANELS);
    gl.useProgram(slabs.p);
    common(slabs.u);
    gl.uniform1i(slabs.u("uTex"), 0);
    gl.uniform3fv(slabs.u("uEye"), cam.eye);
    gl.uniform3fv(slabs.u("uL"), LIGHT);
    gl.uniform2f(slabs.u("uLight"), 0.62, 0.72);
    // the mouse's lamp hangs a little in front of the panels
    const beam = ray(cam, s.x * 0.5 + 0.5, s.y * 0.5 + 0.5),
      reach = (2.6 - cam.eye[2]) / (beam[2] || -1);
    gl.uniform3fv(
      slabs.u("uPtr"),
      scene.lean ? add(cam.eye, beam, 22) : add(cam.eye, beam, clamp(reach, 4, 40)),
    );
    const inv = new Float32Array(16 * MAX_PANELS),
      box = new Float32Array(4 * MAX_PANELS);
    shade.forEach((q, i) => {
      inv.set(q.inv, i * 16);
      box.set([q.w / 2, q.h / 2, q.r, q.alpha * 0.86], i * 4);
    });
    gl.uniformMatrix4fv(slabs.u("uInv"), false, inv);
    gl.uniform4fv(slabs.u("uBox"), box);
    gl.uniform1i(slabs.u("uN"), shade.length);

    const one = (q, m, self, o) => {
      gl.uniformMatrix4fv(slabs.u("uM"), false, m);
      gl.uniform1i(slabs.u("uSelf"), self);
      gl.uniform1f(slabs.u("uAlpha"), o.alpha);
      gl.uniform3fv(slabs.u("uEdge"), o.edge);
      gl.uniform1f(slabs.u("uShine"), o.shine);
      gl.uniform1f(slabs.u("uBlank"), o.blank);
      gl.uniform1f(slabs.u("uMetal"), o.phone ? 1 : 0);
      if (o.phone)
        gl.uniform3f(slabs.u("uScreen"), o.phone.w / 2 - BEZEL, o.phone.h / 2 - BEZEL, o.phone.r - BEZEL);
      gl.bindTexture(gl.TEXTURE_2D, q.tex);
      gl.bindVertexArray(q.vao);
      gl.drawArrays(gl.TRIANGLES, 0, q.count);
    };
    const e = smooth(s.apart);
    if (back && e < 0.6)
      one(back, pose([0, 0, mix(-0.17, -2.4, e)], [0, 0, 0]), -1, {
        alpha: 1 - smooth(e / 0.6),
        edge: linear("#1a1a1f"),
        shine: 1,
        blank: 1,
      });
    // what rises out of the window can be see-through on its way, so it goes last
    for (const q of [...solidParts].sort((a, b) => Number(!!a.p.pop) - Number(!!b.p.pop))) {
      if (q.alpha <= 0.003) continue;
      one(q, q.m, shade.indexOf(q), {
        alpha: q.alpha,
        edge: q.edge,
        shine: (q.p.shine ?? 1) * (q.p.phone ? 2.2 : 1),
        blank: 0,
        phone: q.p.phone ? q : undefined,
      });
    }
    for (const q of parts) {
      if (q.p.on === undefined || q.alpha <= 0.003) continue;
      gl.useProgram(decals.p);
      common(decals.u);
      gl.uniformMatrix4fv(decals.u("uM"), false, q.m);
      gl.uniform1f(decals.u("uAlpha"), q.alpha);
      gl.bindTexture(gl.TEXTURE_2D, q.tex);
      gl.bindVertexArray(q.vao);
      gl.depthMask(false);
      gl.drawArrays(gl.TRIANGLES, 0, q.count);
      gl.depthMask(true);
    }
    gl.bindVertexArray(null);
  }

  return {
    resize(w, h) {
      if (w === W && h === H) return;
      W = canvas.width = w;
      H = canvas.height = h;
    },
    draw,
    hit(u, v) {
      const d = ray(cam, u, v);
      let best = -1,
        near = Infinity;
      parts.forEach((q, i) => {
        if (q.p.on !== undefined || q.alpha < 0.5) return;
        const a = apply(q.inv, cam.eye),
          b = apply(q.inv, d, 0),
          t = -a[2] / b[2];
        if (t > 0 && t < near && Math.abs(a[0] + b[0] * t) < q.w / 2 && Math.abs(a[1] + b[1] * t) < q.h / 2) {
          near = t;
          best = i;
        }
      });
      return best;
    },
    /** a new picture for a panel, the same size as the old one */
    paint(name, img) {
      for (const q of parts)
        if (q.p.n === name) {
          gl.bindTexture(gl.TEXTURE_2D, q.tex);
          gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, img);
          gl.generateMipmap(gl.TEXTURE_2D);
        }
    },
    /** where the logo floats in the picture, and how wide it is, both from 0 to 1 */
    anchor() {
      const a = scene.anchor;
      if (!a) return null;
      const at = mix3(a.flat ?? a.at, a.at, apart),
        half = a.w / 2,
        [x, y] = project(cam, at);
      return {
        x,
        y,
        w: project(cam, add(at, cam.right, half))[0] - project(cam, add(at, cam.right, -half))[0],
      };
    },
    dispose() {
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    },
  };
}
