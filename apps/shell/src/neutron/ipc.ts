import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

export type SortBy = "name" | "size" | "modified" | "created" | "kind" | "added";
export type SortDir = "asc" | "desc";

export interface NeutronEntry {
  name: string;
  path: string;
  kind: "file" | "dir" | "symlink" | "archive" | "other";
  size: number;
  modified_ms: number;
  created_ms: number;
  hidden: boolean;
  readonly: boolean;
  is_alias: boolean;
  sync: "none" | "cloud_only" | "local" | "pinned" | "syncing";
  tag_mask: number;
  ext: string;
  kind_label: string;
}

export interface NeutronListing {
  location: string;
  display_path: string;
  parent: string | null;
  scheme: "local" | "remote" | "archive";
  site: string | null;
  total_count: number;
  hidden_count: number;
  entries: NeutronEntry[];
}

export interface NeutronPlace {
  name: string;
  path: string;
  kind: "known" | "pin" | "remote_pin" | "drive" | "cloud" | "server";
  site: string | null;
  capacity_total: number | null;
  capacity_free: number | null;
  ejectable: boolean;
}

export interface NeutronPlaces {
  known: NeutronPlace[];
  pins: NeutronPlace[];
  drives: NeutronPlace[];
  cloud: NeutronPlace[];
  servers: NeutronPlace[];
}

export interface FuzzyHit {
  name: string;
  path: string;
  is_dir: boolean;
  score: number;
  positions: number[];
  parent: string;
}

export interface PreviewData {
  kind: "text" | "image" | "pdf" | "dir" | "binary" | "too_large";
  format?: string | null;
  language?: string | null;
  text: string | null;
  data_url: string | null;
  mime: string | null;
  size: number;
  modified_ms: number;
  created_ms: number;
  readonly: boolean;
  tags: string[];
  child_count: number | null;
  truncated: boolean;
}

export interface NtrInfoDto {
  slug: string;
  ci_name: string | null;
  ci_state: string | null;
  open_prs: number;
  mirror_ok: boolean | null;
}

export interface FolderVcsDto {
  branch: string | null;
  ahead: number;
  behind: number;
  dirty_count: number;
  entries: Record<string, string>;
  ntr: NtrInfoDto | null;
}

export interface StorageEntryDto {
  name: string;
  path: string;
  size: number;
  is_dir: boolean;
  is_heavy_cache: boolean;
}

export interface StorageScanDto {
  root: string;
  label: string;
  total_bytes: number;
  entries: StorageEntryDto[];
  error: string | null;
}

export interface BatchRenamePair {
  from: string;
  to: string;
}

export interface BatchRenameResult {
  renamed: number;
  errors: string[];
}

export interface ArchiveSummaryDto {
  destination: string;
  files: number;
  bytes: number;
  refused: string[];
}

export interface RecentFile {
  name: string;
  path: string;
  parent: string;
  at_ms: number;
  exists: boolean;
  ext: string;
}

export interface RemoteVolumeDto {
  name: string;
  path: string;
  total: number;
  free: number;
}

export interface RemoteStorageGroup {
  site_id: string;
  label: string;
  volumes: RemoteVolumeDto[];
}

export interface TransformCapsDto {
  category: string;
  convert_targets: string[];
  archive_formats: string[];
  supports_smart_shrink: boolean;
  total_bytes: number;
  item_count: number;
  accelerators: string[];
}

export interface ConvertRequestDto {
  paths: string[];
  target_format: string;
  quality?: number | null;
  max_dimension?: number | null;
  replace_original: boolean;
}

export interface CompressRequestDto {
  paths: string[];
  mode: "smart" | "archive";
  preset: "fast" | "balanced" | "max";
  archive_format?: string | null;
  quality?: number | null;
  max_dimension?: number | null;
  keep_smaller_only: boolean;
  replace_original: boolean;
}

export interface TransformItemResultDto {
  source: string;
  output: string | null;
  original_bytes: number;
  output_bytes: number;
  saved_bytes: number;
  saved_pct: number;
  engine: string;
  skipped: boolean;
  error: string | null;
}

