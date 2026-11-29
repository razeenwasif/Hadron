//! Hadron MCP server (`hadron --mcp`) — Model Context Protocol over stdio JSON-RPC 2.0.
//!
//! Exposes read-only browser context (active page, open tabs, bookmarks, history,
//! indexed PDF text), controlled navigation (`hadron_open_url`), and Neutron file
//! system inspection (`list`, `fuzzy_find`, `preview`, `places`) to external MCP clients
//! without launching a GUI window.

#![cfg_attr(not(test), deny(clippy::string_slice, clippy::indexing_slicing))]

use std::io::{self, BufRead, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use flux_neutron::{ListOptions, NeutronEngine, SortBy, SortDir};
use serde::Deserialize;
use serde_json::{json, Value};

const PROTOCOL_VERSION: &str = "2024-11-05";
const DEFAULT_DATA_DIR_ID: &str = "dev.flux.browser";

/// Resolved path to Hadron's local application data directory.
/// Honors `FLUX_DATA_DIR` first, then standard per-OS app-data locations.
pub fn resolve_data_dir() -> PathBuf {
    if let Some(dir) = std::env::var_os("FLUX_DATA_DIR").filter(|s| !s.is_empty()) {
        return PathBuf::from(dir);
    }
    #[cfg(target_os = "macos")]
    {
        if let Some(home) = std::env::var_os("HOME").filter(|s| !s.is_empty()) {
            return PathBuf::from(home)
                .join("Library")
                .join("Application Support")
                .join(DEFAULT_DATA_DIR_ID);
        }
    }
    #[cfg(target_os = "windows")]
    {
        if let Some(appdata) = std::env::var_os("APPDATA").filter(|s| !s.is_empty()) {
            return PathBuf::from(appdata).join(DEFAULT_DATA_DIR_ID);
        }
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        if let Some(xdg) = std::env::var_os("XDG_DATA_HOME").filter(|s| !s.is_empty()) {
            return PathBuf::from(xdg).join(DEFAULT_DATA_DIR_ID);
        }
        if let Some(home) = std::env::var_os("HOME").filter(|s| !s.is_empty()) {
            return PathBuf::from(home)
                .join(".local")
                .join("share")
                .join(DEFAULT_DATA_DIR_ID);
        }
    }
    PathBuf::from(DEFAULT_DATA_DIR_ID)
}

/// Run the stdio JSON-RPC 2.0 MCP server loop until EOF.
pub fn serve_stdio() {
    let data_dir = resolve_data_dir();
    let engine = Arc::new(NeutronEngine::new());
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut out = io::BufWriter::new(stdout.lock());

    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let resp = match serde_json::from_str::<Value>(trimmed) {
            Ok(req) => handle_request_with_engine(&req, &data_dir, &engine),
            Err(e) => Some(json!({
                "jsonrpc": "2.0",
                "id": Value::Null,
                "error": { "code": -32700, "message": format!("Parse error: {e}") }
            })),
        };
        if let Some(payload) = resp {
            if serde_json::to_writer(&mut out, &payload).is_err()
                || out.write_all(b"\n").is_err()
                || out.flush().is_err()
            {
                break;
            }
        }
    }
}

/// Handle a single JSON-RPC 2.0 request against `data_dir` using a fresh `NeutronEngine`.
/// Returns `None` for notifications (no `id` field or `notifications/*` without `id`).
pub fn handle_request(req: &Value, data_dir: &Path) -> Option<Value> {
    let engine = NeutronEngine::new();
    handle_request_with_engine(req, data_dir, &engine)
}

