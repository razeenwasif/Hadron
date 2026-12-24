import { mix } from "./math.js";
import { ease, everyFrame, pointer, ripple, whileNear } from "./pointer.js";

// The glow of Hadron's own home screen (apps/shell/src/start/HomeDither.tsx), let loose behind the page: an ordered dither
// of 2 px dots, amber through orange to rose. Here it breathes, swells under the mouse, and rings when you click. The canvas
// is half the size of the page and scaled up with hard edges, so each of its pixels is one dot.
const DOT = 2,
  RINGS = 4,
  WORDS = 3;
const VS = `attribute vec2 a; void main(){ gl_Position = vec4(a, 0., 1.); }`;
const FS = `precision highp float;
uniform vec2 uRes; uniform vec4 uHill; uniform vec3 uHand; uniform vec4 uRing[${RINGS}], uWords[${WORDS}]; uniform float uT, uTop;
float b2(vec2 a){ a = floor(a); return fract(a.x / 2. + a.y * a.y * .75); }
float b8(vec2 a){ return (b2(.25 * a) * .25 + b2(.5 * a)) * .25 + b2(a); }
float n(vec2 p){ return sin(p.x * 1.7 + uT * .21) * sin(p.y * 2.3 - uT * .17) + .5 * sin(p.x * 3.1 - p.y * 2.2 + uT * .13); }
void main(){
  vec2 at = vec2(gl_FragCoord.x, uRes.y - gl_FragCoord.y);
  vec2 q = (at - uHill.xy) / uHill.zw;
  float d = length(q) + .055 * n(at / uRes.y * 5.);
  float v = pow(max(0., 1. - d), 1.7) * .42;
  vec2 m = at - uHand.xy; v += uHand.z * .3 * exp(-dot(m, m) / 5200.) * (.45 + min(v * 4., .55));
  for (int i = 0; i < ${RINGS}; i++) {
    if (uRing[i].z > 2.4) continue;
    float r = (length(at - uRing[i].xy) - uRing[i].z * 250.) / (7. + uRing[i].z * 16.);
    v += uRing[i].w * .6 * exp(-r * r) * exp(-uRing[i].z * 1.9);
  }
  // nothing touches the edges of the canvas
  v *= smoothstep(0., .1, at.y / uRes.y) * smoothstep(0., .1, 1. - at.y / uRes.y);
  // and it thins out under the words
  for (int i = 0; i < ${WORDS}; i++) {
    vec2 gap = max(uWords[i].xy - at, at - uWords[i].zw);
    v *= mix(.12, 1., smoothstep(-6., 34., max(gap.x, gap.y)));
  }
  if (v <= b8(at) + .008) discard;
  float x = at.x / uRes.x * 2.;
  vec3 c = mix(mix(vec3(240., 156., 103.), vec3(232., 130., 85.), min(x, 1.)), vec3(229., 107., 111.), max(x - 1., 0.)) / 255.;
  gl_FragColor = vec4(c * uTop * (.8 + min(v, .5)), 1.);
}`;

function field(box) {
  const canvas = document.createElement("canvas"),
    gl = canvas.getContext("webgl", { alpha: true, antialias: false, powerPreference: "low-power" });
  if (!gl) return null;
  const p = gl.createProgram();
  for (const [type, src] of [
    [gl.VERTEX_SHADER, VS],
    [gl.FRAGMENT_SHADER, FS],
  ]) {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    gl.attachShader(p, s);
  }
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) return null;
  gl.useProgram(p);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.bindAttribLocation(p, 0, "a");
  gl.vertexAttribPointer(gl.getAttribLocation(p, "a"), 2, gl.FLOAT, false, 0, 0);
  const u = Object.fromEntries(
    ["uRes", "uHill", "uHand", "uRing", "uWords", "uT", "uTop"].map((n) => [n, gl.getUniformLocation(p, n)]),
  );
  // where the glow is and how far it reaches, in shares of the box: across, down, half-width, half-height
  const [x, y, w, h] = box.dataset.dither.split(" ").map(Number);
  const words = [
    ...box.parentElement.querySelectorAll(
      ".hd-scene-head, .hd-section-head, .hd-facts, .hd-guards, .hd-lines",
    ),
  ].slice(0, WORDS);
  const rings = Array.from({ length: RINGS }, () => [0, 0, 9, 0]);
  let next = 0,
    hand = 0,
    odd = false,
    due = 0;
  const onRing = ({ detail }) => {
    const b = box.getBoundingClientRect(),
      at = [detail.x - b.left, detail.y - b.top];
    if (at[1] < -300 || at[1] > b.height + 300 || at[0] < -300 || at[0] > b.width + 300) return;
    rings[next++ % RINGS] = [at[0] / DOT, at[1] / DOT, 0, detail.strength];
  };
  addEventListener("hd-ripple", onRing);
  const stop = everyFrame((dt, t) => {
    due += dt;
    odd = !odd;
    if (odd && dt < 0.02) return; // the dots are happy at half the screen's rate
    const b = box.getBoundingClientRect();
    if (b.bottom < 0 || b.top > innerHeight) return void (due = 0);
    const W = Math.max(1, Math.ceil(b.width / DOT)),
      H = Math.max(1, Math.ceil(b.height / DOT));
    if (canvas.width !== W || canvas.height !== H) {
      canvas.width = W;
      canvas.height = H;
      canvas.style.width = `${W * DOT}px`;
      canvas.style.height = `${H * DOT}px`;
      gl.viewport(0, 0, W, H);
    }
    hand = mix(hand, pointer.here ? 1 : 0, ease(due, 4));
    for (const r of rings) r[2] += due;
    due = 0;
    gl.uniform2f(u.uRes, W, H);
    gl.uniform4f(u.uHill, x * W, y * H, w * Math.max(W, 420), h * H);
    gl.uniform3f(
      u.uHand,
      ((pointer.x + 1) / 2) * (innerWidth / DOT) - b.left / DOT,
      ((pointer.y + 1) / 2) * (innerHeight / DOT) - b.top / DOT,
      hand,
    );
    gl.uniform4fv(u.uRing, rings.flat());
    gl.uniform4fv(
      u.uWords,
      Array.from({ length: WORDS }, (_, i) => {
        const r = words[i]?.getBoundingClientRect();
        return r
          ? [r.left - b.left, r.top - b.top, r.right - b.left, r.bottom - b.top].map((v) => v / DOT)
          : [-1e4, -1e4, -1e4, -1e4];
      }).flat(),
    );
    gl.uniform1f(u.uT, t);
    gl.uniform1f(u.uTop, 0.42);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  });
  box.append(canvas);
  return () => {
    stop();
    removeEventListener("hd-ripple", onRing);
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    canvas.remove();
  };
}

export function mountDither() {
  for (const box of document.querySelectorAll("[data-dither]")) {
    let close = null;
    whileNear(
      box,
      "10%",
      () => (close ??= field(box)),
      () => {
        close?.();
        close = null;
      },
    );
  }
  addEventListener("pointerdown", (e) => ripple(e.clientX, e.clientY), { passive: true });
}
