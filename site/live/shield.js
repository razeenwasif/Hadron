import { clamp, mix } from "./math.js";
import { ease, everyFrame, pointer, whileNear } from "./pointer.js";

// Shields, drawn: trackers fall on the page from outside and burst on a dome of dots that bends towards the mouse. Every
// one that bursts adds to the count on the Shields panel. It shares its dots with the dither behind it (dither.js).
const DOT = 2,
  FIRST = 17, // the count it starts from, as in the still picture
  BAYER = [
    0, 32, 8, 40, 2, 34, 10, 42, 48, 16, 56, 24, 50, 18, 58, 26, 12, 44, 4, 36, 14, 46, 6, 38, 60, 28, 52, 20,
    62, 30, 54, 22, 3, 35, 11, 43, 1, 33, 9, 41, 51, 19, 59, 27, 49, 17, 57, 25, 15, 47, 7, 39, 13, 45, 5, 37,
    63, 31, 55, 23, 61, 29, 53, 21,
  ].map((v) => v / 64);
const LOW = [150, 74, 40],
  MID = [245, 138, 75],
  HIGH = [255, 196, 140];
const colour = (k) => {
  const [a, b, f] = k < 0.5 ? [LOW, MID, k * 2] : [MID, HIGH, k * 2 - 1];
  return `rgb(${a.map((v, i) => Math.round(mix(v, b[i], clamp(f)))).join()})`;
};
const PAINT = Array.from({ length: 9 }, (_, i) => colour(i / 8));

