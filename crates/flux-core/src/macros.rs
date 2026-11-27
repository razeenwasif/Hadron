//! Scriptable automation / macros (BACKLOG #67).
//!
//! Record a browsing flow — navigations, clicks, typing — into a named macro,
//! then replay it. Recording: the injected `macro-record.js` reports clicks +
//! input changes (with a generated selector) here while a recording is active,
//! and navigations are captured from `dom_publish`. Replay walks the steps
//! against the active tab with waits between them. Best-effort by nature (sites
//! change; selectors can drift) — the honest limit of record/replay.

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;

use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State};

use crate::state::TabId;

/// One recorded action. Tagged enum → clean JSON for the UI + persistence.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, specta::Type)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Step {
    Navigate { url: String },
    Click { selector: String },
    Type { selector: String, text: String },
    Wait { ms: u64 },
    /// Wait up to `timeout_ms` for `selector` to appear before running subsequent actions.
    WaitFor { selector: String, timeout_ms: u64 },
}

#[derive(Serialize, Deserialize, Clone, specta::Type)]
pub struct Macro {
    pub id: u64,
    pub name: String,
    pub steps: Vec<Step>,
    /// Optional local schedule interval in minutes (`None` = manual only).
    #[serde(default)]
    pub schedule_mins: Option<u64>,
    /// Epoch milliseconds of the last completed run (for scheduled macros).
    #[serde(default)]
    pub last_run_ms: Option<u64>,
}

pub struct MacroState {
    path: Option<PathBuf>,
    macros: RwLock<Vec<Macro>>,
    next_id: AtomicU64,
    /// `Some` while recording — the in-progress step buffer.
    recording: RwLock<Option<Vec<Step>>>,
    /// Mirror of `recording.is_some()` for cheap reads (init-script stamp).
    active: AtomicBool,
    /// The tab being recorded: the active one when Record was pressed (0 = none).
    /// A macro replays in a single tab, so no other page's steps belong in it.
    tab: AtomicU64,
}

#[derive(Serialize, specta::Type)]
pub struct MacroStatus {
    pub recording: bool,
    pub step_count: usize,
}

impl Default for MacroState {
    fn default() -> Self {
        Self {
            path: None,
            macros: RwLock::new(Vec::new()),
            next_id: AtomicU64::new(1),
            recording: RwLock::new(None),
            active: AtomicBool::new(false),
            tab: AtomicU64::new(0),
        }
    }
}

impl MacroState {
    pub fn restore(path: PathBuf) -> Self {
        let macros: Vec<Macro> = std::fs::read_to_string(&path)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default();
        let next = macros.iter().map(|m| m.id).max().unwrap_or(0) + 1;
        Self {
            path: Some(path),
            macros: RwLock::new(macros),
            next_id: AtomicU64::new(next),
            recording: RwLock::new(None),
            active: AtomicBool::new(false),
            tab: AtomicU64::new(0),
        }
    }

    pub fn is_recording(&self) -> bool {
        self.active.load(Ordering::Relaxed)
    }

    /// Is a recording running, and is `tab` the tab it's recording?
    pub fn is_recording_tab(&self, tab: TabId) -> bool {
        self.is_recording() && self.tab.load(Ordering::Relaxed) == tab
    }

    /// The tab the current (or last) recording is bound to.
    fn recorded_tab(&self) -> Option<TabId> {
        Some(self.tab.load(Ordering::Relaxed)).filter(|&t| t != 0)
    }

    /// Start recording `tab` (the active tab), seeded with `initial`.
    pub fn start(&self, initial: Option<Step>, tab: Option<TabId>) {
        let mut buf = Vec::new();
        if let Some(s) = initial {
            buf.push(s);
        }
        self.tab.store(tab.unwrap_or(0), Ordering::Relaxed);
        *self.recording.write() = Some(buf);
        self.active.store(true, Ordering::Relaxed);
    }

    /// Append a step if recording, collapsing redundant entries: a navigation
    /// to the page the flow is already on, and repeated types into the same
    /// field (keep last).
    pub fn push(&self, step: Step) {
        if !self.active.load(Ordering::Relaxed) {
            return;
        }
        let mut g = self.recording.write();
        let Some(buf) = g.as_mut() else { return };
        if buf.len() >= MAX_RECORDED_STEPS {
            return;
        }
        // `dom_publish` reports the page again on every DOM mutation, so a click
        // or keystroke that only changes the page arrives as a "navigation" to
        // the URL the flow is already on. Recorded, replay would reload the page
        // between steps and throw away what the step before it did.
        if let Step::Navigate { url } = &step {
            let current = buf.iter().rev().find_map(|s| match s {
                Step::Navigate { url } => Some(url),
                _ => None,
            });
            if current == Some(url) {
                return;
            }
        }
        match (&step, buf.last_mut()) {
            (Step::Type { selector, text }, Some(Step::Type { selector: ps, .. }))
                if selector == ps =>
            {
                if let Some(Step::Type { text: pt, .. }) = buf.last_mut() {
                    *pt = text.clone();
                }
            }
            _ => buf.push(step),
        }
    }

