use std::collections::{BTreeMap, HashMap};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, UNIX_EPOCH};

use base64::Engine as _;
use neutron_archive::browse::Index as ArchiveIndex;
use neutron_archive::create::zip as archive_zip;
use neutron_archive::extract::extract as archive_extract_all;
use neutron_archive::{destination_for, format_of, Continue as ArchiveContinue};
use neutron_core::entry::{attr, SyncState};
use neutron_core::places::Place;
use neutron_core::{Entry, EntryKind, EntryList, Namespace, NodeId, SortSpec};
use neutron_fuzzy::FuzzyMatcher;
use neutron_remote::path::{join as remote_join, normalize as remote_normalize, parent as remote_parent};
use neutron_remote::sftp::{shell_quote_posix, windows_path_from_sftp};
use neutron_remote::{connect as remote_connect, site as remote_site, Protocol, Transport};
use neutron_shell::fileops::{delete, rename as shell_rename, transfer, trash, Disposal, Transfer};
use neutron_shell::fs::FsNamespace;
use neutron_shell::open::{reveal as shell_reveal, shell_execute, Verb};
use neutron_shell::places::{cloud_folders, drives, known_folders};
use neutron_shell::tags::{read as read_tags, toggle_color as toggle_tag_color};
use neutron_shell::watch::{watch as fs_watch, Watcher};
use parking_lot::Mutex;
use rayon::prelude::*;
use serde::{Deserialize, Serialize};

use crate::types::{
    ArchiveSummaryDto, BatchRenamePair, BatchRenameResult, CompressRequestDto, ConvertRequestDto,
    FolderVcsDto, FuzzyHit, ListOptions, NeutronEntry, NeutronError, NeutronListing, NeutronPlace,
    NeutronPlaces, NtrInfoDto, PreviewData, RecentFile, RemoteStorageGroup, RemoteVolumeDto,
    StorageEntryDto, StorageScanDto, TransformBatchResultDto, TransformCapsDto,
};

const MAX_ARCHIVE_CACHE: usize = 8;
const MAX_WATCHERS: usize = 8;
const MAX_WALK_ENTRIES: usize = 25_000;
const MAX_WALK_DEPTH: usize = 6;
const WALK_CACHE_TTL: Duration = Duration::from_secs(15);
const REMOTE_VOLUMES_TTL: Duration = Duration::from_secs(60);
const VCS_CACHE_TTL: Duration = Duration::from_secs(20);
const VCS_CHILD_REPO_CAP: usize = 40;
const PREVIEW_TEXT_LIMIT: usize = 64 * 1024;
const PREVIEW_IMAGE_LIMIT: u64 = 4 * 1024 * 1024;
const MAX_UNDO: usize = 50;
const MAX_RECENT_FILES: usize = 50;

#[derive(Clone)]
struct WalkItem {
    rel_path: String,
    full_path: String,
    name: String,
    parent: String,
    is_dir: bool,
}

enum UndoAction {
    Rename { from: PathBuf, to: PathBuf },
    Trashed(Vec<(PathBuf, PathBuf)>),
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
struct PinsFile {
    #[serde(default)]
    folders: Vec<String>,
    #[serde(default)]
    remote: Vec<RemotePin>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct RemotePin {
    site: String,
    path: String,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
struct RecentFileDisk {
    #[serde(default)]
    files: Vec<RecentEntryDisk>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct RecentEntryDisk {
    path: String,
    at: i64,
}

enum ParsedLocation {
    Local(PathBuf),
    Remote { site: String, path: String },
    Archive { archive: PathBuf, inner: String },
}

pub fn neutron_data_dir() -> PathBuf {
    #[cfg(target_os = "macos")]
    {
        if let Some(home) = std::env::var_os("HOME") {
            return PathBuf::from(home).join("Library/Application Support/Neutron");
        }
    }
    #[cfg(target_os = "windows")]
    {
        if let Some(app) = std::env::var_os("APPDATA") {
            return PathBuf::from(app).join("Neutron");
        }
    }
    if let Some(cfg) = std::env::var_os("XDG_CONFIG_HOME") {
        return PathBuf::from(cfg).join("neutron");
    }
    std::env::var_os("HOME")
        .map(|h| PathBuf::from(h).join(".config/neutron"))
        .unwrap_or_else(|| PathBuf::from(".neutron"))
}

fn expand_local(raw: &str) -> PathBuf {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return home_path();
    }
    if trimmed == "~" {
        return home_path();
    }
    if let Some(rest) = trimmed.strip_prefix("~/").or_else(|| trimmed.strip_prefix("~\\")) {
        return home_path().join(rest);
    }
    PathBuf::from(trimmed)
}

fn home_path() -> PathBuf {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/"))
}

fn parse_location(raw: &str) -> Result<ParsedLocation, NeutronError> {
    let s = raw.trim();
    if let Some(rest) = s.strip_prefix("remote://") {
        let trimmed = rest.trim_start_matches('/');
        let (site, path) = match trimmed.split_once('/') {
            Some((host, tail)) => (host.to_string(), format!("/{}", tail.trim_start_matches('/'))),
            None => (trimmed.to_string(), "/".to_string()),
        };
        if site.is_empty() {
            return Err(NeutronError::Invalid("missing remote site id".into()));
        }
        return Ok(ParsedLocation::Remote { site, path });
    }
    if let Some(rest) = s.strip_prefix("archive://") {
        let (arch_str, inner) = match rest.split_once('!') {
            Some((a, b)) => (a, b.trim_matches('/').to_string()),
            None => (rest, String::new()),
        };
        let archive = expand_local(arch_str);
        if archive.as_os_str().is_empty() {
            return Err(NeutronError::Invalid("missing archive path".into()));
        }
        return Ok(ParsedLocation::Archive { archive, inner });
    }
    Ok(ParsedLocation::Local(expand_local(s)))
}

fn place_to_dto(place: Place, kind: &str) -> NeutronPlace {
    let path_str = place
        .id
        .as_path()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|| place.id.to_string());
    let ejectable = if kind == "drive" {
        place
            .id
            .as_path()
            .is_some_and(neutron_shell::places::ejectable)
    } else {
        false
    };
    NeutronPlace {
        name: place.name,
        path: path_str,
        kind: kind.to_string(),
        site: None,
        capacity_total: place.capacity.map(|c| c.total),
        capacity_free: place.capacity.map(|c| c.free),
        ejectable,
    }
}

fn format_sync(s: SyncState) -> &'static str {
    match s {
        SyncState::None => "none",
        SyncState::CloudOnly => "cloud_only",
        SyncState::Local => "local",
        SyncState::Pinned => "pinned",
        SyncState::Syncing => "syncing",
    }
}

fn split_ext_and_label(name: &str, kind: &str) -> (String, String) {
    if kind == "dir" {
        return (String::new(), "Folder".to_string());
    }
    if kind == "symlink" {
        return (String::new(), "Symlink".to_string());
    }
    let ext = match name.rfind('.') {
        Some(dot) if dot > 0 && dot + 1 < name.len() => name[dot + 1..].to_ascii_lowercase(),
        _ => String::new(),
    };
    let label = if kind == "archive" {
        "Archive".to_string()
    } else if !ext.is_empty() {
        neutron_core::kinds::name_of(&ext).unwrap_or_else(|| format!("{} file", ext.to_uppercase()))
    } else {
        "File".to_string()
    };
    (ext, label)
}

fn entry_from_list<F>(list: &EntryList, i: usize, build_path: F) -> NeutronEntry
where
    F: FnOnce(&str) -> String,
{
    let name = list.name(i);
    let attrs = list.attrs(i);
    let entry_kind = list.kind(i);
    let kind_str = if entry_kind == EntryKind::Directory {
        "dir"
    } else if entry_kind == EntryKind::Symlink {
        "symlink"
    } else if entry_kind == EntryKind::File && format_of(Path::new(name)).is_some() {
        "archive"
    } else if entry_kind == EntryKind::File {
        "file"
    } else {
        "other"
    };
    let (ext, kind_label) = split_ext_and_label(name, kind_str);
    NeutronEntry {
        name: name.to_string(),
        path: build_path(name),
        kind: kind_str.to_string(),
        size: list.size(i),
        modified_ms: list.modified(i),
        created_ms: list.created(i),
        hidden: list.is_hidden(i),
        readonly: attrs & attr::READONLY != 0,
        is_alias: list.is_alias(i),
        sync: format_sync(list.sync(i)).to_string(),
        tag_mask: list.tag_colors(i),
        ext,
        kind_label,
    }
}

fn build_sort_spec(opts: &ListOptions) -> SortSpec {
    SortSpec {
        column: opts.sort_by.into(),
        order: opts.sort_dir.into(),
        dirs_first: opts.dirs_first,
        group: neutron_core::GroupBy::None,
    }
}

pub struct NeutronEngine {
    remotes: Mutex<HashMap<String, Box<dyn Transport>>>,
    remote_volumes_cache: Mutex<Option<(Instant, Vec<RemoteStorageGroup>)>>,
    vcs_cache: Mutex<HashMap<String, (Instant, Option<FolderVcsDto>)>>,
    archives: Mutex<HashMap<(PathBuf, i64), Arc<ArchiveIndex>>>,
    walk_cache: Mutex<HashMap<PathBuf, (Instant, Vec<WalkItem>)>>,
    watchers: Mutex<HashMap<u64, (PathBuf, Watcher)>>,
    next_watch_id: AtomicU64,
    undo_stack: Mutex<Vec<UndoAction>>,
}

impl Default for NeutronEngine {
    fn default() -> Self {
        Self::new()
    }
}

impl NeutronEngine {
    pub fn new() -> Self {
        Self {
            remotes: Mutex::new(HashMap::new()),
            remote_volumes_cache: Mutex::new(None),
            vcs_cache: Mutex::new(HashMap::new()),
            archives: Mutex::new(HashMap::new()),
            walk_cache: Mutex::new(HashMap::new()),
            watchers: Mutex::new(HashMap::new()),
            next_watch_id: AtomicU64::new(1),
            undo_stack: Mutex::new(Vec::new()),
        }
    }