fn handle_request_with_engine(
    req: &Value,
    data_dir: &Path,
    engine: &NeutronEngine,
) -> Option<Value> {
    let id = req.get("id").cloned();
    let method = req.get("method").and_then(Value::as_str).unwrap_or("");

    // JSON-RPC notifications omit `id`; never emit a response frame for them.
    if id.is_none() || method == "notifications/initialized" || method == "notifications/cancelled" {
        return None;
    }
    let id = id.unwrap_or(Value::Null);
    if method.is_empty() {
        return Some(err_resp(id, -32600, "Invalid Request: missing method"));
    }

    match method {
        "initialize" => Some(ok_resp(
            id,
            json!({
                "protocolVersion": PROTOCOL_VERSION,
                "capabilities": { "tools": {} },
                "serverInfo": {
                    "name": "hadron",
                    "version": env!("CARGO_PKG_VERSION")
                }
            }),
        )),
        "ping" => Some(ok_resp(id, json!({}))),
        "tools/list" => Some(ok_resp(id, json!({ "tools": tool_schemas() }))),
        "tools/call" => {
            let params = req.get("params").unwrap_or(&Value::Null);
            let name = params
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or_default();
            if name.is_empty() {
                return Some(err_resp(id, -32602, "Invalid params: missing tool name"));
            }
            let args = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            match call_tool(name, &args, data_dir, engine) {
                Ok(result) => {
                    let text = serde_json::to_string_pretty(&result)
                        .unwrap_or_else(|_| result.to_string());
                    Some(ok_resp(
                        id,
                        json!({
                            "content": [{ "type": "text", "text": text }],
                            "isError": false
                        }),
                    ))
                }
                Err(msg) => Some(ok_resp(
                    id,
                    json!({
                        "content": [{ "type": "text", "text": msg }],
                        "isError": true
                    }),
                )),
            }
        }
        _ => Some(err_resp(id, -32601, &format!("Method not found: {method}"))),
    }
}

fn ok_resp(id: Value, result: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

fn err_resp(id: Value, code: i64, message: &str) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": { "code": code, "message": message }
    })
}

fn tool_schemas() -> Value {
    json!([
        {
            "name": "hadron_get_active_page",
            "description": "Read the active Hadron browser tab's URL, title, extracted visible text, and links. Redacted when the active tab is private.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "max_chars": {
                        "type": "integer",
                        "description": "Maximum number of characters of page text to return (default 8000, max 50000)."
                    }
                }
            }
        },
        {
            "name": "hadron_list_tabs",
            "description": "List open tabs and workspaces in Hadron's session.",
            "inputSchema": {
                "type": "object",
                "properties": {}
            }
        },
        {
            "name": "hadron_open_url",
            "description": "Open an http:// or https:// URL in Hadron.",
            "inputSchema": {
                "type": "object",
                "required": ["url"],
                "properties": {
                    "url": {
                        "type": "string",
                        "description": "Target http:// or https:// URL to open."
                    }
                }
            }
        },
        {
            "name": "hadron_search_bookmarks",
            "description": "Search Hadron's saved bookmarks by title, URL, or folder.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "Optional case-insensitive substring filter." },
                    "limit": { "type": "integer", "description": "Max results (default 25, max 200)." }
                }
            }
        },
        {
            "name": "hadron_search_history",
            "description": "Search Hadron's browsing history by URL or page title.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "Optional case-insensitive substring filter." },
                    "limit": { "type": "integer", "description": "Max results (default 25, max 200)." }
                }
            }
        },
        {
            "name": "hadron_search_pdfs",
            "description": "Search extracted text across PDFs indexed in Hadron.",
            "inputSchema": {
                "type": "object",
                "required": ["query"],
                "properties": {
                    "query": { "type": "string", "description": "Search query to match in PDF title, source, or extracted text." },
                    "limit": { "type": "integer", "description": "Max PDF matches (default 10, max 50)." }
                }
            }
        },
        {
            "name": "hadron_neutron_list",
            "description": "List files and folders in a local directory (or archive:// / remote:// location) via Neutron.",
            "inputSchema": {
                "type": "object",
                "required": ["path"],
                "properties": {
                    "path": { "type": "string", "description": "Directory path (supports ~ expansion)." },
                    "show_hidden": { "type": "boolean", "description": "Include dotfiles (default false)." }
                }
            }
        },
        {
            "name": "hadron_neutron_fuzzy_find",
            "description": "Fuzzy-find files and directories beneath a root path via Neutron.",
            "inputSchema": {
                "type": "object",
                "required": ["root", "query"],
                "properties": {
                    "root": { "type": "string", "description": "Root directory path to search." },
                    "query": { "type": "string", "description": "Fuzzy filename query." },
                    "limit": { "type": "integer", "description": "Max results (default 40, max 200)." }
                }
            }
        },
        {
            "name": "hadron_neutron_preview",
            "description": "Inspect file metadata and text preview via Neutron.",
            "inputSchema": {
                "type": "object",
                "required": ["path"],
                "properties": {
                    "path": { "type": "string", "description": "File or folder path." }
                }
            }
        },
        {
            "name": "hadron_neutron_places",
            "description": "List known user folders, Neutron pins, mounted drives, and cloud folders.",
            "inputSchema": {
                "type": "object",
                "properties": {}
            }
        }
    ])
}

