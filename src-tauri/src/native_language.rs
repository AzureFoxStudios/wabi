//! Native windows (the GTK folder picker, WebKit's own dialogs) take their
//! language from `LANGUAGE` when the process starts, not from Wabi's language
//! setting. A desktop whose language list is `en_US:th` therefore shows them in
//! Thai: there is no English catalog to find (English is the source text), so
//! gettext moves on to the next language. Wabi saves its chosen language here,
//! and the next launch sets `LANGUAGE` to it before GTK starts. A change takes
//! effect on the next launch.

/// Must match `identifier` in tauri.conf.json: Tauri's `app_config_dir` is
/// the platform config directory joined with it, and that is not available
/// before the app is built.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
const IDENTIFIER: &str = "chat.wabi.app";
const FILE_NAME: &str = "ui-language";

/// A language code as Wabi's language packs name them (`en`, `th`, `pt-BR`).
fn valid_code(code: &str) -> bool {
    (2..=12).contains(&code.len()) && code.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// The `LANGUAGE` value for a saved choice. English when nothing valid is
/// saved: Wabi's own default is English, whatever the desktop's list says.
pub fn language_value(saved: Option<&str>) -> String {
    match saved.map(str::trim) {
        Some(code) if valid_code(code) => code.replace('-', "_"),
        _ => "en".to_string(),
    }
}

#[cfg(target_os = "linux")]
fn saved_path() -> Option<std::path::PathBuf> {
    use std::path::PathBuf;
    let base = std::env::var_os("XDG_CONFIG_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".config")))?;
    Some(base.join(IDENTIFIER).join(FILE_NAME))
}

/// Call before GTK or any thread exists: it sets an environment variable.
#[cfg(target_os = "linux")]
pub fn apply_saved_language() {
    let saved = saved_path().and_then(|path| std::fs::read_to_string(path).ok());
    std::env::set_var("LANGUAGE", language_value(saved.as_deref()));
}

/// Remember Wabi's language for native windows from the next launch on.
#[tauri::command]
pub fn set_native_language(app: tauri::AppHandle, code: String) -> Result<(), String> {
    use tauri::Manager;
    if !valid_code(&code) {
        return Err("Not a language code".into());
    }
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = dir.join(FILE_NAME);
    if std::fs::read_to_string(&path).is_ok_and(|current| current.trim() == code) {
        return Ok(());
    }
    // Replace by rename so a crash never leaves half a file.
    let temp = dir.join(format!("{FILE_NAME}.tmp"));
    std::fs::write(&temp, &code).map_err(|e| e.to_string())?;
    std::fs::rename(&temp, &path).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn english_unless_another_language_was_chosen() {
        assert_eq!(language_value(None), "en");
        assert_eq!(language_value(Some("")), "en");
        assert_eq!(language_value(Some("en")), "en");
        assert_eq!(language_value(Some("th\n")), "th");
        assert_eq!(language_value(Some("pt-BR")), "pt_BR");
    }

    #[test]
    fn identifier_matches_the_app_config() {
        let conf = include_str!("../tauri.conf.json");
        assert!(conf.contains(&format!("\"identifier\": \"{IDENTIFIER}\"")));
    }

    #[test]
    fn junk_in_the_file_falls_back_to_english() {
        assert_eq!(language_value(Some("th:../../etc")), "en");
        assert_eq!(language_value(Some("x")), "en");
        assert_eq!(language_value(Some("averyveryverylongcode")), "en");
    }
}
