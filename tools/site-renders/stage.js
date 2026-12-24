// The photo studio. Every panel is a matte slab with real thickness, lit by one large soft light and a coloured one
// behind. A picture is the average of a few hundred frames, each with the light, the lens and the pixel moved a little,
// which is what gives soft shadows, depth of field and clean edges. It stands on pure black, so it sits on the page
// without a frame.
import * as THREE from 'three';
import { SCENES } from './scenes.js';

const U = 0.01;                                       // a CSS pixel, in world units
const renderer = new THREE.WebGLRenderer({ antialias: false, alpha: true, preserveDrawingBuffer: true });
renderer.setPixelRatio(1);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFShadowMap;
renderer.toneMapping = THREE.NoToneMapping;
document.body.append(renderer.domElement);
const maxAniso = renderer.capabilities.getMaxAnisotropy();

/* what the edges reflect: a dark room with two long lamps in it */
const room = new THREE.Scene();
const lamp = (w, h, x, y, z, c, i) => { const m = new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshBasicMaterial({ color: new THREE.Color(c).multiplyScalar(i), side: THREE.DoubleSide })); m.position.set(x, y, z); m.lookAt(0, 0, 0); room.add(m); };
lamp(9, 2.2, -3, 8, 4, '#fff0e4', 5); lamp(2, 8, -9, 1, 1, '#ffe2cc', 2.4); lamp(3, 5, 9, 2, -3, '#ffa56b', 1.6);
const env = new THREE.PMREMGenerator(renderer).fromScene(room, 0.03).texture;

const rounded = (w, h, r) => { const s = new THREE.Shape(), x = -w / 2, y = -h / 2; r = Math.min(r, w / 2, h / 2); s.moveTo(x + r, y); s.lineTo(x + w - r, y); s.absarc(x + w - r, y + r, r, -Math.PI / 2, 0); s.lineTo(x + w, y + h - r); s.absarc(x + w - r, y + h - r, r, 0, Math.PI / 2); s.lineTo(x + r, y + h); s.absarc(x + r, y + h - r, r, Math.PI / 2, Math.PI); s.lineTo(x, y + r); s.absarc(x + r, y + r, r, Math.PI, Math.PI * 1.5); return s; };
const load = name => new Promise((ok, no) => new THREE.TextureLoader().load(`/shots/${name}.png`, t => { t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = maxAniso; t.generateMipmaps = true; t.minFilter = THREE.LinearMipmapLinearFilter; ok(t); }, undefined, no));
const cast = (m, a = true, b = true) => { m.castShadow = a; m.receiveShadow = b; return m; };

