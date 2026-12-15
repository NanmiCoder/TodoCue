//! Desktop settings: their defaults, validation, and saving them (shortcuts, login item, and
//! every window that follows them).

use crate::*;

pub(crate) fn default_language() -> String {
    #[cfg(windows)]
    {
        if unsafe { windows::Win32::Globalization::GetUserDefaultUILanguage() } & 0x3ff != 4 {
            return "en".into();
        }
    }
    "zh-CN".into()
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct Settings {
    pub(crate) language: String,
    pub(crate) width: f64,
    pub(crate) height: f64,
    pub(crate) notch_enabled: bool,
    pub(crate) notch_display: Option<notch_display::Selection>,
    pub(crate) notch_placement: notch_display::Placement,
    #[cfg(windows)]
    pub(crate) notch_offset: f64,
    pub(crate) quiet_fullscreen: bool,
    pub(crate) shortcut: Option<String>,
    pub(crate) capture_shortcut: Option<String>,
    pub(crate) selection_shortcut: Option<String>,
    pub(crate) command_key: String,
    pub(crate) autostart: bool,
    /// Being away from the computer counts as the break a habit reminder asks for.
    pub(crate) away_counts_as_break: bool,
}
impl Default for Settings {
    fn default() -> Self {
        Self {
            language: default_language(),
            width: 340.0,
            height: 680.0,
            notch_enabled: true,
            notch_display: None,
            notch_placement: notch_display::Placement::Top,
            #[cfg(windows)]
            notch_offset: 0.5,
            quiet_fullscreen: true,
            shortcut: None,
            capture_shortcut: cfg!(windows).then(|| "Control+Alt+KeyN".into()),
            selection_shortcut: cfg!(windows).then(|| "Control+Alt+Shift+KeyN".into()),
            command_key: "k".into(),
            autostart: false,
            away_counts_as_break: true,
        }
    }
}
impl Settings {
    pub(crate) fn shortcuts(&self) -> Result<Vec<Shortcut>, String> {
        let mut shortcuts = Vec::new();
        for value in [
            &self.shortcut,
            &self.capture_shortcut,
            &self.selection_shortcut,
        ]
        .into_iter()
        .flatten()
        {
            let shortcut = value
                .parse::<Shortcut>()
                .map_err(|error| error.to_string())?;
            if shortcuts.contains(&shortcut) {
                return Err(if self.language == "en" {
                    "Choose a different shortcut for each action"
                } else {
                    "每个操作需要不同的快捷键"
                }
                .into());
            }
            shortcuts.push(shortcut);
        }
        Ok(shortcuts)
    }

    pub(crate) fn validate(&mut self) -> Result<(), String> {
        if !["zh-CN", "en"].contains(&self.language.as_str())
            || !["k", "j", "l"].contains(&self.command_key.as_str())
            || !self.width.is_finite()
            || !self.height.is_finite()
        {
            return Err("Invalid desktop settings".into());
        }
        self.width = self.width.clamp(300.0, 600.0);
        self.height = self.height.clamp(360.0, 10000.0);
        #[cfg(windows)]
        {
            self.notch_offset = if self.notch_offset.is_finite() {
                self.notch_offset.clamp(0.0, 1.0)
            } else {
                0.5
            };
        }
        Ok(())
    }
}

#[tauri::command]
pub(crate) fn settings_load(app: tauri::AppHandle, desktop: State<'_, Desktop>) -> Option<Settings> {
    if !cfg!(windows) && !desktop.home.join("desktop-preview-settings.json").exists() {
        return None;
    }
    let mut settings = desktop.settings.lock().unwrap().clone();
    settings.autostart = app.autolaunch().is_enabled().unwrap_or(false);
    Some(settings)
}
pub(crate) fn set_autostart(
    app: &tauri::AppHandle,
    home: &std::path::Path,
    enabled: bool,
) -> Result<(), String> {
    if enabled {
        app.autolaunch().enable().map_err(|e| e.to_string())?;
        #[cfg(windows)]
        windows_home::correct_startup_command(home)?;
    } else {
        app.autolaunch().disable().map_err(|e| e.to_string())?;
    }
    let _ = home;
    Ok(())
}
/// The tray menu shows the language and the "open at login" check; a settings change that touches
/// either has to rebuild it, because the renderer only pushes what the board looks like.
pub(crate) fn tray_needs_refresh(language_changed: bool, startup_changed: bool) -> bool {
    language_changed || startup_changed
}
#[tauri::command]
pub(crate) fn settings_save(
    app: tauri::AppHandle,
    desktop: State<'_, Desktop>,
    mut settings: Settings,
) -> Result<(), String> {
    settings.validate()?;
    let next = settings.shortcuts()?;
    let mut current = desktop.settings.lock().unwrap();
    let previous = current.shortcuts().unwrap_or_default();
    std::fs::create_dir_all(&desktop.home).map_err(|e| e.to_string())?;
    let path = desktop.home.join("desktop-preview-settings.json");
    let temporary = path.with_extension("tmp");
    std::fs::write(
        &temporary,
        serde_json::to_vec_pretty(&settings).map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())?;
    let mut registered: Vec<Shortcut> = Vec::new();
    #[cfg(windows)]
    let changed_surface = settings.notch_enabled != current.notch_enabled;
    let language_changed = settings.language != current.language;
    for shortcut in next.iter().filter(|shortcut| !previous.contains(shortcut)) {
        if let Err(error) = app.global_shortcut().register(*shortcut) {
            for added in registered {
                let _ = app.global_shortcut().unregister(added);
            }
            let _ = std::fs::remove_file(&temporary);
            return Err(error.to_string());
        }
        registered.push(*shortcut);
    }
    let startup = app.autolaunch().is_enabled().unwrap_or(false);
    let changed_startup = settings.autostart != startup;
    let result = (|| -> Result<(), String> {
        if changed_startup {
            set_autostart(&app, &desktop.home, settings.autostart)?;
        }
        std::fs::rename(&temporary, &path).map_err(|e| e.to_string())
    })();
    if let Err(error) = result {
        let _ = std::fs::remove_file(&temporary);
        for added in registered {
            let _ = app.global_shortcut().unregister(added);
        }
        if changed_startup {
            let _ = set_autostart(&app, &desktop.home, startup);
        }
        return Err(error);
    }
    for shortcut in previous
        .into_iter()
        .filter(|shortcut| !next.contains(shortcut))
    {
        let _ = app.global_shortcut().unregister(shortcut);
    }
    *current = settings.clone();
    drop(current);
    if language_changed {
        app.state::<Arc<AppleSync>>().set_language(&settings.language);
    }
    if tray_needs_refresh(language_changed, changed_startup) {
        refresh_tray(&app);
    }
    if let Some(panel) = app.get_webview_window("panel") {
        fit_panel(&panel, &settings, false)?;
    }
    #[cfg(windows)]
    if changed_surface {
        refresh_tray(&app);
    }
    #[cfg(not(windows))]
    if let Some(notch) = app.get_webview_window("notch") {
        let _ = position_notch(&notch);
        if settings.notch_enabled && !(settings.quiet_fullscreen && platform::fullscreen(&notch)) {
            notch.show().map_err(|e| e.to_string())?;
        } else {
            notch.hide().map_err(|e| e.to_string())?;
        }
    }
    #[cfg(windows)]
    windows_edge::configure(&app, &settings);
    app.emit("settings:changed", settings)
        .map_err(|e| e.to_string())
}
