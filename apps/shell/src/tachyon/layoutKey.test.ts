import { describe, expect, it } from "vitest";
import type { LayoutNode, WindowInfo } from "./ipc";
import { layoutSignature, ratioAtPath, stageKey } from "./layoutKey";

function makeWindow(id: string, layout: LayoutNode, sessionId = "s1", focusedBlock = "b1"): WindowInfo {
  return {
    id,
    session_id: sessionId,
    name: null,
    layout,
    focused_block: focusedBlock,
    zoomed: false,
    created_at: 1000,
  };
}

describe("stageKey & layoutSignature", () => {
  it("returns null when window is null", () => {
    expect(stageKey("local", null)).toBeNull();
    expect(stageKey("local", null, { zoomed: true, activeBlockId: "b1" })).toBeNull();
  });

  it("returns different keys when switching between two windows on the same host", () => {
    const winA = makeWindow("w1", { type: "leaf", block_id: "b1" }, "s1", "b1");
    const winB = makeWindow("w2", { type: "leaf", block_id: "b2" }, "s1", "b2");
    expect(stageKey("local", winA)).not.toBe(stageKey("local", winB));
  });

  it("returns different keys when switching between two hosts with identical window and block IDs", () => {
    const win = makeWindow("w1", { type: "leaf", block_id: "b1" });
    expect(stageKey("local", win)).not.toBe(stageKey("kagutsuchi", win));
  });

  it("keeps the same key across snapshot object refreshes and split ratio changes", () => {
    const snap1 = makeWindow("w1", {
      type: "split",
      dir: "right",
      ratio: 0.5,
      a: { type: "leaf", block_id: "b1" },
      b: { type: "leaf", block_id: "b2" },
    });
    const snap2 = makeWindow("w1", {
      type: "split",
      dir: "right",
      ratio: 0.65,
      a: { type: "leaf", block_id: "b1" },
      b: { type: "leaf", block_id: "b2" },
    });
    expect(layoutSignature(snap1.layout)).toBe(layoutSignature(snap2.layout));
    expect(stageKey("local", snap1)).toBe(stageKey("local", snap2));
  });

  it("returns different keys when splitting or closing a pane changes layout structure", () => {
    const single = makeWindow("w1", { type: "leaf", block_id: "b1" });
    const splitRight = makeWindow("w1", {
      type: "split",
      dir: "right",
      ratio: 0.5,
      a: { type: "leaf", block_id: "b1" },
      b: { type: "leaf", block_id: "b2" },
    });
    const splitDown = makeWindow("w1", {
      type: "split",
      dir: "down",
      ratio: 0.5,
      a: { type: "leaf", block_id: "b1" },
      b: { type: "leaf", block_id: "b2" },
    });
    expect(stageKey("local", single)).not.toBe(stageKey("local", splitRight));
    expect(stageKey("local", splitRight)).not.toBe(stageKey("local", splitDown));
  });

  it("changes key for zoom toggles or zoomed block switches, but not unzoomed focus changes", () => {
    const splitWin = makeWindow("w1", {
      type: "split",
      dir: "right",
      ratio: 0.5,
      a: { type: "leaf", block_id: "b1" },
      b: { type: "leaf", block_id: "b2" },
    });

    const unzoomedB1 = stageKey("local", splitWin, { zoomed: false, activeBlockId: "b1" });
    const unzoomedB2 = stageKey("local", splitWin, { zoomed: false, activeBlockId: "b2" });
    expect(unzoomedB1).toBe(unzoomedB2);

    const zoomedB1 = stageKey("local", splitWin, { zoomed: true, activeBlockId: "b1" });
    const zoomedB2 = stageKey("local", splitWin, { zoomed: true, activeBlockId: "b2" });
    expect(zoomedB1).not.toBe(unzoomedB1);
    expect(zoomedB1).not.toBe(zoomedB2);
  });
});

describe("ratioAtPath", () => {
  const nested: LayoutNode = {
    type: "split",
    dir: "right",
    ratio: 0.4,
    a: { type: "leaf", block_id: "b1" },
    b: {
      type: "split",
      dir: "down",
      ratio: 0.7,
      a: { type: "leaf", block_id: "b2" },
      b: { type: "leaf", block_id: "b3" },
    },
  };

  it("resolves root and nested split ratios", () => {
    expect(ratioAtPath(nested, [], 0.5)).toBe(0.4);
    expect(ratioAtPath(nested, [true], 0.5)).toBe(0.7);
  });

  it("returns fallback when path misses or reaches a leaf", () => {
    expect(ratioAtPath(nested, [false], 0.33)).toBe(0.33);
    expect(ratioAtPath(nested, [true, false], 0.25)).toBe(0.25);
    expect(ratioAtPath(null, [], 0.5)).toBe(0.5);
  });
});
