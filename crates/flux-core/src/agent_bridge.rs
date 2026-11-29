//! Process-wide Flux Agent planner.
//!
//! The backend is chosen at first use and reused for every request:
//!   * default      → this Mac's Ollama (the user's Gemma models; FLUX_MODEL /
//!     FLUX_OLLAMA_URL)
//!   * FLUX_AGENT_BACKEND=mock → deterministic heuristic (dev/CI, no model)
//!   * feature `llama` + FLUX_AGENT_BACKEND=llama → in-process llama.cpp
//!
//! It is the only model Flux runs itself. Fairy (`crate::fairy`) is the agent
//! you talk to; this one powers what Flux does on device: Sentinel's checks,
//! form help, cited page answers, notes answers, Boost drafts, note writing,
//! Trail summaries and the agent panel's local chips. Nothing here sends a
//! prompt off this machine.

use std::path::PathBuf;
use std::sync::OnceLock;

use flux_agent::{AgentPlanner, Inference, MockBackend};
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State};

/// Optional Managed Fast AI & Ad-Free Search configuration (`Hadron+`).
/// Defaults to `"byok"` (free Baryon / local Ollama) with zero cloud calls.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
pub struct ManagedAiConfig {
    /// `"byok"` (free Baryon / Ollama / Claude) or `"hadron-plus"` (managed fast cloud).
    pub mode: String,
    pub gateway_url: String,
    pub model: String,
    pub adfree_search: bool,
}

impl Default for ManagedAiConfig {
    fn default() -> Self {
        Self {
            mode: "byok".into(),
            gateway_url: String::new(),
            model: "hadron-fast-1".into(),
            adfree_search: false,
        }
    }
}

pub struct ManagedAiState {
    config: RwLock<ManagedAiConfig>,
    path: Option<PathBuf>,
}

impl ManagedAiState {
    pub fn load(app: &AppHandle) -> Self {
        let path = app
            .path()
            .app_config_dir()
            .ok()
            .map(|d| d.join("managed-ai.json"));
        Self::restore(path)
    }

    pub fn restore(path: Option<PathBuf>) -> Self {
        let cfg = path
            .as_ref()
            .and_then(|p| std::fs::read(p).ok())
            .and_then(|b| serde_json::from_slice::<ManagedAiConfig>(&b).ok())
            .unwrap_or_default();
        Self {
            config: RwLock::new(cfg),
            path,
        }
    }

    pub fn get(&self) -> ManagedAiConfig {
        self.config.read().clone()
    }

    pub fn update(
        &self,
        mode: String,
        gateway_url: Option<String>,
        model: Option<String>,
        adfree_search: Option<bool>,
    ) -> Result<ManagedAiConfig, String> {
        let mode_clean = mode.trim().to_ascii_lowercase();
        if !matches!(mode_clean.as_str(), "byok" | "hadron-plus") {
            return Err("AI mode must be 'byok' or 'hadron-plus'".into());
        }
        let next = {
            let mut cfg = self.config.write();
            cfg.mode = mode_clean;
            if let Some(gw) = gateway_url {
                let clean = gw.trim().trim_end_matches('/').to_string();
                if !clean.is_empty() && !clean.starts_with("https://") {
                    return Err("Hadron+ AI gateway URL must start with https://".into());
                }
                cfg.gateway_url = clean;
            }
            if let Some(m) = model.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
                cfg.model = m;
            }
            if let Some(af) = adfree_search {
                cfg.adfree_search = af;
            }
            cfg.clone()
        };
        if let Some(ref p) = self.path {
            let json = serde_json::to_vec_pretty(&next).map_err(|e| e.to_string())?;
            crate::persist::write_atomic_with(p, &json, crate::persist::Durability::Barrier)
                .map_err(|e| e.to_string())?;
        }
        Ok(next)
    }
}

#[tauri::command]
pub fn managed_ai_status(state: State<'_, ManagedAiState>) -> ManagedAiConfig {
    state.get()
}

#[tauri::command]
pub fn managed_ai_set(
    state: State<'_, ManagedAiState>,
    search: State<'_, crate::search::SearchState>,
    mode: String,
    gateway_url: Option<String>,
    model: Option<String>,
    adfree_search: Option<bool>,
) -> Result<ManagedAiConfig, String> {
    let next = state.update(mode, gateway_url, model, adfree_search)?;
    if adfree_search.is_some() {
        search.set_adfree_enabled(next.adfree_search, &next.gateway_url)?;
    }
    Ok(next)
}

