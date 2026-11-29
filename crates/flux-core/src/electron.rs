//! Electron Markdown Vault backend for Hadron.
//!
//! Mirrors `onyx/desktop`'s Markdown vault format directly inside Hadron so notes,
//! folders, frontmatter properties, `[[wikilinks]]`, `#tags`, open `- [ ]` tasks,
//! bookmarks, `.canvas` boards, Knowledge Graph, and Scribe cross-links stay 100%
//! compatible with Onyx Desktop and Onyx TUI on disk.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use parking_lot::RwLock;
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State};

const IGNORED_DIRS: &[&str] = &[".git", ".obsidian", ".onyx", ".trash", "node_modules", ".svn", ".hg"];
const MARKDOWN_EXTS: &[&str] = &["md", "markdown", "mdx"];

#[derive(Default)]
pub struct ElectronState {
    vault_root: RwLock<Option<PathBuf>>,
}

impl ElectronState {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn active_root(&self) -> Option<PathBuf> {
        if let Some(p) = self.vault_root.read().clone() {
            return Some(p);
        }
        discover_vault_root()
    }

    pub fn set_root(&self, root: PathBuf) {
        *self.vault_root.write() = Some(root);
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ElectronFileNode {
    pub path: String,
    pub name: String,
    pub is_dir: bool,
    pub children: Vec<ElectronFileNode>,
    pub mtime: u64,
    pub ext: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ElectronNoteMeta {
    pub path: String,
    pub title: String,
    pub outgoing: Vec<String>,
    pub unresolved: Vec<String>,
    pub tags: Vec<String>,
    pub aliases: Vec<String>,
    pub properties: Vec<(String, Vec<String>)>,
    pub mtime: u64,
    pub size: u64,
    pub word_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ElectronOpenTask {
    pub path: String,
    pub title: String,
    pub line: usize,
    pub text: String,
    pub mtime: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ElectronGraphNode {
    pub id: String,
    pub title: String,
    pub kind: String,
    pub degree: usize,
    pub folder: String,
    pub tags: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ElectronGraphLink {
    pub source: usize,
    pub target: usize,
    pub kind: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ElectronGraphData {
    pub nodes: Vec<ElectronGraphNode>,
    pub links: Vec<ElectronGraphLink>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ElectronVaultSnapshot {
    pub root: String,
    pub name: String,
    pub exists: bool,
    pub tree: ElectronFileNode,
    pub notes: Vec<ElectronNoteMeta>,
    pub bookmarks: Vec<String>,
    pub todos: Vec<ElectronOpenTask>,
    pub graph: ElectronGraphData,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ElectronSearchHit {
    pub path: String,
    pub title: String,
    pub line: usize,
    pub snippet: String,
    pub score: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ElectronBacklink {
    pub path: String,
    pub title: String,
    pub line: usize,
    pub text: String,
}

fn home_dir() -> PathBuf {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
}

fn is_icloud_dataless(path: &Path) -> bool {
    #[cfg(target_os = "macos")]
    {
        use std::os::macos::fs::MetadataExt;
        const SF_DATALESS: u32 = 0x4000_0000;
        if let Ok(meta) = fs::symlink_metadata(path) {
            return (meta.st_flags() & SF_DATALESS) != 0;
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = path;
    }
    false
}

fn expand_tilde(raw: &str) -> PathBuf {
    let trimmed = raw.trim();
    if trimmed == "~" {
        return home_dir();
    }
    if let Some(rest) = trimmed.strip_prefix("~/").or_else(|| trimmed.strip_prefix("~\\")) {
        return home_dir().join(rest);
    }
    PathBuf::from(trimmed)
}

fn onyx_config_dirs(home: &Path) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    #[cfg(target_os = "macos")]
    {
        dirs.push(home.join("Library").join("Application Support").join("onyx"));
    }
    #[cfg(target_os = "windows")]
    {
        if let Some(appdata) = std::env::var_os("APPDATA") {
            dirs.push(PathBuf::from(appdata).join("onyx"));
        }
    }
    dirs.push(home.join(".config").join("onyx"));
    dirs
}

fn extract_vault_from_desktop_json(raw: &str) -> Option<PathBuf> {
    let v = serde_json::from_str::<serde_json::Value>(raw).ok()?;
    for key in ["lastVault", "vault"] {
        if let Some(p) = v.get(key).and_then(|x| x.as_str()) {
            let expanded = expand_tilde(p);
            if !expanded.as_os_str().is_empty() && expanded.is_dir() {
                return Some(expanded);
            }
        }
    }
    if let Some(p) = v.get("session").and_then(|s| s.get("vault")).and_then(|x| x.as_str()) {
        let expanded = expand_tilde(p);
        if !expanded.as_os_str().is_empty() && expanded.is_dir() {
            return Some(expanded);
        }
    }
    if let Some(arr) = v.get("recentVaults").and_then(|x| x.as_array()) {
        for item in arr {
            if let Some(p) = item.as_str() {
                let expanded = expand_tilde(p);
                if !expanded.as_os_str().is_empty() && expanded.is_dir() {
                    return Some(expanded);
                }
            }
        }
    }
    None
}

/// Resolve the active Onyx/Electron vault root:
/// 1. `HADRON_ELECTRON_VAULT` / `FLUX_ONYX_VAULT` env overrides (if directory exists)
/// 2. Platform `desktop.json` (`~/Library/Application Support/onyx/desktop.json` on macOS,
///    `%APPDATA%/onyx/desktop.json` on Windows, `~/.config/onyx/desktop.json`)
/// 3. `config.toml` (`last_vault`) via `crate::kb::onyx_vault(None)` (if directory exists)
/// 4. macOS iCloud Drive `~/Library/Mobile Documents/com~apple~CloudDocs/OnyxVault`
/// 5. Fallback `~/OnyxVault`
pub fn discover_vault_root() -> Option<PathBuf> {
    for env_key in ["HADRON_ELECTRON_VAULT", "FLUX_ONYX_VAULT"] {
        if let Ok(raw) = std::env::var(env_key) {
            let expanded = expand_tilde(&raw);
            if !expanded.as_os_str().is_empty() && expanded.is_dir() {
                return Some(expanded);
            }
        }
    }
    let home = home_dir();
    for dir in onyx_config_dirs(&home) {
        let desktop_cfg = dir.join("desktop.json");
        if let Ok(raw) = fs::read_to_string(&desktop_cfg) {
            if let Some(found) = extract_vault_from_desktop_json(&raw) {
                return Some(found);
            }
        }
    }
    if let Some(p) = crate::kb::onyx_vault(None) {
        if p.is_dir() {
            return Some(p);
        }
    }
    #[cfg(target_os = "macos")]
    {
        let icloud = home
            .join("Library")
            .join("Mobile Documents")
            .join("com~apple~CloudDocs")
            .join("OnyxVault");
        if icloud.is_dir() {
            return Some(icloud);
        }
    }
    Some(home.join("OnyxVault"))
}

fn save_desktop_vault_pref(root: &Path) {
    let home = home_dir();
    let dirs = onyx_config_dirs(&home);
    let cfg_path = dirs
        .iter()
        .map(|d| d.join("desktop.json"))
        .find(|p| p.is_file())
        .unwrap_or_else(|| dirs[0].join("desktop.json"));
    if let Some(parent) = cfg_path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let mut obj = fs::read_to_string(&cfg_path)
        .ok()
        .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();
    let root_str = root.to_string_lossy().into_owned();
    obj.insert("lastVault".into(), serde_json::Value::String(root_str.clone()));
    let mut recents: Vec<serde_json::Value> = vec![serde_json::Value::String(root_str.clone())];
    if let Some(existing) = obj.get("recentVaults").and_then(|v| v.as_array()) {
        for item in existing {
            if let Some(s) = item.as_str() {
                if s != root_str {
                    recents.push(serde_json::Value::String(s.to_string()));
                }
            }
        }
    }
    recents.truncate(10);
    obj.insert("recentVaults".into(), serde_json::Value::Array(recents));
    if let Ok(bytes) = serde_json::to_vec_pretty(&serde_json::Value::Object(obj)) {
        let _ = fs::write(&cfg_path, bytes);
    }
}

pub fn resolve_inside_vault(root: &Path, rel: &str) -> Result<PathBuf, String> {
    if rel.contains('\0') {
        return Err("invalid path".into());
    }
    let clean = rel.trim().replace('\\', "/");
    let mut out = root.to_path_buf();
    for comp in Path::new(&clean).components() {
        match comp {
            Component::Normal(seg) => {
                let s = seg.to_string_lossy();
                if s.is_empty() {
                    continue;
                }
                out.push(seg);
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err("path escapes vault root".into());
            }
        }
    }
    if let Ok(canon_root) = root.canonicalize() {
        let check_target = if out.exists() {
            out.canonicalize().ok()
        } else {
            out.parent().and_then(|p| p.canonicalize().ok())
        };
        if let Some(canon_target) = check_target {
            if !canon_target.starts_with(&canon_root) {
                return Err("symlink escapes vault root".into());
            }
        }
    }
    Ok(out)
}

fn to_posix_rel(root: &Path, abs: &Path) -> String {
    abs.strip_prefix(root)
        .unwrap_or(abs)
        .to_string_lossy()
        .replace('\\', "/")
}

fn mtime_secs(meta: &fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn is_markdown_path(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| MARKDOWN_EXTS.iter().any(|m| e.eq_ignore_ascii_case(m)))
        .unwrap_or(false)
}

fn stem_key(rel: &str) -> String {
    let lower = rel.to_ascii_lowercase();
    for ext in MARKDOWN_EXTS {
        let dot = format!(".{ext}");
        if let Some(stripped) = lower.strip_suffix(&dot) {
            return stripped.to_string();
        }
    }
    lower
}

fn parse_frontmatter(src: &str) -> (Vec<String>, Vec<String>, Vec<(String, Vec<String>)>, &str) {
    let normalized = src.strip_prefix('\u{feff}').unwrap_or(src);
    let Some(after_open) = normalized
        .strip_prefix("---\n")
        .or_else(|| normalized.strip_prefix("---\r\n"))
    else {
        return (Vec::new(), Vec::new(), Vec::new(), src);
    };
    let Some(end_idx) = after_open.find("\n---") else {
        return (Vec::new(), Vec::new(), Vec::new(), src);
    };
    let fm_block = &after_open[..end_idx];
    let rest = &after_open[end_idx + 4..];
    let body = rest.strip_prefix('\r').unwrap_or(rest);
    let body = body.strip_prefix('\n').unwrap_or(body);

    let mut tags = Vec::new();
    let mut aliases = Vec::new();
    let mut props: Vec<(String, Vec<String>)> = Vec::new();
    let mut current_key: Option<String> = None;

    for raw_line in fm_block.lines() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if let Some(item) = trimmed.strip_prefix("- ").or_else(|| trimmed.strip_prefix("-")) {
            let val = item.trim().trim_matches('"').trim_matches('\'').to_string();
            if val.is_empty() {
                continue;
            }
            if let Some(ref k) = current_key {
                if k.eq_ignore_ascii_case("tags") || k.eq_ignore_ascii_case("tag") {
                    tags.push(val.trim_start_matches('#').to_string());
                } else if k.eq_ignore_ascii_case("aliases") || k.eq_ignore_ascii_case("alias") {
                    aliases.push(val);
                } else if let Some((_, vec)) = props.iter_mut().find(|(pk, _)| pk == k) {
                    vec.push(val);
                }
            }
            continue;
        }
        if let Some((k, v)) = trimmed.split_once(':') {
            let key = k.trim().to_string();
            let raw_val = v.trim();
            current_key = Some(key.clone());
            let parsed_vals: Vec<String> = if raw_val.starts_with('[') && raw_val.ends_with(']') {
                raw_val[1..raw_val.len() - 1]
                    .split(',')
                    .map(|x| x.trim().trim_matches('"').trim_matches('\'').to_string())
                    .filter(|x| !x.is_empty())
                    .collect()
            } else if raw_val.is_empty() {
                Vec::new()
            } else {
                vec![raw_val.trim_matches('"').trim_matches('\'').to_string()]
            };
            if key.eq_ignore_ascii_case("tags") || key.eq_ignore_ascii_case("tag") {
                for val in parsed_vals {
                    tags.push(val.trim_start_matches('#').to_string());
                }
            } else if key.eq_ignore_ascii_case("aliases") || key.eq_ignore_ascii_case("alias") {
                aliases.extend(parsed_vals);
            } else {
                props.push((key, parsed_vals));
            }
        }
    }
    (tags, aliases, props, body)
}

#[derive(Default)]
struct ExtractedMarkdown {
    title: Option<String>,
    raw_links: Vec<String>,
    tags: Vec<String>,
    aliases: Vec<String>,
    properties: Vec<(String, Vec<String>)>,
    tasks: Vec<(usize, String)>,
    word_count: usize,
}

fn extract_markdown_facts(src: &str) -> ExtractedMarkdown {
    let (fm_tags, aliases, properties, body) = parse_frontmatter(src);
    let mut out = ExtractedMarkdown {
        aliases,
        properties,
        ..Default::default()
    };
    let mut tag_set: HashSet<String> = HashSet::new();
    for t in fm_tags {
        let clean = t.trim().to_string();
        if !clean.is_empty() && tag_set.insert(clean.to_ascii_lowercase()) {
            out.tags.push(clean);
        }
    }

    let fm_lines = src.len().saturating_sub(body.len());
    let base_line = src.get(..fm_lines).map(|s| s.lines().count()).unwrap_or(0);
    let mut in_fence = false;

    for (idx, line) in body.lines().enumerate() {
        let line_no = base_line + idx + 1;
        let trimmed = line.trim_start();
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            in_fence = !in_fence;
            continue;
        }
        if in_fence {
            continue;
        }
        out.word_count += line.split_whitespace().count();

        if out.title.is_none() {
            if let Some(h) = trimmed.strip_prefix("# ") {
                let t = h.trim();
                if !t.is_empty() {
                    out.title = Some(t.to_string());
                }
            }
        }

        // Open tasks (`- [ ] ...` or `* [ ] ...`)
        if let Some(rest) = trimmed
            .strip_prefix("- [ ] ")
            .or_else(|| trimmed.strip_prefix("* [ ] "))
        {
            let task_text = rest.trim();
            if !task_text.is_empty() {
                out.tasks.push((line_no, task_text.to_string()));
            }
        }

        // Wikilinks `[[target]]` / `[[target|alias]]`
        let mut scan = line;
        while let Some(start) = scan.find("[[") {
            let after = &scan[start + 2..];
            let Some(end) = after.find("]]") else { break };
            let raw = &after[..end];
            let before_pipe = raw.split('|').next().unwrap_or(raw);
            let target = before_pipe.split('#').next().unwrap_or(before_pipe).trim();
            if !target.is_empty() && !out.raw_links.iter().any(|x| x.eq_ignore_ascii_case(target)) {
                out.raw_links.push(target.to_string());
            }
            scan = &after[end + 2..];
        }

        // Inline #tags (preceded by start or whitespace, not heading `#`)
        let bytes = line.as_bytes();
        let mut i = 0;
        while i < bytes.len() {
            if bytes[i] == b'#' {
                let prev_ok = i == 0 || bytes[i - 1].is_ascii_whitespace();
                if prev_ok && i + 1 < bytes.len() {
                    let next = bytes[i + 1];
                    if next.is_ascii_alphabetic() || next == b'_' {
                        let start = i + 1;
                        let mut end = start;
                        while end < bytes.len()
                            && (bytes[end].is_ascii_alphanumeric()
                                || matches!(bytes[end], b'-' | b'_' | b'/'))
                        {
                            end += 1;
                        }
                        if let Some(tag) = line.get(start..end) {
                            if tag_set.insert(tag.to_ascii_lowercase()) {
                                out.tags.push(tag.to_string());
                            }
                        }
                        i = end;
                        continue;
                    }
                }
            }
            i += 1;
        }
    }
    out
}

fn build_tree_and_files(root: &Path, dir: &Path, md_files: &mut Vec<(String, PathBuf, u64, u64)>) -> Vec<ElectronFileNode> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut nodes = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') || IGNORED_DIRS.contains(&name.as_str()) {
            continue;
        }
        let path = entry.path();
        let Ok(meta) = entry.metadata() else { continue };
        let rel = to_posix_rel(root, &path);
        let mtime = mtime_secs(&meta);
        if meta.is_dir() {
            let children = build_tree_and_files(root, &path, md_files);
            nodes.push(ElectronFileNode {
                path: rel,
                name,
                is_dir: true,
                children,
                mtime,
                ext: None,
            });
        } else {
            let ext = path
                .extension()
                .and_then(|e| e.to_str())
                .map(|e| e.to_ascii_lowercase());
            if is_markdown_path(&path) {
                md_files.push((rel.clone(), path, mtime, meta.len()));
            }
            nodes.push(ElectronFileNode {
                path: rel,
                name,
                is_dir: false,
                children: Vec::new(),
                mtime,
                ext,
            });
        }
    }
    nodes.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()))
    });
    nodes
}

fn load_bookmarks(root: &Path) -> Vec<String> {
    let p = root.join(".onyx").join("bookmarks.json");
    fs::read_to_string(&p)
        .ok()
        .and_then(|s| serde_json::from_str::<Vec<String>>(&s).ok())
        .unwrap_or_default()
}

fn save_bookmarks(root: &Path, items: &[String]) -> Result<(), String> {
    let dir = root.join(".onyx");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let json = serde_json::to_vec_pretty(items).map_err(|e| e.to_string())?;
    fs::write(dir.join("bookmarks.json"), json).map_err(|e| e.to_string())
}

fn resolve_target_path(
    target: &str,
    by_rel_key: &HashMap<String, String>,
    by_base_key: &HashMap<String, String>,
    by_alias_key: &HashMap<String, String>,
) -> Option<String> {
    let clean = target.trim().replace('\\', "/").to_ascii_lowercase();
    let stripped = stem_key(&clean);
    by_rel_key
        .get(&stripped)
        .or_else(|| by_base_key.get(&stripped))
        .or_else(|| by_alias_key.get(&clean))
        .cloned()
}

pub fn build_vault_snapshot(root: &Path) -> ElectronVaultSnapshot {
    let name = root
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("OnyxVault")
        .to_string();
    if !root.is_dir() {
        return ElectronVaultSnapshot {
            root: root.to_string_lossy().into_owned(),
            name,
            exists: false,
            tree: ElectronFileNode {
                path: String::new(),
                name: String::new(),
                is_dir: true,
                children: Vec::new(),
                mtime: 0,
                ext: None,
            },
            notes: Vec::new(),
            bookmarks: Vec::new(),
            todos: Vec::new(),
            graph: ElectronGraphData {
                nodes: Vec::new(),
                links: Vec::new(),
            },
        };
    }

    let mut md_files = Vec::new();
    let children = build_tree_and_files(root, root, &mut md_files);
    let tree = ElectronFileNode {
        path: String::new(),
        name: name.clone(),
        is_dir: true,
        children,
        mtime: 0,
        ext: None,
    };

    let parsed: Vec<(String, u64, u64, String, ExtractedMarkdown)> = md_files
        .into_par_iter()
        .filter_map(|(rel, abs, mtime, size)| {
            let stem = abs
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or(&rel)
                .to_string();
            if is_icloud_dataless(&abs) {
                return Some((rel, mtime, size, stem, ExtractedMarkdown::default()));
            }
            let content = fs::read_to_string(&abs).ok()?;
            let facts = extract_markdown_facts(&content);
            let title = facts.title.clone().unwrap_or(stem);
            Some((rel, mtime, size, title, facts))
        })
        .collect();

    let mut by_rel_key = HashMap::new();
    let mut by_base_key = HashMap::new();
    let mut by_alias_key = HashMap::new();

    for (rel, _, _, title, facts) in &parsed {
        let rk = stem_key(rel);
        let bk = Path::new(&rk)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(&rk)
            .to_string();
        by_rel_key.insert(rk, rel.clone());
        by_base_key.entry(bk).or_insert_with(|| rel.clone());
        by_alias_key
            .entry(title.to_ascii_lowercase())
            .or_insert_with(|| rel.clone());
        for a in &facts.aliases {
            by_alias_key
                .entry(a.to_ascii_lowercase())
                .or_insert_with(|| rel.clone());
        }
    }

    let mut notes = Vec::with_capacity(parsed.len());
    let mut todos = Vec::new();
    for (rel, mtime, size, title, facts) in parsed {
        let mut outgoing = Vec::new();
        let mut unresolved = Vec::new();
        for target in &facts.raw_links {
            if target.to_ascii_lowercase().starts_with("scribe:") {
                outgoing.push(target.clone());
            } else if let Some(dest) =
                resolve_target_path(target, &by_rel_key, &by_base_key, &by_alias_key)
            {
                if !outgoing.contains(&dest) {
                    outgoing.push(dest);
                }
            } else if !unresolved.contains(target) {
                unresolved.push(target.clone());
            }
        }
        for (line, text) in facts.tasks {
            todos.push(ElectronOpenTask {
                path: rel.clone(),
                title: title.clone(),
                line,
                text,
                mtime,
            });
        }
        notes.push(ElectronNoteMeta {
            path: rel,
            title,
            outgoing,
            unresolved,
            tags: facts.tags,
            aliases: facts.aliases,
            properties: facts.properties,
            mtime,
            size,
            word_count: facts.word_count,
        });
    }
    notes.sort_by(|a, b| b.mtime.cmp(&a.mtime).then_with(|| a.path.cmp(&b.path)));
    todos.sort_by(|a, b| b.mtime.cmp(&a.mtime).then_with(|| a.line.cmp(&b.line)));

    // Build GraphData (notes, tags, unresolved, Scribe pages)
    let mut nodes: Vec<ElectronGraphNode> = Vec::new();
    let mut node_idx: HashMap<String, usize> = HashMap::new();
    let mut links: Vec<ElectronGraphLink> = Vec::new();

    for n in &notes {
        let idx = nodes.len();
        let folder = Path::new(&n.path)
            .parent()
            .map(|p| p.to_string_lossy().replace('\\', "/"))
            .unwrap_or_default();
        node_idx.insert(n.path.clone(), idx);
        nodes.push(ElectronGraphNode {
            id: n.path.clone(),
            title: n.title.clone(),
            kind: "note".into(),
            degree: 0,
            folder,
            tags: n.tags.clone(),
        });
    }

    for sp in crate::scribe::link_index_internal() {
        let gid = format!("scribe:{}", sp.id);
        if !node_idx.contains_key(&gid) {
            let idx = nodes.len();
            node_idx.insert(gid.clone(), idx);
            nodes.push(ElectronGraphNode {
                id: gid,
                title: sp.title,
                kind: "scribe".into(),
                degree: 0,
                folder: format!("{}/{}", sp.notebook, sp.section),
                tags: Vec::new(),
            });
        }
    }

    for n in &notes {
        let Some(&src) = node_idx.get(&n.path) else { continue };
        for out in &n.outgoing {
            let target_idx = if out.to_ascii_lowercase().starts_with("scribe:") {
                let id_part = out.split(':').nth(1).unwrap_or("").trim();
                let gid = format!("scribe:{id_part}");
                if let Some(&existing) = node_idx.get(&gid) {
                    existing
                } else {
                    let ni = nodes.len();
                    node_idx.insert(gid.clone(), ni);
                    nodes.push(ElectronGraphNode {
                        id: gid,
                        title: format!("Scribe {id_part}"),
                        kind: "scribe".into(),
                        degree: 0,
                        folder: "Scribe".into(),
                        tags: Vec::new(),
                    });
                    ni
                }
            } else {
                let Some(&ti) = node_idx.get(out) else { continue };
                ti
            };
            links.push(ElectronGraphLink {
                source: src,
                target: target_idx,
                kind: "link".into(),
            });
        }
        for u in &n.unresolved {
            let uid = format!("unresolved:{}", u.to_ascii_lowercase());
            let ti = if let Some(&existing) = node_idx.get(&uid) {
                existing
            } else {
                let ni = nodes.len();
                node_idx.insert(uid.clone(), ni);
                nodes.push(ElectronGraphNode {
                    id: uid,
                    title: u.clone(),
                    kind: "unresolved".into(),
                    degree: 0,
                    folder: String::new(),
                    tags: Vec::new(),
                });
                ni
            };
            links.push(ElectronGraphLink {
                source: src,
                target: ti,
                kind: "link".into(),
            });
        }
        for t in &n.tags {
            let tid = format!("tag:{}", t.to_ascii_lowercase());
            let ti = if let Some(&existing) = node_idx.get(&tid) {
                existing
            } else {
                let ni = nodes.len();
                node_idx.insert(tid.clone(), ni);
                nodes.push(ElectronGraphNode {
                    id: tid,
                    title: format!("#{t}"),
                    kind: "tag".into(),
                    degree: 0,
                    folder: String::new(),
                    tags: Vec::new(),
                });
                ni
            };
            links.push(ElectronGraphLink {
                source: src,
                target: ti,
                kind: "tag".into(),
            });
        }
    }

    for l in &links {
        if let Some(s) = nodes.get_mut(l.source) {
            s.degree += 1;
        }
        if let Some(t) = nodes.get_mut(l.target) {
            t.degree += 1;
        }
    }

    let bookmarks = load_bookmarks(root);

    ElectronVaultSnapshot {
        root: root.to_string_lossy().into_owned(),
        name,
        exists: true,
        tree,
        notes,
        bookmarks,
        todos,
        graph: ElectronGraphData { nodes, links },
    }
}

fn require_root(state: &ElectronState) -> Result<PathBuf, String> {
    let root = state
        .active_root()
        .ok_or_else(|| "No Electron vault configured".to_string())?;
    Ok(root)
}

fn write_atomic(path: &Path, content: &str) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let tmp = path.with_extension(format!("tmp-{}", std::process::id()));
    fs::write(&tmp, content.as_bytes()).map_err(|e| e.to_string())?;
    fs::rename(&tmp, path).map_err(|e| e.to_string())?;
    Ok(())
}

