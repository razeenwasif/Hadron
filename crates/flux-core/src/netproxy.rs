//! Local non-MITM filtering proxy, encrypted DNS (DoH), CNAME uncloaking,
//! and Private-Network / Tailscale Shield (`engine-rust-proxy`).
//!
//! Runs a lightweight loopback HTTP proxy (`127.0.0.1:<ephemeral>`) inside
//! `flux-core`. Never intercepts or terminates TLS — inspects only the `CONNECT`
//! target host:port, plain HTTP upgrade targets (`HttpsState`), DNS CNAME chains,
//! and private-IP SSRF/rebind attempts, then splices bytes zero-copy.

use std::collections::HashSet;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, TcpListener as StdTcpListener};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU16, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use dashmap::DashMap;
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State, Url};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

use crate::permissions::{PermDecision, PermKind, PermState};
use crate::state::{FluxState, TabId, TabKind};

const MAX_DNS_CACHE: usize = 2048;
const MAX_HEADER_BYTES: usize = 16 * 1024;
const HEADER_TIMEOUT: Duration = Duration::from_secs(10);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(8);
const DOH_TIMEOUT: Duration = Duration::from_secs(2);
const NAV_INTENT_TTL: Duration = Duration::from_secs(15);

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default)]
struct NetProxyConfig {
    enabled: bool,
    doh_provider: String,
    lan_shield: bool,
    cname_uncloak: bool,
    container_relays: std::collections::HashMap<u32, String>,
    burner_relay: Option<String>,
}

impl Default for NetProxyConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            doh_provider: "cloudflare".into(),
            lan_shield: true,
            cname_uncloak: true,
            container_relays: std::collections::HashMap::new(),
            burner_relay: None,
        }
    }
}

#[derive(Clone, Debug)]
struct CachedDns {
    ips: Vec<IpAddr>,
    cnames: Vec<String>,
    expires: Instant,
}

/// Live per-host telemetry recorded by the proxy for a tab's X-Ray inspector.
#[derive(Clone, Debug, Default, Serialize, specta::Type)]
pub struct HostRecord {
    pub requests: u32,
    pub blocked: u32,
    pub cname: Option<String>,
    pub reason: Option<String>,
    pub is_local: bool,
}

#[derive(Clone, Debug, Serialize, specta::Type)]
pub struct NetProxyStatus {
    pub enabled: bool,
    pub port: u16,
    pub doh_provider: String,
    pub lan_shield: bool,
    pub cname_uncloak: bool,
    pub cache_len: usize,
}

pub struct NetProxyState {
    config: RwLock<NetProxyConfig>,
    path: Option<PathBuf>,
    port: AtomicU16,
    started: AtomicBool,
    dns_cache: DashMap<String, CachedDns>,
    nav_targets: DashMap<TabId, (String, Instant)>,
    tab_hosts: DashMap<TabId, DashMap<String, HostRecord>>,
    relay: Arc<dyn crate::plus::RelayProvider>,
    vpn: RwLock<Option<Arc<crate::vpn::VpnState>>>,
}

impl Default for NetProxyState {
    fn default() -> Self {
        Self::new()
    }
}

impl NetProxyState {
    pub fn new() -> Self {
        Self {
            config: RwLock::new(NetProxyConfig::default()),
            path: None,
            port: AtomicU16::new(0),
            started: AtomicBool::new(false),
            dns_cache: DashMap::new(),
            nav_targets: DashMap::new(),
            tab_hosts: DashMap::new(),
            relay: Arc::new(crate::plus::DirectRelayProvider),
            vpn: RwLock::new(None),
        }
    }

    pub fn attach_vpn(&self, vpn: Arc<crate::vpn::VpnState>) {
        *self.vpn.write() = Some(vpn);
    }

    pub fn vpn_route(&self, container: u32, ephemeral: bool) -> crate::vpn::VpnRoute {
        self.vpn
            .read()
            .as_ref()
            .map(|v| v.route_for(container, ephemeral))
            .unwrap_or(crate::vpn::VpnRoute::Direct)
    }

    pub fn relay_provider_name(&self) -> &'static str {
        self.relay.name()
    }

    pub fn upstream_relay(&self, container: u32, ephemeral: bool) -> Option<String> {
        if let Some(u) = self.relay.upstream_for(container, ephemeral) {
            return Some(u);
        }
        let cfg = self.config.read();
        if ephemeral {
            if let Some(u) = &cfg.burner_relay {
                return Some(u.clone());
            }
        }
        cfg.container_relays.get(&container).cloned()
    }

    pub fn restore(path: PathBuf) -> Self {
        let cfg: NetProxyConfig = std::fs::read_to_string(&path)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default();
        Self {
            config: RwLock::new(cfg),
            path: Some(path),
            ..Self::new()
        }
    }

    fn persist(&self) {
        let Some(path) = &self.path else { return };
        let cfg = self.config.read().clone();
        crate::persist::queue_json_pretty(path, &cfg, crate::persist::Durability::Barrier);
    }

    pub fn port(&self) -> u16 {
        self.port.load(Ordering::Relaxed)
    }

    pub fn status(&self) -> NetProxyStatus {
        let cfg = self.config.read().clone();
        NetProxyStatus {
            enabled: cfg.enabled,
            port: self.port(),
            doh_provider: cfg.doh_provider,
            lan_shield: cfg.lan_shield,
            cname_uncloak: cfg.cname_uncloak,
            cache_len: self.dns_cache.len(),
        }
    }

    /// Record a top-level webview navigation target so LAN Shield allows
    /// user-initiated navigations to local dev servers / homelab routers.
    pub fn note_navigation(&self, tab_id: TabId, url: &str) {
        if let Some(host) = url_host(url) {
            self.nav_targets.insert(tab_id, (host, Instant::now()));
        }
    }

    /// Clear per-page X-Ray host ledger on top-level navigation commit.
    pub fn reset_tab(&self, tab_id: TabId) {
        self.tab_hosts.remove(&tab_id);
    }

    /// Drop all proxy state held for a closed tab.
    pub fn forget_tab(&self, tab_id: TabId) {
        self.tab_hosts.remove(&tab_id);
        self.nav_targets.remove(&tab_id);
    }

    /// Snapshot per-host request telemetry for `tab_id` (used by `xray.rs`).
    pub fn hosts_for_tab(&self, tab_id: TabId) -> Vec<(String, HostRecord)> {
        self.tab_hosts
            .get(&tab_id)
            .map(|m| m.iter().map(|e| (e.key().clone(), e.value().clone())).collect())
            .unwrap_or_default()
    }

    fn record_host(
        &self,
        tab_id: Option<TabId>,
        host: &str,
        blocked: bool,
        cname: Option<String>,
        reason: Option<&str>,
        is_local: bool,
    ) {
        let Some(tab_id) = tab_id else { return };
        let map = self.tab_hosts.entry(tab_id).or_default();
        if map.len() > 512 && !map.contains_key(host) {
            return;
        }
        let mut entry = map.entry(host.to_string()).or_default();
        entry.requests = entry.requests.saturating_add(1);
        if blocked {
            entry.blocked = entry.blocked.saturating_add(1);
        }
        if entry.cname.is_none() {
            entry.cname = cname;
        }
        if let Some(r) = reason {
            entry.reason = Some(r.to_string());
        }
        entry.is_local |= is_local;
    }

    /// Bind an ephemeral loopback listener synchronously so its port is ready
    /// before any tab opens, and spawn the async proxy accept loop.
    pub fn start(self: &Arc<Self>, app: AppHandle) {
        if self.started.swap(true, Ordering::AcqRel) {
            return;
        }
        let Ok(std_listener) = StdTcpListener::bind("127.0.0.1:0") else {
            tracing::warn!(target: "flux::netproxy", "failed to bind local filtering proxy");
            return;
        };
        let _ = std_listener.set_nonblocking(true);
        let port = std_listener.local_addr().map(|a| a.port()).unwrap_or(0);
        self.port.store(port, Ordering::Relaxed);
        let proxy = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            let Ok(listener) = TcpListener::from_std(std_listener) else {
                return;
            };
            tracing::info!(target: "flux::netproxy", port, "local filtering proxy listening");
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    continue;
                };
                let _ = stream.set_nodelay(true);
                let proxy = Arc::clone(&proxy);
                let app = app.clone();
                tauri::async_runtime::spawn(async move {
                    let env = AppEnv(app);
                    let _ = handle_connection(proxy, &env, stream).await;
                });
            }
        });
    }
}