const kit = {
  THREE, U, cast, rounded,
  mat: (color, o = {}) => new THREE.MeshPhysicalMaterial({ color, roughness: 0.42, metalness: 0, clearcoat: 0.5, clearcoatRoughness: 0.35, envMap: env, envMapIntensity: 0.7, ...o }),
  /** a panel as a slab: its picture on the front, dark graphite round the sides */
  async slab(name, { r = 26, d = 14, edge = '#131317', gloss = 0.1, shine = 0.3, dim = 1, scale = 1 } = {}) {
    const tex = await load(name), w = (tex.image.width / 3) * U * scale, h = (tex.image.height / 3) * U * scale, D = d * U, R = r * U * scale, b = Math.min(0.03, D / 3);
    const g = new THREE.Group(), body = new THREE.ExtrudeGeometry(rounded(w - b * 2, h - b * 2, R - b), { depth: D - b * 2, bevelEnabled: true, bevelThickness: b, bevelSize: b, bevelSegments: 6, curveSegments: 24 });
    body.translate(0, 0, -D + b);
    g.add(cast(new THREE.Mesh(body, kit.mat(edge, { envMapIntensity: shine, clearcoat: 0, roughness: 0.6, specularIntensity: 0.35 }))));
    const face = new THREE.ShapeGeometry(rounded(w - b * 1.6, h - b * 1.6, R - b * 0.8), 24), p = face.attributes.position, uv = face.attributes.uv;
    for (let i = 0; i < p.count; i++) uv.setXY(i, p.getX(i) / w + 0.5, p.getY(i) / h + 0.5);
    const front = cast(new THREE.Mesh(face, new THREE.MeshPhysicalMaterial({ map: tex, color: new THREE.Color(dim, dim, dim), roughness: 0.62, specularIntensity: gloss })), false, true);
    front.position.z = 0.003; g.add(front);
    g.userData = { w, h };
    return g;
  },
  /** light with no lamp to see: a soft pool of colour, facing the camera, or lying `flat` on whatever it was added to */
  glow(color, size, strength = 1, flat = false) {
    const m = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.ShaderMaterial({ transparent: true, depthWrite: false, blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor, blendSrcAlpha: THREE.ZeroFactor, blendDstAlpha: THREE.OneFactor, uniforms: { c: { value: new THREE.Color(color).multiplyScalar(strength) } },
      vertexShader: 'varying vec2 v; void main(){ v = uv * 2. - 1.; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.); }',
      fragmentShader: 'varying vec2 v; uniform vec3 c; void main(){ float r = length(v), k = max(0., 1. - r); gl_FragColor = vec4(c * k * k * exp(-r * r * 2.2), 1.); }' }));
    m.scale.set(size[0], size[1], 1); m.userData.glow = !flat; return m;
  },
  /** the mark in the logo: three quarks held by a ring, with an orbit round them */
  quarks(R = 1) {
    const g = new THREE.Group(), white = () => kit.mat('#f7f3ef', { roughness: 0.3, clearcoat: 1, clearcoatRoughness: 0.2, envMapIntensity: 0.9 });
    const turn = [Math.PI / 2 + 0.16, Math.PI * 7 / 6 + 0.16, Math.PI * 11 / 6 + 0.16];
    for (const a of turn) {
      const ball = cast(new THREE.Mesh(new THREE.SphereGeometry(R * 0.34, 96, 64), white())); ball.position.set(Math.cos(a) * R * 0.6, Math.sin(a) * R * 0.6, 0); g.add(ball);
      const arc = cast(new THREE.Mesh(new THREE.TorusGeometry(R * 0.6, R * 0.045, 24, 60, 0.62), kit.mat('#f58a4b', { emissive: new THREE.Color('#f0702c'), emissiveIntensity: 0.55 }))); arc.rotation.z = a + Math.PI / 3 - 0.31; g.add(arc);
    }
    const orbit = cast(new THREE.Mesh(new THREE.TorusGeometry(R * 1.62, R * 0.035, 24, 200), kit.mat('#f58a4b', { emissive: new THREE.Color('#f0702c'), emissiveIntensity: 0.7 }))); orbit.rotation.set(-1.16, 0.32, 0); g.add(orbit);
    return g;
  },
};

const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2)), flat = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1), pass = new THREE.Scene(); pass.add(quad);
const VS = 'varying vec2 v; void main(){ v = uv; gl_Position = vec4(position.xy, 0., 1.); }';
const add = new THREE.ShaderMaterial({ uniforms: { t: { value: null }, k: { value: 1 } }, vertexShader: VS, fragmentShader: 'varying vec2 v; uniform sampler2D t; uniform float k; void main(){ gl_FragColor = min(texture2D(t, v), vec4(6.)) * k; }', blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor, depthTest: false, depthWrite: false });
// the last step: a gentle shoulder, sRGB, black at the frame's edge, and enough grain that dark gradients don't band
const out = new THREE.ShaderMaterial({ uniforms: { t: { value: null }, e: { value: new THREE.Vector4() }, clear: { value: false } }, vertexShader: VS, depthTest: false, fragmentShader: `varying vec2 v; uniform sampler2D t; uniform vec4 e; uniform bool clear; float h(vec2 p){ return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
  void main(){ vec3 c = texture2D(t, v).rgb; c = mix(c, 1. - exp(-(c - .8) / .3) * .2, step(.8, c)); vec2 a = smoothstep(vec2(0.), e.xy, v) * smoothstep(vec2(0.), e.zw, 1. - v); c *= a.x * a.y;
    c = mix(c * 12.92, 1.055 * pow(max(c, 1e-6), vec3(1. / 2.4)) - .055, step(.0031308, c)); float g = h(gl_FragCoord.xy) + h(gl_FragCoord.xy + 71.7) - 1.; if (!clear) c = clamp(c + g * 1.1 / 255. * step(.002, c), 0., 1.);
    // see-through where there is no slab: light keeps just enough opacity to look the same over black as it does in the others
    gl_FragColor = vec4(c, clear ? max(texture2D(t, v).a * a.x * a.y, max(c.r, max(c.g, c.b))) : 1.); }` });

const halton = (i, b) => { let f = 1, r = 0; while (i > 0) { f /= b; r += f * (i % b); i = Math.floor(i / b); } return r; };
const disc = (i, a, b) => { const r = Math.sqrt(halton(i, a)), t = halton(i, b) * Math.PI * 2; return [r * Math.cos(t), r * Math.sin(t)]; };

