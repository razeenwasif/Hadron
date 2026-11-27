//! Watch a page for *semantic* changes (BACKLOG #128).
//!
//! Pin a URL; a background scheduler re-fetches it on an interval, extracts the
//! readable text, and compares it to the last-seen baseline by **embedding** — so
//! it reports what meaningfully changed (a section added, a claim removed), not a
//! noisy character diff. Reuses `crate::embedding` (Ollama model → hashing
//! fallback) and the reminders-style scheduler/notification pattern. Fully local:
//! the only network is fetching the page you asked Flux to watch.

use std::io::Read;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_notification::NotificationExt;

use crate::embedding;

const MAX_FETCH_BYTES: u64 = 4 * 1024 * 1024;
const MAX_PASSAGES: usize = 220;
const MAX_REPORTED: usize = 12; // cap added/removed lists shown to the user
/// Cosine ≥ this counts a passage as "unchanged" (present on both sides).
const MATCH_THRESHOLD: f32 = 0.86;
const DEFAULT_INTERVAL: u64 = 3600; // 1 hour

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn default_notify_mode() -> String {
    "semantic".to_string()
}

/// Persisted watch record.
#[derive(Serialize, Deserialize, Clone)]
struct WatchEntry {
    id: u64,
    url: String,
    title: String,
    interval_secs: u64,
    created_ms: u64,
    last_checked_ms: u64,
    last_change_ms: u64,
    /// Last-seen extracted text — the baseline the next check diffs against.
    baseline: String,
    added: Vec<String>,
    removed: Vec<String>,
    error: Option<String>,
    /// False once a change is detected, until the user opens the watch.
    seen: bool,
    #[serde(default)]
    selector: Option<String>,
    #[serde(default)]
    cloud_enabled: bool,
    #[serde(default = "default_notify_mode")]
    notify_mode: String,
}

/// UI-facing view (no baseline text — that can be large).
#[derive(Serialize, Clone, specta::Type)]
pub struct WatchItem {
    pub id: u64,
    pub url: String,
    pub title: String,
    pub interval_secs: u64,
    pub last_checked_ms: u64,
    pub last_change_ms: u64,
    pub added: Vec<String>,
    pub removed: Vec<String>,
    pub error: Option<String>,
    pub seen: bool,
    pub selector: Option<String>,
    pub cloud_enabled: bool,
    pub notify_mode: String,
}

/// Wire definition synced to the Hadron+ Cloud Watchers worker.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq, specta::Type)]
pub struct CloudWatchDefinition {
    pub id: u64,
    pub url: String,
    pub title: String,
    pub selector: Option<String>,
    pub interval_secs: u64,
    pub notify_mode: String,
}

#[derive(Serialize, Deserialize, Clone, Default)]
struct CloudWatchConfig {
    endpoint: Option<String>,
    bearer: Option<String>,
}

impl WatchEntry {
    fn to_item(&self) -> WatchItem {
        WatchItem {
            id: self.id,
            url: self.url.clone(),
            title: self.title.clone(),
            interval_secs: self.interval_secs,
            last_checked_ms: self.last_checked_ms,
            last_change_ms: self.last_change_ms,
            added: self.added.clone(),
            removed: self.removed.clone(),
            error: self.error.clone(),
            seen: self.seen,
            selector: self.selector.clone(),
            cloud_enabled: self.cloud_enabled,
            notify_mode: self.notify_mode.clone(),
        }
    }

    fn to_cloud_def(&self) -> CloudWatchDefinition {
        CloudWatchDefinition {
            id: self.id,
            url: self.url.clone(),
            title: self.title.clone(),
            selector: self.selector.clone(),
            interval_secs: self.interval_secs,
            notify_mode: self.notify_mode.clone(),
        }
    }
}

#[derive(Default)]
struct Inner {
    entries: Vec<WatchEntry>,
    next_id: u64,
}

#[derive(Clone)]
pub struct WatchStore {
    inner: Arc<RwLock<Inner>>,
    path: Arc<Option<PathBuf>>,
    cloud: Arc<RwLock<CloudWatchConfig>>,
    cloud_path: Arc<Option<PathBuf>>,
    /// Serializes snapshot + write: the scheduler and a command saving at once
    /// could otherwise land the older snapshot last.
    save_lock: Arc<parking_lot::Mutex<()>>,
}