/// Returns `http://127.0.0.1:<port>` for non-Tor tabs when the proxy is active
/// and supported by the platform webview backend.
pub fn proxy_url_for_webview(app: &AppHandle) -> Option<Url> {
    if !cfg!(any(
        target_os = "macos",
        target_os = "windows",
        target_os = "linux"
    )) {
        return None;
    }
    #[cfg(target_os = "macos")]
    if !crate::tor::supported() {
        return None;
    }
    let state = app.try_state::<Arc<NetProxyState>>()?;
    let port = state.port();
    if port == 0 {
        return None;
    }
    Url::parse(&format!("http://127.0.0.1:{port}")).ok()
}

/// Normalize DoH preset names or validate a custom `https://` endpoint URL.
pub fn resolve_doh_url(provider: &str) -> Option<&'static str> {
    match provider.trim().to_ascii_lowercase().as_str() {
        "cloudflare" | "" => Some("https://cloudflare-dns.com/dns-query"),
        "quad9" => Some("https://dns.quad9.net/dns-query"),
        "mullvad" => Some("https://dns.mullvad.net/dns-query"),
        "system" | "off" => None,
        _ => None,
    }
}

fn validate_doh_provider(provider: &str) -> Result<String, String> {
    let trimmed = provider.trim();
    match trimmed.to_ascii_lowercase().as_str() {
        "cloudflare" | "quad9" | "mullvad" | "system" => Ok(trimmed.to_ascii_lowercase()),
        _ => {
            let u = Url::parse(trimmed)
                .map_err(|e| format!("invalid DoH URL: {e}"))?;
            if u.scheme() != "https" || u.host_str().is_none() {
                return Err("custom DoH endpoint must be an https:// URL".into());
            }
            Ok(trimmed.to_string())
        }
    }
}

fn endpoint_url(provider: &str) -> Option<String> {
    if let Some(preset) = resolve_doh_url(provider) {
        return Some(preset.to_string());
    }
    if provider.eq_ignore_ascii_case("system") || provider.eq_ignore_ascii_case("off") {
        return None;
    }
    if provider.starts_with("https://") {
        Some(provider.to_string())
    } else {
        Some("https://cloudflare-dns.com/dns-query".to_string())
    }
}

/// True when `ip` belongs to loopback, RFC 1918 LAN, link-local, or Tailscale CGNAT.
pub fn is_private_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_private_v4(v4),
        IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return is_private_v4(mapped);
            }
            let segs = v6.segments();
            v6.is_loopback()
                || v6.is_unspecified()
                || (segs[0] & 0xfe00) == 0xfc00 // fc00::/7 ULA
                || (segs[0] & 0xffc0) == 0xfe80 // fe80::/10 link-local
        }
    }
}

fn is_private_v4(v4: Ipv4Addr) -> bool {
    let o = v4.octets();
    v4.is_loopback()
        || v4.is_private()
        || v4.is_link_local()
        || v4.is_unspecified()
        // Tailscale / CGNAT: 100.64.0.0/10
        || (o[0] == 100 && (o[1] & 0xc0) == 64)
}

/// True when `host` is a literal private IP or localhost / `.local` name.
pub fn is_private_host(host: &str) -> bool {
    let h = strip_brackets(host).to_ascii_lowercase();
    if let Ok(ip) = h.parse::<IpAddr>() {
        return is_private_ip(ip);
    }
    h == "localhost" || h.ends_with(".localhost") || h.ends_with(".local")
}

fn is_internal_dns_bypass(host: &str) -> bool {
    let h = strip_brackets(host).to_ascii_lowercase();
    h.parse::<IpAddr>().is_ok()
        || !h.contains('.')
        || h == "localhost"
        || h.ends_with(".localhost")
        || h.ends_with(".local")
        || h.ends_with(".ts.net")
        || h.ends_with(".lan")
        || h.ends_with(".home.arpa")
}

fn strip_brackets(host: &str) -> &str {
    host.strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(host)
}

fn url_host(url: &str) -> Option<String> {
    let u = Url::parse(url).ok()?;
    u.host_str().map(|h| h.to_ascii_lowercase())
}

// ─── Proxy Environment Trait (allows isolated integration testing) ───────────

trait ProxyEnv: Send + Sync {
    fn attribute(&self, proxy: &NetProxyState, target_host: &str, hdr_origin: Option<&str>) -> Attribution;
    fn shields_blocks(&self, url: &str, source_url: &str, tab: Option<TabId>) -> bool;
    fn https_upgrade(&self, url: &str, source_url: Option<&str>) -> Option<String>;
    fn lan_allowed(&self, page_host: &str) -> bool;
    fn record_tracker(&self, source_url: &str, target_url: &str, blocked: bool);
    fn emit_shields(&self, tab: Option<TabId>);
    fn emit_lan_blocked(&self, tab: Option<TabId>, page_host: &str, target_host: &str);
}

#[derive(Default)]
struct Attribution {
    tab_id: Option<TabId>,
    page_url: Option<String>,
    page_host: Option<String>,
    top_level_match: bool,
    container: u32,
    ephemeral: bool,
}

struct AppEnv(AppHandle);

impl ProxyEnv for AppEnv {
    fn attribute(&self, proxy: &NetProxyState, target_host: &str, hdr_origin: Option<&str>) -> Attribution {
        let th = target_host.to_ascii_lowercase();
        let origin_host = hdr_origin.and_then(url_host);
        let mut attr = Attribution::default();

        if let Some(st) = self.0.try_state::<FluxState>() {
            let tabs: Vec<(TabId, String, u32, bool)> = st
                .tabs
                .iter()
                .filter(|t| matches!(t.kind, TabKind::Browser) && !t.tor)
                .map(|t| (t.id, t.url.clone(), if t.ephemeral { 0 } else { t.container }, t.ephemeral))
                .collect();

            if let Some(oh) = &origin_host {
                if let Some((id, url, container, ephem)) =
                    tabs.iter().find(|(_, u, _, _)| url_host(u).as_deref() == Some(oh))
                {
                    attr.tab_id = Some(*id);
                    attr.page_url = Some(url.clone());
                    attr.page_host = Some(oh.clone());
                    attr.container = *container;
                    attr.ephemeral = *ephem;
                }
            }
            if attr.tab_id.is_none() {
                if let Some((id, url, container, ephem)) =
                    tabs.iter().find(|(_, u, _, _)| url_host(u).as_deref() == Some(&th))
                {
                    attr.tab_id = Some(*id);
                    attr.page_url = Some(url.clone());
                    attr.page_host = Some(th.clone());
                    attr.top_level_match = true;
                    attr.container = *container;
                    attr.ephemeral = *ephem;
                }
            }
            if attr.tab_id.is_none() {
                if let Some(active) = st.active_tab() {
                    if let Some(t) = st.tabs.get(&active) {
                        if matches!(t.kind, TabKind::Browser) && !t.tor {
                            attr.tab_id = Some(active);
                            attr.page_url = Some(t.url.clone());
                            attr.page_host = url_host(&t.url);
                            attr.container = if t.ephemeral { 0 } else { t.container };
                            attr.ephemeral = t.ephemeral;
                        }
                    }
                }
            }
        }

        // Check recent top-level `.on_navigation` intents so navigating from a
        // public page to `http://127.0.0.1:3000` isn't treated as subresource CSRF.
        if !attr.top_level_match {
            let now = Instant::now();
            attr.top_level_match = proxy.nav_targets.iter().any(|entry| {
                let (ref nh, at) = *entry.value();
                now.duration_since(at) <= NAV_INTENT_TTL && *nh == th
            });
        }
        if attr.page_host.is_none() {
            attr.page_host = origin_host;
        }
        attr
    }

