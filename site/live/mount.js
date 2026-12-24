import { countPicture } from "./count.js";
import { createStage } from "./engine.js";
import { clamp, mix } from "./math.js";
import { ease, everyFrame, pointer, whileNear } from "./pointer.js";
import { SCENES } from "./scenes.js";

// Puts a live stage over each still on the page. The still stays underneath for the first paint, for browsers without
// WebGL2 and for people who asked for less motion.
const small = matchMedia("(max-width: 720px)");
const MOST = 4_400_000; // pixels a stage may draw

const EDITION = 1; // Firebase keeps pictures for a year, so count this up when the panels change

async function picture(name) {
  const r = await fetch(`/assets/panels/${name}.webp?${EDITION}`);
  if (!r.ok) throw new Error(`No picture of ${name}: ${r.status}`);
  return createImageBitmap(await r.blob(), { premultiplyAlpha: "none" });
}

function mountOne(host, key) {
  const views = SCENES[key];
  if (!views) throw new Error(`No scene called ${key}.`);
  const upright = host.hasAttribute("data-tall");
  let stage = null,
    canvas = null,
    scene = views.wide,
    run = 0, // counts the attempts, so a slow load can tell it has been overtaken
    stop = null,
    wanted = false,
    failed = false;
  // the hero opens apart, like its still, and folds itself up
  let apart = key === "home" ? 1 : 0,
    digits = null,
    slow = 0,
    detail = 1;
  let lift = [],
    count = 17;

  const size = () => {
    if (!canvas || !stage) return;
    const w = host.clientWidth,
      h = (w * scene.size[1]) / scene.size[0];
    const k = Math.min(devicePixelRatio || 1, 2, Math.sqrt(MOST / (w * h))) * detail;
    stage.resize(Math.round(w * k), Math.round(h * k));
  };

  const goal = (box) => {
    const vh = innerHeight,
      from = vh * 0.7,
      to = Math.max(vh * 0.1, vh * 0.5 - box.height * 0.5);
    return clamp((from - box.top) / (from - to));
  };

  function frame(dt, t) {
    if (!stage || !canvas) return;
    const box = canvas.getBoundingClientRect();
    if (box.bottom < -40 || box.top > innerHeight + 40) return;
    apart = mix(apart, goal(box), ease(dt, 5));
    const over =
      pointer.here &&
      document.elementFromPoint(pointer.clientX, pointer.clientY)?.closest("[data-stage]") === host
        ? stage.hit((pointer.clientX - box.left) / box.width, (pointer.clientY - box.top) / box.height)
        : -1;
    lift = scene.panels.map((_, i) => mix(lift[i] ?? 0, i === over ? 1 : 0, ease(dt, 8)));
    stage.draw({ apart, x: pointer.x, y: pointer.y, t, lift });
    // a machine that can't keep up gets fewer pixels, not fewer frames
    slow = dt > 0.026 ? slow + 1 : Math.max(0, slow - 0.5);
    if (slow > 24 && detail > 0.5) {
      detail *= 0.8;
      slow = 0;
      size();
    }
  }

  function close() {
    run++;
    stop?.();
    stop = null;
    stage?.dispose();
    stage = null;
    canvas?.remove();
    canvas = null;
    host.classList.remove("is-live");
  }

  async function open() {
    if (stage || failed) return;
    const mine = ++run;
    scene = (upright || small.matches ? views?.tall : undefined) ?? views?.wide ?? scene;
    const el = document.createElement("canvas");
    el.className = "hd-stage";
    el.setAttribute("aria-hidden", "true");
    try {
      const names = [...new Set(scene.panels.map((p) => (p.n === "count" ? "digits" : p.n)))];
      const pictures = new Map(await Promise.all(names.map(async (n) => [n, await picture(n)])));
      digits = pictures.get("digits") ?? null;
      if (digits) pictures.set("count", countPicture(digits, count));
      if (mine !== run || !wanted) return;
      stage = createStage(el, scene, pictures);
      for (const p of pictures.values()) if (p !== digits) p.close?.();
    } catch (e) {
      failed = true; // the still is already there
      console.warn(`The ${key} scene stays a still.`, e);
      return;
    }
    canvas = el;
    el.addEventListener("webglcontextlost", (e) => {
      e.preventDefault();
      if (canvas === el) close();
    });
    host.append(el);
    size();
    stop = everyFrame(frame);
    requestAnimationFrame(() => requestAnimationFrame(() => canvas === el && host.classList.add("is-live")));
  }

  whileNear(
    host,
    "70%",
    () => {
      wanted = true;
      void open();
    },
    () => {
      wanted = false;
      close();
    },
  );
  new ResizeObserver(size).observe(host);
  small.addEventListener("change", () => {
    if (upright || !wanted) return;
    close();
    void open();
  });

  return {
    host,
    /** where the logo floats, in page pixels; null until the scene is up */
    anchor() {
      const m = stage?.anchor(),
        box = canvas?.getBoundingClientRect();
      if (!m || !box) return null;
      return {
        x: box.left + scrollX + m.x * box.width,
        y: box.top + scrollY + m.y * box.height,
        w: m.w * box.width,
      };
    },
    /** the number on the Shields panel */
    setCount(n) {
      count = n;
      if (digits) stage?.paint("count", countPicture(digits, n));
    },
  };
}

export function mountStages() {
  const live = new Map();
  for (const el of document.querySelectorAll("[data-stage]"))
    if (el.dataset.stage) live.set(el.dataset.stage, mountOne(el, el.dataset.stage));
  return live;
}
