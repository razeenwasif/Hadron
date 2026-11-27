//! Live Per-Tab X-Ray Inspector (`engine-tab-xray`).
//!
//! Aggregates live WebContent process PID + memory/CPU (`TaskManager`),
//! per-tab network host ledger + CNAME/LAN-Shield blocks (`NetProxyState`),
//! remembered site permissions (`PermState`), and clear-on-close cookie flag.

use std::sync::Arc;
use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, Manager, State, Url};

use crate::cookies::CookieState;
use crate::netproxy::NetProxyState;
use crate::permissions::{PermState, SitePerm};
use crate::state::{FluxState, TabId, TabMeta};
use crate::taskmgr::TaskManager;

#[derive(Clone, Debug, Serialize, specta::Type, PartialEq, Eq)]
pub struct XRayHost {
    pub host: String,
    pub requests: u32,
    pub blocked: u32,
    pub cname: Option<String>,
    pub reason: Option<String>,
    pub is_local: bool,
}

#[derive(Clone, Debug, Serialize, specta::Type)]
pub struct TabXRay {
    pub tab_id: TabId,
    pub url: String,
    pub host: Option<String>,
    pub scheme: String,
    pub mode: String,
    pub pid: Option<u32>,
    pub mem_mb: Option<u64>,
    pub cpu: Option<f32>,
    pub doh_provider: String,
    pub lan_shield: bool,
    pub total_requests: u32,
    pub total_blocked: u32,
    pub hosts: Vec<XRayHost>,
    pub permissions: Vec<SitePerm>,
    pub clear_on_close: bool,
}

pub fn tab_mode(tab: &TabMeta) -> String {
    if tab.tor {
        "tor".into()
    } else if tab.ephemeral {
        "burner".into()
    } else if tab.private {
        "private".into()
    } else if tab.container != 0 {
        format!("container-{}", tab.container)
    } else {
        "standard".into()
    }
}

pub fn sort_hosts(hosts: &mut [XRayHost]) {
    hosts.sort_by(|a, b| {
        b.blocked
            .cmp(&a.blocked)
            .then_with(|| b.requests.cmp(&a.requests))
            .then_with(|| a.host.cmp(&b.host))
    });
}

async fn webcontent_pid(app: &AppHandle, tab_id: TabId) -> Option<u32> {
    #[cfg(target_os = "macos")]
    {
        let wv = app.get_webview(&format!("tab-{tab_id}"))?;
        let (tx, rx) = std::sync::mpsc::channel::<Option<u32>>();
        tauri::async_runtime::spawn(async move {
            let sent = wv
                .with_webview(move |p| unsafe {
                    use objc::runtime::{Object, BOOL, NO};
                    use objc::{msg_send, sel, sel_impl};
                    let wk = p.inner() as *mut Object;
                    let pid = if wk.is_null() {
                        None
                    } else {
                        let has: BOOL = msg_send![wk, respondsToSelector: sel!(_webProcessIdentifier)];
                        if has == NO {
                            None
                        } else {
                            let raw: i32 = msg_send![wk, _webProcessIdentifier];
                            (raw > 0).then_some(raw as u32)
                        }
                    };
                    let _ = tx.send(pid);
                })
                .is_ok();
            let _ = sent;
        });
        tauri::async_runtime::spawn_blocking(move || {
            rx.recv_timeout(Duration::from_millis(200)).ok().flatten()
        })
        .await
        .ok()
        .flatten()
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, tab_id);
        None
    }
}

