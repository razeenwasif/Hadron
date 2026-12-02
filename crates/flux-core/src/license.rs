//! Server-enforced / offline-verifiable Ed25519 Hadron+ entitlement tokens.
//!
//! Wire format:
//! `hadron1.<base64url_nopad(json_payload)>.<base64url_nopad(ed25519_sig_64)>`
//!
//! Hadron Core ships 100% free and open-source (`MPL-2.0`) with zero cloud
//! dependency. Users who subscribe to Hadron+ (optional cloud sync, privacy
//! relay, email aliases, cloud watchers, live boosts CDN, managed AI) receive
//! a signed Ed25519 entitlement token stored in the OS Keychain. Server endpoints
//! re-validate tokens server-side so client tampering cannot unlock paid infra.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::State;

use crate::plus::{plus_enabled, Entitlement, EntitlementVerifier};

const KEYRING_SERVICE: &str = "dev.flux.hadron.license";
const KEYRING_ACCOUNT: &str = "token";
const TOKEN_PREFIX: &str = "hadron1";
const MAX_GRACE_DAYS: u32 = 30;
const ACCOUNT_FILE_NAME: &str = "account.json";
const MAIL_FILE_NAME: &str = "mail.json";

/// SHA-256 hex digest of the normalized lowercase owner Google account email.
/// Stored as a one-way digest so no personal email appears in the MPL-2.0 source tree.
const OWNER_ADMIN_EMAIL_SHA256: &str =
    "943773d571b73339b3faa7d75d8edcbd0a00d15f2995ffd81d920d212aeff3dd";

const ADMIN_FEATURES: &[&str] = &[
    "cloud-sync",
    "privacy-relay",
    "email-aliases",
    "cloud-watchers",
    "live-boosts",
    "managed-ai",
    "adfree-search",
    "admin-override",
    "billing-bypass",
];

#[derive(Debug, Deserialize, Serialize)]
struct AccountFile {
    #[serde(default)]
    email: String,
}

fn normalize_email(email: &str) -> String {
    email.trim().to_ascii_lowercase()
}

