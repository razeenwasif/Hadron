//! Built-in userspace WireGuard & Cloudflare WARP VPN state for Hadron.

use flux_vpn::{
    now_ms, parse_wg_conf, register_warp, VpnProfile, VpnProfileKind, WgTunnel, WARP_FREE_ID,
};
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use tauri::{AppHandle, Emitter, State};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default)]
struct VpnStore {
    active_profile_id: Option<String>,
    kill_switch: bool,
    block_webrtc: bool,
    routing_mode: String,
    routed_containers: Vec<u32>,
    route_ephemeral: bool,
    profiles: Vec<VpnProfile>,
}

impl Default for VpnStore {
    fn default() -> Self {
        Self {
            active_profile_id: Some(WARP_FREE_ID.to_string()),
            kill_switch: true,
            block_webrtc: true,
            routing_mode: "all".to_string(),
            routed_containers: Vec::new(),
            route_ephemeral: true,
            profiles: Vec::new(),
        }
    }
}

/// Sanitized profile metadata sent to the frontend (never contains private keys).
#[derive(Clone, Debug, Serialize, Deserialize, specta::Type)]
pub struct VpnProfileSummary {
    pub id: String,
    pub name: String,
    /// `"warp"` or `"wireguard"`
    pub kind: String,
    pub endpoint: String,
    pub address_v4: String,
    pub mtu: u16,
    pub created_ms: u64,
    pub provisioned: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, specta::Type)]
pub struct VpnStatus {
    /// `"disconnected"`, `"connecting"`, `"connected"`, or `"error"`
    pub state: String,
    pub active_profile_id: Option<String>,
    pub active_profile_name: Option<String>,
    pub exit_ip: Option<String>,
    pub exit_country: Option<String>,
    pub rx_bytes: u64,
    pub tx_bytes: u64,
    pub kill_switch: bool,
    pub block_webrtc: bool,
    pub routing_mode: String,
    pub routed_containers: Vec<u32>,
    pub route_ephemeral: bool,
    pub connected_since_ms: Option<u64>,
    pub last_error: Option<String>,
    pub profiles: Vec<VpnProfileSummary>,
}

/// Decision made by [`VpnState::route_for`] for a proxy connection.
#[derive(Clone)]
pub enum VpnRoute {
    Direct,
    Tunnel(Arc<WgTunnel>),
    KillBlocked,
}

pub struct VpnState {
    store: RwLock<VpnStore>,
    path: Option<PathBuf>,
    active_tunnel: RwLock<Option<Arc<WgTunnel>>>,
    connecting: AtomicBool,
    desired_connected: AtomicBool,
    exit_ip: RwLock<Option<String>>,
    exit_country: RwLock<Option<String>>,
    last_error: RwLock<Option<String>>,
    connected_since_ms: AtomicU64,
}

impl Default for VpnState {
    fn default() -> Self {
        Self::new()
    }
}

impl VpnState {
    pub fn new() -> Self {
        Self {
            store: RwLock::new(VpnStore::default()),
            path: None,
            active_tunnel: RwLock::new(None),
            connecting: AtomicBool::new(false),
            desired_connected: AtomicBool::new(false),
            exit_ip: RwLock::new(None),
            exit_country: RwLock::new(None),
            last_error: RwLock::new(None),
            connected_since_ms: AtomicU64::new(0),
        }
    }

    pub fn restore(path: PathBuf) -> Self {
        let store: VpnStore = std::fs::read_to_string(&path)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default();
        Self {
            store: RwLock::new(store),
            path: Some(path),
            ..Self::new()
        }
    }

    fn persist(&self) {
        let Some(path) = &self.path else { return };
        let snap = self.store.read().clone();
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let Ok(json) = serde_json::to_string_pretty(&snap) else {
            return;
        };
        let tmp = path.with_extension("tmp");
        #[cfg(unix)]
        {
            use std::io::Write;
            use std::os::unix::fs::OpenOptionsExt;
            if let Ok(mut f) = std::fs::OpenOptions::new()
                .create(true)
                .truncate(true)
                .write(true)
                .mode(0o600)
                .open(&tmp)
            {
                if f.write_all(json.as_bytes()).is_ok() {
                    let _ = std::fs::rename(&tmp, path);
                }
            }
        }
        #[cfg(not(unix))]
        {
            if std::fs::write(&tmp, json.as_bytes()).is_ok() {
                let _ = std::fs::rename(&tmp, path);
            }
        }
    }

    fn applies_to(&self, store: &VpnStore, container: u32, ephemeral: bool) -> bool {
        if store.routing_mode == "containers" {
            (ephemeral && store.route_ephemeral) || (!ephemeral && store.routed_containers.contains(&container))
        } else {
            true
        }
    }

