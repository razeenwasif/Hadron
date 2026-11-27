//! Offline page archive + semantic search (BACKLOG #69).
//!
//! "Read-later" that actually works offline AND is semantically searchable —
//! the novel combination. Unlike Omni (#66), which POSTs page text to an
//! external service, this is fully local: saved pages live in
//! `<app_data>/archive/archive.json`, and search runs the local `flux-embed`
//! hashing embedder (no network, no model weights). Embeddings aren't persisted
//! — they're recomputed in memory on load (cheap, ~50 µs/page, and robust to an
//! embedder change). Stores the page's visible text, so the reader can render
//! it with no remote resources.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use tauri::{Manager, State};

use crate::embedding::{self, Embedder};

const MAX_HTML_BYTES: usize = 2 * 1024 * 1024;
const OFFLINE_CSP_META: &str = r#"<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:;">"#;

fn default_embedder() -> Embedder {
    Embedder::Hash
}

fn escape_html(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}

fn truncate_utf8(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

fn strip_tag_block(html: &str, tag: &str) -> String {
    let open_pat = format!("<{tag}");
    let close_pat = format!("</{tag}>");
    let mut out = String::with_capacity(html.len());
    let mut rest = html;
    while let Some(pos) = rest.to_ascii_lowercase().find(&open_pat) {
        let after = rest.as_bytes().get(pos + open_pat.len()).copied();
        let boundary = matches!(after, Some(b'>' | b' ' | b'\t' | b'\r' | b'\n' | b'/'));
        if !boundary {
            out.push_str(&rest[..pos + open_pat.len()]);
            rest = &rest[pos + open_pat.len()..];
            continue;
        }
        out.push_str(&rest[..pos]);
        let tail = &rest[pos + open_pat.len()..];
        let low_tail = tail.to_ascii_lowercase();
        if let Some(end_idx) = low_tail.find(&close_pat) {
            rest = &tail[end_idx + close_pat.len()..];
        } else if let Some(gt) = tail.find('>') {
            rest = &tail[gt + 1..];
        } else {
            rest = "";
        }
    }
    out.push_str(rest);
    out
}

fn sanitize_tag_attrs(tag_body: &str) -> String {
    let low = tag_body.to_ascii_lowercase();
    if low.starts_with("embed")
        || (low.starts_with("meta") && low.contains("http-equiv") && low.contains("refresh"))
    {
        return String::new();
    }
    let mut out = String::with_capacity(tag_body.len());
    let bytes = tag_body.as_bytes();
    let mut i = 0usize;
    // Preserve element tag name first.
    while i < bytes.len() && !bytes[i].is_ascii_whitespace() {
        out.push(bytes[i] as char);
        i += 1;
    }
    while i < bytes.len() {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            out.push(bytes[i] as char);
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let name_start = i;
        while i < bytes.len()
            && !bytes[i].is_ascii_whitespace()
            && bytes[i] != b'='
            && bytes[i] != b'/'
        {
            i += 1;
        }
        let attr_name = &tag_body[name_start..i];
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        let mut val_slice: Option<&str> = None;
        if i < bytes.len() && bytes[i] == b'=' {
            i += 1;
            while i < bytes.len() && bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            if i < bytes.len() && (bytes[i] == b'"' || bytes[i] == b'\'') {
                let q = bytes[i];
                let vs = i;
                i += 1;
                while i < bytes.len() && bytes[i] != q {
                    i += 1;
                }
                if i < bytes.len() {
                    i += 1;
                }
                val_slice = Some(&tag_body[vs..i]);
            } else {
                let vs = i;
                while i < bytes.len() && !bytes[i].is_ascii_whitespace() {
                    i += 1;
                }
                val_slice = Some(&tag_body[vs..i]);
            }
        }
        let attr_low = attr_name.to_ascii_lowercase();
        if attr_low.starts_with("on") && attr_low.len() > 2 {
            continue;
        }
        out.push_str(attr_name);
        if let Some(v) = val_slice {
            let trimmed = v.trim_matches(|c| c == '"' || c == '\'' || c == ' ');
            if (attr_low == "href" || attr_low == "src" || attr_low == "action")
                && trimmed.to_ascii_lowercase().starts_with("javascript:")
            {
                out.push_str("=\"#\"");
            } else {
                out.push('=');
                out.push_str(v);
            }
        }
    }
    out
}

/// Sanitize a captured DOM HTML snapshot for zero-network, zero-script offline
/// rendering inside a sandboxed `iframe`: strips scripts, inline `on*` handlers,
/// nested frames/embeds, `javascript:` links, and injects a strict offline CSP.
pub fn sanitize_snapshot_html(raw: &str, base_url: &str) -> String {
    let mut clean = truncate_utf8(raw, MAX_HTML_BYTES).to_string();
    for tag in ["script", "iframe", "object", "noscript"] {
        clean = strip_tag_block(&clean, tag);
    }
    // Strip inline event handlers and dangerous attributes tag-by-tag.
    let mut rebuilt = String::with_capacity(clean.len() + 256);
    let mut rest = clean.as_str();
    while let Some(lt) = rest.find('<') {
        rebuilt.push_str(&rest[..lt]);
        let after_lt = &rest[lt + 1..];
        if after_lt.starts_with('/') || after_lt.starts_with('!') || after_lt.starts_with('?') {
            if let Some(gt) = after_lt.find('>') {
                rebuilt.push('<');
                rebuilt.push_str(&after_lt[..=gt]);
                rest = &after_lt[gt + 1..];
            } else {
                rebuilt.push('<');
                rebuilt.push_str(after_lt);
                rest = "";
            }
            continue;
        }
        if let Some(gt) = after_lt.find('>') {
            let sanitized = sanitize_tag_attrs(&after_lt[..gt]);
            if !sanitized.is_empty() {
                rebuilt.push('<');
                rebuilt.push_str(&sanitized);
                rebuilt.push('>');
            }
            rest = &after_lt[gt + 1..];
        } else {
            rebuilt.push('<');
            rebuilt.push_str(after_lt);
            rest = "";
        }
    }
    rebuilt.push_str(rest);

    let head_inject = format!(
        "{OFFLINE_CSP_META}<base href=\"{}\">",
        escape_html(base_url)
    );
    let low = rebuilt.to_ascii_lowercase();
    if let Some(idx) = low.find("<head>") {
        let mut out = String::with_capacity(rebuilt.len() + head_inject.len());
        out.push_str(&rebuilt[..idx + 6]);
        out.push_str(&head_inject);
        out.push_str(&rebuilt[idx + 6..]);
        out
    } else if let Some(idx) = low.find("<head ") {
        if let Some(gt) = low[idx..].find('>') {
            let split = idx + gt + 1;
            let mut out = String::with_capacity(rebuilt.len() + head_inject.len());
            out.push_str(&rebuilt[..split]);
            out.push_str(&head_inject);
            out.push_str(&rebuilt[split..]);
            return out;
        }
        format!("<!doctype html><html><head>{head_inject}</head><body>{rebuilt}</body></html>")
    } else {
        format!("<!doctype html><html><head>{head_inject}</head><body>{rebuilt}</body></html>")
    }
}

/// Generate a self-contained offline reader HTML document from saved visible text
/// when a raw DOM snapshot was not supplied.
pub fn synthesize_reader_html(title: &str, url: &str, text: &str) -> String {
    let mut body = String::new();
    for para in text.split('\n').map(str::trim).filter(|p| !p.is_empty()) {
        body.push_str("<p>");
        body.push_str(&escape_html(para));
        body.push_str("</p>\n");
    }
    format!(
        r#"<!doctype html>
<html>
<head>
<meta charset="utf-8">
{OFFLINE_CSP_META}
<style>
:root {{ color-scheme: dark light; }}
body {{ margin: 0; padding: 28px 32px; font: 15px/1.68 system-ui, -apple-system, sans-serif; color: #e6e8ef; background: #14161b; }}
@media (prefers-color-scheme: light) {{ body {{ color: #1a1c22; background: #f8f9fb; }} .meta {{ color: #5b6270; }} }}
main {{ max-width: 72ch; margin: 0 auto; }}
h1 {{ font-size: 1.5rem; line-height: 1.3; margin: 0 0 8px; }}
.meta {{ font-size: 12px; color: #8c93a8; margin-bottom: 20px; word-break: break-all; }}
p {{ margin: 0 0 14px; }}
</style>
</head>
<body>
<main>
<h1>{title}</h1>
<div class="meta">{url}</div>
{body}
</main>
</body>
</html>"#,
        title = escape_html(title),
        url = escape_html(url),
    )
}

/// A saved page. `text` is the visible-text capture (no remote resources, so it
/// renders offline), while optional full sanitized HTML snapshots live in
/// `<archive_dir>/html/<id>.html` (`has_html = true`).
#[derive(Serialize, Deserialize, Clone)]
pub struct ArchiveEntry {
    pub id: u64,
    pub url: String,
    pub title: String,
    pub saved_ms: u64,
    pub text: String,
    #[serde(default)]
    embedding: Vec<f32>,
    #[serde(default = "default_embedder")]
    embedder: Embedder,
    #[serde(default)]
    pub has_html: bool,
}

/// The wire shape of a full archived page (BACKLOG #12): the reader-facing fields
/// only.
#[derive(Serialize, Clone, specta::Type)]
pub struct ArchiveEntryWire {
    pub id: u64,
    pub url: String,
    pub title: String,
    pub saved_ms: u64,
    pub text: String,
    pub html: Option<String>,
}

/// List/search row — metadata + a short snippet (the full text stays out of list
/// payloads; fetch it with `archive_get`).
#[derive(Serialize, Clone, specta::Type)]
pub struct ArchiveMeta {
    pub id: u64,
    pub url: String,
    pub title: String,
    pub saved_ms: u64,
    pub snippet: String,
    /// Relevance 0–100 (search results only; 0 for plain listing).
    pub score: u32,
    pub has_html: bool,
}

type Entries = Arc<RwLock<Vec<ArchiveEntry>>>;

pub struct ArchiveStore {
    path: Option<PathBuf>,
    entries: Entries,
    /// In-memory HTML sidecar fallback for unit tests without a backing path.
    html_mem: RwLock<HashMap<u64, String>>,
    /// The embedder this store's vectors use (whole corpus stays on one kind so
    /// cosine is meaningful). Resolved lazily on first use, never at construction.
    embedder: std::sync::OnceLock<Embedder>,
    next_id: AtomicU64,
    hydrated: AtomicBool,
    dirty: AtomicBool,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn snippet(text: &str) -> String {
    let s: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
    s.chars().take(180).collect()
}

fn meta(e: &ArchiveEntry, score: u32) -> ArchiveMeta {
    ArchiveMeta {
        id: e.id,
        url: e.url.clone(),
        title: e.title.clone(),
        saved_ms: e.saved_ms,
        snippet: snippet(&e.text),
        score,
        has_html: e.has_html,
    }
}

fn write_json(path: &Option<PathBuf>, entries: &[ArchiveEntry]) {
    if let Some(path) = path {
        crate::persist::queue_json(path, entries, crate::persist::Durability::Barrier);
    }
}

impl Default for ArchiveStore {
    fn default() -> Self {
        Self {
            path: None,
            entries: Arc::new(RwLock::new(Vec::new())),
            html_mem: RwLock::new(HashMap::new()),
            embedder: Embedder::Hash.into(),
            next_id: AtomicU64::new(1),
            hydrated: AtomicBool::new(true),
            dirty: AtomicBool::new(false),
        }
    }
}

impl ArchiveStore {
    /// Load from disk (missing/corrupt → empty). Picks the embedder available
    /// now; if the persisted vectors were made by a different one (e.g. the user
    /// pulled the model since), re-embeds the corpus in the background so search
    /// stays fast + consistent.
    pub fn restore(path: PathBuf) -> Self {
        let store = Self::empty(path);
        store.hydrate();
        store
    }

    /// Create a store bound to `path` without touching disk. Pair with
    /// `hydrate()` on a background thread when startup latency matters.
    pub fn empty(path: PathBuf) -> Self {
        Self {
            path: Some(path),
            entries: Arc::new(RwLock::new(Vec::new())),
            html_mem: RwLock::new(HashMap::new()),
            embedder: std::sync::OnceLock::new(),
            next_id: AtomicU64::new(1),
            hydrated: AtomicBool::new(false),
            dirty: AtomicBool::new(false),
        }
    }

    fn html_path(&self, id: u64) -> Option<PathBuf> {
        self.path
            .as_ref()
            .and_then(|p| p.parent())
            .map(|d| d.join("html").join(format!("{id}.html")))
    }

    fn write_html(&self, id: u64, html: String) {
        if let Some(hp) = self.html_path(id) {
            if let Some(dir) = hp.parent() {
                let _ = std::fs::create_dir_all(dir);
            }
            let _ = std::fs::write(hp, html);
        } else {
            self.html_mem.write().insert(id, html);
        }
    }

    fn read_html(&self, id: u64) -> Option<String> {
        if let Some(hp) = self.html_path(id) {
            if let Ok(s) = std::fs::read_to_string(hp) {
                return Some(s);
            }
        }
        self.html_mem.read().get(&id).cloned()
    }

    fn remove_html(&self, id: u64) {
        if let Some(hp) = self.html_path(id) {
            let _ = std::fs::remove_file(hp);
        }
        self.html_mem.write().remove(&id);
    }

    /// Which embedder this corpus uses, probing Ollama at most once per store.
    fn embedder(&self) -> Embedder {
        *self.embedder.get_or_init(embedding::current)
    }

    /// Load archived pages from disk into a live store. This is merge-based, not a
    /// replacement, so a page saved immediately after boot is kept even if hydrate
    /// completes afterward.
    pub fn hydrate(&self) {
        let Some(path) = &self.path else { return };
        let loaded: Vec<ArchiveEntry> = std::fs::read_to_string(path)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default();

        let has_entries;
        {
            let mut g = self.entries.write();
            let mut next_merge_id = g
                .iter()
                .chain(loaded.iter())
                .map(|e| e.id)
                .max()
                .unwrap_or(0)
                + 1;
            if g.is_empty() {
                *g = loaded;
            } else {
                let mut ids: HashSet<u64> = g.iter().map(|e| e.id).collect();
                let mut urls: HashSet<String> = g.iter().map(|e| e.url.clone()).collect();
                for mut entry in loaded {
                    if urls.contains(&entry.url) {
                        continue;
                    }
                    if ids.contains(&entry.id) {
                        entry.id = next_merge_id;
                        next_merge_id += 1;
                    }
                    ids.insert(entry.id);
                    urls.insert(entry.url.clone());
                    g.push(entry);
                }
            }
            next_merge_id = g.iter().map(|e| e.id).max().unwrap_or(0) + 1;
            self.next_id.store(next_merge_id, Ordering::Relaxed);
            has_entries = !g.is_empty();
            self.hydrated.store(true, Ordering::Release);
            if self.dirty.swap(false, Ordering::AcqRel) {
                write_json(&self.path, &g);
            }
        }

        // Resolve the embedder only after the write guard is released: the first
        // `embedder()` call probes Ollama over HTTP, and `archive_list`/`archive_get`
        // on the UI thread wait on that guard. An empty archive stays lazy.
        let needs_migrate = has_entries && {
            let target = self.embedder();
            self.entries
                .read()
                .iter()
                .any(|e| e.embedder != target || e.embedding.is_empty())
        };

        if needs_migrate {
            let entries = Arc::clone(&self.entries);
            let path = self.path.clone();
            let embedder = self.embedder();
            std::thread::spawn(move || migrate(entries, path, embedder));
        }
    }

    /// Save a page (or refresh it if the URL is already archived), optionally
    /// persisting a sanitized full-fidelity HTML snapshot for offline iframe viewing.
    pub fn save_with_html(
        &self,
        url: String,
        title: String,
        text: String,
        raw_html: Option<String>,
    ) -> ArchiveMeta {
        let final_html = match raw_html {
            Some(h) if !h.trim().is_empty() => sanitize_snapshot_html(&h, &url),
            _ => synthesize_reader_html(&title, &url, &text),
        };
        let embedding = embedding::embed_with(&text, self.embedder()).unwrap_or_default();
        let mut g = self.entries.write();
        let (entry_id, result) = if let Some(e) = g.iter_mut().find(|e| e.url == url) {
            e.title = title;
            e.text = text;
            e.saved_ms = now_ms();
            e.embedding = embedding;
            e.embedder = self.embedder();
            e.has_html = true;
            (e.id, meta(e, 0))
        } else {
            let id = self.next_id.fetch_add(1, Ordering::Relaxed);
            let entry = ArchiveEntry {
                id,
                url,
                title,
                saved_ms: now_ms(),
                text,
                embedding,
                embedder: self.embedder(),
                has_html: true,
            };
            let m = meta(&entry, 0);
            g.push(entry);
            (id, m)
        };
        let g = parking_lot::RwLockWriteGuard::downgrade(g);
        self.write_html(entry_id, final_html);
        self.persist_after_mutation(&g);
        result
    }

    /// Save a page (or refresh it if the URL is already archived). Returns the row.
    pub fn save(&self, url: String, title: String, text: String) -> ArchiveMeta {
        self.save_with_html(url, title, text, None)
    }

    /// Newest first.
    pub fn list(&self) -> Vec<ArchiveMeta> {
        let g = self.entries.read();
        let mut v: Vec<ArchiveMeta> = g.iter().map(|e| meta(e, 0)).collect();
        // Newest first; tiebreak by id (higher = saved later) for same-ms saves.
        v.sort_by(|a, b| b.saved_ms.cmp(&a.saved_ms).then(b.id.cmp(&a.id)));
        v
    }

    pub fn get(&self, id: u64) -> Option<ArchiveEntry> {
        self.entries.read().iter().find(|e| e.id == id).cloned()
    }

    pub fn get_wire(&self, id: u64) -> Option<ArchiveEntryWire> {
        let e = self.get(id)?;
        let html = if e.has_html {
            self.read_html(id)
                .or_else(|| Some(synthesize_reader_html(&e.title, &e.url, &e.text)))
        } else {
            None
        };
        Some(ArchiveEntryWire {
            id: e.id,
            url: e.url,
            title: e.title,
            saved_ms: e.saved_ms,
            text: e.text,
            html,
        })
    }

    pub fn delete(&self, id: u64) {
        let mut g = self.entries.write();
        g.retain(|e| e.id != id);
        let g = parking_lot::RwLockWriteGuard::downgrade(g); // as in `save`
        self.remove_html(id);
        self.persist_after_mutation(&g);
    }

    /// Semantic search: cosine against the query embedding, most-relevant first.
    /// Empty query → newest. Embeds the query with the store's embedder; if that
    /// embedder is unavailable now (Model with Ollama down), falls back to newest.
    pub fn search(&self, query: &str, limit: usize) -> Vec<ArchiveMeta> {
        if query.trim().is_empty() {
            let mut v = self.list();
            if limit > 0 {
                v.truncate(limit);
            }
            return v;
        }
        let Some(q) = embedding::embed_with(query, self.embedder()) else {
            return self
                .list()
                .into_iter()
                .take(if limit > 0 { limit } else { usize::MAX })
                .collect();
        };
        let g = self.entries.read();
        let mut scored: Vec<(usize, f32)> = g
            .iter()
            .enumerate()
            .map(|(i, e)| (i, embedding::cosine(&e.embedding, &q)))
            .filter(|(_, s)| *s > 0.02) // drop near-orthogonal noise
            .collect();
        scored.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
        if limit > 0 {
            scored.truncate(limit);
        }
        scored
            .iter()
            .map(|(i, s)| meta(&g[*i], (s.clamp(0.0, 1.0) * 100.0).round() as u32))
            .collect()
    }

    pub fn len(&self) -> usize {
        self.entries.read().len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.read().is_empty()
    }

    fn persist_after_mutation(&self, entries: &[ArchiveEntry]) {
        if self.hydrated.load(Ordering::Acquire) {
            write_json(&self.path, entries);
        } else {
            self.dirty.store(true, Ordering::Release);
        }
    }
}

/// Re-embed every entry with `target` (background, on an embedder change) and
/// persist. Runs once after a restore where the persisted vectors don't match
/// the now-available embedder.
fn migrate(entries: Entries, path: Option<PathBuf>, target: Embedder) {
    // Snapshot the texts to embed without holding the lock during network calls.
    let todo: Vec<(u64, String)> = entries
        .read()
        .iter()
        .filter(|e| e.embedder != target || e.embedding.is_empty())
        .map(|e| (e.id, e.text.clone()))
        .collect();
    for (id, text) in todo {
        let Some(vec) = embedding::embed_with(&text, target) else {
            return;
        }; // embedder vanished → abort
        let mut g = entries.write();
        if let Some(e) = g.iter_mut().find(|e| e.id == id) {
            e.embedding = vec;
            e.embedder = target;
        }
    }
    write_json(&path, &entries.read());
}

// ─── Commands ────────────────────────────────────────────────────────────────

/// Save the active page for offline reading + semantic search.
///
/// Async + `spawn_blocking` (as are delete and search): a sync command runs on
/// the UI thread, and `save` embeds the page through Ollama (HTTP, up to a 30 s
/// read timeout with the Model embedder) and then rewrites the whole archive.
#[tauri::command]
pub async fn archive_save(
    app: tauri::AppHandle,
    state: State<'_, crate::state::FluxState>,
) -> Result<ArchiveMeta, String> {
    let snap = state.active_snapshot().ok_or("no active page to save")?;
    if snap.text.trim().is_empty() {
        return Err("this page has no readable text to save".into());
    }
    let title = state
        .active_tab()
        .and_then(|id| state.tabs.get(&id).map(|t| t.title.clone()))
        .filter(|t| !t.is_empty())
        .unwrap_or_else(|| snap.url.clone());
    let (url, text) = (snap.url.clone(), snap.text.to_string());
    tauri::async_runtime::spawn_blocking(move || app.state::<ArchiveStore>().save(url, title, text))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn archive_save_html(
    app: tauri::AppHandle,
    url: String,
    title: String,
    text: String,
    html: String,
) -> Result<ArchiveMeta, String> {
    if text.trim().is_empty() && html.trim().is_empty() {
        return Err("nothing to archive".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<ArchiveStore>()
            .save_with_html(url, title, text, Some(html))
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn archive_list(archive: State<'_, ArchiveStore>) -> Vec<ArchiveMeta> {
    archive.list()
}

#[tauri::command]
pub fn archive_get(archive: State<'_, ArchiveStore>, id: u64) -> Option<ArchiveEntryWire> {
    archive.get_wire(id)
}

#[tauri::command]
pub async fn archive_delete(app: tauri::AppHandle, id: u64) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || app.state::<ArchiveStore>().delete(id))
        .await
        .map_err(|e| e.to_string())
}

/// Called per debounced keystroke; a non-empty query is embedded through Ollama
/// (HTTP) when the corpus is on the Model embedder.
#[tauri::command]
pub async fn archive_search(
    app: tauri::AppHandle,
    query: String,
    limit: usize,
) -> Result<Vec<ArchiveMeta>, String> {
    tauri::async_runtime::spawn_blocking(move || app.state::<ArchiveStore>().search(&query, limit))
        .await
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {

    #[test]
    fn empty_does_not_probe_ollama_on_the_boot_path() {
        // This store is constructed during setup, and `window up` is gated behind
        // it. Resolving the embedder here meant an HTTP round trip to Ollama in
        // front of the window appearing - 3.3s on a run where the model had to be
        // loaded, and up to the full read timeout in the worst case.
        let dir = std::env::temp_dir().join(format!("flux-arch-probe-{}", now_ms()));
        std::fs::create_dir_all(&dir).unwrap();
        let a = ArchiveStore::empty(dir.join("archive.json"));
        assert!(
            a.embedder.get().is_none(),
            "empty() resolved the embedder eagerly - that is a network call on the boot path"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
    use super::*;

    #[test]
    fn save_list_get_delete() {
        let a = ArchiveStore::default();
        let m = a.save(
            "https://x.com".into(),
            "X".into(),
            "hello world content".into(),
        );
        assert_eq!(a.len(), 1);
        assert!(a.get(m.id).is_some());
        assert_eq!(a.list()[0].title, "X");
        a.delete(m.id);
        assert_eq!(a.len(), 0);
    }

    #[test]
    fn re_saving_same_url_updates_in_place() {
        let a = ArchiveStore::default();
        let m1 = a.save("https://x.com".into(), "Old".into(), "v1".into());
        let m2 = a.save("https://x.com".into(), "New".into(), "v2 updated".into());
        assert_eq!(m1.id, m2.id, "same URL keeps the id");
        assert_eq!(a.len(), 1);
        assert_eq!(a.get(m1.id).unwrap().title, "New");
    }

    #[test]
    fn semantic_search_ranks_relevant_first() {
        let a = ArchiveStore::default();
        a.save(
            "https://a".into(),
            "Rust".into(),
            "rust ownership borrow checker lifetimes memory safety".into(),
        );
        a.save(
            "https://b".into(),
            "Cooking".into(),
            "pasta tomato garlic basil olive oil recipe kitchen".into(),
        );
        let hits = a.search("memory safety ownership in rust", 5);
        assert!(!hits.is_empty());
        assert_eq!(hits[0].title, "Rust", "the rust page should rank first");
    }

    #[test]
    fn empty_query_lists_newest_first() {
        let a = ArchiveStore::default();
        a.save("https://a".into(), "First".into(), "alpha".into());
        a.save("https://b".into(), "Second".into(), "beta".into());
        let hits = a.search("", 10);
        assert_eq!(hits[0].title, "Second");
    }

    #[test]
    fn hydrate_merges_disk_entries_without_clobbering_live_saves() {
        let dir = std::env::temp_dir().join(format!("flux-archive-merge-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join("archive.json");
        let disk = vec![ArchiveEntry {
            id: 1,
            url: "https://disk.example".into(),
            title: "Disk".into(),
            saved_ms: now_ms(),
            text: "disk text".into(),
            embedding: vec![1.0],
            embedder: Embedder::Hash,
            has_html: false,
        }];
        std::fs::write(&path, serde_json::to_string(&disk).unwrap()).unwrap();

        let a = ArchiveStore::empty(path);
        let live = a.save(
            "https://live.example".into(),
            "Live".into(),
            "live text".into(),
        );
        assert_eq!(live.id, 1);

        a.hydrate();
        let rows = a.list();
        assert_eq!(rows.len(), 2);
        assert!(rows.iter().any(|r| r.url == "https://live.example"));
        assert!(rows.iter().any(|r| r.url == "https://disk.example"));
        let mut ids: Vec<u64> = rows.iter().map(|r| r.id).collect();
        ids.sort_unstable();
        ids.dedup();
        assert_eq!(ids.len(), 2, "hydration must not introduce duplicate ids");

        let next = a.save(
            "https://next.example".into(),
            "Next".into(),
            "next text".into(),
        );
        assert!(next.id > 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn hydrate_keeps_live_update_for_same_url() {
        let dir =
            std::env::temp_dir().join(format!("flux-archive-same-url-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join("archive.json");
        let disk = vec![ArchiveEntry {
            id: 7,
            url: "https://same.example".into(),
            title: "Old".into(),
            saved_ms: now_ms(),
            text: "old text".into(),
            embedding: vec![1.0],
            embedder: Embedder::Hash,
            has_html: false,
        }];
        std::fs::write(&path, serde_json::to_string(&disk).unwrap()).unwrap();

        let a = ArchiveStore::empty(path);
        let live = a.save(
            "https://same.example".into(),
            "New".into(),
            "new text".into(),
        );
        a.hydrate();

        assert_eq!(a.len(), 1);
        assert_eq!(a.get(live.id).unwrap().title, "New");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn sanitize_snapshot_html_strips_scripts_handlers_and_injects_csp() {
        let dirty = r#"<html><head><title>Hi</title><meta http-equiv="refresh" content="0;url=http://evil"><script>alert(1)</script></head><body onload="steal()"><a href="javascript:alert(2)" onclick="bad()">click</a><iframe src="https://evil.com"></iframe><p>Safe body</p></body></html>"#;
        let clean = sanitize_snapshot_html(dirty, "https://docs.example/page");
        let low = clean.to_ascii_lowercase();
        assert!(!low.contains("<script"));
        assert!(!low.contains("alert(1)"));
        assert!(!low.contains("onload="));
        assert!(!low.contains("onclick="));
        assert!(!low.contains("javascript:"));
        assert!(!low.contains("<iframe"));
        assert!(!low.contains("http-equiv=\"refresh\""));
        assert!(clean.contains("Content-Security-Policy"));
        assert!(clean.contains(r#"<base href="https://docs.example/page">"#));
        assert!(clean.contains("<p>Safe body</p>"));
    }

    #[test]
    fn save_with_html_persists_sidecar_and_deletes_cleanly() {
        let dir = std::env::temp_dir().join(format!("flux-archive-html-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let a = ArchiveStore::empty(dir.join("archive.json"));
        let meta = a.save_with_html(
            "https://notes.example/1".into(),
            "Archived Article".into(),
            "clean offline paragraph".into(),
            Some("<html><head></head><body><script>x()</script><h1>Hello</h1></body></html>".into()),
        );
        assert!(meta.has_html);
        let html_file = dir.join("html").join(format!("{}.html", meta.id));
        assert!(html_file.exists());
        let wire = a.get_wire(meta.id).expect("wire present");
        let html = wire.html.expect("html payload present");
        assert!(!html.contains("<script"));
        assert!(html.contains("<h1>Hello</h1>"));

        a.delete(meta.id);
        assert!(!html_file.exists(), "html sidecar must be removed on delete");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
