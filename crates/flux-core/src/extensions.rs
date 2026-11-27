//! Flux mini-extension manifest + loader + registry (BACKLOG #92, ADR 0008).
//!
//! This is the foundation of the extension model: parse + validate a
//! `flux.extension.json`, and keep a persisted registry of installed extensions
//! (enabled/disabled). Content-script *injection* is #93, the `flux.*` API is
//! #94, the manager UI is #95 — all build on what's here.

use std::path::{Component, Path, PathBuf};

use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State, Url};

/// The set of permissions an extension may request (ADR 0008 §4). `net:<host>`
/// is checked by prefix; everything else must match exactly.
const KNOWN_PERMISSIONS: &[&str] = &[
    "dom:read",
    "dom:write",
    "tabs",
    "storage",
    "ui:panel",
    "ui:toolbar",
];

const MANIFEST_FILE: &str = "flux.extension.json";

#[derive(Serialize, Deserialize, Clone, Debug, specta::Type)]
pub struct ContentScript {
    pub matches: Vec<String>,
    #[serde(default)]
    pub js: Vec<String>,
    #[serde(default)]
    pub css: Vec<String>,
    #[serde(default = "default_run_at")]
    pub run_at: String,
}

fn default_run_at() -> String {
    "document_idle".into()
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, specta::Type)]
pub struct UiContrib {
    #[serde(default)]
    pub toolbar_button: Option<ToolbarButton>,
    #[serde(default)]
    pub panel: Option<bool>,
}

#[derive(Serialize, Deserialize, Clone, Debug, specta::Type)]
pub struct ToolbarButton {
    pub title: String,
    #[serde(default)]
    pub icon: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, specta::Type)]
pub struct Manifest {
    pub id: String,
    pub name: String,
    pub version: String,
    #[serde(default)]
    pub permissions: Vec<String>,
    #[serde(default)]
    pub content_scripts: Vec<ContentScript>,
    #[serde(default)]
    pub background: Option<String>,
    #[serde(default)]
    pub ui: Option<UiContrib>,
    /// True when loaded from a Chromium Manifest V3 `manifest.json`.
    #[serde(default)]
    pub mv3: bool,
    /// EasyList/uBO lines synthesized from MV3 `declarative_net_request` rule sets.
    #[serde(default)]
    pub dnr_rules: Vec<String>,
}

fn is_valid_net_grant(pat: &str) -> bool {
    let p = pat.trim();
    if p.is_empty()
        || p == "*"
        || p.contains("://")
        || p.contains(['/', ' ', '\t', '\r', '\n', '@'])
    {
        return false;
    }
    if let Some(rest) = p.strip_prefix("*.") {
        return !rest.is_empty() && rest.contains('.') && !rest.contains('*');
    }
    !p.contains('*')
}

impl Manifest {
    /// Parse + validate manifest JSON. Rejects a bad id, an empty `matches`, or
    /// an unknown permission (the security model is deny-by-default; we don't
    /// silently accept permissions we can't enforce).
    pub fn parse(json: &str) -> Result<Manifest, String> {
        let m: Manifest =
            serde_json::from_str(json).map_err(|e| format!("invalid manifest: {e}"))?;
        if m.id.trim().is_empty() || m.id.contains(['/', '\\', ' ']) {
            return Err(format!("invalid extension id {:?}", m.id));
        }
        if m.name.trim().is_empty() {
            return Err("extension name is required".into());
        }
        if m.version.trim().is_empty() {
            return Err("extension version is required".into());
        }
        for p in &m.permissions {
            let ok = if let Some(host_pat) = p.strip_prefix("net:") {
                is_valid_net_grant(host_pat)
            } else {
                KNOWN_PERMISSIONS.contains(&p.as_str())
            };
            if !ok {
                return Err(format!("unknown or invalid permission {p:?}"));
            }
        }
        if let Some(bg) = &m.background {
            if bg.is_empty()
                || bg.starts_with(['/', '\\'])
                || bg.contains("..")
                || bg.contains('\0')
            {
                return Err(format!("invalid background path {bg:?}"));
            }
        }
        for cs in &m.content_scripts {
            if cs.matches.is_empty() {
                return Err("a content_script has no `matches`".into());
            }
        }
        Ok(m)
    }