    pub fn route_for(&self, container: u32, ephemeral: bool) -> VpnRoute {
        if !self.desired_connected.load(Ordering::Acquire) {
            return VpnRoute::Direct;
        }
        let store = self.store.read();
        if !self.applies_to(&store, container, ephemeral) {
            return VpnRoute::Direct;
        }
        if let Some(tun) = self.active_tunnel.read().as_ref() {
            if tun.is_healthy() {
                return VpnRoute::Tunnel(Arc::clone(tun));
            }
        }
        if store.kill_switch {
            VpnRoute::KillBlocked
        } else {
            VpnRoute::Direct
        }
    }

    pub fn should_block_webrtc(&self, container: u32, ephemeral: bool) -> bool {
        if !self.desired_connected.load(Ordering::Acquire) {
            return false;
        }
        let store = self.store.read();
        store.block_webrtc && self.applies_to(&store, container, ephemeral)
    }

    #[cfg(test)]
    pub(crate) fn set_desired_for_test(&self, on: bool) {
        self.desired_connected.store(on, Ordering::Release);
    }

    pub fn status(&self) -> VpnStatus {
        let store = self.store.read().clone();
        let tun_guard = self.active_tunnel.read();
        let (rx_bytes, tx_bytes, healthy) = match tun_guard.as_ref() {
            Some(t) => (t.rx_bytes(), t.tx_bytes(), t.is_healthy()),
            None => (0, 0, false),
        };
        drop(tun_guard);

        let last_err = self.last_error.read().clone();
        let state = if self.connecting.load(Ordering::Relaxed) {
            "connecting"
        } else if self.desired_connected.load(Ordering::Relaxed) && healthy {
            "connected"
        } else if last_err.is_some() {
            "error"
        } else {
            "disconnected"
        };

        let mut profiles = Vec::with_capacity(store.profiles.len() + 1);
        if let Some(warp) = store.profiles.iter().find(|p| p.id == WARP_FREE_ID) {
            profiles.push(summarize(warp, true));
        } else {
            profiles.push(VpnProfileSummary {
                id: WARP_FREE_ID.to_string(),
                name: "Cloudflare WARP (Free)".to_string(),
                kind: "warp".to_string(),
                endpoint: "engage.cloudflareclient.com:2408".to_string(),
                address_v4: "auto".to_string(),
                mtu: 1280,
                created_ms: 0,
                provisioned: false,
            });
        }
        for p in &store.profiles {
            if p.id != WARP_FREE_ID {
                profiles.push(summarize(p, true));
            }
        }

        let active_name = store
            .active_profile_id
            .as_ref()
            .and_then(|id| profiles.iter().find(|p| &p.id == id))
            .map(|p| p.name.clone());

        let since = self.connected_since_ms.load(Ordering::Relaxed);

        VpnStatus {
            state: state.to_string(),
            active_profile_id: store.active_profile_id,
            active_profile_name: active_name,
            exit_ip: self.exit_ip.read().clone(),
            exit_country: self.exit_country.read().clone(),
            rx_bytes,
            tx_bytes,
            kill_switch: store.kill_switch,
            block_webrtc: store.block_webrtc,
            routing_mode: store.routing_mode,
            routed_containers: store.routed_containers,
            route_ephemeral: store.route_ephemeral,
            connected_since_ms: (since > 0).then_some(since),
            last_error: last_err,
            profiles,
        }
    }

    fn emit(&self, app: &AppHandle) {
        let _ = app.emit("flux://vpn-status", self.status());
    }
}

fn summarize(p: &VpnProfile, provisioned: bool) -> VpnProfileSummary {
    VpnProfileSummary {
        id: p.id.clone(),
        name: p.name.clone(),
        kind: match p.kind {
            VpnProfileKind::Warp => "warp".to_string(),
            VpnProfileKind::WireGuard => "wireguard".to_string(),
        },
        endpoint: p.endpoint.clone(),
        address_v4: p.address_v4.clone(),
        mtu: p.mtu,
        created_ms: p.created_ms,
        provisioned,
    }
}

// ─── Tauri Commands ─────────────────────────────────────────────────────────

#[tauri::command]
pub fn vpn_status(state: State<'_, Arc<VpnState>>) -> VpnStatus {
    state.status()
}

