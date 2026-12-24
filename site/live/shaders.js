// Shadows here are worked out, not drawn: every panel is a rounded rectangle, so a point can ask each of the others
// whether it stands between it and the light, and how close to the edge. That gives the soft shadow of a large lamp, and it
// stays right while the panels move.
export const MAX_PANELS = 8;

const OUT = `
uniform vec4 uFade; uniform vec2 uRes; uniform float uSolid;
float hash(vec2 p){ return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
vec4 finish(vec3 c, float a){
  vec2 v = gl_FragCoord.xy / uRes, k = smoothstep(vec2(0.), uFade.xy, v) * smoothstep(vec2(0.), uFade.zw, 1. - v);
  c = mix(c, 1. - exp(-(c - .8) / .3) * .2, step(.8, c));
  c = mix(c * 12.92, 1.055 * pow(max(c, vec3(1e-6)), vec3(1. / 2.4)) - .055, step(.0031308, c));
  if (uSolid < .5) c += (hash(gl_FragCoord.xy) + hash(gl_FragCoord.xy + 71.7) - 1.) * 1.1 / 255.;
  c = clamp(c, 0., 1.) * a * k.x * k.y; a *= k.x * k.y;
  return vec4(c, a);
}`;

export const SLAB_VS = `#version 300 es
in vec3 aPos; in vec3 aNrm; in vec2 aUv; in float aFace;
uniform mat4 uM, uVP;
out vec3 vP, vN; out vec2 vUv, vL; out float vFace;
void main(){ vec4 p = uM * vec4(aPos, 1.); vP = p.xyz; vN = mat3(uM) * aNrm; vUv = aUv; vL = aPos.xy; vFace = aFace; gl_Position = uVP * p; }`;

export const SLAB_FS = `#version 300 es
precision highp float;
in vec3 vP, vN; in vec2 vUv, vL; in float vFace; out vec4 o;
uniform sampler2D uTex; uniform vec3 uEye, uL, uEdge, uPtr; uniform vec2 uLight;
uniform mat4 uInv[${MAX_PANELS}]; uniform vec4 uBox[${MAX_PANELS}]; uniform int uN, uSelf;
uniform float uAlpha, uShine, uMetal, uBlank; uniform vec3 uScreen;
${OUT}
float box(vec2 q, vec2 h, float r){ q = abs(q) - h + r; return length(max(q, 0.)) + min(max(q.x, q.y), 0.) - r; }
// how much of the light coming along d gets past the other panels
float past(vec3 d, float near, float grow){
  float s = 1.;
  for (int i = 0; i < ${MAX_PANELS}; i++) {
    if (i >= uN) break; if (i == uSelf) continue;
    vec3 a = (uInv[i] * vec4(vP, 1.)).xyz, b = mat3(uInv[i]) * d; if (abs(b.z) < 1e-3) continue;
    float t = -a.z / b.z; if (t < .015) continue;
    float w = near + t * grow;
    s *= 1. - uBox[i].w * (1. - smoothstep(-w, w, box(a.xy + b.xy * t, uBox[i].xy, uBox[i].z)));
  }
  return s;
}
float lamp(vec3 r, vec3 d, float k){ return pow(max(dot(r, normalize(d)), 0.), k); }
void main(){
  vec3 n = normalize(vN), v = normalize(uEye - vP), r = reflect(-v, n), base; float face = step(.5, vFace);
  float sun = max(dot(n, uL), 0.) * past(uL, .05, .4), sky = mix(1., past(n, .25, .9), .5);
  vec2 uv = vUv; float glass = 0.;
  if (uMetal > .5) { float e = box(vL, uScreen.xy, uScreen.z); glass = face * smoothstep(-.004, .004, e); uv = vL / (uScreen.xy * 2.) * vec2(1., -1.) + .5; }
  vec3 pic = mix(texture(uTex, uv).rgb, vec3(.012, .012, .014), uBlank);
  base = mix(uEdge, mix(pic, vec3(.0006), glass), face);
  vec3 c = base * (uLight.x * sky + uLight.y * sun);
  // the mouse carries a small lamp that catches the edges; the faces stay matte
  vec3 m = uPtr - vP; float d = dot(m, m), warm = exp(-d * .16);
  float edge = 1. - face;
  c += edge * uShine * (lamp(r, vec3(-.35, 1., .5), 14.) * .5 + lamp(r, vec3(-1., .25, .35), 9.) * .1 + warm * .16 * max(dot(n, normalize(m)), 0.)) * mix(vec3(1.), uEdge * 6., uMetal * .6) * mix(sky, 1., .4);
  o = finish(c, uAlpha);
}`;

export const DECAL_FS = `#version 300 es
precision highp float;
in vec2 vUv; in vec3 vP, vN; in vec2 vL; in float vFace; out vec4 o;
uniform sampler2D uTex; uniform float uAlpha;
${OUT}
void main(){ vec4 t = texture(uTex, vUv); o = finish(vec3(.92), t.a * uAlpha); }`;

export const GLOW_VS = `#version 300 es
in vec2 aAt; uniform mat4 uVP; uniform vec3 uC, uR, uU; out vec2 v;
void main(){ v = aAt; gl_Position = uVP * vec4(uC + uR * aAt.x + uU * aAt.y, 1.); }`;
export const GLOW_FS = `#version 300 es
precision highp float; in vec2 v; out vec4 o; uniform vec3 uCol; uniform float uAlpha;
${OUT}
void main(){ float r = length(v), k = max(0., 1. - r); vec4 c = finish(uCol * k * k * exp(-r * r * 2.2), uAlpha); o = vec4(c.rgb, max(c.r, max(c.g, c.b))); }`;