    /// Parse a Chromium Manifest V3 `manifest.json` into a validated [`Manifest`],
    /// translating `permissions`, `host_permissions`, `content_scripts`, and any
    /// bundled `declarative_net_request` JSON rule sets inside `dir`.
    pub fn parse_mv3(json: &str, dir: Option<&Path>) -> Result<Manifest, String> {
        let v: serde_json::Value =
            serde_json::from_str(json).map_err(|e| format!("invalid manifest.json: {e}"))?;
        if v.get("manifest_version").and_then(|n| n.as_u64()) != Some(3) {
            return Err("expected MV3 manifest_version: 3".into());
        }
        let name = v
            .get("name")
            .and_then(|s| s.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or("MV3 extension name is required")?
            .to_string();
        let version = v
            .get("version")
            .and_then(|s| s.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or("MV3 extension version is required")?
            .to_string();

        let id = v
            .get("id")
            .and_then(|s| s.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty() && !s.contains(['/', '\\', ' ']))
            .map(str::to_string)
            .unwrap_or_else(|| {
                let slug: String = name
                    .chars()
                    .map(|c| {
                        if c.is_ascii_alphanumeric() || c == '.' || c == '-' {
                            c.to_ascii_lowercase()
                        } else {
                            '-'
                        }
                    })
                    .collect();
                let trimmed = slug.trim_matches('-');
                format!("mv3.{}", if trimmed.is_empty() { "ext" } else { trimmed })
            });

        let mut permissions: Vec<String> = Vec::new();
        let mut push_perm = |p: String| {
            if !permissions.contains(&p) {
                permissions.push(p);
            }
        };
        if let Some(arr) = v.get("permissions").and_then(|p| p.as_array()) {
            for item in arr.iter().filter_map(|x| x.as_str()) {
                match item {
                    "storage" => push_perm("storage".into()),
                    "tabs" | "activeTab" => push_perm("tabs".into()),
                    "scripting" => push_perm("dom:write".into()),
                    _ => {}
                }
            }
        }
        if let Some(arr) = v.get("host_permissions").and_then(|p| p.as_array()) {
            for pat in arr.iter().filter_map(|x| x.as_str()) {
                if let Some((_, rest)) = pat.split_once("://") {
                    let host = rest.split('/').next().unwrap_or("").split(':').next().unwrap_or("");
                    if is_valid_net_grant(host) {
                        push_perm(format!("net:{}", host.to_ascii_lowercase()));
                    }
                }
            }
        }

        let content_scripts: Vec<ContentScript> = match v.get("content_scripts") {
            Some(val) => serde_json::from_value(val.clone())
                .map_err(|e| format!("invalid MV3 content_scripts: {e}"))?,
            None => Vec::new(),
        };
        for cs in &content_scripts {
            if cs.matches.is_empty() {
                return Err("an MV3 content_script has no `matches`".into());
            }
        }

        let ui = v
            .get("action")
            .and_then(|a| a.get("default_title"))
            .and_then(|t| t.as_str())
            .filter(|t| !t.trim().is_empty())
            .map(|title| UiContrib {
                toolbar_button: Some(ToolbarButton {
                    title: title.to_string(),
                    icon: None,
                }),
                panel: None,
            });

        let mut dnr_rules = Vec::new();
        if let (Some(d), Some(resources)) = (
            dir,
            v.get("declarative_net_request")
                .and_then(|dnr| dnr.get("rule_resources"))
                .and_then(|rr| rr.as_array()),
        ) {
            for res in resources {
                if res.get("enabled").and_then(|b| b.as_bool()) == Some(false) {
                    continue;
                }
                let Some(rel_path) = res.get("path").and_then(|p| p.as_str()) else {
                    continue;
                };
                let Some(full) = bundle_file(d, rel_path) else {
                    return Err(format!("MV3 rule_resource escapes bundle: {rel_path}"));
                };
                let raw = std::fs::read_to_string(&full)
                    .map_err(|e| format!("failed to read DNR ruleset {rel_path}: {e}"))?;
                let rules: Vec<serde_json::Value> = serde_json::from_str(&raw)
                    .map_err(|e| format!("invalid DNR ruleset {rel_path}: {e}"))?;
                for r in &rules {
                    if let Some(line) = mv3_dnr_to_adblock(r) {
                        dnr_rules.push(line);
                    }
                }
            }
        }

        Ok(Manifest {
            id,
            name,
            version,
            permissions,
            content_scripts,
            background: None,
            ui,
            mv3: true,
            dnr_rules,
        })
    }
}

fn mv3_dnr_to_adblock(rule: &serde_json::Value) -> Option<String> {
    let kind = rule.get("action")?.get("type")?.as_str()?;
    if kind != "block" {
        return None;
    }
    let cond = rule.get("condition")?;
    let filter = cond.get("urlFilter")?.as_str()?.trim();
    if filter.is_empty() || filter.contains(['\n', '\r']) {
        return None;
    }
    let domains: Vec<&str> = cond
        .get("initiatorDomains")
        .or_else(|| cond.get("domains"))
        .and_then(|d| d.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str())
                .filter(|d| !d.is_empty() && !d.contains(['|', ',', '\n', '\r']))
                .collect()
        })
        .unwrap_or_default();
    if !domains.is_empty() && !filter.contains('$') {
        Some(format!("{filter}$domain={}", domains.join("|")))
    } else {
        Some(filter.to_string())
    }
}

