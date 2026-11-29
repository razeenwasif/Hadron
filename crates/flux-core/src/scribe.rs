//! Scribe integration: pure-Rust notebook reader + macOS `libScribeEmbed.dylib`
//! native view host (`#[cfg(target_os = "macos")]`).
//!
//! When `libScribeEmbed.dylib` is bundled in `Contents/Resources/scribe-embed/`
//! (or present in a sibling `../onyx/desktop/scribe-embed/` checkout), clicking
//! Scribe in Hadron attaches Scribe's SwiftUI/AppKit canvas directly over
//! `#flux-scribe-stage`, rounded to match Hadron's content card. When the dylib
//! isn't present (other platforms or stripped builds), the pure-Rust reader
//! still browses, searches, and previews Scribe notebooks from
//! `~/Documents/Scribe Notebooks`.

use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use tauri::AppHandle;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScribeStatus {
    pub available: bool,
    pub native_loaded: bool,
    pub root: String,
    pub dylib_path: Option<String>,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScribePageSummary {
    pub id: String,
    pub title: String,
    pub path: String,
    pub notebook: String,
    pub section: String,
    pub modified: u64,
    pub preview: String,
    pub links: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScribeSectionSummary {
    pub name: String,
    pub path: String,
    pub pages: Vec<ScribePageSummary>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScribeNotebookSummary {
    pub name: String,
    pub path: String,
    pub sections: Vec<ScribeSectionSummary>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScribeSearchHit {
    pub id: String,
    pub title: String,
    pub path: String,
    pub notebook: String,
    pub section: String,
    pub snippet: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScribePagePreview {
    pub id: String,
    pub title: String,
    pub path: String,
    pub notebook: String,
    pub section: String,
    pub blocks: Vec<String>,
    pub stroke_count: usize,
    pub image_count: usize,
    pub links: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScribeLinkPage {
    pub id: String,
    pub title: String,
    pub path: String,
    pub notebook: String,
    pub section: String,
    pub modified: u64,
    pub links: Vec<String>,
}

fn expand_tilde(path: &str, home: &Path) -> PathBuf {
    let trimmed = path.trim();
    if trimmed == "~" {
        return home.to_path_buf();
    }
    if let Some(rest) = trimmed.strip_prefix("~/").or_else(|| trimmed.strip_prefix("~\\")) {
        return home.join(rest);
    }
    PathBuf::from(trimmed)
}

fn extract_workspace_from_settings_json(raw: &str, home: &Path) -> Option<PathBuf> {
    let v = serde_json::from_str::<serde_json::Value>(raw).ok()?;
    for key in ["workspaceRoot", "notebooksRoot"] {
        if let Some(p) = v.get(key).and_then(|x| x.as_str()) {
            let expanded = expand_tilde(p, home);
            if !expanded.as_os_str().is_empty() && expanded.is_dir() {
                return Some(expanded);
            }
        }
    }
    None
}

pub fn notebooks_root() -> PathBuf {
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    if let Ok(custom) = std::env::var("HADRON_SCRIBE_NOTEBOOKS") {
        let p = custom.trim();
        if !p.is_empty() {
            return expand_tilde(p, &home);
        }
    }
    let mut settings_paths = Vec::new();
    #[cfg(target_os = "macos")]
    {
        settings_paths.push(
            home.join("Library")
                .join("Application Support")
                .join("Scribe")
                .join("settings.json"),
        );
    }
    #[cfg(target_os = "windows")]
    {
        if let Some(appdata) = std::env::var_os("APPDATA") {
            settings_paths.push(PathBuf::from(appdata).join("Scribe").join("settings.json"));
        }
    }
    settings_paths.push(home.join(".config").join("scribe").join("settings.json"));
    for cfg in settings_paths {
        if let Ok(raw) = fs::read_to_string(&cfg) {
            if let Some(found) = extract_workspace_from_settings_json(&raw, &home) {
                return found;
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        let icloud = home
            .join("Library")
            .join("Mobile Documents")
            .join("com~apple~CloudDocs")
            .join("Scribe Notebooks");
        if icloud.is_dir() {
            return icloud;
        }
    }
    home.join("Documents").join("Scribe Notebooks")
}

fn modified_epoch_secs(path: &Path) -> u64 {
    fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn collect_strings_from_json(v: &serde_json::Value, out: &mut Vec<String>, strokes: &mut usize, images: &mut usize) {
    match v {
        serde_json::Value::Object(map) => {
            if map.contains_key("points") || map.contains_key("samples") {
                *strokes += 1;
            }
            if map.get("kind").and_then(|k| k.as_str()) == Some("image")
                || map.contains_key("imagePath")
                || map.contains_key("asset")
            {
                *images += 1;
            }
            for key in ["text", "plainText", "body", "markdown", "content", "latex"] {
                if let Some(s) = map.get(key).and_then(|x| x.as_str()) {
                    let t = s.trim();
                    if !t.is_empty() && !out.iter().any(|e| e == t) {
                        out.push(t.to_string());
                    }
                }
            }
            for (k, child) in map {
                if k == "strokes" {
                    if let Some(arr) = child.as_array() {
                        *strokes += arr.len();
                        continue;
                    }
                }
                if k == "images" {
                    if let Some(arr) = child.as_array() {
                        *images += arr.len();
                        continue;
                    }
                }
                if matches!(child, serde_json::Value::Object(_) | serde_json::Value::Array(_)) {
                    collect_strings_from_json(child, out, strokes, images);
                }
            }
        }
        serde_json::Value::Array(arr) => {
            for item in arr {
                collect_strings_from_json(item, out, strokes, images);
            }
        }
        _ => {}
    }
}

fn extract_wikilinks(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut rest = text;
    while let Some(start) = rest.find("[[") {
        let after = &rest[start + 2..];
        let Some(end) = after.find("]]") else { break };
        let inner = &after[..end];
        let target = inner.split('|').next().unwrap_or(inner).trim();
        if !target.is_empty() && !out.iter().any(|x: &String| x.eq_ignore_ascii_case(target)) {
            out.push(target.to_string());
        }
        rest = &after[end + 2..];
    }
    out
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

#[derive(Deserialize)]
struct ScribeTextEntry {
    #[serde(default)]
    text: Option<String>,
    #[serde(default, rename = "plainText")]
    plain_text: Option<String>,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    markdown: Option<String>,
    #[serde(default)]
    content: Option<String>,
    #[serde(default)]
    latex: Option<String>,
}

impl ScribeTextEntry {
    fn collect_into(&self, out: &mut Vec<String>) {
        for field in [
            &self.text,
            &self.plain_text,
            &self.body,
            &self.markdown,
            &self.content,
            &self.latex,
        ] {
            if let Some(s) = field.as_deref() {
                let t = s.trim();
                if !t.is_empty() && !out.iter().any(|e| e == t) {
                    out.push(t.to_string());
                }
            }
        }
    }
}

#[derive(Deserialize)]
struct ScribePageFast {
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    text: Option<String>,
    #[serde(default, rename = "plainText")]
    plain_text: Option<String>,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    markdown: Option<String>,
    #[serde(default)]
    content: Option<String>,
    #[serde(default, rename = "textBoxes")]
    text_boxes: Vec<ScribeTextEntry>,
    #[serde(default, rename = "latexBlocks")]
    latex_blocks: Vec<ScribeTextEntry>,
}

fn parse_scribe_page_summary(path: &Path, notebook: &str, section: &str) -> Option<ScribePageSummary> {
    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("Untitled")
        .to_string();
    let modified = modified_epoch_secs(path);
    if is_icloud_dataless(path) {
        return Some(ScribePageSummary {
            id: stem.clone(),
            title: stem,
            path: path.to_string_lossy().into_owned(),
            notebook: notebook.to_string(),
            section: section.to_string(),
            modified,
            preview: "In iCloud Drive (click to open)".into(),
            links: Vec::new(),
        });
    }
    let bytes = fs::read(path).ok()?;
    let fast: ScribePageFast = serde_json::from_slice(&bytes).ok()?;
    let title = fast
        .title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&stem)
        .to_string();
    let id = fast
        .id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&stem)
        .to_string();

    let mut blocks = Vec::new();
    for top in [&fast.text, &fast.plain_text, &fast.body, &fast.markdown, &fast.content] {
        if let Some(s) = top.as_deref() {
            let t = s.trim();
            if !t.is_empty() && !blocks.iter().any(|e| e == t) {
                blocks.push(t.to_string());
            }
        }
    }
    for entry in fast.text_boxes.iter().chain(fast.latex_blocks.iter()) {
        entry.collect_into(&mut blocks);
    }

    let joined = blocks.join("\n");
    let links = extract_wikilinks(&joined);
    let preview = blocks
        .first()
        .map(|s| s.chars().take(120).collect::<String>())
        .unwrap_or_default();

    Some(ScribePageSummary {
        id,
        title,
        path: path.to_string_lossy().into_owned(),
        notebook: notebook.to_string(),
        section: section.to_string(),
        modified,
        preview,
        links,
    })
}

fn parse_scribe_page(path: &Path, notebook: &str, section: &str) -> Option<(ScribePageSummary, Vec<String>, usize, usize)> {
    let raw = fs::read_to_string(path).ok()?;
    let v: serde_json::Value = serde_json::from_str(&raw).ok()?;
    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("Untitled")
        .to_string();
    let title = v
        .get("title")
        .and_then(|x| x.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&stem)
        .to_string();
    let id = v
        .get("id")
        .and_then(|x| x.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&stem)
        .to_string();

    let mut blocks = Vec::new();
    let mut strokes = 0usize;
    let mut images = 0usize;
    collect_strings_from_json(&v, &mut blocks, &mut strokes, &mut images);

    let joined = blocks.join("\n");
    let links = extract_wikilinks(&joined);
    let preview = blocks
        .first()
        .map(|s| s.chars().take(120).collect::<String>())
        .unwrap_or_default();

    let summary = ScribePageSummary {
        id,
        title,
        path: path.to_string_lossy().into_owned(),
        notebook: notebook.to_string(),
        section: section.to_string(),
        modified: modified_epoch_secs(path),
        preview,
        links,
    };
    Some((summary, blocks, strokes, images))
}

pub fn scan_notebooks(root: &Path) -> Vec<ScribeNotebookSummary> {
    if !root.is_dir() {
        return Vec::new();
    }
    let mut nb_dirs: Vec<PathBuf> = fs::read_dir(root)
        .ok()
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            p.is_dir()
                && !p
                    .file_name()
                    .and_then(|s| s.to_str())
                    .map(|n| n.starts_with('.'))
                    .unwrap_or(true)
        })
        .collect();
    nb_dirs.sort();

    let mut out = Vec::new();
    for nb_dir in nb_dirs {
        let nb_name = nb_dir
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("Notebook")
            .to_string();
        let mut sec_dirs: Vec<PathBuf> = fs::read_dir(&nb_dir)
            .ok()
            .into_iter()
            .flatten()
            .flatten()
            .map(|e| e.path())
            .filter(|p| {
                p.is_dir()
                    && !p
                        .file_name()
                        .and_then(|s| s.to_str())
                        .map(|n| n.starts_with('.'))
                        .unwrap_or(true)
            })
            .collect();
        sec_dirs.sort();

        let mut sections = Vec::new();
        for sec_dir in sec_dirs {
            let sec_name = sec_dir
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("Section")
                .to_string();
            let mut page_files: Vec<PathBuf> = fs::read_dir(&sec_dir)
                .ok()
                .into_iter()
                .flatten()
                .flatten()
                .map(|e| e.path())
                .filter(|p| {
                    p.is_file()
                        && p.extension().and_then(|e| e.to_str()) == Some("json")
                        && !matches!(
                            p.file_name().and_then(|n| n.to_str()),
                            Some("notebook.json" | "section.json")
                        )
                })
                .collect();
            page_files.sort();

            let pages: Vec<ScribePageSummary> = page_files
                .into_par_iter()
                .filter_map(|pf| parse_scribe_page_summary(&pf, &nb_name, &sec_name))
                .collect();
            sections.push(ScribeSectionSummary {
                name: sec_name,
                path: sec_dir.to_string_lossy().into_owned(),
                pages,
            });
        }
        out.push(ScribeNotebookSummary {
            name: nb_name,
            path: nb_dir.to_string_lossy().into_owned(),
            sections,
        });
    }
    out
}

pub fn search_notebooks_disk(root: &Path, query: &str) -> Vec<ScribeSearchHit> {
    let q = query.trim().to_ascii_lowercase();
    let mut hits = Vec::new();
    for nb in scan_notebooks(root) {
        for sec in nb.sections {
            for page in sec.pages {
                let p = PathBuf::from(&page.path);
                let title_hit = q.is_empty() || page.title.to_ascii_lowercase().contains(&q);
                let mut snippet = page.preview.clone();
                let mut body_hit = false;
                if !q.is_empty() && !title_hit && !is_icloud_dataless(&p) {
                    if let Ok(bytes) = fs::read(&p) {
                        if let Ok(fast) = serde_json::from_slice::<ScribePageFast>(&bytes) {
                            let mut blocks = Vec::new();
                            for top in [&fast.text, &fast.plain_text, &fast.body, &fast.markdown, &fast.content] {
                                if let Some(s) = top.as_deref() {
                                    let t = s.trim();
                                    if !t.is_empty() {
                                        blocks.push(t.to_string());
                                    }
                                }
                            }
                            for entry in fast.text_boxes.iter().chain(fast.latex_blocks.iter()) {
                                entry.collect_into(&mut blocks);
                            }
                            if let Some(m) = blocks.iter().find(|b| b.to_ascii_lowercase().contains(&q)) {
                                body_hit = true;
                                snippet = m.chars().take(120).collect();
                            }
                        }
                    }
                }
                if title_hit || body_hit {
                    hits.push(ScribeSearchHit {
                        id: page.id,
                        title: page.title,
                        path: page.path,
                        notebook: nb.name.clone(),
                        section: sec.name.clone(),
                        snippet,
                    });
                }
            }
        }
    }
    hits.truncate(60);
    hits
}

pub fn link_index_internal() -> Vec<ScribeLinkPage> {
    #[cfg(target_os = "macos")]
    if let Some(native) = mac::native_link_index() {
        return native;
    }
    let root = notebooks_root();
    let mut out = Vec::new();
    for nb in scan_notebooks(&root) {
        for sec in nb.sections {
            for p in sec.pages {
                out.push(ScribeLinkPage {
                    id: p.id,
                    title: p.title,
                    path: p.path,
                    notebook: p.notebook,
                    section: p.section,
                    modified: p.modified,
                    links: p.links,
                });
            }
        }
    }
    out
}

pub fn set_vault_for_scribe(path: &str) {
    #[cfg(target_os = "macos")]
    mac::set_vault(path);
    #[cfg(not(target_os = "macos"))]
    let _ = path;
}

#[cfg(target_os = "macos")]
mod mac {
    use super::{ScribeLinkPage, ScribeSearchHit, ScribeStatus};
    use objc::runtime::{Class, Object, BOOL, NO, YES};
    use objc::{msg_send, sel, sel_impl};
    use std::ffi::{c_char, c_void, CStr, CString};
    use std::path::PathBuf;
    use std::sync::{Mutex, OnceLock};
    use tauri::{AppHandle, Emitter, Manager};

    type CreateViewFn = unsafe extern "C" fn(*const c_char) -> *mut c_void;
    type SetActiveFn = unsafe extern "C" fn(bool);
    type PerformFn = unsafe extern "C" fn(*const c_char) -> bool;
    type SetSwitchHandlerFn = unsafe extern "C" fn(extern "C" fn());
    type SearchFn = unsafe extern "C" fn(*const c_char) -> *mut c_char;
    type FreeFn = unsafe extern "C" fn(*mut c_char);
    type OpenFn = unsafe extern "C" fn(*const c_char);
    type LinkIndexFn = unsafe extern "C" fn() -> *mut c_char;
    type SetHandlerFn = unsafe extern "C" fn(extern "C" fn());
    type OpenLinkFn = unsafe extern "C" fn(*const c_char, f64, f64, f64, f64);
    type SetVaultFn = unsafe extern "C" fn(*const c_char);
    type SetOpenNoteHandlerFn = unsafe extern "C" fn(extern "C" fn(*const c_char));

    #[repr(C)]
    #[derive(Clone, Copy, Debug, Default)]
    struct NsPoint {
        x: f64,
        y: f64,
    }
    #[repr(C)]
    #[derive(Clone, Copy, Debug, Default)]
    struct NsSize {
        w: f64,
        h: f64,
    }
    #[repr(C)]
    #[derive(Clone, Copy, Debug, Default)]
    struct NsRect {
        origin: NsPoint,
        size: NsSize,
    }

    struct Api {
        create_view: CreateViewFn,
        set_active: SetActiveFn,
        perform: PerformFn,
        set_switch_handler: SetSwitchHandlerFn,
        search: SearchFn,
        free: FreeFn,
        open: OpenFn,
        link_index: LinkIndexFn,
        set_links_changed_handler: SetHandlerFn,
        open_link: OpenLinkFn,
        set_vault: SetVaultFn,
        set_open_note_handler: SetOpenNoteHandlerFn,
        dylib_path: String,
    }

    // Raw NSView pointers are only touched on the Cocoa main thread.
    struct ViewHolder(usize);

    static APP_HANDLE: OnceLock<AppHandle> = OnceLock::new();
    static API: Mutex<Option<Api>> = Mutex::new(None);
    static VIEW: Mutex<Option<ViewHolder>> = Mutex::new(None);

    extern "C" fn on_scribe_switch() {
        if let Some(app) = APP_HANDLE.get() {
            let _ = app.emit("flux://scribe-switch", ());
        }
    }

    extern "C" fn on_scribe_links_changed() {
        if let Some(app) = APP_HANDLE.get() {
            let _ = app.emit("flux://scribe-links-changed", ());
        }
    }

    extern "C" fn on_scribe_open_note(rel: *const c_char) {
        if rel.is_null() {
            return;
        }
        let s = unsafe { CStr::from_ptr(rel) }.to_string_lossy().into_owned();
        if let Some(app) = APP_HANDLE.get() {
            let _ = app.emit("flux://scribe-open-note", s);
        }
    }

    fn candidate_dylib_paths() -> Vec<PathBuf> {
        let mut list = Vec::new();
        if let Ok(p) = std::env::var("HADRON_SCRIBE_DYLIB") {
            let trimmed = p.trim();
            if !trimmed.is_empty() {
                list.push(PathBuf::from(trimmed));
            }
        }
        if let Ok(exe) = std::env::current_exe() {
            if let Some(macos_dir) = exe.parent() {
                // Contents/Resources/scribe-embed/libScribeEmbed.dylib (inside Hadron.app bundle)
                list.push(macos_dir.join("../Resources/scribe-embed/libScribeEmbed.dylib"));
                list.push(macos_dir.join("scribe-embed/libScribeEmbed.dylib"));
            }
        }
        if let Ok(cwd) = std::env::current_dir() {
            list.push(cwd.join("../onyx/desktop/scribe-embed/libScribeEmbed.dylib"));
            list.push(cwd.join("../../onyx/desktop/scribe-embed/libScribeEmbed.dylib"));
        }
        list
    }

    pub fn resolve_dylib_path() -> Option<PathBuf> {
        candidate_dylib_paths()
            .into_iter()
            .find(|p| p.is_file())
    }

    unsafe fn sym<T>(handle: *mut c_void, name: &[u8]) -> Result<T, String> {
        let ptr = libc::dlsym(handle, name.as_ptr() as *const c_char);
        if ptr.is_null() {
            let n = String::from_utf8_lossy(name);
            return Err(format!("missing symbol {n} in libScribeEmbed.dylib"));
        }
        Ok(std::mem::transmute_copy(&ptr))
    }

    fn ensure_loaded() -> Result<(), String> {
        let mut guard = API.lock().map_err(|e| e.to_string())?;
        if guard.is_some() {
            return Ok(());
        }
        let path = resolve_dylib_paths_err()?;
        let c_path = CString::new(path.to_string_lossy().as_bytes())
            .map_err(|e| e.to_string())?;
        unsafe {
            let handle = libc::dlopen(c_path.as_ptr(), libc::RTLD_NOW | libc::RTLD_LOCAL);
            if handle.is_null() {
                let err = libc::dlerror();
                let msg = if err.is_null() {
                    "dlopen(libScribeEmbed.dylib) failed".into()
                } else {
                    CStr::from_ptr(err).to_string_lossy().into_owned()
                };
                return Err(msg);
            }
            let api = Api {
                create_view: sym(handle, b"scribe_embed_create_view\0")?,
                set_active: sym(handle, b"scribe_embed_set_active\0")?,
                perform: sym(handle, b"scribe_embed_perform\0")?,
                set_switch_handler: sym(handle, b"scribe_embed_set_switch_handler\0")?,
                search: sym(handle, b"scribe_embed_search\0")?,
                free: sym(handle, b"scribe_embed_free\0")?,
                open: sym(handle, b"scribe_embed_open\0")?,
                link_index: sym(handle, b"scribe_embed_link_index\0")?,
                set_links_changed_handler: sym(handle, b"scribe_embed_set_links_changed_handler\0")?,
                open_link: sym(handle, b"scribe_embed_open_link\0")?,
                set_vault: sym(handle, b"scribe_embed_set_vault\0")?,
                set_open_note_handler: sym(handle, b"scribe_embed_set_open_note_handler\0")?,
                dylib_path: path.to_string_lossy().into_owned(),
            };
            (api.set_switch_handler)(on_scribe_switch);
            (api.set_links_changed_handler)(on_scribe_links_changed);
            (api.set_open_note_handler)(on_scribe_open_note);
            *guard = Some(api);
        }
        Ok(())
    }

    fn resolve_dylib_paths_err() -> Result<PathBuf, String> {
        resolve_dylib_path().ok_or_else(|| {
            "libScribeEmbed.dylib not found (built from ../onyx/scribe or bundled into Resources/scribe-embed)"
                .to_string()
        })
    }

    fn register_app(app: &AppHandle) {
        let _ = APP_HANDLE.set(app.clone());
    }

    pub fn status() -> ScribeStatus {
        let root = super::notebooks_root().to_string_lossy().into_owned();
        let loaded = API.lock().ok().and_then(|g| g.as_ref().map(|a| a.dylib_path.clone()));
        if let Some(dylib) = loaded {
            return ScribeStatus {
                available: true,
                native_loaded: true,
                root,
                dylib_path: Some(dylib),
                detail: "Native Scribe canvas ready".into(),
            };
        }
        if let Some(found) = resolve_dylib_path() {
            return ScribeStatus {
                available: true,
                native_loaded: false,
                root,
                dylib_path: Some(found.to_string_lossy().into_owned()),
                detail: "Native Scribe library ready to attach".into(),
            };
        }
        ScribeStatus {
            available: false,
            native_loaded: false,
            root,
            dylib_path: None,
            detail: "Showing Scribe notebook reader (native libScribeEmbed.dylib not staged)".into(),
        }
    }

    fn apply_frame_and_visibility(
        app: &AppHandle,
        x: f64,
        y: f64,
        width: f64,
        height: f64,
        corner_radius: f64,
        show: Option<bool>,
    ) -> Result<(), String> {
        register_app(app);
        ensure_loaded()?;
        let (create_fn, set_active_fn) = {
            let guard = API.lock().map_err(|e| e.to_string())?;
            let api = guard.as_ref().ok_or("Scribe unavailable")?;
            (api.create_view, api.set_active)
        };
        let win = app
            .get_window(crate::webview::CHROME_WINDOW)
            .ok_or_else(|| "main window not found".to_string())?;

        let win_clone = win.clone();
        app.run_on_main_thread(move || {
            let Ok(ns_ptr) = win_clone.ns_window() else { return };
            let ns_window = ns_ptr as *mut Object;
            if ns_window.is_null() {
                return;
            }
            unsafe {
                let content: *mut Object = msg_send![ns_window, contentView];
                if content.is_null() {
                    return;
                }
                let view: *mut Object = {
                    let mut vg = VIEW.lock().unwrap();
                    if let Some(ViewHolder(ptr)) = *vg {
                        ptr as *mut Object
                    } else {
                        let host = CString::new("Hadron").unwrap();
                        let created = create_fn(host.as_ptr()) as *mut Object;
                        if created.is_null() {
                            return;
                        }
                        *vg = Some(ViewHolder(created as usize));
                        created
                    }
                };

                let superview: *mut Object = msg_send![view, superview];
                if superview != content {
                    let _: () = msg_send![view, removeFromSuperview];
                    // NSWindowAbove = 1
                    let _: () = msg_send![content, addSubview: view positioned: 1isize relativeTo: std::ptr::null::<Object>()];
                }

                if width > 1.0 && height > 1.0 {
                    let bounds: NsRect = msg_send![content, bounds];
                    let flipped: BOOL = msg_send![content, isFlipped];
                    let cocoa_y = if flipped == YES {
                        y
                    } else {
                        (bounds.size.h - (y + height)).max(0.0)
                    };
                    let rect = NsRect {
                        origin: NsPoint { x, y: cocoa_y },
                        size: NsSize { w: width, h: height },
                    };
                    let _: () = msg_send![view, setTranslatesAutoresizingMaskIntoConstraints: YES];
                    let _: () = msg_send![view, setFrame: rect];
                    let _: () = msg_send![view, setWantsLayer: YES];
                    let layer: *mut Object = msg_send![view, layer];
                    if !layer.is_null() {
                        let _: () = msg_send![layer, setCornerRadius: corner_radius];
                        let _: () = msg_send![layer, setMasksToBounds: YES];
                    }
                    let _: () = msg_send![view, layoutSubtreeIfNeeded];
                }

                if let Some(visible) = show {
                    if visible {
                        let _: () = msg_send![view, setHidden: NO];
                        set_active_fn(true);
                        let subviews: *mut Object = msg_send![view, subviews];
                        let count: usize = if subviews.is_null() { 0 } else { msg_send![subviews, count] };
                        let first: *mut Object = if count > 0 {
                            msg_send![subviews, objectAtIndex: 0usize]
                        } else {
                            view
                        };
                        let _: BOOL = msg_send![ns_window, makeFirstResponder: first];
                    } else {
                        let responder: *mut Object = msg_send![ns_window, firstResponder];
                        if !responder.is_null() {
                            if let Some(nsv_cls) = Class::get("NSView") {
                                let is_view: BOOL = msg_send![responder, isKindOfClass: nsv_cls];
                                if is_view == YES {
                                    let is_desc: BOOL = msg_send![responder, isDescendantOf: view];
                                    if is_desc == YES {
                                        let _: BOOL = msg_send![ns_window, makeFirstResponder: std::ptr::null::<Object>()];
                                    }
                                }
                            }
                        }
                        let _: () = msg_send![view, setHidden: YES];
                        set_active_fn(false);
                    }
                }
            }
        })
        .map_err(|e| e.to_string())
    }

    pub fn show(
        app: &AppHandle,
        x: f64,
        y: f64,
        width: f64,
        height: f64,
        corner_radius: f64,
        vault_path: Option<String>,
    ) -> Result<(), String> {
        apply_frame_and_visibility(app, x, y, width, height, corner_radius, Some(true))?;
        if let Some(v) = vault_path.filter(|s| !s.trim().is_empty()) {
            let _ = app.run_on_main_thread(move || set_vault(&v));
        }
        Ok(())
    }

    pub fn set_bounds(
        app: &AppHandle,
        x: f64,
        y: f64,
        width: f64,
        height: f64,
        corner_radius: f64,
    ) -> Result<(), String> {
        if API.lock().map(|g| g.is_none()).unwrap_or(true) {
            return Ok(());
        }
        apply_frame_and_visibility(app, x, y, width, height, corner_radius, None)
    }

    pub fn hide(app: &AppHandle) -> Result<(), String> {
        if VIEW.lock().map(|g| g.is_none()).unwrap_or(true) {
            return Ok(());
        }
        apply_frame_and_visibility(app, 0.0, 0.0, 0.0, 0.0, 0.0, Some(false))
    }

    pub fn set_vault(path: &str) {
        let Ok(guard) = API.lock() else { return };
        let Some(api) = guard.as_ref() else { return };
        if let Ok(c) = CString::new(path) {
            unsafe { (api.set_vault)(c.as_ptr()) };
        }
    }

    pub fn open_page(app: &AppHandle, page_path: &str) -> Result<(), String> {
        register_app(app);
        ensure_loaded()?;
        let path_owned = page_path.to_string();
        let app_c = app.clone();
        app_c
            .run_on_main_thread(move || {
                let Ok(guard) = API.lock() else { return };
                let Some(api) = guard.as_ref() else { return };
                if let Ok(c) = CString::new(path_owned) {
                    unsafe { (api.open)(c.as_ptr()) };
                }
            })
            .map_err(|e| e.to_string())
    }

    pub fn open_link(app: &AppHandle, page_id: &str, x: f64, y: f64, width: f64, height: f64) -> Result<(), String> {
        register_app(app);
        ensure_loaded()?;
        let id_owned = page_id.to_string();
        app.run_on_main_thread(move || {
            let Ok(guard) = API.lock() else { return };
            let Some(api) = guard.as_ref() else { return };
            if let Ok(c) = CString::new(id_owned) {
                unsafe { (api.open_link)(c.as_ptr(), x, y, width, height) };
            }
        })
        .map_err(|e| e.to_string())
    }

    pub fn perform(app: &AppHandle, action: &str) -> Result<bool, String> {
        register_app(app);
        ensure_loaded()?;
        let act = action.to_string();
        let (tx, rx) = std::sync::mpsc::channel();
        app.run_on_main_thread(move || {
            let ok = (|| {
                let guard = API.lock().ok()?;
                let api = guard.as_ref()?;
                let c = CString::new(act).ok()?;
                Some(unsafe { (api.perform)(c.as_ptr()) })
            })()
            .unwrap_or(false);
            let _ = tx.send(ok);
        })
        .map_err(|e| e.to_string())?;
        Ok(rx.recv().unwrap_or(false))
    }

    pub fn search_native(query: &str) -> Option<Vec<ScribeSearchHit>> {
        let guard = API.lock().ok()?;
        let api = guard.as_ref()?;
        let c = CString::new(query).ok()?;
        unsafe {
            let ptr = (api.search)(c.as_ptr());
            if ptr.is_null() {
                return None;
            }
            let raw = CStr::from_ptr(ptr).to_string_lossy().into_owned();
            (api.free)(ptr);
            serde_json::from_str::<Vec<ScribeSearchHit>>(&raw).ok()
        }
    }

    pub fn native_link_index() -> Option<Vec<ScribeLinkPage>> {
        let guard = API.lock().ok()?;
        let api = guard.as_ref()?;
        unsafe {
            let ptr = (api.link_index)();
            if ptr.is_null() {
                return None;
            }
            let raw = CStr::from_ptr(ptr).to_string_lossy().into_owned();
            (api.free)(ptr);
            serde_json::from_str::<Vec<ScribeLinkPage>>(&raw).ok()
        }
    }
}

#[tauri::command]
pub fn scribe_status() -> ScribeStatus {
    #[cfg(target_os = "macos")]
    {
        mac::status()
    }
    #[cfg(not(target_os = "macos"))]
    {
        ScribeStatus {
            available: false,
            native_loaded: false,
            root: notebooks_root().to_string_lossy().into_owned(),
            dylib_path: None,
            detail: "Showing Scribe notebook reader (native SwiftUI Scribe canvas is macOS-only)".into(),
        }
    }
}

#[tauri::command]
pub fn scribe_show(
    app: AppHandle,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    corner_radius: f64,
    vault_path: Option<String>,
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        mac::show(&app, x, y, width, height, corner_radius, vault_path)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, x, y, width, height, corner_radius, vault_path);
        Err("Native Scribe view requires macOS".into())
    }
}

#[tauri::command]
pub fn scribe_set_bounds(
    app: AppHandle,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    corner_radius: f64,
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        mac::set_bounds(&app, x, y, width, height, corner_radius)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, x, y, width, height, corner_radius);
        Ok(())
    }
}

#[tauri::command]
pub fn scribe_hide(app: AppHandle) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        mac::hide(&app)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        Ok(())
    }
}

