import { describe, expect, it } from "vitest";

import {
  buildBatchRenamePlan,
  formatBytes,
  highlightFuzzyName,
  parseBreadcrumbs,
  parseDelimitedTable,
  parseInlineMd,
  parseJsonlTable,
  parseMarkdownBlocks,
  prettyJsonPreview,
} from "./format";

describe("neutron formatting helpers", () => {
  it("formats byte sizes concisely", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(25 * 1024 * 1024)).toBe("25 MB");
  });

  it("builds breadcrumbs across local, remote, and archive locations", () => {
    expect(parseBreadcrumbs("/Users/you/Github", "local")).toEqual([
      { label: "/", path: "/" },
      { label: "Users", path: "/Users" },
      { label: "you", path: "/Users/you" },
      { label: "Github", path: "/Users/you/Github" },
    ]);

    expect(
      parseBreadcrumbs("remote://workstation/Users/you/Research", "remote", "workstation"),
    ).toEqual([
      { label: "workstation", path: "remote://workstation/" },
      { label: "Users", path: "remote://workstation/Users" },
      { label: "you", path: "remote://workstation/Users/you" },
      { label: "Research", path: "remote://workstation/Users/you/Research" },
    ]);

    expect(parseBreadcrumbs("archive:///tmp/a.zip!docs/sub", "archive")).toEqual([
      { label: "/", path: "/" },
      { label: "tmp", path: "/tmp" },
      { label: "a.zip", path: "archive:///tmp/a.zip!" },
      { label: "docs", path: "archive:///tmp/a.zip!docs" },
      { label: "sub", path: "archive:///tmp/a.zip!docs/sub" },
    ]);
  });

  it("plans batch renames preserving file extensions and numbering", () => {
    const plan = buildBatchRenamePlan(
      [
        { name: "draft_01.md", path: "/tmp/draft_01.md" },
        { name: "draft_02.md", path: "/tmp/draft_02.md" },
      ],
      { find: "draft", replace: "final", prefix: "v{n}_", suffix: "" },
    );
    expect(plan).toEqual([
      {
        from: "/tmp/draft_01.md",
        oldName: "draft_01.md",
        newName: "v01_final_01.md",
        changed: true,
      },
      {
        from: "/tmp/draft_02.md",
        oldName: "draft_02.md",
        newName: "v02_final_02.md",
        changed: true,
      },
    ]);
  });

  it("segments fuzzy match highlight runs", () => {
    expect(highlightFuzzyName("Sidebar.tsx", [0, 4, 8])).toEqual([
      { text: "S", hit: true },
      { text: "ide", hit: false },
      { text: "b", hit: true },
      { text: "ar.", hit: false },
      { text: "t", hit: true },
      { text: "sx", hit: false },
    ]);
  });

  it("parses markdown blocks and inline spans safely", () => {
    const blocks = parseMarkdownBlocks("# Title\n\nHi **you** with `code`.\n\n- one\n\n```ts\nlet x = 1;\n```\n\n---");
    expect(blocks[0]).toEqual({ type: "heading", level: 1, text: "Title" });
    expect(blocks[1]).toEqual({ type: "paragraph", text: "Hi **you** with `code`." });
    expect(blocks[2]).toEqual({ type: "bullet", indent: 0, text: "one" });
    expect(blocks[3]).toEqual({ type: "code", lang: "ts", code: "let x = 1;" });
    expect(blocks[4]).toEqual({ type: "rule" });
    expect(parseInlineMd("Hi **you** with `code`")).toEqual([
      { kind: "text", text: "Hi " },
      { kind: "bold", text: "you" },
      { kind: "text", text: " with " },
      { kind: "code", text: "code" },
    ]);
  });

  it("parses CSV, JSONL, and pretty JSON previews", () => {
    const csv = parseDelimitedTable('name,note\nalpha,"hello, world"\n', ",");
    expect(csv.columns).toEqual(["name", "note"]);
    expect(csv.rows).toEqual([["alpha", "hello, world"]]);

    const jsonl = parseJsonlTable('{"a":1,"b":"x"}\n{"a":2,"c":true}\n');
    expect(jsonl.columns).toEqual(["a", "b", "c"]);
    expect(jsonl.rows).toEqual([
      ["1", "x", ""],
      ["2", "", "true"],
    ]);

    expect(prettyJsonPreview('{"k":1}')).toBe('{\n  "k": 1\n}');
    expect(prettyJsonPreview("not json")).toBeNull();
  });
});
