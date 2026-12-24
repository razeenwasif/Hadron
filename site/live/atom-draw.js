// Draws Hadron's logo in liquid metal: the crescent, the ring round it, and quarks joined by strings. Lengths are in radii
// of the crescent. What moves is decided elsewhere (atom.js); this only needs to know where everything is.
export const VIEW = 2.3; // half the width of the picture, so a stray pair has room to get away
const BALLS = 9,
  STRINGS = 6;
export const TRIO = { at: [0.03, 0.16], reach: 0.27, size: 0.15 };

const VS = `#version 300 es
in vec2 a; out vec2 v; void main(){ v = a; gl_Position = vec4(a, 0., 1.); }`;
const FS = `#version 300 es
precision highp float; in vec2 v; out vec4 o;
uniform mat3 uTurn; uniform vec2 uMouse; uniform float uT, uPx, uLoop;
uniform vec4 uBall[${BALLS}]; uniform vec3 uFrom[${STRINGS}], uTo[${STRINGS}]; uniform vec2 uPull[${STRINGS}];
const float VIEW = ${VIEW.toFixed(2)};
float smin(float a, float b, float k){ float h = max(k - abs(a - b), 0.) / k; return min(a, b) - h * h * k * .25; }
float crescent(vec3 p){
  const float K = .15, H = .17;
  float d = max(length(p.xy) - 1., .93 - length(p.xy - vec2(.28, .05)));
  vec2 q = vec2(d + K, abs(p.z) - H + K);
  return length(max(q, 0.)) + min(max(q.x, q.y), 0.) - K;
}
// a circle tipped towards us, thick in front and gone before it gets round the back
float ring(vec3 p){
  p.xy = mat2(.927, -.375, .375, .927) * (p.xy + vec2(.01, .02));
  float w = dot(p.yz, vec2(-.43, .903)), n = dot(p.yz, vec2(.903, .43)), rr = length(vec2(p.x, w)) - 1.27;
  float s = smoothstep(-.42, .5, w / 1.27 - .3 * p.x / 1.27);
  return length(vec2(rr, n)) - .1 * s + .03 * (1. - s);
}
float strings(vec3 w, vec3 p, out float pull){
  float d = 9.; pull = 0.;
  for (int i = 0; i < ${STRINGS}; i++) {
    if (uPull[i].x <= 0.) continue;
    vec3 ab = uTo[i] - uFrom[i], ap = w - uFrom[i];
    float h = clamp(dot(ap, ab) / dot(ab, ab), 0., 1.);
    // it thins in the middle as it is stretched, and shivers
    float thin = uPull[i].x * (1. - .55 * uPull[i].y * sin(h * 3.1416));
    float e = length(ap - ab * h) - thin * (1. + .16 * uPull[i].y * sin(h * 40. - uT * 26.));
    if (e < d) { d = e; pull = uPull[i].y; }
  }
  // at rest the three share one loop, as in the logo
  if (uLoop > .03) { vec2 q = vec2(length(p.xy - vec2(${TRIO.at.join(", ")})) - ${TRIO.reach}, p.z); float e = length(q) - .02 * uLoop; if (e < d) { d = e; pull = 0.; } }
  return d;
}
float balls(vec3 w){
  float d = 9.;
  for (int i = 0; i < ${BALLS}; i++) if (uBall[i].w > 0.) d = min(d, length(w - uBall[i].xyz) - uBall[i].w);
  return d;
}
float map(vec3 w){ vec3 p = w * uTurn; float k; return min(min(crescent(p), ring(p)), smin(balls(w), strings(w, p, k), .07)); }
float strip(float x, float w){ x /= w; return 1. / (1. + x * x); }
void main(){
  vec2 at = v * VIEW;
  // most of the picture is empty, and most of that can be told at a glance
  float near = length(at) - 1.5;
  for (int i = 0; i < ${BALLS}; i++) if (uBall[i].w > 0.) near = min(near, length(at - uBall[i].xy) - uBall[i].w - .12);
  for (int i = 0; i < ${STRINGS}; i++) if (uPull[i].x > 0.) { vec2 ab = uTo[i].xy - uFrom[i].xy, ap = at - uFrom[i].xy; near = min(near, length(ap - ab * clamp(dot(ap, ab) / max(dot(ab, ab), 1e-4), 0., 1.)) - .3); }
  if (near > 0.) discard;
  vec3 rd = normalize(vec3(v * .22, -1.)), ro = vec3(at, 0.) - rd * 2.;
  float t = 0., d = 1., close = 1., halo = 0., pull; bool hit = false; vec3 p;
  for (int i = 0; i < 72; i++) {
    p = ro + rd * t; d = map(p); close = min(close, d);
    float s = strings(p, p * uTurn, pull); halo = max(halo, exp(-max(s, 0.) * 15.) * pull);
    if (d < .0012) { hit = true; break; }
    t += d * .8; if (t > 4.2) break;
  }
  float cover = hit ? 1. : smoothstep(uPx * 1.5, 0., close);
  vec3 c = vec3(0.);
  if (cover > 0.) {
    vec2 e = vec2(.006, 0.);
    vec3 n = normalize(vec3(map(p + e.xyy) - map(p - e.xyy), map(p + e.yxy) - map(p - e.yxy), map(p + e.yyx) - map(p - e.yyx)));
    vec3 r = reflect(rd, n);
    float k = r.y + .32 * r.x + .14 * sin(4. * r.x + uT * .6) + .2 * uMouse.y, side = r.x + .38 * r.z + .15 * uMouse.x;
    float s = .05 + smoothstep(.02, .9, k) * (.66 + .26 * r.z) + .7 * strip(k - .45, .055) + .5 * strip(k + .64, .03)
      + .8 * strip(side + .55, .05) * smoothstep(-.6, .6, r.z) + .45 * strip(side - .8, .075);
    s = (pow(s, 1.25) + .45 * pow(1. - clamp(n.z, 0., 1.), 3.)) * (.86 + .22 * p.z);
    c = vec3(.97, .97, .98) * s;
    // the planet below lights it from underneath
    c += vec3(1., .4, .13) * (smoothstep(-.05, -.75, k) * .5 + .5 * strip(k + .5, .13)) * (.75 + .25 * uMouse.y);
    float soft = strings(p, p * uTurn, pull), b = balls(p), m = min(crescent(p * uTurn), ring(p * uTurn));
    float glow = step(soft, m) * smoothstep(.03, -.012, soft) * smoothstep(-.01, .035, b);
    c = mix(c, mix(vec3(.93, .42, .16), vec3(1., .66, .34), pull) * (.75 + .35 * pull), glow);
    c = clamp(c, 0., 1.) * cover;
  }
  vec3 h = vec3(1., .44, .15) * halo * .8 * (1. - cover * .8);
  o = vec4(c + h, max(cover, max(h.r, max(h.g, h.b))));
}`;

