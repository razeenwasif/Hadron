//! Download manager (BACKLOG #34). Intercepts the engine's download-start
//! hook, tracks each download's progress + state, and exposes a list +
//! controls (cancel / pause / resume / open / reveal) to the chrome's
//! downloads popover.
//!
//! **Windows:** WebView2 `DownloadStarting` COM events behind `#[cfg(windows)]`.
//! **Linux:** WebKitGTK's `download-started` signal behind
//! `#[cfg(target_os = "linux")]` — same model, same `flux://download-updated`
//! event; pause/resume are Windows-only (WebKitGTK's API has no pause).
//!
//! Live download handles are UI-thread objects on both engines, so they're
//! held in UI-thread `thread_local`s and controlled via `run_on_main_thread`;
//! the cross-platform `DownloadState` (the serializable model) is what the
//! rest of Flux sees.

use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use parking_lot::Mutex;
use serde::Serialize;
use tauri::webview::Webview;
use tauri::{AppHandle, State};

#[derive(Clone, Serialize, specta::Type)]
pub struct DownloadItem {
    pub id: u64,
    pub url: String,
    pub filename: String,
    pub path: String,
    pub received: u64,
    /// 0 when the server didn't report a length.
    pub total: u64,
    /// "in_progress" | "paused" | "completed" | "interrupted"
    pub state: String,
    pub started_ms: u64,
    /// Security inspection verdict after completion: "warn" | "danger".
    pub risk: Option<String>,
    /// Human-readable findings explaining `risk`.
    pub risk_reasons: Vec<String>,
}

#[derive(Default)]
pub struct DownloadState {
    items: Mutex<Vec<DownloadItem>>,
    next_id: AtomicU64,
    /// When the interface last heard about each download (see `update`).
    told: Mutex<std::collections::HashMap<u64, std::time::Instant>>,
}

/// How often a running download's progress reaches the interface. The engine
/// reports every network chunk, hundreds a second on a fast link, and each one
/// was an event and a re-render of the downloads list.
const PROGRESS_EVERY: std::time::Duration = std::time::Duration::from_millis(250);

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

impl DownloadState {
    pub fn new() -> Self {
        Self::default()
    }

    /// Register a starting download; returns its id.
    pub fn add(&self, url: String, filename: String, path: String, total: u64) -> u64 {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed) + 1;
        self.items.lock().push(DownloadItem {
            id,
            url,
            filename,
            path,
            received: 0,
            total,
            state: "in_progress".into(),
            started_ms: now_ms(),
            risk: None,
            risk_reasons: Vec::new(),
        });
        id
    }

    pub fn set_risk(&self, id: u64, risk: Option<String>, reasons: Vec<String>) {
        if let Some(it) = self.items.lock().iter_mut().find(|i| i.id == id) {
            it.risk = risk;
            it.risk_reasons = reasons;
        }
    }

    pub fn risk_info(&self, id: u64) -> Option<(String, Option<String>, Vec<String>)> {
        self.items
            .lock()
            .iter()
            .find(|i| i.id == id)
            .map(|i| (i.path.clone(), i.risk.clone(), i.risk_reasons.clone()))
    }

    /// Record a download's progress; true when the interface should hear of
    /// it: its state changed, or [`PROGRESS_EVERY`] has passed since it last did.
    pub fn update(&self, id: u64, received: u64, total: u64, state: &str) -> bool {
        let (completed_target, notify) = {
            let mut items = self.items.lock();
            let Some(it) = items.iter_mut().find(|i| i.id == id) else {
                return false;
            };
            it.received = received;
            if total > 0 {
                it.total = total;
            }
            let changed = it.state != state;
            let completed_target = if changed && state == "completed" {
                Some((it.path.clone(), it.filename.clone()))
            } else {
                None
            };
            it.state = state.to_string();
            let mut told = self.told.lock();
            let now = std::time::Instant::now();
            let due = told
                .get(&id)
                .is_none_or(|at| now.duration_since(*at) >= PROGRESS_EVERY);
            if changed || due {
                told.insert(id, now);
            }
            (completed_target, changed || due)
        };
        if let Some((path, filename)) = completed_target {
            let p = Path::new(&path);
            apply_quarantine(p);
            let (risk, reasons) = inspect_download(p, &filename);
            if risk.is_some() || !reasons.is_empty() {
                self.set_risk(id, risk, reasons);
            }
        }
        notify
    }

    /// Resolve a finished download callback (e.g. macOS WKDownload) back to its
    /// tracked [`DownloadItem`], update received/total bytes from disk, run
    /// quarantine + Download Guard, and return its id.
    pub fn finish_by_path_or_url(
        &self,
        path: Option<&Path>,
        url: &str,
        success: bool,
    ) -> Option<u64> {
        let target_path = path.map(|p| p.to_string_lossy().into_owned());
        let match_row = {
            let items = self.items.lock();
            items
                .iter()
                .rev()
                .find(|i| {
                    i.state == "in_progress"
                        && (target_path.as_deref().is_some_and(|tp| i.path == tp) || i.url == url)
                })
                .map(|i| (i.id, i.path.clone()))
        };
        let (id, saved_path) = match_row?;
        let final_path = target_path.as_deref().unwrap_or(saved_path.as_str());
        let bytes = std::fs::metadata(final_path).map(|m| m.len()).unwrap_or(0);
        let state = if success { "completed" } else { "interrupted" };
        self.update(id, bytes, bytes, state);
        Some(id)
    }

    /// Newest first.
    pub fn list(&self) -> Vec<DownloadItem> {
        let mut v = self.items.lock().clone();
        // Newest first; tie-break by id (monotonic) so same-ms starts are stable.
        v.sort_unstable_by(|a, b| b.started_ms.cmp(&a.started_ms).then(b.id.cmp(&a.id)));
        v
    }

    pub fn path_of(&self, id: u64) -> Option<String> {
        self.items
            .lock()
            .iter()
            .find(|i| i.id == id)
            .map(|i| i.path.clone())
    }

    /// Drop everything that's no longer running.
    pub fn clear_finished(&self) {
        let mut items = self.items.lock();
        items.retain(|i| i.state == "in_progress" || i.state == "paused");
        self.told
            .lock()
            .retain(|id, _| items.iter().any(|i| i.id == *id));
    }
}