fn touch_kb_onyx(app: &AppHandle) {
    if let Some(fresh) = app.try_state::<crate::kbfresh::KbFreshness>() {
        fresh.touch("onyx");
    }
}

/// Howard Hinnant civil-from-days UTC `YYYY-MM-DD`.
fn today_ymd() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let z = secs.div_euclid(86_400) + 719_468;
    let era = z.div_euclid(146_097);
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if m <= 2 { 1 } else { 0 };
    format!("{year:04}-{m:02}-{d:02}")
}

#[tauri::command]
pub async fn electron_vault_snapshot(
    state: State<'_, ElectronState>,
    vault_path: Option<String>,
) -> Result<ElectronVaultSnapshot, String> {
    if let Some(vp) = vault_path.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
        let p = expand_tilde(&vp);
        state.set_root(p.clone());
    }
    let root = require_root(&state)?;
    crate::scribe::set_vault_for_scribe(&root.to_string_lossy());
    tauri::async_runtime::spawn_blocking(move || build_vault_snapshot(&root))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn electron_set_vault(
    state: State<'_, ElectronState>,
    path: String,
    create_if_missing: Option<bool>,
) -> Result<ElectronVaultSnapshot, String> {
    let expanded = expand_tilde(&path);
    if expanded.as_os_str().is_empty() {
        return Err("Vault path cannot be empty".into());
    }
    let create = create_if_missing.unwrap_or(false);
    if create {
        fs::create_dir_all(&expanded).map_err(|e| e.to_string())?;
    } else if !expanded.is_dir() {
        return Err(format!("Folder does not exist: {}", expanded.display()));
    }
    state.set_root(expanded.clone());
    crate::scribe::set_vault_for_scribe(&expanded.to_string_lossy());
    tauri::async_runtime::spawn_blocking(move || {
        save_desktop_vault_pref(&expanded);
        build_vault_snapshot(&expanded)
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn electron_read_file(state: State<'_, ElectronState>, rel_path: String) -> Result<String, String> {
    let root = require_root(&state)?;
    let abs = resolve_inside_vault(&root, &rel_path)?;
    tauri::async_runtime::spawn_blocking(move || fs::read_to_string(&abs).map_err(|e| e.to_string()))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn electron_write_file(
    app: AppHandle,
    state: State<'_, ElectronState>,
    rel_path: String,
    content: String,
) -> Result<ElectronNoteMeta, String> {
    let root = require_root(&state)?;
    let abs = resolve_inside_vault(&root, &rel_path)?;
    tauri::async_runtime::spawn_blocking(move || {
        write_atomic(&abs, &content)?;
        touch_kb_onyx(&app);

        let meta = fs::metadata(&abs).map_err(|e| e.to_string())?;
        let facts = extract_markdown_facts(&content);
        let stem = abs
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or(&rel_path)
            .to_string();
        Ok(ElectronNoteMeta {
            path: to_posix_rel(&root, &abs),
            title: facts.title.unwrap_or(stem),
            outgoing: facts.raw_links,
            unresolved: Vec::new(),
            tags: facts.tags,
            aliases: facts.aliases,
            properties: facts.properties,
            mtime: mtime_secs(&meta),
            size: meta.len(),
            word_count: facts.word_count,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn electron_create_file(
    app: AppHandle,
    state: State<'_, ElectronState>,
    rel_path: String,
    content: Option<String>,
) -> Result<String, String> {
    let root = require_root(&state)?;
    if !root.is_dir() {
        fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    }
    let clean = rel_path.trim().replace('\\', "/");
    let has_ext = Path::new(&clean).extension().is_some();
    let candidate_rel = if has_ext { clean } else { format!("{clean}.md") };
    let mut abs = resolve_inside_vault(&root, &candidate_rel)?;
    if abs.exists() {
        let stem = abs
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("Untitled")
            .to_string();
        let ext = abs
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or("md")
            .to_string();
        let parent = abs.parent().map(Path::to_path_buf).unwrap_or_else(|| root.clone());
        for i in 2..1000 {
            let next = parent.join(format!("{stem} {i}.{ext}"));
            if !next.exists() {
                abs = next;
                break;
            }
        }
    }
    let body = content.unwrap_or_else(|| {
        let title = abs.file_stem().and_then(|s| s.to_str()).unwrap_or("Note");
        format!("# {title}\n\n")
    });
    write_atomic(&abs, &body)?;
    touch_kb_onyx(&app);
    Ok(to_posix_rel(&root, &abs))
}

#[tauri::command]
pub fn electron_create_folder(state: State<'_, ElectronState>, rel_path: String) -> Result<(), String> {
    let root = require_root(&state)?;
    let abs = resolve_inside_vault(&root, &rel_path)?;
    fs::create_dir_all(&abs).map_err(|e| e.to_string())
}

fn rewrite_wikilinks_after_rename(root: &Path, old_rel: &str, new_rel: &str) -> Vec<String> {
    let old_stem = Path::new(old_rel)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_string();
    let new_stem = Path::new(new_rel)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_string();
    if old_stem.is_empty() || new_stem.is_empty() || old_stem == new_stem {
        return Vec::new();
    }
    let old_needle_1 = format!("[[{old_stem}]]");
    let new_needle_1 = format!("[[{new_stem}]]");
    let old_needle_2 = format!("[[{old_stem}|");
    let new_needle_2 = format!("[[{new_stem}|");

    let mut md_files = Vec::new();
    build_tree_and_files(root, root, &mut md_files);
    let mut touched = Vec::new();
    for (rel, abs, _, _) in md_files {
        if is_icloud_dataless(&abs) {
            continue;
        }
        let Ok(raw) = fs::read_to_string(&abs) else { continue };
        if raw.contains(&old_needle_1) || raw.contains(&old_needle_2) {
            let updated = raw
                .replace(&old_needle_1, &new_needle_1)
                .replace(&old_needle_2, &new_needle_2);
            if updated != raw && write_atomic(&abs, &updated).is_ok() {
                touched.push(rel);
            }
        }
    }
    touched
}

#[tauri::command]
pub async fn electron_rename_path(
    app: AppHandle,
    state: State<'_, ElectronState>,
    from: String,
    to: String,
) -> Result<Vec<String>, String> {
    let root = require_root(&state)?;
    let abs_from = resolve_inside_vault(&root, &from)?;
    let abs_to = resolve_inside_vault(&root, &to)?;
    tauri::async_runtime::spawn_blocking(move || {
        if !abs_from.exists() {
            return Err("Source path not found".into());
        }
        if abs_to.exists() {
            return Err("Destination already exists".into());
        }
        if let Some(p) = abs_to.parent() {
            fs::create_dir_all(p).map_err(|e| e.to_string())?;
        }
        let was_md = is_markdown_path(&abs_from);
        fs::rename(&abs_from, &abs_to).map_err(|e| e.to_string())?;
        let touched = if was_md {
            rewrite_wikilinks_after_rename(&root, &from, &to)
        } else {
            Vec::new()
        };
        touch_kb_onyx(&app);
        Ok(touched)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn electron_delete_path(app: AppHandle, state: State<'_, ElectronState>, rel_path: String) -> Result<(), String> {
    let root = require_root(&state)?;
    let abs = resolve_inside_vault(&root, &rel_path)?;
    if !abs.exists() {
        return Err("Path not found".into());
    }
    let trash_dir = root.join(".trash");
    fs::create_dir_all(&trash_dir).map_err(|e| e.to_string())?;
    let fname = abs
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("deleted");
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let dest = trash_dir.join(format!("{ts}-{fname}"));
    fs::rename(&abs, &dest).map_err(|e| e.to_string())?;
    touch_kb_onyx(&app);
    Ok(())
}

#[tauri::command]
pub async fn electron_search(state: State<'_, ElectronState>, query: String) -> Result<Vec<ElectronSearchHit>, String> {
    let root = require_root(&state)?;
    tauri::async_runtime::spawn_blocking(move || {
        if !root.is_dir() {
            return Ok(Vec::new());
        }
        let q = query.trim().to_ascii_lowercase();
        if q.is_empty() {
            return Ok(Vec::new());
        }
        let mut md_files = Vec::new();
        build_tree_and_files(&root, &root, &mut md_files);

        let mut hits: Vec<ElectronSearchHit> = md_files
            .into_par_iter()
            .filter_map(|(rel, abs, _, _)| {
                let stem = abs
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .unwrap_or(&rel)
                    .to_string();
                if is_icloud_dataless(&abs) {
                    if stem.to_ascii_lowercase().contains(&q) || rel.to_ascii_lowercase().contains(&q) {
                        return Some(ElectronSearchHit {
                            path: rel,
                            title: stem,
                            line: 1,
                            snippet: "In iCloud Drive (click to open)".into(),
                            score: 80,
                        });
                    }
                    return None;
                }
                let content = fs::read_to_string(&abs).ok()?;
                let facts = extract_markdown_facts(&content);
                let title = facts.title.unwrap_or(stem);
                if title.to_ascii_lowercase().contains(&q) {
                    return Some(ElectronSearchHit {
                        path: rel,
                        title,
                        line: 1,
                        snippet: content.lines().next().unwrap_or("").chars().take(120).collect(),
                        score: 100,
                    });
                }
                for (idx, line) in content.lines().enumerate() {
                    if line.to_ascii_lowercase().contains(&q) {
                        return Some(ElectronSearchHit {
                            path: rel,
                            title,
                            line: idx + 1,
                            snippet: line.trim().chars().take(140).collect(),
                            score: 50,
                        });
                    }
                }
                None
            })
            .collect();
        hits.sort_by(|a, b| b.score.cmp(&a.score).then_with(|| a.title.cmp(&b.title)));
        hits.truncate(60);
        Ok(hits)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn electron_backlinks(
    state: State<'_, ElectronState>,
    rel_path: String,
) -> Result<Vec<ElectronBacklink>, String> {
    let root = require_root(&state)?;
    tauri::async_runtime::spawn_blocking(move || {
        if !root.is_dir() {
            return Ok(Vec::new());
        }
        let target_stem = stem_key(&rel_path);
        let target_base = Path::new(&target_stem)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(&target_stem)
            .to_string();
        let mut md_files = Vec::new();
        build_tree_and_files(&root, &root, &mut md_files);

        let out: Vec<ElectronBacklink> = md_files
            .into_par_iter()
            .flat_map(|(rel, abs, _, _)| {
                if rel == rel_path || is_icloud_dataless(&abs) {
                    return Vec::new();
                }
                let Ok(content) = fs::read_to_string(&abs) else {
                    return Vec::new();
                };
                let facts = extract_markdown_facts(&content);
                let stem = abs
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .unwrap_or(&rel)
                    .to_string();
                let title = facts.title.unwrap_or(stem);
                let mut found = Vec::new();
                for (idx, line) in content.lines().enumerate() {
                    let low = line.to_ascii_lowercase();
                    if low.contains(&format!("[[{target_base}"))
                        || low.contains(&format!("[[{target_stem}"))
                    {
                        found.push(ElectronBacklink {
                            path: rel.clone(),
                            title: title.clone(),
                            line: idx + 1,
                            text: line.trim().chars().take(160).collect(),
                        });
                    }
                }
                found
            })
            .collect();
        Ok(out)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn electron_toggle_task(
    app: AppHandle,
    state: State<'_, ElectronState>,
    rel_path: String,
    line: usize,
) -> Result<String, String> {
    let root = require_root(&state)?;
    let abs = resolve_inside_vault(&root, &rel_path)?;
    let raw = fs::read_to_string(&abs).map_err(|e| e.to_string())?;
    let mut lines: Vec<String> = raw.lines().map(str::to_string).collect();
    let idx = line.saturating_sub(1);
    let target = lines
        .get_mut(idx)
        .ok_or_else(|| "Task line out of range".to_string())?;
    if let Some(pos) = target.find("- [ ]") {
        target.replace_range(pos..pos + 5, "- [x]");
    } else if let Some(pos) = target.find("* [ ]") {
        target.replace_range(pos..pos + 5, "* [x]");
    } else if let Some(pos) = target.find("- [x]").or_else(|| target.find("- [X]")) {
        target.replace_range(pos..pos + 5, "- [ ]");
    } else if let Some(pos) = target.find("* [x]").or_else(|| target.find("* [X]")) {
        target.replace_range(pos..pos + 5, "* [ ]");
    }
    let mut updated = lines.join("\n");
    if raw.ends_with('\n') {
        updated.push('\n');
    }
    write_atomic(&abs, &updated)?;
    touch_kb_onyx(&app);
    Ok(updated)
}

#[tauri::command]
pub fn electron_toggle_bookmark(state: State<'_, ElectronState>, rel_path: String) -> Result<Vec<String>, String> {
    let root = require_root(&state)?;
    let _ = resolve_inside_vault(&root, &rel_path)?;
    let mut items = load_bookmarks(&root);
    if let Some(pos) = items.iter().position(|x| x == &rel_path) {
        items.remove(pos);
    } else {
        items.push(rel_path);
    }
    save_bookmarks(&root, &items)?;
    Ok(items)
}

#[tauri::command]
pub fn electron_daily_note(app: AppHandle, state: State<'_, ElectronState>) -> Result<String, String> {
    let root = require_root(&state)?;
    if !root.is_dir() {
        fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    }
    let ymd = today_ymd();
    let rel = format!("Daily/{ymd}.md");
    let abs = resolve_inside_vault(&root, &rel)?;
    if !abs.exists() {
        let initial = format!("# {ymd}\n\n## Focus\n- [ ] \n\n## Notes\n");
        write_atomic(&abs, &initial)?;
        touch_kb_onyx(&app);
    }
    Ok(rel)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_frontmatter_wikilinks_tags_tasks_and_builds_graph() {
        let dir = std::env::temp_dir().join(format!("flux-electron-vault-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        fs::write(
            dir.join("Alpha.md"),
            "---\ntags: [research, ml]\nstatus: active\n---\n# Alpha Note\nLinks to [[Beta]] and [[scribe:pg-1]].\n- [ ] Review benchmarks #todo\n",
        )
        .unwrap();
        fs::write(
            dir.join("Beta.md"),
            "# Beta\nBack to [[Alpha]] and [[Missing Note]].\n",
        )
        .unwrap();

        let snap = build_vault_snapshot(&dir);
        assert!(snap.exists);
        assert_eq!(snap.notes.len(), 2);
        assert_eq!(snap.todos.len(), 1);
        assert_eq!(snap.todos[0].text, "Review benchmarks #todo");

        let alpha = snap.notes.iter().find(|n| n.path == "Alpha.md").unwrap();
        assert_eq!(alpha.title, "Alpha Note");
        assert!(alpha.outgoing.contains(&"Beta.md".to_string()));
        assert!(alpha.outgoing.contains(&"scribe:pg-1".to_string()));
        assert!(alpha.tags.contains(&"research".to_string()));
        assert!(alpha.tags.contains(&"todo".to_string()));

        assert!(snap.graph.nodes.iter().any(|n| n.kind == "unresolved" && n.title == "Missing Note"));
        assert!(snap.graph.nodes.iter().any(|n| n.kind == "tag" && n.title == "#research"));
        assert!(snap.graph.nodes.iter().any(|n| n.kind == "scribe"));

        // Path traversal guard
        assert!(resolve_inside_vault(&dir, "../etc/passwd").is_err());
        assert!(resolve_inside_vault(&dir, "/etc/passwd").is_err());
        assert!(resolve_inside_vault(&dir, "Sub/Note.md").is_ok());

        // Rename wikilink rewriting
        let touched = rewrite_wikilinks_after_rename(&dir, "Beta.md", "Gamma.md");
        assert_eq!(touched, vec!["Alpha.md"]);
        let updated_alpha = fs::read_to_string(dir.join("Alpha.md")).unwrap();
        assert!(updated_alpha.contains("[[Gamma]]"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn extracts_vault_from_desktop_json_with_fallbacks() {
        let base = std::env::temp_dir().join(format!("flux-electron-cfg-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let primary = base.join("primary");
        let recent = base.join("recent");
        fs::create_dir_all(&primary).unwrap();
        fs::create_dir_all(&recent).unwrap();

        let json_primary = serde_json::json!({
            "lastVault": primary.to_string_lossy(),
            "recentVaults": [recent.to_string_lossy()]
        })
        .to_string();
        assert_eq!(extract_vault_from_desktop_json(&json_primary), Some(primary.clone()));

        let missing = base.join("does-not-exist");
        let json_recent = serde_json::json!({
            "lastVault": missing.to_string_lossy(),
            "recentVaults": [recent.to_string_lossy()]
        })
        .to_string();
        assert_eq!(extract_vault_from_desktop_json(&json_recent), Some(recent.clone()));

        assert_eq!(
            expand_tilde("~/OnyxVault"),
            home_dir().join("OnyxVault")
        );

        let _ = fs::remove_dir_all(&base);
    }
}
