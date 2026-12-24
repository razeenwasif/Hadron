import { by, createAtom, seat, TRIO, turned, VIEW } from "./atom-draw.js";
import { clamp, mix, smooth } from "./math.js";
import { ease, everyFrame, pointer, ripple, whileNear } from "./pointer.js";

// The logo, alive. Three quarks circle inside the crescent; take hold of one and the strings to the others stretch and
// glow. Pull too far and a string snaps, but a quark is never left on its own: the energy in the string makes two more, one
// to complete the three and one to go with the quark you took. That pair flies off and fades.
const SNAP = 1.3, // how far a quark goes before its string gives way
  WIDE = 1.3; // half the width of the whole logo, ring and all

class Quarks {
  spin = 1.98;
  held = -1;
  hand = [0, 0, 0.3];
  handSpeed = [0, 0];
  lure = null; // a pointer close by, which the nearest quark leans towards
  pairs = [];
  loose = 0; // 0 while the three share the loop of the logo, 1 while each is on its own strings
  three = [0, 1, 2].map((i) => ({ at: seat(i, 1.98), go: [0, 0, 0], size: TRIO.size }));

  /** the quark nearest a point, if there is one close by */
  nearest(x, y) {
    let best = -1,
      near = 0.42;
    this.three.forEach((q, i) => {
      const d = Math.hypot(q.at[0] - x, q.at[1] - y);
      if (d < near) [best, near] = [i, d];
    });
    return best;
  }

  /** moves everything on by dt; true when a string snapped */
  step(dt, turn) {
    this.spin += dt * (this.held < 0 ? 0.55 : 0.12);
    const heart = by(turn, [...TRIO.at, 0]);
    let snapped = false;
    const drawn = this.held < 0 && this.lure ? this.nearest(...this.lure) : -1;
    const busy = this.held >= 0 || drawn >= 0 || this.three.some((q) => Math.hypot(...q.go) > 1);
    this.loose = mix(this.loose, busy ? 1 : 0, ease(dt, busy ? 22 : 5));
    this.three.forEach((q, i) => {
      q.size = mix(q.size, TRIO.size, ease(dt, 5));
      const home = by(turn, seat(i, this.spin)),
        to = i === this.held ? this.hand : home,
        k = i === this.held ? 420 : 90,
        drag = i === this.held ? 34 : 9;
      for (let n = 0; n < 3; n++) {
        let pull = (to[n] - q.at[n]) * k - q.go[n] * drag;
        // the other two lean after the one that is being taken
        if (this.held >= 0 && i !== this.held) pull += (this.hand[n] - q.at[n]) * 14;
        if (i === drawn && n < 2) pull += (this.lure[n] - q.at[n]) * 70;
        q.go[n] += pull * dt;
        q.at[n] += q.go[n] * dt;
      }
    });
    const q = this.three[this.held];
    if (q) {
      const away = Math.hypot(q.at[0] - heart[0], q.at[1] - heart[1]);
      if (away > SNAP) {
        const out = [(q.at[0] - heart[0]) / away, (q.at[1] - heart[1]) / away];
        const fling = [0, 1].map((n) => out[n] * 0.6 + clamp(this.handSpeed[n] * 0.2, -0.6, 0.6));
        this.pairs = [
          ...this.pairs.slice(-2),
          {
            at: [q.at[0] - out[0] * 0.4, q.at[1] - out[1] * 0.4], // the string broke behind the one in your hand
            go: fling,
            age: 0,
            angle: Math.atan2(out[1], out[0]),
            wide: 0.4,
          },
        ];
        this.three[this.held] = {
          at: [heart[0] + out[0] * 0.55, heart[1] + out[1] * 0.55, 0.1],
          go: [-out[0] * 3, -out[1] * 3, 0],
          size: 0.02,
        };
        this.held = -1;
        snapped = true;
      }
    }
    for (const p of this.pairs) {
      p.age += dt;
      p.angle += dt * 5;
      p.wide = mix(p.wide, 0.17, ease(dt, 7));
      for (const n of [0, 1]) {
        p.at[n] += p.go[n] * dt;
        p.go[n] *= 1 - ease(dt, 1.4);
      }
    }
    this.pairs = this.pairs.filter((p) => p.age < 1.7);
    return snapped;
  }