fn call_tool(
    name: &str,
    args: &Value,
    data_dir: &Path,
    engine: &NeutronEngine,
) -> Result<Value, String> {
    match name {
        "hadron_get_active_page" => tool_active_page(args, data_dir),
        "hadron_list_tabs" => tool_list_tabs(data_dir),
        "hadron_open_url" => tool_open_url(args),
        "hadron_search_bookmarks" => tool_search_bookmarks(args, data_dir),
        "hadron_search_history" => tool_search_history(args, data_dir),
        "hadron_search_pdfs" => tool_search_pdfs(args, data_dir),
        "hadron_neutron_list" => {
            let path = req_str(args, "path")?;
            let show_hidden = args
                .get("show_hidden")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let listing = engine
                .list_dir(
                    &path,
                    ListOptions {
                        sort_by: SortBy::Name,
                        sort_dir: SortDir::Asc,
                        dirs_first: true,
                        show_hidden,
                        filter: String::new(),
                    },
                )
                .map_err(|e| e.to_string())?;
            serde_json::to_value(listing).map_err(|e| e.to_string())
        }
        "hadron_neutron_fuzzy_find" => {
            let root = req_str(args, "root")?;
            let query = req_str(args, "query")?;
            let limit = clamp_limit(args.get("limit").and_then(Value::as_u64), 40, 200);
            let hits = engine
                .fuzzy_search(&root, &query, limit)
                .map_err(|e| e.to_string())?;
            serde_json::to_value(hits).map_err(|e| e.to_string())
        }
        "hadron_neutron_preview" => {
            let path = req_str(args, "path")?;
            let preview = engine.preview(&path).map_err(|e| e.to_string())?;
            serde_json::to_value(preview).map_err(|e| e.to_string())
        }
        "hadron_neutron_places" => serde_json::to_value(engine.places()).map_err(|e| e.to_string()),
        _ => Err(format!("Unknown tool: {name}")),
    }
}

fn req_str(args: &Value, field: &str) -> Result<String, String> {
    args.get(field)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| format!("Missing required string parameter: {field}"))
}

fn clamp_limit(raw: Option<u64>, default: usize, max: usize) -> usize {
    let n = raw.unwrap_or(default as u64).min(max as u64) as usize;
    n.max(1)
}

fn truncate_chars(s: &str, max_chars: usize) -> (String, bool) {
    if let Some((idx, _)) = s.char_indices().nth(max_chars) {
        let prefix = s.get(..idx).unwrap_or("");
        (prefix.to_string(), true)
    } else {
        (s.to_string(), false)
    }
}

#[derive(Deserialize, Default)]
struct ActiveContextFile {
    #[serde(default)]
    tab_id: u64,
    #[serde(default)]
    url: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    private: bool,
    #[serde(default)]
    captured_ms: u64,
    #[serde(default)]
    text: String,
    #[serde(default)]
    links: Vec<String>,
}

fn tool_active_page(args: &Value, data_dir: &Path) -> Result<Value, String> {
    let path = data_dir.join("rpc").join("active.json");
    let raw = std::fs::read_to_string(&path)
        .map_err(|_| "No active page snapshot found; open a web page in Hadron first.".to_string())?;
    let ctx: ActiveContextFile = serde_json::from_str(&raw)
        .map_err(|e| format!("Failed to parse active page context: {e}"))?;
    if ctx.private {
        return Ok(json!({
            "private": true,
            "redacted": true,
            "message": "Active tab is private; URL and page content are withheld."
        }));
    }
    let max_chars = clamp_limit(args.get("max_chars").and_then(Value::as_u64), 8_000, 50_000);
    let (text, truncated) = truncate_chars(&ctx.text, max_chars);
    let links: Vec<String> = ctx.links.into_iter().take(100).collect();
    Ok(json!({
        "tab_id": ctx.tab_id,
        "url": ctx.url,
        "title": ctx.title,
        "private": false,
        "captured_ms": ctx.captured_ms,
        "text": text,
        "text_truncated": truncated,
        "links": links
    }))
}

#[derive(Deserialize, Default)]
struct SessionFile {
    #[serde(default)]
    tabs: Vec<SessionTab>,
    #[serde(default)]
    active: u64,
    #[serde(default)]
    workspaces: Vec<SessionWorkspace>,
    #[serde(default)]
    active_workspace: u32,
}