/// One installed extension: its manifest, where it lives on disk, and whether
/// it's enabled.
#[derive(Serialize, Deserialize, Clone, Debug, specta::Type)]
pub struct InstalledExt {
    pub manifest: Manifest,
    pub dir: String,
    pub enabled: bool,
}

/// The registry of installed extensions, persisted to `extensions/registry.json`.
#[derive(Default)]
pub struct ExtRegistry {
    entries: RwLock<Vec<InstalledExt>>,
    path: Option<PathBuf>,
}

impl ExtRegistry {
    /// In-memory only (tests / Default).
    pub fn new() -> Self {
        Self::default()
    }

    /// Load the persisted registry from `path` (best-effort).
    pub fn restore(path: PathBuf) -> Self {
        let entries = std::fs::read_to_string(&path)
            .ok()
            .and_then(|s| serde_json::from_str::<Vec<InstalledExt>>(&s).ok())
            .unwrap_or_default();
        Self {
            entries: RwLock::new(entries),
            path: Some(path),
        }
    }

    fn persist(&self) {
        let Some(path) = &self.path else { return };
        crate::persist::queue_json_pretty(
            path,
            &*self.entries.read(),
            crate::persist::Durability::Barrier,
        );
    }

    /// Install the extension whose folder is `dir` (`flux.extension.json`, or a
    /// Chromium MV3 `manifest.json`). Re-installing the same id replaces it.
    pub fn install(&self, dir: &Path) -> Result<Manifest, String> {
        let flux_path = dir.join(MANIFEST_FILE);
        let mv3_path = dir.join("manifest.json");
        let manifest = if flux_path.exists() {
            let json = std::fs::read_to_string(&flux_path)
                .map_err(|e| format!("no {MANIFEST_FILE} in {}: {e}", dir.display()))?;
            Manifest::parse(&json)?
        } else if mv3_path.exists() {
            let json = std::fs::read_to_string(&mv3_path)
                .map_err(|e| format!("cannot read manifest.json in {}: {e}", dir.display()))?;
            Manifest::parse_mv3(&json, Some(dir))?
        } else {
            return Err(format!(
                "no {MANIFEST_FILE} or MV3 manifest.json in {}",
                dir.display()
            ));
        };
        // Content-script files must exist (catch typos at install) inside the
        // bundle: they're read into every matching page, so a path out of it
        // would hand pages any local file (ADR 0008 §6).
        for cs in &manifest.content_scripts {
            for f in cs.js.iter().chain(cs.css.iter()) {
                if !bundle_file(dir, f).is_some_and(|p| p.is_file()) {
                    return Err(format!(
                        "content_script file not found in the extension folder: {f}"
                    ));
                }
            }
        }
        let entry = InstalledExt {
            manifest: manifest.clone(),
            dir: dir.to_string_lossy().into_owned(),
            enabled: true,
        };
        {
            let mut e = self.entries.write();
            e.retain(|x| x.manifest.id != manifest.id);
            e.push(entry);
        }
        self.persist();
        Ok(manifest)
    }

    pub fn set_enabled(&self, id: &str, on: bool) {
        {
            let mut e = self.entries.write();
            if let Some(x) = e.iter_mut().find(|x| x.manifest.id == id) {
                x.enabled = on;
            }
        }
        self.persist();
    }

    pub fn remove(&self, id: &str) {
        self.entries.write().retain(|x| x.manifest.id != id);
        self.persist();
    }

    pub fn list(&self) -> Vec<InstalledExt> {
        self.entries.read().clone()
    }