fn email_sha256_hex(email: &str) -> String {
    let digest = Sha256::digest(normalize_email(email).as_bytes());
    let mut out = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

fn push_hex_hashes(out: &mut Vec<String>, raw: &str) {
    for part in raw.split(',') {
        let hex = part.trim().to_ascii_lowercase();
        if hex.len() == 64 && hex.bytes().all(|b| b.is_ascii_hexdigit()) && !out.contains(&hex) {
            out.push(hex);
        }
    }
}

fn default_admin_hashes() -> Vec<String> {
    let mut hashes = vec![OWNER_ADMIN_EMAIL_SHA256.to_string()];
    if let Some(compile_time) = option_env!("HADRON_ADMIN_EMAIL_SHA256") {
        push_hex_hashes(&mut hashes, compile_time);
    }
    if let Ok(runtime) = std::env::var("HADRON_ADMIN_EMAIL_SHA256") {
        push_hex_hashes(&mut hashes, &runtime);
    }
    hashes
}

fn is_admin_email_with_hashes(email: &str, hashes: &[String]) -> bool {
    let norm = normalize_email(email);
    if norm.is_empty() {
        return false;
    }
    let digest = email_sha256_hex(&norm);
    hashes.iter().any(|h| h.eq_ignore_ascii_case(&digest))
}

pub fn is_admin_email(email: &str) -> bool {
    is_admin_email_with_hashes(email, &default_admin_hashes())
}

fn valid_email(email: &str) -> bool {
    let Some((local, domain)) = email.split_once('@') else {
        return false;
    };
    !local.is_empty()
        && !domain.is_empty()
        && !domain.contains('@')
        && domain.contains('.')
        && !email.chars().any(char::is_whitespace)
}

fn read_account_file(path: &Path) -> Option<Option<String>> {
    let raw = std::fs::read_to_string(path).ok()?;
    let parsed: AccountFile = serde_json::from_str(&raw).ok()?;
    let trimmed = parsed.email.trim().to_string();
    if trimmed.is_empty() {
        Some(None)
    } else {
        Some(Some(trimmed))
    }
}

fn load_initial_account_email(data_dir: Option<&Path>) -> Option<String> {
    let dir = data_dir?;
    // If account.json exists, it is authoritative (even when explicitly cleared to "").
    if let Some(explicit) = read_account_file(&dir.join(ACCOUNT_FILE_NAME)) {
        return explicit;
    }
    // Otherwise fall back to the configured Mail email (e.g. Google/Gmail IMAP).
    read_account_file(&dir.join(MAIL_FILE_NAME)).flatten()
}

/// Default production Ed25519 verifying key matching the deployed
/// `hadronApi` Firebase Function (`hadron-browser`). Override at compile time
/// via `HADRON_PLUS_PUBKEY_HEX` if rotating keys.
const DEFAULT_PUBKEY_BYTES: [u8; 32] = [
    0xd9, 0x35, 0x01, 0xc6, 0x0e, 0xb6, 0xcb, 0xde, 0xce, 0xdf, 0x74, 0x5b, 0xeb, 0xb4, 0x06, 0x2d,
    0x14, 0x23, 0xa6, 0x30, 0xf2, 0xc3, 0xc9, 0xa9, 0x5a, 0x4b, 0xae, 0x80, 0xea, 0x8b, 0x88, 0x91,
];

fn configured_pubkey() -> [u8; 32] {
    if let Some(hex_str) = option_env!("HADRON_PLUS_PUBKEY_HEX") {
        if let Some(bytes) = decode_hex32(hex_str.trim()) {
            return bytes;
        }
    }
    DEFAULT_PUBKEY_BYTES
}

fn decode_hex32(s: &str) -> Option<[u8; 32]> {
    if s.len() != 64 {
        return None;
    }
    let mut out = [0u8; 32];
    for (i, chunk) in s.as_bytes().chunks_exact(2).enumerate() {
        let pair = std::str::from_utf8(chunk).ok()?;
        out[i] = u8::from_str_radix(pair, 16).ok()?;
    }
    Some(out)
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Offline Ed25519 token verifier bound to a pinned verifying key.
#[derive(Clone, Debug)]
pub struct Ed25519Verifier {
    pubkey: [u8; 32],
}

impl Default for Ed25519Verifier {
    fn default() -> Self {
        Self {
            pubkey: configured_pubkey(),
        }
    }
}

impl Ed25519Verifier {
    pub fn with_key(pubkey: [u8; 32]) -> Self {
        Self { pubkey }
    }
}

impl EntitlementVerifier for Ed25519Verifier {
    fn verify_token(&self, raw: &str, now: u64) -> Result<(Entitlement, bool), String> {
        let trimmed = raw.trim();
        let mut parts = trimmed.split('.');
        let (Some(prefix), Some(payload_b64), Some(sig_b64), None) =
            (parts.next(), parts.next(), parts.next(), parts.next())
        else {
            return Err("invalid token format (expected hadron1.<payload>.<sig>)".into());
        };
        if prefix != TOKEN_PREFIX || payload_b64.is_empty() || sig_b64.is_empty() {
            return Err("invalid token prefix or empty segments".into());
        }

        let sig_bytes = URL_SAFE_NO_PAD
            .decode(sig_b64.as_bytes())
            .map_err(|_| "invalid base64url signature".to_string())?;
        let sig = Signature::from_slice(&sig_bytes)
            .map_err(|_| "invalid Ed25519 signature length".to_string())?;
        let vk = VerifyingKey::from_bytes(&self.pubkey)
            .map_err(|_| "invalid verifying key".to_string())?;
        vk.verify(payload_b64.as_bytes(), &sig)
            .map_err(|_| "signature verification failed".to_string())?;

        let payload_bytes = URL_SAFE_NO_PAD
            .decode(payload_b64.as_bytes())
            .map_err(|_| "invalid base64url payload".to_string())?;
        let ent: Entitlement = serde_json::from_slice(&payload_bytes)
            .map_err(|e| format!("invalid entitlement payload: {e}"))?;

        if ent.sub.trim().is_empty() {
            return Err("entitlement missing subject".into());
        }

        if now <= ent.exp {
            return Ok((ent, false));
        }
        let grace_secs = u64::from(ent.grace_days.min(MAX_GRACE_DAYS)) * 86_400;
        if now <= ent.exp.saturating_add(grace_secs) {
            return Ok((ent, true));
        }
        Err("subscription token expired past offline grace window".into())
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, specta::Type)]
pub struct LicenseStatus {
    pub tier: String,
    pub active: bool,
    pub is_admin: bool,
    pub account_email: Option<String>,
    pub in_grace: bool,
    pub subject: Option<String>,
    pub expires_at: Option<u64>,
    pub features: Vec<String>,
    pub plus_build: bool,
}

impl Default for LicenseStatus {
    fn default() -> Self {
        Self {
            tier: "core".into(),
            active: false,
            is_admin: false,
            account_email: None,
            in_grace: false,
            subject: None,
            expires_at: None,
            features: Vec::new(),
            plus_build: plus_enabled(),
        }
    }
}

impl LicenseStatus {
    fn admin(email: String) -> Self {
        Self {
            tier: "admin".into(),
            active: true,
            is_admin: true,
            account_email: Some(email.clone()),
            in_grace: false,
            subject: Some(email),
            expires_at: None,
            features: ADMIN_FEATURES.iter().map(|s| (*s).to_string()).collect(),
            plus_build: plus_enabled(),
        }
    }

    fn from_entitlement(ent: Entitlement, in_grace: bool, account_email: Option<String>) -> Self {
        Self {
            tier: if ent.plan.trim().is_empty() {
                "plus".into()
            } else {
                ent.plan
            },
            active: true,
            is_admin: false,
            account_email,
            in_grace,
            subject: Some(ent.sub),
            expires_at: Some(ent.exp),
            features: ent.features,
            plus_build: plus_enabled(),
        }
    }
}

pub const DEFAULT_CLOUD_API_BASE: &str = "https://hadron-browser.web.app";

pub fn cloud_api_base() -> String {
    if let Ok(url) = std::env::var("HADRON_CLOUD_URL") {
        let trimmed = url.trim().trim_end_matches('/').to_string();
        if trimmed.starts_with("https://")
            || trimmed.starts_with("http://127.0.0.1")
            || trimmed.starts_with("http://localhost")
        {
            return trimmed;
        }
    }
    DEFAULT_CLOUD_API_BASE.to_string()
}

#[derive(Clone, Debug, Serialize, Deserialize, specta::Type)]
pub struct CloudHealth {
    pub online: bool,
    pub base_url: String,
    pub stripe: bool,
    pub paypal: bool,
    pub pubkey_hex: Option<String>,
    pub free_year_promo: bool,
    pub free_year_days: u32,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, specta::Type)]
pub struct CheckoutSessionInfo {
    pub session_id: String,
    pub provider: String,
    pub checkout_url: String,
    pub mode: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, specta::Type)]