fn make_backend() -> Box<dyn Inference> {
    match std::env::var("FLUX_AGENT_BACKEND").as_deref() {
        Ok("mock") => Box::new(MockBackend),
        #[cfg(feature = "llama")]
        Ok("llama") => {
            let model = std::env::var("FLUX_MODEL_PATH")
                .unwrap_or_else(|_| "models/gemma-4-12b-it-q4_k_m.gguf".into());
            // A missing/corrupt GGUF must not abort the whole browser
            // (panic="abort" in release): fall back to Ollama and keep booting.
            match flux_agent::llama::LlamaBackend::load(&model) {
                Ok(b) => Box::new(b),
                Err(e) => {
                    tracing::error!(target: "flux::agent", model, error = %e, "GGUF load failed; falling back to Ollama");
                    Box::new(flux_agent::OllamaBackend::new())
                }
            }
        }
        _ => Box::new(flux_agent::OllamaBackend::new()),
    }
}

pub fn planner() -> &'static AgentPlanner {
    static PLANNER: OnceLock<AgentPlanner> = OnceLock::new();
    PLANNER.get_or_init(|| AgentPlanner::new(make_backend()))
}

fn call_managed_gateway(cfg: &ManagedAiConfig, prompt: &str) -> Result<String, String> {
    let url = format!("{}/v1/chat/completions", cfg.gateway_url.trim_end_matches('/'));
    let payload = serde_json::json!({
        "model": cfg.model,
        "messages": [{ "role": "user", "content": prompt }],
        "temperature": 0.2,
    });
    let agent = ureq::AgentBuilder::new()
        .timeout(std::time::Duration::from_secs(45))
        .build();
    let resp = agent
        .post(&url)
        .set("Content-Type", "application/json")
        .send_string(&payload.to_string())
        .map_err(|e| format!("Hadron+ AI error: {e}"))?;
    let raw = resp.into_string().map_err(|e| e.to_string())?;
    let v: serde_json::Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
    let content = v["choices"][0]["message"]["content"]
        .as_str()
        .map(str::trim)
        .unwrap_or("");
    if content.is_empty() {
        return Err("Hadron+ AI returned an empty response".into());
    }
    Ok(content.to_string())
}

/// Complete a prompt across Hadron's configured/available AI backends instead of
/// hardcoding local Ollama:
///   1. Explicit `FLUX_AGENT_BACKEND=mock|llama` override (dev/CI/in-process GGUF)
///   2. Hadron+ Managed AI (`ManagedAiState` when mode == "hadron-plus")
///   3. Connected/installed Baryon / Fairy companion (macOS)
///   4. Local Ollama (`planner().chat(...)`)
pub fn complete_prompt(
    app: &AppHandle,
    prompt: &str,
    context: Option<crate::fairy::PageContext>,
) -> Result<String, String> {
    if matches!(
        std::env::var("FLUX_AGENT_BACKEND").ok().as_deref(),
        Some("mock" | "llama")
    ) {
        return planner().chat(prompt, None).map_err(|e| e.to_string());
    }

    let mut errors: Vec<String> = Vec::new();

    if let Some(managed) = app.try_state::<ManagedAiState>() {
        let cfg = managed.get();
        if cfg.mode == "hadron-plus" && !cfg.gateway_url.is_empty() {
            match call_managed_gateway(&cfg, prompt) {
                Ok(text) => return Ok(text),
                Err(e) => errors.push(format!("Hadron+: {e}")),
            }
        }
    }

    #[cfg(target_os = "macos")]
    if crate::fairy::is_available() {
        match crate::fairy::ask_plain(prompt, context.clone().unwrap_or_default()) {
            Ok(text) if !text.trim().is_empty() => return Ok(text),
            Ok(_) => errors.push("Baryon: empty reply".into()),
            Err(e) => errors.push(format!("Baryon: {e}")),
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = context;

    match planner().chat(prompt, None) {
        Ok(text) if !text.trim().is_empty() => return Ok(text),
        Ok(_) => errors.push("Ollama: empty reply".into()),
        Err(e) => errors.push(format!("Ollama: {e}")),
    }

    Err(format!(
        "No AI backend responded ({}). Open Baryon, enable Hadron+ AI in Settings, or start Ollama.",
        errors.join("; ")
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn managed_ai_defaults_to_byok_and_persists_valid_updates() {
        let dir = std::env::temp_dir().join(format!("flux-managed-ai-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("managed-ai.json");

        let s = ManagedAiState::restore(Some(path.clone()));
        let def = s.get();
        assert_eq!(def.mode, "byok");
        assert!(!def.adfree_search);

        assert!(s.update("invalid".into(), None, None, None).is_err());
        assert!(s
            .update("hadron-plus".into(), Some("http://insecure.test".into()), None, None)
            .is_err());

        let updated = s
            .update(
                "hadron-plus".into(),
                Some("https://ai.hadron.example".into()),
                Some("hadron-reasoning-1".into()),
                Some(true),
            )
            .unwrap();
        assert_eq!(updated.mode, "hadron-plus");
        assert_eq!(updated.model, "hadron-reasoning-1");
        assert!(updated.adfree_search);

        let reloaded = ManagedAiState::restore(Some(path));
        assert_eq!(reloaded.get(), updated);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
