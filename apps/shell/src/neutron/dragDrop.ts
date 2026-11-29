export function normalizeLocalPath(p: string): string {
  const trimmed = p.trim();
  if (trimmed === "/") return "/";
  return trimmed.replace(/\/+$/, "");
}

export function isLocalPath(p: string): boolean {
  const trimmed = p.trim();
  return (
    trimmed.length > 0 &&
    !trimmed.startsWith("remote://") &&
    !trimmed.startsWith("archive://")
  );
}

export function parentDir(path: string): string {
  const norm = normalizeLocalPath(path);
  if (!norm || norm === "/") return "/";
  const idx = norm.lastIndexOf("/");
  if (idx < 0) return "";
  if (idx === 0) return "/";
  return norm.slice(0, idx);
}

export function resolveDragSelection(
  entryPath: string,
  selected: ReadonlySet<string>,
): string[] {
  if (selected.has(entryPath) && selected.size > 0) {
    return [...selected];
  }
  return [entryPath];
}

export function canDropPathsInto(
  paths: readonly string[],
  destDir: string,
  mode: "move" | "copy",
): boolean {
  if (!paths.length || !isLocalPath(destDir)) return false;
  const dest = normalizeLocalPath(destDir);
  if (!dest) return false;

  for (const raw of paths) {
    if (!isLocalPath(raw)) return false;
    const src = normalizeLocalPath(raw);
    if (!src) return false;
    // Never drop a folder into itself or any of its descendants.
    if (dest === src || dest.startsWith(src === "/" ? "/" : `${src}/`)) {
      return false;
    }
  }

  if (mode === "move") {
    // Disallow no-op move if all dragged items already reside directly in destDir.
    const anyDifferentParent = paths.some((p) => parentDir(p) !== dest);
    if (!anyDifferentParent) return false;
  }

  return true;
}