pub struct CheckoutClaimResult {
    pub status: String,
    pub license: Option<LicenseStatus>,
}

pub struct LicenseState {
    verifier: Arc<dyn EntitlementVerifier>,
    status: RwLock<LicenseStatus>,
    token_entitlement: RwLock<Option<(Entitlement, bool)>>,
    raw_token: RwLock<Option<String>>,
    account_email: RwLock<Option<String>>,
    admin_hashes: Vec<String>,
    data_dir: Option<PathBuf>,
    keyring_enabled: bool,
}

impl Default for LicenseState {
    fn default() -> Self {
        Self {
            verifier: Arc::new(Ed25519Verifier::default()),
            status: RwLock::new(LicenseStatus::default()),
            token_entitlement: RwLock::new(None),
            raw_token: RwLock::new(None),
            account_email: RwLock::new(None),
            admin_hashes: default_admin_hashes(),
            data_dir: None,
            keyring_enabled: false,
        }
    }
}

impl LicenseState {
    /// Load any stored entitlement token from the OS Keychain and resolve the
    /// persisted Google account / Mail fallback from `data_dir` offline.
    pub fn load(data_dir: Option<PathBuf>) -> Self {
        Self::load_with_hashes(data_dir, default_admin_hashes(), !cfg!(feature = "native-smoke"))
    }

    fn load_with_hashes(
        data_dir: Option<PathBuf>,
        admin_hashes: Vec<String>,
        keyring_enabled: bool,
    ) -> Self {
        let mut token_entitlement = None;
        let mut raw_token = None;
        if keyring_enabled {
            let verifier = Ed25519Verifier::default();
            if let Ok(entry) = keyring::Entry::new(KEYRING_SERVICE, KEYRING_ACCOUNT) {
                if let Ok(token) = entry.get_password() {
                    if let Ok((ent, in_grace)) = verifier.verify_token(&token, now_secs()) {
                        token_entitlement = Some((ent, in_grace));
                        raw_token = Some(token.trim().to_string());
                    }
                }
            }
        }
        let account_email = load_initial_account_email(data_dir.as_deref());
        let state = Self {
            verifier: Arc::new(Ed25519Verifier::default()),
            status: RwLock::new(LicenseStatus::default()),
            token_entitlement: RwLock::new(token_entitlement),
            raw_token: RwLock::new(raw_token),
            account_email: RwLock::new(account_email),
            admin_hashes,
            data_dir,
            keyring_enabled,
        };
        let next = state.recompute_status();
        *state.status.write() = next;
        state
    }

    pub fn with_verifier(verifier: Arc<dyn EntitlementVerifier>) -> Self {
        Self {
            verifier,
            status: RwLock::new(LicenseStatus::default()),
            token_entitlement: RwLock::new(None),
            raw_token: RwLock::new(None),
            account_email: RwLock::new(None),
            admin_hashes: default_admin_hashes(),
            data_dir: None,
            keyring_enabled: false,
        }
    }

    #[cfg(test)]
    fn with_test_config(
        verifier: Arc<dyn EntitlementVerifier>,
        data_dir: Option<PathBuf>,
        admin_hashes: Vec<String>,
    ) -> Self {
        let account_email = load_initial_account_email(data_dir.as_deref());
        let state = Self {
            verifier,
            status: RwLock::new(LicenseStatus::default()),
            token_entitlement: RwLock::new(None),
            raw_token: RwLock::new(None),
            account_email: RwLock::new(account_email),
            admin_hashes,
            data_dir,
            keyring_enabled: false,
        };
        let next = state.recompute_status();
        *state.status.write() = next;
        state
    }

    pub fn raw_token(&self) -> Option<String> {
        self.raw_token.read().clone()
    }

    fn recompute_status(&self) -> LicenseStatus {
        let email = self.account_email.read().clone();
        if let Some(ref addr) = email {
            if is_admin_email_with_hashes(addr, &self.admin_hashes) {
                return LicenseStatus::admin(addr.clone());
            }
        }
        if let Some((ent, in_grace)) = self.token_entitlement.read().clone() {
            return LicenseStatus::from_entitlement(ent, in_grace, email);
        }
        let mut base = LicenseStatus::default();
        base.account_email = email;
        base
    }