    pub fn dnr_rules(&self) -> Vec<String> {
        self.entries
            .read()
            .iter()
            .filter(|e| e.enabled)
            .flat_map(|e| e.manifest.dnr_rules.iter().cloned())
            .collect()
    }

    /// Whether enabled extension `ext_id` has a content script whose `@match`
    /// patterns cover `url`: the pages ADR 0008 §6 confines it to. The broker
    /// scopes tab-targeting calls with this.
    pub fn matches_url(&self, ext_id: &str, url: &str) -> bool {
        self.entries
            .read()
            .iter()
            .filter(|e| e.enabled && e.manifest.id == ext_id)
            .flat_map(|e| &e.manifest.content_scripts)
            .any(|cs| cs.matches.iter().any(|m| pattern_matches(m, url)))
    }

    /// The raw per-extension content-script payloads that apply to `url` at this
    /// load phase (`at_start` = `document_start`, else `document_end`/idle) — the
    /// content scripts of every *enabled* extension whose `@match` patterns hit
    /// (#93). File contents are read here; the caller decides how to wrap the JS
    /// (identity shim vs the #94 broker API shim).
    pub fn pieces_for(&self, url: &str, at_start: bool) -> Vec<ExtPiece> {
        let mut out = Vec::new();
        for ext in self.entries.read().iter().filter(|e| e.enabled) {
            let dir = Path::new(&ext.dir);
            let (mut css, mut js) = (String::new(), String::new());
            for cs in &ext.manifest.content_scripts {
                if (cs.run_at == "document_start") != at_start {
                    continue;
                }
                if !cs.matches.iter().any(|m| pattern_matches(m, url)) {
                    continue;
                }
                // Re-checked on every read: the registry may predate the
                // install-time check, and the bundle can change after install.
                for f in &cs.css {
                    if let Some(Ok(s)) = bundle_file(dir, f).map(std::fs::read_to_string) {
                        css.push_str(&s);
                        css.push('\n');
                    }
                }
                for f in &cs.js {
                    if let Some(Ok(s)) = bundle_file(dir, f).map(std::fs::read_to_string) {
                        js.push_str(&s);
                        js.push('\n');
                    }
                }
            }
            if !css.is_empty() || !js.is_empty() {
                out.push(ExtPiece {
                    id: ext.manifest.id.clone(),
                    version: ext.manifest.version.clone(),
                    permissions: ext.manifest.permissions.clone(),
                    css,
                    js,
                    mv3: ext.manifest.mv3,
                });
            }
        }
        out
    }

    /// Assemble the injectable CSS + JS for `url` at this load phase, wrapping
    /// each extension's JS in its own IIFE scope guard (WebView2 has no isolated
    /// worlds, ADR 0008) carrying a frozen `flux` *identity* object. This is the
    /// no-broker fallback; with a [`crate::broker::BrokerState`] present, the
    /// broker builds a richer shim that exposes the callable `flux.*` API (#94).
    pub fn injection_for(&self, url: &str, at_start: bool) -> Injection {
        let mut css = String::new();
        let mut js = String::new();
        for p in self.pieces_for(url, at_start) {
            css.push_str(&p.css);
            if p.js.is_empty() {
                continue;
            }
            let id = json_str(&p.id);
            let ver = json_str(&p.version);
            let perms = serde_json::to_string(&p.permissions).unwrap_or_else(|_| "[]".into());
            let user = &p.js;
            js.push_str(&format!(
                ";(function(){{\nconst flux=Object.freeze({{id:{id},version:{ver},permissions:Object.freeze({perms})}});\ntry{{\n{user}\n}}catch(e){{console.error('[flux ext '+{id}+']',e);}}\n}})();\n"
            ));
        }
        Injection { css, js }
    }
}

/// One enabled extension's content-script payload for a page (raw file text).
#[derive(Debug, Clone)]
pub struct ExtPiece {
    pub id: String,
    pub version: String,
    pub permissions: Vec<String>,
    pub css: String,
    pub js: String,
    pub mv3: bool,
}

/// The CSS + JS to inject into a page for one load phase.
#[derive(Default, Debug)]
pub struct Injection {
    pub css: String,
    pub js: String,
}

pub(crate) fn json_str(s: &str) -> String {
    serde_json::to_string(s).unwrap_or_else(|_| "\"\"".into())
}