const built = {};
async function build(name, view) {
  const def = { ...SCENES[name], ...(SCENES[name][view].build ? SCENES[name][view] : {}) }, build_ = def.build, scene = new THREE.Scene(), root = new THREE.Group(); scene.add(root);
  scene.add(new THREE.AmbientLight('#f6f0ec', Math.PI * (def.ambient ?? 0.46)));
  const key = new THREE.DirectionalLight('#ffffff', Math.PI * (def.key ?? 0.72)); key.castShadow = true;
  key.shadow.mapSize.set(2048, 2048); key.shadow.bias = -0.0006; key.shadow.normalBias = 0.02; key.shadow.radius = 2;
  const s = def.reach ?? 11; Object.assign(key.shadow.camera, { left: -s, right: s, top: s, bottom: -s, near: 1, far: 50 });
  scene.add(key, key.target);
  await build_(root, kit, scene);
  return { def, scene, key };
}

window.shoot = async (name, view, samples) => {
  const { def, scene, key } = (built[SCENES[name][view].build ? name + view : name] ??= await build(name, view)), v = SCENES[name][view], [W, H] = v.size;
  renderer.setSize(W, H);
  const one = new THREE.WebGLRenderTarget(W, H, { type: THREE.HalfFloatType }), sum = new THREE.WebGLRenderTarget(W, H, { type: THREE.FloatType, depthBuffer: false });
  const cam = new THREE.PerspectiveCamera(v.fov ?? 26, W / H, 0.5, 120), eye = new THREE.Vector3(...v.from), to = new THREE.Vector3(...v.to);
  cam.position.copy(eye); cam.lookAt(to); cam.updateMatrixWorld();
  const right = new THREE.Vector3().setFromMatrixColumn(cam.matrixWorld, 0), up = new THREE.Vector3().setFromMatrixColumn(cam.matrixWorld, 1);
  const focus = v.focus ? new THREE.Vector3(...v.focus).sub(eye).dot(to.clone().sub(eye).normalize()) : eye.distanceTo(to), base = cam.projectionMatrix.clone(), lens = v.lens ?? 0.06;
  scene.traverse(o => { if (o.userData.glow) o.quaternion.copy(cam.quaternion); });
  const L = new THREE.Vector3(...(def.light ?? [-6, 9, 11])), lr = new THREE.Vector3(1, 0, 0).cross(L).normalize(), lu = lr.clone().cross(L).normalize();
  renderer.autoClear = true; renderer.setClearColor(0, 0); renderer.setRenderTarget(sum); renderer.clear();
  for (let i = 1; i <= samples; i++) {
    const [ax, ay] = disc(i, 2, 3), [bx, by] = disc(i, 5, 7), size = def.soft ?? 2.6;
    key.position.copy(L).addScaledVector(lr, bx * size).addScaledVector(lu, by * size);
    cam.position.copy(eye).addScaledVector(right, ax * lens).addScaledVector(up, ay * lens);
    cam.projectionMatrix.copy(base); const m = cam.projectionMatrix.elements;
    m[8] += (-m[0] * ax * lens) / focus + ((halton(i, 11) - 0.5) * 2.2) / W; m[9] += (-m[5] * ay * lens) / focus + ((halton(i, 13) - 0.5) * 2.2) / H;
    cam.projectionMatrixInverse.copy(cam.projectionMatrix).invert();
    renderer.autoClear = true; renderer.setRenderTarget(one); renderer.render(scene, cam);
    renderer.autoClear = false; quad.material = add; add.uniforms.t.value = one.texture; add.uniforms.k.value = 1 / samples; renderer.setRenderTarget(sum); renderer.render(pass, flat);
    if (i % 16 === 0) await new Promise(r => setTimeout(r));
  }
  quad.material = out; out.uniforms.clear.value = !!v.clear; out.uniforms.t.value = sum.texture; out.uniforms.e.value.set(...(v.fade ?? [0.06, 0.08, 0.06, 0.08])); renderer.setRenderTarget(null); renderer.render(pass, flat);
  out.uniforms.clear.value = false;
  const url = renderer.domElement.toDataURL('image/png'); one.dispose(); sum.dispose();
  return url;
};
window.scenes = Object.fromEntries(Object.entries(SCENES).map(([k, d]) => [k, ['wide', 'tall'].filter(x => d[x])]));
window.ready = true;