#[tauri::command]
pub async fn vpn_connect(
    app: AppHandle,
    state: State<'_, Arc<VpnState>>,
    profile_id: Option<String>,
) -> Result<VpnStatus, String> {
    let target_id = profile_id
        .or_else(|| state.store.read().active_profile_id.clone())
        .unwrap_or_else(|| WARP_FREE_ID.to_string());

    if let Some(prev) = state.active_tunnel.write().take() {
        prev.shutdown();
    }
    *state.exit_ip.write() = None;
    *state.exit_country.write() = None;
    *state.last_error.write() = None;
    state.connected_since_ms.store(0, Ordering::Relaxed);
    state.connecting.store(true, Ordering::Release);
    state.desired_connected.store(true, Ordering::Release);
    {
        let mut store = state.store.write();
        store.active_profile_id = Some(target_id.clone());
    }
    state.persist();
    crate::webview::sync_webrtc_for_vpn(&app, &state);
    state.emit(&app);

    let existing_profile = state
        .store
        .read()
        .profiles
        .iter()
        .find(|p| p.id == target_id)
        .cloned();

    let profile = match existing_profile {
        Some(p) => p,
        None if target_id == WARP_FREE_ID => match register_warp().await {
            Ok(p) => {
                {
                    let mut store = state.store.write();
                    store.profiles.retain(|x| x.id != WARP_FREE_ID);
                    store.profiles.insert(0, p.clone());
                }
                state.persist();
                p
            }
            Err(e) => {
                state.connecting.store(false, Ordering::Release);
                *state.last_error.write() = Some(e.clone());
                state.emit(&app);
                return Err(e);
            }
        },
        None => {
            let err = format!("VPN profile not found: {target_id}");
            state.connecting.store(false, Ordering::Release);
            state.desired_connected.store(false, Ordering::Release);
            *state.last_error.write() = Some(err.clone());
            crate::webview::sync_webrtc_for_vpn(&app, &state);
            state.emit(&app);
            return Err(err);
        }
    };

    match WgTunnel::connect(&profile).await {
        Ok(tun) => {
            *state.active_tunnel.write() = Some(Arc::clone(&tun));
            state.connecting.store(false, Ordering::Release);
            state.connected_since_ms.store(now_ms(), Ordering::Relaxed);
            *state.last_error.write() = None;
            state.emit(&app);

            // Query verified exit IP asynchronously inside the new tunnel.
            let app_ip = app.clone();
            let state_ip = Arc::clone(&state);
            tauri::async_runtime::spawn(async move {
                if let Ok((ip, loc)) = tun.check_exit_ip().await {
                    *state_ip.exit_ip.write() = Some(ip);
                    *state_ip.exit_country.write() = loc;
                    state_ip.emit(&app_ip);
                }
            });

            Ok(state.status())
        }
        Err(e) => {
            state.connecting.store(false, Ordering::Release);
            *state.last_error.write() = Some(e.clone());
            state.emit(&app);
            Err(e)
        }
    }
}

#[tauri::command]
pub fn vpn_disconnect(app: AppHandle, state: State<'_, Arc<VpnState>>) -> VpnStatus {
    state.desired_connected.store(false, Ordering::Release);
    state.connecting.store(false, Ordering::Release);
    state.connected_since_ms.store(0, Ordering::Relaxed);
    *state.exit_ip.write() = None;
    *state.exit_country.write() = None;
    *state.last_error.write() = None;
    if let Some(prev) = state.active_tunnel.write().take() {
        prev.shutdown();
    }
    crate::webview::sync_webrtc_for_vpn(&app, &state);
    state.emit(&app);
    state.status()
}

#[tauri::command]
pub fn vpn_import_conf(
    app: AppHandle,
    state: State<'_, Arc<VpnState>>,
    name: String,
    conf_text: String,
) -> Result<VpnStatus, String> {
    let prof = parse_wg_conf(&name, &conf_text)?;
    let id = prof.id.clone();
    {
        let mut store = state.store.write();
        store.profiles.push(prof);
        store.active_profile_id = Some(id);
    }
    state.persist();
    state.emit(&app);
    Ok(state.status())
}

#[tauri::command]
pub fn vpn_delete_profile(
    app: AppHandle,
    state: State<'_, Arc<VpnState>>,
    profile_id: String,
) -> Result<VpnStatus, String> {
    if profile_id == WARP_FREE_ID {
        return Err("cannot delete built-in WARP profile".into());
    }
    let was_active = state
        .store
        .read()
        .active_profile_id
        .as_deref()
        == Some(profile_id.as_str());
    {
        let mut store = state.store.write();
        store.profiles.retain(|p| p.id != profile_id);
        if was_active {
            store.active_profile_id = Some(WARP_FREE_ID.to_string());
        }
    }
    if was_active {
        state.desired_connected.store(false, Ordering::Release);
        state.connecting.store(false, Ordering::Release);
        state.connected_since_ms.store(0, Ordering::Relaxed);
        if let Some(prev) = state.active_tunnel.write().take() {
            prev.shutdown();
        }
        *state.exit_ip.write() = None;
        *state.exit_country.write() = None;
        crate::webview::sync_webrtc_for_vpn(&app, &state);
    }
    state.persist();
    state.emit(&app);
    Ok(state.status())
}