/// Install the download interceptor on a freshly-created tab webview.
pub fn install(app: &AppHandle, webview: &Webview) {
    #[cfg(windows)]
    win::install(app.clone(), webview);
    #[cfg(target_os = "linux")]
    gtk::install(app.clone(), webview);
    #[cfg(not(any(windows, target_os = "linux")))]
    {
        let _ = (app, webview);
    }
}

// ─── commands ────────────────────────────────────────────────────────────────

#[tauri::command]
pub fn downloads_list(state: State<'_, DownloadState>) -> Vec<DownloadItem> {
    state.list()
}

#[tauri::command]
pub fn downloads_clear(state: State<'_, DownloadState>) {
    state.clear_finished();
}

// `open::that` waits for the launcher to exit (xdg-open runs the app in the
// foreground on many window managers), so never on the main thread, same as
// `files::fs_open`.
#[tauri::command]
pub async fn download_open(
    state: State<'_, DownloadState>,
    id: u64,
    force: Option<bool>,
) -> Result<(), String> {
    let (path, risk, reasons) = state.risk_info(id).ok_or("no such download")?;
    if risk.as_deref() == Some("danger") && !force.unwrap_or(false) {
        return Err(format!("blocked dangerous download: {}", reasons.join("; ")));
    }
    tauri::async_runtime::spawn_blocking(move || open::that(&path).map_err(|e| e.to_string()))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn download_inspect(
    state: State<'_, DownloadState>,
    id: u64,
) -> Result<DownloadItem, String> {
    let (path, filename) = state
        .items
        .lock()
        .iter()
        .find(|i| i.id == id)
        .map(|i| (i.path.clone(), i.filename.clone()))
        .ok_or("no such download")?;
    let (risk, reasons) = tauri::async_runtime::spawn_blocking(move || {
        inspect_download(Path::new(&path), &filename)
    })
    .await
    .map_err(|e| e.to_string())?;
    state.set_risk(id, risk, reasons);
    state
        .items
        .lock()
        .iter()
        .find(|i| i.id == id)
        .cloned()
        .ok_or_else(|| "no such download".into())
}

// ─── pure-Rust Download Guard + macOS quarantine (Sprint 3) ──────────────────

const EXEC_EXTS: &[&str] = &[
    ".command", ".app", ".pkg", ".dmg", ".exe", ".bat", ".cmd", ".ps1", ".vbs", ".scr", ".msi",
    ".sh", ".jar", ".py", ".rb",
];
const DECOY_EXTS: &[&str] = &[
    ".pdf", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx", ".png", ".jpg", ".jpeg", ".gif",
    ".txt", ".csv", ".mp3", ".mp4", ".zip",
];

fn has_bidi_override(name: &str) -> bool {
    name.chars().any(|c| {
        matches!(
            c,
            '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}'
        )
    })
}

fn has_double_ext_spoof(name: &str) -> bool {
    let lower = name.trim_end_matches('.').to_ascii_lowercase();
    let Some(ext) = EXEC_EXTS.iter().find(|e| lower.ends_with(**e)) else {
        return false;
    };
    let stem = &lower[..lower.len() - ext.len()];
    DECOY_EXTS.iter().any(|d| stem.ends_with(*d))
}

fn is_standalone_exec(name: &str) -> bool {
    let lower = name.trim_end_matches('.').to_ascii_lowercase();
    matches!(
        EXEC_EXTS.iter().find(|e| lower.ends_with(**e)),
        Some(ext) if !matches!(*ext, ".py" | ".rb")
    )
}

fn has_path_traversal(entry_name: &str) -> bool {
    let norm = entry_name.replace('\\', "/");
    norm.starts_with('/')
        || norm == ".."
        || norm.starts_with("../")
        || norm.contains("/../")
        || norm.ends_with("/..")
}

/// Inspect a downloaded filename and archive headers (without decompressing) for
/// spoofing, traversal, and zip-bomb indicators.
pub fn inspect_download(path: &Path, filename: &str) -> (Option<String>, Vec<String>) {
    let mut danger = false;
    let mut warn = false;
    let mut reasons = Vec::new();

    if has_bidi_override(filename) {
        danger = true;
        reasons.push("Filename uses Unicode bidirectional override characters to spoof its type".into());
    }
    if has_double_ext_spoof(filename) {
        danger = true;
        reasons.push(format!("Suspicious double extension in \"{filename}\""));
    } else if is_standalone_exec(filename) {
        warn = true;
        reasons.push(format!("Executable or installer package: \"{filename}\""));
    }

    let lower = filename.to_ascii_lowercase();
    if path.is_file() {
        if lower.ends_with(".zip") {
            inspect_zip(path, &mut danger, &mut warn, &mut reasons);
        } else if lower.ends_with(".tar") {
            inspect_tar(path, &mut danger, &mut warn, &mut reasons);
        }
    }

    let level = if danger {
        Some("danger".to_string())
    } else if warn {
        Some("warn".to_string())
    } else {
        None
    };
    (level, reasons)
}

fn inspect_zip(path: &Path, danger: &mut bool, warn: &mut bool, reasons: &mut Vec<String>) {
    let Ok(mut f) = std::fs::File::open(path) else {
        return;
    };
    let Ok(file_len) = f.metadata().map(|m| m.len()) else {
        return;
    };
    if file_len < 22 {
        return;
    }
    let tail_len = file_len.min(65_557) as usize;
    if f.seek(SeekFrom::Start(file_len - tail_len as u64)).is_err() {
        return;
    }
    let mut tail = vec![0u8; tail_len];
    if f.read_exact(&mut tail).is_err() {
        return;
    }
    let Some(eocd_pos) = (0..=tail.len().saturating_sub(22))
        .rev()
        .find(|&i| tail[i..i + 4] == [0x50, 0x4b, 0x05, 0x06])
    else {
        return;
    };

    let entries = u16::from_le_bytes([tail[eocd_pos + 10], tail[eocd_pos + 11]]);
    let cd_size = u32::from_le_bytes([
        tail[eocd_pos + 12],
        tail[eocd_pos + 13],
        tail[eocd_pos + 14],
        tail[eocd_pos + 15],
    ]) as u64;
    let cd_offset = u32::from_le_bytes([
        tail[eocd_pos + 16],
        tail[eocd_pos + 17],
        tail[eocd_pos + 18],
        tail[eocd_pos + 19],
    ]) as u64;

    if entries > 10_000 {
        *danger = true;
        reasons.push(format!("ZIP contains excessive entries ({entries})"));
    }
    if cd_offset >= file_len || cd_size == 0 {
        return;
    }
    let read_len = cd_size.min(file_len - cd_offset).min(16 * 1024 * 1024) as usize;
    if f.seek(SeekFrom::Start(cd_offset)).is_err() {
        return;
    }
    let mut cd = vec![0u8; read_len];
    if f.read_exact(&mut cd).is_err() {
        return;
    }

    let mut pos = 0usize;
    let mut parsed = 0usize;
    let mut total_uncomp: u64 = 0;
    let mut total_comp: u64 = 0;
    let mut flagged_traversal = false;
    let mut flagged_inner_exec = false;

    while pos + 46 <= cd.len() && cd[pos..pos + 4] == [0x50, 0x4b, 0x01, 0x02] {
        let comp = u32::from_le_bytes([cd[pos + 20], cd[pos + 21], cd[pos + 22], cd[pos + 23]]) as u64;
        let uncomp = u32::from_le_bytes([cd[pos + 24], cd[pos + 25], cd[pos + 26], cd[pos + 27]]) as u64;
        let nlen = u16::from_le_bytes([cd[pos + 28], cd[pos + 29]]) as usize;
        let xlen = u16::from_le_bytes([cd[pos + 30], cd[pos + 31]]) as usize;
        let clen = u16::from_le_bytes([cd[pos + 32], cd[pos + 33]]) as usize;
        let name_end = (pos + 46 + nlen).min(cd.len());
        let name = String::from_utf8_lossy(&cd[pos + 46..name_end]);

        if !flagged_traversal && has_path_traversal(&name) {
            *danger = true;
            flagged_traversal = true;
            reasons.push(format!("ZIP contains unsafe path-traversal entry: \"{name}\""));
        }
        if has_bidi_override(&name) || has_double_ext_spoof(&name) {
            *danger = true;
            reasons.push(format!("ZIP contains deceptive filename: \"{name}\""));
        } else if !flagged_inner_exec && is_standalone_exec(&name) {
            *warn = true;
            flagged_inner_exec = true;
            reasons.push(format!("ZIP bundles executable entry: \"{name}\""));
        }

        total_comp = total_comp.saturating_add(comp);
        total_uncomp = total_uncomp.saturating_add(uncomp);
        parsed += 1;
        if parsed > 10_000 {
            *danger = true;
            reasons.push("ZIP Central Directory exceeds 10,000 entries".into());
            break;
        }
        let next = pos + 46 + nlen + xlen + clen;
        if next <= pos || next > cd.len() {
            break;
        }
        pos = next;
    }

    if total_uncomp > 512 * 1024 * 1024 && total_uncomp / total_comp.max(1) >= 100 {
        *danger = true;
        reasons.push(format!(
            "Potential zip bomb: {:.1} MiB declared uncompressed across high compression ratio",
            total_uncomp as f64 / (1024.0 * 1024.0)
        ));
    }
}

fn inspect_tar(path: &Path, danger: &mut bool, warn: &mut bool, reasons: &mut Vec<String>) {
    let Ok(mut f) = std::fs::File::open(path) else {
        return;
    };
    let mut hdr = [0u8; 512];
    for _ in 0..4096 {
        if f.read_exact(&mut hdr).is_err() {
            break;
        }
        if hdr.iter().all(|&b| b == 0) {
            break;
        }
        let name_end = hdr[..100].iter().position(|&b| b == 0).unwrap_or(100);
        let name = String::from_utf8_lossy(&hdr[..name_end]);
        let prefix = if &hdr[257..262] == b"ustar" {
            let pe = hdr[345..500].iter().position(|&b| b == 0).unwrap_or(155);
            String::from_utf8_lossy(&hdr[345..345 + pe])
        } else {
            std::borrow::Cow::Borrowed("")
        };
        let full = if prefix.is_empty() {
            name.into_owned()
        } else {
            format!("{prefix}/{name}")
        };
        if has_path_traversal(&full) {
            *danger = true;
            reasons.push(format!("TAR contains unsafe path-traversal entry: \"{full}\""));
            break;
        }
        if has_bidi_override(&full) || has_double_ext_spoof(&full) {
            *danger = true;
            reasons.push(format!("TAR contains deceptive filename: \"{full}\""));
        } else if is_standalone_exec(&full) {
            *warn = true;
            reasons.push(format!("TAR bundles executable entry: \"{full}\""));
        }

        let size_end = hdr[124..136].iter().position(|&b| b == 0).unwrap_or(12);
        let size_str = String::from_utf8_lossy(&hdr[124..124 + size_end]);
        let size = u64::from_str_radix(size_str.trim(), 8).unwrap_or(0);
        let blocks = size.div_ceil(512);
        if blocks > 0 && f.seek(SeekFrom::Current((blocks * 512) as i64)).is_err() {
            break;
        }
    }
}

/// Sanitize a proposed download filename and return a non-colliding destination
/// path under `dir` (`name.ext`, `name (1).ext`, ...).
pub fn unique_download_path(dir: &Path, raw_name: &str) -> PathBuf {
    let base: String = raw_name
        .split(['/', '\\'])
        .next_back()
        .unwrap_or("")
        .chars()
        .filter(|c| !c.is_control() && *c != '\0')
        .collect();
    let clean = if base.trim().is_empty() || base == "." || base == ".." {
        "download".to_string()
    } else {
        base
    };
    let first = dir.join(&clean);
    if !first.exists() {
        return first;
    }
    let stem = Path::new(&clean)
        .file_stem()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("download");
    let ext = Path::new(&clean)
        .extension()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty());
    for n in 1..10_000 {
        let cand_name = match ext {
            Some(e) => format!("{stem} ({n}).{e}"),
            None => format!("{stem} ({n})"),
        };
        let p = dir.join(cand_name);
        if !p.exists() {
            return p;
        }
    }
    first
}

