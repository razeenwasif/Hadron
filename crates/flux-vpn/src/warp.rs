use crate::config::{normalize_endpoint, now_ms, VpnProfile, VpnProfileKind, WARP_FREE_ID};
use base64::Engine as _;
use boringtun::x25519::{PublicKey, StaticSecret};
use serde_json::Value;
use std::time::{SystemTime, UNIX_EPOCH};

const WARP_REG_URL: &str = "https://api.cloudflareclient.com/v0a2158/reg";
const DEFAULT_WARP_PUBKEY: &str = "bmXOC+F1FxEMF9dyiK2H5/1SUtzH0JuVo51h2wPfgyo=";
const DEFAULT_WARP_ENDPOINT: &str = "engage.cloudflareclient.com:2408";

fn rfc3339_utc_now() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let hour = rem / 3600;
    let minute = (rem % 3600) / 60;
    let second = rem % 60;

    // Howard Hinnant's civil-from-days algorithm
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if m <= 2 { 1 } else { 0 };

    format!("{year:04}-{m:02}-{d:02}T{hour:02}:{minute:02}:{second:02}.000Z")
}

/// Auto-register an anonymous free Cloudflare WARP WireGuard profile.
pub async fn register_warp() -> Result<VpnProfile, String> {
    let mut key_bytes = [0u8; 32];
    rand::RngCore::fill_bytes(&mut rand::rngs::OsRng, &mut key_bytes);
    let secret = StaticSecret::from(key_bytes);
    let public = PublicKey::from(&secret);

    let private_b64 = base64::engine::general_purpose::STANDARD.encode(secret.to_bytes());
    let public_b64 = base64::engine::general_purpose::STANDARD.encode(public.as_bytes());
    let tos = rfc3339_utc_now();

    let json_val: Value = tokio::task::spawn_blocking(move || -> Result<Value, String> {
        let body = serde_json::json!({
            "key": public_b64,
            "install_id": "",
            "fcm_token": "",
            "tos": tos,
            "model": "PC",
            "serial_number": "",
            "locale": "en_US",
        });

        let agent = ureq::AgentBuilder::new()
            .timeout_connect(std::time::Duration::from_secs(6))
            .timeout_read(std::time::Duration::from_secs(8))
            .build();
        let resp = agent
            .post(WARP_REG_URL)
            .set("User-Agent", "okhttp/3.12.1")
            .set("CF-Client-Version", "a-6.11-2223")
            .set("Content-Type", "application/json; charset=UTF-8")
            .send_string(&body.to_string())
            .map_err(|e| format!("WARP registration failed: {e}"))?;

        let raw = resp
            .into_string()
            .map_err(|e| format!("failed reading WARP response: {e}"))?;
        serde_json::from_str::<Value>(&raw)
            .map_err(|e| format!("invalid WARP registration JSON: {e}"))
    })
    .await
    .map_err(|e| format!("WARP registration task failed: {e}"))??;

    parse_warp_response(&private_b64, &json_val)
}

/// Parse Cloudflare WARP `/reg` API JSON into a `VpnProfile`.
pub fn parse_warp_response(private_key_b64: &str, body: &Value) -> Result<VpnProfile, String> {
    let config = body
        .get("config")
        .ok_or_else(|| "WARP response missing config object".to_string())?;

    let mut reserved = [0u8; 3];
    if let Some(cid) = config.get("client_id").and_then(Value::as_str) {
        if let Ok(raw) = base64::engine::general_purpose::STANDARD.decode(cid.trim()) {
            if raw.len() >= 3 {
                reserved = [raw[0], raw[1], raw[2]];
            }
        }
    }

    let first_peer = config
        .get("peers")
        .and_then(Value::as_array)
        .and_then(|arr| arr.first());

    let peer_public_key = first_peer
        .and_then(|p| p.get("public_key"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_WARP_PUBKEY)
        .to_string();

    let raw_endpoint = first_peer
        .and_then(|p| p.get("endpoint"))
        .and_then(|e| e.get("host").or_else(|| e.get("v4")))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_WARP_ENDPOINT);
    let endpoint = normalize_endpoint(raw_endpoint, 2408).unwrap_or_else(|_| DEFAULT_WARP_ENDPOINT.to_string());

    let iface_addrs = config
        .get("interface")
        .and_then(|i| i.get("addresses"));

    let address_v4 = iface_addrs
        .and_then(|a| a.get("v4"))
        .and_then(Value::as_str)
        .map(|s| s.split('/').next().unwrap_or(s).trim())
        .filter(|s| !s.is_empty())
        .unwrap_or("172.16.0.2")
        .to_string();

    let address_v6 = iface_addrs
        .and_then(|a| a.get("v6"))
        .and_then(Value::as_str)
        .map(|s| s.split('/').next().unwrap_or(s).trim().to_string())
        .filter(|s| !s.is_empty());

    Ok(VpnProfile {
        id: WARP_FREE_ID.to_string(),
        name: "Cloudflare WARP (Free)".to_string(),
        kind: VpnProfileKind::Warp,
        private_key: private_key_b64.to_string(),
        peer_public_key,
        preshared_key: None,
        endpoint,
        address_v4,
        address_v6,
        dns: vec!["1.1.1.1".to_string(), "1.0.0.1".to_string()],
        mtu: 1280,
        reserved,
        persistent_keepalive: Some(25),
        created_ms: now_ms(),
    })
}