    pub fn remote_volumes(&self) -> Vec<RemoteStorageGroup> {
        {
            let guard = self.remote_volumes_cache.lock();
            if let Some((at, ref cached)) = *guard {
                if at.elapsed() < REMOTE_VOLUMES_TTL {
                    return cached.clone();
                }
            }
        }
        let Ok(sites) = remote_site::load() else {
            return Vec::new();
        };
        let groups: Vec<Option<RemoteStorageGroup>> = std::thread::scope(|s| {
            let handles: Vec<_> = sites
                .sites
                .iter()
                .map(|site| {
                    s.spawn(move || {
                        let existing = self.remotes.lock().remove(&site.id);
                        let mut tr = match existing {
                            Some(t) => t,
                            None => match remote_connect(site) {
                                Ok(t) => t,
                                Err(e) => {
                                    tracing::debug!(
                                        site = %site.id,
                                        error = %e,
                                        "remote volumes connect skipped"
                                    );
                                    return None;
                                }
                            },
                        };
                        let vols = match tr.volumes() {
                            Ok(v) => {
                                self.remotes.lock().insert(site.id.clone(), tr);
                                v
                            }
                            Err(_) => {
                                if let Ok(mut fresh) = remote_connect(site) {
                                    let v = fresh.volumes().unwrap_or_default();
                                    self.remotes.lock().insert(site.id.clone(), fresh);
                                    v
                                } else {
                                    Vec::new()
                                }
                            }
                        };
                        if vols.is_empty() {
                            return None;
                        }
                        Some(RemoteStorageGroup {
                            site_id: site.id.clone(),
                            label: site.display().to_string(),
                            volumes: vols
                                .into_iter()
                                .map(|v| RemoteVolumeDto {
                                    name: v.name,
                                    path: v.path,
                                    total: v.total,
                                    free: v.free,
                                })
                                .collect(),
                        })
                    })
                })
                .collect();
            handles
                .into_iter()
                .map(|h| h.join().ok().flatten())
                .collect()
        });
        let result: Vec<RemoteStorageGroup> = groups.into_iter().flatten().collect();
        *self.remote_volumes_cache.lock() = Some((Instant::now(), result.clone()));
        result
    }

    fn pins_path(&self) -> PathBuf {
        neutron_data_dir().join("pins.json")
    }

    fn load_pins(&self) -> PinsFile {
        let p = self.pins_path();
        let Ok(raw) = fs::read_to_string(p) else {
            return PinsFile::default();
        };
        serde_json::from_str(&raw).unwrap_or_default()
    }

    fn save_pins(&self, pins: &PinsFile) -> Result<(), NeutronError> {
        let path = self.pins_path();
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        let tmp = path.with_extension("json.tmp");
        let text = serde_json::to_string_pretty(pins)
            .map_err(|e| NeutronError::Invalid(e.to_string()))?;
        fs::write(&tmp, text)?;
        fs::rename(&tmp, &path)?;
        Ok(())
    }

    fn recent_path(&self) -> PathBuf {
        neutron_data_dir().join("recent.json")
    }

    fn load_recent_disk(&self) -> RecentFileDisk {
        let p = self.recent_path();
        let Ok(raw) = fs::read_to_string(p) else {
            return RecentFileDisk::default();
        };
        serde_json::from_str(&raw).unwrap_or_default()
    }

    pub fn recent_files(&self) -> Vec<RecentFile> {
        let mut disk = self.load_recent_disk();
        disk.files.sort_by_key(|b| std::cmp::Reverse(b.at));
        disk.files
            .into_iter()
            .take(30)
            .map(|entry| {
                let pb = PathBuf::from(&entry.path);
                let name = pb
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_else(|| entry.path.clone());
                let parent = pb
                    .parent()
                    .map(|p| p.to_string_lossy().into_owned())
                    .unwrap_or_default();
                let ext = pb
                    .extension()
                    .map(|e| e.to_string_lossy().to_ascii_lowercase())
                    .unwrap_or_default();
                RecentFile {
                    name,
                    exists: pb.exists(),
                    path: entry.path,
                    parent,
                    at_ms: entry.at,
                    ext,
                }
            })
            .collect()
    }

    fn record_recent(&self, pb: &Path) {
        let path_str = pb.to_string_lossy().into_owned();
        if path_str.is_empty() {
            return;
        }
        let now_ms = std::time::SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_millis() as i64);
        let mut disk = self.load_recent_disk();
        disk.files.retain(|e| e.path != path_str);
        disk.files.insert(
            0,
            RecentEntryDisk {
                path: path_str,
                at: now_ms,
            },
        );
        disk.files.truncate(MAX_RECENT_FILES);
        let dest = self.recent_path();
        if let Some(parent) = dest.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if let Ok(text) = serde_json::to_string(&disk) {
            let tmp = dest.with_extension("json.tmp");
            if fs::write(&tmp, text).is_ok() {
                let _ = fs::rename(&tmp, &dest);
            }
        }
    }

    pub fn places(&self) -> NeutronPlaces {
        let pins_file = self.load_pins();
        let known = known_folders()
            .into_iter()
            .map(|p| place_to_dto(p, "known"))
            .collect();
        let drives_list = drives()
            .into_iter()
            .map(|p| place_to_dto(p, "drive"))
            .collect();
        let cloud = cloud_folders()
            .into_iter()
            .map(|p| place_to_dto(p, "cloud"))
            .collect();

        let mut pins: Vec<NeutronPlace> = Vec::new();
        for folder in pins_file.folders {
            let pb = PathBuf::from(&folder);
            let name = pb
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| folder.clone());
            pins.push(NeutronPlace {
                name,
                path: folder,
                kind: "pin".to_string(),
                site: None,
                capacity_total: None,
                capacity_free: None,
                ejectable: false,
            });
        }
        for rp in pins_file.remote {
            let trimmed = rp.path.trim_end_matches('/');
            let name = trimmed
                .rsplit('/')
                .next()
                .filter(|s| !s.is_empty())
                .unwrap_or(&rp.site);
            pins.push(NeutronPlace {
                name: format!("{name} ({})", rp.site),
                path: format!("remote://{}{}", rp.site, rp.path),
                kind: "remote_pin".to_string(),
                site: Some(rp.site),
                capacity_total: None,
                capacity_free: None,
                ejectable: false,
            });
        }

        let servers = match remote_site::load() {
            Ok(sites) => sites
                .sites
                .into_iter()
                .map(|s| {
                    let start = s.start_path();
                    let label = s.display().to_string();
                    let id = s.id;
                    NeutronPlace {
                        name: label,
                        path: format!("remote://{id}{start}"),
                        kind: "server".to_string(),
                        site: Some(id),
                        capacity_total: None,
                        capacity_free: None,
                        ejectable: false,
                    }
                })
                .collect(),
            Err(e) => {
                tracing::warn!(error = %e, "failed to load neutron remote sites");
                Vec::new()
            }
        };