function run(section, scene) {
  const canvas = document.createElement("canvas"),
    g = canvas.getContext("2d");
  if (!g) return () => {};
  canvas.className = "hd-shield";
  canvas.setAttribute("aria-hidden", "true");
  section.prepend(canvas);
  let W = 0,
    H = 0,
    count = FIRST,
    wait = 0.4,
    odd = false,
    due = 0;
  let falling = [],
    sparks = [],
    waves = [];
  const dome = { x: 0, y: 0, rx: 1, ry: 1 };
  // the edge of the dome at an angle, before the mouse bends it
  const edge = (a, k = 1) => [dome.x + Math.cos(a) * dome.rx * k, dome.y - Math.sin(a) * dome.ry * k];
  const hand = { a: Math.PI / 2, k: 0 };
  const bulge = (a) => hand.k * 0.085 * Math.exp(-(((a - hand.a) / 0.2) ** 2));

  const launch = () => {
    // from the two upper corners, so nothing falls through the words
    const side = Math.random() < 0.5 ? 0 : 1,
      a = side ? mix(0.12, 0.98, Math.random()) : Math.PI - mix(0.12, 0.98, Math.random()),
      [x, y] = edge(a),
      out = Math.atan2(Math.sin(a) / dome.ry, Math.cos(a) / dome.rx) + (Math.random() - 0.5) * 0.5,
      far = Math.max(W, H) * 0.42,
      speed = mix(110, 190, Math.random());
    falling.push({
      x: x + Math.cos(out) * far,
      y: y - Math.sin(out) * far,
      vx: -Math.cos(out) * speed,
      vy: Math.sin(out) * speed,
      age: 0,
      size: Math.random() < 0.3 ? 3 : 2,
    });
  };

  const stop = everyFrame((dt) => {
    due += dt;
    odd = !odd;
    if (odd && dt < 0.02) return;
    const b = section.getBoundingClientRect();
    if (b.bottom < 0 || b.top > innerHeight) return void (due = 0);
    const step = Math.min(due, 0.06);
    due = 0;
    const s = scene.host.getBoundingClientRect(),
      w = Math.ceil(b.width / DOT),
      h = Math.ceil((s.bottom - b.top) / DOT);
    if (w !== W || h !== H) {
      canvas.width = W = w;
      canvas.height = H = h;
      canvas.style.width = `${w * DOT}px`;
      canvas.style.height = `${h * DOT}px`;
    }
    dome.x = (s.left + s.width / 2 - b.left) / DOT;
    dome.y = (s.top - b.top + s.height * 0.8) / DOT;
    dome.rx = Math.min(s.width * 0.47, b.width * 0.47) / DOT;
    dome.ry = (s.height * 0.69) / DOT;

    // the mouse, as an angle round the dome and how near the dome it is
    const mx = (((pointer.x + 1) / 2) * innerWidth - b.left) / DOT - dome.x,
      my = dome.y - (((pointer.y + 1) / 2) * innerHeight - b.top) / DOT,
      off = Math.hypot(mx / dome.rx, my / dome.ry);
    hand.a = Math.atan2(my / dome.ry, mx / dome.rx);
    hand.k = mix(hand.k, my > 0 ? Math.exp(-(((off - 1) / 0.3) ** 2)) : 0, ease(step, 6));

    wait -= step;
    if (wait < 0 && falling.length < 14) {
      launch();
      wait = mix(0.25, 1.1, Math.random());
    }
    g.clearRect(0, 0, W, H);

    for (const f of falling) {
      f.x += f.vx * step;
      f.y += f.vy * step;
      f.age += step;
      const dx = (f.x - dome.x) / dome.rx,
        dy = (dome.y - f.y) / dome.ry,
        a = Math.atan2(dy, dx);
      if (Math.hypot(dx, dy) < 1.012 + bulge(a)) {
        f.gone = true;
        scene.setCount(++count);
        waves.push({ a, age: 0 });
        const nx = Math.cos(a) / dome.rx,
          ny = -Math.sin(a) / dome.ry,
          l = Math.hypot(nx, ny);
        for (let i = 0; i < 12; i++) {
          const up = 20 + Math.random() * 70,
            along = (Math.random() - 0.5) * 130;
          sparks.push({
            x: f.x,
            y: f.y,
            vx: (nx / l) * up - (ny / l) * along,
            vy: (ny / l) * up + (nx / l) * along,
            age: Math.random() * 0.25,
          });
        }
        continue;
      }
      // a tail that thins out
      const show = clamp(f.age * 2.5);
      for (let i = 0; i < 26; i++) {
        const x = Math.round(f.x - f.vx * i * 0.0105),
          y = Math.round(f.y - f.vy * i * 0.0105),
          k = (1 - i / 26) ** 1.6 * show;
        if (i > 1 && k * 0.8 < BAYER[(y & 7) * 8 + (x & 7)]) continue;
        g.fillStyle = PAINT[Math.round(k * 7)];
        const z = i < 2 ? f.size : 1;
        if (i < 2 && show < 0.5) continue;
        g.fillRect(x, y, z, z);
      }
    }
    falling = falling.filter((f) => !f.gone && f.age < 8);

    for (const p of sparks) {
      p.age += step;
      p.vy += 60 * step;
      p.x += p.vx * step;
      p.y += p.vy * step;
      const k = 1 - p.age / 1.1;
      if (k <= 0 || k < BAYER[(Math.round(p.y) & 7) * 8 + (Math.round(p.x) & 7)] * 0.7) continue;
      g.fillStyle = PAINT[Math.round(k * 8)];
      g.fillRect(Math.round(p.x), Math.round(p.y), 1, 1);
    }
    sparks = sparks.filter((p) => p.age < 1.1);

    for (const v of waves) v.age += step;
    waves = waves.filter((v) => v.age < 1.6);
    // the dome: a thin band, faint until something hits it or the mouse comes near
    const thick = 9,
      steps = Math.ceil((dome.rx + dome.ry) * 1.7);
    for (let i = 0; i <= steps; i++) {
      const a = (i / steps) * Math.PI;
      let k = 0.17 * Math.sin(a) ** 0.5 + hand.k * 0.42 * Math.exp(-(((a - hand.a) / 0.3) ** 2));
      for (const v of waves) {
        const d = Math.abs(a - v.a);
        k +=
          0.95 * Math.exp(-(((d - v.age * 0.55) / 0.055) ** 2)) * Math.exp(-v.age * 2.6) +
          0.8 * Math.exp(-((d / 0.05) ** 2)) * Math.exp(-v.age * 5);
      }
      const bend = 1 + bulge(a);
      for (let j = 0; j < thick; j++) {
        const [px, py] = edge(a, bend - j / dome.ry),
          x = Math.round(px),
          y = Math.round(py),
          v = k * (1 - j / thick) ** 1.3;
        if (v <= BAYER[(y & 7) * 8 + (x & 7)] + 0.004) continue;
        g.fillStyle = PAINT[Math.min(8, Math.round(v * 8 + 1))];
        g.fillRect(x, y, 1, 1);
      }
    }
  });
  return () => {
    stop();
    canvas.remove();
    scene.setCount(FIRST);
  };
}

export function mountShield(scene) {
  const section = scene.host.closest(".hd-scene");
  let close = null;
  whileNear(
    scene.host,
    "20%",
    () => (close ??= run(section, scene)),
    () => {
      close?.();
      close = null;
    },
  );
}