impl WatchStore {
    pub fn restore(path: PathBuf) -> Self {
        let cloud_path = path.parent().map(|p| p.join("watch-cloud.json"));
        let cloud = cloud_path
            .as_ref()
            .and_then(|cp| std::fs::read_to_string(cp).ok())
            .and_then(|s| serde_json::from_str::<CloudWatchConfig>(&s).ok())
            .unwrap_or_default();
        let loaded: Result<Vec<WatchEntry>, String> = match std::fs::read_to_string(&path) {
            Ok(s) => serde_json::from_str(&s).map_err(|e| e.to_string()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
            Err(e) => Err(e.to_string()),
        };
        let (entries, path) = match loaded {
            Ok(entries) => (entries, Some(path)),
            Err(e) => {
                // Starting empty, the next save would replace every watch (and
                // its baseline) for good. Set the file aside first; if even that
                // fails, don't save this session.
                let aside = std::fs::rename(&path, path.with_extension("json.corrupt")).is_ok();
                tracing::warn!(target: "flux::watch", aside, "watches.json unreadable: {e}");
                (Vec::new(), aside.then_some(path))
            }
        };
        let next_id = entries.iter().map(|e| e.id).max().unwrap_or(0) + 1;
        Self {
            inner: Arc::new(RwLock::new(Inner { entries, next_id })),
            path: Arc::new(path),
            cloud: Arc::new(RwLock::new(cloud)),
            cloud_path: Arc::new(cloud_path),
            save_lock: Arc::default(),
        }
    }

    fn save(&self) {
        let Some(path) = self.path.as_ref() else {
            return;
        };
        let _serial = self.save_lock.lock();
        // Temp file + rename (persist.rs): a crash mid-write can no longer leave a
        // torn file that `restore` reads as "no watches".
        let saved = serde_json::to_vec(&self.inner.read().entries)
            .map_err(|e| e.to_string())
            .and_then(|json| {
                crate::persist::write_atomic_with(path, &json, crate::persist::Durability::Barrier)
                    .map_err(|e| e.to_string())
            });
        if let Err(e) = saved {
            tracing::warn!(target: "flux::watch", "saving watches failed: {e}");
        }
    }

    pub fn list(&self) -> Vec<WatchItem> {
        let mut v: Vec<WatchItem> = self
            .inner
            .read()
            .entries
            .iter()
            .map(|e| e.to_item())
            .collect();
        v.sort_by(|a, b| {
            b.last_change_ms
                .cmp(&a.last_change_ms)
                .then(b.last_checked_ms.cmp(&a.last_checked_ms))
        });
        v
    }

    /// Add a watch and capture its initial baseline (best-effort). Idempotent on URL.
    pub fn add(&self, url: String, title: String, interval_secs: Option<u64>) -> WatchItem {
        self.add_fetched(url, title, interval_secs, fetch_text)
    }

    fn add_fetched(
        &self,
        url: String,
        title: String,
        interval_secs: Option<u64>,
        fetch: impl FnOnce(&str) -> Result<String, String>,
    ) -> WatchItem {
        if let Some(e) = self.inner.read().entries.iter().find(|e| e.url == url) {
            return e.to_item();
        }
        let (baseline, error) = match fetch(&url) {
            Ok(t) => (t, None),
            Err(e) => (String::new(), Some(e)),
        };
        // Build the item under the same write guard that inserts the entry — a
        // re-read after releasing the lock could race a concurrent remove.
        let item = {
            let mut inner = self.inner.write();
            // Check again under the guard that inserts: the fetch takes seconds,
            // and a second add for this URL (a repeated click) passed the check
            // above meanwhile. Two entries meant two fetches per check and two
            // notifications per change.
            if let Some(e) = inner.entries.iter().find(|e| e.url == url) {
                return e.to_item();
            }
            let id = inner.next_id;
            inner.next_id += 1;
            let entry = WatchEntry {
                id,
                url,
                title,
                interval_secs: interval_secs.unwrap_or(DEFAULT_INTERVAL).max(300),
                created_ms: now_ms(),
                last_checked_ms: now_ms(),
                last_change_ms: 0,
                baseline,
                added: Vec::new(),
                removed: Vec::new(),
                error,
                seen: true,
                selector: None,
                cloud_enabled: false,
                notify_mode: default_notify_mode(),
            };
            let item = entry.to_item();
            inner.entries.push(entry);
            item
        };
        self.save();
        item
    }

    pub fn remove(&self, id: u64) {
        self.inner.write().entries.retain(|e| e.id != id);
        self.save();
    }

    pub fn mark_seen(&self, id: u64) {
        if let Some(e) = self.inner.write().entries.iter_mut().find(|e| e.id == id) {
            e.seen = true;
        }
        self.save();
    }

    pub fn update_options(
        &self,
        id: u64,
        selector: Option<String>,
        cloud_enabled: Option<bool>,
        notify_mode: Option<String>,
    ) -> Option<WatchItem> {
        let updated = {
            let mut inner = self.inner.write();
            let e = inner.entries.iter_mut().find(|e| e.id == id)?;
            if let Some(sel) = selector {
                let clean = sel.trim().to_string();
                e.selector = if clean.is_empty() { None } else { Some(clean) };
            }
            if let Some(cloud) = cloud_enabled {
                e.cloud_enabled = cloud;
            }
            if let Some(mode) = notify_mode {
                let m = mode.trim().to_ascii_lowercase();
                if matches!(m.as_str(), "semantic" | "price" | "exact") {
                    e.notify_mode = m;
                }
            }
            e.to_item()
        };
        self.save();
        Some(updated)
    }

    pub fn export_cloud_definitions(&self) -> Vec<CloudWatchDefinition> {
        self.inner
            .read()
            .entries
            .iter()
            .filter(|e| e.cloud_enabled)
            .map(|e| e.to_cloud_def())
            .collect()
    }

    pub fn set_cloud_endpoint(
        &self,
        endpoint: Option<String>,
        bearer: Option<String>,
    ) -> Result<(), String> {
        let clean_ep = endpoint
            .map(|s| s.trim().trim_end_matches('/').to_string())
            .filter(|s| !s.is_empty());
        if let Some(ref ep) = clean_ep {
            let valid_https = ep.starts_with("https://");
            let valid_loopback =
                ep.starts_with("http://127.0.0.1") || ep.starts_with("http://localhost");
            if !valid_https && !valid_loopback {
                return Err("cloud watch endpoint must use https:// or loopback http://".into());
            }
        }
        {
            let mut cfg = self.cloud.write();
            cfg.endpoint = clean_ep;
            cfg.bearer = bearer
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
        }
        if let Some(ref cp) = *self.cloud_path {
            if let Ok(json) = serde_json::to_vec(&*self.cloud.read()) {
                let _ = crate::persist::write_atomic_with(
                    cp,
                    &json,
                    crate::persist::Durability::Barrier,
                );
            }
        }
        Ok(())
    }

    pub fn sync_cloud(&self) -> Result<usize, String> {
        let (endpoint, bearer) = {
            let cfg = self.cloud.read();
            (
                cfg.endpoint
                    .clone()
                    .ok_or_else(|| "cloud watch endpoint not configured".to_string())?,
                cfg.bearer.clone(),
            )
        };
        let defs = self.export_cloud_definitions();
        let count = defs.len();
        let payload = serde_json::json!({ "watches": defs });
        let url = format!("{endpoint}/v1/watches");
        let agent = ureq::AgentBuilder::new()
            .timeout_connect(Duration::from_secs(8))
            .timeout(Duration::from_secs(20))
            .build();
        let mut req = agent.put(&url).set("Content-Type", "application/json");
        if let Some(tok) = bearer.as_deref() {
            req = req.set("Authorization", &format!("Bearer {tok}"));
        }
        req.send_json(payload).map_err(|e| e.to_string())?;
        Ok(count)
    }

    pub fn is_watched(&self, url: &str) -> bool {
        self.inner.read().entries.iter().any(|e| e.url == url)
    }

    /// IDs whose next check is due.
    fn due_ids(&self) -> Vec<u64> {
        let now = now_ms();
        self.inner
            .read()
            .entries
            .iter()
            .filter(|e| now >= e.last_checked_ms + e.interval_secs * 1000)
            .map(|e| e.id)
            .collect()
    }

    fn url_baseline_and_opts(&self, id: u64) -> Option<(String, String, Option<String>, String)> {
        self.inner
            .read()
            .entries
            .iter()
            .find(|e| e.id == id)
            .map(|e| {
                (
                    e.url.clone(),
                    e.baseline.clone(),
                    e.selector.clone(),
                    e.notify_mode.clone(),
                )
            })
    }

    /// Apply a completed check. Returns the item if a change was detected.
    fn apply(
        &self,
        id: u64,
        result: Result<(String, Vec<String>, Vec<String>), String>,
    ) -> Option<WatchItem> {
        let mut changed_item = None;
        {
            let mut inner = self.inner.write();
            let e = inner.entries.iter_mut().find(|e| e.id == id)?;
            e.last_checked_ms = now_ms();
            match result {
                Ok((new_text, added, removed)) => {
                    e.error = None;
                    if !added.is_empty() || !removed.is_empty() {
                        e.baseline = new_text;
                        e.added = added;
                        e.removed = removed;
                        e.last_change_ms = now_ms();
                        e.seen = false;
                        changed_item = Some(e.to_item());
                    } else if e.baseline.is_empty() {
                        // First successful fetch after an error → seed baseline silently.
                        e.baseline = new_text;
                    }
                }
                Err(err) => e.error = Some(err),
            }
        }
        self.save();
        changed_item
    }
}

/// Fetch raw HTML for a URL.
fn fetch_html(url: &str) -> Result<String, String> {
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err("can only watch http(s) pages".into());
    }
    crate::net::check_core_fetch(url)?;
    let agent = ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(8))
        .timeout_read(Duration::from_secs(25))
        // `timeout_read` bounds each read, not the response: a server dribbling
        // a byte every 20 s held this (and, since checks run one after another,
        // every other watch) indefinitely. Bound the whole request.
        .timeout(Duration::from_secs(60));
    let agent = crate::favicon::redirect_guarded(agent, url);
    let resp = agent
        .get(url)
        .set("User-Agent", "Mozilla/5.0 (Flux page-watch)")
        .call()
        .map_err(|e| e.to_string())?;
    let ctype = resp
        .header("content-type")
        .unwrap_or("")
        .to_ascii_lowercase();
    if !ctype.is_empty()
        && !ctype.contains("html")
        && !ctype.contains("text")
        && !ctype.contains("xml")
    {
        return Err(format!("not a text page ({ctype})"));
    }
    let mut buf = Vec::new();
    resp.into_reader()
        .take(MAX_FETCH_BYTES)
        .read_to_end(&mut buf)
        .map_err(|e| e.to_string())?;
    if buf.is_empty() {
        return Err("empty response".into());
    }
    Ok(String::from_utf8_lossy(&buf).into_owned())
}