        NeutronPlaces {
            known,
            pins,
            drives: drives_list,
            cloud,
            servers,
        }
    }

    pub fn pin_toggle(&self, path: &str, site: Option<&str>) -> Result<bool, NeutronError> {
        let mut pins = self.load_pins();
        let now_pinned = if let Some(site_id) = site.map(str::trim).filter(|s| !s.is_empty()) {
            let clean = path
                .strip_prefix(&format!("remote://{site_id}"))
                .unwrap_or(path)
                .to_string();
            if let Some(pos) = pins
                .remote
                .iter()
                .position(|r| r.site == site_id && r.path == clean)
            {
                pins.remote.remove(pos);
                false
            } else {
                pins.remote.push(RemotePin {
                    site: site_id.to_string(),
                    path: clean,
                });
                true
            }
        } else {
            let norm = path.trim().to_string();
            if let Some(pos) = pins.folders.iter().position(|f| f == &norm) {
                pins.folders.remove(pos);
                false
            } else {
                pins.folders.push(norm);
                true
            }
        };
        self.save_pins(&pins)?;
        Ok(now_pinned)
    }

    pub fn list_dir(&self, location: &str, opts: ListOptions) -> Result<NeutronListing, NeutronError> {
        match parse_location(location)? {
            ParsedLocation::Local(dir) => self.list_local(&dir, opts),
            ParsedLocation::Remote { site, path } => self.list_remote(&site, &path, opts),
            ParsedLocation::Archive { archive, inner } => self.list_archive(&archive, &inner, opts),
        }
    }

    fn list_local(&self, dir: &Path, opts: ListOptions) -> Result<NeutronListing, NeutronError> {
        let id = NodeId::path(dir);
        let mut list = FsNamespace.enumerate(&id)?;
        let total_count = list.len();
        let hidden_count = (0..total_count).filter(|&i| list.is_hidden(i)).count();

        neutron_core::sort::apply_filtered(&mut list, build_sort_spec(&opts), opts.show_hidden, &opts.filter);

        let entries = list
            .order()
            .iter()
            .map(|&idx| {
                let i = idx as usize;
                entry_from_list(&list, i, |name| dir.join(name).to_string_lossy().into_owned())
            })
            .collect();

        let location_str = dir.to_string_lossy().into_owned();
        let parent = dir
            .parent()
            .map(|p| p.to_string_lossy().into_owned())
            .filter(|p| !p.is_empty() && p != &location_str);

        Ok(NeutronListing {
            display_path: location_str.clone(),
            location: location_str,
            parent,
            scheme: "local".to_string(),
            site: None,
            total_count,
            hidden_count,
            entries,
        })
    }

    fn list_remote(
        &self,
        site_id: &str,
        remote_path: &str,
        opts: ListOptions,
    ) -> Result<NeutronListing, NeutronError> {
        let raw_entries = self.with_remote(site_id, |tr| {
            let mut refused = Vec::new();
            tr.list(remote_path, &mut refused)
        })?;

        let mut list = EntryList::with_capacity(raw_entries.len());
        for re in &raw_entries {
            let mut entry = re.to_entry();
            if entry.name.starts_with('.') {
                entry.attrs |= attr::HIDDEN;
            }
            list.push(&entry);
        }

        let total_count = list.len();
        let hidden_count = (0..total_count).filter(|&i| list.is_hidden(i)).count();
        neutron_core::sort::apply_filtered(&mut list, build_sort_spec(&opts), opts.show_hidden, &opts.filter);

        let entries = list
            .order()
            .iter()
            .map(|&idx| {
                let i = idx as usize;
                entry_from_list(&list, i, |name| {
                    let joined = remote_join(remote_path, name)
                        .unwrap_or_else(|_| format!("{}/{}", remote_path.trim_end_matches('/'), name));
                    format!("remote://{site_id}{joined}")
                })
            })
            .collect();

        let parent = remote_parent(remote_path).map(|p| format!("remote://{site_id}{p}"));

        Ok(NeutronListing {
            location: format!("remote://{site_id}{remote_path}"),
            display_path: format!("{site_id}:{remote_path}"),
            parent,
            scheme: "remote".to_string(),
            site: Some(site_id.to_string()),
            total_count,
            hidden_count,
            entries,
        })
    }

    fn list_archive(
        &self,
        archive: &Path,
        inner: &str,
        opts: ListOptions,
    ) -> Result<NeutronListing, NeutronError> {
        let meta = fs::metadata(archive)?;
        let mtime = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map_or(0, |d| d.as_millis() as i64);

        let key = (archive.to_path_buf(), mtime);
        let index = {
            let cache = self.archives.lock();
            if let Some(found) = cache.get(&key) {
                Arc::clone(found)
            } else {
                drop(cache);
                let parsed = Arc::new(ArchiveIndex::read(archive)?);
                let mut cache = self.archives.lock();
                if cache.len() >= MAX_ARCHIVE_CACHE {
                    if let Some(first_key) = cache.keys().next().cloned() {
                        cache.remove(&first_key);
                    }
                }
                cache.insert(key, Arc::clone(&parsed));
                parsed
            }
        };

        let items = index
            .list(inner)
            .ok_or_else(|| NeutronError::Invalid(format!("archive path `{inner}` not found")))?;

        let mut list = EntryList::with_capacity(items.len());
        for item in &items {
            let mut attrs = if item.is_dir { attr::DIRECTORY } else { 0 };
            if item.name.starts_with('.') {
                attrs |= attr::HIDDEN;
            }
            list.push(&Entry {
                name: item.name.clone(),
                kind: if item.is_dir {
                    EntryKind::Directory
                } else {
                    EntryKind::File
                },
                size: item.size,
                modified: item.modified,
                created: 0,
                attrs,
                sync: SyncState::None,
            });
        }

        let total_count = list.len();
        let hidden_count = (0..total_count).filter(|&i| list.is_hidden(i)).count();
        neutron_core::sort::apply_filtered(&mut list, build_sort_spec(&opts), opts.show_hidden, &opts.filter);

        let archive_str = archive.to_string_lossy();
        let clean_inner = inner.trim_matches('/');
        let entries = list
            .order()
            .iter()
            .map(|&idx| {
                let i = idx as usize;
                entry_from_list(&list, i, |name| {
                    let sub = if clean_inner.is_empty() {
                        name.to_string()
                    } else {
                        format!("{clean_inner}/{name}")
                    };
                    format!("archive://{archive_str}!{sub}")
                })
            })
            .collect();

        let parent = if clean_inner.is_empty() {
            archive.parent().map(|p| p.to_string_lossy().into_owned())
        } else {
            let up = clean_inner.rsplit_once('/').map(|(p, _)| p).unwrap_or("");
            Some(format!("archive://{archive_str}!{up}"))
        };

        Ok(NeutronListing {
            location: format!("archive://{archive_str}!{clean_inner}"),
            display_path: if clean_inner.is_empty() {
                archive_str.into_owned()
            } else {
                format!("{archive_str}/{clean_inner}")
            },
            parent,
            scheme: "archive".to_string(),
            site: None,
            total_count,
            hidden_count,
            entries,
        })
    }

    fn with_remote<T, F>(&self, site_id: &str, mut f: F) -> Result<T, NeutronError>
    where
        F: FnMut(&mut dyn Transport) -> Result<T, neutron_remote::RemoteError>,
    {
        let mut guard = self.remotes.lock();
        if let Some(tr) = guard.get_mut(site_id) {
            match f(tr.as_mut()) {
                Ok(v) => return Ok(v),
                Err(neutron_remote::RemoteError::Io(_))
                | Err(neutron_remote::RemoteError::Connect { .. }) => {
                    guard.remove(site_id);
                }
                Err(e) => return Err(NeutronError::Remote(e)),
            }
        }
        drop(guard);

        let sites = remote_site::load().map_err(NeutronError::Shell)?;
        let site = sites
            .get(site_id)
            .cloned()
            .ok_or_else(|| NeutronError::Invalid(format!("unknown remote site `{site_id}`")))?;
        let mut tr = remote_connect(&site)?;
        let res = f(tr.as_mut())?;
        self.remotes.lock().insert(site_id.to_string(), tr);
        Ok(res)
    }

    pub fn fuzzy_search(
        &self,
        root: &str,
        query: &str,
        limit: usize,
    ) -> Result<Vec<FuzzyHit>, NeutronError> {
        let root_path = expand_local(root);
        if !root_path.is_dir() {
            return Err(NeutronError::Invalid(format!(
                "`{}` is not a directory",
                root_path.display()
            )));
        }

        let items = self.cached_walk(&root_path)?;
        let cap = limit.clamp(1, 200);
        let q = query.trim();

        if q.is_empty() {
            return Ok(items
                .iter()
                .take(cap)
                .map(|it| FuzzyHit {
                    name: it.name.clone(),
                    path: it.full_path.clone(),
                    is_dir: it.is_dir,
                    score: 0,
                    positions: Vec::new(),
                    parent: it.parent.clone(),
                })
                .collect());
        }

        let mut matcher = FuzzyMatcher::new();
        let mut scored: Vec<(u32, &WalkItem, Vec<u32>)> = Vec::new();
        for it in &items {
            if let Some(m) = matcher.score(&it.rel_path, q) {
                scored.push((m.score, it, m.positions));
            }
        }
        scored.sort_unstable_by(|a, b| {
            b.0.cmp(&a.0)
                .then_with(|| a.1.rel_path.len().cmp(&b.1.rel_path.len()))
                .then_with(|| a.1.rel_path.cmp(&b.1.rel_path))
        });

        Ok(scored
            .into_iter()
            .take(cap)
            .map(|(score, it, positions)| FuzzyHit {
                name: it.name.clone(),
                path: it.full_path.clone(),
                is_dir: it.is_dir,
                score,
                positions,
                parent: it.parent.clone(),
            })
            .collect())
    }

    fn cached_walk(&self, root: &Path) -> Result<Vec<WalkItem>, NeutronError> {
        {
            let cache = self.walk_cache.lock();
            if let Some((at, items)) = cache.get(root) {
                if at.elapsed() < WALK_CACHE_TTL {
                    return Ok(items.clone());
                }
            }
        }

        let mut out = Vec::new();
        let mut queue: Vec<(PathBuf, usize)> = vec![(root.to_path_buf(), 0)];
        let mut idx = 0;

        while idx < queue.len() && out.len() < MAX_WALK_ENTRIES {
            let (dir, depth) = queue[idx].clone();
            idx += 1;
            let Ok(rd) = fs::read_dir(&dir) else {
                continue;
            };
            for entry in rd.flatten() {
                if out.len() >= MAX_WALK_ENTRIES {
                    break;
                }
                let name = entry.file_name().to_string_lossy().into_owned();
                if matches!(name.as_str(), ".git" | "node_modules" | "target" | ".Trash") {
                    continue;
                }
                let p = entry.path();
                let Ok(meta) = fs::symlink_metadata(&p) else {
                    continue;
                };
                let is_dir = meta.is_dir();
                let rel = p
                    .strip_prefix(root)
                    .map(|r| r.to_string_lossy().replace('\\', "/"))
                    .unwrap_or_else(|_| name.clone());
                let parent = p
                    .parent()
                    .map(|pp| pp.to_string_lossy().into_owned())
                    .unwrap_or_default();

                out.push(WalkItem {
                    rel_path: rel,
                    full_path: p.to_string_lossy().into_owned(),
                    name,
                    parent,
                    is_dir,
                });

                if is_dir && depth + 1 < MAX_WALK_DEPTH {
                    queue.push((p, depth + 1));
                }
            }
        }

        self.walk_cache
            .lock()
            .insert(root.to_path_buf(), (Instant::now(), out.clone()));
        Ok(out)
    }

    /// Inspects Git and Neutrino (`ntr`) status for a local or SFTP folder,
    /// using a short TTL cache to keep rapid directory navigation responsive.
    pub fn vcs_status(&self, location: &str) -> Result<Option<FolderVcsDto>, NeutronError> {
        let key = location.trim().to_string();
        {
            let guard = self.vcs_cache.lock();
            if let Some((at, cached)) = guard.get(&key) {
                if at.elapsed() < VCS_CACHE_TTL {
                    return Ok(cached.clone());
                }
            }
        }
        let computed = match parse_location(location)? {
            ParsedLocation::Local(dir) => probe_local_vcs(&dir),
            ParsedLocation::Remote { site, path } => self.probe_remote_vcs(&site, &path),
            ParsedLocation::Archive { .. } => None,
        };
        let mut guard = self.vcs_cache.lock();
        if guard.len() > 128 {
            guard.clear();
        }
        guard.insert(key, (Instant::now(), computed.clone()));
        Ok(computed)
    }

    fn probe_remote_vcs(&self, site_id: &str, remote_path: &str) -> Option<FolderVcsDto> {
        let sites = remote_site::load().ok()?;
        let site = sites.get(site_id)?;
        if site.protocol != Protocol::Sftp || windows_path_from_sftp(remote_path).is_some() {
            return None;
        }
        let norm = remote_normalize(remote_path);
        let q_dir = shell_quote_posix(&norm);
        let script = concat!(
            r#"d="$1"; "#,
            r#"if p=$(git -C "$d" rev-parse --show-prefix 2>/dev/null); then "#,
            r#"  printf "__P__\n%s\n__S__\n" "$p"; "#,
            r#"  git -C "$d" status --porcelain=v2 --branch 2>/dev/null; "#,
            r#"  printf "__R__\n"; "#,
            r#"  u=$(git -C "$d" config --get remote.origin.url 2>/dev/null); "#,
            r#"  printf "%s\n" "$u"; "#,
            r#"  ntr_bin="$HOME/.neutrino/bin/ntr"; [ -x "$ntr_bin" ] || ntr_bin=$(command -v ntr 2>/dev/null || true); "#,
            r#"  case "$u" in */.neutrino/repos/*) "#,
            r#"    if [ -n "$ntr_bin" ]; then "#,
            r#"      slug=$(printf "%s" "$u" | sed -E 's|.*/\.neutrino/repos/([^/]+)(\.git)?/?$|\1|' | tr '[:upper:]' '[:lower:]'); "#,
            r#"      printf "__N__\n%s\n__RUNS__\n" "$slug"; "#,
            r#"      "$ntr_bin" -r "$slug" runs 2>/dev/null | head -n 3; "#,
            r#"      printf "__PR__\n"; "#,
            r#"      "$ntr_bin" -r "$slug" pr list 2>/dev/null; "#,
            r#"      printf "__MIR__\n"; "#,
            r#"      "$ntr_bin" mirror 2>/dev/null; "#,
            r#"    fi ;; "#,
            r#"  esac; "#,
            r#"else "#,
            r#"  printf "__CHILDREN__\n"; "#,
            r#"  n=0; for c in "$d"/*/; do "#,
            r#"    [ -d "$c/.git" ] || continue; "#,
            r#"    n=$((n+1)); [ "$n" -le 40 ] || break; "#,
            r#"    bn=$(basename "$c"); "#,
            r#"    if [ -n "$(git -C "$c" status --porcelain 2>/dev/null | head -n 1)" ]; then printf "D\t%s\n" "$bn"; else printf "C\t%s\n" "$bn"; fi; "#,
            r#"  done; "#,
            r#"fi"#
        );
        let cmd = format!("sh -c {} _ {}", shell_quote_posix(script), q_dir);
        let stdout = self
            .with_remote(site_id, |tr| tr.exec(&cmd, Duration::from_secs(6)))
            .ok()?;
        parse_remote_vcs_output(&stdout)
    }

    /// Measures immediate child disk usage for a local or SFTP folder, flagging heavy caches.
    pub fn storage_lens(&self, location: &str) -> Result<StorageScanDto, NeutronError> {
        match parse_location(location)? {
            ParsedLocation::Local(dir) => Ok(scan_local_storage(&dir)),
            ParsedLocation::Remote { site, path } => Ok(self.scan_remote_storage(&site, &path)),
            ParsedLocation::Archive { .. } => Err(NeutronError::Invalid(
                "storage lens is not supported inside archives".into(),
            )),
        }
    }

    fn scan_remote_storage(&self, site_id: &str, remote_path: &str) -> StorageScanDto {
        let norm = remote_normalize(remote_path);
        let root_uri = format!("remote://{site_id}{norm}");
        let label = if norm == "/" {
            format!("{site_id}: /")
        } else {
            norm.rsplit('/').next().unwrap_or(&norm).to_string()
        };
        let sites = match remote_site::load() {
            Ok(s) => s,
            Err(e) => {
                return StorageScanDto {
                    root: root_uri,
                    label,
                    total_bytes: 0,
                    entries: Vec::new(),
                    error: Some(e),
                };
            }
        };
        let Some(site) = sites.get(site_id) else {
            return StorageScanDto {
                root: root_uri,
                label,
                total_bytes: 0,
                entries: Vec::new(),
                error: Some(format!("Unknown server `{site_id}`.")),
            };
        };
        if site.protocol != Protocol::Sftp {
            return StorageScanDto {
                root: root_uri,
                label,
                total_bytes: 0,
                entries: Vec::new(),
                error: Some("Storage Lens requires a local folder or SFTP server.".into()),
            };
        }

        if let Some(win_path) = windows_path_from_sftp(&norm) {
            let escaped = win_path.replace('\'', "''");
            let ps = format!(
                "powershell -NoProfile -NonInteractive -Command \"$p = '{escaped}'; Get-ChildItem -LiteralPath $p -Force -ErrorAction SilentlyContinue | ForEach-Object {{ if ($_.PSIsContainer) {{ $s = (Get-ChildItem -LiteralPath $_.FullName -Recurse -File -Force -ErrorAction SilentlyContinue | Measure-Object -Property Length -Sum).Sum; if ($null -eq $s) {{ $s = 0 }}; Write-Output ('D' + [char]9 + [int64]$s + [char]9 + $_.Name) }} else {{ Write-Output ('F' + [char]9 + [int64]$_.Length + [char]9 + $_.Name) }} }}\""
            );
            return match self.with_remote(site_id, |tr| tr.exec(&ps, Duration::from_secs(30))) {
                Ok(out) => {
                    let entries = parse_windows_du_output(&out, site_id, &norm);
                    let total_bytes = entries.iter().map(|e| e.size).fold(0u64, u64::saturating_add);
                    StorageScanDto {
                        root: root_uri,
                        label,
                        total_bytes,
                        entries,
                        error: None,
                    }
                }
                Err(e) => StorageScanDto {
                    root: root_uri,
                    label,
                    total_bytes: 0,
                    entries: Vec::new(),
                    error: Some(e.to_string()),
                },
            };
        }

        let q = shell_quote_posix(&norm);
        let cmd = format!(
            "sh -c 'd={q}; for f in \"$d\"/* \"$d\"/.[!.]* \"$d\"/..?*; do [ -e \"$f\" ] || continue; s=$(du -sk \"$f\" 2>/dev/null | cut -f1); [ -n \"$s\" ] || s=0; if [ -d \"$f\" ]; then t=D; else t=F; fi; printf \"%s\\t%s\\t%s\\n\" \"$t\" \"$s\" \"${{f##*/}}\"; done'"
        );
        match self.with_remote(site_id, |tr| tr.exec(&cmd, Duration::from_secs(30))) {
            Ok(out) => {
                let entries = parse_posix_du_output(&out, site_id, &norm);
                let total_bytes = entries.iter().map(|e| e.size).fold(0u64, u64::saturating_add);
                StorageScanDto {
                    root: root_uri,
                    label,
                    total_bytes,
                    entries,
                    error: None,
                }
            }
            Err(e) => StorageScanDto {
                root: root_uri,
                label,
                total_bytes: 0,
                entries: Vec::new(),
                error: Some(e.to_string()),
            },
        }
    }

    pub fn preview(&self, location: &str) -> Result<PreviewData, NeutronError> {
        let path = match parse_location(location)? {
            ParsedLocation::Local(p) => p,
            ParsedLocation::Remote { .. } | ParsedLocation::Archive { .. } => {
                return Ok(base_preview("binary", 0, 0, 0, true, Vec::new()));
            }
        };

        let meta = fs::symlink_metadata(&path)?;
        let modified_ms = to_millis(meta.modified());
        let created_ms = to_millis(meta.created());
        let readonly = meta.permissions().readonly();
        let tags = read_tags(&path).into_iter().map(|t| t.name).collect();

        if meta.is_dir() {
            let count = fs::read_dir(&path)
                .map(|rd| rd.take(5000).count())
                .unwrap_or(0);
            let mut p = base_preview("dir", 0, modified_ms, created_ms, readonly, tags);
            p.child_count = Some(count);
            return Ok(p);
        }

        let size = meta.len();
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .map(str::to_ascii_lowercase)
            .unwrap_or_default();

        if ext == "pdf" {
            let mut p = base_preview("pdf", size, modified_ms, created_ms, readonly, tags);
            p.mime = Some("application/pdf".into());
            return Ok(p);
        }

        if ext == "safetensors" {
            if let Ok(summary) = format_safetensors_summary(&path, size) {
                let mut p = base_preview("text", size, modified_ms, created_ms, readonly, tags);
                p.format = Some("safetensors".into());
                p.language = Some("Safetensors".into());
                p.text = Some(summary);
                p.mime = Some("text/plain".into());
                return Ok(p);
            }
        }

        if ext == "gguf" {
            if let Ok(summary) = format_gguf_summary(&path, size) {
                let mut p = base_preview("text", size, modified_ms, created_ms, readonly, tags);
                p.format = Some("gguf".into());
                p.language = Some("GGUF".into());
                p.text = Some(summary);
                p.mime = Some("text/plain".into());
                return Ok(p);
            }
        }

        if let Some(mime) = image_mime(&ext) {
            if size <= PREVIEW_IMAGE_LIMIT {
                let bytes = fs::read(&path)?;
                let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
                let mut p = base_preview("image", size, modified_ms, created_ms, readonly, tags);
                p.data_url = Some(format!("data:{mime};base64,{b64}"));
                p.mime = Some(mime.to_string());
                return Ok(p);
            }
            let mut p = base_preview("too_large", size, modified_ms, created_ms, readonly, tags);
            p.mime = Some(mime.to_string());
            return Ok(p);
        }

        let mut f = File::open(&path)?;
        let cap = (size as usize).min(PREVIEW_TEXT_LIMIT);
        let mut buf = vec![0u8; cap];
        let n = f.read(&mut buf)?;
        buf.truncate(n);

        let scan_len = n.min(8192);
        if buf[..scan_len].contains(&0) {
            return Ok(base_preview("binary", size, modified_ms, created_ms, readonly, tags));
        }

        match String::from_utf8(buf) {
            Ok(text) => {
                let (format, language) = detect_text_format(&ext, &path);
                let mut p = base_preview("text", size, modified_ms, created_ms, readonly, tags);
                p.format = Some(format.to_string());
                p.language = language.map(str::to_string);
                p.text = Some(text);
                p.mime = Some("text/plain".into());
                p.truncated = size as usize > PREVIEW_TEXT_LIMIT;
                Ok(p)
            }
            Err(_) => Ok(base_preview("binary", size, modified_ms, created_ms, readonly, tags)),
        }
    }

    pub fn mkdir(&self, parent: &str, name: &str) -> Result<String, NeutronError> {
        validate_leaf_name(name)?;
        match parse_location(parent)? {
            ParsedLocation::Local(dir) => {
                let target = dir.join(name);
                fs::create_dir(&target)?;
                self.walk_cache.lock().clear();
                self.vcs_cache.lock().clear();
                Ok(target.to_string_lossy().into_owned())
            }
            ParsedLocation::Remote { site, path } => {
                let target = remote_join(&path, name)?;
                self.with_remote(&site, |tr| tr.create_dir(&target))?;
                Ok(format!("remote://{site}{target}"))
            }
            ParsedLocation::Archive { .. } => {
                Err(NeutronError::Invalid("archives are read-only".into()))
            }
        }
    }

    pub fn create_file(&self, parent: &str, name: &str) -> Result<String, NeutronError> {
        validate_leaf_name(name)?;
        match parse_location(parent)? {
            ParsedLocation::Local(dir) => {
                let target = dir.join(name);
                OpenOptions::new().write(true).create_new(true).open(&target)?;
                self.walk_cache.lock().clear();
                self.vcs_cache.lock().clear();
                Ok(target.to_string_lossy().into_owned())
            }
            _ => Err(NeutronError::Invalid(
                "creating empty files is only supported on local folders".into(),
            )),
        }
    }

    pub fn rename(&self, location: &str, new_name: &str) -> Result<String, NeutronError> {
        validate_leaf_name(new_name)?;
        match parse_location(location)? {
            ParsedLocation::Local(from) => {
                let parent = from
                    .parent()
                    .ok_or_else(|| NeutronError::Invalid("cannot rename filesystem root".into()))?;
                let to = parent.join(new_name);
                if to.exists() {
                    return Err(NeutronError::Invalid(format!(
                        "`{}` already exists",
                        to.display()
                    )));
                }
                if fs::rename(&from, &to).is_err() {
                    shell_rename(&from, new_name, 0).map_err(NeutronError::Shell)?;
                }
                self.push_undo(UndoAction::Rename {
                    from: from.clone(),
                    to: to.clone(),
                });
                self.walk_cache.lock().clear();
                Ok(to.to_string_lossy().into_owned())
            }
            ParsedLocation::Remote { site, path } => {
                let parent = remote_parent(&path).unwrap_or_else(|| "/".to_string());
                let to = remote_join(&parent, new_name)?;
                self.with_remote(&site, |tr| tr.rename(&path, &to))?;
                Ok(format!("remote://{site}{to}"))
            }
            ParsedLocation::Archive { .. } => {
                Err(NeutronError::Invalid("archives are read-only".into()))
            }
        }
    }

    pub fn batch_rename(&self, pairs: &[BatchRenamePair]) -> BatchRenameResult {
        let mut renamed = 0usize;
        let mut errors = Vec::new();
        for pair in pairs {
            let new_name = Path::new(&pair.to)
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or(&pair.to);
            match self.rename(&pair.from, new_name) {
                Ok(_) => renamed += 1,
                Err(e) => errors.push(format!("{}: {e}", pair.from)),
            }
        }
        BatchRenameResult { renamed, errors }
    }

    pub fn copy_items(&self, paths: &[String], dest: &str) -> Result<(), NeutronError> {
        let ParsedLocation::Local(dest_dir) = parse_location(dest)? else {
            return Err(NeutronError::Invalid("destination must be a local folder".into()));
        };
        if !dest_dir.is_dir() {
            return Err(NeutronError::Invalid("destination folder does not exist".into()));
        }
        let mut direct: Vec<PathBuf> = Vec::new();
        for raw in paths {
            let src = expand_local(raw);
            let Some(name) = src.file_name() else { continue };
            let target = dest_dir.join(name);
            if target.exists() || src == target {
                let dedup = next_copy_path(&dest_dir, &src);
                copy_entry_recursive(&src, &dedup)?;
            } else {
                direct.push(src);
            }
        }
        if !direct.is_empty() {
            transfer(&direct, &dest_dir, Transfer::Copy, 0).map_err(NeutronError::Shell)?;
        }
        self.walk_cache.lock().clear();
        Ok(())
    }

    pub fn move_items(&self, paths: &[String], dest: &str) -> Result<(), NeutronError> {
        let ParsedLocation::Local(dest_dir) = parse_location(dest)? else {
            return Err(NeutronError::Invalid("destination must be a local folder".into()));
        };
        if !dest_dir.is_dir() {
            return Err(NeutronError::Invalid("destination folder does not exist".into()));
        }
        let dest_canon = fs::canonicalize(&dest_dir).unwrap_or_else(|_| dest_dir.clone());
        let mut filtered: Vec<PathBuf> = Vec::new();
        for raw in paths {
            let src = expand_local(raw);
            let src_canon = fs::canonicalize(&src).unwrap_or_else(|_| src.clone());
            if src.is_dir() && (dest_canon == src_canon || dest_canon.starts_with(&src_canon)) {
                return Err(NeutronError::Invalid(
                    "Cannot move a folder into itself".into(),
                ));
            }
            if src.parent().map(|p| fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf()))
                == Some(dest_canon.clone())
            {
                continue;
            }
            filtered.push(src);
        }
        if filtered.is_empty() {
            return Ok(());
        }
        transfer(&filtered, &dest_dir, Transfer::Move, 0).map_err(NeutronError::Shell)?;
        self.walk_cache.lock().clear();
        self.vcs_cache.lock().clear();
        Ok(())
    }

    pub fn trash_items(&self, paths: &[String]) -> Result<(), NeutronError> {
        let local_paths: Vec<PathBuf> = paths.iter().map(|s| expand_local(s)).collect();
        let trashed = trash(&local_paths).map_err(NeutronError::Shell)?;
        let pairs: Vec<(PathBuf, PathBuf)> = local_paths
            .into_iter()
            .zip(trashed)
            .filter_map(|(orig, dst)| dst.map(|d| (orig, d)))
            .collect();
        if !pairs.is_empty() {
            self.push_undo(UndoAction::Trashed(pairs));
        }
        self.walk_cache.lock().clear();
        self.vcs_cache.lock().clear();
        Ok(())
    }

    pub fn delete_permanent(&self, paths: &[String]) -> Result<(), NeutronError> {
        let mut local = Vec::new();
        for p in paths {
            match parse_location(p)? {
                ParsedLocation::Local(pb) => local.push(pb),
                ParsedLocation::Remote { site, path } => {
                    self.with_remote(&site, |tr| {
                        tr.remove_file(&path).or_else(|_| tr.remove_dir(&path))
                    })?;
                }
                ParsedLocation::Archive { .. } => {
                    return Err(NeutronError::Invalid("archives are read-only".into()));
                }
            }
        }
        if !local.is_empty() {
            delete(&local, Disposal::Permanent, 0).map_err(NeutronError::Shell)?;
            self.walk_cache.lock().clear();
        }
        Ok(())
    }

    pub fn undo(&self) -> Result<Option<String>, NeutronError> {
        let action = self.undo_stack.lock().pop();
        let Some(action) = action else {
            return Ok(None);
        };
        let summary = match action {
            UndoAction::Rename { from, to } => {
                if !to.exists() || from.exists() {
                    return Err(NeutronError::Invalid("cannot undo rename safely".into()));
                }
                fs::rename(&to, &from)?;
                format!("Restored `{}`", from.display())
            }
            UndoAction::Trashed(pairs) => {
                let mut count = 0usize;
                for (orig, in_trash) in pairs {
                    if in_trash.exists() && !orig.exists() {
                        fs::rename(&in_trash, &orig)?;
                        count += 1;
                    }
                }
                format!("Restored {count} item(s) from Trash")
            }
        };
        self.walk_cache.lock().clear();
        Ok(Some(summary))
    }

    pub fn open(&self, path: &str) -> Result<(), NeutronError> {
        let pb = expand_local(path);
        shell_execute(&pb, Verb::Open, 0).map_err(NeutronError::Shell)?;
        if pb.is_file() {
            self.record_recent(&pb);
        }
        Ok(())
    }

    pub fn reveal(&self, paths: &[String]) -> Result<(), NeutronError> {
        let pbs: Vec<PathBuf> = paths.iter().map(|s| expand_local(s)).collect();
        shell_reveal(&pbs).map_err(NeutronError::Shell)
    }

    pub fn transform_caps(&self, paths: &[String]) -> Result<TransformCapsDto, NeutronError> {
        crate::transform::inspect_caps(paths)
    }

    pub fn convert_files(&self, req: &ConvertRequestDto) -> Result<TransformBatchResultDto, NeutronError> {
        let res = crate::transform::convert_files(req)?;
        self.walk_cache.lock().clear();
        Ok(res)
    }

    pub fn compress_files(&self, req: &CompressRequestDto) -> Result<TransformBatchResultDto, NeutronError> {
        let res = crate::transform::compress_files(req)?;
        self.walk_cache.lock().clear();
        Ok(res)
    }

    pub fn tag_toggle(&self, paths: &[String], color: u8, on: bool) -> Result<(), NeutronError> {
        let pbs: Vec<PathBuf> = paths.iter().map(|s| expand_local(s)).collect();
        toggle_tag_color(&pbs, color, on).map_err(NeutronError::Shell)
    }

    pub fn archive_extract(
        &self,
        archive_path: &str,
        dest_dir: Option<&str>,
    ) -> Result<ArchiveSummaryDto, NeutronError> {
        let archive = expand_local(archive_path);
        let fmt = format_of(&archive)
            .ok_or(NeutronError::Archive(neutron_archive::ArchiveError::UnknownFormat))?;
        let destination = match dest_dir.map(str::trim).filter(|s| !s.is_empty()) {
            Some(d) => expand_local(d),
            None => destination_for(&archive, |p| p.exists())
                .ok_or_else(|| NeutronError::Invalid("could not determine extract folder".into()))?,
        };
        let summary = archive_extract_all(&archive, &destination, fmt, |_| ArchiveContinue::Yes)?;
        self.walk_cache.lock().clear();
        Ok(ArchiveSummaryDto {
            destination: destination.to_string_lossy().into_owned(),
            files: summary.files,
            bytes: summary.bytes,
            refused: summary.refused,
        })
    }

    pub fn archive_create(
        &self,
        sources: &[String],
        dest_zip: Option<&str>,
    ) -> Result<ArchiveSummaryDto, NeutronError> {
        if sources.is_empty() {
            return Err(NeutronError::Invalid("no sources selected to compress".into()));
        }
        let src_paths: Vec<PathBuf> = sources.iter().map(|s| expand_local(s)).collect();
        let base = src_paths[0]
            .parent()
            .ok_or_else(|| NeutronError::Invalid("source has no parent directory".into()))?
            .to_path_buf();

        let output = match dest_zip.map(str::trim).filter(|s| !s.is_empty()) {
            Some(d) => expand_local(d),
            None => {
                let suggested = neutron_archive::create::suggested_name(&src_paths, &base);
                let mut candidate = base.join(suggested);
                let stem = candidate
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .unwrap_or("Archive")
                    .to_string();
                let mut idx = 2usize;
                while candidate.exists() {
                    candidate = base.join(format!("{stem} ({idx}).zip"));
                    idx += 1;
                }
                candidate
            }
        };

        let summary = archive_zip(&src_paths, &base, &output, |_| ArchiveContinue::Yes)?;
        self.walk_cache.lock().clear();
        Ok(ArchiveSummaryDto {
            destination: output.to_string_lossy().into_owned(),
            files: summary.files,
            bytes: summary.bytes,
            refused: summary.refused,
        })
    }

    pub fn watch<F>(&self, dir: &str, on_change: F) -> Result<u64, NeutronError>
    where
        F: Fn() + Send + 'static,
    {
        let ParsedLocation::Local(pb) = parse_location(dir)? else {
            return Err(NeutronError::Invalid("only local directories can be watched".into()));
        };
        let watcher = fs_watch(&pb, on_change)
            .ok_or_else(|| NeutronError::Shell(format!("cannot watch `{}`", pb.display())))?;
        let id = self.next_watch_id.fetch_add(1, Ordering::Relaxed);
        let mut map = self.watchers.lock();
        // Replace any existing watcher on the same directory and cap total
        // active watchers so rapid navigation cannot exhaust macOS kqueue FDs.
        let stale: Vec<u64> = map
            .iter()
            .filter_map(|(&wid, (p, _))| if p == &pb { Some(wid) } else { None })
            .collect();
        for wid in stale {
            map.remove(&wid);
        }
        while map.len() >= MAX_WATCHERS {
            let Some(&oldest) = map.keys().min() else {
                break;
            };
            map.remove(&oldest);
        }
        map.insert(id, (pb, watcher));
        Ok(id)
    }

    pub fn unwatch(&self, watch_id: u64) {
        self.watchers.lock().remove(&watch_id);
    }

    fn push_undo(&self, act: UndoAction) {
        let mut stack = self.undo_stack.lock();
        stack.push(act);
        if stack.len() > MAX_UNDO {
            let drain = stack.len() - MAX_UNDO;
            stack.drain(0..drain);
        }
    }
}

