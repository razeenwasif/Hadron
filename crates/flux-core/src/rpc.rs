//! Browser-context bridge for the embedded terminal (BACKLOG #65/#4).
//!
//! A `flux` CLI run *inside* the terminal needs the active page's content, but
//! it's a separate process — and it was once a process in another OS entirely
//! (the terminal used to be WSL, whose network namespace can't reach a
//! Windows-side loopback socket). So the bridge is a plain file: Flux writes the
//! active tab's context to `<app_data>/rpc/active.json`, and the CLI reads it.
//! The path reaches the shell as `FLUX_RPC_DIR` — inherited like any other
//! variable now that the Windows shell is MSYS2 bash, a native child process.
//! The CLI side lives in `cli.rs`.
//!
//! Only *browser* tabs produce context; switching to a terminal/files tab keeps
//! the last page's context (you usually want the page you were just looking at).
//! Private tabs write a `{ "private": true }` stub — no URL/text on disk.

// This module reads what a page, a model or another process wrote, and the
// release build aborts on a panic. Slicing or indexing by a number that might
// not be a character boundary, or might be past the end, is how that has
// happened: here it doesn't compile under clippy. Use `get`, and say what a
// miss means. (Tests may index what they built themselves.)
#![cfg_attr(not(test), deny(clippy::string_slice, clippy::indexing_slicing))]

use std::path::PathBuf;

use serde::Serialize;
use tauri::Manager;

use crate::state::FluxState;
use crate::state::TabKind;

/// Where the active-page context file lives (managed state so `terminal_env`
/// and the spawner can hand it to the shell).
pub struct RpcDir(pub PathBuf);

impl RpcDir {
    pub fn dir(&self) -> &std::path::Path {
        &self.0
    }
    fn active_path(&self) -> PathBuf {
        self.0.join("active.json")
    }
}

#[derive(Serialize)]
struct ActiveContext {
    tab_id: u64,
    url: String,
    title: String,
    private: bool,
    /// `captured_at_ms` of the snapshot (0 if none yet).
    captured_ms: u64,
    text: String,
    /// Absolute http(s) links found on the page, deduped + capped.
    links: Vec<String>,
}

/// What the last `publish_active` wrote: tab, snapshot time, private. The same
/// snapshot of the same tab is the same file, so a repeat is skipped.
static LAST_WRITTEN: parking_lot::Mutex<Option<(u64, u64, bool)>> = parking_lot::Mutex::new(None);
/// Bumped per `publish_active`: a write that finishes after a newer one started
/// is dropped rather than landing over it.
static GENERATION: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// Recompute + atomically write `active.json` from the current active tab.
/// Called on `dom_publish` (active tab) and on tab switch, both on the UI thread,
/// so the link scan and the write happen on a worker. No-op without an
/// `RpcDir`. Keeps the last browser context when the active tab isn't a browser.
pub fn publish_active(app: &tauri::AppHandle) {
    let Some(dir) = app.try_state::<RpcDir>() else {
        return;
    };
    let state = app.state::<FluxState>();
    let Some(id) = state.active_tab() else { return };
    let Some(tab) = state.tabs.get(&id) else {
        return;
    };
    if tab.kind != TabKind::Browser {
        return; // terminal/files tab → leave the last page's context in place
    }

    let ctx = if tab.private {
        // Private tabs leave no trace on disk.
        ActiveContext {
            tab_id: id,
            url: String::new(),
            title: String::new(),
            private: true,
            captured_ms: 0,
            text: String::new(),
            links: Vec::new(),
        }
    } else {
        let snap = state
            .dom_cache
            .get(&id)
            .map(|s| std::sync::Arc::clone(s.value()));
        let Some(snap) = snap else { return }; // no snapshot yet → keep last
        let key = (id, snap.captured_at_ms, false);
        if *LAST_WRITTEN.lock() == Some(key) {
            return;
        }
        let (url, title) = (tab.url.clone(), tab.title.clone());
        drop(tab);
        let path = dir.active_path();
        let generation = GENERATION.fetch_add(1, std::sync::atomic::Ordering::AcqRel) + 1;
        tauri::async_runtime::spawn_blocking(move || {
            let ctx = ActiveContext {
                tab_id: id,
                url,
                title,
                private: false,
                captured_ms: snap.captured_at_ms,
                text: snap.text.to_string(),
                links: extract_links(&snap.html),
            };
            if GENERATION.load(std::sync::atomic::Ordering::Acquire) == generation {
                write_atomic(&path, &ctx);
                *LAST_WRITTEN.lock() = Some(key);
            }
        });
        return;
    };
    drop(tab);
    let key = (id, 0, true);
    if *LAST_WRITTEN.lock() == Some(key) {
        return;
    }
    GENERATION.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
    write_atomic(&dir.active_path(), &ctx);
    *LAST_WRITTEN.lock() = Some(key);
}

/// Serialize + write via a temp file then rename, so a reader never sees a
/// half-written file.
fn write_atomic(path: &std::path::Path, ctx: &ActiveContext) {
    let Ok(json) = serde_json::to_string(ctx) else {
        return;
    };
    let tmp = path.with_extension("json.tmp");
    if std::fs::write(&tmp, json.as_bytes()).is_ok() {
        let _ = std::fs::rename(&tmp, path); // replaces on all platforms
    }
}

/// Extract absolute http(s) hrefs from captured HTML — deduped, capped. A simple
/// scan (no HTML parser dependency); good enough for `flux extract-json | jq`.
fn extract_links(html: &str) -> Vec<String> {
    const CAP: usize = 500;
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for (i, _) in html.match_indices("href=") {
        // What follows `href=`: a quote, then the address up to its match.
        let Some(rest) = html.get(i + "href=".len()..) else {
            continue;
        };
        let quote = match rest.as_bytes().first() {
            Some(b'"') => '"',
            Some(b'\'') => '\'',
            _ => continue,
        };
        let Some(rest) = rest.get(1..) else {
            continue;
        };
        let Some(href) = rest.find(quote).and_then(|end| rest.get(..end)) else {
            continue;
        };
        if (href.starts_with("http://") || href.starts_with("https://")) && seen.insert(href) {
            out.push(href.to_string());
            if out.len() >= CAP {
                break;
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_absolute_links_deduped() {
        // r##"…"## because the content contains `"#` (href="#frag").
        let html = r##"<a href="https://a.com/x">A</a><a href='https://b.com'>B</a>
            <a href="/relative">rel</a><a href="https://a.com/x">dup</a><a href="#frag">f</a>"##;
        let links = extract_links(html);
        assert_eq!(
            links,
            vec!["https://a.com/x".to_string(), "https://b.com".to_string()]
        );
    }

    #[test]
    fn ignores_non_http_and_malformed() {
        assert!(extract_links(r#"<a href="mailto:x@y.z">m</a><a href=noquote>n</a>"#).is_empty());
    }
}

#[cfg(test)]
mod hostile_input {
    use super::*;

    const SAMPLES: &[&str] = &[
        "<a href=\"https://example.com/a?b=1&amp;c=2\">one</a> <A HREF='/relative'>two</A> <a href=javascript:void(0)>three</a> <a title=\"x\" href = \"https://日本語.example/パス\">four</a>",
        "<a href=\"unterminated <a href= <a href=\"\"> <a>",
    ];

    #[test]
    fn hostile_page_markup_neither_panics_nor_hangs_the_link_scan() {
        crate::hostile::survives("link scan", SAMPLES, |html| {
            let _ = extract_links(html);
        });
    }
}
