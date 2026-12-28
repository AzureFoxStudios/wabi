//! Runtime add-on switches — the in-app half of attach/detach.
//!
//! Compile-time attachment stays in Cargo features (see
//! `docs/addons/ATTACH_DETACH.md`). This module persists the runtime switches a
//! server owner flips from Server Center → Add-ons, so a self-hoster never has
//! to edit compose/env just to turn a compiled-in add-on off.
//!
//! Precedence: an explicit env var wins (operator intent lives in compose),
//! then the persisted switch, then the compiled default. While `addons.json`
//! cannot be read, off takes the place of the last two.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

/// Add-ons whose runtime state can be switched from the app.
pub const SWITCHABLE_ADDONS: &[&str] = &["steam", "lore", "tailcat", "project-workers", "game-sync", "game-search"];

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct AddonSwitches {
    /// addon id → enabled
    #[serde(default)]
    switches: BTreeMap<String, bool>,
    /// Why the file could not be read. Every add-on is then off, unless the
    /// environment says otherwise, until somebody switches one.
    #[serde(skip)]
    damaged: Option<String>,
}

impl AddonSwitches {
    pub fn path(data_dir: &str) -> PathBuf {
        Path::new(data_dir).join("addons.json")
    }

    /// A missing file means the compiled defaults, a damaged one all off.
    pub fn load(data_dir: &str) -> Self {
        let (mut read, damaged): (Self, _) = crate::sidecar_store::read_list(
            &Self::path(data_dir), "Every add-on is off meanwhile; switching one keeps a copy of the file and starts a new one.");
        read.damaged = damaged;
        read
    }

    pub fn is_damaged(&self) -> bool {
        self.damaged.is_some()
    }

    pub fn save(&self, data_dir: &str) -> anyhow::Result<()> {
        let path = Self::path(data_dir);
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).ok();
        }
        let bytes = serde_json::to_vec_pretty(self)?;
        let write = || Ok(crate::sidecar_store::write_whole(&path, &bytes)?);
        match &self.damaged {
            None => write(),
            Some(reason) => crate::sidecar_store::replacing_damaged(&path, reason, write, Into::into),
        }
    }

    /// Switch one add-on and save. Nothing changes when it cannot be saved.
    pub fn switch(&mut self, data_dir: &str, id: &str, enabled: bool) -> anyhow::Result<()> {
        let mut next = self.clone();
        if self.is_damaged() {
            // Somebody may have repaired or removed the file since the start.
            if let Ok(repaired) = crate::sidecar_store::read::<Self>(&Self::path(data_dir)) {
                next = repaired;
            }
        }
        next.set(id, enabled);
        next.save(data_dir)?;
        next.damaged = None;
        *self = next;
        Ok(())
    }

    pub fn get(&self, id: &str) -> Option<bool> {
        self.switches.get(id).copied()
    }

    pub fn set(&mut self, id: &str, enabled: bool) {
        self.switches.insert(id.to_string(), enabled);
    }

    /// Effective state: env override → persisted switch → default; off while the file is damaged.
    pub fn resolve(&self, id: &str, env_var: Option<&str>, default: bool) -> bool {
        env_override(env_var).unwrap_or_else(|| !self.is_damaged() && self.switches.get(id).copied().unwrap_or(default))
    }

    /// True when this add-on can be switched from the app.
    pub fn is_switchable(id: &str) -> bool {
        SWITCHABLE_ADDONS.contains(&id)
    }
}

/// For Admin › Rules overview: as read at the start, or on the disk now.
pub fn file_is_damaged(state: &crate::state::AppState) -> bool {
    state.addon_switches.try_read().is_ok_and(|switches| switches.is_damaged())
        || crate::sidecar_store::read::<AddonSwitches>(&AddonSwitches::path(&state.config.data_dir)).is_err()
}

/// What the server machine's environment says, if it says anything. It wins
/// over the switch in the app.
pub fn env_override(env_var: Option<&str>) -> Option<bool> {
    let value = std::env::var(env_var?).ok()?.trim().to_ascii_lowercase();
    (!value.is_empty()).then(|| matches!(value.as_str(), "1" | "true" | "yes" | "on"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_filled_in_environment_value_overrides() {
        let var = "WABI_TEST_ADDON_ENV_OVERRIDE";
        assert_eq!(env_override(None), None);
        for (raw, expected) in [(None, None), (Some(" "), None), (Some("1"), Some(true)), (Some("ON"), Some(true)), (Some("0"), Some(false)), (Some("off"), Some(false))] {
            match raw {
                Some(raw) => std::env::set_var(var, raw),
                None => std::env::remove_var(var),
            }
            assert_eq!(env_override(Some(var)), expected, "{raw:?}");
        }
        std::env::remove_var(var);
    }

    #[test]
    fn persisted_switch_wins_over_compiled_default() {
        let mut switches = AddonSwitches::default();
        assert!(!switches.resolve("steam", None, false));
        switches.set("steam", true);
        assert!(switches.resolve("steam", None, false));
        switches.set("steam", false);
        assert!(!switches.resolve("steam", None, true));
    }

    #[test]
    fn env_var_overrides_the_persisted_switch() {
        let var = "WABI_TEST_ADDON_SWITCH_ENV";
        let mut switches = AddonSwitches::default();
        switches.set("probe", false);
        std::env::set_var(var, "1");
        assert!(switches.resolve("probe", Some(var), false));
        std::env::set_var(var, "0");
        assert!(!switches.resolve("probe", Some(var), true));
        std::env::remove_var(var);
        assert!(!switches.resolve("probe", Some(var), true));
    }

    #[test]
    fn only_compiled_in_addons_are_switchable() {
        assert!(AddonSwitches::is_switchable("steam"));
        assert!(AddonSwitches::is_switchable("lore"));
        assert!(AddonSwitches::is_switchable("tailcat"));
        assert!(!AddonSwitches::is_switchable("payments-crypto"));
        assert!(!AddonSwitches::is_switchable("webhooks"));
    }
}