fn base_preview(
    kind: &str,
    size: u64,
    modified_ms: i64,
    created_ms: i64,
    readonly: bool,
    tags: Vec<String>,
) -> PreviewData {
    PreviewData {
        kind: kind.to_string(),
        format: None,
        language: None,
        text: None,
        data_url: None,
        mime: None,
        size,
        modified_ms,
        created_ms,
        readonly,
        tags,
        child_count: None,
        truncated: false,
    }
}

fn detect_text_format(ext: &str, path: &Path) -> (&'static str, Option<&'static str>) {
    let fname = path
        .file_name()
        .and_then(|n| n.to_str())
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    if fname == "dockerfile" {
        return ("code", Some("Dockerfile"));
    }
    if fname == "makefile" {
        return ("code", Some("Makefile"));
    }
    match ext {
        "md" | "markdown" | "mdx" => ("markdown", Some("Markdown")),
        "json" | "jsonc" => ("json", Some("JSON")),
        "csv" => ("csv", Some("CSV")),
        "tsv" => ("tsv", Some("TSV")),
        "jsonl" | "ndjson" => ("jsonl", Some("JSONL")),
        "rs" => ("code", Some("Rust")),
        "ts" => ("code", Some("TypeScript")),
        "tsx" => ("code", Some("TSX")),
        "js" | "mjs" | "cjs" => ("code", Some("JavaScript")),
        "jsx" => ("code", Some("JSX")),
        "py" | "pyi" => ("code", Some("Python")),
        "toml" => ("code", Some("TOML")),
        "yaml" | "yml" => ("code", Some("YAML")),
        "sh" | "bash" | "zsh" => ("code", Some("Shell")),
        "css" | "scss" => ("code", Some("CSS")),
        "html" | "htm" => ("code", Some("HTML")),
        "sql" => ("code", Some("SQL")),
        "go" => ("code", Some("Go")),
        "c" | "h" => ("code", Some("C")),
        "cpp" | "cc" | "cxx" | "hpp" => ("code", Some("C++")),
        "swift" => ("code", Some("Swift")),
        "java" => ("code", Some("Java")),
        "kt" | "kts" => ("code", Some("Kotlin")),
        "rb" => ("code", Some("Ruby")),
        "zig" => ("code", Some("Zig")),
        "xml" | "svg" => ("code", Some("XML")),
        _ => ("plain", None),
    }
}