const flat = (list, n, size) => {
  const out = new Float32Array(n * size);
  list.slice(0, n).forEach((v, i) => out.set(v, i * size));
  return out;
};

/** Turn about y, then x, as the columns of a matrix. */
export function turned(yaw, tip) {
  const [cy, sy, cx, sx] = [Math.cos(yaw), Math.sin(yaw), Math.cos(tip), Math.sin(tip)];
  return [cy, 0, -sy, sy * sx, cx, cy * sx, sy * cx, -sx, cy * cx];
}
export const by = (m, [x, y, z]) => [
  m[0] * x + m[3] * y + m[6] * z,
  m[1] * x + m[4] * y + m[7] * z,
  m[2] * x + m[5] * y + m[8] * z,
];
/** Where a quark belongs: a third of the way round the loop from the last one. */
export const seat = (i, spin) => {
  const a = spin + (i * Math.PI * 2) / 3;
  return [
    TRIO.at[0] + TRIO.reach * Math.cos(a),
    TRIO.at[1] + TRIO.reach * Math.sin(a),
    0.03 * Math.sin(a * 2),
  ];
};

/** The logo as it is on the icon, seen a little from one side. */
export function atRest() {
  const turn = turned(-0.12, 0.08);
  return {
    turn,
    t: 1,
    mouse: [0, 0],
    loop: 1,
    strings: [],
    balls: [0, 1, 2].map((i) => [...by(turn, seat(i, 1.98)), TRIO.size]),
  };
}

export function createAtom(canvas, { solid = false } = {}) {
  const gl = canvas.getContext("webgl2", {
    alpha: true,
    antialias: false,
    premultipliedAlpha: true,
    preserveDrawingBuffer: solid,
  });
  if (!gl) throw new Error("No WebGL2 here.");
  const p = gl.createProgram();
  for (const [type, src] of [
    [gl.VERTEX_SHADER, VS],
    [gl.FRAGMENT_SHADER, FS],
  ]) {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS))
      throw new Error(gl.getShaderInfoLog(s) ?? "The logo’s shader failed.");
    gl.attachShader(p, s);
  }
  gl.linkProgram(p);
  gl.useProgram(p);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const a = gl.getAttribLocation(p, "a");
  gl.enableVertexAttribArray(a);
  gl.vertexAttribPointer(a, 2, gl.FLOAT, false, 0, 0);
  const at = Object.fromEntries(
    ["uTurn", "uMouse", "uT", "uPx", "uLoop", "uBall", "uFrom", "uTo", "uPull"].map((n) => [
      n,
      gl.getUniformLocation(p, n),
    ]),
  );
  return {
    /** balls: [x, y, z, radius]; strings: { from, to, thick, pull } */
    draw({ turn, t, mouse, loop, balls, strings }) {
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.uniformMatrix3fv(at.uTurn, false, turn);
      gl.uniform2fv(at.uMouse, mouse);
      gl.uniform1f(at.uT, t);
      gl.uniform1f(at.uPx, (VIEW * 2) / canvas.width);
      gl.uniform1f(at.uLoop, loop);
      gl.uniform4fv(at.uBall, flat(balls, BALLS, 4));
      gl.uniform3fv(
        at.uFrom,
        flat(
          strings.map((s) => s.from),
          STRINGS,
          3,
        ),
      );
      gl.uniform3fv(
        at.uTo,
        flat(
          strings.map((s) => s.to),
          STRINGS,
          3,
        ),
      );
      gl.uniform2fv(
        at.uPull,
        flat(
          strings.map((s) => [s.thick, s.pull]),
          STRINGS,
          2,
        ),
      );
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    },
    dispose() {
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    },
  };
}