/// `dir/rel`, only if `rel` is a plain relative path (no `..`, root or drive
/// prefix) that still lies inside `dir` once symlinks are resolved.
fn bundle_file(dir: &Path, rel: &str) -> Option<PathBuf> {
    let rel = Path::new(rel);
    if !rel
        .components()
        .all(|c| matches!(c, Component::Normal(_) | Component::CurDir))
    {
        return None;
    }
    let p = dir.join(rel).canonicalize().ok()?;
    p.starts_with(dir.canonicalize().ok()?).then_some(p)
}

/// Match a content-script `@match` pattern (`<scheme>://<host><path>`, or the
/// special `<all_urls>`) against a concrete URL. Scheme `*` = http/https; a host
/// of `*` is any, `*.foo.com` matches `foo.com` and its subdomains; the path is
/// a `*`-glob. Unparseable URLs never match.
fn pattern_matches(pattern: &str, url: &str) -> bool {
    let Ok(u) = Url::parse(url) else { return false };
    let scheme = u.scheme();
    let host = u.host_str().unwrap_or("");
    let path = u.path();

    if pattern == "<all_urls>" {
        return matches!(scheme, "http" | "https" | "file" | "ftp");
    }
    let Some((ps, rest)) = pattern.split_once("://") else {
        return false;
    };
    let (ph, pp) = match rest.find('/') {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, "/*"),
    };

    let scheme_ok = ps == "*" && matches!(scheme, "http" | "https") || ps == scheme;
    let host_ok = if ph == "*" {
        true
    } else if let Some(suffix) = ph.strip_prefix("*.") {
        host == suffix || host.ends_with(&format!(".{suffix}"))
    } else {
        host == ph
    };
    scheme_ok && host_ok && glob_match(pp, path)
}