/// Parses `.safetensors` 8-byte little-endian header length + JSON header without reading tensor weights.
pub fn format_safetensors_summary(path: &Path, file_size: u64) -> Result<String, String> {
    let mut f = File::open(path).map_err(|e| e.to_string())?;
    let mut len_buf = [0u8; 8];
    f.read_exact(&mut len_buf).map_err(|e| e.to_string())?;
    let header_len = u64::from_le_bytes(len_buf);
    if header_len == 0 || header_len > 8 * 1024 * 1024 {
        return Err(format!("Safetensors header out of bounds ({header_len} bytes)"));
    }
    let mut raw = vec![0u8; header_len as usize];
    f.read_exact(&mut raw).map_err(|e| e.to_string())?;
    let root: serde_json::Value = serde_json::from_slice(&raw).map_err(|e| e.to_string())?;
    let obj = root
        .as_object()
        .ok_or_else(|| "Safetensors header is not a JSON object".to_string())?;

    let mut metadata: Vec<(String, String)> = Vec::new();
    let mut tensors: Vec<(String, String, Vec<u64>, u64)> = Vec::new();
    let mut by_dtype: BTreeMap<String, (usize, u64)> = BTreeMap::new();
    let mut total_params = 0u64;

    for (key, val) in obj {
        if key == "__metadata__" {
            if let Some(m) = val.as_object() {
                for (mk, mv) in m {
                    let s = match mv {
                        serde_json::Value::String(v) => v.clone(),
                        other => other.to_string(),
                    };
                    metadata.push((mk.clone(), s));
                }
            }
            continue;
        }
        let Some(t) = val.as_object() else { continue };
        let dtype = t
            .get("dtype")
            .and_then(|v| v.as_str())
            .unwrap_or("UNKNOWN")
            .to_string();
        let shape: Vec<u64> = t
            .get("shape")
            .and_then(|v| v.as_array())
            .map(|arr| arr.iter().filter_map(|x| x.as_u64()).collect())
            .unwrap_or_default();
        let params = if shape.is_empty() {
            1
        } else {
            shape.iter().copied().fold(1u64, u64::saturating_mul)
        };
        total_params = total_params.saturating_add(params);
        let entry = by_dtype.entry(dtype.clone()).or_default();
        entry.0 += 1;
        entry.1 = entry.1.saturating_add(params);
        tensors.push((key.clone(), dtype, shape, params));
    }

    metadata.sort_by(|a, b| a.0.cmp(&b.0));
    tensors.sort_by(|a, b| a.0.cmp(&b.0));

    let mut out = format!(
        "Safetensors · {} tensors · {} params · {} bytes\n",
        tensors.len(),
        format_param_count(total_params),
        file_size
    );
    if !by_dtype.is_empty() {
        let parts: Vec<String> = by_dtype
            .iter()
            .map(|(dt, (cnt, p))| format!("{dt} × {cnt} ({})", format_param_count(*p)))
            .collect();
        out.push_str(&format!("Dtypes: {}\n", parts.join(", ")));
    }
    if !metadata.is_empty() {
        out.push_str("\nMetadata:\n");
        for (k, v) in metadata.iter().take(12) {
            out.push_str(&format!("  {k}: {v}\n"));
        }
    }
    out.push_str("\nTensors:\n");
    for (name, dtype, shape, _) in tensors.iter().take(32) {
        let dims: Vec<String> = shape.iter().map(|d| d.to_string()).collect();
        out.push_str(&format!("  {name}  [{dtype} ({})]\n", dims.join(" × ")));
    }
    if tensors.len() > 32 {
        out.push_str(&format!("  … and {} more tensor(s)\n", tensors.len() - 32));
    }
    Ok(out)
}

