import { clamp } from "./math.js";

// One mouse and one clock for everything on the page that moves. Positions run from -1 to 1 across the window; while
// there is no mouse to follow (a phone, or it has left the page) they wander slowly instead.
export const pointer = { x: 0, y: 0, clientX: -1, clientY: -1, here: false };

let to = { x: 0, y: 0 };
const place = (e) => {
  if (e.pointerType === "touch") return;
  pointer.here = true;
  pointer.clientX = e.clientX;
  pointer.clientY = e.clientY;
  to = { x: (e.clientX / innerWidth) * 2 - 1, y: (e.clientY / innerHeight) * 2 - 1 };
};

/** How much of the way to its target something gets in dt seconds, whatever the frame rate. */
export const ease = (dt, speed) => 1 - Math.exp(-dt * speed);

const ticks = new Set();
let raf = 0,
  last = 0,
  time = 0;

function frame(now) {
  raf = requestAnimationFrame(frame);
  const dt = clamp((now - last) / 1000, 0, 0.05);
  last = now;
  time += dt;
  if (!pointer.here) to = { x: Math.sin(time * 0.4) * 0.45, y: Math.sin(time * 0.27 + 1) * 0.35 };
  const k = ease(dt, pointer.here ? 5 : 1.6);
  pointer.x += (to.x - pointer.x) * k;
  pointer.y += (to.y - pointer.y) * k;
  for (const tick of ticks) tick(dt, time);
}

/** Calls back every frame until the returned function is called. Nothing runs while nobody is listening. */
export function everyFrame(tick) {
  if (!ticks.size) {
    last = performance.now();
    raf = requestAnimationFrame(frame);
    addEventListener("pointermove", place, { passive: true });
    document.documentElement.addEventListener("pointerleave", gone);
  }
  ticks.add(tick);
  return () => {
    if (!ticks.delete(tick) || ticks.size) return;
    cancelAnimationFrame(raf);
    removeEventListener("pointermove", place);
    document.documentElement.removeEventListener("pointerleave", gone);
  };
}
function gone() {
  pointer.here = false;
  pointer.clientX = pointer.clientY = -1;
}

/** Runs `on` when an element comes within `margin` of the window, and `off` when it leaves again. */
export function whileNear(el, margin, on, off) {
  new IntersectionObserver(
    (entries) => {
      const e = entries[entries.length - 1];
      if (e?.isIntersecting) on();
      else off();
    },
    { rootMargin: `${margin} 0px` },
  ).observe(el);
}

/** Moving pictures are for people who haven't asked for less motion or less data. */
export function wantsMotion() {
  const saver = navigator.connection;
  return !matchMedia("(prefers-reduced-motion: reduce)").matches && !saver?.saveData;
}

/** Sends a ring out through the dots from a point of the window. */
export function ripple(x, y, strength = 0.6) {
  dispatchEvent(new CustomEvent("hd-ripple", { detail: { x, y, strength } }));
}