export interface TransformBatchResultDto {
  items: TransformItemResultDto[];
  succeeded: number;
  skipped: number;
  failed: number;
  total_original_bytes: number;
  total_output_bytes: number;
  total_saved_bytes: number;
  saved_pct: number;
  elapsed_ms: number;
  throughput_mb_s: number;
}

export const neutronPlaces = () => invoke<NeutronPlaces>("neutron_places");

export const neutronRecent = () => invoke<RecentFile[]>("neutron_recent");

export const neutronRemoteVolumes = () =>
  invoke<RemoteStorageGroup[]>("neutron_remote_volumes");

export const neutronPinToggle = (path: string, site?: string | null) =>
  invoke<boolean>("neutron_pin_toggle", { path, site: site ?? null });

export const neutronList = (opts: {
  location: string;
  sortBy?: SortBy;
  sortDir?: SortDir;
  dirsFirst?: boolean;
  showHidden?: boolean;
  filter?: string;
}) =>
  invoke<NeutronListing>("neutron_list", {
    location: opts.location,
    sortBy: opts.sortBy ?? "name",
    sortDir: opts.sortDir ?? "asc",
    dirsFirst: opts.dirsFirst ?? true,
    showHidden: opts.showHidden ?? false,
    filter: opts.filter ?? "",
  });

export const neutronFuzzy = (root: string, query: string, limit = 60) =>
  invoke<FuzzyHit[]>("neutron_fuzzy", { root, query, limit });

export const neutronPreview = (location: string) =>
  invoke<PreviewData>("neutron_preview", { location });

export const neutronWatch = (path: string) => invoke<number>("neutron_watch", { path });

export const neutronUnwatch = (id: number) => invoke<void>("neutron_unwatch", { id });

export const neutronMkdir = (parent: string, name: string) =>
  invoke<string>("neutron_mkdir", { parent, name });

export const neutronCreateFile = (parent: string, name: string) =>
  invoke<string>("neutron_create_file", { parent, name });

export const neutronRename = (path: string, newName: string) =>
  invoke<string>("neutron_rename", { path, newName });

export const neutronBatchRename = (pairs: BatchRenamePair[]) =>
  invoke<BatchRenameResult>("neutron_batch_rename", { pairs });

export const neutronCopy = (paths: string[], dest: string) =>
  invoke<void>("neutron_copy", { paths, dest });

export const neutronMove = (paths: string[], dest: string) =>
  invoke<void>("neutron_move", { paths, dest });

export const neutronTrash = (paths: string[]) => invoke<void>("neutron_trash", { paths });

export const neutronDelete = (paths: string[]) => invoke<void>("neutron_delete", { paths });

export const neutronUndo = () => invoke<string | null>("neutron_undo");

export const neutronOpen = (path: string) => invoke<void>("neutron_open", { path });

export const neutronReveal = (paths: string[]) => invoke<void>("neutron_reveal", { paths });

export const neutronTagToggle = (paths: string[], color: number, on: boolean) =>
  invoke<void>("neutron_tag_toggle", { paths, color, on });

export const neutronArchiveExtract = (archive: string, dest?: string | null) =>
  invoke<ArchiveSummaryDto>("neutron_archive_extract", {
    archive,
    dest: dest ?? null,
  });

export const neutronArchiveCreate = (sources: string[], dest?: string | null) =>
  invoke<ArchiveSummaryDto>("neutron_archive_create", {
    sources,
    dest: dest ?? null,
  });

export const neutronVcs = (location: string) =>
  invoke<FolderVcsDto | null>("neutron_vcs", { location });

export const neutronStorageLens = (location: string) =>
  invoke<StorageScanDto>("neutron_storage_lens", { location });

export const neutronTransformCaps = (paths: string[]) =>
  invoke<TransformCapsDto>("neutron_transform_caps", { paths });

export const neutronConvert = (request: ConvertRequestDto) =>
  invoke<TransformBatchResultDto>("neutron_convert", { request });

export const neutronCompress = (request: CompressRequestDto) =>
  invoke<TransformBatchResultDto>("neutron_compress", { request });

export const onNeutronWatch = (
  cb: (payload: { path: string }) => void,
): Promise<UnlistenFn> =>
  listen<{ path: string }>("flux://neutron-watch", (e) => cb(e.payload));