/// Parses GGUF binary header (version, tensor_count, kv_count, sample KV pairs, sample tensors).
pub fn format_gguf_summary(path: &Path, file_size: u64) -> Result<String, String> {
    let mut f = File::open(path).map_err(|e| e.to_string())?;
    let mut magic = [0u8; 4];
    f.read_exact(&mut magic).map_err(|e| e.to_string())?;
    if &magic != b"GGUF" {
        return Err("Not a GGUF file".into());
    }
    let version = read_u32_le(&mut f)?;
    if !(2..=3).contains(&version) {
        return Err(format!("Unsupported GGUF version {version}"));
    }
    let tensor_count = read_u64_le(&mut f)?.min(200_000);
    let kv_count = read_u64_le(&mut f)?.min(200_000);

    let mut metadata: Vec<(String, String)> = Vec::new();
    for _ in 0..kv_count {
        let key = read_gguf_str(&mut f)?;
        let vtype = read_u32_le(&mut f)?;
        let val = read_gguf_val(&mut f, vtype, 0)?;
        if metadata.len() < 16 {
            metadata.push((key, val));
        }
    }

    let mut out = format!(
        "GGUF v{version} · {tensor_count} tensors · {kv_count} metadata KV · {file_size} bytes\n"
    );
    if !metadata.is_empty() {
        out.push_str("\nMetadata:\n");
        for (k, v) in &metadata {
            out.push_str(&format!("  {k}: {v}\n"));
        }
    }
    let preview_tensors = (tensor_count as usize).min(24);
    if preview_tensors > 0 {
        out.push_str("\nTensors (head):\n");
        for _ in 0..preview_tensors {
            let Ok(name) = read_gguf_str(&mut f) else { break };
            let Ok(n_dims) = read_u32_le(&mut f) else { break };
            let dims_cap = n_dims.min(16) as usize;
            let mut dims = Vec::with_capacity(dims_cap);
            for _ in 0..dims_cap {
                let Ok(d) = read_u64_le(&mut f) else { break };
                dims.push(d.to_string());
            }
            let Ok(gtype) = read_u32_le(&mut f) else { break };
            if read_u64_le(&mut f).is_err() {
                break;
            }
            out.push_str(&format!("  {name}  [{} ({})]\n", ggml_type_label(gtype), dims.join(" × ")));
        }
        if tensor_count as usize > preview_tensors {
            out.push_str(&format!("  … and {} more tensor(s)\n", tensor_count as usize - preview_tensors));
        }
    }
    Ok(out)
}

fn format_param_count(n: u64) -> String {
    if n >= 1_000_000_000 {
        format!("{:.2}B", n as f64 / 1_000_000_000.0)
    } else if n >= 1_000_000 {
        format!("{:.2}M", n as f64 / 1_000_000.0)
    } else if n >= 1_000 {
        format!("{:.1}K", n as f64 / 1_000.0)
    } else {
        n.to_string()
    }
}

fn read_u32_le<R: Read>(r: &mut R) -> Result<u32, String> {
    let mut b = [0u8; 4];
    r.read_exact(&mut b).map_err(|e| e.to_string())?;
    Ok(u32::from_le_bytes(b))
}

fn read_u64_le<R: Read>(r: &mut R) -> Result<u64, String> {
    let mut b = [0u8; 8];
    r.read_exact(&mut b).map_err(|e| e.to_string())?;
    Ok(u64::from_le_bytes(b))
}

fn read_gguf_str<R: Read>(r: &mut R) -> Result<String, String> {
    let len = read_u64_le(r)?;
    if len > 4 * 1024 * 1024 {
        return Err(format!("GGUF string too large ({len})"));
    }
    let mut buf = vec![0u8; len as usize];
    r.read_exact(&mut buf).map_err(|e| e.to_string())?;
    Ok(String::from_utf8_lossy(&buf).into_owned())
}

fn read_gguf_val<R: Read + Seek>(r: &mut R, vtype: u32, depth: usize) -> Result<String, String> {
    if depth > 4 {
        return Err("Nested GGUF array too deep".into());
    }
    let mut b1 = [0u8; 1];
    let mut b2 = [0u8; 2];
    let mut b4 = [0u8; 4];
    let mut b8 = [0u8; 8];
    match vtype {
        0 => { r.read_exact(&mut b1).map_err(|e| e.to_string())?; Ok(b1[0].to_string()) }
        1 => { r.read_exact(&mut b1).map_err(|e| e.to_string())?; Ok((b1[0] as i8).to_string()) }
        2 => { r.read_exact(&mut b2).map_err(|e| e.to_string())?; Ok(u16::from_le_bytes(b2).to_string()) }
        3 => { r.read_exact(&mut b2).map_err(|e| e.to_string())?; Ok(i16::from_le_bytes(b2).to_string()) }
        4 => { r.read_exact(&mut b4).map_err(|e| e.to_string())?; Ok(u32::from_le_bytes(b4).to_string()) }
        5 => { r.read_exact(&mut b4).map_err(|e| e.to_string())?; Ok(i32::from_le_bytes(b4).to_string()) }
        6 => { r.read_exact(&mut b4).map_err(|e| e.to_string())?; Ok(format!("{:.4}", f32::from_le_bytes(b4))) }
        7 => { r.read_exact(&mut b1).map_err(|e| e.to_string())?; Ok((b1[0] != 0).to_string()) }
        8 => read_gguf_str(r),
        9 => {
            let elem_t = read_u32_le(r)?;
            let count = read_u64_le(r)?;
            let elem_sz = match elem_t {
                0 | 1 | 7 => Some(1u64),
                2 | 3 => Some(2),
                4..=6 => Some(4),
                10..=12 => Some(8),
                _ => None,
            };
            if let Some(sz) = elem_sz {
                let skip = (sz as i64).saturating_mul(count as i64);
                r.seek(SeekFrom::Current(skip)).map_err(|e| e.to_string())?;
                return Ok(format!("[{count} items]"));
            }
            let mut preview = Vec::new();
            for i in 0..count {
                let s = read_gguf_val(r, elem_t, depth + 1)?;
                if i < 3 {
                    preview.push(s);
                }
            }
            if count > 3 {
                Ok(format!("[{}, … ({count})]", preview.join(", ")))
            } else {
                Ok(format!("[{}]", preview.join(", ")))
            }
        }
        10 => { r.read_exact(&mut b8).map_err(|e| e.to_string())?; Ok(u64::from_le_bytes(b8).to_string()) }
        11 => { r.read_exact(&mut b8).map_err(|e| e.to_string())?; Ok(i64::from_le_bytes(b8).to_string()) }
        12 => { r.read_exact(&mut b8).map_err(|e| e.to_string())?; Ok(format!("{:.4}", f64::from_le_bytes(b8))) }
        other => Err(format!("Unsupported GGUF value type {other}")),
    }
}

