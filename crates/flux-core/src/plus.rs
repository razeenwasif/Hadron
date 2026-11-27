//! Open-Core Trait Boundaries (`hadron` Core vs. `hadron-plus`)
//!
//! Hadron ships 100% open-source (`MPL-2.0`) under its default feature set.
//! These traits define the clean extension points where official `Hadron+`
//! builds (`--features hadron-plus`) attach private cloud transport, privacy
//! relay, boost CDN, and server entitlement verification, while open-source
//! builds compile cleanly with zero proprietary endpoints or closed deps.

use std::path::Path;

/// Whether this binary was built with the private `hadron-plus` cloud feature.
pub const fn plus_enabled() -> bool {
    cfg!(feature = "hadron-plus")
}

/// Encrypted sync transport boundary: open-core uses local folders (iCloud Drive,
/// Syncthing, USB); `hadron-plus` implements E2E delta cloud sync.
pub trait SyncTransport: Send + Sync {
    fn name(&self) -> &'static str;
    fn read_blob(&self, path: &Path) -> Result<Option<Vec<u8>>, String>;
    fn write_blob(&self, path: &Path, bytes: &[u8]) -> Result<(), String>;
}

/// Default open-source local-folder transport (`flux-sync.enc`).
#[derive(Default, Clone, Copy, Debug)]
pub struct LocalFolderTransport;

impl SyncTransport for LocalFolderTransport {
    fn name(&self) -> &'static str {
        "local-folder"
    }

    fn read_blob(&self, path: &Path) -> Result<Option<Vec<u8>>, String> {
        match std::fs::read(path) {
            Ok(b) => Ok(Some(b)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(format!("can't read {}: {e}", path.display())),
        }
    }

    fn write_blob(&self, path: &Path, bytes: &[u8]) -> Result<(), String> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("can't create sync dir {}: {e}", parent.display()))?;
        }
        let tmp = path.with_extension("tmp");
        std::fs::write(&tmp, bytes)
            .map_err(|e| format!("can't write {}: {e}", tmp.display()))?;
        std::fs::rename(&tmp, path)
            .map_err(|e| format!("can't move sync blob into {}: {e}", path.display()))
    }
}

/// Per-container / per-workspace upstream relay provider boundary.
pub trait RelayProvider: Send + Sync {
    fn name(&self) -> &'static str;
    /// Optional upstream SOCKS5/HTTPS relay URL for this container/ephemeral tab.
    fn upstream_for(&self, container_id: u32, ephemeral: bool) -> Option<String>;
}

/// Default open-source relay provider (direct egress via local `netproxy`).
#[derive(Default, Clone, Copy, Debug)]
pub struct DirectRelayProvider;

impl RelayProvider for DirectRelayProvider {
    fn name(&self) -> &'static str {
        "direct"
    }

    fn upstream_for(&self, _container_id: u32, _ephemeral: bool) -> Option<String> {
        None
    }
}

/// A subscribed boost pack descriptor returned by [`BoostRegistry`].
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize, specta::Type)]
pub struct BoostPack {
    pub id: String,
    pub name: String,
    pub host: String,
    pub css: String,
    #[serde(default = "default_pack_version")]
    pub version: u32,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub category: String,
}

fn default_pack_version() -> u32 {
    1
}

/// Curated boost pack registry boundary.
pub trait BoostRegistry: Send + Sync {
    fn name(&self) -> &'static str;
    fn subscribed_packs(&self) -> Vec<BoostPack>;
}

/// Default open-source boost registry (user-authored local boosts only).
#[derive(Default, Clone, Copy, Debug)]
pub struct LocalBoostRegistry;

impl BoostRegistry for LocalBoostRegistry {
    fn name(&self) -> &'static str {
        "local"
    }

    fn subscribed_packs(&self) -> Vec<BoostPack> {
        Vec::new()
    }
}

/// Signed Hadron+ subscription entitlement payload.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize, specta::Type)]
pub struct Entitlement {
    pub sub: String,
    pub plan: String,
    #[serde(default)]
    pub features: Vec<String>,
    pub iat: u64,
    pub exp: u64,
    #[serde(default = "default_grace_days")]
    pub grace_days: u32,
}

fn default_grace_days() -> u32 {
    30
}

/// Offline + server entitlement verifier boundary.
/// Returns `(entitlement, in_grace_window)`.
pub trait EntitlementVerifier: Send + Sync {
    fn verify_token(&self, raw: &str, now_secs: u64) -> Result<(Entitlement, bool), String>;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_open_core_providers_compile_without_plus_feature() {
        assert_eq!(plus_enabled(), cfg!(feature = "hadron-plus"));
        assert_eq!(DirectRelayProvider.name(), "direct");
        assert_eq!(DirectRelayProvider.upstream_for(0, false), None);
        assert_eq!(LocalBoostRegistry.name(), "local");
        assert!(LocalBoostRegistry.subscribed_packs().is_empty());

        let dir = std::env::temp_dir().join(format!("hadron-plus-boundary-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let blob_path = dir.join("flux-sync.enc");
        let tx = LocalFolderTransport;
        assert_eq!(tx.name(), "local-folder");
        assert_eq!(tx.read_blob(&blob_path).unwrap(), None);
        tx.write_blob(&blob_path, b"ciphertext").unwrap();
        assert_eq!(tx.read_blob(&blob_path).unwrap().as_deref(), Some(b"ciphertext".as_slice()));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