/// Fetch a URL and reduce it (or an optional CSS selector target) to text.
fn fetch_text(url: &str) -> Result<String, String> {
    fetch_watch_text(url, None)
}

fn fetch_watch_text(url: &str, selector: Option<&str>) -> Result<String, String> {
    let html = fetch_html(url)?;
    if let Some(sel) = selector.map(str::trim).filter(|s| !s.is_empty()) {
        if let Some(sub) = extract_selector_text(&html, sel) {
            return Ok(sub);
        }
    }
    Ok(html_to_text(&html))
}

fn attr_matches(attrs_lower: &str, attrs_orig: &str, name: &str, want: Option<&str>) -> bool {
    let key = name.to_ascii_lowercase();
    let mut pos = 0usize;
    while let Some(off) = attrs_lower[pos..].find(&key) {
        let start = pos + off;
        let boundary_ok = start == 0
            || attrs_lower[..start]
                .chars()
                .next_back()
                .is_some_and(|c| c.is_whitespace());
        let after = start + key.len();
        pos = after;
        if !boundary_ok {
            continue;
        }
        let rest_orig = attrs_orig[after..].trim_start();
        if let Some(val_want) = want {
            let Some(eq_rest) = rest_orig.strip_prefix('=') else {
                continue;
            };
            let eq_rest = eq_rest.trim_start();
            let raw_val = if let Some(q) = eq_rest.strip_prefix('"') {
                q.split('"').next().unwrap_or("")
            } else if let Some(q) = eq_rest.strip_prefix('\'') {
                q.split('\'').next().unwrap_or("")
            } else {
                eq_rest.split_whitespace().next().unwrap_or("")
            };
            if key == "class" {
                if raw_val.split_whitespace().any(|c| c == val_want) {
                    return true;
                }
            } else if raw_val == val_want {
                return true;
            }
        } else {
            return true;
        }
    }
    false
}