fn ggml_type_label(t: u32) -> &'static str {
    match t {
        0 => "F32",
        1 => "F16",
        2 => "Q4_0",
        3 => "Q4_1",
        6 => "Q5_0",
        7 => "Q5_1",
        8 => "Q8_0",
        9 => "Q8_1",
        10 => "Q2_K",
        11 => "Q3_K",
        12 => "Q4_K",
        13 => "Q5_K",
        14 => "Q6_K",
        15 => "Q8_K",
        24 => "I8",
        25 => "I16",
        26 => "I32",
        27 => "I64",
        28 => "F64",
        30 => "BF16",
        _ => "GGML",
    }
}

/// Checks if a directory name is a common build output, dependency, or cache folder.
pub fn is_heavy_cache_name(name: &str) -> bool {
    matches!(
        name,
        "node_modules"
            | "target"
            | ".git"
            | "venv"
            | ".venv"
            | "dist"
            | "build"
            | "__pycache__"
            | "DerivedData"
            | ".cache"
            | ".next"
            | ".turbo"
            | "Pods"
    )
}

fn scan_local_storage(dir: &Path) -> StorageScanDto {
    let root_str = dir.to_string_lossy().into_owned();
    let label = dir
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| root_str.clone());

    let read_dir = match fs::read_dir(dir) {
        Ok(rd) => rd,
        Err(e) => {
            return StorageScanDto {
                root: root_str,
                label,
                total_bytes: 0,
                entries: Vec::new(),
                error: Some(format!("Could not read {}: {e}", dir.display())),
            };
        }
    };

    let mut files: Vec<StorageEntryDto> = Vec::new();
    let mut dirs: Vec<(String, PathBuf)> = Vec::new();
    for item in read_dir.flatten() {
        let child = item.path();
        let name = item.file_name().to_string_lossy().into_owned();
        let Ok(meta) = fs::symlink_metadata(&child) else {
            continue;
        };
        if meta.file_type().is_dir() {
            dirs.push((name, child));
        } else {
            files.push(StorageEntryDto {
                is_heavy_cache: false,
                name,
                path: child.to_string_lossy().into_owned(),
                size: meta.len(),
                is_dir: false,
            });
        }
    }

    let dir_entries: Vec<StorageEntryDto> = dirs
        .into_par_iter()
        .map(|(name, child)| {
            let size = dir_size_local(&child);
            StorageEntryDto {
                is_heavy_cache: is_heavy_cache_name(&name),
                name,
                path: child.to_string_lossy().into_owned(),
                size,
                is_dir: true,
            }
        })
        .collect();

    let mut entries = files;
    entries.extend(dir_entries);
    entries.sort_by(|a, b| b.size.cmp(&a.size).then_with(|| a.name.cmp(&b.name)));
    let total_bytes = entries.iter().map(|e| e.size).fold(0u64, u64::saturating_add);

    StorageScanDto {
        root: root_str,
        label,
        total_bytes,
        entries,
        error: None,
    }
}

fn dir_size_local(root: &Path) -> u64 {
    let mut total: u64 = 0;
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(rd) = fs::read_dir(&dir) else {
            continue;
        };
        for item in rd.flatten() {
            let p = item.path();
            let Ok(meta) = fs::symlink_metadata(&p) else {
                continue;
            };
            if meta.file_type().is_symlink() {
                continue;
            }
            if meta.file_type().is_dir() {
                stack.push(p);
            } else {
                total = total.saturating_add(meta.len());
            }
        }
    }
    total
}

fn parse_posix_du_output(stdout: &str, site_id: &str, base_path: &str) -> Vec<StorageEntryDto> {
    let base_trimmed = base_path.trim_end_matches('/');
    let mut entries = Vec::new();
    for line in stdout.lines() {
        let trimmed = line.trim_end_matches('\r');
        if trimmed.is_empty() {
            continue;
        }
        let mut parts = trimmed.splitn(3, '\t');
        let (Some(first), Some(second), third) = (parts.next(), parts.next(), parts.next()) else {
            continue;
        };
        let (is_dir, kib, name) = if let Some(name) = third {
            let Ok(kib) = second.trim().parse::<u64>() else { continue };
            (first == "D", kib, name.to_string())
        } else {
            let Ok(kib) = first.trim().parse::<u64>() else { continue };
            let child = second.trim_end_matches('/');
            if child == base_trimmed || child == "." {
                continue;
            }
            (true, kib, child.rsplit('/').next().unwrap_or(child).to_string())
        };
        if name.is_empty() || name == "." || name == ".." {
            continue;
        }
        let joined = if base_trimmed.is_empty() {
            format!("/{name}")
        } else {
            format!("{base_trimmed}/{name}")
        };
        entries.push(StorageEntryDto {
            is_heavy_cache: is_dir && is_heavy_cache_name(&name),
            name,
            path: format!("remote://{site_id}{joined}"),
            size: kib.saturating_mul(1024),
            is_dir,
        });
    }
    entries.sort_by(|a, b| b.size.cmp(&a.size).then_with(|| a.name.cmp(&b.name)));
    entries
}

fn parse_windows_du_output(stdout: &str, site_id: &str, base_path: &str) -> Vec<StorageEntryDto> {
    let base_trimmed = base_path.trim_end_matches('/');
    let mut entries = Vec::new();
    for line in stdout.lines() {
        let trimmed = line.trim_end_matches('\r');
        if trimmed.is_empty() {
            continue;
        }
        let mut parts = trimmed.splitn(3, '\t');
        let (Some(kind), Some(size_str), Some(name)) = (parts.next(), parts.next(), parts.next()) else {
            continue;
        };
        let Ok(size) = size_str.trim().parse::<u64>() else {
            continue;
        };
        if name.is_empty() {
            continue;
        }
        let is_dir = kind == "D";
        entries.push(StorageEntryDto {
            is_heavy_cache: is_dir && is_heavy_cache_name(name),
            name: name.to_string(),
            path: format!("remote://{site_id}{base_trimmed}/{name}"),
            size,
            is_dir,
        });
    }
    entries.sort_by(|a, b| b.size.cmp(&a.size).then_with(|| a.name.cmp(&b.name)));
    entries
}

fn probe_local_vcs(dir: &Path) -> Option<FolderVcsDto> {
    if !dir.is_dir() {
        return None;
    }
    let prefix_out = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(["rev-parse", "--show-prefix"])
        .output()
        .ok();
    if let Some(out) = prefix_out {
        if out.status.success() {
            let rel_prefix = String::from_utf8_lossy(&out.stdout).trim().to_string();
            let status_out = Command::new("git")
                .arg("-C")
                .arg(dir)
                .args(["status", "--porcelain=v2", "--branch"])
                .output()
                .ok()?;
            if !status_out.status.success() {
                return None;
            }
            let mut vcs = parse_git_porcelain_v2(&String::from_utf8_lossy(&status_out.stdout), &rel_prefix);
            if let Ok(remote_out) = Command::new("git")
                .arg("-C")
                .arg(dir)
                .args(["config", "--get", "remote.origin.url"])
                .output()
            {
                if remote_out.status.success() {
                    let url = String::from_utf8_lossy(&remote_out.stdout);
                    if let Some(slug) = extract_ntr_slug(url.trim()) {
                        vcs.ntr = probe_local_ntr(&slug);
                    }
                }
            }
            return Some(vcs);
        }
    }

    let mut entries = HashMap::new();
    let rd = fs::read_dir(dir).ok()?;
    let mut checked = 0usize;
    for item in rd.flatten() {
        if checked >= VCS_CHILD_REPO_CAP {
            break;
        }
        let child = item.path();
        if !child.is_dir() || !child.join(".git").exists() {
            continue;
        }
        checked += 1;
        let name = item.file_name().to_string_lossy().into_owned();
        let dirty = Command::new("git")
            .arg("-C")
            .arg(&child)
            .args(["status", "--porcelain"])
            .output()
            .ok()
            .is_some_and(|o| o.status.success() && !o.stdout.is_empty());
        entries.insert(
            name,
            if dirty { "repo_dirty" } else { "repo_clean" }.to_string(),
        );
    }
    if entries.is_empty() {
        None
    } else {
        Some(FolderVcsDto {
            entries,
            ..Default::default()
        })
    }
}

fn find_ntr_bin() -> Option<PathBuf> {
    if let Some(home) = std::env::var_os("HOME") {
        for rel in [".neutrino/bin/ntr", ".local/bin/ntr", ".cargo/bin/ntr"] {
            let p = PathBuf::from(&home).join(rel);
            if p.is_file() {
                return Some(p);
            }
        }
    }
    if let Some(path_var) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_var) {
            let p = dir.join("ntr");
            if p.is_file() {
                return Some(p);
            }
        }
    }
    None
}

fn probe_local_ntr(slug: &str) -> Option<NtrInfoDto> {
    let ntr = find_ntr_bin()?;
    let runs_out = Command::new(&ntr)
        .args(["-r", slug, "runs"])
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
        .unwrap_or_default();
    let pr_out = Command::new(&ntr)
        .args(["-r", slug, "pr", "list"])
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
        .unwrap_or_default();
    let mirror_out = Command::new(&ntr)
        .arg("mirror")
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
        .unwrap_or_default();

    let (ci_name, ci_state) = match parse_ntr_runs(&runs_out) {
        Some((id, st)) => (Some(id), Some(st.to_string())),
        None => (None, None),
    };
    Some(NtrInfoDto {
        slug: slug.to_string(),
        ci_name,
        ci_state,
        open_prs: parse_ntr_open_prs(&pr_out),
        mirror_ok: parse_ntr_mirror_ok(&mirror_out, slug),
    })
}