    fn shields_blocks(&self, url: &str, source_url: &str, tab: Option<TabId>) -> bool {
        let Some(shields) = self.0.try_state::<crate::shields::ShieldsState>() else {
            return false;
        };
        if !shields.is_enabled() || !shields.applies_to(source_url) {
            return false;
        }
        if shields.should_block(url, source_url, "other") {
            shields.record_native_block(tab, url);
            return true;
        }
        false
    }

    fn https_upgrade(&self, url: &str, source_url: Option<&str>) -> Option<String> {
        self.0
            .try_state::<crate::https::HttpsState>()
            .and_then(|h| h.upgrade(url, source_url))
    }

    fn lan_allowed(&self, page_host: &str) -> bool {
        self.0
            .try_state::<PermState>()
            .is_some_and(|p| p.decision_for(page_host, PermKind::LocalNetwork) == PermDecision::Allow)
    }

    fn record_tracker(&self, source_url: &str, target_url: &str, blocked: bool) {
        if let Some(tr) = self.0.try_state::<crate::trackers::TrackerStore>() {
            tr.record(source_url, target_url, blocked);
        }
    }

    fn emit_shields(&self, tab: Option<TabId>) {
        if let (Some(tab_id), Some(shields)) = (tab, self.0.try_state::<crate::shields::ShieldsState>()) {
            let _ = self.0.emit("flux://shields-page", (tab_id, shields.page_count(tab_id)));
        }
    }

    fn emit_lan_blocked(&self, tab: Option<TabId>, page_host: &str, target_host: &str) {
        let _ = self.0.emit(
            "flux://lan-blocked",
            (tab.unwrap_or(0), page_host.to_string(), target_host.to_string()),
        );
    }
}

// ─── Connection Handler ──────────────────────────────────────────────────────

