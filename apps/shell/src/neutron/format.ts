import { crumbs } from "../filepaths";

export interface Breadcrumb {
  label: string;
  path: string;
}

export interface TagColorDef {
  name: string;
  bit: number;
  hex: string;
}

export const FINDER_TAG_COLORS: readonly TagColorDef[] = [
  { name: "Red", bit: 6, hex: "#f87171" },
  { name: "Orange", bit: 7, hex: "#fb923c" },
  { name: "Yellow", bit: 5, hex: "#facc15" },
  { name: "Green", bit: 2, hex: "#4ade80" },
  { name: "Blue", bit: 4, hex: "#60a5fa" },
  { name: "Purple", bit: 3, hex: "#c084fc" },
  { name: "Gray", bit: 1, hex: "#94a3b8" },
] as const;

export function hasTagColor(tagMask: number, bit: number): boolean {
  return (tagMask & (1 << (bit - 1))) !== 0;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let val = bytes;
  let unit = 0;
  while (val >= 1024 && unit < units.length - 1) {
    val /= 1024;
    unit++;
  }
  return unit === 0 ? `${Math.round(val)} B` : `${val.toFixed(val < 10 ? 1 : 0)} ${units[unit]}`;
}

export function formatDate(ms: number, nowMs = Date.now()): string {
  if (!ms || ms <= 0) return "—";
  const d = new Date(ms);
  const now = new Date(nowMs);
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const hhmm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  if (ms >= startToday && ms < startToday + 86_400_000) {
    return `Today ${hhmm}`;
  }
  if (ms >= startToday - 86_400_000 && ms < startToday) {
    return `Yesterday ${hhmm}`;
  }
  if (d.getFullYear() === now.getFullYear()) {
    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    return `${months[d.getMonth()]} ${d.getDate()}`;
  }
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${mm}-${dd}`;
}

export function parseBreadcrumbs(
  location: string,
  scheme: "local" | "remote" | "archive" | string,
  site?: string | null,
): Breadcrumb[] {
  if (scheme === "remote" || location.startsWith("remote://")) {
    const rest = location.replace(/^remote:\/\//, "").replace(/^\/+/, "");
    const slash = rest.indexOf("/");
    const siteId = site || (slash >= 0 ? rest.slice(0, slash) : rest);
    const posix = slash >= 0 ? rest.slice(slash) : "/";
    const out: Breadcrumb[] = [{ label: siteId || "remote", path: `remote://${siteId}/` }];
    let acc = "";
    for (const seg of posix.split("/").filter(Boolean)) {
      acc += `/${seg}`;
      out.push({ label: seg, path: `remote://${siteId}${acc}` });
    }
    return out;
  }

  if (scheme === "archive" || location.startsWith("archive://")) {
    const rest = location.replace(/^archive:\/\//, "");
    const bang = rest.indexOf("!");
    const archPath = bang >= 0 ? rest.slice(0, bang) : rest;
    const inner = bang >= 0 ? rest.slice(bang + 1).replace(/^\/+|\/+$/g, "") : "";
    const hostCrumbs = crumbs(archPath).map((c, idx, arr) => ({
      label: c.name,
      path: idx === arr.length - 1 ? `archive://${archPath}!` : c.path,
    }));
    let acc = "";
    for (const seg of inner.split("/").filter(Boolean)) {
      acc = acc ? `${acc}/${seg}` : seg;
      hostCrumbs.push({ label: seg, path: `archive://${archPath}!${acc}` });
    }
    return hostCrumbs;
  }

  return crumbs(location).map((c) => ({ label: c.name, path: c.path }));
}

export interface BatchRenamePlanRow {
  from: string;
  oldName: string;
  newName: string;
  changed: boolean;
}

export function buildBatchRenamePlan(
  entries: readonly { name: string; path: string }[],
  opts: {
    find: string;
    replace: string;
    prefix: string;
    suffix: string;
    startNum?: number;
  },
): BatchRenamePlanRow[] {
  const start = opts.startNum ?? 1;
  const padLen = String(start + Math.max(0, entries.length - 1)).length;

  return entries.map((entry, idx) => {
    const dot = entry.name.lastIndexOf(".");
    const hasExt = dot > 0 && dot < entry.name.length - 1;
    let stem = hasExt ? entry.name.slice(0, dot) : entry.name;
    const ext = hasExt ? entry.name.slice(dot) : "";

    if (opts.find) {
      stem = stem.split(opts.find).join(opts.replace);
    }
    const seq = String(start + idx).padStart(Math.max(2, padLen), "0");
    const applySeq = (s: string) => s.replace(/\{n\}/g, seq);
    const nextStem = `${applySeq(opts.prefix)}${stem}${applySeq(opts.suffix)}`;
    const newName = `${nextStem}${ext}`;

    return {
      from: entry.path,
      oldName: entry.name,
      newName,
      changed: newName.length > 0 && newName !== entry.name,
    };
  });
}

export function highlightFuzzyName(
  text: string,
  positions: readonly number[],
): { text: string; hit: boolean }[] {
  if (!text) return [];
  if (!positions.length) return [{ text, hit: false }];

  const posSet = new Set(positions);
  const segs: { text: string; hit: boolean }[] = [];
  let curHit = posSet.has(0);
  let buf = "";

  for (let i = 0; i < text.length; i++) {
    const hit = posSet.has(i);
    if (hit !== curHit && buf) {
      segs.push({ text: buf, hit: curHit });
      buf = "";
    }
    curHit = hit;
    buf += text[i];
  }
  if (buf) segs.push({ text: buf, hit: curHit });
  return segs;
}