#[tauri::command]
pub async fn scribe_search(query: String) -> Vec<ScribeSearchHit> {
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(target_os = "macos")]
        if let Some(hits) = mac::search_native(&query) {
            if !hits.is_empty() {
                return hits;
            }
        }
        search_notebooks_disk(&notebooks_root(), &query)
    })
    .await
    .unwrap_or_default()
}

#[tauri::command]
pub fn scribe_open_page(app: AppHandle, path: String) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        mac::open_page(&app, &path)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, path);
        Ok(())
    }
}

#[tauri::command]
pub fn scribe_open_link(
    app: AppHandle,
    page_id: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        mac::open_link(&app, &page_id, x, y, width, height)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, page_id, x, y, width, height);
        Ok(())
    }
}

#[tauri::command]
pub async fn scribe_list_notebooks() -> Vec<ScribeNotebookSummary> {
    tauri::async_runtime::spawn_blocking(|| scan_notebooks(&notebooks_root()))
        .await
        .unwrap_or_default()
}

pub fn read_page_preview_sync(path: &str) -> Result<ScribePagePreview, String> {
    let p = PathBuf::from(path);
    if !p.is_file() {
        return Err("Scribe page file not found".into());
    }
    let section = p
        .parent()
        .and_then(|s| s.file_name())
        .and_then(|s| s.to_str())
        .unwrap_or("Section")
        .to_string();
    let notebook = p
        .parent()
        .and_then(|s| s.parent())
        .and_then(|s| s.file_name())
        .and_then(|s| s.to_str())
        .unwrap_or("Notebook")
        .to_string();
    let (summary, blocks, stroke_count, image_count) =
        parse_scribe_page(&p, &notebook, &section).ok_or("Failed to parse Scribe page JSON")?;
    Ok(ScribePagePreview {
        id: summary.id,
        title: summary.title,
        path: summary.path,
        notebook,
        section,
        blocks,
        stroke_count,
        image_count,
        links: summary.links,
    })
}