#[derive(Deserialize, Default)]
struct SessionTab {
    #[serde(default)]
    id: u64,
    #[serde(default)]
    kind: Value,
    #[serde(default)]
    url: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    pinned: bool,
    #[serde(default)]
    workspace: u32,
    #[serde(default)]
    private: bool,
    #[serde(default)]
    tor: bool,
}

#[derive(Deserialize, Default)]
struct SessionWorkspace {
    #[serde(default)]
    id: u32,
    #[serde(default)]
    name: String,
}

fn tool_list_tabs(data_dir: &Path) -> Result<Value, String> {
    let path = data_dir.join("session.json");
    let raw = std::fs::read_to_string(&path)
        .map_err(|_| "No saved Hadron session found.".to_string())?;
    let sess: SessionFile =
        serde_json::from_str(&raw).map_err(|e| format!("Failed to parse session.json: {e}"))?;
    let tabs: Vec<Value> = sess
        .tabs
        .into_iter()
        .map(|t| {
            let (url, title) = if t.private || t.tor {
                (String::new(), "[Private Tab]".to_string())
            } else {
                (t.url, t.title)
            };
            json!({
                "id": t.id,
                "active": t.id == sess.active,
                "kind": t.kind,
                "url": url,
                "title": title,
                "pinned": t.pinned,
                "workspace": t.workspace,
                "private": t.private,
                "tor": t.tor,
            })
        })
        .collect();
    let workspaces: Vec<Value> = sess
        .workspaces
        .into_iter()
        .map(|w| {
            json!({
                "id": w.id,
                "name": w.name,
                "active": w.id == sess.active_workspace
            })
        })
        .collect();
    Ok(json!({
        "active_tab_id": sess.active,
        "active_workspace_id": sess.active_workspace,
        "workspaces": workspaces,
        "tabs": tabs
    }))
}

/// Validate a URL for `hadron_open_url`. Only `http://` and `https://` are allowed.
pub fn validate_open_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if !(trimmed.starts_with("http://") || trimmed.starts_with("https://")) {
        return Err("Only http:// and https:// URLs can be opened".to_string());
    }
    if trimmed.contains(char::is_control) {
        return Err("URL contains invalid control characters".to_string());
    }
    Ok(trimmed.to_string())
}

fn tool_open_url(args: &Value) -> Result<Value, String> {
    let raw = req_str(args, "url")?;
    let url = validate_open_url(&raw)?;
    let exe = std::env::current_exe().map_err(|e| format!("Cannot locate Hadron binary: {e}"))?;
    let mut cmd = std::process::Command::new(exe);
    cmd.arg(&url)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    cmd.spawn()
        .map_err(|e| format!("Failed to launch Hadron for URL: {e}"))?;
    Ok(json!({ "opened": url }))
}