    pub fn status(&self) -> LicenseStatus {
        self.status.read().clone()
    }

    pub fn activate(&self, token: &str) -> Result<LicenseStatus, String> {
        let trimmed = token.trim().to_string();
        let (ent, in_grace) = self.verifier.verify_token(&trimmed, now_secs())?;
        if self.keyring_enabled {
            if let Ok(entry) = keyring::Entry::new(KEYRING_SERVICE, KEYRING_ACCOUNT) {
                let _ = entry.set_password(&trimmed);
            }
        }
        *self.token_entitlement.write() = Some((ent, in_grace));
        *self.raw_token.write() = Some(trimmed);
        let next = self.recompute_status();
        *self.status.write() = next.clone();
        Ok(next)
    }

    pub fn clear(&self) -> LicenseStatus {
        if self.keyring_enabled {
            if let Ok(entry) = keyring::Entry::new(KEYRING_SERVICE, KEYRING_ACCOUNT) {
                let _ = entry.delete_credential();
            }
        }
        *self.token_entitlement.write() = None;
        *self.raw_token.write() = None;
        let next = self.recompute_status();
        *self.status.write() = next.clone();
        next
    }

    pub fn set_account_email(&self, email: &str) -> Result<LicenseStatus, String> {
        let trimmed = email.trim();
        let next_email = if trimmed.is_empty() {
            None
        } else {
            if !valid_email(trimmed) {
                return Err("Enter a valid email address".into());
            }
            Some(trimmed.to_string())
        };
        if let Some(ref dir) = self.data_dir {
            let _ = std::fs::create_dir_all(dir);
            let payload = AccountFile {
                email: next_email.clone().unwrap_or_default(),
            };
            if let Ok(bytes) = serde_json::to_vec_pretty(&payload) {
                let _ = std::fs::write(dir.join(ACCOUNT_FILE_NAME), bytes);
            }
        }
        *self.account_email.write() = next_email;
        let next = self.recompute_status();
        *self.status.write() = next.clone();
        Ok(next)
    }
}

#[tauri::command]
pub fn license_status(state: State<'_, LicenseState>) -> LicenseStatus {
    state.status()
}

#[tauri::command]
pub fn license_activate(
    state: State<'_, LicenseState>,
    token: String,
) -> Result<LicenseStatus, String> {
    state.activate(&token)
}

#[tauri::command]
pub fn license_clear(state: State<'_, LicenseState>) -> LicenseStatus {
    state.clear()
}

#[tauri::command]
pub fn license_set_account_email(
    state: State<'_, LicenseState>,
    email: String,
) -> Result<LicenseStatus, String> {
    state.set_account_email(&email)
}

fn http_agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout(std::time::Duration::from_secs(12))
        .build()
}

fn url_encode_param(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for b in raw.as_bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(*b as char);
            }
            _ => {
                use std::fmt::Write as _;
                let _ = write!(&mut out, "%{b:02X}");
            }
        }
    }
    out
}

fn extract_ureq_error(err: ureq::Error, prefix: &str) -> String {
    match err {
        ureq::Error::Status(code, resp) => {
            let body = resp.into_string().unwrap_or_default();
            if let Ok(val) = serde_json::from_str::<serde_json::Value>(&body) {
                if let Some(msg) = val["error"].as_str().map(str::trim).filter(|s| !s.is_empty()) {
                    return msg.to_string();
                }
            }
            let detail = body.trim();
            if detail.is_empty() {
                format!("{prefix} (HTTP {code})")
            } else {
                format!("{prefix} (HTTP {code}): {detail}")
            }
        }
        other => format!("{prefix}: {other}"),
    }
}

pub fn cloud_health_with_base(base: &str) -> CloudHealth {
    let url = format!("{}/api/v1/health", base.trim_end_matches('/'));
    match http_agent().get(&url).call() {
        Ok(resp) => match resp.into_json::<serde_json::Value>() {
            Ok(v) => CloudHealth {
                online: v["ok"].as_bool().unwrap_or(false),
                base_url: base.to_string(),
                stripe: v["providers"]["stripe"].as_bool().unwrap_or(false),
                paypal: v["providers"]["paypal"].as_bool().unwrap_or(false),
                pubkey_hex: v["pubkey_hex"].as_str().map(String::from),
                free_year_promo: v["launch_promo"]["enabled"].as_bool().unwrap_or(false),
                free_year_days: u32::try_from(v["launch_promo"]["duration_days"].as_u64().unwrap_or(0))
                    .unwrap_or(0),
                error: None,
            },
            Err(e) => CloudHealth {
                online: false,
                base_url: base.to_string(),
                stripe: false,
                paypal: false,
                pubkey_hex: None,
                free_year_promo: false,
                free_year_days: 0,
                error: Some(format!("invalid health response: {e}")),
            },
        },
        Err(e) => CloudHealth {
            online: false,
            base_url: base.to_string(),
            stripe: false,
            paypal: false,
            pubkey_hex: None,
            free_year_promo: false,
            free_year_days: 0,
            error: Some(e.to_string()),
        },
    }
}