async fn handle_connection(
    proxy: Arc<NetProxyState>,
    env: &dyn ProxyEnv,
    mut client: TcpStream,
) -> Result<(), String> {
    let mut buf = Vec::with_capacity(2048);
    let mut tmp = [0u8; 2048];
    let header_end = loop {
        let n = tokio::time::timeout(HEADER_TIMEOUT, client.read(&mut tmp))
            .await
            .map_err(|_| "header timeout".to_string())?
            .map_err(|e| e.to_string())?;
        if n == 0 {
            return Err("eof before headers".into());
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(pos) = find_double_crlf(&buf) {
            break pos;
        }
        if buf.len() > MAX_HEADER_BYTES {
            let _ = client.write_all(b"HTTP/1.1 431 Request Header Fields Too Large\r\nConnection: close\r\n\r\n").await;
            return Err("headers too large".into());
        }
    };

    let head = std::str::from_utf8(&buf[..header_end]).map_err(|_| "non-utf8 headers".to_string())?;
    let mut lines = head.split("\r\n");
    let req_line = lines.next().ok_or("empty request")?;
    let mut parts = req_line.split_whitespace();
    let method = parts.next().ok_or("missing method")?;
    let target = parts.next().ok_or("missing target")?;
    let version = parts.next().unwrap_or("HTTP/1.1");

    let mut hdr_host: Option<String> = None;
    let mut hdr_origin: Option<String> = None;
    let mut forward_headers = Vec::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            let kl = k.trim().to_ascii_lowercase();
            let val = v.trim();
            match kl.as_str() {
                "host" => hdr_host = Some(val.to_string()),
                "origin" | "referer" if hdr_origin.is_none() => hdr_origin = Some(val.to_string()),
                "proxy-connection" | "proxy-authorization" => continue,
                _ => {}
            }
            forward_headers.push((k.trim().to_string(), val.to_string()));
        }
    }

    let is_connect = method.eq_ignore_ascii_case("CONNECT");
    let (target_host, target_port, plain_path) = if is_connect {
        let (h, p) = split_host_port(target, 443)?;
        (h, p, String::new())
    } else if target.starts_with("http://") || target.starts_with("https://") {
        let u = Url::parse(target).map_err(|e| e.to_string())?;
        let h = u.host_str().ok_or("missing host")?.to_string();
        let p = u.port_or_known_default().unwrap_or(80);
        let pq = match u.query() {
            Some(q) => format!("{}?{q}", u.path()),
            None => u.path().to_string(),
        };
        (h, p, pq)
    } else {
        let h_raw = hdr_host.as_deref().ok_or("missing Host header")?;
        let (h, p) = split_host_port(h_raw, 80)?;
        (h, p, target.to_string())
    };

    let cfg = proxy.config.read().clone();
    let attr = env.attribute(&proxy, &target_host, hdr_origin.as_deref());
    let page_url_str = attr.page_url.as_deref().unwrap_or("");
    let page_host_str = attr.page_host.as_deref().unwrap_or("");
    let target_url_pseudo = if is_connect {
        format!("https://{target_host}/")
    } else {
        target.to_string()
    };

    if cfg.enabled {
        // 1. HTTPS-Only 307 upgrade on plain HTTP GET/HEAD requests
        if !is_connect
            && (method.eq_ignore_ascii_case("GET") || method.eq_ignore_ascii_case("HEAD"))
            && target.starts_with("http://")
        {
            if let Some(upgraded) = env.https_upgrade(target, attr.page_url.as_deref()) {
                proxy.record_host(attr.tab_id, &target_host, false, None, Some("https-upgrade"), is_private_host(&target_host));
                let resp = format!(
                    "HTTP/1.1 307 Temporary Redirect\r\nLocation: {upgraded}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                );
                let _ = client.write_all(resp.as_bytes()).await;
                return Ok(());
            }
        }

        // 2. Direct Shields domain check (third-party subresource requests)
        if !page_host_str.is_empty()
            && !target_host.eq_ignore_ascii_case(page_host_str)
            && env.shields_blocks(&target_url_pseudo, page_url_str, attr.tab_id)
        {
            proxy.record_host(attr.tab_id, &target_host, true, None, Some("shields"), is_private_host(&target_host));
            env.record_tracker(page_url_str, &target_url_pseudo, true);
            env.emit_shields(attr.tab_id);
            let _ = client.write_all(b"HTTP/1.1 403 Forbidden\r\nX-Hadron-Block: shields\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await;
            return Ok(());
        }
    }

    // 3. VPN routing check & DNS Resolution (in-tunnel DNS when VPN is active; DoH otherwise)
    let vpn_route = proxy.vpn_route(attr.container, attr.ephemeral);
    let clean_host = strip_brackets(&target_host).to_ascii_lowercase();
    let is_local_name = is_private_host(&target_host)
        || (is_internal_dns_bypass(&target_host) && clean_host.parse::<IpAddr>().is_err());

    if !is_local_name && matches!(vpn_route, crate::vpn::VpnRoute::KillBlocked) {
        proxy.record_host(attr.tab_id, &target_host, true, None, Some("vpn-kill-switch"), false);
        let _ = client
            .write_all(b"HTTP/1.1 503 Service Unavailable\r\nX-Hadron-Block: vpn-kill-switch\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            .await;
        return Ok(());
    }

    let (ips, cnames) = match &vpn_route {
        crate::vpn::VpnRoute::Tunnel(tun)
            if !is_local_name && clean_host.parse::<IpAddr>().is_err() =>
        {
            (tun.resolve_host(&clean_host).await?, Vec::new())
        }
        _ => resolve_host(&proxy, &target_host, target_port, &cfg.doh_provider).await?,
    };
    let primary_cname = cnames.last().cloned();
    let literal_private = is_private_host(&target_host);
    let resolved_private = ips.iter().any(|&ip| is_private_ip(ip));
    let is_local = literal_private || resolved_private;

    if cfg.enabled {
        // 4. CNAME Uncloaking against filter lists
        if cfg.cname_uncloak && !cnames.is_empty() && !page_host_str.is_empty() {
            for cname in &cnames {
                let cname_url = format!("https://{cname}/");
                if env.shields_blocks(&cname_url, page_url_str, attr.tab_id) {
                    proxy.record_host(attr.tab_id, &target_host, true, Some(cname.clone()), Some("cname"), is_local);
                    env.record_tracker(page_url_str, &cname_url, true);
                    env.emit_shields(attr.tab_id);
                    let _ = client.write_all(b"HTTP/1.1 403 Forbidden\r\nX-Hadron-Block: cname-uncloak\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await;
                    return Ok(());
                }
            }
        }

        // 5. Private-Network / Tailscale Shield + DNS Rebind protection
        if cfg.lan_shield && is_local {
            let origin_is_private = page_host_str.is_empty() || is_private_host(page_host_str);
            let user_allowed = !page_host_str.is_empty() && env.lan_allowed(page_host_str);
            if !literal_private && resolved_private && !origin_is_private && !user_allowed {
                proxy.record_host(attr.tab_id, &target_host, true, primary_cname, Some("dns-rebind"), true);
                env.emit_lan_blocked(attr.tab_id, page_host_str, &target_host);
                let _ = client.write_all(b"HTTP/1.1 403 Forbidden\r\nX-Hadron-Block: dns-rebind\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await;
                return Ok(());
            }
            if literal_private && !attr.top_level_match && !origin_is_private && !user_allowed {
                proxy.record_host(attr.tab_id, &target_host, true, primary_cname, Some("lan-shield"), true);
                env.emit_lan_blocked(attr.tab_id, page_host_str, &target_host);
                let _ = client.write_all(b"HTTP/1.1 403 Forbidden\r\nX-Hadron-Block: lan-shield\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await;
                return Ok(());
            }
        }

        proxy.record_host(attr.tab_id, &target_host, false, primary_cname, None, is_local);
        if !page_url_str.is_empty() {
            env.record_tracker(page_url_str, &target_url_pseudo, false);
        }
    }

    // 6. Connect upstream & zero-copy bidirectional splice (or VPN / per-container relay)
    let mut upstream = if !is_local {
        match &vpn_route {
            crate::vpn::VpnRoute::Tunnel(tun) => {
                UpstreamStream::Vpn(tun.connect_first(&ips, target_port).await?)
            }
            crate::vpn::VpnRoute::KillBlocked => {
                proxy.record_host(attr.tab_id, &target_host, true, None, Some("vpn-kill-switch"), false);
                let _ = client
                    .write_all(b"HTTP/1.1 503 Service Unavailable\r\nX-Hadron-Block: vpn-kill-switch\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                    .await;
                return Ok(());
            }
            crate::vpn::VpnRoute::Direct => {
                if let Some(relay_url) = proxy.upstream_relay(attr.container, attr.ephemeral) {
                    UpstreamStream::Direct(connect_via_http_relay(&relay_url, &target_host, target_port).await?)
                } else {
                    UpstreamStream::Direct(connect_first(&ips, target_port).await?)
                }
            }
        }
    } else {
        UpstreamStream::Direct(connect_first(&ips, target_port).await?)
    };
    upstream.set_nodelay();

    if is_connect {
        client
            .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            .await
            .map_err(|e| e.to_string())?;
    } else {
        let mut req_out = format!("{method} {plain_path} {version}\r\n");
        for (k, v) in forward_headers {
            req_out.push_str(&format!("{k}: {v}\r\n"));
        }
        req_out.push_str("\r\n");
        upstream
            .write_all(req_out.as_bytes())
            .await
            .map_err(|e| e.to_string())?;
        let leftover = header_end + 4;
        if leftover < buf.len() {
            upstream
                .write_all(&buf[leftover..])
                .await
                .map_err(|e| e.to_string())?;
        }
    }

    let _ = tokio::io::copy_bidirectional(&mut client, &mut upstream).await;
    Ok(())
}

enum UpstreamStream {
    Direct(TcpStream),
    Vpn(flux_vpn::VpnTcpStream),
}

impl UpstreamStream {
    fn set_nodelay(&self) {
        if let Self::Direct(s) = self {
            let _ = s.set_nodelay(true);
        }
    }
}

impl tokio::io::AsyncRead for UpstreamStream {
    fn poll_read(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        match self.get_mut() {
            Self::Direct(s) => std::pin::Pin::new(s).poll_read(cx, buf),
            Self::Vpn(s) => std::pin::Pin::new(s).poll_read(cx, buf),
        }
    }
}

impl tokio::io::AsyncWrite for UpstreamStream {
    fn poll_write(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &[u8],
    ) -> std::task::Poll<std::io::Result<usize>> {
        match self.get_mut() {
            Self::Direct(s) => std::pin::Pin::new(s).poll_write(cx, buf),
            Self::Vpn(s) => std::pin::Pin::new(s).poll_write(cx, buf),
        }
    }

    fn poll_flush(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        match self.get_mut() {
            Self::Direct(s) => std::pin::Pin::new(s).poll_flush(cx),
            Self::Vpn(s) => std::pin::Pin::new(s).poll_flush(cx),
        }
    }

    fn poll_shutdown(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        match self.get_mut() {
            Self::Direct(s) => std::pin::Pin::new(s).poll_shutdown(cx),
            Self::Vpn(s) => std::pin::Pin::new(s).poll_shutdown(cx),
        }
    }
}

async fn connect_via_http_relay(
    relay_url: &str,
    target_host: &str,
    target_port: u16,
) -> Result<TcpStream, String> {
    use base64::Engine as _;
    let parsed = Url::parse(relay_url).map_err(|e| format!("invalid relay URL: {e}"))?;
    let host = parsed.host_str().ok_or("relay URL missing host")?;
    let port = parsed.port_or_known_default().unwrap_or(8080);
    let mut stream = tokio::time::timeout(CONNECT_TIMEOUT, TcpStream::connect((host, port)))
        .await
        .map_err(|_| "relay connect timeout".to_string())?
        .map_err(|e| format!("relay connect failed: {e}"))?;

    let mut req = format!(
        "CONNECT {target_host}:{target_port} HTTP/1.1\r\nHost: {target_host}:{target_port}\r\n"
    );
    if !parsed.username().is_empty() || parsed.password().is_some() {
        let creds = format!("{}:{}", parsed.username(), parsed.password().unwrap_or(""));
        let b64 = base64::engine::general_purpose::STANDARD.encode(creds.as_bytes());
        req.push_str(&format!("Proxy-Authorization: Basic {b64}\r\n"));
    }
    req.push_str("\r\n");
    stream
        .write_all(req.as_bytes())
        .await
        .map_err(|e| e.to_string())?;

    let mut resp = Vec::new();
    let mut chunk = [0u8; 1024];
    loop {
        let n = tokio::time::timeout(CONNECT_TIMEOUT, stream.read(&mut chunk))
            .await
            .map_err(|_| "relay handshake timeout".to_string())?
            .map_err(|e| e.to_string())?;
        if n == 0 {
            return Err("relay closed connection during CONNECT".into());
        }
        resp.extend_from_slice(&chunk[..n]);
        if find_double_crlf(&resp).is_some() || resp.len() > 8192 {
            break;
        }
    }
    let line = String::from_utf8_lossy(&resp);
    let status_ok = line
        .lines()
        .next()
        .is_some_and(|l| l.contains(" 200"));
    if !status_ok {
        return Err("relay refused CONNECT tunnel".into());
    }
    Ok(stream)
}

async fn connect_first(ips: &[IpAddr], port: u16) -> Result<TcpStream, String> {
    let mut last_err = "no resolved addresses".to_string();
    for &ip in ips {
        let addr = SocketAddr::new(ip, port);
        match tokio::time::timeout(CONNECT_TIMEOUT, TcpStream::connect(addr)).await {
            Ok(Ok(s)) => return Ok(s),
            Ok(Err(e)) => last_err = e.to_string(),
            Err(_) => last_err = "connect timeout".into(),
        }
    }
    Err(last_err)
}

fn find_double_crlf(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

fn split_host_port(authority: &str, default_port: u16) -> Result<(String, u16), String> {
    let a = authority.trim();
    if let Some(rest) = a.strip_prefix('[') {
        let (ip, after) = rest.split_once(']').ok_or("invalid IPv6 host")?;
        let port = after
            .strip_prefix(':')
            .and_then(|p| p.parse().ok())
            .unwrap_or(default_port);
        return Ok((ip.to_string(), port));
    }
    match a.rsplit_once(':') {
        Some((h, p)) if !h.contains(':') => {
            let port = p.parse().map_err(|_| "invalid port".to_string())?;
            Ok((h.to_string(), port))
        }
        _ => Ok((a.to_string(), default_port)),
    }
}

// ─── DNS + RFC 8484 DoH Resolver ────────────────────────────────────────────

async fn resolve_host(
    proxy: &NetProxyState,
    host: &str,
    port: u16,
    provider: &str,
) -> Result<(Vec<IpAddr>, Vec<String>), String> {
    let clean_host = strip_brackets(host).to_ascii_lowercase();
    if let Ok(ip) = clean_host.parse::<IpAddr>() {
        return Ok((vec![ip], Vec::new()));
    }
    if !is_internal_dns_bypass(&clean_host) {
        if let Some(hit) = proxy.dns_cache.get(&clean_host) {
            if Instant::now() < hit.expires {
                return Ok((hit.ips.clone(), hit.cnames.clone()));
            }
        }
        if let Some(url) = endpoint_url(provider) {
            let h_owned = clean_host.clone();
            if let Ok(Ok((ips, cnames, ttl))) = tokio::task::spawn_blocking(move || doh_lookup(&url, &h_owned)).await {
                if !ips.is_empty() {
                    if proxy.dns_cache.len() >= MAX_DNS_CACHE {
                        let now = Instant::now();
                        proxy.dns_cache.retain(|_, v| v.expires > now);
                        if proxy.dns_cache.len() >= MAX_DNS_CACHE {
                            proxy.dns_cache.clear();
                        }
                    }
                    let clamped = ttl.clamp(30, 300);
                    proxy.dns_cache.insert(
                        clean_host.clone(),
                        CachedDns {
                            ips: ips.clone(),
                            cnames: cnames.clone(),
                            expires: Instant::now() + Duration::from_secs(u64::from(clamped)),
                        },
                    );
                    return Ok((ips, cnames));
                }
            }
        }
    }

    let addrs = tokio::net::lookup_host((clean_host.as_str(), port))
        .await
        .map_err(|e| e.to_string())?;
    let mut ips = Vec::new();
    let mut seen = HashSet::new();
    for a in addrs {
        if seen.insert(a.ip()) {
            ips.push(a.ip());
        }
    }
    if ips.is_empty() {
        return Err(format!("could not resolve {clean_host}"));
    }
    Ok((ips, Vec::new()))
}

fn doh_lookup(endpoint: &str, host: &str) -> Result<(Vec<IpAddr>, Vec<String>, u32), String> {
    let query = dns::encode_query(host, dns::TYPE_A).ok_or("invalid hostname")?;
    let agent = ureq::AgentBuilder::new().timeout(DOH_TIMEOUT).build();
    let resp = agent
        .post(endpoint)
        .set("Content-Type", "application/dns-message")
        .set("Accept", "application/dns-message")
        .send_bytes(&query)
        .map_err(|e| e.to_string())?;
    let mut bytes = Vec::with_capacity(1024);
    use std::io::Read;
    resp.into_reader().take(16 * 1024).read_to_end(&mut bytes).map_err(|e| e.to_string())?;
    let (mut ips, cnames, ttl) = dns::parse_response(&bytes)?;
    if ips.is_empty() {
        // Fallback to AAAA if A returned CNAME-only or IPv6-only
        if let Some(q6) = dns::encode_query(host, dns::TYPE_AAAA) {
            if let Ok(r6) = agent
                .post(endpoint)
                .set("Content-Type", "application/dns-message")
                .set("Accept", "application/dns-message")
                .send_bytes(&q6)
            {
                let mut b6 = Vec::with_capacity(1024);
                let _ = r6.into_reader().take(16 * 1024).read_to_end(&mut b6);
                if let Ok((ips6, _, _)) = dns::parse_response(&b6) {
                    ips.extend(ips6);
                }
            }
        }
    }
    Ok((ips, cnames, ttl))
}

mod dns {
    use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

    pub const TYPE_A: u16 = 1;
    pub const TYPE_CNAME: u16 = 5;
    pub const TYPE_AAAA: u16 = 28;

    pub fn encode_query(host: &str, qtype: u16) -> Option<Vec<u8>> {
        let host = host.trim_end_matches('.');
        if host.is_empty() || host.len() > 253 {
            return None;
        }
        let mut out = Vec::with_capacity(host.len() + 20);
        // Header: ID=0 (RFC 8484 recommends 0), RD=1, QDCOUNT=1
        out.extend_from_slice(&[0x00, 0x00, 0x01, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
        for label in host.split('.') {
            if label.is_empty() || label.len() > 63 {
                return None;
            }
            out.push(label.len() as u8);
            out.extend_from_slice(label.as_bytes());
        }
        out.push(0);
        out.extend_from_slice(&qtype.to_be_bytes());
        out.extend_from_slice(&1u16.to_be_bytes()); // CLASS IN
        Some(out)
    }

    pub fn parse_response(pkt: &[u8]) -> Result<(Vec<IpAddr>, Vec<String>, u32), String> {
        if pkt.len() < 12 {
            return Err("truncated DNS header".into());
        }
        let qdcount = u16::from_be_bytes([pkt[4], pkt[5]]) as usize;
        let ancount = u16::from_be_bytes([pkt[6], pkt[7]]) as usize;
        let mut off = 12usize;

        for _ in 0..qdcount {
            let (_, next) = read_name(pkt, off, 0)?;
            off = next.checked_add(4).ok_or("overflow in question")?;
            if off > pkt.len() {
                return Err("truncated DNS question".into());
            }
        }

        let mut ips = Vec::new();
        let mut cnames = Vec::new();
        let mut min_ttl = 300u32;

        for _ in 0..ancount {
            let (_, name_end) = read_name(pkt, off, 0)?;
            if name_end + 10 > pkt.len() {
                return Err("truncated RR header".into());
            }
            let rtype = u16::from_be_bytes([pkt[name_end], pkt[name_end + 1]]);
            let ttl = u32::from_be_bytes([
                pkt[name_end + 4],
                pkt[name_end + 5],
                pkt[name_end + 6],
                pkt[name_end + 7],
            ]);
            let rdlen = u16::from_be_bytes([pkt[name_end + 8], pkt[name_end + 9]]) as usize;
            let rdata_start = name_end + 10;
            let rdata_end = rdata_start.checked_add(rdlen).ok_or("rdlen overflow")?;
            if rdata_end > pkt.len() {
                return Err("truncated RR rdata".into());
            }
            if ttl > 0 {
                min_ttl = min_ttl.min(ttl);
            }
            match rtype {
                TYPE_A if rdlen == 4 => {
                    ips.push(IpAddr::V4(Ipv4Addr::new(
                        pkt[rdata_start],
                        pkt[rdata_start + 1],
                        pkt[rdata_start + 2],
                        pkt[rdata_start + 3],
                    )));
                }
                TYPE_AAAA if rdlen == 16 => {
                    let mut arr = [0u8; 16];
                    arr.copy_from_slice(&pkt[rdata_start..rdata_end]);
                    ips.push(IpAddr::V6(Ipv6Addr::from(arr)));
                }
                TYPE_CNAME => {
                    if let Ok((cname, _)) = read_name(pkt, rdata_start, 0) {
                        if !cname.is_empty() {
                            cnames.push(cname.to_ascii_lowercase());
                        }
                    }
                }
                _ => {}
            }
            off = rdata_end;
        }
        Ok((ips, cnames, min_ttl))
    }

    fn read_name(pkt: &[u8], start: usize, depth: u8) -> Result<(String, usize), String> {
        if depth > 16 {
            return Err("DNS compression loop".into());
        }
        let mut labels = Vec::new();
        let mut pos = start;
        let mut jumped_end = None;

        loop {
            if pos >= pkt.len() {
                return Err("DNS name out of bounds".into());
            }
            let len = pkt[pos];
            if len == 0 {
                pos += 1;
                break;
            }
            if (len & 0xC0) == 0xC0 {
                if pos + 1 >= pkt.len() {
                    return Err("truncated DNS pointer".into());
                }
                let ptr = (((len & 0x3F) as usize) << 8) | (pkt[pos + 1] as usize);
                if jumped_end.is_none() {
                    jumped_end = Some(pos + 2);
                }
                let (tail, _) = read_name(pkt, ptr, depth + 1)?;
                if !tail.is_empty() {
                    labels.push(tail);
                }
                return Ok((labels.join("."), jumped_end.unwrap_or(pos + 2)));
            }
            let l = len as usize;
            let end = pos + 1 + l;
            if end > pkt.len() {
                return Err("DNS label out of bounds".into());
            }
            labels.push(String::from_utf8_lossy(&pkt[pos + 1..end]).into_owned());
            pos = end;
        }

        Ok((labels.join("."), jumped_end.unwrap_or(pos)))
    }
}

// ─── Tauri Commands ─────────────────────────────────────────────────────────

#[tauri::command]
pub fn netproxy_status(state: State<'_, Arc<NetProxyState>>) -> NetProxyStatus {
    state.status()
}

#[tauri::command]
pub fn netproxy_set(
    state: State<'_, Arc<NetProxyState>>,
    enabled: Option<bool>,
    doh_provider: Option<String>,
    lan_shield: Option<bool>,
    cname_uncloak: Option<bool>,
) -> Result<NetProxyStatus, String> {
    let validated_doh = match doh_provider {
        Some(p) => Some(validate_doh_provider(&p)?),
        None => None,
    };
    {
        let mut cfg = state.config.write();
        if let Some(e) = enabled {
            cfg.enabled = e;
        }
        if let Some(d) = validated_doh {
            cfg.doh_provider = d;
            state.dns_cache.clear();
        }
        if let Some(l) = lan_shield {
            cfg.lan_shield = l;
        }
        if let Some(c) = cname_uncloak {
            cfg.cname_uncloak = c;
        }
    }
    state.persist();
    Ok(state.status())
}

#[tauri::command]
pub fn netproxy_allow_lan(perms: State<'_, PermState>, host: String, allow: bool) {
    perms.set(
        host,
        PermKind::LocalNetwork,
        if allow { PermDecision::Allow } else { PermDecision::Ask },
    );
}

#[tauri::command]
pub fn netproxy_set_relay(
    state: State<'_, Arc<NetProxyState>>,
    container: u32,
    relay_url: Option<String>,
    burner: Option<bool>,
) -> Result<NetProxyStatus, String> {
    let clean = relay_url
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    if let Some(ref u) = clean {
        let parsed = Url::parse(u).map_err(|e| format!("invalid relay URL: {e}"))?;
        if !matches!(parsed.scheme(), "http" | "https") {
            return Err("relay URL must use http:// or https://".into());
        }
    }
    {
        let mut cfg = state.config.write();
        if burner.unwrap_or(false) {
            cfg.burner_relay = clean;
        } else if let Some(u) = clean {
            cfg.container_relays.insert(container, u);
        } else {
            cfg.container_relays.remove(&container);
        }
    }
    state.persist();
    Ok(state.status())
}

// ─── Tests ──────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use parking_lot::Mutex;

    struct MockEnv {
        page_url: String,
        page_host: String,
        blocked_hosts: Vec<String>,
        allow_lan: bool,
        https_only: bool,
        top_level: bool,
        container: u32,
        ephemeral: bool,
        lan_events: Mutex<Vec<String>>,
    }

    impl ProxyEnv for MockEnv {
        fn attribute(&self, _proxy: &NetProxyState, _target_host: &str, _hdr_origin: Option<&str>) -> Attribution {
            Attribution {
                tab_id: Some(1),
                page_url: Some(self.page_url.clone()),
                page_host: Some(self.page_host.clone()),
                top_level_match: self.top_level,
                container: self.container,
                ephemeral: self.ephemeral,
            }
        }
        fn shields_blocks(&self, url: &str, _source_url: &str, _tab: Option<TabId>) -> bool {
            self.blocked_hosts.iter().any(|b| url.contains(b))
        }
        fn https_upgrade(&self, url: &str, _source_url: Option<&str>) -> Option<String> {
            self.https_only
                .then(|| url.strip_prefix("http://").map(|r| format!("https://{r}")))
                .flatten()
        }
        fn lan_allowed(&self, _page_host: &str) -> bool {
            self.allow_lan
        }
        fn record_tracker(&self, _source_url: &str, _target_url: &str, _blocked: bool) {}
        fn emit_shields(&self, _tab: Option<TabId>) {}
        fn emit_lan_blocked(&self, _tab: Option<TabId>, _page_host: &str, target_host: &str) {
            self.lan_events.lock().push(target_host.to_string());
        }
    }

    #[test]
    fn classifies_private_lan_and_tailscale_ips() {
        assert!(is_private_ip("127.0.0.1".parse().unwrap()));
        assert!(is_private_ip("10.0.1.5".parse().unwrap()));
        assert!(is_private_ip("172.16.4.1".parse().unwrap()));
        assert!(is_private_ip("192.168.1.254".parse().unwrap()));
        assert!(is_private_ip("100.64.0.1".parse().unwrap()));
        assert!(is_private_ip("100.64.0.42".parse().unwrap())); // Tailscale CGNAT
        assert!(is_private_ip("::1".parse().unwrap()));
        assert!(is_private_ip("fd7a:115c:a1e0::1".parse().unwrap()));
        assert!(is_private_ip("::ffff:127.0.0.1".parse().unwrap()));
        assert!(!is_private_ip("1.1.1.1".parse().unwrap()));
        assert!(!is_private_ip("100.128.0.1".parse().unwrap()));
        assert!(is_private_host("ollama.local"));
        assert!(is_private_host("localhost"));
        assert!(!is_private_host("example.com"));
    }

    #[test]
    fn encodes_and_parses_dns_wire_with_cname_compression() {
        let q = dns::encode_query("metrics.example.com", dns::TYPE_A).unwrap();
        assert_eq!(&q[12..20], &[7, b'm', b'e', b't', b'r', b'i', b'c', b's']);

        // Craft response with 1 question + 2 answers (CNAME -> tracker.omtrdc.net, A -> 93.184.216.34)
        let mut resp = q.clone();
        resp[2] = 0x81;
        resp[3] = 0x80;
        resp[7] = 2; // ANCOUNT = 2
        // Answer 1: NAME pointer 0xC00C, TYPE CNAME (5), CLASS IN (1), TTL 120, RDLENGTH
        let cname_wire = [
            7, b't', b'r', b'a', b'c', b'k', b'e', b'r', 6, b'o', b'm', b't', b'r', b'd', b'c',
            3, b'n', b'e', b't', 0,
        ];
        resp.extend_from_slice(&[0xC0, 0x0C, 0, 5, 0, 1, 0, 0, 0, 120]);
        resp.extend_from_slice(&(cname_wire.len() as u16).to_be_bytes());
        let cname_off = resp.len();
        resp.extend_from_slice(&cname_wire);
        // Answer 2: NAME pointer to cname_off, TYPE A (1), CLASS IN (1), TTL 60, IP 93.184.216.34
        resp.extend_from_slice(&[(0xC0 | ((cname_off >> 8) as u8)), (cname_off & 0xFF) as u8]);
        resp.extend_from_slice(&[0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 93, 184, 216, 34]);

        let (ips, cnames, ttl) = dns::parse_response(&resp).unwrap();
        assert_eq!(cnames, vec!["tracker.omtrdc.net"]);
        assert_eq!(ips, vec!["93.184.216.34".parse::<IpAddr>().unwrap()]);
        assert_eq!(ttl, 60);
    }

    #[test]
    fn proxy_blocks_lan_tailscale_cname_and_upgrades_https() {
        let rt = tokio::runtime::Runtime::new().unwrap();
        rt.block_on(async {
            // 1. Echo server standing in for an upstream target
            let upstream_l = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let up_port = upstream_l.local_addr().unwrap().port();
            tokio::spawn(async move {
                while let Ok((mut s, _)) = upstream_l.accept().await {
                    let mut buf = [0u8; 64];
                    if let Ok(n) = s.read(&mut buf).await {
                        let _ = s.write_all(&buf[..n]).await;
                    }
                }
            });

            let proxy = Arc::new(NetProxyState::new());
            // Pre-seed DNS cache so CNAME-uncloaked host hits without external network
            proxy.dns_cache.insert(
                "cloaked.site.test".into(),
                CachedDns {
                    ips: vec!["93.184.216.34".parse().unwrap()],
                    cnames: vec!["track.omtrdc.net".into()],
                    expires: Instant::now() + Duration::from_secs(60),
                },
            );
            proxy.dns_cache.insert(
                "allowed.example".into(),
                CachedDns {
                    ips: vec!["127.0.0.1".parse().unwrap()],
                    cnames: Vec::new(),
                    expires: Instant::now() + Duration::from_secs(60),
                },
            );

            let proxy_l = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let proxy_addr = proxy_l.local_addr().unwrap();

            // Helper to send one proxy request with custom MockEnv
            let run_req = |req: String, env: MockEnv| {
                let p = Arc::clone(&proxy);
                let accept = proxy_l.accept();
                async move {
                    let client = TcpStream::connect(proxy_addr).await.unwrap();
                    let (server, _) = accept.await.unwrap();
                    let h = tokio::spawn(async move { handle_connection(p, &env, server).await });
                    (client, h, req)
                }
            };

            // (a) Public page trying to hit Ollama on 127.0.0.1:11434 -> 403 LAN Shield
            {
                let (mut c, h, req) = run_req(
                    "CONNECT 127.0.0.1:11434 HTTP/1.1\r\nHost: 127.0.0.1:11434\r\n\r\n".into(),
                    MockEnv {
                        page_url: "https://evil.example/".into(),
                        page_host: "evil.example".into(),
                        blocked_hosts: vec![],
                        allow_lan: false,
                        https_only: false,
                        top_level: false,
                        container: 0,
                        ephemeral: false,
                        lan_events: Mutex::new(vec![]),
                    },
                ).await;
                c.write_all(req.as_bytes()).await.unwrap();
                let mut out = vec![0u8; 256];
                let n = c.read(&mut out).await.unwrap();
                assert!(String::from_utf8_lossy(&out[..n]).starts_with("HTTP/1.1 403"));
                let _ = h.await;
            }

            // (b) Public page hitting Tailscale CGNAT 100.64.0.42:443 -> 403 LAN Shield
            {
                let (mut c, h, req) = run_req(
                    "CONNECT 100.64.0.42:443 HTTP/1.1\r\nHost: 100.64.0.42:443\r\n\r\n".into(),
                    MockEnv {
                        page_url: "https://evil.example/".into(),
                        page_host: "evil.example".into(),
                        blocked_hosts: vec![],
                        allow_lan: false,
                        https_only: false,
                        top_level: false,
                        container: 0,
                        ephemeral: false,
                        lan_events: Mutex::new(vec![]),
                    },
                ).await;
                c.write_all(req.as_bytes()).await.unwrap();
                let mut out = vec![0u8; 256];
                let n = c.read(&mut out).await.unwrap();
                assert!(String::from_utf8_lossy(&out[..n]).starts_with("HTTP/1.1 403"));
                let _ = h.await;
            }

            // (c) CNAME-cloaked tracker -> 403 CNAME uncloak
            {
                let (mut c, h, req) = run_req(
                    "CONNECT cloaked.site.test:443 HTTP/1.1\r\nHost: cloaked.site.test:443\r\n\r\n".into(),
                    MockEnv {
                        page_url: "https://news.example/".into(),
                        page_host: "news.example".into(),
                        blocked_hosts: vec!["omtrdc.net".into()],
                        allow_lan: false,
                        https_only: false,
                        top_level: false,
                        container: 0,
                        ephemeral: false,
                        lan_events: Mutex::new(vec![]),
                    },
                ).await;
                c.write_all(req.as_bytes()).await.unwrap();
                let mut out = vec![0u8; 256];
                let n = c.read(&mut out).await.unwrap();
                let text = String::from_utf8_lossy(&out[..n]);
                assert!(text.contains("X-Hadron-Block: cname-uncloak"), "{text}");
                let _ = h.await;
            }

            // (d) Plain HTTP GET with HTTPS-only -> 307 redirect
            {
                let (mut c, h, req) = run_req(
                    "GET http://example.org/hello HTTP/1.1\r\nHost: example.org\r\n\r\n".into(),
                    MockEnv {
                        page_url: "http://example.org/".into(),
                        page_host: "example.org".into(),
                        blocked_hosts: vec![],
                        allow_lan: false,
                        https_only: true,
                        top_level: true,
                        container: 0,
                        ephemeral: false,
                        lan_events: Mutex::new(vec![]),
                    },
                ).await;
                c.write_all(req.as_bytes()).await.unwrap();
                let mut out = vec![0u8; 256];
                let n = c.read(&mut out).await.unwrap();
                let text = String::from_utf8_lossy(&out[..n]);
                assert!(text.starts_with("HTTP/1.1 307"), "{text}");
                assert!(text.contains("Location: https://example.org/hello"), "{text}");
                let _ = h.await;
            }

            // (e) Allowed host CONNECT tunnels bidirectional bytes through upstream echo
            {
                let (mut c, h, req) = run_req(
                    format!("CONNECT allowed.example:{up_port} HTTP/1.1\r\nHost: allowed.example:{up_port}\r\n\r\n"),
                    MockEnv {
                        page_url: "https://example.org/".into(),
                        page_host: "example.org".into(),
                        blocked_hosts: vec![],
                        allow_lan: true,
                        https_only: false,
                        top_level: false,
                        container: 0,
                        ephemeral: false,
                        lan_events: Mutex::new(vec![]),
                    },
                ).await;
                c.write_all(req.as_bytes()).await.unwrap();
                let mut out = vec![0u8; 128];
                let n = c.read(&mut out).await.unwrap();
                assert!(String::from_utf8_lossy(&out[..n]).starts_with("HTTP/1.1 200"));
                c.write_all(b"ping").await.unwrap();
                let n2 = c.read(&mut out).await.unwrap();
                assert_eq!(&out[..n2], b"ping");
                let _ = h;
            }
        });
    }

    #[test]
    fn per_container_relay_routes_container1_via_relay_and_container0_direct() {
        let rt = tokio::runtime::Runtime::new().unwrap();
        rt.block_on(async {
            // Mock upstream relay that captures CONNECT requests and replies DIRECTLY with "RELAY_OK"
            let relay_l = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let relay_port = relay_l.local_addr().unwrap().port();
            let seen_relay = Arc::new(Mutex::new(Vec::<String>::new()));
            let seen_srv = Arc::clone(&seen_relay);
            tokio::spawn(async move {
                while let Ok((mut s, _)) = relay_l.accept().await {
                    let mut buf = [0u8; 512];
                    if let Ok(n) = s.read(&mut buf).await {
                        let req = String::from_utf8_lossy(&buf[..n]).into_owned();
                        seen_srv.lock().push(req);
                        let _ = s.write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n").await;
                        let mut body = [0u8; 64];
                        if let Ok(n2) = s.read(&mut body).await {
                            let mut out = b"RELAY:".to_vec();
                            out.extend_from_slice(&body[..n2]);
                            let _ = s.write_all(&out).await;
                        }
                    }
                }
            });

            // Direct origin target
            let direct_l = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let direct_port = direct_l.local_addr().unwrap().port();
            tokio::spawn(async move {
                while let Ok((mut s, _)) = direct_l.accept().await {
                    let mut buf = [0u8; 64];
                    if let Ok(n) = s.read(&mut buf).await {
                        let mut out = b"DIRECT:".to_vec();
                        out.extend_from_slice(&buf[..n]);
                        let _ = s.write_all(&out).await;
                    }
                }
            });

            let proxy = Arc::new(NetProxyState::new());
            // Use a non-private synthetic host resolved to 127.0.0.1 only when allow_lan=true;
            // wait: handle_client checks !is_local before routing to upstream_relay! So give
            // "relay-target.example" a non-private resolved IP (93.184.216.34) for container 1,
            // and let container 0 connect to "127.0.0.1" (is_local=true) with allow_lan=true!
            proxy.dns_cache.insert(
                "relay-target.example".into(),
                CachedDns {
                    ips: vec!["93.184.216.34".parse().unwrap()],
                    cnames: Vec::new(),
                    expires: Instant::now() + Duration::from_secs(60),
                },
            );
            proxy
                .config
                .write()
                .container_relays
                .insert(1, format!("http://127.0.0.1:{relay_port}"));

            let proxy_l = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let proxy_addr = proxy_l.local_addr().unwrap();

            // Container 1 -> goes through relay!
            {
                let p = Arc::clone(&proxy);
                let accept = proxy_l.accept();
                let mut client = TcpStream::connect(proxy_addr).await.unwrap();
                let (server, _) = accept.await.unwrap();
                let env = MockEnv {
                    page_url: "https://example.org/".into(),
                    page_host: "example.org".into(),
                    blocked_hosts: vec![],
                    allow_lan: false,
                    https_only: false,
                    top_level: false,
                    container: 1,
                    ephemeral: false,
                    lan_events: Mutex::new(vec![]),
                };
                tokio::spawn(async move { handle_connection(p, &env, server).await });
                client
                    .write_all(b"CONNECT relay-target.example:443 HTTP/1.1\r\nHost: relay-target.example:443\r\n\r\n")
                    .await
                    .unwrap();
                let mut out = vec![0u8; 128];
                let n = client.read(&mut out).await.unwrap();
                assert!(String::from_utf8_lossy(&out[..n]).starts_with("HTTP/1.1 200"));
                client.write_all(b"hi").await.unwrap();
                let n2 = client.read(&mut out).await.unwrap();
                assert_eq!(&out[..n2], b"RELAY:hi");
                assert_eq!(seen_relay.lock().len(), 1);
            }

            // Container 0 -> direct egress!
            {
                let p = Arc::clone(&proxy);
                let accept = proxy_l.accept();
                let mut client = TcpStream::connect(proxy_addr).await.unwrap();
                let (server, _) = accept.await.unwrap();
                let env = MockEnv {
                    page_url: format!("http://127.0.0.1:{direct_port}/"),
                    page_host: "127.0.0.1".into(),
                    blocked_hosts: vec![],
                    allow_lan: true,
                    https_only: false,
                    top_level: true,
                    container: 0,
                    ephemeral: false,
                    lan_events: Mutex::new(vec![]),
                };
                tokio::spawn(async move { handle_connection(p, &env, server).await });
                client
                    .write_all(
                        format!("CONNECT 127.0.0.1:{direct_port} HTTP/1.1\r\nHost: 127.0.0.1:{direct_port}\r\n\r\n")
                            .as_bytes(),
                    )
                    .await
                    .unwrap();
                let mut out = vec![0u8; 128];
                let n = client.read(&mut out).await.unwrap();
                assert!(String::from_utf8_lossy(&out[..n]).starts_with("HTTP/1.1 200"));
                client.write_all(b"hi").await.unwrap();
                let n2 = client.read(&mut out).await.unwrap();
                assert_eq!(&out[..n2], b"DIRECT:hi");
                assert_eq!(seen_relay.lock().len(), 1, "container 0 bypassed relay");
            }
        });
    }

    #[test]
    fn vpn_kill_switch_blocks_public_hosts_and_allows_localhost() {
        let rt = tokio::runtime::Runtime::new().unwrap();
        rt.block_on(async {
            let local_srv = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let local_port = local_srv.local_addr().unwrap().port();
            tokio::spawn(async move {
                if let Ok((mut s, _)) = local_srv.accept().await {
                    let mut buf = [0u8; 32];
                    if let Ok(n) = s.read(&mut buf).await {
                        let _ = s.write_all(&buf[..n]).await;
                    }
                }
            });

            let vpn = Arc::new(crate::vpn::VpnState::new());
            vpn.set_desired_for_test(true);

            let proxy = Arc::new(NetProxyState::new());
            proxy.attach_vpn(vpn);

            let proxy_l = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let proxy_addr = proxy_l.local_addr().unwrap();

            // 1. Public host while tunnel is down & kill switch active -> 503 X-Hadron-Block: vpn-kill-switch
            {
                let p = Arc::clone(&proxy);
                let accept = proxy_l.accept();
                let mut client = TcpStream::connect(proxy_addr).await.unwrap();
                let (server, _) = accept.await.unwrap();
                let env = MockEnv {
                    page_url: "https://example.com/".into(),
                    page_host: "example.com".into(),
                    blocked_hosts: vec![],
                    allow_lan: false,
                    https_only: false,
                    top_level: true,
                    container: 0,
                    ephemeral: false,
                    lan_events: Mutex::new(vec![]),
                };
                tokio::spawn(async move { handle_connection(p, &env, server).await });
                client
                    .write_all(b"CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n")
                    .await
                    .unwrap();
                let mut out = vec![0u8; 256];
                let n = client.read(&mut out).await.unwrap();
                let text = String::from_utf8_lossy(&out[..n]);
                assert!(text.starts_with("HTTP/1.1 503"), "{text}");
                assert!(text.contains("X-Hadron-Block: vpn-kill-switch"), "{text}");
            }

            // 2. Explicit 127.0.0.1 top-level navigation still works cleanly
            {
                let p = Arc::clone(&proxy);
                let accept = proxy_l.accept();
                let mut client = TcpStream::connect(proxy_addr).await.unwrap();
                let (server, _) = accept.await.unwrap();
                let env = MockEnv {
                    page_url: format!("http://127.0.0.1:{local_port}/"),
                    page_host: "127.0.0.1".into(),
                    blocked_hosts: vec![],
                    allow_lan: true,
                    https_only: false,
                    top_level: true,
                    container: 0,
                    ephemeral: false,
                    lan_events: Mutex::new(vec![]),
                };
                tokio::spawn(async move { handle_connection(p, &env, server).await });
                client
                    .write_all(
                        format!("CONNECT 127.0.0.1:{local_port} HTTP/1.1\r\nHost: 127.0.0.1:{local_port}\r\n\r\n")
                            .as_bytes(),
                    )
                    .await
                    .unwrap();
                let mut out = vec![0u8; 128];
                let n = client.read(&mut out).await.unwrap();
                assert!(String::from_utf8_lossy(&out[..n]).starts_with("HTTP/1.1 200"));
                client.write_all(b"lan-ok").await.unwrap();
                let n2 = client.read(&mut out).await.unwrap();
                assert_eq!(&out[..n2], b"lan-ok");
            }
        });
    }
}
