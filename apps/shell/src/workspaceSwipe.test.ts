import { describe, expect, it, vi } from "vitest";
import { createSwipeDetector, createWorkspaceMru } from "./workspaceSwipe";

describe("createWorkspaceMru", () => {
  it("tracks MRU order, prunes deleted workspaces, and appends unseen ones", () => {
    const mru = createWorkspaceMru();
    expect(mru.record(2, [1, 2, 3], 100)).toEqual([2, 1, 3]);
    expect(mru.record(3, [1, 2, 3, 4], 200)).toEqual([3, 2, 1, 4]);
    // Workspace 2 deleted
    expect(mru.record(1, [1, 3, 4], 300)).toEqual([1, 3, 4]);
  });

  it("steps down descending recency across repeated swipes without bouncing", () => {
    const mru = createWorkspaceMru();
    // MRU order becomes [3, 2, 1]
    mru.record(1, [1, 2, 3], 100);
    mru.record(2, [1, 2, 3], 200);
    mru.record(3, [1, 2, 3], 300);

    // Swipe +1 walks 3 -> 2 -> 1 -> wraps to 3
    expect(mru.step(1, 3, [1, 2, 3], 1000)).toBe(2);
    // record() while active session matches landed workspace should not clobber sessionOrder
    mru.record(2, [1, 2, 3], 1050);
    expect(mru.step(1, 2, [1, 2, 3], 1300)).toBe(1);
    mru.record(1, [1, 2, 3], 1350);
    // Swipe -1 steps back 1 -> 2 -> 3
    expect(mru.step(-1, 1, [1, 2, 3], 1600)).toBe(2);
    expect(mru.step(-1, 2, [1, 2, 3], 1900)).toBe(3);
  });

  it("wraps cleanly with 2 workspaces and commits landed workspace after session expiry", () => {
    const mru = createWorkspaceMru();
    mru.record(1, [1, 2], 100);
    mru.record(2, [1, 2], 200);

    expect(mru.step(1, 2, [1, 2], 1000)).toBe(1);
    expect(mru.step(1, 1, [1, 2], 1300)).toBe(2);
    expect(mru.step(1, 2, [1, 2], 1500)).toBe(1);

    // After session expires (>1400ms), record puts landed workspace (1) at index 0
    expect(mru.record(1, [1, 2], 3200)).toEqual([1, 2]);
    expect(mru.step(1, 1, [1, 2], 3300)).toBe(2);
  });

  it("returns null when fewer than 2 workspaces exist", () => {
    const mru = createWorkspaceMru();
    expect(mru.step(1, 1, [1], 100)).toBeNull();
  });
});

describe("createSwipeDetector", () => {
  it("ignores vertical scrolls, pinch-zoom (ctrlKey), and .hscroll strips", () => {
    const onSwipe = vi.fn();
    const d = createSwipeDetector({ onSwipe });

    expect(d.handle({ deltaX: 0, deltaY: 60 }, 100)).toBe(false);
    expect(d.handle({ deltaX: 30, deltaY: 30 }, 120)).toBe(false);
    expect(d.handle({ deltaX: 80, deltaY: 0, ctrlKey: true }, 140)).toBe(false);
    expect(d.handle({ deltaX: 80, deltaY: 0, inHScroll: true }, 160)).toBe(false);
    expect(onSwipe).not.toHaveBeenCalled();
  });

  it("triggers once at >=48px, suppresses momentum tail, and allows a fresh swipe after pause", () => {
    const onSwipe = vi.fn();
    const d = createSwipeDetector({ onSwipe });

    // Deliberate swipe left (positive deltaX -> dir 1)
    expect(d.handle({ deltaX: 20, deltaY: 2 }, 1000)).toBe(true);
    expect(onSwipe).not.toHaveBeenCalled();
    expect(d.handle({ deltaX: 32, deltaY: 3 }, 1016)).toBe(true);
    expect(onSwipe).toHaveBeenCalledTimes(1);
    expect(onSwipe).toHaveBeenLastCalledWith(1);

    // Cooldown (<380ms) suppresses strong follow-up deltas
    expect(d.handle({ deltaX: 40, deltaY: 0 }, 1200)).toBe(true);
    expect(onSwipe).toHaveBeenCalledTimes(1);

    // Decaying momentum tail past 380ms (<110ms gap, decreasing deltaX) is also suppressed
    expect(d.handle({ deltaX: 30, deltaY: 0 }, 1390)).toBe(true);
    expect(d.handle({ deltaX: 28, deltaY: 0 }, 1420)).toBe(true);
    expect(d.handle({ deltaX: 24, deltaY: 0 }, 1450)).toBe(true);
    expect(onSwipe).toHaveBeenCalledTimes(1);

    // After a pause (>180ms), a deliberate swipe right (negative deltaX -> dir -1) triggers
    expect(d.handle({ deltaX: -55, deltaY: 4 }, 1700)).toBe(true);
    expect(onSwipe).toHaveBeenCalledTimes(2);
    expect(onSwipe).toHaveBeenLastCalledWith(-1);
  });
});