#[tauri::command]
pub async fn tab_xray(
    app: AppHandle,
    state: State<'_, FluxState>,
    netproxy: State<'_, Arc<NetProxyState>>,
    perms: State<'_, PermState>,
    cookies: State<'_, CookieState>,
    tab_id: Option<TabId>,
) -> Result<TabXRay, String> {
    let tid = tab_id
        .or_else(|| state.active_tab())
        .ok_or("no active tab")?;
    let tab = state
        .tabs
        .get(&tid)
        .map(|t| t.clone())
        .ok_or("tab not found")?;

    let parsed = Url::parse(&tab.url).ok();
    let host = parsed
        .as_ref()
        .and_then(|u| u.host_str())
        .map(|h| h.to_ascii_lowercase());
    let scheme = parsed
        .as_ref()
        .map(|u| u.scheme().to_string())
        .unwrap_or_else(|| "flux".into());
    let mode = tab_mode(&tab);

    let pid = webcontent_pid(&app, tid).await;
    let (mem_mb, cpu) = match pid {
        Some(p) if p > 0 => {
            let app_c = app.clone();
            tauri::async_runtime::spawn_blocking(move || {
                app_c.state::<TaskManager>().process_stats(p)
            })
            .await
            .unwrap_or((None, None))
        }
        _ => (None, None),
    };

    let np_status = netproxy.status();
    let raw_hosts = netproxy.hosts_for_tab(tid);
    let mut hosts: Vec<XRayHost> = raw_hosts
        .into_iter()
        .map(|(h, r)| XRayHost {
            host: h,
            requests: r.requests,
            blocked: r.blocked,
            cname: r.cname,
            reason: r.reason,
            is_local: r.is_local,
        })
        .collect();
    sort_hosts(&mut hosts);
    hosts.truncate(40);

    let total_requests: u32 = hosts.iter().map(|h| h.requests).sum();
    let total_blocked: u32 = hosts.iter().map(|h| h.blocked).sum();

    let permissions = match &host {
        Some(h) => perms
            .list()
            .into_iter()
            .filter(|p| p.host.eq_ignore_ascii_case(h))
            .collect(),
        None => Vec::new(),
    };
    let clear_on_close = host
        .as_deref()
        .is_some_and(|h| cookies.should_clear_on_close(h));

    Ok(TabXRay {
        tab_id: tid,
        url: tab.url,
        host,
        scheme,
        mode,
        pid,
        mem_mb,
        cpu,
        doh_provider: np_status.doh_provider,
        lan_shield: np_status.lan_shield,
        total_requests,
        total_blocked,
        hosts,
        permissions,
        clear_on_close,
    })
}

/// Kill the WebContent process backing `tab_id` (refuses the main browser PID).
#[tauri::command]
pub async fn tab_xray_kill_process(
    app: AppHandle,
    tab_id: TabId,
) -> Result<bool, String> {
    if let Some(pid) = webcontent_pid(&app, tab_id).await {
        if pid != std::process::id() {
            let app_c = app.clone();
            let killed = tauri::async_runtime::spawn_blocking(move || {
                app_c.state::<TaskManager>().kill(pid)
            })
            .await
            .unwrap_or(false);
            if killed {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

/// Wipe all cookies + remembered permissions for `host`.
#[tauri::command]
pub fn tab_xray_nuke_site(
    app: AppHandle,
    perms: State<'_, PermState>,
    host: String,
) -> Result<(), String> {
    perms.clear_host(&host);
    crate::cookies::cookies_clear_site(app, host)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::TabKind;

    fn sample_tab() -> TabMeta {
        TabMeta {
            id: 1,
            kind: TabKind::Browser,
            url: "https://example.com".into(),
            title: "Example".into(),
            pinned: false,
            cluster: None,
            group: None,
            folder: None,
            custom_title: None,
            workspace: 1,
            private: false,
            tor: false,
            ephemeral: false,
            container: 0,
        }
    }

    #[test]
    fn classifies_security_modes_and_sorts_blocked_hosts_first() {
        let mut t = sample_tab();
        assert_eq!(tab_mode(&t), "standard");
        t.container = 2;
        assert_eq!(tab_mode(&t), "container-2");
        t.private = true;
        assert_eq!(tab_mode(&t), "private");
        t.ephemeral = true;
        assert_eq!(tab_mode(&t), "burner");
        t.tor = true;
        assert_eq!(tab_mode(&t), "tor");

        let mut list = vec![
            XRayHost {
                host: "cdn.example".into(),
                requests: 12,
                blocked: 0,
                cname: None,
                reason: None,
                is_local: false,
            },
            XRayHost {
                host: "metrics.example".into(),
                requests: 2,
                blocked: 2,
                cname: Some("omtrdc.net".into()),
                reason: Some("cname".into()),
                is_local: false,
            },
            XRayHost {
                host: "api.example".into(),
                requests: 4,
                blocked: 0,
                cname: None,
                reason: None,
                is_local: false,
            },
        ];
        sort_hosts(&mut list);
        assert_eq!(list[0].host, "metrics.example");
        assert_eq!(list[1].host, "cdn.example");
        assert_eq!(list[2].host, "api.example");
    }
}