#[tauri::command]
pub async fn scribe_read_page_preview(path: String) -> Result<ScribePagePreview, String> {
    tauri::async_runtime::spawn_blocking(move || read_page_preview_sync(&path))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn scribe_perform(app: AppHandle, action: String) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(target_os = "macos")]
        {
            mac::perform(&app, &action)
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = (app, action);
            Ok(false)
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scans_and_searches_synthetic_scribe_notebooks() {
        let dir = std::env::temp_dir().join(format!("flux-scribe-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let sec = dir.join("Physics 101").join("Waves");
        fs::create_dir_all(&sec).unwrap();
        fs::write(dir.join("Physics 101").join("notebook.json"), "{}").unwrap();
        fs::write(sec.join("section.json"), "{}").unwrap();
        let page_path = sec.join("Harmonic Motion.json");
        fs::write(
            &page_path,
            serde_json::json!({
                "id": "pg-harm-1",
                "title": "Harmonic Motion",
                "textBoxes": [
                    { "text": "F = -kx\nSee [[Spring Notes]] for derivation." }
                ],
                "strokes": [
                    { "points": [[0, 0], [10, 10]] },
                    { "points": [[12, 12], [20, 20]] }
                ]
            })
            .to_string(),
        )
        .unwrap();

        let notebooks = scan_notebooks(&dir);
        assert_eq!(notebooks.len(), 1);
        assert_eq!(notebooks[0].name, "Physics 101");
        assert_eq!(notebooks[0].sections[0].pages[0].title, "Harmonic Motion");
        assert_eq!(notebooks[0].sections[0].pages[0].links, vec!["Spring Notes"]);

        let hits = search_notebooks_disk(&dir, "derivation");
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, "pg-harm-1");

        let preview = read_page_preview_sync(&page_path.to_string_lossy()).unwrap();
        assert_eq!(preview.stroke_count, 2);
        assert_eq!(preview.links, vec!["Spring Notes"]);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn extracts_workspace_from_settings_json() {
        let base = std::env::temp_dir().join(format!("flux-scribe-cfg-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let root = base.join("Scribe Notebooks");
        fs::create_dir_all(&root).unwrap();

        let json = serde_json::json!({
            "workspaceRoot": root.to_string_lossy(),
            "darkMode": true
        })
        .to_string();
        assert_eq!(extract_workspace_from_settings_json(&json, &base), Some(root.clone()));

        let rel_json = serde_json::json!({
            "workspaceRoot": "~/Scribe Notebooks"
        })
        .to_string();
        assert_eq!(extract_workspace_from_settings_json(&rel_json, &base), Some(root.clone()));

        let _ = fs::remove_dir_all(&base);
    }
}