/// Extract clean text from the first HTML element matching `#id`, `.class`,
/// `tag`, `tag#id`, `tag.class`, or `[attr=val]`.
pub fn extract_selector_text(html: &str, selector: &str) -> Option<String> {
    let sel = selector.trim();
    if sel.is_empty() {
        return None;
    }
    let (tag_req, id_req, class_req, attr_req): (
        Option<String>,
        Option<String>,
        Option<String>,
        Option<(String, Option<String>)>,
    ) = if sel.starts_with('[') && sel.ends_with(']') {
        let inner = &sel[1..sel.len() - 1];
        if let Some((k, v)) = inner.split_once('=') {
            let v_clean = v.trim().trim_matches('"').trim_matches('\'').to_string();
            (None, None, None, Some((k.trim().to_string(), Some(v_clean))))
        } else {
            (None, None, None, Some((inner.trim().to_string(), None)))
        }
    } else if let Some(id) = sel.strip_prefix('#') {
        (None, Some(id.to_string()), None, None)
    } else if let Some(cls) = sel.strip_prefix('.') {
        (None, None, Some(cls.to_string()), None)
    } else if let Some((t, id)) = sel.split_once('#') {
        (Some(t.to_ascii_lowercase()), Some(id.to_string()), None, None)
    } else if let Some((t, cls)) = sel.split_once('.') {
        (Some(t.to_ascii_lowercase()), None, Some(cls.to_string()), None)
    } else {
        (Some(sel.to_ascii_lowercase()), None, None, None)
    };

    let lower = html.to_ascii_lowercase();
    let mut pos = 0usize;
    while let Some(off) = html[pos..].find('<') {
        let lt = pos + off;
        let tail_orig = &html[lt..];
        let tail_lower = &lower[lt..];
        if tail_lower.starts_with("<!--") {
            pos = tail_lower.find("-->").map_or(html.len(), |i| lt + i + 3);
            continue;
        }
        let Some(gt_rel) = tail_orig.find('>') else {
            break;
        };
        let open_end = lt + gt_rel + 1;
        pos = open_end;
        let inside_orig = &tail_orig[1..gt_rel];
        let inside_lower = &tail_lower[1..gt_rel];
        if inside_orig.starts_with('/') || inside_orig.starts_with('!') {
            continue;
        }
        let tag_len = inside_lower
            .find(|c: char| c.is_whitespace() || c == '/')
            .unwrap_or(inside_lower.len());
        let tag = &inside_lower[..tag_len];
        if tag.is_empty() {
            continue;
        }
        let attrs_orig = &inside_orig[tag_len..];
        let attrs_lower = &inside_lower[tag_len..];
        if tag_req.as_deref().is_some_and(|want| want != tag) {
            continue;
        }
        if id_req
            .as_deref()
            .is_some_and(|want| !attr_matches(attrs_lower, attrs_orig, "id", Some(want)))
        {
            continue;
        }
        if class_req
            .as_deref()
            .is_some_and(|want| !attr_matches(attrs_lower, attrs_orig, "class", Some(want)))
        {
            continue;
        }
        if let Some((ref ak, ref av)) = attr_req {
            if !attr_matches(attrs_lower, attrs_orig, ak, av.as_deref()) {
                continue;
            }
        }
        if inside_orig.trim_end().ends_with('/') {
            return Some(String::new());
        }
        // Scan forward for matching </tag> accounting for nested <tag ...>.
        let open_pat = format!("<{tag}");
        let close_pat = format!("</{tag}");
        let mut depth = 1usize;
        let mut scan = open_end;
        let mut body_end = html.len();
        while scan < html.len() {
            let next_open = lower[scan..].find(&open_pat).map(|i| scan + i);
            let next_close = lower[scan..].find(&close_pat).map(|i| scan + i);
            match (next_open, next_close) {
                (_, None) => break,
                (Some(o), Some(c)) if o < c => {
                    let after = lower[o + open_pat.len()..].chars().next();
                    if matches!(after, Some('>' | '/' | ' ' | '\t' | '\n' | '\r')) {
                        depth += 1;
                    }
                    scan = o + open_pat.len();
                }
                (_, Some(c)) => {
                    let after = lower[c + close_pat.len()..].chars().next();
                    if matches!(after, Some('>' | ' ' | '\t' | '\n' | '\r')) {
                        depth -= 1;
                        if depth == 0 {
                            body_end = c;
                            break;
                        }
                    }
                    scan = c + close_pat.len();
                }
            }
        }
        return Some(html_to_text(&html[open_end..body_end]));
    }
    None
}