#[derive(Deserialize)]
struct BookmarkRecord {
    id: u64,
    #[serde(default)]
    title: String,
    #[serde(default)]
    url: String,
    #[serde(default)]
    folder: String,
    #[serde(default)]
    added_ms: u64,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum BookmarkFileShape {
    Envelope { items: Vec<BookmarkRecord> },
    List(Vec<BookmarkRecord>),
}

fn tool_search_bookmarks(args: &Value, data_dir: &Path) -> Result<Value, String> {
    let path = data_dir.join("bookmarks.json");
    if !path.exists() {
        return Ok(json!({ "items": [], "total_matches": 0 }));
    }
    let raw = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
    let parsed: BookmarkFileShape =
        serde_json::from_str(&raw).map_err(|e| format!("Failed to parse bookmarks.json: {e}"))?;
    let items = match parsed {
        BookmarkFileShape::Envelope { items } | BookmarkFileShape::List(items) => items,
    };
    let q = args
        .get("query")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_lowercase();
    let limit = clamp_limit(args.get("limit").and_then(Value::as_u64), 25, 200);
    let mut matches: Vec<Value> = items
        .into_iter()
        .filter(|b| {
            q.is_empty()
                || b.title.to_lowercase().contains(&q)
                || b.url.to_lowercase().contains(&q)
                || b.folder.to_lowercase().contains(&q)
        })
        .map(|b| {
            json!({
                "id": b.id,
                "title": b.title,
                "url": b.url,
                "folder": b.folder,
                "added_ms": b.added_ms,
            })
        })
        .collect();
    let total = matches.len();
    matches.truncate(limit);
    Ok(json!({ "total_matches": total, "items": matches }))
}

#[derive(Deserialize)]
struct HistoryRecord {
    url: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    last_visit_ms: u64,
    #[serde(default)]
    visits: u32,
}

fn tool_search_history(args: &Value, data_dir: &Path) -> Result<Value, String> {
    let path = data_dir.join("history.json");
    if !path.exists() {
        return Ok(json!({ "items": [], "total_matches": 0 }));
    }
    let raw = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
    let mut items: Vec<HistoryRecord> =
        serde_json::from_str(&raw).map_err(|e| format!("Failed to parse history.json: {e}"))?;
    let q = args
        .get("query")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_lowercase();
    let limit = clamp_limit(args.get("limit").and_then(Value::as_u64), 25, 200);
    items.retain(|h| {
        q.is_empty() || h.title.to_lowercase().contains(&q) || h.url.to_lowercase().contains(&q)
    });
    items.sort_unstable_by(|a, b| b.last_visit_ms.cmp(&a.last_visit_ms));
    let total = items.len();
    let out: Vec<Value> = items
        .into_iter()
        .take(limit)
        .map(|h| {
            json!({
                "url": h.url,
                "title": h.title,
                "last_visit_ms": h.last_visit_ms,
                "visits": h.visits,
            })
        })
        .collect();
    Ok(json!({ "total_matches": total, "items": out }))
}

#[derive(Deserialize)]
struct PdfRecord {
    src: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    text: String,
    #[serde(default)]
    ts: u64,
    #[serde(default)]
    ocr: bool,
}

fn tool_search_pdfs(args: &Value, data_dir: &Path) -> Result<Value, String> {
    let query = req_str(args, "query")?;
    let path = data_dir.join("pdf-text.json");
    if !path.exists() {
        return Ok(json!({ "items": [], "total_matches": 0 }));
    }
    let raw = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
    let docs: Vec<PdfRecord> =
        serde_json::from_str(&raw).map_err(|e| format!("Failed to parse pdf-text.json: {e}"))?;
    let q_lower = query.to_lowercase();
    let limit = clamp_limit(args.get("limit").and_then(Value::as_u64), 10, 50);

    let mut matches: Vec<Value> = Vec::new();
    for d in docs {
        let title_hit = d.title.to_lowercase().contains(&q_lower);
        let src_hit = d.src.to_lowercase().contains(&q_lower);
        let text_lower = d.text.to_lowercase();
        let snippet = find_snippet(&d.text, &text_lower, &q_lower, 240);
        if title_hit || src_hit || snippet.is_some() {
            let preview = snippet.unwrap_or_else(|| truncate_chars(&d.text, 240).0);
            matches.push(json!({
                "src": d.src,
                "title": d.title,
                "ts": d.ts,
                "ocr": d.ocr,
                "snippet": preview,
            }));
        }
    }
    let total = matches.len();
    matches.truncate(limit);
    Ok(json!({ "total_matches": total, "items": matches }))
}

fn find_snippet(original: &str, lower: &str, needle_lower: &str, window_chars: usize) -> Option<String> {
    let byte_pos = lower.find(needle_lower)?;
    let prefix_chars = lower.get(..byte_pos).map(|s| s.chars().count()).unwrap_or(0);
    let half = window_chars / 2;
    let start_char = prefix_chars.saturating_sub(half);
    let end_char = start_char.saturating_add(window_chars);
    let snippet: String = original
        .chars()
        .skip(start_char)
        .take(end_char - start_char)
        .collect();
    Some(snippet.trim().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_data_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "hadron-mcp-{name}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn initialize_and_tools_list_and_ping_work() {
        let dir = temp_data_dir("init");
        let init = handle_request(&json!({"jsonrpc": "2.0", "id": 1, "method": "initialize"}), &dir)
            .expect("response");
        assert_eq!(init["result"]["protocolVersion"], PROTOCOL_VERSION);
        assert_eq!(init["result"]["serverInfo"]["name"], "hadron");

        let notif = handle_request(
            &json!({"jsonrpc": "2.0", "method": "notifications/initialized"}),
            &dir,
        );
        assert!(notif.is_none());

        let ping = handle_request(&json!({"jsonrpc": "2.0", "id": 2, "method": "ping"}), &dir)
            .expect("ping");
        assert_eq!(ping["id"], 2);
        assert!(ping["error"].is_null());

        let list = handle_request(&json!({"jsonrpc": "2.0", "id": 3, "method": "tools/list"}), &dir)
            .expect("tools/list");
        let tools = list["result"]["tools"].as_array().unwrap();
        assert_eq!(tools.len(), 10);
        assert!(tools.iter().any(|t| t["name"] == "hadron_get_active_page"));
        assert!(tools.iter().any(|t| t["name"] == "hadron_neutron_list"));

        let unknown = handle_request(&json!({"jsonrpc": "2.0", "id": 4, "method": "nope"}), &dir)
            .expect("unknown");
        assert_eq!(unknown["error"]["code"], -32601);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn active_page_respects_private_tab_redaction() {
        let dir = temp_data_dir("active");
        std::fs::create_dir_all(dir.join("rpc")).unwrap();
        std::fs::write(
            dir.join("rpc/active.json"),
            r#"{"tab_id":7,"url":"https://example.test/docs","title":"Docs","private":false,"captured_ms":42,"text":"hello hadron","links":["https://example.test/a"]}"#,
        )
        .unwrap();

        let res = handle_request(
            &json!({
                "jsonrpc": "2.0",
                "id": 10,
                "method": "tools/call",
                "params": { "name": "hadron_get_active_page", "arguments": { "max_chars": 5 } }
            }),
            &dir,
        )
        .unwrap();
        let text = res["result"]["content"][0]["text"].as_str().unwrap();
        let payload: Value = serde_json::from_str(text).unwrap();
        assert_eq!(payload["url"], "https://example.test/docs");
        assert_eq!(payload["text"], "hello");
        assert_eq!(payload["text_truncated"], true);

        // Private tab must redact URL and text
        std::fs::write(
            dir.join("rpc/active.json"),
            r#"{"tab_id":8,"url":"https://secret.test","title":"Secret","private":true,"text":"secret"}"#,
        )
        .unwrap();
        let priv_res = handle_request(
            &json!({
                "jsonrpc": "2.0",
                "id": 11,
                "method": "tools/call",
                "params": { "name": "hadron_get_active_page", "arguments": {} }
            }),
            &dir,
        )
        .unwrap();
        let priv_text = priv_res["result"]["content"][0]["text"].as_str().unwrap();
        let priv_payload: Value = serde_json::from_str(priv_text).unwrap();
        assert_eq!(priv_payload["private"], true);
        assert_eq!(priv_payload["redacted"], true);
        assert!(priv_payload.get("url").is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn searches_bookmarks_history_pdfs_and_neutron() {
        let dir = temp_data_dir("search");
        std::fs::write(
            dir.join("bookmarks.json"),
            r#"{"items":[{"id":1,"title":"Rust Book","url":"https://doc.rust-lang.org","folder":"Dev","added_ms":1}]}"#,
        )
        .unwrap();
        std::fs::write(
            dir.join("history.json"),
            r#"[{"url":"https://hadron.test","title":"Hadron Home","last_visit_ms":500,"visits":3}]"#,
        )
        .unwrap();
        std::fs::write(
            dir.join("pdf-text.json"),
            r#"[{"src":"file:///paper.pdf","title":"Quantum Notes","text":"Quark confinement and gluon flux tubes.","ts":99,"ocr":false}]"#,
        )
        .unwrap();

        let bm = handle_request(
            &json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"hadron_search_bookmarks","arguments":{"query":"rust"}}}),
            &dir,
        )
        .unwrap();
        assert!(bm["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("doc.rust-lang.org"));

        let hist = handle_request(
            &json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"hadron_search_history","arguments":{"query":"hadron"}}}),
            &dir,
        )
        .unwrap();
        assert!(hist["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("Hadron Home"));

        let pdf = handle_request(
            &json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"hadron_search_pdfs","arguments":{"query":"confinement"}}}),
            &dir,
        )
        .unwrap();
        assert!(pdf["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("Quantum Notes"));

        let list = handle_request(
            &json!({"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"hadron_neutron_list","arguments":{"path":dir.to_string_lossy()}}}),
            &dir,
        )
        .unwrap();
        assert_eq!(list["result"]["isError"], false);
        assert!(list["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("bookmarks.json"));

        let bad_url = handle_request(
            &json!({"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"hadron_open_url","arguments":{"url":"file:///etc/passwd"}}}),
            &dir,
        )
        .unwrap();
        assert_eq!(bad_url["result"]["isError"], true);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