pub fn start_checkout_with_base(
    base: &str,
    email: &str,
    interval: &str,
    provider: &str,
    promo_code: Option<&str>,
) -> Result<CheckoutSessionInfo, String> {
    let url = format!("{}/api/v1/checkout/session", base.trim_end_matches('/'));
    let body = serde_json::json!({
        "email": email.trim(),
        "interval": interval.trim(),
        "provider": provider.trim(),
        "promo_code": promo_code.map(str::trim).filter(|s| !s.is_empty()),
    });
    let resp = http_agent()
        .post(&url)
        .set("Content-Type", "application/json")
        .send_json(body)
        .map_err(|e| extract_ureq_error(e, "checkout session failed"))?;
    resp.into_json::<CheckoutSessionInfo>()
        .map_err(|e| format!("invalid checkout session response: {e}"))
}

pub fn claim_free_year_with_base(base: &str, email: &str) -> Result<String, String> {
    let url = format!("{}/api/v1/promo/claim-free-year", base.trim_end_matches('/'));
    let resp = http_agent()
        .post(&url)
        .set("Content-Type", "application/json")
        .send_json(serde_json::json!({ "email": email.trim() }))
        .map_err(|e| extract_ureq_error(e, "free launch pass claim failed"))?;
    let val: serde_json::Value = resp
        .into_json()
        .map_err(|e| format!("invalid promo claim response: {e}"))?;
    val["token"]
        .as_str()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "promo claim response missing token".to_string())
}

#[derive(Deserialize)]
struct RawCheckoutStatus {
    status: String,
    #[serde(default)]
    token: Option<String>,
}

fn fetch_checkout_status_with_base(
    base: &str,
    session_id: &str,
) -> Result<RawCheckoutStatus, String> {
    let url = format!(
        "{}/api/v1/checkout/status?session_id={}",
        base.trim_end_matches('/'),
        url_encode_param(session_id.trim())
    );
    let resp = http_agent()
        .get(&url)
        .call()
        .map_err(|e| format!("checkout status failed: {e}"))?;
    resp.into_json::<RawCheckoutStatus>()
        .map_err(|e| format!("invalid checkout status response: {e}"))
}

fn refresh_token_with_base(base: &str, bearer: &str) -> Result<String, String> {
    let url = format!("{}/api/v1/license/refresh", base.trim_end_matches('/'));
    let resp = http_agent()
        .post(&url)
        .set("Authorization", &format!("Bearer {bearer}"))
        .send_string("")
        .map_err(|e| extract_ureq_error(e, "license refresh failed"))?;
    let val: serde_json::Value = resp
        .into_json()
        .map_err(|e| format!("invalid refresh response: {e}"))?;
    val["token"]
        .as_str()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "refresh response missing token".to_string())
}

fn billing_portal_with_base(base: &str, bearer: &str) -> Result<String, String> {
    let url = format!("{}/api/v1/billing/portal", base.trim_end_matches('/'));
    let resp = http_agent()
        .post(&url)
        .set("Authorization", &format!("Bearer {bearer}"))
        .send_string("")
        .map_err(|e| extract_ureq_error(e, "billing portal failed"))?;
    let val: serde_json::Value = resp
        .into_json()
        .map_err(|e| format!("invalid billing portal response: {e}"))?;
    val["portal_url"]
        .as_str()
        .map(|s| s.trim().to_string())
        .filter(|s| s.starts_with("https://") || s.starts_with("http://127.0.0.1"))
        .ok_or_else(|| "billing portal response missing url".to_string())
}

#[tauri::command]
pub async fn license_cloud_health() -> CloudHealth {
    tauri::async_runtime::spawn_blocking(move || cloud_health_with_base(&cloud_api_base()))
        .await
        .unwrap_or_else(|e| CloudHealth {
            online: false,
            base_url: cloud_api_base(),
            stripe: false,
            paypal: false,
            pubkey_hex: None,
            free_year_promo: false,
            free_year_days: 0,
            error: Some(e.to_string()),
        })
}

#[tauri::command]
pub async fn license_claim_free_year(
    state: State<'_, LicenseState>,
    email: String,
) -> Result<LicenseStatus, String> {
    let trimmed = email.trim().to_string();
    let base = cloud_api_base();
    let token = tauri::async_runtime::spawn_blocking(move || {
        claim_free_year_with_base(&base, &trimmed)
    })
    .await
    .map_err(|e| e.to_string())??;
    let mut status = state.activate(&token)?;
    if status.account_email.is_none() {
        if let Ok(updated) = state.set_account_email(&email) {
            status = updated;
        }
    }
    Ok(status)
}