export type MdBlock =
  | { type: "heading"; level: number; text: string }
  | { type: "code"; lang: string; code: string }
  | { type: "bullet"; indent: number; text: string }
  | { type: "quote"; text: string }
  | { type: "rule" }
  | { type: "paragraph"; text: string };

export function parseMarkdownBlocks(text: string): MdBlock[] {
  const blocks: MdBlock[] = [];
  let para: string[] = [];
  let inCode = false;
  let codeLang = "";
  let codeLines: string[] = [];

  const flushPara = () => {
    const joined = para.join(" ").trim();
    if (joined) blocks.push({ type: "paragraph", text: joined });
    para = [];
  };

  for (const raw of text.split(/\r?\n/)) {
    const trimmed = raw.trimStart();
    if (trimmed.startsWith("```")) {
      if (inCode) {
        blocks.push({ type: "code", lang: codeLang, code: codeLines.join("\n") });
        codeLines = [];
        codeLang = "";
        inCode = false;
      } else {
        flushPara();
        codeLang = trimmed.slice(3).trim();
        inCode = true;
      }
      continue;
    }
    if (inCode) {
      codeLines.push(raw);
      continue;
    }
    if (!trimmed) {
      flushPara();
      continue;
    }
    if (/^(---|\*\*\*|___)$/.test(trimmed)) {
      flushPara();
      blocks.push({ type: "rule" });
      continue;
    }
    const hm = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (hm) {
      flushPara();
      blocks.push({ type: "heading", level: hm[1]!.length, text: hm[2]!.trim() });
      continue;
    }
    if (trimmed.startsWith("> ")) {
      flushPara();
      blocks.push({ type: "quote", text: trimmed.slice(2).trim() });
      continue;
    }
    const indent = Math.floor((raw.length - trimmed.length) / 2);
    if (trimmed.startsWith("- ") || trimmed.startsWith("* ")) {
      flushPara();
      blocks.push({ type: "bullet", indent, text: trimmed.slice(2).trim() });
      continue;
    }
    const nm = /^(\d+)\.\s+(.+)$/.exec(trimmed);
    if (nm) {
      flushPara();
      blocks.push({ type: "bullet", indent, text: `${nm[1]}. ${nm[2]!.trim()}` });
      continue;
    }
    para.push(trimmed);
  }
  if (inCode) {
    blocks.push({ type: "code", lang: codeLang, code: codeLines.join("\n") });
  } else {
    flushPara();
  }
  return blocks;
}

export interface MdSpan {
  kind: "text" | "code" | "bold";
  text: string;
}

export function parseInlineMd(text: string): MdSpan[] {
  const spans: MdSpan[] = [];
  const re = /(`[^`]+`|\*\*[^*]+\*\*)/g;
  let last = 0;
  for (const m of text.matchAll(re)) {
    const idx = m.index ?? 0;
    if (idx > last) spans.push({ kind: "text", text: text.slice(last, idx) });
    const tok = m[0];
    if (tok.startsWith("`")) spans.push({ kind: "code", text: tok.slice(1, -1) });
    else spans.push({ kind: "bold", text: tok.slice(2, -2) });
    last = idx + tok.length;
  }
  if (last < text.length) spans.push({ kind: "text", text: text.slice(last) });
  return spans.length ? spans : [{ kind: "text", text }];
}

export interface DelimitedTable {
  columns: string[];
  rows: string[][];
  truncated: boolean;
}

export function parseDelimitedTable(
  text: string,
  delimiter: "," | "\t",
  maxRows = 40,
): DelimitedTable {
  const records: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;
  let truncated = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"' && cell.length === 0) {
      inQuotes = true;
      continue;
    }
    if (ch === delimiter) {
      row.push(cell);
      cell = "";
      continue;
    }
    if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      cell = "";
      if (row.length > 1 || row[0] !== "") {
        records.push(row);
        if (records.length > maxRows + 1) {
          truncated = true;
          row = [];
          break;
        }
      }
      row = [];
      continue;
    }
    cell += ch;
  }
  if (!truncated && (cell.length > 0 || row.length > 0)) {
    row.push(cell);
    records.push(row);
  }
  const columns = records.length ? records.shift()! : [];
  const maxCols = Math.max(columns.length, ...records.map((r) => r.length), 0);
  while (columns.length < maxCols) columns.push(`col_${columns.length + 1}`);
  const rows = records.map((r) => {
    const padded = r.slice(0, maxCols);
    while (padded.length < maxCols) padded.push("");
    return padded;
  });
  return { columns, rows, truncated };
}

export function parseJsonlTable(text: string, maxRows = 25): DelimitedTable {
  const colIndex = new Map<string, number>();
  const columns: string[] = [];
  const rawMaps: [number, string][][] = [];
  let truncated = false;

  for (const raw of text.split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (rawMaps.length >= maxRows) {
      truncated = true;
      break;
    }
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const pairs: [number, string][] = [];
        for (const [k, v] of Object.entries(parsed)) {
          let idx = colIndex.get(k);
          if (idx === undefined) {
            idx = columns.length;
            colIndex.set(k, idx);
            columns.push(k);
          }
          const str = v === null ? "null" : typeof v === "string" ? v : JSON.stringify(v);
          pairs.push([idx, str]);
        }
        rawMaps.push(pairs);
      }
    } catch {
      // Skip malformed partial trailing line on truncated files.
    }
  }

  const rows = rawMaps.map((pairs) => {
    const r = new Array<string>(columns.length).fill("");
    for (const [i, val] of pairs) r[i] = val;
    return r;
  });
  return { columns, rows, truncated };
}

export function prettyJsonPreview(text: string): string | null {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return null;
  }
}