/// Tag completed downloads on macOS with `com.apple.quarantine` (`Hadron`).
fn apply_quarantine(path: &Path) {
    #[cfg(target_os = "macos")]
    {
        let p = path.to_path_buf();
        if !p.exists() {
            return;
        }
        let ts = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let val = format!("0083;{ts:08x};Hadron;");
        std::thread::spawn(move || {
            let _ = std::process::Command::new("/usr/bin/xattr")
                .args(["-w", "com.apple.quarantine", &val])
                .arg(&p)
                .status();
        });
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = path;
    }
}

#[tauri::command]
pub async fn download_reveal(state: State<'_, DownloadState>, id: u64) -> Result<(), String> {
    let path = state.path_of(id).ok_or("no such download")?;
    let parent = std::path::Path::new(&path)
        .parent()
        .ok_or("no parent folder")?
        .to_path_buf();
    tauri::async_runtime::spawn_blocking(move || open::that(&parent).map_err(|e| e.to_string()))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn download_cancel(app: AppHandle, id: u64) {
    #[cfg(windows)]
    win::control(&app, id, Action::Cancel);
    #[cfg(target_os = "linux")]
    gtk::cancel(&app, id);
    #[cfg(not(any(windows, target_os = "linux")))]
    {
        let _ = (app, id);
    }
}

#[tauri::command]
pub fn download_pause(app: AppHandle, id: u64) {
    #[cfg(windows)]
    win::control(&app, id, Action::Pause);
    #[cfg(not(windows))]
    {
        let _ = (app, id);
    }
}

#[tauri::command]
pub fn download_resume(app: AppHandle, id: u64) {
    #[cfg(windows)]
    win::control(&app, id, Action::Resume);
    #[cfg(not(windows))]
    {
        let _ = (app, id);
    }
}

#[cfg(windows)]
#[derive(Clone, Copy)]
enum Action {
    Cancel,
    Pause,
    Resume,
}

#[cfg(target_os = "linux")]
mod gtk {
    //! WebKitGTK `download-started` hook (#34 follow-up). The signal lives on
    //! the `WebKitWebContext`, which webviews share — so it's connected once
    //! per context (pointer-keyed set) and covers every tab using it. On
    //! `decide-destination` the download routes to the OS Downloads dir with a
    //! numbered dedup, matching wry's convention of passing a plain path to
    //! `set_destination`. Progress / finished / failed update the shared
    //! `DownloadState` and emit `flux://download-updated`, mirroring the
    //! Windows path. All of it runs on the GTK main thread (signals + the
    //! `run_on_main_thread`-marshalled cancel), so the registries are plain
    //! `thread_local`s. WebKitGTK has no pause/resume — those stay no-ops.

    use std::cell::RefCell;
    use std::collections::{HashMap, HashSet};
    use std::path::PathBuf;

    use glib::object::ObjectType as _;
    use tauri::webview::Webview;
    use tauri::{AppHandle, Emitter, Manager};
    use webkit2gtk::{
        Download, DownloadExt, URIRequestExt, URIResponseExt, WebContextExt, WebViewExt,
    };

    use super::DownloadState;

    thread_local! {
        /// Contexts whose `download-started` is already hooked (ptr-keyed).
        static HOOKED: RefCell<HashSet<usize>> = RefCell::new(HashSet::new());
        /// Live downloads by Flux id, for cancel. Removed on finish/fail.
        static OPS: RefCell<HashMap<u64, Download>> = RefCell::new(HashMap::new());
    }

    pub fn install(app: AppHandle, webview: &Webview) {
        let _ = webview.with_webview(move |platform| {
            let wv = platform.inner();
            let Some(ctx) = wv.context() else { return };
            let key = ctx.as_ptr() as usize;
            if !HOOKED.with(|h| h.borrow_mut().insert(key)) {
                return; // this context is already wired (shared across tabs)
            }
            ctx.connect_download_started(move |_ctx, dl| on_started(&app, dl));
            tracing::info!(target: "flux::downloads", "WebKitGTK download hook installed");
        });
    }

    /// Where downloads land: the OS Downloads dir, app-data fallback.
    fn download_dir(app: &AppHandle) -> PathBuf {
        app.path()
            .download_dir()
            .or_else(|_| app.path().app_data_dir().map(|d| d.join("downloads")))
            .unwrap_or_else(|_| PathBuf::from("."))
    }

    /// Keep a suggested filename to one safe path component.
    fn sanitize(name: &str) -> String {
        let base = name.rsplit(['/', '\\']).next().unwrap_or(name).trim();
        if base.is_empty() {
            "download".into()
        } else {
            base.to_string()
        }
    }

    /// `name.ext` → first free of `name.ext`, `name (1).ext`, `name (2).ext`…
    fn dedup(dir: &std::path::Path, name: &str) -> PathBuf {
        let candidate = dir.join(name);
        if !candidate.exists() {
            return candidate;
        }
        let (stem, ext) = match name.rsplit_once('.') {
            Some((s, e)) if !s.is_empty() => (s.to_string(), format!(".{e}")),
            _ => (name.to_string(), String::new()),
        };
        for n in 1..10_000 {
            let p = dir.join(format!("{stem} ({n}){ext}"));
            if !p.exists() {
                return p;
            }
        }
        candidate
    }

    fn on_started(app: &AppHandle, dl: &Download) {
        let url = dl
            .request()
            .and_then(|r| r.uri())
            .map(|u| u.to_string())
            .unwrap_or_default();
        // Register on decide-destination — that's when the filename is known.
        // id slot shared between the closures below; set exactly once.
        let id_slot = std::rc::Rc::new(std::cell::Cell::new(0u64));

        let app_d = app.clone();
        let url_d = url.clone();
        let id_a = id_slot.clone();
        dl.connect_decide_destination(move |dl, suggested| {
            let dir = download_dir(&app_d);
            let _ = std::fs::create_dir_all(&dir);
            let path = dedup(&dir, &sanitize(suggested));
            dl.set_destination(&path.to_string_lossy());
            if let Some(state) = app_d.try_state::<DownloadState>() {
                let total = dl.response().map(|r| r.content_length()).unwrap_or(0);
                let filename = path
                    .file_name()
                    .map(|s| s.to_string_lossy().into_owned())
                    .unwrap_or_default();
                let id = state.add(
                    url_d.clone(),
                    filename,
                    path.to_string_lossy().into_owned(),
                    total,
                );
                id_a.set(id);
                OPS.with(|m| m.borrow_mut().insert(id, dl.clone()));
                let _ = app_d.emit("flux://download-updated", id);
            }
            true // destination handled — don't run the engine default
        });

        let app_p = app.clone();
        let id_b = id_slot.clone();
        dl.connect_received_data(move |dl, _len| {
            let id = id_b.get();
            if id == 0 {
                return;
            }
            if let Some(state) = app_p.try_state::<DownloadState>() {
                let total = dl.response().map(|r| r.content_length()).unwrap_or(0);
                if state.update(id, dl.received_data_length(), total, "in_progress") {
                    let _ = app_p.emit("flux://download-updated", id);
                }
            }
        });

        // `failed` always precedes `finished` on error/cancel — flag it so the
        // finished handler doesn't overwrite "interrupted" with "completed".
        let failed = std::rc::Rc::new(std::cell::Cell::new(false));
        let app_f = app.clone();
        let id_c = id_slot.clone();
        let failed_f = failed.clone();
        dl.connect_failed(move |_dl, _err| {
            failed_f.set(true);
            let id = id_c.get();
            if id == 0 {
                return;
            }
            if let Some(state) = app_f.try_state::<DownloadState>() {
                state.update(id, 0, 0, "interrupted");
            }
            OPS.with(|m| {
                m.borrow_mut().remove(&id);
            });
            let _ = app_f.emit("flux://download-updated", id);
        });

        let app_e = app.clone();
        let id_d = id_slot;
        dl.connect_finished(move |dl| {
            let id = id_d.get();
            if id == 0 {
                return;
            }
            if !failed.get() {
                if let Some(state) = app_e.try_state::<DownloadState>() {
                    let got = dl.received_data_length();
                    state.update(id, got, got, "completed");
                }
            }
            OPS.with(|m| {
                m.borrow_mut().remove(&id);
            });
            let _ = app_e.emit("flux://download-updated", id);
        });
    }

    /// Cancel a live download from a command thread, marshalled to the UI thread.
    pub fn cancel(app: &AppHandle, id: u64) {
        let _ = app.run_on_main_thread(move || {
            OPS.with(|m| {
                if let Some(dl) = m.borrow().get(&id) {
                    dl.cancel();
                }
            });
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn state_tracks_and_clears() {
        let s = DownloadState::new();
        let a = s.add(
            "https://x/a.zip".into(),
            "a.zip".into(),
            "/d/a.zip".into(),
            100,
        );
        let b = s.add(
            "https://x/b.bin".into(),
            "b.bin".into(),
            "/d/b.bin".into(),
            0,
        );
        assert_ne!(a, b);

        assert!(s.update(a, 100, 100, "completed"));
        assert!(s.update(b, 50, 0, "in_progress"), "first word of it");
        assert!(!s.update(b, 60, 0, "in_progress"), "the next chunk waits");
        assert!(s.update(b, 70, 0, "paused"), "a new state doesn't");
        s.update(b, 50, 0, "in_progress");
        let list = s.list();
        assert_eq!(list.len(), 2);
        // newest first (b started after a)
        assert_eq!(list[0].id, b);
        assert_eq!(s.path_of(a).as_deref(), Some("/d/a.zip"));

        // clearing drops finished, keeps running
        s.clear_finished();
        let after = s.list();
        assert_eq!(after.len(), 1);
        assert_eq!(after[0].id, b);
    }

    fn write_crafted_zip(path: &Path, entries: &[(&str, u32, u32)]) {
        let mut cd = Vec::new();
        for &(name, comp, uncomp) in entries {
            let nb = name.as_bytes();
            cd.extend_from_slice(&[0x50, 0x4b, 0x01, 0x02]); // CD signature
            cd.extend_from_slice(&[20, 0, 20, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
            cd.extend_from_slice(&comp.to_le_bytes());
            cd.extend_from_slice(&uncomp.to_le_bytes());
            cd.extend_from_slice(&(nb.len() as u16).to_le_bytes());
            cd.extend_from_slice(&[0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
            cd.extend_from_slice(nb);
        }
        let cd_size = cd.len() as u32;
        let count = entries.len() as u16;
        let mut eocd = Vec::new();
        eocd.extend_from_slice(&[0x50, 0x4b, 0x05, 0x06, 0, 0, 0, 0]);
        eocd.extend_from_slice(&count.to_le_bytes());
        eocd.extend_from_slice(&count.to_le_bytes());
        eocd.extend_from_slice(&cd_size.to_le_bytes());
        eocd.extend_from_slice(&0u32.to_le_bytes()); // cd_offset = 0
        eocd.extend_from_slice(&0u16.to_le_bytes());
        let mut bytes = cd;
        bytes.extend_from_slice(&eocd);
        std::fs::write(path, bytes).unwrap();
    }

    #[test]
    fn download_guard_detects_spoofs_traversals_and_zip_bombs() {
        let dir = std::env::temp_dir().join(format!("flux-dlguard-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);

        let pdf = dir.join("report.pdf");
        std::fs::write(&pdf, b"%PDF-1.4\n").unwrap();
        assert_eq!(inspect_download(&pdf, "report.pdf").0, None);

        let clean_zip = dir.join("notes.zip");
        write_crafted_zip(&clean_zip, &[("notes/readme.txt", 120, 240)]);
        assert_eq!(inspect_download(&clean_zip, "notes.zip").0, None);

        let dbl = dir.join("invoice.pdf.command");
        std::fs::write(&dbl, b"#!/bin/sh\n").unwrap();
        let (risk, _) = inspect_download(&dbl, "invoice.pdf.command");
        assert_eq!(risk.as_deref(), Some("danger"));

        let rtlo = format!("harmless\u{202E}fdp.exe");
        assert_eq!(inspect_download(&pdf, &rtlo).0.as_deref(), Some("danger"));

        let trav_zip = dir.join("slip.zip");
        write_crafted_zip(&trav_zip, &[("../evil.sh", 10, 20)]);
        let (risk, reasons) = inspect_download(&trav_zip, "slip.zip");
        assert_eq!(risk.as_deref(), Some("danger"));
        assert!(reasons.iter().any(|r| r.contains("path-traversal")));

        let bomb_zip = dir.join("bomb.zip");
        write_crafted_zip(&bomb_zip, &[("big.bin", 1024, 1_073_741_824)]);
        let (risk, reasons) = inspect_download(&bomb_zip, "bomb.zip");
        assert_eq!(risk.as_deref(), Some("danger"));
        assert!(reasons.iter().any(|r| r.contains("zip bomb")));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn unique_path_suffixes_and_finish_helper_updates_size() {
        let dir = std::env::temp_dir().join(format!("flux-dluniq-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let p1 = unique_download_path(&dir, "../../evil/report.pdf");
        assert_eq!(p1.file_name().unwrap().to_string_lossy(), "report.pdf");
        std::fs::write(&p1, b"%PDF-1.4\nhello").unwrap();

        let p2 = unique_download_path(&dir, "report.pdf");
        assert_eq!(p2.file_name().unwrap().to_string_lossy(), "report (1).pdf");

        let st = DownloadState::new();
        let id = st.add(
            "https://example.com/report.pdf".into(),
            "report.pdf".into(),
            p1.to_string_lossy().into_owned(),
            0,
        );
        assert_eq!(
            st.finish_by_path_or_url(Some(&p1), "https://example.com/report.pdf", true),
            Some(id)
        );
        let list = st.list();
        assert_eq!(list[0].state, "completed");
        assert_eq!(list[0].received, 14);
        assert_eq!(list[0].total, 14);

        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(windows)]
mod win {
    use std::cell::RefCell;
    use std::collections::HashMap;

    use tauri::webview::Webview;
    use tauri::{AppHandle, Emitter, Manager};
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2DownloadOperation, ICoreWebView2DownloadStartingEventArgs, ICoreWebView2_4,
        COREWEBVIEW2_DOWNLOAD_STATE_COMPLETED, COREWEBVIEW2_DOWNLOAD_STATE_INTERRUPTED,
        COREWEBVIEW2_DOWNLOAD_STATE_IN_PROGRESS,
    };
    use webview2_com::{
        BytesReceivedChangedEventHandler, DownloadStartingEventHandler, StateChangedEventHandler,
    };
    use windows::core::{Interface, PWSTR};

    use super::{Action, DownloadState};

    // Live COM operations, keyed by download id — UI thread only.
    thread_local! {
        static OPS: RefCell<HashMap<u64, ICoreWebView2DownloadOperation>> = RefCell::new(HashMap::new());
    }

    pub fn install(app: AppHandle, webview: &Webview) {
        let _ = webview.with_webview(move |platform| unsafe {
            let core = match platform.controller().CoreWebView2() {
                Ok(c) => c,
                Err(_) => return,
            };
            let core4 = match core.cast::<ICoreWebView2_4>() {
                Ok(c) => c,
                Err(_) => return,
            };
            let handler = DownloadStartingEventHandler::create(Box::new(move |_sender, args| {
                if let Some(args) = args {
                    on_starting(&app, &args);
                }
                Ok(())
            }));
            let mut token = 0i64;
            let _ = core4.add_DownloadStarting(&handler, &mut token);
        });
    }

    unsafe fn on_starting(app: &AppHandle, args: &ICoreWebView2DownloadStartingEventArgs) {
        let op = match args.DownloadOperation() {
            Ok(o) => o,
            Err(_) => return,
        };

        let mut uri = PWSTR::null();
        let url = if op.Uri(&mut uri).is_ok() {
            webview2_com::take_pwstr(uri)
        } else {
            String::new()
        };
        let mut p = PWSTR::null();
        let path = if op.ResultFilePath(&mut p).is_ok() {
            webview2_com::take_pwstr(p)
        } else {
            String::new()
        };
        let filename = path
            .rsplit(['\\', '/'])
            .next()
            .unwrap_or("download")
            .to_string();
        let mut total = 0i64;
        let _ = op.TotalBytesToReceive(&mut total);

        // Flux owns the download UI — suppress WebView2's default bubble.
        let _ = args.SetHandled(true);

        let Some(state) = app.try_state::<DownloadState>() else {
            return;
        };
        let id = state.add(url, filename, path, total.max(0) as u64);
        OPS.with(|m| {
            m.borrow_mut().insert(id, op.clone());
        });

        // Progress + state callbacks read the operation from `sender` (avoids
        // capturing a !Send COM pointer in the closure).
        let app_b = app.clone();
        let bytes = BytesReceivedChangedEventHandler::create(Box::new(move |sender, _| unsafe {
            update(&app_b, id, sender.as_ref());
            Ok(())
        }));
        let mut t1 = 0i64;
        let _ = op.add_BytesReceivedChanged(&bytes, &mut t1);

        let app_s = app.clone();
        let changed = StateChangedEventHandler::create(Box::new(move |sender, _| unsafe {
            update(&app_s, id, sender.as_ref());
            Ok(())
        }));
        let mut t2 = 0i64;
        let _ = op.add_StateChanged(&changed, &mut t2);

        update(app, id, Some(&op));
    }

    unsafe fn update(app: &AppHandle, id: u64, op: Option<&ICoreWebView2DownloadOperation>) {
        let Some(op) = op else { return };
        let mut received = 0i64;
        let _ = op.BytesReceived(&mut received);
        let mut total = 0i64;
        let _ = op.TotalBytesToReceive(&mut total);
        let mut st = COREWEBVIEW2_DOWNLOAD_STATE_IN_PROGRESS;
        let _ = op.State(&mut st);
        let state = if st == COREWEBVIEW2_DOWNLOAD_STATE_COMPLETED {
            "completed"
        } else if st == COREWEBVIEW2_DOWNLOAD_STATE_INTERRUPTED {
            "interrupted"
        } else {
            "in_progress"
        };
        let tell = app
            .try_state::<DownloadState>()
            .is_some_and(|s| s.update(id, received.max(0) as u64, total.max(0) as u64, state));
        if tell {
            let _ = app.emit("flux://download-updated", id);
        }
        if state != "in_progress" {
            OPS.with(|m| {
                m.borrow_mut().remove(&id);
            });
        }
    }

    /// Control a live download from a command thread, marshalled to the UI thread.
    pub fn control(app: &AppHandle, id: u64, action: Action) {
        let _ = app.run_on_main_thread(move || unsafe {
            OPS.with(|m| {
                if let Some(op) = m.borrow().get(&id) {
                    let _ = match action {
                        Action::Cancel => op.Cancel(),
                        Action::Pause => op.Pause(),
                        Action::Resume => op.Resume(),
                    };
                }
            });
        });
    }
}