  /** what to draw */
  shape() {
    const balls = this.three.map((q) => [...q.at, q.size]),
      strings = [];
    for (const [i, j] of [
      [0, 1],
      [1, 2],
      [2, 0],
    ]) {
      const a = this.three[i].at,
        b = this.three[j].at,
        far = clamp((Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) - 0.5) / (SNAP - 0.5));
      strings.push({ from: a, to: b, thick: 0.034 * this.loose, pull: far });
    }
    for (const p of this.pairs) {
      // gone before it is old, and before it reaches the edge of the picture
      const room = VIEW - 0.2 - Math.hypot(p.at[0], p.at[1]) - p.wide,
        k = smooth(clamp((1.7 - p.age) / 0.7)) * smooth(clamp(p.age * 9 + 0.3)) * smooth(clamp(room / 0.5)),
        x = Math.cos(p.angle) * p.wide,
        y = Math.sin(p.angle) * p.wide;
      const a = [p.at[0] + x, p.at[1] + y, 0.3],
        b = [p.at[0] - x, p.at[1] - y, 0.3];
      balls.push([...a, 0.13 * k + 1e-4], [...b, 0.13 * k + 1e-4]);
      strings.push({ from: a, to: b, thick: 0.034 * k + 1e-4, pull: clamp(p.wide * 1.4) * k });
    }
    return { balls, strings, loop: 1 - this.loose };
  }
}

/** Puts a living logo inside `box`, which is where `spot` says: { x, y, w, show, grab } in pixels from the box's corner. */
function mountAtom(box, spot, onLost) {
  const canvas = document.createElement("canvas"),
    grip = document.createElement("div");
  canvas.className = "hd-atom";
  canvas.setAttribute("aria-hidden", "true");
  grip.className = "hd-atom-grip";
  const atom = createAtom(canvas);
  box.append(canvas, grip);
  const quarks = new Quarks();
  let place = null,
    pixels = 0,
    lost = false;

  const point = (e) => {
    const b = canvas.getBoundingClientRect(),
      r = b.width / 2 / VIEW;
    return [(e.clientX - b.left - b.width / 2) / r, -(e.clientY - b.top - b.height / 2) / r];
  };
  const follow = (e) => {
    let [x, y] = point(e);
    const far = Math.max(1, Math.hypot(x, y) / 1.65); // as far as an arm reaches
    x /= far;
    y /= far;
    quarks.handSpeed = [(x - quarks.hand[0]) * 60, (y - quarks.hand[1]) * 60].map((v, n) =>
      mix(quarks.handSpeed[n], v, 0.3),
    );
    quarks.hand = [x, y, 0.3];
  };
  const release = () => {
    quarks.held = -1;
    grip.classList.remove("is-held");
  };
  grip.addEventListener("pointerdown", (e) => {
    const i = quarks.nearest(...point(e));
    if (i < 0) return;
    e.preventDefault();
    grip.setPointerCapture(e.pointerId);
    grip.classList.add("is-held");
    follow(e);
    quarks.handSpeed = [0, 0];
    quarks.held = i;
  });
  grip.addEventListener("pointermove", (e) => {
    if (quarks.held >= 0) return follow(e);
    quarks.lure = e.pointerType === "touch" ? null : point(e);
    grip.classList.toggle("is-near", quarks.nearest(...point(e)) >= 0);
  });
  grip.addEventListener("pointerleave", () => (quarks.lure = null));
  for (const n of ["pointerup", "pointercancel", "lostpointercapture"]) grip.addEventListener(n, release);
  // a plain click still opens the picture underneath
  let moved = false;
  grip.addEventListener("pointerdown", () => (moved = false));
  grip.addEventListener("pointermove", () => (moved ||= quarks.held >= 0));
  grip.addEventListener("click", (e) => {
    if (moved) return;
    for (const el of document.elementsFromPoint(e.clientX, e.clientY)) {
      const button = el !== grip && el.closest("button, a");
      if (button) return button.click();
    }
  });

  const stop = everyFrame((dt, t) => {
    if (lost) return;
    const b = box.getBoundingClientRect();
    if (b.bottom < -100 || b.top > innerHeight + 100) return;
    place = spot(b);
    canvas.style.visibility = grip.style.visibility = place ? "" : "hidden";
    if (!place) return;
    const { x, y, w, show = 1, grab = true } = place,
      css = (w / 2 / WIDE) * 2 * VIEW,
      want = Math.min(1000, Math.round((css * Math.min(devicePixelRatio || 1, 2)) / 32) * 32);
    if (want !== pixels) pixels = canvas.width = canvas.height = Math.max(64, want);
    canvas.style.width = canvas.style.height = `${css}px`;
    canvas.style.transform = `translate3d(${x - css / 2}px, ${y - css / 2}px, 0)`;
    canvas.style.opacity = String(show);
    const g = w * 0.6; // only the middle takes the pointer, where the quarks are
    grip.style.width = grip.style.height = `${g}px`;
    grip.style.transform = `translate3d(${x - g / 2}px, ${y - g * 0.6}px, 0)`;
    grip.style.pointerEvents = grab ? "" : "none";
    if (!grab && quarks.held >= 0) release();

    const hx = pointer.here ? clamp((pointer.clientX - b.left - x) / innerWidth, -0.6, 0.6) : pointer.x * 0.5,
      hy = pointer.here ? clamp((pointer.clientY - b.top - y) / innerHeight, -0.6, 0.6) : pointer.y * 0.5;
    const turn = turned(hx * 1.05 - 0.08, hy * 0.85 + 0.06);
    // small steps, so a stiff string stays calm when a frame is late
    for (let left = dt; left > 1e-5; left -= 1 / 240)
      if (quarks.step(Math.min(left, 1 / 240), turn)) {
        const p = quarks.pairs.at(-1).at,
          r = css / 2 / VIEW;
        release();
        ripple(b.left + x + p[0] * r, b.top + y - p[1] * r, 1);
      }
    atom.draw({ turn, t, mouse: [hx, -hy], ...quarks.shape() });
    box.classList.add("has-atom");
  });
  const close = () => {
    stop();
    if (!lost) atom.dispose();
    canvas.remove();
    grip.remove();
    box.classList.remove("has-atom");
  };
  canvas.addEventListener("webglcontextlost", () => {
    if (lost || !canvas.isConnected) return;
    lost = true;
    close();
    onLost?.();
  });
  return close;
}