#[tauri::command]
pub async fn license_start_checkout(
    email: String,
    interval: String,
    provider: String,
    promo_code: Option<String>,
) -> Result<CheckoutSessionInfo, String> {
    tauri::async_runtime::spawn_blocking(move || {
        start_checkout_with_base(
            &cloud_api_base(),
            &email,
            &interval,
            &provider,
            promo_code.as_deref(),
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn license_claim_checkout(
    state: State<'_, LicenseState>,
    session_id: String,
) -> Result<CheckoutClaimResult, String> {
    let base = cloud_api_base();
    let res = tauri::async_runtime::spawn_blocking(move || {
        fetch_checkout_status_with_base(&base, &session_id)
    })
    .await
    .map_err(|e| e.to_string())??;
    if res.status == "completed" {
        if let Some(tok) = res.token {
            let st = state.activate(&tok)?;
            return Ok(CheckoutClaimResult {
                status: res.status,
                license: Some(st),
            });
        }
    }
    Ok(CheckoutClaimResult {
        status: res.status,
        license: None,
    })
}

#[tauri::command]
pub async fn license_refresh(state: State<'_, LicenseState>) -> Result<LicenseStatus, String> {
    let bearer = state
        .raw_token()
        .ok_or_else(|| "No active Hadron+ entitlement token to refresh".to_string())?;
    let base = cloud_api_base();
    let next_tok = tauri::async_runtime::spawn_blocking(move || {
        refresh_token_with_base(&base, &bearer)
    })
    .await
    .map_err(|e| e.to_string())??;
    state.activate(&next_tok)
}

#[tauri::command]
pub async fn license_billing_portal(state: State<'_, LicenseState>) -> Result<String, String> {
    let bearer = state
        .raw_token()
        .ok_or_else(|| "No active Hadron+ entitlement token".to_string())?;
    let base = cloud_api_base();
    tauri::async_runtime::spawn_blocking(move || billing_portal_with_base(&base, &bearer))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};

    fn sign_test_token(sk: &SigningKey, ent: &Entitlement) -> String {
        let payload_json = serde_json::to_vec(ent).unwrap();
        let payload_b64 = URL_SAFE_NO_PAD.encode(payload_json);
        let sig = sk.sign(payload_b64.as_bytes());
        let sig_b64 = URL_SAFE_NO_PAD.encode(sig.to_bytes());
        format!("{TOKEN_PREFIX}.{payload_b64}.{sig_b64}")
    }

    fn sample_ent(exp: u64, grace_days: u32) -> Entitlement {
        Entitlement {
            sub: "user_123".into(),
            plan: "plus".into(),
            features: vec!["cloud-sync".into(), "privacy-relay".into()],
            iat: 1_700_000_000,
            exp,
            grace_days,
        }
    }

    #[test]
    fn verifies_active_grace_and_rejects_expired_or_tampered_tokens() {
        let sk = SigningKey::from_bytes(&[7u8; 32]);
        let verifier = Ed25519Verifier::with_key(sk.verifying_key().to_bytes());

        let now = now_secs();
        let active_tok = sign_test_token(&sk, &sample_ent(now + 3600, 30));
        let (ent, grace) = verifier.verify_token(&active_tok, now).unwrap();
        assert!(!grace);
        assert_eq!(ent.sub, "user_123");

        // Expired 5 days ago, within 30-day offline grace window.
        let grace_tok = sign_test_token(&sk, &sample_ent(now - 5 * 86_400, 30));
        let (_, in_grace) = verifier.verify_token(&grace_tok, now).unwrap();
        assert!(in_grace);

        // Expired 31 days ago, past 30-day offline grace window.
        let dead_tok = sign_test_token(&sk, &sample_ent(now - 31 * 86_400, 30));
        assert!(verifier.verify_token(&dead_tok, now).is_err());

        // Tampered payload fails signature check.
        let mut parts: Vec<String> = active_tok.split('.').map(String::from).collect();
        let forged_payload = URL_SAFE_NO_PAD.encode(
            serde_json::to_vec(&sample_ent(now + 99_999_999, 30)).unwrap(),
        );
        parts[1] = forged_payload;
        assert!(verifier.verify_token(&parts.join("."), now).is_err());

        // Wrong verifying key rejected.
        let other = SigningKey::from_bytes(&[9u8; 32]);
        let wrong_verifier = Ed25519Verifier::with_key(other.verifying_key().to_bytes());
        assert!(wrong_verifier.verify_token(&active_tok, now).is_err());

        // Malformed format rejected.
        assert!(verifier.verify_token("not-a-token", now).is_err());

        // LicenseState activate + clear cycle.
        let st = LicenseState::with_verifier(Arc::new(verifier));
        assert!(!st.status().active);
        let act = st.activate(&active_tok).unwrap();
        assert!(act.active);
        assert_eq!(act.tier, "plus");
        let cleared = st.clear();
        assert!(!cleared.active);
        assert_eq!(cleared.tier, "core");
    }

    #[test]
    fn owner_admin_digest_is_valid_sha256_hex() {
        assert_eq!(OWNER_ADMIN_EMAIL_SHA256.len(), 64);
        assert!(OWNER_ADMIN_EMAIL_SHA256
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')));
    }

    #[test]
    fn admin_email_matching_persistence_and_fallback() {
        let sk = SigningKey::from_bytes(&[7u8; 32]);
        let verifier = Arc::new(Ed25519Verifier::with_key(sk.verifying_key().to_bytes()));
        let active_tok = sign_test_token(&sk, &sample_ent(now_secs() + 3600, 30));

        let admin_email = "owner-admin@example.test";
        let other_email = "member@example.test";
        let hashes = vec![email_sha256_hex(admin_email)];

        assert!(is_admin_email_with_hashes("  Owner-Admin@Example.Test ", &hashes));
        assert!(!is_admin_email_with_hashes(other_email, &hashes));
        assert!(!is_admin_email_with_hashes("", &hashes));

        let tmp = std::env::temp_dir().join(format!(
            "hadron-license-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();
        std::fs::write(
            tmp.join(MAIL_FILE_NAME),
            format!(r#"{{"host":"imap.gmail.com","port":993,"email":"{admin_email}"}}"#),
        )
        .unwrap();

        // Mail config fallback automatically activates owner admin privileges.
        let st = LicenseState::with_test_config(verifier.clone(), Some(tmp.clone()), hashes.clone());
        let initial = st.status();
        assert!(initial.is_admin);
        assert!(initial.active);
        assert_eq!(initial.tier, "admin");
        assert_eq!(initial.account_email.as_deref(), Some(admin_email));
        assert!(initial.features.iter().any(|f| f == "admin-override"));

        // Clearing Ed25519 key preserves admin privileges when admin account is active.
        let _ = st.activate(&active_tok).unwrap();
        let after_clear = st.clear();
        assert!(after_clear.is_admin);
        assert_eq!(after_clear.tier, "admin");

        // Invalid email rejected.
        assert!(st.set_account_email("not-an-email").is_err());

        // Switching to a non-admin email falls back to core and persists to account.json.
        let non_admin = st.set_account_email(other_email).unwrap();
        assert!(!non_admin.is_admin);
        assert!(!non_admin.active);
        assert_eq!(non_admin.tier, "core");
        assert_eq!(non_admin.account_email.as_deref(), Some(other_email));

        // Explicitly clearing overrides mail.json fallback on reload.
        let cleared_acct = st.set_account_email("").unwrap();
        assert!(!cleared_acct.is_admin);
        assert_eq!(cleared_acct.account_email, None);
        let reloaded = LicenseState::with_test_config(verifier, Some(tmp.clone()), hashes.clone());
        assert!(!reloaded.status().is_admin);
        assert_eq!(reloaded.status().account_email, None);

        // Setting admin email explicitly restores admin status.
        let restored = reloaded.set_account_email("OWNER-ADMIN@example.test").unwrap();
        assert!(restored.is_admin);
        assert!(restored.active);
        assert_eq!(restored.tier, "admin");

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn cross_language_node_ed25519_vector_verifies_in_rust() {
        let sk = SigningKey::from_bytes(&[7u8; 32]);
        let rust_pub = sk.verifying_key().to_bytes();
        let node_pub =
            decode_hex32("ea4a6c63e29c520abef5507b132ec5f9954776aebebe7b92421eea691446d22c")
                .expect("32-byte pubkey hex");
        assert_eq!(rust_pub, node_pub);

        let node_token = "hadron1.eyJzdWIiOiJub2RlX3VzZXJfMSIsInBsYW4iOiJwbHVzIiwiZmVhdHVyZXMiOlsiY2xvdWQtc3luYyIsInByaXZhY3ktcmVsYXkiXSwiaWF0IjoxODAwMDAwMDAwLCJleHAiOjQxMDI0NDQ4MDAsImdyYWNlX2RheXMiOjMwfQ.Z_5x0NVAsXRvzGCrT0baweNJYmc_W6J6VcNuIpE-7yOP9N_nlByKP076rwLQauh5UhG4AJrswUsC8LQSdAo1DQ";
        let verifier = Ed25519Verifier::with_key(node_pub);
        let (ent, in_grace) = verifier.verify_token(node_token, 1_800_000_100).unwrap();
        assert!(!in_grace);
        assert_eq!(ent.sub, "node_user_1");
        assert_eq!(ent.plan, "plus");
        assert_eq!(ent.features, vec!["cloud-sync", "privacy-relay"]);
    }

    #[test]
    fn cloud_billing_http_roundtrip_and_token_activation() {
        use std::io::{Read as _, Write as _};
        let sk = SigningKey::from_bytes(&[7u8; 32]);
        let pub_bytes = sk.verifying_key().to_bytes();
        let pub_hex = {
            let mut s = String::with_capacity(64);
            for b in pub_bytes {
                use std::fmt::Write as _;
                let _ = write!(&mut s, "{b:02x}");
            }
            s
        };
        let now = now_secs();
        let issued_tok = sign_test_token(&sk, &sample_ent(now + 86_400, 30));
        let refreshed_tok = sign_test_token(&sk, &sample_ent(now + 172_800, 30));

        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let srv_handle = std::thread::spawn(move || {
            for _ in 0..6 {
                let (mut stream, _) = listener.accept().unwrap();
                let mut raw = Vec::new();
                let mut chunk = [0u8; 2048];
                let mut header_end = None;
                let mut content_len = 0usize;
                loop {
                    let n = stream.read(&mut chunk).unwrap();
                    if n == 0 {
                        break;
                    }
                    raw.extend_from_slice(&chunk[..n]);
                    if header_end.is_none() {
                        if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                            let end = pos + 4;
                            header_end = Some(end);
                            let hdr = String::from_utf8_lossy(&raw[..pos]);
                            for line in hdr.lines() {
                                if let Some((k, v)) = line.split_once(':') {
                                    if k.trim().eq_ignore_ascii_case("content-length") {
                                        content_len = v.trim().parse().unwrap_or(0);
                                    }
                                }
                            }
                        }
                    }
                    if let Some(end) = header_end {
                        if raw.len() >= end + content_len {
                            break;
                        }
                    }
                }
                let req = String::from_utf8_lossy(&raw);
                let first = req.lines().next().unwrap_or("");
                let body = if first.starts_with("GET /api/v1/health ") {
                    format!(
                        r#"{{"ok":true,"providers":{{"stripe":true,"paypal":true}},"pubkey_hex":"{pub_hex}","launch_promo":{{"enabled":true,"duration_days":365,"offer_ends_at":1827792000}}}}"#
                    )
                } else if first.starts_with("POST /api/v1/promo/claim-free-year ") {
                    format!(r#"{{"status":"activated","token":"{issued_tok}","plan":"launch-year","expires_at":{}}}"#, now + 365 * 86_400)
                } else if first.starts_with("POST /api/v1/checkout/session ") {
                    r#"{"session_id":"hcs_1","provider":"stripe","checkout_url":"https://checkout.stripe.com/c/pay/cs_1","mode":"live"}"#.to_string()
                } else if first.starts_with("GET /api/v1/checkout/status?session_id=hcs_1 ") {
                    format!(r#"{{"status":"completed","token":"{issued_tok}"}}"#)
                } else if first.starts_with("POST /api/v1/license/refresh ") {
                    assert!(req.contains(&format!("Authorization: Bearer {issued_tok}")));
                    format!(r#"{{"token":"{refreshed_tok}"}}"#)
                } else if first.starts_with("POST /api/v1/billing/portal ") {
                    assert!(req.contains(&format!("Authorization: Bearer {refreshed_tok}")));
                    r#"{"portal_url":"https://billing.stripe.com/p/session/1"}"#.to_string()
                } else {
                    panic!("unexpected HTTP request: {first}");
                };
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                stream.write_all(resp.as_bytes()).unwrap();
            }
        });

        let base = format!("http://127.0.0.1:{port}");
        let health = cloud_health_with_base(&base);
        assert!(health.online);
        assert!(health.stripe);
        assert!(health.paypal);
        assert!(health.free_year_promo);
        assert_eq!(health.free_year_days, 365);

        let claimed_promo_tok = claim_free_year_with_base(&base, "promo@example.test").unwrap();
        let st_promo = LicenseState::with_verifier(Arc::new(Ed25519Verifier::with_key(pub_bytes)));
        assert!(st_promo.activate(&claimed_promo_tok).unwrap().active);

        let started =
            start_checkout_with_base(&base, "user@example.test", "annual", "stripe", None).unwrap();
        assert_eq!(started.mode, "live");
        assert_eq!(started.session_id, "hcs_1");

        let claimed = fetch_checkout_status_with_base(&base, &started.session_id).unwrap();
        assert_eq!(claimed.status, "completed");

        let st = LicenseState::with_verifier(Arc::new(Ed25519Verifier::with_key(pub_bytes)));
        let activated = st.activate(claimed.token.as_deref().unwrap()).unwrap();
        assert!(activated.active);
        assert_eq!(st.raw_token(), claimed.token);

        let next_tok = refresh_token_with_base(&base, st.raw_token().as_deref().unwrap()).unwrap();
        let updated = st.activate(&next_tok).unwrap();
        assert!(updated.active);
        assert_eq!(st.raw_token().as_deref(), Some(next_tok.as_str()));

        let portal = billing_portal_with_base(&base, st.raw_token().as_deref().unwrap()).unwrap();
        assert_eq!(portal, "https://billing.stripe.com/p/session/1");

        let cleared = st.clear();
        assert!(!cleared.active);
        assert_eq!(st.raw_token(), None);

        srv_handle.join().unwrap();
    }

    #[test]
    fn default_pubkey_matches_deployed_hadron_api_key() {
        let expected =
            decode_hex32("d93501c60eb6cbdecedf745bebb4062d1423a630f2c3c9a95a4bae80ea8b8891")
                .expect("32-byte live verifying key hex");
        assert_eq!(DEFAULT_PUBKEY_BYTES, expected);
    }
}