fn parse_remote_vcs_output(stdout: &str) -> Option<FolderVcsDto> {
    if stdout.contains("__CHILDREN__") {
        let mut entries = HashMap::new();
        let after = stdout.split("__CHILDREN__").nth(1).unwrap_or("");
        for line in after.lines() {
            let Some((flag, name)) = line.trim_end_matches('\r').split_once('\t') else {
                continue;
            };
            if name.is_empty() {
                continue;
            }
            entries.insert(
                name.to_string(),
                if flag == "D" { "repo_dirty" } else { "repo_clean" }.to_string(),
            );
        }
        return (!entries.is_empty()).then_some(FolderVcsDto {
            entries,
            ..Default::default()
        });
    }

    let (_, after_p) = stdout.split_once("__P__\n")?;
    let (prefix_raw, after_s) = after_p.split_once("\n__S__\n")?;
    let (status_raw, after_r) = after_s.split_once("\n__R__\n")?;
    let mut vcs = parse_git_porcelain_v2(status_raw, prefix_raw.trim());

    let (remote_url, rest) = if let Some((u, r)) = after_r.split_once("\n__N__\n") {
        (u.trim(), Some(r))
    } else {
        (after_r.trim(), None)
    };
    if let (Some(slug), Some(ntr_sec)) = (extract_ntr_slug(remote_url), rest) {
        let (slug_line, after_runs) = ntr_sec.split_once("\n__RUNS__\n").unwrap_or((&slug, ""));
        let (runs_raw, after_pr) = after_runs.split_once("\n__PR__\n").unwrap_or((after_runs, ""));
        let (pr_raw, mirror_raw) = after_pr.split_once("\n__MIR__\n").unwrap_or((after_pr, ""));
        let s = slug_line.trim();
        let slug_use = if s.is_empty() { slug } else { s.to_string() };
        let (ci_name, ci_state) = match parse_ntr_runs(runs_raw) {
            Some((id, st)) => (Some(id), Some(st.to_string())),
            None => (None, None),
        };
        vcs.ntr = Some(NtrInfoDto {
            ci_name,
            ci_state,
            open_prs: parse_ntr_open_prs(pr_raw),
            mirror_ok: parse_ntr_mirror_ok(mirror_raw, &slug_use),
            slug: slug_use,
        });
    }
    Some(vcs)
}

fn vcs_status_rank(code: &str) -> u8 {
    match code {
        "U" => 6,
        "D" => 5,
        "M" => 4,
        "R" => 3,
        "A" => 2,
        "?" => 1,
        _ => 0,
    }
}

/// Parses `git status --porcelain=v2 --branch` output into [`FolderVcsDto`],
/// mapping changed paths relative to `rel_prefix` onto immediate children.
pub fn parse_git_porcelain_v2(stdout: &str, rel_prefix: &str) -> FolderVcsDto {
    let mut out = FolderVcsDto::default();
    let mut head_oid = None::<String>;
    let prefix = rel_prefix.trim_matches('/');

    let mut insert_path = |repo_path: &str, code: &str| {
        let p = repo_path.trim_matches('"');
        let rel = if prefix.is_empty() {
            p
        } else if let Some(rest) = p.strip_prefix(prefix).and_then(|r| r.strip_prefix('/')) {
            rest
        } else {
            return;
        };
        let child = rel.split('/').next().unwrap_or("");
        if child.is_empty() {
            return;
        }
        out.entries
            .entry(child.to_string())
            .and_modify(|existing| {
                if vcs_status_rank(code) > vcs_status_rank(existing) {
                    *existing = code.to_string();
                }
            })
            .or_insert_with(|| code.to_string());
    };

    for raw in stdout.lines() {
        let line = raw.trim_end_matches('\r');
        if line.is_empty() {
            continue;
        }
        if let Some(rest) = line.strip_prefix("# branch.head ") {
            let b = rest.trim();
            if b != "(detached)" {
                out.branch = Some(b.to_string());
            }
            continue;
        }
        if let Some(rest) = line.strip_prefix("# branch.oid ") {
            let oid = rest.trim();
            if oid != "(initial)" && oid.len() >= 7 {
                head_oid = Some(oid[..7].to_string());
            }
            continue;
        }
        if let Some(rest) = line.strip_prefix("# branch.ab ") {
            for tok in rest.split_whitespace() {
                if let Some(n) = tok.strip_prefix('+') {
                    out.ahead = n.parse().unwrap_or(0);
                } else if let Some(n) = tok.strip_prefix('-') {
                    out.behind = n.parse().unwrap_or(0);
                }
            }
            continue;
        }
        if line.starts_with('#') {
            continue;
        }
        out.dirty_count += 1;

        if let Some(path) = line.strip_prefix("? ") {
            insert_path(path.trim(), "?");
        } else if line.starts_with("1 ") {
            let mut parts = line.splitn(9, ' ');
            let _tag = parts.next();
            let xy = parts.next().unwrap_or("..");
            for _ in 0..6 {
                parts.next();
            }
            if let Some(path) = parts.next() {
                let code = if xy.ends_with('D') || xy.starts_with('D') {
                    "D"
                } else if xy.contains('M') {
                    "M"
                } else if xy.starts_with('A') {
                    "A"
                } else {
                    "M"
                };
                insert_path(path.trim(), code);
            }
        } else if line.starts_with("2 ") {
            let mut parts = line.splitn(10, ' ');
            for _ in 0..9 {
                parts.next();
            }
            if let Some(path_pair) = parts.next() {
                let new_path = path_pair.split('\t').next().unwrap_or(path_pair);
                insert_path(new_path.trim(), "R");
            }
        } else if line.starts_with("u ") {
            let mut parts = line.splitn(11, ' ');
            for _ in 0..10 {
                parts.next();
            }
            if let Some(path) = parts.next() {
                insert_path(path.trim(), "U");
            }
        }
    }

    if out.branch.is_none() {
        out.branch = head_oid;
    }
    out
}

fn extract_ntr_slug(remote_url: &str) -> Option<String> {
    let (_, after) = remote_url.trim().split_once("/.neutrino/repos/")?;
    let clean = after
        .trim_end_matches('/')
        .strip_suffix(".git")
        .unwrap_or(after.trim_end_matches('/'));
    if clean.is_empty() || clean.contains('/') {
        None
    } else {
        Some(clean.to_ascii_lowercase())
    }
}

fn parse_ntr_runs(stdout: &str) -> Option<(String, &'static str)> {
    let first = stdout.lines().find(|l| !l.trim().is_empty())?;
    let mut toks = first.split_whitespace();
    let run_id = toks.next()?.to_string();
    let status = toks.next()?.to_ascii_lowercase();
    let state = match status.as_str() {
        "success" | "pass" | "passed" | "ok" => "pass",
        "failure" | "failed" | "error" => "fail",
        "running" | "queued" | "pending" | "in_progress" => "running",
        _ => "unknown",
    };
    Some((run_id, state))
}

fn parse_ntr_open_prs(stdout: &str) -> usize {
    stdout
        .lines()
        .filter(|line| {
            let trimmed = line.trim();
            !trimmed.is_empty()
                && trimmed
                    .split_whitespace()
                    .nth(1)
                    .is_some_and(|s| s.eq_ignore_ascii_case("open"))
        })
        .count()
}

fn parse_ntr_mirror_ok(stdout: &str, slug: &str) -> Option<bool> {
    for line in stdout.lines() {
        let mut toks = line.split_whitespace();
        let Some(status) = toks.next() else { continue };
        let Some(repo) = toks.next() else { continue };
        if repo.eq_ignore_ascii_case(slug) {
            return Some(status.eq_ignore_ascii_case("ok"));
        }
    }
    None
}

fn validate_leaf_name(name: &str) -> Result<(), NeutronError> {
    if let Some(reason) = neutron_core::naming::rejection(name) {
        return Err(NeutronError::Invalid(reason.to_string()));
    }
    Ok(())
}

fn to_millis(res: std::io::Result<std::time::SystemTime>) -> i64 {
    res.ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_millis() as i64)
}

fn image_mime(ext: &str) -> Option<&'static str> {
    match ext {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "bmp" => Some("image/bmp"),
        "ico" => Some("image/x-icon"),
        "svg" => Some("image/svg+xml"),
        _ => None,
    }
}

fn next_copy_path(dest_dir: &Path, src: &Path) -> PathBuf {
    let file_name = src
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "item".to_string());
    let (stem, ext) = if src.is_dir() {
        (file_name, None)
    } else {
        match file_name.rsplit_once('.') {
            Some((s, e)) if !s.is_empty() && !e.is_empty() => (s.to_string(), Some(e.to_string())),
            _ => (file_name, None),
        }
    };
    for n in 1usize.. {
        let candidate_name = match (n, &ext) {
            (1, Some(e)) => format!("{stem} copy.{e}"),
            (1, None) => format!("{stem} copy"),
            (k, Some(e)) => format!("{stem} copy {k}.{e}"),
            (k, None) => format!("{stem} copy {k}"),
        };
        let cand = dest_dir.join(candidate_name);
        if !cand.exists() {
            return cand;
        }
    }
    dest_dir.join("copy")
}

fn copy_entry_recursive(src: &Path, dst: &Path) -> Result<(), NeutronError> {
    if src.is_dir() {
        fs::create_dir_all(dst)?;
        for entry in fs::read_dir(src)? {
            let entry = entry?;
            let child_src = entry.path();
            let child_dst = dst.join(entry.file_name());
            copy_entry_recursive(&child_src, &child_dst)?;
        }
    } else {
        fs::copy(src, dst)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "flux-neutron-{name}-{}-{}",
            std::process::id(),
            to_millis(Ok(std::time::SystemTime::now()))
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn copy_items_deduplicates_when_pasting_into_same_directory() {
        let dir = tmp_dir("copy-dedup");
        let file = dir.join("notes.txt");
        fs::write(&file, "hello").unwrap();
        let sub = dir.join("folder");
        fs::create_dir_all(&sub).unwrap();
        fs::write(sub.join("inner.txt"), "world").unwrap();

        let eng = NeutronEngine::new();
        let dir_s = dir.to_string_lossy().to_string();
        eng.copy_items(&[file.to_string_lossy().to_string()], &dir_s)
            .unwrap();
        assert!(dir.join("notes copy.txt").is_file());
        eng.copy_items(&[file.to_string_lossy().to_string()], &dir_s)
            .unwrap();
        assert!(dir.join("notes copy 2.txt").is_file());

        eng.copy_items(&[sub.to_string_lossy().to_string()], &dir_s)
            .unwrap();
        assert!(dir.join("folder copy").join("inner.txt").is_file());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn move_items_rejects_self_or_descendant_drop() {
        let dir = tmp_dir("move-self");
        let parent = dir.join("parent");
        let child = parent.join("child");
        fs::create_dir_all(&child).unwrap();

        let eng = NeutronEngine::new();
        let parent_s = parent.to_string_lossy().to_string();
        let child_s = child.to_string_lossy().to_string();
        assert!(eng.move_items(&[parent_s.clone()], &parent_s).is_err());
        assert!(eng.move_items(&[parent_s], &child_s).is_err());
        let _ = fs::remove_dir_all(&dir);
    }
}