/** The one at the top of the page, which floats down beside the clock in the first scene as you scroll. */
export function mountHeroAtom(slot, home) {
  const hero = slot.closest(".hd-hero");
  mountAtom(
    hero,
    (box) => {
      if (box.bottom < 0) return null;
      const s = slot.getBoundingClientRect(),
        start = { x: s.left + s.width / 2 - box.left, y: s.top + s.height / 2 - box.top, w: s.width },
        goal = home?.anchor();
      if (!goal) return start;
      const gx = goal.x - scrollX - box.left,
        gy = goal.y - scrollY - box.top;
      // it has arrived by the time its place in the scene is a little above the middle of the window
      const land = clamp(scrollY / Math.max(200, gy + box.top + scrollY - innerHeight * 0.46)),
        k = smooth(land);
      return {
        x: mix(start.x, gx, k),
        y: mix(start.y, gy, k),
        w: mix(start.w, goal.w, k),
        // it goes behind the words on its way
        show: 1 - 0.75 * Math.sin(Math.PI * clamp((land - 0.06) / 0.72)) ** 2,
        grab: land < 0.12 || land > 0.7,
      };
    },
    () => slot.classList.add("is-flat"),
  );
}

/** The one in the middle of the tools that can talk to Hadron. */
export function mountSceneAtom(scene) {
  let close = null;
  const box = scene.host.parentElement,
    layer = document.createElement("div");
  layer.className = "hd-atom-layer";
  box.append(layer);
  whileNear(
    scene.host,
    "40%",
    () => {
      close ??= mountAtom(layer, (b) => {
        const a = scene.anchor();
        return a && { x: a.x - scrollX - b.left, y: a.y - scrollY - b.top, w: a.w };
      });
    },
    () => {
      close?.();
      close = null;
    },
  );
}
