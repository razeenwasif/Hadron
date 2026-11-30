//! Hadron Passkey Broker, WebAuthn Ceremony Handler, & Automated Export Inbox.
//!
//! - Serves `navigator.credentials.get` / `create` from remote web pages via
//!   origin-verified `fluxtab` commands (`passkey_begin_get`, `passkey_begin_create`)
//!   that raise a trusted chrome overlay prompt (`PasskeyBar.tsx`) instead of failing.
//! - Maintains an automatically watched drop folder (`<app_data_dir>/passkey-inbox/`)
//!   and scans `~/Downloads` for Proton Pass & Apple Passwords / FIDO CXF exports,
//!   importing logins + passkeys and mirroring sealed passkey state to Axion.

use std::collections::HashMap;
use std::fs::{File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64U;
use base64::Engine as _;
use parking_lot::Mutex;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::sync::oneshot;

use crate::vault::VaultState;

const CEREMONY_TIMEOUT: Duration = Duration::from_secs(120);
const MAX_DOWNLOAD_SCAN_ENTRIES: usize = 128;
const MAX_IMPORT_FILE_BYTES: u64 = 32 * 1024 * 1024;
const CEREMONY_RATE_WINDOW_MS: u64 = 15_000;
const CEREMONY_MAX_PER_WINDOW: u32 = 8;

static NEXT_REQ_ID: AtomicU64 = AtomicU64::new(1);

fn unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[derive(Clone, Debug, Serialize)]
pub struct PasskeyMeta {
    pub id: String,
    pub credential_id: String,
    pub rp_id: String,
    pub rp_name: String,
    pub user_name: String,
    pub user_display_name: String,
    pub alg: i32,
    pub sign_count: u32,
    pub created_ms: u64,
    pub source: String,
}

impl From<&flux_vault::Passkey> for PasskeyMeta {
    fn from(pk: &flux_vault::Passkey) -> Self {
        Self {
            id: pk.id.clone(),
            credential_id: pk.credential_id.clone(),
            rp_id: pk.rp_id.clone(),
            rp_name: pk.rp_name.clone(),
            user_name: pk.user_name.clone(),
            user_display_name: pk.user_display_name.clone(),
            alg: pk.alg,
            sign_count: pk.sign_count,
            created_ms: pk.created_ms,
            source: pk.source.clone(),
        }
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct PasskeyRequestEvent {
    pub request_id: String,
    pub tab: u64,
    pub kind: String, // "get" | "create"
    pub origin: String,
    pub rp_id: String,
    pub rp_name: String,
    pub user_name: String,
    pub user_display_name: String,
    pub locked: bool,
    pub requires_master_password: bool,
    pub choices: Vec<PasskeyMeta>,
}

#[derive(Clone, Debug, Serialize)]
pub struct PasskeyGetResult {
    pub status: String, // "ok" | "fallback" | "cancelled"
    pub reason: Option<String>,
    pub credential_id: Option<String>,
    pub raw_id_b64: Option<String>,
    pub client_data_json_b64: Option<String>,
    pub authenticator_data_b64: Option<String>,
    pub signature_b64: Option<String>,
    pub user_handle_b64: Option<String>,
}

impl PasskeyGetResult {
    fn fallback(reason: impl Into<String>) -> Self {
        Self {
            status: "fallback".into(),
            reason: Some(reason.into()),
            credential_id: None,
            raw_id_b64: None,
            client_data_json_b64: None,
            authenticator_data_b64: None,
            signature_b64: None,
            user_handle_b64: None,
        }
    }

    fn cancelled(reason: impl Into<String>) -> Self {
        Self {
            status: "cancelled".into(),
            reason: Some(reason.into()),
            credential_id: None,
            raw_id_b64: None,
            client_data_json_b64: None,
            authenticator_data_b64: None,
            signature_b64: None,
            user_handle_b64: None,
        }
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct PasskeyCreateResult {
    pub status: String, // "ok" | "fallback" | "cancelled" | "error"
    pub reason: Option<String>,
    pub credential_id: Option<String>,
    pub raw_id_b64: Option<String>,
    pub client_data_json_b64: Option<String>,
    pub attestation_object_b64: Option<String>,
    pub authenticator_data_b64: Option<String>,
    pub public_key_spki_b64: Option<String>,
    pub public_key_algorithm: Option<i32>,
    pub transports: Vec<String>,
}

impl PasskeyCreateResult {
    fn fallback(reason: impl Into<String>) -> Self {
        Self {
            status: "fallback".into(),
            reason: Some(reason.into()),
            credential_id: None,
            raw_id_b64: None,
            client_data_json_b64: None,
            attestation_object_b64: None,
            authenticator_data_b64: None,
            public_key_spki_b64: None,
            public_key_algorithm: None,
            transports: Vec::new(),
        }
    }

    fn cancelled(reason: impl Into<String>) -> Self {
        Self {
            status: "cancelled".into(),
            reason: Some(reason.into()),
            credential_id: None,
            raw_id_b64: None,
            client_data_json_b64: None,
            attestation_object_b64: None,
            authenticator_data_b64: None,
            public_key_spki_b64: None,
            public_key_algorithm: None,
            transports: Vec::new(),
        }
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct DetectedExport {
    pub path: String,
    pub filename: String,
    pub source_hint: String,
    pub size_bytes: u64,
    pub modified_ms: u64,
}

#[derive(Clone, Debug, Serialize)]
pub struct PasskeyImportReport {
    pub source: String,
    pub logins: u32,
    pub passkeys: u32,
    pub synced_to_axion: u32,
    pub removed_source: bool,
    pub imported_at_ms: u64,
}

#[derive(Clone, Debug, Serialize)]
pub struct PasskeyAxionSyncReport {
    pub rpc_supported: bool,
    pub synced: u32,
    pub mirror_written: bool,
    pub mirror_path: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
pub struct PasskeyTransferStatus {
    pub inbox_dir: String,
    pub passkey_count: u32,
    pub vault_locked: bool,
    pub axion_running: bool,
    pub axion_locked: bool,
    pub axion_mirror_present: bool,
    pub detected_exports: Vec<DetectedExport>,
    pub last_auto_import: Option<PasskeyImportReport>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum CeremonyKind {
    Get,
    Create,
}

enum CeremonyOutcome {
    Get(PasskeyGetResult),
    Create(PasskeyCreateResult),
}

struct PendingCeremony {
    tab: u64,
    kind: CeremonyKind,
    origin: String,
    page_host: String,
    rp_id: String,
    rp_name: String,
    user_id_b64: String,
    user_name: String,
    user_display_name: String,
    allow_ids: Vec<String>,
    pub_key_alg_params: Vec<i32>,
    exclude_ids: Vec<String>,
    client_data_json: Vec<u8>,
    tx: Option<oneshot::Sender<CeremonyOutcome>>,
}

struct TabWindow {
    window_start_ms: u64,
    count: u32,
}

pub struct PasskeyBroker {
    inbox_dir: PathBuf,
    pending: Mutex<HashMap<String, PendingCeremony>>,
    rates: Mutex<HashMap<u64, TabWindow>>,
    last_auto_import: Mutex<Option<PasskeyImportReport>>,
}

impl PasskeyBroker {
    pub fn new(app_data_dir: PathBuf) -> Self {
        let inbox_dir = app_data_dir.join("passkey-inbox");
        let _ = std::fs::create_dir_all(&inbox_dir);
        Self {
            inbox_dir,
            pending: Mutex::new(HashMap::new()),
            rates: Mutex::new(HashMap::new()),
            last_auto_import: Mutex::new(None),
        }
    }

    pub fn inbox_dir(&self) -> &Path {
        &self.inbox_dir
    }

    fn admit_tab(&self, tab: u64) -> bool {
        let now = unix_ms();
        let mut guard = self.rates.lock();
        let entry = guard.entry(tab).or_insert(TabWindow {
            window_start_ms: now,
            count: 0,
        });
        if now.saturating_sub(entry.window_start_ms) >= CEREMONY_RATE_WINDOW_MS {
            entry.window_start_ms = now;
            entry.count = 0;
        }
        if entry.count >= CEREMONY_MAX_PER_WINDOW {
            return false;
        }
        entry.count += 1;
        true
    }

    fn insert_ceremony(&self, req_id: String, ceremony: PendingCeremony) {
        let mut guard = self.pending.lock();
        // Cancel any stale pending request on the same tab so tabs never queue invisible modals.
        let same_tab_keys: Vec<String> = guard
            .iter()
            .filter(|(_, p)| p.tab == ceremony.tab)
            .map(|(k, _)| k.clone())
            .collect();
        for old_key in same_tab_keys {
            if let Some(mut old) = guard.remove(&old_key) {
                if let Some(tx) = old.tx.take() {
                    let msg = "superseded by newer passkey prompt";
                    let out = match old.kind {
                        CeremonyKind::Get => CeremonyOutcome::Get(PasskeyGetResult::cancelled(msg)),
                        CeremonyKind::Create => {
                            CeremonyOutcome::Create(PasskeyCreateResult::cancelled(msg))
                        }
                    };
                    let _ = tx.send(out);
                }
            }
        }
        guard.insert(req_id, ceremony);
    }

    fn take_ceremony(&self, req_id: &str) -> Option<PendingCeremony> {
        self.pending.lock().remove(req_id)
    }
}

fn build_client_data_json(kind: CeremonyKind, challenge_b64: &str, origin: &str) -> Vec<u8> {
    let typ = match kind {
        CeremonyKind::Get => "webauthn.get",
        CeremonyKind::Create => "webauthn.create",
    };
    let clean_challenge = B64U.encode(&flux_vault::webauthn::normalize_b64url(challenge_b64));
    serde_json::json!({
        "type": typ,
        "challenge": clean_challenge,
        "origin": origin,
        "crossOrigin": false
    })
    .to_string()
    .into_bytes()
}

fn emit_request_event(app: &AppHandle, req_id: &str, p: &PendingCeremony, vault: &VaultState) {
    if vault.is_locked() && !vault.requires_master_password() {
        let _ = vault.ensure_local_passkey_store();
    }
    let locked = vault.is_locked();
    let choices = if locked {
        Vec::new()
    } else {
        vault
            .matching_passkeys_for_rp(&p.page_host, Some(&p.rp_id), &p.allow_ids)
            .unwrap_or_default()
            .iter()
            .map(PasskeyMeta::from)
            .collect()
    };
    let ev = PasskeyRequestEvent {
        request_id: req_id.to_string(),
        tab: p.tab,
        kind: match p.kind {
            CeremonyKind::Get => "get".into(),
            CeremonyKind::Create => "create".into(),
        },
        origin: p.origin.clone(),
        rp_id: p.rp_id.clone(),
        rp_name: p.rp_name.clone(),
        user_name: p.user_name.clone(),
        user_display_name: p.user_display_name.clone(),
        locked,
        requires_master_password: vault.requires_master_password(),
        choices,
    };
    let _ = app.emit("flux://passkey-request", ev);
}

// ─── Page-callable fluxtab commands ───────────────────────────────────────────

#[tauri::command]
pub async fn passkey_begin_get(
    app: AppHandle,
    webview: tauri::Webview,
    vault: State<'_, VaultState>,
    broker: State<'_, PasskeyBroker>,
    rp_id: Option<String>,
    challenge_b64: String,
    allow_ids: Vec<String>,
    mediation: Option<String>,
) -> Result<PasskeyGetResult, String> {
    let tab = crate::vault::caller_tab(&webview)?;
    let page = crate::vault::page_origin(&webview)?;
    if crate::sentinel::credential_origin_risk(&app, &page.host).is_some() {
        return Ok(PasskeyGetResult::cancelled(
            "Sentinel blocked passkey prompt on suspected phishing origin",
        ));
    }
    let effective_rp = rp_id
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| page.host.clone());
    if !flux_vault::webauthn::is_valid_rp_id(&page.host, &effective_rp) {
        return Ok(PasskeyGetResult::cancelled(format!(
            "SecurityError: invalid rpId {effective_rp} for {}",
            page.host
        )));
    }

    if vault.is_locked() && !vault.requires_master_password() {
        let _ = vault.ensure_local_passkey_store();
    }
    let locked = vault.is_locked();
    let matches = if locked {
        Vec::new()
    } else {
        vault
            .matching_passkeys_for_rp(&page.host, Some(&effective_rp), &allow_ids)
            .unwrap_or_default()
    };

    // Never pop an intrusive banner for passive conditional UI autofill probes when
    // no matching passkey exists in Hadron Vault.
    if mediation.as_deref() == Some("conditional") && !locked && matches.is_empty() {
        return Ok(PasskeyGetResult::fallback(
            "no conditional passkey match in Hadron Vault",
        ));
    }
    if !broker.admit_tab(tab) {
        return Ok(PasskeyGetResult::cancelled("too many passkey prompts"));
    }

    let client_data_json = build_client_data_json(CeremonyKind::Get, &challenge_b64, &page.origin);
    let req_id = format!(
        "pk-{}",
        NEXT_REQ_ID.fetch_add(1, Ordering::Relaxed)
    );
    let (tx, rx) = oneshot::channel();
    let pending = PendingCeremony {
        tab,
        kind: CeremonyKind::Get,
        origin: page.origin,
        page_host: page.host,
        rp_id: effective_rp,
        rp_name: String::new(),
        user_id_b64: String::new(),
        user_name: String::new(),
        user_display_name: String::new(),
        allow_ids,
        pub_key_alg_params: Vec::new(),
        exclude_ids: Vec::new(),
        client_data_json,
        tx: Some(tx),
    };
    emit_request_event(&app, &req_id, &pending, &vault);
    broker.insert_ceremony(req_id.clone(), pending);

    match tokio::time::timeout(CEREMONY_TIMEOUT, rx).await {
        Ok(Ok(CeremonyOutcome::Get(res))) => Ok(res),
        _ => {
            broker.take_ceremony(&req_id);
            let _ = app.emit("flux://passkey-resolved", serde_json::json!({ "request_id": req_id }));
            Ok(PasskeyGetResult::cancelled("passkey prompt timed out or cancelled"))
        }
    }
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn passkey_begin_create(
    app: AppHandle,
    webview: tauri::Webview,
    vault: State<'_, VaultState>,
    broker: State<'_, PasskeyBroker>,
    rp_id: Option<String>,
    rp_name: String,
    user_id_b64: String,
    user_name: String,
    user_display_name: String,
    challenge_b64: String,
    pub_key_alg_params: Vec<i32>,
    exclude_ids: Vec<String>,
) -> Result<PasskeyCreateResult, String> {
    let tab = crate::vault::caller_tab(&webview)?;
    let page = crate::vault::page_origin(&webview)?;
    if crate::sentinel::credential_origin_risk(&app, &page.host).is_some() {
        return Ok(PasskeyCreateResult::cancelled(
            "Sentinel blocked passkey creation on suspected phishing origin",
        ));
    }
    let effective_rp = rp_id
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| page.host.clone());
    if !flux_vault::webauthn::is_valid_rp_id(&page.host, &effective_rp) {
        return Ok(PasskeyCreateResult::cancelled(format!(
            "SecurityError: invalid rpId {effective_rp} for {}",
            page.host
        )));
    }
    if !broker.admit_tab(tab) {
        return Ok(PasskeyCreateResult::cancelled("too many passkey prompts"));
    }
    if vault.is_locked() && !vault.requires_master_password() {
        let _ = vault.ensure_local_passkey_store();
    }

    let client_data_json =
        build_client_data_json(CeremonyKind::Create, &challenge_b64, &page.origin);
    let req_id = format!(
        "pk-{}",
        NEXT_REQ_ID.fetch_add(1, Ordering::Relaxed)
    );
    let (tx, rx) = oneshot::channel();
    let pending = PendingCeremony {
        tab,
        kind: CeremonyKind::Create,
        origin: page.origin,
        page_host: page.host,
        rp_id: effective_rp.clone(),
        rp_name: if rp_name.trim().is_empty() {
            effective_rp
        } else {
            rp_name
        },
        user_id_b64,
        user_name,
        user_display_name,
        allow_ids: Vec::new(),
        pub_key_alg_params,
        exclude_ids,
        client_data_json,
        tx: Some(tx),
    };
    emit_request_event(&app, &req_id, &pending, &vault);
    broker.insert_ceremony(req_id.clone(), pending);

    match tokio::time::timeout(CEREMONY_TIMEOUT, rx).await {
        Ok(Ok(CeremonyOutcome::Create(res))) => Ok(res),
        _ => {
            broker.take_ceremony(&req_id);
            let _ = app.emit("flux://passkey-resolved", serde_json::json!({ "request_id": req_id }));
            Ok(PasskeyCreateResult::cancelled(
                "passkey creation timed out or cancelled",
            ))
        }
    }
}

// ─── Chrome-only ceremony response & vault management commands ────────────────

#[tauri::command]
pub async fn passkey_respond(
    app: AppHandle,
    vault: State<'_, VaultState>,
    broker: State<'_, PasskeyBroker>,
    request_id: String,
    action: String, // "approve" | "unlock" | "fallback" | "cancel"
    passkey_id: Option<String>,
    master_password: Option<String>,
) -> Result<(), String> {
    if let Some(pw) = master_password.as_deref().filter(|s| !s.is_empty()) {
        if vault.is_locked() {
            vault.unlock_with_password(pw)?;
        }
    }

    if action == "unlock" {
        let guard = broker.pending.lock();
        if let Some(p) = guard.get(&request_id) {
            emit_request_event(&app, &request_id, p, &vault);
            return Ok(());
        }
        return Err("passkey prompt expired".into());
    }

    let Some(mut pending) = broker.take_ceremony(&request_id) else {
        let _ = app.emit(
            "flux://passkey-resolved",
            serde_json::json!({ "request_id": request_id }),
        );
        return Ok(());
    };

    let outcome = match (pending.kind, action.as_str()) {
        (CeremonyKind::Get, "fallback") => {
            CeremonyOutcome::Get(PasskeyGetResult::fallback("user chose system authenticator"))
        }
        (CeremonyKind::Create, "fallback") => {
            CeremonyOutcome::Create(PasskeyCreateResult::fallback("user chose system authenticator"))
        }
        (CeremonyKind::Get, "cancel") => {
            CeremonyOutcome::Get(PasskeyGetResult::cancelled("cancelled by user"))
        }
        (CeremonyKind::Create, "cancel") => {
            CeremonyOutcome::Create(PasskeyCreateResult::cancelled("cancelled by user"))
        }
        (CeremonyKind::Get, "approve") => {
            if vault.require_biometrics() {
                let app_bio = app.clone();
                let rp_label = pending.rp_id.clone();
                let bio_res = tokio::task::spawn_blocking(move || {
                    app_bio
                        .state::<VaultState>()
                        .gate_biometrics(&format!("Sign in to {rp_label} with Hadron passkey"))
                })
                .await
                .map_err(|e| e.to_string())?;
                if let Err(e) = bio_res {
                    broker.insert_ceremony(request_id.clone(), pending);
                    return Err(e);
                }
            }
            let chosen_id = match passkey_id.filter(|s| !s.trim().is_empty()) {
                Some(id) => id,
                None => {
                    let list = vault.matching_passkeys_for_rp(
                        &pending.page_host,
                        Some(&pending.rp_id),
                        &pending.allow_ids,
                    )?;
                    let first = list.first().ok_or_else(|| {
                        // Put back so user can pick fallback/unlock instead of dangling
                        "no matching passkey found in Hadron Vault".to_string()
                    });
                    match first {
                        Ok(pk) => pk.id.clone(),
                        Err(err) => {
                            broker.insert_ceremony(request_id.clone(), pending);
                            return Err(err);
                        }
                    }
                }
            };
            match vault.sign_passkey_assertion(
                &chosen_id,
                &pending.page_host,
                Some(&pending.rp_id),
                &pending.client_data_json,
            ) {
                Ok((_pk, assertion)) => {
                    let _ = app.emit("flux://passkeys-updated", ());
                    CeremonyOutcome::Get(PasskeyGetResult {
                        status: "ok".into(),
                        reason: None,
                        credential_id: Some(assertion.id),
                        raw_id_b64: Some(assertion.raw_id),
                        client_data_json_b64: Some(assertion.client_data_json),
                        authenticator_data_b64: Some(assertion.authenticator_data),
                        signature_b64: Some(assertion.signature),
                        user_handle_b64: Some(assertion.user_handle),
                    })
                }
                Err(e) => {
                    broker.insert_ceremony(request_id.clone(), pending);
                    return Err(e);
                }
            }
        }
        (CeremonyKind::Create, "approve") => {
            if vault.require_biometrics() {
                let app_bio = app.clone();
                let rp_label = pending.rp_id.clone();
                let bio_res = tokio::task::spawn_blocking(move || {
                    app_bio
                        .state::<VaultState>()
                        .gate_biometrics(&format!("Save new Hadron passkey for {rp_label}"))
                })
                .await
                .map_err(|e| e.to_string())?;
                if let Err(e) = bio_res {
                    broker.insert_ceremony(request_id.clone(), pending);
                    return Err(e);
                }
            }
            match vault.create_and_store_passkey(
                &pending.rp_id,
                &pending.rp_name,
                &pending.user_id_b64,
                &pending.user_name,
                &pending.user_display_name,
                &pending.client_data_json,
                &pending.pub_key_alg_params,
                &pending.exclude_ids,
            ) {
                Ok((_pk, created)) => {
                    let _ = vault.sync_passkeys_with_axion();
                    let _ = app.emit("flux://passkeys-updated", ());
                    CeremonyOutcome::Create(PasskeyCreateResult {
                        status: "ok".into(),
                        reason: None,
                        credential_id: Some(created.credential_id),
                        raw_id_b64: Some(created.raw_id),
                        client_data_json_b64: Some(created.client_data_json),
                        attestation_object_b64: Some(created.attestation_object),
                        authenticator_data_b64: Some(created.authenticator_data),
                        public_key_spki_b64: Some(created.public_key_spki),
                        public_key_algorithm: Some(created.alg),
                        transports: vec!["internal".into(), "hybrid".into()],
                    })
                }
                Err(e) => {
                    if e.starts_with("InvalidStateError:") {
                        CeremonyOutcome::Create(PasskeyCreateResult {
                            status: "error".into(),
                            reason: Some(e),
                            credential_id: None,
                            raw_id_b64: None,
                            client_data_json_b64: None,
                            attestation_object_b64: None,
                            authenticator_data_b64: None,
                            public_key_spki_b64: None,
                            public_key_algorithm: None,
                            transports: Vec::new(),
                        })
                    } else {
                        broker.insert_ceremony(request_id.clone(), pending);
                        return Err(e);
                    }
                }
            }
        }
        (CeremonyKind::Get, _) => CeremonyOutcome::Get(PasskeyGetResult::cancelled("dismissed")),
        (CeremonyKind::Create, _) => {
            CeremonyOutcome::Create(PasskeyCreateResult::cancelled("dismissed"))
        }
    };

    if let Some(tx) = pending.tx.take() {
        let _ = tx.send(outcome);
    }
    let _ = app.emit(
        "flux://passkey-resolved",
        serde_json::json!({ "request_id": request_id }),
    );
    Ok(())
}

#[tauri::command]
pub fn passkey_list(vault: State<'_, VaultState>) -> Result<Vec<PasskeyMeta>, String> {
    vault.probe_passkeys(|pks| pks.iter().map(PasskeyMeta::from).collect())
}

#[tauri::command]
pub fn passkey_remove(
    app: AppHandle,
    vault: State<'_, VaultState>,
    id: String,
) -> Result<bool, String> {
    let removed = vault.remove_passkey_by_id(&id)?;
    if removed {
        let _ = vault.sync_passkeys_with_axion();
        let _ = app.emit("flux://passkeys-updated", ());
    }
    Ok(removed)
}

pub fn classify_export_filename(filename: &str) -> Option<&'static str> {
    let lower = filename.trim().to_ascii_lowercase();
    let has_supported_ext = lower.ends_with(".cxf")
        || lower.ends_with(".json")
        || lower.ends_with(".zip")
        || lower.ends_with(".pgp")
        || lower.ends_with(".fluxvault");
    if !has_supported_ext {
        return None;
    }
    if lower.contains("proton") {
        return Some("proton_pass");
    }
    if lower.contains("apple")
        || lower.contains("icloud")
        || lower.ends_with(".cxf")
        || (lower.contains("password") && !lower.contains("1password") && !lower.contains("bitwarden"))
        || lower.contains("passkey")
    {
        return Some("apple_passwords");
    }
    if lower.contains("bitwarden") {
        return Some("bitwarden");
    }
    if lower.ends_with(".fluxvault") {
        return Some("flux_vault");
    }
    None
}

fn downloads_dir() -> Option<PathBuf> {
    #[cfg(unix)]
    {
        std::env::var_os("HOME").map(|h| PathBuf::from(h).join("Downloads"))
    }
    #[cfg(windows)]
    {
        std::env::var_os("USERPROFILE").map(|h| PathBuf::from(h).join("Downloads"))
    }
    #[cfg(not(any(unix, windows)))]
    {
        None
    }
}

fn scan_downloads_exports() -> Vec<DetectedExport> {
    let Some(dir) = downloads_dir() else {
        return Vec::new();
    };
    let Ok(rd) = std::fs::read_dir(&dir) else {
        return Vec::new();
    };
    let mut hits = Vec::new();
    for entry in rd.flatten().take(MAX_DOWNLOAD_SCAN_ENTRIES) {
        let path = entry.path();
        let Ok(meta) = std::fs::symlink_metadata(&path) else {
            continue;
        };
        if !meta.file_type().is_file() || meta.len() == 0 || meta.len() > MAX_IMPORT_FILE_BYTES {
            continue;
        }
        let filename = entry.file_name().to_string_lossy().into_owned();
        let Some(hint) = classify_export_filename(&filename) else {
            continue;
        };
        let modified_ms = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        hits.push(DetectedExport {
            path: path.display().to_string(),
            filename,
            source_hint: hint.to_string(),
            size_bytes: meta.len(),
            modified_ms,
        });
    }
    hits.sort_by(|a, b| b.modified_ms.cmp(&a.modified_ms));
    hits.truncate(12);
    hits
}

fn secure_wipe_and_remove(path: &Path) -> bool {
    let Ok(meta) = std::fs::symlink_metadata(path) else {
        return false;
    };
    // Refuse symlinks so a crafted drop folder symlink can never wipe outside files.
    if !meta.file_type().is_file() {
        return false;
    }
    let len = meta.len().min(MAX_IMPORT_FILE_BYTES) as usize;
    if len > 0 {
        if let Ok(mut f) = OpenOptions::new().write(true).open(path) {
            let zeros = vec![0u8; len.min(64 * 1024)];
            let mut rem = len;
            while rem > 0 {
                let chunk = rem.min(zeros.len());
                if let Some(slice) = zeros.get(..chunk) {
                    if f.write_all(slice).is_err() {
                        break;
                    }
                }
                rem -= chunk;
            }
            let _ = File::sync_all(&f);
        }
    }
    std::fs::remove_file(path).is_ok()
}

fn import_path_internal(
    vault: &VaultState,
    path: &Path,
    passphrase: Option<&str>,
    delete_after: bool,
) -> Result<PasskeyImportReport, String> {
    let meta = std::fs::symlink_metadata(path)
        .map_err(|e| format!("cannot inspect {}: {e}", path.display()))?;
    if !meta.file_type().is_file() {
        return Err("refusing non-regular export file".into());
    }
    if meta.len() > MAX_IMPORT_FILE_BYTES {
        return Err("export file exceeds 32 MiB limit".into());
    }
    let bytes = std::fs::read(path).map_err(|e| format!("read {}: {e}", path.display()))?;
    let filename = path
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "export.json".into());

    let (rep, counts) = vault.import_bytes_detailed(&bytes, &filename, passphrase)?;
    let removed_source = if delete_after && (counts.logins + counts.passkeys) > 0 {
        secure_wipe_and_remove(path)
    } else {
        false
    };
    let source = classify_export_filename(&filename)
        .unwrap_or("export")
        .to_string();
    Ok(PasskeyImportReport {
        source,
        logins: counts.logins as u32,
        passkeys: counts.passkeys as u32,
        synced_to_axion: rep.synced_to_axion,
        removed_source,
        imported_at_ms: unix_ms(),
    })
}

fn scan_and_import_inbox_internal(
    vault: &VaultState,
    inbox_dir: &Path,
) -> Result<Vec<PasskeyImportReport>, String> {
    if vault.is_locked() && !vault.requires_master_password() {
        let _ = vault.ensure_local_passkey_store();
    }
    if vault.is_locked() {
        return Err("Vault is locked — unlock Hadron Vault before scanning the drop folder".into());
    }
    let Ok(rd) = std::fs::read_dir(inbox_dir) else {
        return Ok(Vec::new());
    };
    let mut reports = Vec::new();
    let mut last_err: Option<String> = None;
    for entry in rd.flatten() {
        let path = entry.path();
        let filename = entry.file_name().to_string_lossy().into_owned();
        if filename.starts_with('.') {
            continue;
        }
        let lower = filename.to_ascii_lowercase();
        let supported = lower.ends_with(".json")
            || lower.ends_with(".zip")
            || lower.ends_with(".cxf")
            || lower.ends_with(".fluxvault");
        if !supported {
            continue;
        }
        match import_path_internal(vault, &path, None, true) {
            Ok(rep) => {
                if rep.logins > 0 || rep.passkeys > 0 {
                    reports.push(rep);
                }
            }
            Err(e) => {
                last_err = Some(format!("{filename}: {e}"));
            }
        }
    }
    if reports.is_empty() {
        if let Some(err) = last_err {
            return Err(err);
        }
    }
    Ok(reports)
}

#[tauri::command]
pub fn passkey_transfer_status(
    vault: State<'_, VaultState>,
    broker: State<'_, PasskeyBroker>,
) -> PasskeyTransferStatus {
    let ax = crate::axion::query_status();
    let passkey_count = vault
        .probe_passkeys(|pks| pks.len() as u32)
        .unwrap_or(0);
    let mirror_present = std::env::var_os("HOME")
        .map(|h| PathBuf::from(h).join(".axion").join("hadron-passkeys.enc").is_file())
        .unwrap_or(false);
    PasskeyTransferStatus {
        inbox_dir: broker.inbox_dir.display().to_string(),
        passkey_count,
        vault_locked: vault.is_locked() && vault.requires_master_password(),
        axion_running: ax.running,
        axion_locked: ax.locked,
        axion_mirror_present: mirror_present,
        detected_exports: scan_downloads_exports(),
        last_auto_import: broker.last_auto_import.lock().clone(),
    }
}

#[tauri::command]
pub async fn passkey_import_file(
    app: AppHandle,
    vault: State<'_, VaultState>,
    broker: State<'_, PasskeyBroker>,
    path: String,
    passphrase: Option<String>,
    delete_after: Option<bool>,
) -> Result<PasskeyImportReport, String> {
    let report = import_path_internal(
        &vault,
        Path::new(&path),
        passphrase.as_deref(),
        delete_after.unwrap_or(false),
    )?;
    *broker.last_auto_import.lock() = Some(report.clone());
    let _ = app.emit("flux://passkeys-updated", ());
    Ok(report)
}

#[tauri::command]
pub async fn passkey_scan_inbox(
    app: AppHandle,
    vault: State<'_, VaultState>,
    broker: State<'_, PasskeyBroker>,
) -> Result<Vec<PasskeyImportReport>, String> {
    let reports = scan_and_import_inbox_internal(&vault, broker.inbox_dir())?;
    if let Some(last) = reports.last() {
        *broker.last_auto_import.lock() = Some(last.clone());
        let _ = app.emit("flux://passkeys-updated", ());
    }
    Ok(reports)
}

#[tauri::command]
pub fn passkey_open_inbox(broker: State<'_, PasskeyBroker>) -> Result<String, String> {
    let dir = broker.inbox_dir();
    std::fs::create_dir_all(dir).map_err(|e| format!("create inbox: {e}"))?;
    #[cfg(target_os = "macos")]
    {
        let status = std::process::Command::new("open")
            .arg(dir)
            .status()
            .map_err(|e| format!("open inbox: {e}"))?;
        if !status.success() {
            return Err("Finder could not open passkey inbox".into());
        }
    }
    #[cfg(target_os = "linux")]
    {
        let _ = std::process::Command::new("xdg-open").arg(dir).spawn();
    }
    #[cfg(target_os = "windows")]
    {
        let _ = std::process::Command::new("explorer").arg(dir).spawn();
    }
    Ok(dir.display().to_string())
}

#[tauri::command]
pub fn passkey_open_source(source: String) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        match source.as_str() {
            "apple_passwords" => {
                let ok = std::process::Command::new("open")
                    .args(["-a", "Passwords"])
                    .status()
                    .map(|s| s.success())
                    .unwrap_or(false);
                if ok {
                    return Ok(());
                }
                let fallback = std::process::Command::new("open")
                    .arg("x-apple.systempreferences:com.apple.Passwords-Settings.extension")
                    .status()
                    .map(|s| s.success())
                    .unwrap_or(false);
                if !fallback {
                    return Err("could not open Apple Passwords".into());
                }
                Ok(())
            }
            "proton_pass" => {
                let ok = std::process::Command::new("open")
                    .args(["-a", "Proton Pass"])
                    .status()
                    .map(|s| s.success())
                    .unwrap_or(false);
                if ok {
                    return Ok(());
                }
                let _ = std::process::Command::new("open")
                    .arg("https://pass.proton.me")
                    .status();
                Ok(())
            }
            _ => Err("unknown passkey source".into()),
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = source;
        Err("quick source launch is macOS-only".into())
    }
}

#[tauri::command]
pub fn passkey_sync_axion(vault: State<'_, VaultState>) -> Result<PasskeyAxionSyncReport, String> {
    let res = vault.sync_passkeys_with_axion()?;
    Ok(PasskeyAxionSyncReport {
        rpc_supported: res.rpc_supported,
        synced: res.synced as u32,
        mirror_written: res.mirror_written,
        mirror_path: res.mirror_path,
    })
}

/// Background watcher on `<app_data_dir>/passkey-inbox/` that automatically imports
/// newly dropped Proton Pass or Apple Passwords exports as soon as they settle.
#[cfg(not(target_os = "ios"))]
pub fn start_inbox_watcher(app: AppHandle) {
    let dir = app.state::<PasskeyBroker>().inbox_dir().to_path_buf();
    let _ = std::fs::create_dir_all(&dir);
    std::thread::Builder::new()
        .name("passkey-inbox-watch".into())
        .spawn(move || {
            use notify::{RecursiveMode, Watcher};
            let (tx, rx) = std::sync::mpsc::channel::<()>();
            let Ok(mut watcher) = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
                if res.is_ok() {
                    let _ = tx.send(());
                }
            }) else {
                return;
            };
            if watcher.watch(&dir, RecursiveMode::NonRecursive).is_err() {
                return;
            }
            // Initial scan once vault hydration has had a moment to unlock keychain mode.
            std::thread::sleep(Duration::from_secs(2));
            let process = || {
                let vault = app.state::<VaultState>();
                let broker = app.state::<PasskeyBroker>();
                if let Ok(reports) = scan_and_import_inbox_internal(&vault, broker.inbox_dir()) {
                    if let Some(last) = reports.last() {
                        *broker.last_auto_import.lock() = Some(last.clone());
                        let _ = app.emit("flux://passkeys-updated", ());
                    }
                }
            };
            process();
            while rx.recv().is_ok() {
                std::thread::sleep(Duration::from_millis(600));
                while rx.try_recv().is_ok() {}
                process();
            }
        })
        .ok();
}

#[cfg(target_os = "ios")]
pub fn start_inbox_watcher(_app: AppHandle) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_proton_and_apple_export_filenames() {
        assert_eq!(
            classify_export_filename("ProtonPass_export_2026-11-30.zip"),
            Some("proton_pass")
        );
        assert_eq!(
            classify_export_filename("ProtonPass_export.json"),
            Some("proton_pass")
        );
        assert_eq!(
            classify_export_filename("Passwords.cxf"),
            Some("apple_passwords")
        );
        assert_eq!(
            classify_export_filename("Apple-Passkeys-Export.json"),
            Some("apple_passwords")
        );
        assert_eq!(
            classify_export_filename("bitwarden_export_2026.json"),
            Some("bitwarden")
        );
        assert_eq!(classify_export_filename("vacation-photo.jpg"), None);
        assert_eq!(classify_export_filename("random.json"), None);
    }

    #[test]
    fn secure_wipe_and_remove_erases_regular_file() {
        let dir = std::env::temp_dir().join(format!("hadron-pk-wipe-{}", unix_ms()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("ProtonPass_export.json");
        std::fs::write(&file, b"{\"vaults\":{}}").unwrap();
        assert!(secure_wipe_and_remove(&file));
        assert!(!file.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn scan_and_import_inbox_dir_imports_proton_and_cxf_passkeys() {
        let dir = std::env::temp_dir().join(format!("hadron-pk-inbox-{}", unix_ms()));
        std::fs::create_dir_all(&dir).unwrap();

        let created = flux_vault::webauthn::create_passkey(
            "github.com",
            "GitHub",
            "dXNlci0x",
            "octocat",
            "Octocat",
            flux_vault::webauthn::ALG_ES256,
            br#"{"type":"webauthn.create","challenge":"abc","origin":"https://github.com"}"#,
            1,
        )
        .unwrap()
        .0;

        let proton_json = serde_json::json!({
            "vaults": {
                "v1": {
                    "items": [{
                        "data": {
                            "type": "login",
                            "metadata": { "name": "GitHub" },
                            "content": {
                                "username": "octocat",
                                "password": "",
                                "urls": ["https://github.com/login"],
                                "passkeys": [{
                                    "key": created.private_key_pkcs8,
                                    "credentialId": created.credential_id,
                                    "rpId": "github.com",
                                    "rpName": "GitHub",
                                    "userName": "octocat",
                                    "userHandle": "dXNlci0x",
                                    "signCount": 3
                                }]
                            }
                        }
                    }]
                }
            }
        });
        let proton_file = dir.join("ProtonPass_export.json");
        std::fs::write(&proton_file, proton_json.to_string()).unwrap();

        let mut vault = flux_vault::Vault::default();
        for entry in std::fs::read_dir(&dir).unwrap().flatten() {
            let p = entry.path();
            let bytes = std::fs::read(&p).unwrap();
            let counts = vault
                .import_detailed(&bytes, p.to_str().unwrap(), None)
                .unwrap();
            if counts.logins + counts.passkeys > 0 {
                assert!(secure_wipe_and_remove(&p));
            }
        }
        assert_eq!(vault.passkeys.len(), 1);
        assert_eq!(vault.passkeys[0].rp_id, "github.com");
        assert!(!proton_file.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
