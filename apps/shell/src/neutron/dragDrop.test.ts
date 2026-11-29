import { describe, expect, it } from "vitest";
import { canDropPathsInto, parentDir, resolveDragSelection } from "./dragDrop";

describe("neutron dragDrop helpers", () => {
  it("computes parent directory cleanly", () => {
    expect(parentDir("/Users/example/docs/file.txt")).toBe("/Users/example/docs");
    expect(parentDir("/Users/example/docs/")).toBe("/Users/example");
    expect(parentDir("/file.txt")).toBe("/");
    expect(parentDir("/")).toBe("/");
  });

  it("uses multi-selection when dragging a selected item", () => {
    const sel = new Set(["/a/1.txt", "/a/2.txt"]);
    expect(resolveDragSelection("/a/2.txt", sel)).toEqual(["/a/1.txt", "/a/2.txt"]);
    expect(resolveDragSelection("/a/3.txt", sel)).toEqual(["/a/3.txt"]);
  });

  it("prevents dropping a folder into itself or its descendant", () => {
    expect(canDropPathsInto(["/work/src"], "/work/src", "move")).toBe(false);
    expect(canDropPathsInto(["/work/src"], "/work/src/nested", "move")).toBe(false);
    expect(canDropPathsInto(["/work/src"], "/work/src/nested", "copy")).toBe(false);
    // Prefix lookalike must still be allowed.
    expect(canDropPathsInto(["/work/src"], "/work/src-backup", "move")).toBe(true);
  });

  it("blocks no-op same-folder moves but allows copies and sibling moves", () => {
    expect(canDropPathsInto(["/work/a.txt"], "/work", "move")).toBe(false);
    expect(canDropPathsInto(["/work/a.txt"], "/work", "copy")).toBe(true);
    expect(canDropPathsInto(["/work/a.txt"], "/work/sub", "move")).toBe(true);
  });

  it("rejects remote and archive destinations", () => {
    expect(canDropPathsInto(["/work/a.txt"], "remote://srv/tmp", "move")).toBe(false);
    expect(canDropPathsInto(["/work/a.txt"], "archive:///work/a.zip!", "copy")).toBe(false);
  });
});