/// Strip HTML to whitespace-collapsed text (drops script/style/comments).
fn html_to_text(html: &str) -> String {
    // Lowercase once. ASCII lowercasing keeps byte lengths, so every index found
    // in `lower` is a char boundary in `html`. The old per-tag `rest[..9]` was a
    // byte slice that panicked (aborting Flux) whenever byte 9 fell inside a
    // multi-byte char (`<li>Привет`, `<br>日本語`), and re-lowercasing the rest
    // of the document for every <script>/<style> made extraction quadratic.
    let lower = html.to_ascii_lowercase();
    let mut out = String::with_capacity(html.len() / 2);
    let mut pos = 0;
    while let Some(off) = html[pos..].find('<') {
        let lt = pos + off;
        out.push_str(&html[pos..lt]);
        let tail = &lower[lt..];
        pos = if tail.starts_with("<script") {
            tail.find("</script>")
                .map_or(html.len(), |i| lt + i + "</script>".len())
        } else if tail.starts_with("<style") {
            tail.find("</style>")
                .map_or(html.len(), |i| lt + i + "</style>".len())
        } else if tail.starts_with("<!--") {
            tail.find("-->").map_or(html.len(), |i| lt + i + 3)
        } else if let Some(gt) = tail.find('>') {
            out.push(' '); // a tag boundary is a word boundary
            lt + gt + 1
        } else {
            html.len()
        };
    }
    out.push_str(&html[pos..]);
    let decoded = decode_entities(&out);
    decoded.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn decode_entities(s: &str) -> String {
    s.replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&apos;", "'")
        .replace("&nbsp;", " ")
        .replace("&mdash;", "—")
        .replace("&ndash;", "–")
}

/// ~45-word passages (verbatim slices) for embedding-based diffing.
fn passages(text: &str) -> Vec<String> {
    const WORDS_PER: usize = 45;
    let mut out = Vec::new();
    let mut start = 0usize;
    let mut words = 0usize;
    let mut in_word = false;
    let mut i = 0usize;
    for c in text.chars() {
        if !c.is_whitespace() {
            in_word = true;
        } else if in_word {
            in_word = false;
            words += 1;
            if words >= WORDS_PER {
                let seg = text[start..i].trim();
                if seg.split_whitespace().count() >= 5 {
                    out.push(seg.to_string());
                    if out.len() >= MAX_PASSAGES {
                        return out;
                    }
                }
                start = i;
                words = 0;
            }
        }
        i += c.len_utf8();
    }
    let seg = text[start..].trim();
    if seg.split_whitespace().count() >= 5 {
        out.push(seg.to_string());
    }
    out
}

fn cosine(a: &[f32], b: &[f32]) -> f32 {
    a.iter().zip(b.iter()).map(|(x, y)| x * y).sum()
}

fn max_cos(v: &[f32], set: &[Vec<f32>]) -> f32 {
    set.iter().map(|w| cosine(v, w)).fold(0.0_f32, f32::max)
}

/// Semantic diff: passages in `current` not in `baseline` (added) and vice-versa
/// (removed). Blocking (embeds passages) — call off-thread.
fn diff(baseline: &str, current: &str) -> (Vec<String>, Vec<String>) {
    let old_p = passages(baseline);
    let new_p = passages(current);
    if new_p.is_empty() {
        return (Vec::new(), Vec::new());
    }
    let kind = embedding::current();
    let old_v = embedding::embed_batch(&old_p, kind).unwrap_or_default();
    let new_v = embedding::embed_batch(&new_p, kind).unwrap_or_default();
    compare(&old_p, &old_v, &new_p, &new_v)
}

/// The rest of [`diff`], once both sides are embedded (no vectors for a side
/// whose batch failed).
fn compare(
    old_p: &[String],
    old_v: &[Vec<f32>],
    new_p: &[String],
    new_v: &[Vec<f32>],
) -> (Vec<String>, Vec<String>) {
    // Either side failing reports nothing rather than noise. Scored against no
    // baseline vectors, every new passage read as "added", and a change
    // notification fired for a page that hadn't changed.
    if new_v.len() != new_p.len() || old_v.len() != old_p.len() {
        return (Vec::new(), Vec::new());
    }
    let added: Vec<String> = new_p
        .iter()
        .enumerate()
        .filter(|(i, _)| max_cos(&new_v[*i], old_v) < MATCH_THRESHOLD)
        .map(|(_, p)| p.clone())
        .take(MAX_REPORTED)
        .collect();
    let removed: Vec<String> = old_p
        .iter()
        .enumerate()
        .filter(|(i, _)| max_cos(&old_v[*i], new_v) < MATCH_THRESHOLD)
        .map(|(_, p)| p.clone())
        .take(MAX_REPORTED)
        .collect();
    (added, removed)
}

/// Exact/price diff for short spans (prices, stock badges) or explicit `price`/`exact` modes;
/// falls back to semantic passage diff otherwise.
pub fn diff_watch(baseline: &str, current: &str, notify_mode: &str) -> (Vec<String>, Vec<String>) {
    let base_trim = baseline.trim();
    let cur_trim = current.trim();
    if cur_trim.is_empty() {
        return (Vec::new(), Vec::new());
    }
    let short_target =
        base_trim.split_whitespace().count() < 5 || cur_trim.split_whitespace().count() < 5;
    if matches!(notify_mode, "price" | "exact") || short_target {
        if base_trim == cur_trim {
            return (Vec::new(), Vec::new());
        }
        return (vec![cur_trim.to_string()], vec![base_trim.to_string()]);
    }
    diff(baseline, current)
}

/// One check: fetch + diff against the baseline.
fn check_one(
    url: &str,
    baseline: &str,
    selector: Option<&str>,
    notify_mode: &str,
) -> Result<(String, Vec<String>, Vec<String>), String> {
    let current = fetch_watch_text(url, selector)?;
    if baseline.is_empty() {
        return Ok((current, Vec::new(), Vec::new())); // seed baseline, no change
    }
    let (added, removed) = diff_watch(baseline, &current, notify_mode);
    Ok((current, added, removed))
}

// ─── Commands ────────────────────────────────────────────────────────────────

#[tauri::command]
pub fn watch_list(store: State<'_, WatchStore>) -> Vec<WatchItem> {
    store.list()
}

#[tauri::command]
pub fn watch_is_watched(store: State<'_, WatchStore>, url: String) -> bool {
    store.is_watched(&url)
}

#[tauri::command]
pub async fn watch_add(
    store: State<'_, WatchStore>,
    url: String,
    title: String,
    interval_secs: Option<u64>,
) -> Result<WatchItem, String> {
    let store = (*store).clone();
    tauri::async_runtime::spawn_blocking(move || store.add(url, title, interval_secs))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn watch_update_options(
    store: State<'_, WatchStore>,
    id: u64,
    selector: Option<String>,
    cloud_enabled: Option<bool>,
    notify_mode: Option<String>,
) -> Result<Option<WatchItem>, String> {
    let store = (*store).clone();
    tauri::async_runtime::spawn_blocking(move || {
        store.update_options(id, selector, cloud_enabled, notify_mode)
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn watch_set_cloud_endpoint(
    store: State<'_, WatchStore>,
    endpoint: Option<String>,
    bearer: Option<String>,
) -> Result<(), String> {
    store.set_cloud_endpoint(endpoint, bearer)
}

#[tauri::command]
pub async fn watch_sync_cloud(store: State<'_, WatchStore>) -> Result<usize, String> {
    let store = (*store).clone();
    tauri::async_runtime::spawn_blocking(move || store.sync_cloud())
        .await
        .map_err(|e| e.to_string())?
}

// Both rewrite the whole store (every baseline) and fsync it, and may wait on a
// scheduler save: off the main thread.
#[tauri::command]
pub async fn watch_remove(store: State<'_, WatchStore>, id: u64) -> Result<(), String> {
    let store = (*store).clone();
    tauri::async_runtime::spawn_blocking(move || store.remove(id))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn watch_mark_seen(store: State<'_, WatchStore>, id: u64) -> Result<(), String> {
    let store = (*store).clone();
    tauri::async_runtime::spawn_blocking(move || store.mark_seen(id))
        .await
        .map_err(|e| e.to_string())
}

/// Force an immediate check (the ↻ button). Returns the updated item.
#[tauri::command]
pub async fn watch_check_now(
    store: State<'_, WatchStore>,
    id: u64,
) -> Result<Option<WatchItem>, String> {
    let store = (*store).clone();
    let Some((url, baseline, selector, notify_mode)) = store.url_baseline_and_opts(id) else {
        return Ok(None);
    };
    let result = tauri::async_runtime::spawn_blocking(move || {
        check_one(&url, &baseline, selector.as_deref(), &notify_mode)
    })
    .await
    .map_err(|e| e.to_string())?;
    store.apply(id, result);
    Ok(store.list().into_iter().find(|i| i.id == id))
}

/// Background scheduler: every minute, check any watch that's due; on a real
/// change, emit `flux://watch-changed` + an OS notification (mirrors reminders).
pub fn start_scheduler(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(60)).await;
            let Some(store) = app.try_state::<WatchStore>().map(|s| (*s).clone()) else {
                continue;
            };
            for id in store.due_ids() {
                let Some((url, baseline, selector, notify_mode)) = store.url_baseline_and_opts(id)
                else {
                    continue;
                };
                let result = match tauri::async_runtime::spawn_blocking(move || {
                    check_one(&url, &baseline, selector.as_deref(), &notify_mode)
                })
                .await
                {
                    Ok(r) => r,
                    Err(_) => continue,
                };
                if let Some(item) = store.apply(id, result) {
                    let _ = app.emit("flux://watch-changed", &item);
                    let n_add = item.added.len();
                    let n_rem = item.removed.len();
                    let _ = app
                        .notification()
                        .builder()
                        .title("Flux — page changed")
                        .body(format!("{} updated (+{n_add} / −{n_rem})", item.title))
                        .show();
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn html_to_text_strips_tags_and_scripts() {
        let html = "<html><head><style>.a{color:red}</style></head><body><h1>Hi</h1>\
                    <script>alert('x')</script><p>Hello&nbsp;world &amp; more</p></body></html>";
        let t = html_to_text(html);
        assert!(t.contains("Hi"));
        assert!(t.contains("Hello world & more"));
        assert!(!t.contains("alert"));
        assert!(!t.contains("color:red"));
    }

    #[test]
    fn html_to_text_handles_multibyte_text_right_after_a_tag() {
        // Byte 9 falls inside a multi-byte char in each of these, which used to
        // panic and abort the browser.
        assert_eq!(html_to_text("<li>Привет мир</li>"), "Привет мир");
        assert_eq!(html_to_text("<br>日本語"), "日本語");
        assert_eq!(html_to_text("<p>Hi 👋</p>"), "Hi 👋");
        assert_eq!(html_to_text("<SCRIPT>x()</SCRIPT><em>don’t</em>"), "don’t");
    }

    fn entry(id: u64) -> WatchEntry {
        WatchEntry {
            id,
            url: format!("https://a.test/{id}"),
            title: String::new(),
            interval_secs: DEFAULT_INTERVAL,
            created_ms: 0,
            last_checked_ms: 0,
            last_change_ms: 0,
            baseline: "page text ".repeat(50_000),
            added: Vec::new(),
            removed: Vec::new(),
            error: None,
            seen: false,
            selector: None,
            cloud_enabled: false,
            notify_mode: default_notify_mode(),
        }
    }

    fn saved(path: &std::path::Path) -> Vec<WatchEntry> {
        serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
    }

    #[test]
    fn an_unreadable_store_is_set_aside_not_saved_over() {
        let dir = std::env::temp_dir().join(format!("flux-watch-torn-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("watches.json");
        // What a write cut short leaves behind.
        let full = serde_json::to_string(&vec![entry(1), entry(2)]).unwrap();
        let torn = &full[..full.len() / 2];
        std::fs::write(&path, torn).unwrap();

        let store = WatchStore::restore(path.clone());
        assert!(store.list().is_empty());
        store.remove(1); // any save
        let aside = std::fs::read_to_string(dir.join("watches.json.corrupt")).unwrap();
        assert_eq!(aside, torn, "the old file is kept, not written over");
        assert!(saved(&path).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn concurrent_saves_leave_the_newest_whole_snapshot() {
        let dir = std::env::temp_dir().join(format!("flux-watch-race-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("watches.json");
        let all: Vec<WatchEntry> = (1..=8).map(entry).collect();
        std::fs::write(&path, serde_json::to_string(&all).unwrap()).unwrap();

        let store = WatchStore::restore(path.clone());
        // Whatever moment a crash picks, the file on disk must parse: watch it
        // the whole time the saves run.
        let done = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let reader = {
            let (path, done) = (path.clone(), done.clone());
            std::thread::spawn(move || {
                while !done.load(std::sync::atomic::Ordering::Relaxed) {
                    let s = std::fs::read_to_string(&path).unwrap();
                    assert!(
                        serde_json::from_str::<Vec<WatchEntry>>(&s).is_ok(),
                        "torn file"
                    );
                }
            })
        };
        let start = Arc::new(std::sync::Barrier::new(8));
        let removers: Vec<_> = (1..=8)
            .map(|id| {
                let (store, start) = (store.clone(), start.clone());
                std::thread::spawn(move || {
                    start.wait();
                    store.remove(id);
                })
            })
            .collect();
        for r in removers {
            r.join().unwrap();
        }
        done.store(true, std::sync::atomic::Ordering::Relaxed);
        reader.join().unwrap();
        // And the last write saw every removal: no stale snapshot landing last
        // and bringing a removed watch back.
        assert!(saved(&path).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn adding_one_url_twice_at_once_makes_one_watch() {
        // A double click: the second add passes the first check while the
        // first is still fetching. The fetches wait for each other here, so the
        // two adds always overlap.
        let store = WatchStore {
            inner: Arc::default(),
            path: Arc::new(None),
            cloud: Arc::default(),
            cloud_path: Arc::new(None),
            save_lock: Arc::default(),
        };
        let both_fetching = Arc::new(std::sync::Barrier::new(2));
        let adds: Vec<_> = (0..2)
            .map(|_| {
                let (store, both_fetching) = (store.clone(), both_fetching.clone());
                std::thread::spawn(move || {
                    let url = "https://a.test/".to_string();
                    store.add_fetched(url, String::new(), None, |_| {
                        both_fetching.wait();
                        Ok("page text".into())
                    })
                })
            })
            .collect();
        let ids: Vec<u64> = adds.into_iter().map(|a| a.join().unwrap().id).collect();
        assert_eq!(store.list().len(), 1);
        assert_eq!(ids[0], ids[1], "both clicks get the same watch");
    }

    #[test]
    fn a_failed_embedding_on_either_side_reports_no_change() {
        let old_p = vec!["our refund policy allows cancellation within thirty days".to_string()];
        let new_p = vec!["we launched an enterprise tier with single sign on".to_string()];
        let v = vec![vec![1.0_f32, 0.0]];
        let nothing = (Vec::<String>::new(), Vec::<String>::new());
        // The baseline's batch failing (Ollama restarting, say) used to score
        // every new passage against nothing: the whole page "added".
        assert_eq!(compare(&old_p, &[], &new_p, &v), nothing);
        assert_eq!(compare(&old_p, &v, &new_p, &[]), nothing);
        // A baseline too short for a passage is still "nothing before".
        assert_eq!(compare(&[], &[], &new_p, &v).0, new_p);
    }

    #[test]
    fn diff_detects_added_and_removed_sections() {
        let base = "The pricing is ten dollars per month for the basic plan with email support included. \
                    Our refund policy allows cancellation within thirty days for a full refund no questions asked.";
        let new = "The pricing is ten dollars per month for the basic plan with email support included. \
                   We have launched a brand new enterprise tier with single sign on audit logs and priority phone support.";
        let (added, removed) = diff(base, new);
        assert!(
            added
                .iter()
                .any(|p| p.to_lowercase().contains("enterprise")),
            "added: {added:?}"
        );
        assert!(
            removed.iter().any(|p| p.to_lowercase().contains("refund")),
            "removed: {removed:?}"
        );
    }

    #[test]
    fn selector_targeted_price_diff_detects_mutation_cleanly() {
        let html_v1 = r#"<html><body><div class="hero"><h1>Widget</h1><span id="price" data-testid="price">$49.99</span><div class="status-badge">In Stock</div></div></body></html>"#;
        let html_v2 = r#"<html><body><div class="hero"><h1>Widget</h1><span id="price" data-testid="price">$39.99</span><div class="status-badge">Low Stock</div></div></body></html>"#;
        assert_eq!(extract_selector_text(html_v1, "#price").as_deref(), Some("$49.99"));
        assert_eq!(
            extract_selector_text(html_v1, ".status-badge").as_deref(),
            Some("In Stock")
        );
        assert_eq!(
            extract_selector_text(html_v2, "[data-testid=price]").as_deref(),
            Some("$39.99")
        );
        let base = extract_selector_text(html_v1, "#price").unwrap();
        let cur = extract_selector_text(html_v2, "#price").unwrap();
        let (added, removed) = diff_watch(&base, &cur, "price");
        assert_eq!(added, vec!["$39.99"]);
        assert_eq!(removed, vec!["$49.99"]);
    }

    #[test]
    fn cloud_watch_definitions_serialize_and_push_to_mock_worker() {
        use std::io::{Read, Write};
        use std::net::TcpListener;

        let dir = std::env::temp_dir().join(format!("flux-watch-cloud-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let store = WatchStore::restore(dir.join("watches.json"));
        let w1 = store.add_fetched("https://shop.test/item".into(), "Item".into(), Some(900), |_| {
            Ok("$49.99".into())
        });
        let _w2 = store.add_fetched("https://local.test/doc".into(), "Local".into(), Some(3600), |_| {
            Ok("Local only".into())
        });
        let updated = store
            .update_options(
                w1.id,
                Some("#price".into()),
                Some(true),
                Some("price".into()),
            )
            .unwrap();
        assert!(updated.cloud_enabled);
        assert_eq!(updated.selector.as_deref(), Some("#price"));
        assert_eq!(updated.notify_mode, "price");

        let defs = store.export_cloud_definitions();
        assert_eq!(defs.len(), 1);
        assert_eq!(defs[0].url, "https://shop.test/item");
        assert_eq!(defs[0].selector.as_deref(), Some("#price"));
        assert_eq!(defs[0].notify_mode, "price");

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let (mut conn, _) = listener.accept().unwrap();
            let _ = conn.set_read_timeout(Some(Duration::from_secs(2)));
            let mut raw = Vec::new();
            let mut chunk = [0u8; 2048];
            let mut header_end = None;
            let mut expected_total = None;
            loop {
                let n = conn.read(&mut chunk).unwrap_or(0);
                if n == 0 {
                    break;
                }
                raw.extend_from_slice(&chunk[..n]);
                if header_end.is_none() {
                    if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                        header_end = Some(pos + 4);
                        let hdr = String::from_utf8_lossy(&raw[..pos]).to_ascii_lowercase();
                        let cl = hdr
                            .lines()
                            .find_map(|l| l.strip_prefix("content-length:"))
                            .and_then(|v| v.trim().parse::<usize>().ok())
                            .unwrap_or(0);
                        expected_total = Some(pos + 4 + cl);
                    }
                }
                if let Some(total) = expected_total {
                    if raw.len() >= total {
                        break;
                    }
                }
            }
            let req = String::from_utf8_lossy(&raw).into_owned();
            let _ = conn.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok");
            let _ = conn.flush();
            req
        });

        store
            .set_cloud_endpoint(
                Some(format!("http://127.0.0.1:{}", addr.port())),
                Some("secret-tok".into()),
            )
            .unwrap();
        let count = store.sync_cloud().unwrap();
        assert_eq!(count, 1);
        let raw_req = server.join().unwrap();
        assert!(raw_req.starts_with("PUT /v1/watches "), "{raw_req}");
        assert!(
            raw_req.to_ascii_lowercase().contains("authorization: bearer secret-tok"),
            "{raw_req}"
        );
        assert!(raw_req.contains("#price") && raw_req.contains("\"price\""), "{raw_req}");
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod hostile_input {
    use super::*;

    const SAMPLES: &[&str] = &[
        "<!doctype html><html><head><title>T</title><style>p{color:red}</style><script>var a='<p>not text</p>';</script></head><body><h1>Héading 日本語</h1><p>One &amp; two &lt;three&gt; &#8212; &nbsp;four</p><!-- a comment --><ul><li>a</li><li>b</li></ul></body></html>",
        "<p>unclosed <b>bold <i>italic<script>x</script <style>y</p>&unknown; &#xZZ; &#99999999;",
    ];

    #[test]
    fn a_hostile_watched_page_neither_panics_nor_hangs() {
        crate::hostile::survives("watched page", SAMPLES, |html| {
            let _ = html_to_text(html);
        });
    }
}