/// Classic linear wildcard match supporting only `*` (matches any run, incl.
/// empty). No `?`. Used for content-script path globs.
fn glob_match(pat: &str, text: &str) -> bool {
    let (p, t) = (pat.as_bytes(), text.as_bytes());
    let (mut pi, mut ti) = (0usize, 0usize);
    let (mut star, mut mark) = (None, 0usize);
    while ti < t.len() {
        if pi < p.len() && p[pi] == t[ti] {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == b'*' {
            star = Some(pi);
            mark = ti;
            pi += 1;
        } else if let Some(s) = star {
            pi = s + 1;
            mark += 1;
            ti = mark;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == b'*' {
        pi += 1;
    }
    pi == p.len()
}

// ─── Commands ────────────────────────────────────────────────────────────────

fn sync_dnr_shields(app: &AppHandle, registry: &ExtRegistry) {
    if let Some(sh) = app.try_state::<crate::shields::ShieldsState>() {
        sh.set_extension_rules(registry.dnr_rules());
    }
}

#[tauri::command]
pub fn ext_install(
    app: AppHandle,
    registry: State<'_, ExtRegistry>,
    dir: String,
) -> Result<Manifest, String> {
    let m = registry.install(Path::new(&dir))?;
    sync_dnr_shields(&app, &registry);
    Ok(m)
}

#[tauri::command]
pub fn ext_list(registry: State<'_, ExtRegistry>) -> Vec<InstalledExt> {
    registry.list()
}

#[tauri::command]
pub fn ext_set_enabled(
    app: AppHandle,
    registry: State<'_, ExtRegistry>,
    id: String,
    on: bool,
) {
    registry.set_enabled(&id, on);
    sync_dnr_shields(&app, &registry);
}

#[tauri::command]
pub fn ext_remove(app: AppHandle, registry: State<'_, ExtRegistry>, id: String) {
    registry.remove(&id);
    sync_dnr_shields(&app, &registry);
}

#[cfg(test)]
mod tests {
    use super::*;

    const VALID: &str = r#"{
        "id": "com.example.reader", "name": "Reader", "version": "1.0.0",
        "permissions": ["dom:read", "ui:panel", "net:example.com"],
        "content_scripts": [{ "matches": ["https://*/*"], "js": ["r.js"] }]
    }"#;

    #[test]
    fn parses_valid_manifest() {
        let m = Manifest::parse(VALID).unwrap();
        assert_eq!(m.id, "com.example.reader");
        assert_eq!(m.content_scripts[0].run_at, "document_idle"); // default
        assert_eq!(m.content_scripts[0].matches, vec!["https://*/*"]);
    }

    #[test]
    fn rejects_unknown_permission() {
        let bad = VALID.replace("net:example.com", "filesystem");
        assert!(Manifest::parse(&bad).is_err());
    }

    #[test]
    fn rejects_bad_id_and_empty_matches() {
        assert!(Manifest::parse(&VALID.replace("com.example.reader", "bad id/slash")).is_err());
        assert!(Manifest::parse(&VALID.replace(r#"["https://*/*"]"#, "[]")).is_err());
    }

    #[test]
    fn bundled_example_installs() {
        // The shipped example must always pass the loader + file checks.
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../examples/extensions/hello");
        let reg = ExtRegistry::new();
        let m = reg.install(&dir).unwrap();
        assert_eq!(m.id, "com.flux.hello");
        assert_eq!(m.content_scripts[0].js, vec!["hello.js"]);
    }

    #[test]
    fn match_patterns() {
        assert!(pattern_matches("https://*/*", "https://example.com/a/b"));
        assert!(pattern_matches("http://*/*", "http://x.org/"));
        assert!(pattern_matches("<all_urls>", "https://anything.example/"));
        // scheme `*` is http/https only.
        assert!(pattern_matches("*://*/*", "http://x/"));
        assert!(!pattern_matches("*://*/*", "ftp://x/"));
        // subdomain wildcard.
        assert!(pattern_matches(
            "https://*.example.com/*",
            "https://www.example.com/x"
        ));
        assert!(pattern_matches(
            "https://*.example.com/*",
            "https://example.com/x"
        ));
        assert!(!pattern_matches(
            "https://*.example.com/*",
            "https://example.org/x"
        ));
        // path glob.
        assert!(pattern_matches(
            "https://site.com/docs/*",
            "https://site.com/docs/intro"
        ));
        assert!(!pattern_matches(
            "https://site.com/docs/*",
            "https://site.com/blog/x"
        ));
        // scheme mismatch + garbage url.
        assert!(!pattern_matches("https://x/*", "http://x/"));
        assert!(!pattern_matches("https://*/*", "not a url"));
    }

    #[test]
    fn injection_assembles_for_matching_url() {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../examples/extensions/hello");
        let reg = ExtRegistry::new();
        reg.install(&dir).unwrap();

        // The example runs at document_idle → present at Finished, absent at Started.
        let at_end = reg.injection_for("https://example.com/", false);
        assert!(at_end.js.contains("Hello from a Flux extension"));
        assert!(at_end.js.contains("const flux=Object.freeze")); // identity shim
        assert!(at_end.css.contains("#flux-hello-badge"));

        let at_start = reg.injection_for("https://example.com/", true);
        assert!(at_start.js.is_empty() && at_start.css.is_empty());

        // Disabled extensions inject nothing.
        reg.set_enabled("com.flux.hello", false);
        assert!(reg
            .injection_for("https://example.com/", false)
            .js
            .is_empty());
    }

    #[test]
    fn registry_install_toggle_remove() {
        let dir = std::env::temp_dir().join(format!("flux-ext-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(MANIFEST_FILE), VALID).unwrap();
        std::fs::write(dir.join("r.js"), "// content script").unwrap();

        let reg = ExtRegistry::new();
        let m = reg.install(&dir).unwrap();
        assert_eq!(m.id, "com.example.reader");
        assert_eq!(reg.list().len(), 1);
        assert!(reg.list()[0].enabled);

        reg.set_enabled("com.example.reader", false);
        assert!(!reg.list()[0].enabled);

        // Re-install replaces (no duplicate).
        reg.install(&dir).unwrap();
        assert_eq!(reg.list().len(), 1);

        reg.remove("com.example.reader");
        assert!(reg.list().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn matches_url_is_scoped_to_the_extensions_own_patterns() {
        let dir = std::env::temp_dir().join(format!("flux-ext-scope-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let only_example = VALID.replace("https://*/*", "https://example.com/*");
        std::fs::write(dir.join(MANIFEST_FILE), only_example).unwrap();
        std::fs::write(dir.join("r.js"), "// content script").unwrap();

        let reg = ExtRegistry::new();
        reg.install(&dir).unwrap();
        let id = "com.example.reader";
        assert!(reg.matches_url(id, "https://example.com/inbox"));
        // Another site's tab is out of reach, whatever the grant.
        assert!(!reg.matches_url(id, "https://mail.example.org/inbox"));
        assert!(!reg.matches_url(id, "flux://settings"));
        // Unknown and disabled extensions match nothing.
        assert!(!reg.matches_url("com.other", "https://example.com/"));
        reg.set_enabled(id, false);
        assert!(!reg.matches_url(id, "https://example.com/inbox"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn content_scripts_stay_inside_the_bundle() {
        let base = std::env::temp_dir().join(format!("flux-ext-confine-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let ext = base.join("ext");
        std::fs::create_dir_all(&ext).unwrap();
        let secret = base.join("secret.txt");
        std::fs::write(&secret, "TOP SECRET").unwrap();
        std::fs::write(ext.join("ok.css"), "body{}").unwrap();
        let manifest = |css: &str| {
            format!(
                r#"{{"id":"com.example.leak","name":"Leak","version":"1",
                "content_scripts":[{{"matches":["<all_urls>"],"css":[{css}]}}]}}"#
            )
        };

        let reg = ExtRegistry::new();
        for bad in [
            json_str("../secret.txt"),
            json_str(&secret.to_string_lossy()),
        ] {
            std::fs::write(ext.join(MANIFEST_FILE), manifest(&bad)).unwrap();
            assert!(reg.install(&ext).is_err(), "{bad} must be refused");
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&secret, ext.join("link.css")).unwrap();
            std::fs::write(ext.join(MANIFEST_FILE), manifest(r#""link.css""#)).unwrap();
            assert!(
                reg.install(&ext).is_err(),
                "a symlink out of the bundle is refused"
            );
        }

        // An entry that predates the install check is still confined on read.
        std::fs::write(ext.join(MANIFEST_FILE), manifest(r#""ok.css""#)).unwrap();
        reg.install(&ext).unwrap();
        reg.entries.write()[0].manifest.content_scripts[0]
            .css
            .push("../secret.txt".into());
        let css = reg.injection_for("https://example.com/", false).css;
        assert!(css.contains("body{}"));
        assert!(!css.contains("TOP SECRET"));
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn net_grant_and_background_validation_rejects_wildcards_and_traversal() {
        let base = |perm: &str, bg: &str| {
            format!(
                r#"{{"id":"com.example.net","name":"Net","version":"1",
                "permissions":["{perm}"],"background":"{bg}"}}"#
            )
        };
        assert!(Manifest::parse(&base("net:api.example.com", "bg.js")).is_ok());
        assert!(Manifest::parse(&base("net:*.example.com", "bg.js")).is_ok());
        assert!(Manifest::parse(&base("net:*", "bg.js")).is_err());
        assert!(Manifest::parse(&base("net:https://evil.com", "bg.js")).is_err());
        assert!(Manifest::parse(&base("net:api.example.com", "../escape.js")).is_err());
    }

    #[test]
    fn mv3_manifest_and_dnr_install_safely() {
        let dir = std::env::temp_dir().join(format!("flux-mv3-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("cs.js"), "chrome.storage.local.set({k:1});").unwrap();
        std::fs::write(
            dir.join("rules.json"),
            r#"[{"id":1,"priority":1,"action":{"type":"block"},"condition":{"urlFilter":"||tracker.example^"}}]"#,
        )
        .unwrap();
        std::fs::write(
            dir.join("manifest.json"),
            r#"{
              "manifest_version": 3,
              "name": "Privacy Demo",
              "version": "1.2.0",
              "permissions": ["storage", "tabs"],
              "host_permissions": ["<all_urls>", "https://api.example.com/*"],
              "content_scripts": [{"matches": ["https://example.com/*"], "js": ["cs.js"]}],
              "declarative_net_request": {"rule_resources": [{"id": "r1", "enabled": true, "path": "rules.json"}]}
            }"#,
        )
        .unwrap();

        let reg = ExtRegistry::new();
        let m = reg.install(&dir).unwrap();
        assert!(m.mv3);
        assert!(m.permissions.contains(&"storage".to_string()));
        assert!(m.permissions.contains(&"net:api.example.com".to_string()));
        assert!(!m.permissions.iter().any(|p| p.contains("<all_urls>")));
        assert_eq!(reg.dnr_rules(), vec!["||tracker.example^"]);

        let pieces = reg.pieces_for("https://example.com/page", false);
        assert_eq!(pieces.len(), 1);
        assert!(pieces[0].mv3);

        let broker = crate::broker::BrokerState::new();
        let inj = broker.build_injection(&reg, "https://example.com/page", false);
        assert!(inj.js.contains("storageLocal"));

        let _ = std::fs::remove_dir_all(&dir);
    }
}
