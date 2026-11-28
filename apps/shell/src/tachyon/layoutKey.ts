import type { LayoutNode, WindowInfo } from "./ipc";

/**
 * Produces a structural key for a Tachyon layout tree that ignores split ratios
 * so resizing dividers never triggers terminal remounts.
 */
export function layoutSignature(node: LayoutNode): string {
  if (node.type === "leaf") {
    return `L:${node.block_id}`;
  }
  return `S:${node.dir}(${layoutSignature(node.a)},${layoutSignature(node.b)})`;
}

/**
 * Computes a stable render key for a Tachyon stage (`host`, active window, layout
 * structure, and zoom state) so Solid `<Show keyed>` remounts when switching
 * windows/sessions on the same host without remounting on snapshot refreshes.
 */
export function stageKey(
  host: string,
  win: WindowInfo | null,
  opts?: { zoomed?: boolean; activeBlockId?: string | null },
): string | null {
  if (!win) return null;
  if (opts?.zoomed && opts.activeBlockId) {
    return `${host}|${win.id}|zoom|${opts.activeBlockId}`;
  }
  return `${host}|${win.id}|${layoutSignature(win.layout)}`;
}

/**
 * Looks up the live split ratio at `path` inside `node`, returning `fallback`
 * if the path does not resolve to a split node.
 */
export function ratioAtPath(
  node: LayoutNode | null | undefined,
  path: readonly boolean[],
  fallback: number,
): number {
  let cur = node ?? null;
  for (const goRight of path) {
    if (!cur || cur.type !== "split") return fallback;
    cur = goRight ? cur.b : cur.a;
  }
  return cur && cur.type === "split" ? cur.ratio : fallback;
}