    pub fn recording_len(&self) -> usize {
        self.recording.read().as_ref().map(|b| b.len()).unwrap_or(0)
    }

    /// Finish recording; save as a named macro if it has steps. Returns it.
    pub fn stop(&self, name: String) -> Option<Macro> {
        self.active.store(false, Ordering::Relaxed);
        let buf = self.recording.write().take()?;
        if buf.is_empty() {
            return None;
        }
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let name = if name.trim().is_empty() {
            format!("Macro {id}")
        } else {
            name
        };
        let m = Macro {
            id,
            name,
            steps: buf,
            schedule_mins: None,
            last_run_ms: None,
        };
        self.macros.write().push(m.clone());
        self.persist();
        Some(m)
    }

    pub fn create(
        &self,
        name: String,
        steps: Vec<Step>,
        schedule_mins: Option<u64>,
    ) -> Result<Macro, String> {
        let steps = validate_steps(&steps)?;
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let name = if name.trim().is_empty() {
            format!("Macro {id}")
        } else {
            name.trim().chars().take(64).collect()
        };
        let schedule_mins = normalize_schedule(schedule_mins);
        let m = Macro {
            id,
            name,
            steps,
            schedule_mins,
            last_run_ms: None,
        };
        self.macros.write().push(m.clone());
        self.persist();
        Ok(m)
    }

    pub fn set_schedule(&self, id: u64, schedule_mins: Option<u64>) -> Result<Macro, String> {
        let normalized = normalize_schedule(schedule_mins);
        let mut g = self.macros.write();
        let m = g
            .iter_mut()
            .find(|m| m.id == id)
            .ok_or_else(|| "macro not found".to_string())?;
        m.schedule_mins = normalized;
        let out = m.clone();
        drop(g);
        self.persist();
        Ok(out)
    }

    pub fn mark_ran(&self, id: u64, at_ms: u64) {
        let mut g = self.macros.write();
        if let Some(m) = g.iter_mut().find(|m| m.id == id) {
            m.last_run_ms = Some(at_ms);
        } else {
            return;
        }
        drop(g);
        self.persist();
    }

    /// IDs of scheduled macros whose interval has elapsed as of `now_ms`.
    pub fn due_ids(&self, now_ms: u64) -> Vec<u64> {
        self.macros
            .read()
            .iter()
            .filter_map(|m| {
                let mins = m.schedule_mins?;
                let interval_ms = mins.saturating_mul(60_000);
                let elapsed = now_ms.saturating_sub(m.last_run_ms.unwrap_or(0));
                (elapsed >= interval_ms).then_some(m.id)
            })
            .collect()
    }

    pub fn cancel(&self) {
        self.active.store(false, Ordering::Relaxed);
        *self.recording.write() = None;
    }

    pub fn list(&self) -> Vec<Macro> {
        self.macros.read().clone()
    }
    pub fn get(&self, id: u64) -> Option<Macro> {
        self.macros.read().iter().find(|m| m.id == id).cloned()
    }
    pub fn delete(&self, id: u64) {
        self.macros.write().retain(|m| m.id != id);
        self.persist();
    }
    pub fn rename(&self, id: u64, name: String) {
        if let Some(m) = self.macros.write().iter_mut().find(|m| m.id == id) {
            if !name.trim().is_empty() {
                m.name = name;
            }
        }
        self.persist();
    }

    fn persist(&self) {
        if let Some(path) = &self.path {
            crate::persist::queue_json_pretty(
                path,
                &*self.macros.read(),
                crate::persist::Durability::Barrier,
            );
        }
    }
}

/// JSON-encode for safe embedding in a JS string literal.
fn js(s: &str) -> String {
    serde_json::to_string(s).unwrap_or_else(|_| "\"\"".into())
}

/// Flip the recording flag in the recorded tab's current page live, so the
/// recorder starts/stops without a reload. Every later page the tab loads gets
/// it from `webview_open`'s page-load hook.
fn set_page_flag(app: &AppHandle, tab: Option<TabId>, on: bool) {
    let Some(tab) = tab else {
        return;
    };
    // The recorder script is only in pages loaded while recording.
    if on {
        crate::webview::add_page_script(app, Some(tab), "macro-record");
    }
    if let Some(wv) = app.get_webview(&format!("tab-{tab}")) {
        let _ = wv.eval(format!("window.__FLUX_MACRO_REC__ = {on};"));
    }
}

