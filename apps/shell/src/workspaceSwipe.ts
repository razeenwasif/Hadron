const WS_MRU_KEY = "flux.ws.mru";
const SESSION_TIMEOUT_MS = 1400;
const SWIPE_THRESHOLD_PX = 48;
const SWIPE_COOLDOWN_MS = 380;
const GESTURE_GAP_MS = 180;
const INERTIA_GAP_MS = 110;

function loadMru(): number[] {
  try {
    const raw = JSON.parse(localStorage.getItem(WS_MRU_KEY) || "[]");
    return Array.isArray(raw) ? raw.filter((n): n is number => typeof n === "number") : [];
  } catch {
    return [];
  }
}

function saveMru(order: number[]): void {
  try {
    localStorage.setItem(WS_MRU_KEY, JSON.stringify(order));
  } catch {
    /* private mode / node test */
  }
}

function mergeOrder(base: number[], activeId: number, allIds: number[]): number[] {
  const valid = new Set(allIds);
  const seen = new Set<number>();
  const next: number[] = [];
  if (valid.has(activeId)) {
    next.push(activeId);
    seen.add(activeId);
  }
  for (const id of base) {
    if (valid.has(id) && !seen.has(id)) {
      next.push(id);
      seen.add(id);
    }
  }
  for (const id of allIds) {
    if (!seen.has(id)) {
      next.push(id);
      seen.add(id);
    }
  }
  return next;
}

/**
 * Tracks workspace recency (most recently used first) and steps cleanly through
 * a frozen MRU snapshot across repeated horizontal swipes without bouncing.
 */
export function createWorkspaceMru() {
  let order = loadMru();
  let sessionOrder: number[] | null = null;
  let sessionIdx = 0;
  let lastSwipeAt = -Infinity;

  const record = (activeId: number, allIds: number[], now = Date.now()): number[] => {
    if (
      sessionOrder &&
      now - lastSwipeAt <= SESSION_TIMEOUT_MS &&
      sessionOrder[sessionIdx] === activeId
    ) {
      return order;
    }
    sessionOrder = null;
    order = mergeOrder(order, activeId, allIds);
    saveMru(order);
    return order;
  };

  const step = (
    dir: 1 | -1,
    activeId: number,
    allIds: number[],
    now = Date.now(),
  ): number | null => {
    if (allIds.length < 2) return null;
    if (
      !sessionOrder ||
      now - lastSwipeAt > SESSION_TIMEOUT_MS ||
      sessionOrder[sessionIdx] !== activeId
    ) {
      sessionOrder = mergeOrder(order, activeId, allIds);
      sessionIdx = 0;
    } else {
      const valid = new Set(allIds);
      const current = sessionOrder[sessionIdx];
      const pruned = sessionOrder.filter((id) => valid.has(id));
      for (const id of allIds) {
        if (!pruned.includes(id)) pruned.push(id);
      }
      sessionOrder = pruned;
      const found = current != null ? sessionOrder.indexOf(current) : -1;
      sessionIdx = found >= 0 ? found : 0;
    }
    if (sessionOrder.length < 2) return null;
    sessionIdx = (sessionIdx + dir + sessionOrder.length) % sessionOrder.length;
    lastSwipeAt = now;
    return sessionOrder[sessionIdx] ?? null;
  };

  const commit = (activeId: number, allIds: number[]): number[] => {
    sessionOrder = null;
    order = mergeOrder(order, activeId, allIds);
    saveMru(order);
    return order;
  };

  return { record, step, commit };
}

export interface SwipeWheelSample {
  deltaX: number;
  deltaY: number;
  ctrlKey?: boolean;
  inHScroll?: boolean;
}

/**
 * Pure horizontal two-finger wheel gesture detector with macOS inertia filtering.
 * Returns `true` when the wheel event should call `preventDefault()`.
 */
export function createSwipeDetector(opts: { onSwipe: (dir: 1 | -1) => void }) {
  let accumX = 0;
  let lastEventAt = -Infinity;
  let lastTriggerAt = -Infinity;
  let lastDir: 1 | -1 | 0 = 0;
  let prevAbsDeltaX = 0;

  const handle = (e: SwipeWheelSample, now = Date.now()): boolean => {
    if (e.ctrlKey || e.inHScroll) return false;
    const absX = Math.abs(e.deltaX);
    const absY = Math.abs(e.deltaY);
    if (absX === 0 || absX <= absY * 1.2) return false;

    const dtEvent = now - lastEventAt;
    const dtTrigger = now - lastTriggerAt;
    const sign = Math.sign(e.deltaX) as 1 | -1;

    if (dtTrigger < SWIPE_COOLDOWN_MS) {
      lastEventAt = now;
      prevAbsDeltaX = absX;
      return true;
    }

    // Ignore decaying same-direction macOS momentum tails until a pause or new rising gesture.
    if (dtEvent < INERTIA_GAP_MS && sign === lastDir && absX <= prevAbsDeltaX + 2) {
      lastEventAt = now;
      prevAbsDeltaX = absX;
      return true;
    }

    if (dtEvent > GESTURE_GAP_MS || (accumX !== 0 && Math.sign(accumX) !== sign)) {
      accumX = 0;
    }

    lastEventAt = now;
    prevAbsDeltaX = absX;
    accumX += e.deltaX;

    if (Math.abs(accumX) >= SWIPE_THRESHOLD_PX) {
      const dir: 1 | -1 = accumX > 0 ? 1 : -1;
      accumX = 0;
      lastTriggerAt = now;
      lastDir = dir;
      opts.onSwipe(dir);
    }

    return true;
  };

  return { handle };
}