#[tauri::command]
pub async fn vpn_rotate_warp(
    app: AppHandle,
    state: State<'_, Arc<VpnState>>,
) -> Result<VpnStatus, String> {
    let was_connected_warp = state.desired_connected.load(Ordering::Relaxed)
        && state.store.read().active_profile_id.as_deref() == Some(WARP_FREE_ID);
    let fresh = register_warp().await?;
    {
        let mut store = state.store.write();
        store.profiles.retain(|p| p.id != WARP_FREE_ID);
        store.profiles.insert(0, fresh);
        store.active_profile_id = Some(WARP_FREE_ID.to_string());
    }
    state.persist();
    state.emit(&app);
    if was_connected_warp {
        return vpn_connect(app, state, Some(WARP_FREE_ID.to_string())).await;
    }
    Ok(state.status())
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn vpn_set_options(
    app: AppHandle,
    state: State<'_, Arc<VpnState>>,
    kill_switch: Option<bool>,
    block_webrtc: Option<bool>,
    routing_mode: Option<String>,
    routed_containers: Option<Vec<u32>>,
    route_ephemeral: Option<bool>,
) -> Result<VpnStatus, String> {
    {
        let mut store = state.store.write();
        if let Some(ks) = kill_switch {
            store.kill_switch = ks;
        }
        if let Some(w) = block_webrtc {
            store.block_webrtc = w;
        }
        if let Some(mode) = routing_mode {
            match mode.as_str() {
                "all" | "containers" => store.routing_mode = mode,
                _ => return Err("routing_mode must be 'all' or 'containers'".into()),
            }
        }
        if let Some(containers) = routed_containers {
            store.routed_containers = containers;
        }
        if let Some(eph) = route_ephemeral {
            store.route_ephemeral = eph;
        }
    }
    state.persist();
    crate::webview::sync_webrtc_for_vpn(&app, &state);
    state.emit(&app);
    Ok(state.status())
}

#[tauri::command]
pub async fn vpn_check_ip(
    app: AppHandle,
    state: State<'_, Arc<VpnState>>,
) -> Result<VpnStatus, String> {
    let tun = state
        .active_tunnel
        .read()
        .clone()
        .ok_or_else(|| "VPN is not connected".to_string())?;
    let (ip, loc) = tun.check_exit_ip().await?;
    *state.exit_ip.write() = Some(ip);
    *state.exit_country.write() = loc;
    state.emit(&app);
    Ok(state.status())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn kill_switch_blocks_traffic_when_tunnel_is_down() {
        let st = VpnState::new();
        assert!(matches!(st.route_for(0, false), VpnRoute::Direct));

        st.desired_connected.store(true, Ordering::Release);
        assert!(matches!(st.route_for(0, false), VpnRoute::KillBlocked));

        st.store.write().kill_switch = false;
        assert!(matches!(st.route_for(0, false), VpnRoute::Direct));
    }

    #[test]
    fn container_routing_isolates_selected_containers_and_burner_tabs() {
        let st = VpnState::new();
        st.desired_connected.store(true, Ordering::Release);
        {
            let mut s = st.store.write();
            s.routing_mode = "containers".into();
            s.routed_containers = vec![2];
            s.route_ephemeral = true;
        }
        assert!(matches!(st.route_for(0, false), VpnRoute::Direct));
        assert!(matches!(st.route_for(2, false), VpnRoute::KillBlocked));
        assert!(matches!(st.route_for(0, true), VpnRoute::KillBlocked));
        assert!(!st.should_block_webrtc(0, false));
        assert!(st.should_block_webrtc(2, false));
        assert!(st.should_block_webrtc(0, true));
    }

    #[test]
    fn profile_summary_never_exposes_private_keys() {
        let st = VpnState::new();
        st.store.write().profiles.push(VpnProfile {
            id: WARP_FREE_ID.into(),
            name: "WARP".into(),
            kind: VpnProfileKind::Warp,
            private_key: "SUPER_SECRET_PRIVATE_KEY_NEVER_LEAK".into(),
            peer_public_key: "PUB".into(),
            preshared_key: Some("SUPER_SECRET_PSK".into()),
            endpoint: "1.2.3.4:2408".into(),
            address_v4: "172.16.0.2".into(),
            address_v6: None,
            dns: vec!["1.1.1.1".into()],
            mtu: 1280,
            reserved: [1, 2, 3],
            persistent_keepalive: Some(25),
            created_ms: 1,
        });
        let json = serde_json::to_string(&st.status()).unwrap();
        assert!(!json.contains("SUPER_SECRET_PRIVATE_KEY_NEVER_LEAK"));
        assert!(!json.contains("SUPER_SECRET_PSK"));
    }
}