// ─── Commands ────────────────────────────────────────────────────────────────

#[tauri::command]
pub fn macros_list(state: State<'_, MacroState>) -> Vec<Macro> {
    state.list()
}

#[tauri::command]
pub fn macros_status(state: State<'_, MacroState>) -> MacroStatus {
    MacroStatus {
        recording: state.is_recording(),
        step_count: state.recording_len(),
    }
}

/// Begin recording. Seeds the flow with a Navigate to the current page so replay
/// starts from the right place.
#[tauri::command]
pub fn macro_start_record(app: AppHandle, state: State<'_, MacroState>) {
    let flux = app.state::<crate::state::FluxState>();
    let initial = flux
        .active_snapshot()
        .filter(|s| s.url.starts_with("http"))
        .map(|s| Step::Navigate { url: s.url.clone() });
    let tab = flux.active_tab();
    state.start(initial, tab);
    set_page_flag(&app, tab, true);
}

#[tauri::command]
pub fn macro_stop_record(
    app: AppHandle,
    state: State<'_, MacroState>,
    name: String,
) -> Option<Macro> {
    // The recorded tab, not the active one: the user may have switched tabs
    // since, and a page left armed keeps sending every click and typed value.
    set_page_flag(&app, state.recorded_tab(), false);
    state.stop(name)
}

#[tauri::command]
pub fn macro_cancel_record(app: AppHandle, state: State<'_, MacroState>) {
    set_page_flag(&app, state.recorded_tab(), false);
    state.cancel();
}

/// Upper bounds on what a page can put into a recording: replay acts out every
/// step, and macros.json is read whole at boot.
const MAX_RECORDED_STEPS: usize = 2_000;
const MAX_SELECTOR_BYTES: usize = 1024;
const MAX_TYPED_BYTES: usize = 64 * 1024;

fn is_sensitive_value(text: &str) -> bool {
    let compact: String = text
        .chars()
        .filter(|c| !c.is_whitespace() && *c != '-')
        .collect();
    if compact.len() < 6 || !compact.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    if (6..=8).contains(&compact.len()) {
        return true; // OTP / verification code
    }
    if (13..=19).contains(&compact.len()) {
        // Luhn check for payment card numbers (#214 / S28)
        let mut sum = 0u32;
        let mut dbl = false;
        for b in compact.bytes().rev() {
            let mut d = u32::from(b - b'0');
            if dbl {
                d *= 2;
                if d > 9 {
                    d -= 9;
                }
            }
            sum += d;
            dbl = !dbl;
        }
        return sum % 10 == 0;
    }
    false
}

fn url_origin(url: &str) -> Option<String> {
    let parsed = tauri::Url::parse(url).ok()?;
    let host = parsed.host_str()?.to_ascii_lowercase();
    match parsed.port() {
        Some(p) => Some(format!("{}://{host}:{p}", parsed.scheme())),
        None => Some(format!("{}://{host}", parsed.scheme())),
    }
}

/// Whether the page whose webview is labelled `caller` may add this step: it
/// must be the tab being recorded, the step of a size real pages produce, and
/// not contain OTPs or payment card numbers (#214 / S28).
fn step_allowed(state: &MacroState, caller: &str, selector: &str, text: &str) -> bool {
    let tab = caller
        .strip_prefix("tab-")
        .and_then(|n| n.parse::<TabId>().ok());
    tab.is_some_and(|t| state.is_recording_tab(t))
        && !selector.is_empty()
        && selector.len() <= MAX_SELECTOR_BYTES
        && text.len() <= MAX_TYPED_BYTES
        && !is_unsafe_selector(selector)
        && !is_sensitive_value(text)
}

/// Page → Rust: a recorded click/type from `macro-record.js` (a `fluxtab` plugin
/// command, like `dom_publish`). Ignored unless a recording is active.
///
/// Every tab, panel and peek page can call this, and each step is later
/// replayed into the user's own tab, so only the recorded tab may add one.
#[tauri::command]
pub fn macro_record_step(
    webview: tauri::Webview,
    state: State<'_, MacroState>,
    kind: String,
    selector: String,
    text: String,
) {
    if !step_allowed(&state, webview.label(), &selector, &text) {
        return;
    }
    let step = match kind.as_str() {
        "click" => Step::Click { selector },
        "type" => Step::Type { selector, text },
        _ => return,
    };
    state.push(step);
}

#[tauri::command]
pub fn macro_delete(state: State<'_, MacroState>, id: u64) {
    state.delete(id);
}

