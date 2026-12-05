//! What the learner chose in Settings, kept in `settings.json` beside the
//! app's other files. A missing or unreadable file means the defaults.

use std::path::{Path, PathBuf};

use gpui::Global;
use serde::{Deserialize, Serialize};

/// Light, dark, or as the system is.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Appearance {
    #[default]
    System,
    Light,
    Dark,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Settings {
    pub appearance: Appearance,
    /// The name a workshop's join screen starts with.
    pub name: Option<String>,
}

impl Global for Settings {}

/// `<data>/intar/jumper/settings.json`; tests keep theirs apart.
pub fn path() -> PathBuf {
    if cfg!(test) {
        return std::env::temp_dir()
            .join(format!("jumper-test-{}", std::process::id()))
            .join("settings.json");
    }
    dirs::data_local_dir()
        .unwrap_or_else(std::env::temp_dir)
        .join("intar")
        .join("jumper")
        .join("settings.json")
}

pub fn load() -> Settings {
    load_from(&path())
}

fn load_from(path: &Path) -> Settings {
    std::fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

impl Settings {
    /// Writes beside the file and renames it into place, so it is always whole.
    pub fn save(&self) -> std::io::Result<()> {
        self.save_to(&path())
    }

    fn save_to(&self, path: &Path) -> std::io::Result<()> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let part = path.with_extension("json.part");
        std::fs::write(
            &part,
            serde_json::to_vec_pretty(self).map_err(std::io::Error::other)?,
        )?;
        std::fs::rename(&part, path)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn saved_settings_load_back_and_a_bad_file_means_defaults() -> std::io::Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("jumper").join("settings.json");
        assert_eq!(load_from(&path), Settings::default());
        let chosen = Settings {
            appearance: Appearance::Dark,
            name: Some("Ada".into()),
        };
        chosen.save_to(&path)?;
        assert_eq!(load_from(&path), chosen);
        std::fs::write(&path, b"{not json")?;
        assert_eq!(load_from(&path), Settings::default());
        // A file from a later app with more in it keeps what this one knows.
        std::fs::write(&path, br#"{"appearance":"light","later":1}"#)?;
        assert_eq!(load_from(&path).appearance, Appearance::Light);
        Ok(())
    }
}