#[tauri::command]
pub fn macro_rename(state: State<'_, MacroState>, id: u64, name: String) {
    state.rename(id, name);
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn normalize_schedule(mins: Option<u64>) -> Option<u64> {
    mins.filter(|&m| m > 0).map(|m| m.clamp(5, 10_080))
}

fn is_unsafe_selector(sel: &str) -> bool {
    let lower = sel.to_ascii_lowercase();
    [
        "password",
        "passwd",
        "credit-card",
        "card-number",
        "cvv",
        "delete-account",
        "confirm-purchase",
    ]
    .iter()
    .any(|kw| lower.contains(kw))
}

/// Validate a sequence of authored/imported macro steps so neither unsafe URLs
/// (`javascript:`, `file:`, `data:`), unbounded waits, nor sensitive selectors pass.
pub fn validate_steps(steps: &[Step]) -> Result<Vec<Step>, String> {
    if steps.is_empty() {
        return Err("macro needs at least one step".into());
    }
    if steps.len() > MAX_RECORDED_STEPS {
        return Err(format!("macro exceeds {MAX_RECORDED_STEPS} steps"));
    }
    let mut out = Vec::with_capacity(steps.len());
    for s in steps {
        match s {
            Step::Navigate { url } => {
                let u = url.trim();
                if !(u.starts_with("http://") || u.starts_with("https://")) {
                    return Err(format!("only http(s) URLs are allowed in macros: {u}"));
                }
                if u.len() > 2048 {
                    return Err("URL exceeds maximum length".into());
                }
                out.push(Step::Navigate { url: u.to_string() });
            }
            Step::Click { selector } => {
                let sel = selector.trim();
                if sel.is_empty() || sel.len() > MAX_SELECTOR_BYTES {
                    return Err("invalid click selector length".into());
                }
                if is_unsafe_selector(sel) {
                    return Err(format!("blocked sensitive selector in macro: {sel}"));
                }
                out.push(Step::Click {
                    selector: sel.to_string(),
                });
            }
            Step::Type { selector, text } => {
                let sel = selector.trim();
                if sel.is_empty() || sel.len() > MAX_SELECTOR_BYTES {
                    return Err("invalid type selector length".into());
                }
                if text.len() > MAX_TYPED_BYTES {
                    return Err("typed text exceeds limit".into());
                }
                if is_unsafe_selector(sel) {
                    return Err(format!("blocked sensitive selector in macro: {sel}"));
                }
                out.push(Step::Type {
                    selector: sel.to_string(),
                    text: text.clone(),
                });
            }
            Step::Wait { ms } => {
                out.push(Step::Wait {
                    ms: (*ms).clamp(50, 10_000),
                });
            }
            Step::WaitFor {
                selector,
                timeout_ms,
            } => {
                let sel = selector.trim();
                if sel.is_empty() || sel.len() > MAX_SELECTOR_BYTES {
                    return Err("invalid wait_for selector length".into());
                }
                if is_unsafe_selector(sel) {
                    return Err(format!("blocked sensitive selector in macro: {sel}"));
                }
                out.push(Step::WaitFor {
                    selector: sel.to_string(),
                    timeout_ms: (*timeout_ms).clamp(100, 15_000),
                });
            }
        }
    }
    Ok(out)
}

#[derive(Deserialize)]
struct PromptJsonMacro {
    name: Option<String>,
    schedule_mins: Option<u64>,
    steps: Vec<Step>,
}

fn strip_trailing_schedule(input: &str) -> (String, Option<u64>) {
    let trimmed = input.trim();
    let lower = trimmed.to_ascii_lowercase();
    for (suffix, mins) in [("hourly", 60), ("daily", 1440)] {
        if let Some(rest) = lower.strip_suffix(suffix) {
            if rest.is_empty() || rest.ends_with(char::is_whitespace) || rest.ends_with(',') {
                let cut = trimmed.len() - suffix.len();
                return (
                    trimmed[..cut].trim_end_matches(|c: char| c.is_whitespace() || c == ',').to_string(),
                    Some(mins),
                );
            }
        }
    }
    if let Some(idx) = lower.rfind("every ") {
        let tail = lower[idx + 6..].trim();
        let parts: Vec<&str> = tail.split_whitespace().collect();
        let parsed = match parts.as_slice() {
            [num_unit] => {
                if let Some(n) = num_unit.strip_suffix('m').and_then(|s| s.parse::<u64>().ok()) {
                    Some(n)
                } else if let Some(n) = num_unit.strip_suffix('h').and_then(|s| s.parse::<u64>().ok()) {
                    Some(n.saturating_mul(60))
                } else if let Some(n) = num_unit.strip_suffix('d').and_then(|s| s.parse::<u64>().ok()) {
                    Some(n.saturating_mul(1440))
                } else {
                    None
                }
            }
            [num, unit] => num.parse::<u64>().ok().and_then(|n| {
                if unit.starts_with("min") {
                    Some(n)
                } else if unit.starts_with("hour") || unit.starts_with("hr") {
                    Some(n.saturating_mul(60))
                } else if unit.starts_with("day") {
                    Some(n.saturating_mul(1440))
                } else {
                    None
                }
            }),
            _ => None,
        };
        if let Some(mins) = parsed {
            let head = trimmed[..idx].trim_end_matches(|c: char| c.is_whitespace() || c == ',' || c == ';');
            return (head.to_string(), normalize_schedule(Some(mins)));
        }
    }
    (trimmed.to_string(), None)
}

fn split_clauses(text: &str) -> Vec<String> {
    let normalized = text
        .replace(" -> ", ";")
        .replace(", then ", ";")
        .replace(" then ", ";")
        .replace('\n', ";");
    normalized
        .split(';')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect()
}

fn normalize_url(raw: &str) -> String {
    let t = raw.trim().trim_matches(|c| c == '"' || c == '\'');
    if t.starts_with("http://") || t.starts_with("https://") || t.contains("://") {
        t.to_string()
    } else {
        format!("https://{t}")
    }
}

/// Parse either JSON (`{name, schedule_mins, steps}` or `Step[]`) or natural
/// language instructions (`open https://example.com then wait for #q then type "rust" into #q then click #go every 1h`)
/// into a validated `(name, steps, schedule_mins)`.
pub fn parse_prompt_to_macro(prompt: &str) -> Result<(String, Vec<Step>, Option<u64>), String> {
    let trimmed = prompt.trim();
    if trimmed.is_empty() {
        return Err("enter instructions or JSON steps to author a macro".into());
    }
    if trimmed.starts_with('{') {
        let parsed: PromptJsonMacro =
            serde_json::from_str(trimmed).map_err(|e| format!("invalid macro JSON: {e}"))?;
        let steps = validate_steps(&parsed.steps)?;
        let name = parsed
            .name
            .filter(|n| !n.trim().is_empty())
            .unwrap_or_else(|| "Agent Macro".into());
        return Ok((name, steps, normalize_schedule(parsed.schedule_mins)));
    }
    if trimmed.starts_with('[') {
        let raw_steps: Vec<Step> =
            serde_json::from_str(trimmed).map_err(|e| format!("invalid step array JSON: {e}"))?;
        let steps = validate_steps(&raw_steps)?;
        return Ok(("Agent Macro".into(), steps, None));
    }

    let (body, schedule) = strip_trailing_schedule(trimmed);
    let clauses = split_clauses(&body);
    let mut steps = Vec::new();
    for clause in &clauses {
        let low = clause.to_ascii_lowercase();
        if let Some(rest) = ["go to ", "open ", "visit ", "navigate to ", "navigate "]
            .iter()
            .find_map(|p| low.strip_prefix(p).map(|_| &clause[p.len()..]))
        {
            steps.push(Step::Navigate {
                url: normalize_url(rest),
            });
        } else if let Some(rest) = low.strip_prefix("wait for ").map(|_| &clause[9..]) {
            steps.push(Step::WaitFor {
                selector: rest.trim().to_string(),
                timeout_ms: 5_000,
            });
        } else if let Some(rest) = low.strip_prefix("wait ").map(|_| &clause[5..]) {
            let r = rest.trim().to_ascii_lowercase();
            let ms = if let Some(n) = r.strip_suffix("ms").and_then(|s| s.trim().parse::<u64>().ok()) {
                n
            } else if let Some(n) = r.strip_suffix('s').and_then(|s| s.trim().parse::<u64>().ok()) {
                n.saturating_mul(1000)
            } else if let Ok(n) = r.parse::<u64>() {
                n
            } else {
                return Err(format!("couldn't parse wait duration `{clause}`"));
            };
            steps.push(Step::Wait { ms });
        } else if let Some(rest) = ["click ", "press "]
            .iter()
            .find_map(|p| low.strip_prefix(p).map(|_| &clause[p.len()..]))
        {
            steps.push(Step::Click {
                selector: rest.trim().to_string(),
            });
        } else if let Some(rest) = ["type ", "enter ", "fill "]
            .iter()
            .find_map(|p| low.strip_prefix(p).map(|_| &clause[p.len()..]))
        {
            let r = rest.trim();
            let parsed_type = if let Some(q) = r.strip_prefix('"').or_else(|| r.strip_prefix('\'')) {
                let quote = if r.starts_with('"') { '"' } else { '\'' };
                q.find(quote).and_then(|end| {
                    let text = &q[..end];
                    let after = q[end + 1..].trim();
                    let after_low = after.to_ascii_lowercase();
                    let sel = after_low
                        .strip_prefix("into ")
                        .map(|_| &after[5..])
                        .or_else(|| after_low.strip_prefix("in ").map(|_| &after[3..]))?;
                    Some((sel.trim().to_string(), text.to_string()))
                })
            } else {
                r.rsplit_once(" into ")
                    .or_else(|| r.rsplit_once(" in "))
                    .map(|(t, s)| (s.trim().to_string(), t.trim().to_string()))
            };
            let (selector, text) = parsed_type.ok_or_else(|| {
                format!("expected `type \"text\" into <selector>` in `{clause}`")
            })?;
            steps.push(Step::Type { selector, text });
        } else {
            return Err(format!(
                "unrecognized step `{clause}` — use `open <url>`, `wait for <sel>`, `type \"...\" into <sel>`, or `click <sel>`"
            ));
        }
    }
    let validated = validate_steps(&steps)?;
    let title: String = body.chars().take(48).collect();
    Ok((title, validated, schedule))
}

#[tauri::command]
pub fn macro_create(
    state: State<'_, MacroState>,
    name: String,
    steps: Vec<Step>,
    schedule_mins: Option<u64>,
) -> Result<Macro, String> {
    state.create(name, steps, schedule_mins)
}

#[tauri::command]
pub fn macro_set_schedule(
    state: State<'_, MacroState>,
    id: u64,
    schedule_mins: Option<u64>,
) -> Result<Macro, String> {
    state.set_schedule(id, schedule_mins)
}

#[tauri::command]
pub fn macro_author_from_prompt(
    state: State<'_, MacroState>,
    prompt: String,
) -> Result<Macro, String> {
    let (name, steps, schedule) = parse_prompt_to_macro(&prompt)?;
    state.create(name, steps, schedule)
}

/// Replay a macro against the active tab: navigate / wait_for / click / type
/// with bounded waits between steps.
pub async fn run_macro_by_id(app: &AppHandle, id: u64) -> Result<(), String> {
    let state = app.state::<MacroState>();
    let m = state.get(id).ok_or("macro not found")?;
    let tab = app
        .state::<crate::state::FluxState>()
        .active_tab()
        .ok_or("no active tab")?;
    let label = format!("tab-{tab}");
    let mut pending_wait_ms: u64 = 0;
    let mut expected_origin: Option<String> = app
        .state::<crate::state::FluxState>()
        .active_snapshot()
        .and_then(|s| url_origin(&s.url));
    for step in &m.steps {
        let Some(wv) = app.get_webview(&label) else {
            return Err("active tab closed".into());
        };
        match step {
            Step::Navigate { url } => {
                pending_wait_ms = 0;
                expected_origin = url_origin(url);
                let _ = wv.eval(format!("location.assign({})", js(url)));
                tokio::time::sleep(Duration::from_millis(1500)).await;
            }
            Step::WaitFor {
                selector,
                timeout_ms,
            } => {
                let capped = (*timeout_ms).clamp(100, 15_000);
                pending_wait_ms = capped;
                let _ = wv.eval(format!(
                    "(()=>{{const s={};const d=Date.now()+{};(function p(){{if(document.querySelector(s)||Date.now()>=d)return;setTimeout(p,150)}})()}})()",
                    js(selector),
                    capped
                ));
                tokio::time::sleep(Duration::from_millis(capped.min(1200))).await;
            }
            Step::Click { selector } => {
                let retry = pending_wait_ms;
                pending_wait_ms = 0;
                let _ = wv.eval(format!(
                    "(()=>{{const s={};const d=Date.now()+{};(function t(){{const e=document.querySelector(s);if(e){{e.scrollIntoView({{block:'center'}});e.click();return;}}if(Date.now()<d)setTimeout(t,150);}})()}})()",
                    js(selector),
                    retry
                ));
                tokio::time::sleep(Duration::from_millis(700)).await;
            }
            Step::Type { selector, text } => {
                if let (Some(want), Ok(actual_url)) =
                    (&expected_origin, crate::committed::url_of(&wv))
                {
                    if url_origin(actual_url.as_str()).as_ref() != Some(want) {
                        return Err(format!(
                            "macro halted: page origin changed away from {want} before typing"
                        ));
                    }
                }
                let retry = pending_wait_ms;
                pending_wait_ms = 0;
                let _ = wv.eval(format!(
                    "(()=>{{const s={};const v={};const d=Date.now()+{};(function t(){{const e=document.querySelector(s);if(e){{e.focus();const p=Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e),'value')?.set;if(p)p.call(e,v);else e.value=v;e.dispatchEvent(new Event('input',{{bubbles:true}}));return;}}if(Date.now()<d)setTimeout(t,150);}})()}})()",
                    js(selector),
                    js(text),
                    retry
                ));
                tokio::time::sleep(Duration::from_millis(350)).await;
            }
            Step::Wait { ms } => {
                pending_wait_ms = 0;
                tokio::time::sleep(Duration::from_millis((*ms).min(10_000))).await;
            }
        }
    }
    state.mark_ran(id, now_ms());
    Ok(())
}

/// Replay a macro against the active tab: navigate / wait_for / click / type
/// with waits between steps. Best-effort (selectors can drift on changed pages).
#[tauri::command]
pub async fn macro_run(
    app: AppHandle,
    _state: State<'_, MacroState>,
    id: u64,
) -> Result<(), String> {
    run_macro_by_id(&app, id).await
}

/// Spawn the lightweight background scheduler that checks due scheduled macros
/// once a minute and replays them automatically.
pub fn start_scheduler(app: AppHandle) {
    use tauri::Emitter;
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_secs(60));
        let Some(state) = app.try_state::<MacroState>() else {
            continue;
        };
        let due = state.due_ids(now_ms());
        if due.is_empty() {
            continue;
        }
        let has_tab = app
            .try_state::<crate::state::FluxState>()
            .and_then(|s| s.active_tab())
            .is_some();
        if !has_tab {
            continue;
        }
        for id in due {
            let h = app.clone();
            let name = state.get(id).map(|m| m.name).unwrap_or_default();
            tauri::async_runtime::spawn(async move {
                if run_macro_by_id(&h, id).await.is_ok() {
                    let _ = h.emit("flux://macro-ran", serde_json::json!({ "id": id, "name": name }));
                }
            });
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn records_and_collapses_steps() {
        let s = MacroState::default();
        s.start(
            Some(Step::Navigate {
                url: "https://a.com".into(),
            }),
            Some(1),
        );
        s.push(Step::Navigate {
            url: "https://a.com".into(),
        }); // dup → collapsed
        s.push(Step::Click {
            selector: "#go".into(),
        });
        s.push(Step::Type {
            selector: "#q".into(),
            text: "he".into(),
        });
        s.push(Step::Type {
            selector: "#q".into(),
            text: "hello".into(),
        }); // same field → keep last
        assert_eq!(s.recording_len(), 3);
        let m = s.stop("search".into()).unwrap();
        assert_eq!(m.name, "search");
        assert_eq!(m.steps.len(), 3);
        assert_eq!(
            m.steps[2],
            Step::Type {
                selector: "#q".into(),
                text: "hello".into()
            }
        );
        assert!(!s.is_recording());
    }

    #[test]
    fn push_ignored_when_not_recording() {
        let s = MacroState::default();
        s.push(Step::Click {
            selector: "#x".into(),
        });
        assert_eq!(s.recording_len(), 0);
    }

    #[test]
    fn a_page_republish_is_not_a_navigation() {
        let nav = |u: &str| Step::Navigate { url: u.into() };
        let click = |sel: &str| Step::Click {
            selector: sel.into(),
        };
        let s = MacroState::default();
        s.start(Some(nav("https://a.com/")), Some(1));
        s.push(click("#q"));
        // The click only changed the page, which re-published itself: replaying
        // this as `location.assign` would reload away what the click did.
        s.push(nav("https://a.com/"));
        s.push(click("#go"));
        s.push(nav("https://a.com/results"));
        s.push(click("#home"));
        // Back to A *is* a navigation: the flow was on the results page.
        s.push(nav("https://a.com/"));
        let m = s.stop("m".into()).unwrap();
        assert_eq!(
            m.steps,
            vec![
                nav("https://a.com/"),
                click("#q"),
                click("#go"),
                nav("https://a.com/results"),
                click("#home"),
                nav("https://a.com/"),
            ]
        );
    }

    #[test]
    fn steps_come_only_from_the_recorded_tab_and_are_bounded() {
        let s = MacroState::default();
        assert!(!step_allowed(&s, "tab-3", "#go", ""), "not recording");
        s.start(None, Some(3));
        assert!(step_allowed(&s, "tab-3", "#go", "hello"));
        // A background tab, a pinned panel or a peek can't inject steps that
        // replay later in the user's own tab.
        for other in ["tab-4", "panel-3", "peek-3", "main", "tab-"] {
            assert!(!step_allowed(&s, other, "#go", ""), "{other}");
        }
        assert!(!step_allowed(&s, "tab-3", "", ""));
        let long = "x".repeat(MAX_SELECTOR_BYTES + 1);
        assert!(!step_allowed(&s, "tab-3", &long, ""));
        let typed = "x".repeat(MAX_TYPED_BYTES + 1);
        assert!(!step_allowed(&s, "tab-3", "#q", &typed));

        for i in 0..MAX_RECORDED_STEPS + 5 {
            s.push(Step::Click {
                selector: format!("#b{i}"),
            });
        }
        assert_eq!(s.recording_len(), MAX_RECORDED_STEPS);
    }

    #[test]
    fn only_the_recorded_tab_is_recorded() {
        let s = MacroState::default();
        assert_eq!(s.recorded_tab(), None);
        s.start(None, Some(3));
        assert!(s.is_recording_tab(3));
        assert!(!s.is_recording_tab(4), "a background tab isn't the flow");
        // Stop/Cancel disarm this tab, whichever one is active by then.
        assert_eq!(s.recorded_tab(), Some(3));
        s.cancel();
        assert!(!s.is_recording_tab(3));
    }

    #[test]
    fn empty_recording_saves_nothing() {
        let s = MacroState::default();
        s.start(None, Some(1));
        assert!(s.stop("empty".into()).is_none());
        assert!(s.list().is_empty());
    }

    #[test]
    fn list_delete_rename() {
        let s = MacroState::default();
        s.start(
            Some(Step::Click {
                selector: "#a".into(),
            }),
            Some(1),
        );
        let m = s.stop("m1".into()).unwrap();
        s.rename(m.id, "renamed".into());
        assert_eq!(s.get(m.id).unwrap().name, "renamed");
        s.delete(m.id);
        assert!(s.list().is_empty());
    }

    #[test]
    fn parse_prompt_builds_navigate_waitfor_type_click_and_schedule() {
        let (name, steps, sched) = parse_prompt_to_macro(
            r#"open news.ycombinator.com then wait for input[name="q"] then type "rust" into input[name="q"] then click button[type="submit"] every 1h"#,
        )
        .unwrap();
        assert!(!name.is_empty());
        assert_eq!(sched, Some(60));
        assert_eq!(
            steps,
            vec![
                Step::Navigate {
                    url: "https://news.ycombinator.com".into()
                },
                Step::WaitFor {
                    selector: r#"input[name="q"]"#.into(),
                    timeout_ms: 5_000,
                },
                Step::Type {
                    selector: r#"input[name="q"]"#.into(),
                    text: "rust".into(),
                },
                Step::Click {
                    selector: r#"button[type="submit"]"#.into(),
                },
            ]
        );
    }

    #[test]
    fn validate_steps_rejects_javascript_urls_and_password_selectors() {
        assert!(validate_steps(&[Step::Navigate {
            url: "javascript:alert(1)".into(),
        }])
        .is_err());
        assert!(validate_steps(&[Step::Type {
            selector: "input[type=\"password\"]".into(),
            text: "secret".into(),
        }])
        .is_err());
        assert!(validate_steps(&[Step::Click {
            selector: "#delete-account".into(),
        }])
        .is_err());
    }

    #[test]
    fn due_ids_respects_schedule_interval_and_last_run() {
        let s = MacroState::default();
        let m = s
            .create(
                "Hourly check".into(),
                vec![Step::Navigate {
                    url: "https://example.com".into(),
                }],
                Some(60),
            )
            .unwrap();
        assert_eq!(s.due_ids(10_000_000), vec![m.id]);
        s.mark_ran(m.id, 10_000_000);
        assert!(s.due_ids(10_000_000 + 30 * 60_000).is_empty());
        assert_eq!(s.due_ids(10_000_000 + 60 * 60_000), vec![m.id]);
        s.set_schedule(m.id, Some(0)).unwrap();
        assert!(s.due_ids(20_000_000).is_empty());
    }

    #[test]
    fn drops_otp_and_card_numbers_from_recording() {
        let s = MacroState::default();
        s.start(None, Some(5));
        assert!(step_allowed(&s, "tab-5", "#q", "normal query text"));
        assert!(!step_allowed(&s, "tab-5", "#otp", "482910"), "6-digit OTP blocked");
        assert!(
            !step_allowed(&s, "tab-5", "#card", "4532 0151 1283 0366"),
            "Luhn card number blocked"
        );
        assert!(!step_allowed(&s, "tab-5", "#password", "anything"));
    }

    #[test]
    fn url_origin_detects_cross_origin_redirect() {
        assert_eq!(
            url_origin("https://Example.COM/login?next=1"),
            Some("https://example.com".into())
        );
        assert_ne!(
            url_origin("https://example.com/a"),
            url_origin("https://evil.example/a")
        );
    }
}
