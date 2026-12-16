mod apple_sync;
mod board_cache;
mod away_tracker;
mod export;
mod host_tray;
mod idle;
#[cfg(target_os = "macos")]
mod macos_home;
mod notch_display;
mod notch_geometry;
mod outlook;
mod panel_fade;
#[cfg(any(target_os = "macos", test))]
mod panel_geometry;
mod platform;
mod runtime;
#[cfg(windows)]
mod selection;
#[cfg(windows)]
mod toast_action;
mod tray_icon;
mod updates;
#[cfg(windows)]
mod windows_edge;
mod windows_home;
mod workflow;
mod away_watch;
mod capture;
mod commands;
mod data_home;
mod notch;
mod panel;
mod routing;
mod settings;
mod tray;
#[cfg(test)]
mod tests;

use away_watch::*;
use data_home::*;
use notch::*;
use panel::*;
use routing::*;
use settings::*;
use tray::*;

use apple_sync::AppleSync;
use host_tray::TrayState;
use panel_fade::PanelFade;
use runtime::{Request, Runtime, Status};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
#[cfg(windows)]
use std::sync::atomic::AtomicBool;
use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};
#[cfg(not(windows))]
use tauri::WebviewUrl;
use tauri::{Emitter, Manager, State, WebviewWindow, WebviewWindowBuilder};
use tauri_plugin_autostart::ManagerExt;
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

struct Desktop {
    home: PathBuf,
    #[cfg(windows)]
    resident: Resident,
    settings: Mutex<Settings>,
    notch: Mutex<NotchState>,
    routing: Mutex<Routing>,
    notch_animation: AtomicU64,
    panel_resize: AtomicU64,
    /// Generation and "leaving" flag of the panel's fades; see `panel_fade.rs`.
    panel_fade: PanelFade,
    fitted_panel: Mutex<Option<(f64, f64)>>,
    tray: Mutex<Option<TrayState>>,
    menu_slot: Mutex<Option<MenuSlot>>,
    /// Host-loop ticks left in which the band looks for its menu bar place on every tick; set when
    /// TodoCue's own menu bar icon changes width, which moves the icons beside the band.
    #[cfg(not(windows))]
    menu_refresh: AtomicU64,
}

/// The main menu: an app menu whose Quit carries ⌘Q (the accessory app has no Dock icon to quit
/// from), and Edit so ⌘X ⌘C ⌘V ⌘A reach text fields. Undo is left out on purpose: ⌘Z belongs to
/// the undo toast.
#[cfg(target_os = "macos")]
fn install_edit_menu(app: &tauri::App, language: &str) -> tauri::Result<()> {
    use tauri::menu::{Menu, PredefinedMenuItem, Submenu};
    let en = language == "en";
    let application = Submenu::with_items(
        app,
        "TodoCue",
        true,
        &[&PredefinedMenuItem::quit(app, Some(if en { "Quit TodoCue" } else { "退出 TodoCue" }))?],
    )?;
    let edit = Submenu::with_items(
        app,
        if en { "Edit" } else { "编辑" },
        true,
        &[
            &PredefinedMenuItem::cut(app, None)?,
            &PredefinedMenuItem::copy(app, None)?,
            &PredefinedMenuItem::paste(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::select_all(app, None)?,
        ],
    )?;
    app.set_menu(Menu::with_items(app, &[&application, &edit])?)?;
    Ok(())
}


#[cfg(windows)]
fn dispatch_toast(app: &tauri::AppHandle, argument: &str) {
    let Some(runtime) = app.try_state::<Arc<Runtime>>() else {
        return;
    };
    let Some(ticket) = toast_action::parse(argument, &runtime.home) else {
        return;
    };
    let runtime = runtime.inner().clone();
    tauri::async_runtime::spawn(async move {
        if let Err(message) = runtime.consume_toast(ticket).await {
            eprintln!("{message}");
        }
    });
}


pub fn run() {
    let context = tauri::generate_context!();
    let launch_home = home();
    #[cfg(not(windows))]
    let startup_name = "TodoCue".to_string();
    #[cfg(windows)]
    let (context, launch_home, startup_name) = {
        let mut context = context;
        if std::env::args().any(|argument| argument.starts_with("todocue://toast/"))
            || (std::env::args().any(|argument| argument == "--background")
                && !std::env::args().any(|argument| parse_target(&argument).is_some()))
        {
            for window in &mut context.config_mut().app.windows {
                if window.label == "panel" {
                    window.create = false;
                }
            }
        }
        let result = (|| -> Result<PathBuf, String> {
            let exe = std::env::current_exe().map_err(|e| e.to_string())?;
            let root = exe
                .parent()
                .ok_or("App directory unavailable")?
                .join("runtime");
            let dir =
                windows_home::homes_directory().ok_or("Windows user directory unavailable")?;
            let args: Vec<_> = std::env::args().collect();
            // An explicit shell environment still takes precedence for ordinary launches.
            if std::env::var_os("TODOCUE_HOME").is_some()
                && !args.iter().any(|arg| arg.starts_with("todocue:"))
            {
                return Ok(launch_home.clone());
            }
            windows_home::launch_home(&args, launch_home.clone(), &root, &dir)
        })();
        let launch_home = result
            .and_then(|home| windows_home::resolve_home(&home))
            .unwrap_or_else(|error| {
                eprintln!("TodoCue route: {error}");
                std::process::exit(2)
            });
        let id = windows_home::home_id(&launch_home);
        // Each data directory has its own warm-instance route. Opening a toast
        // from another directory cannot reveal the wrong task or discard a draft.
        context
            .config_mut()
            .identifier
            .push_str(&format!(".home{id}"));
        (context, launch_home, format!("TodoCue {id}"))
    };
    let startup_args = vec![
        "--background".to_string(),
        "--home".to_string(),
        launch_home.to_string_lossy().into_owned(),
    ];
    tauri::Builder::default()
        // The original app has no main menu beyond Edit; tauri's default one adds ⌘Q, ⌘M, ⌘W,
        // ⌃⌘F and Undo (⌘Z belongs to the undo toast).
        .enable_macos_default_menu(false)
        .plugin(
            tauri_plugin_autostart::Builder::new()
                .app_name(startup_name)
                .args(startup_args)
                .build(),
        )
        .plugin(tauri_plugin_dialog::init())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    if event.state() != ShortcutState::Pressed {
                        return;
                    }
                    #[cfg(windows)]
                    {
                        let desktop = app.state::<Desktop>();
                        let settings = desktop.settings.lock().unwrap().clone();
                        let matches = |value: Option<String>| {
                            value.and_then(|key| key.parse::<Shortcut>().ok()).as_ref()
                                == Some(shortcut)
                        };
                        if matches(settings.capture_shortcut) {
                            // The one-line bar; if it cannot open, the panel's capture page still works.
                            if capture::show(app, String::new()).is_err() {
                                route_target(app, Target::Capture(String::new()));
                            }
                            return;
                        }
                        if matches(settings.selection_shortcut) {
                            if desktop
                                .resident
                                .reading_selection
                                .swap(true, Ordering::AcqRel)
                            {
                                return;
                            }
                            let handle = app.clone();
                            tauri::async_runtime::spawn(async move {
                                let read = tauri::async_runtime::spawn_blocking(selection::text);
                                let selected =
                                    tokio::time::timeout(Duration::from_millis(800), read)
                                        .await
                                        .ok()
                                        .and_then(Result::ok)
                                        .unwrap_or_default();
                                handle
                                    .state::<Desktop>()
                                    .resident
                                    .reading_selection
                                    .store(false, Ordering::Release);
                                // One line goes to the capture bar; a list still needs the panel's review page.
                                if selected.contains('\n') || capture::show(&handle, selected.clone()).is_err() {
                                    route_target(&handle, Target::Capture(selected));
                                }
                            });
                            return;
                        }
                    }
                    #[cfg(not(windows))]
                    let _ = shortcut;
                    panel_toggle(app);
                })
                .build(),
        )
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            #[cfg(windows)]
            if let Some(argument) = args.iter().find(|arg| arg.starts_with("todocue://toast/")) {
                dispatch_toast(app, argument);
                return;
            }
            let target = args
                .iter()
                .find_map(|arg| parse_target(arg))
                .unwrap_or(Target::Open);
            route_target(app, target);
        }))
        .invoke_handler(commands::invoke_handler())
        .setup(move |app| {
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);
            #[cfg(target_os = "macos")]
            platform::check_legacy_client().map_err(std::io::Error::other)?;
            let home = launch_home.clone();
            #[cfg(target_os = "macos")]
            if bundled_macos_runtime() && explicit_home().is_some() {
                if let Some(profile) = macos_home::profile_path() {
                    if let Err(error) = macos_home::remember(&profile, &home) {
                        eprintln!("Unable to remember Preview data directory: {error}");
                    }
                }
            }
            let mut settings = std::fs::read(home.join("desktop-preview-settings.json"))
                .ok()
                .and_then(|bytes| serde_json::from_slice::<Settings>(&bytes).ok())
                .and_then(|mut settings| {
                    settings.validate().ok()?;
                    Some(settings)
                })
                .unwrap_or_default();
            for value in [
                &mut settings.shortcut,
                &mut settings.capture_shortcut,
                &mut settings.selection_shortcut,
            ] {
                if let Some(key) = value.as_deref() {
                    if let Err(error) = app.global_shortcut().register(key) {
                        eprintln!("Global shortcut unavailable: {error}");
                        *value = None;
                    }
                }
            }
            app.manage(Arc::new(Runtime::new(home.clone())));
            let apple_sync = Arc::new(AppleSync::default());
            #[cfg(target_os = "macos")]
            if let Some(helper) = std::env::current_exe().ok().and_then(|executable| {
                apple_sync::helper_path(
                    &executable,
                    std::env::var_os("TODOCUE_APPLE_SYNC_HELPER").map(PathBuf::from),
                )
            }) {
                let handle = app.handle().clone();
                apple_sync.start(helper, home.clone(), settings.language.clone(), move |status| {
                    let _ = handle.emit_to("panel", "apple-sync:status", status);
                });
            }
            app.manage(apple_sync);
            let target = std::env::args().find_map(|arg| parse_target(&arg));
            app.manage(Desktop {
                home,
                #[cfg(windows)]
                resident: Resident::default(),
                settings: Mutex::new(settings.clone()),
                notch: Mutex::new(NotchState::default()),
                routing: Mutex::new(Routing {
                    ready: false,
                    pending: target,
                }),
                notch_animation: AtomicU64::new(0),
                panel_resize: AtomicU64::new(0),
                panel_fade: PanelFade::default(),
                fitted_panel: Mutex::new(None),
                tray: Mutex::new(None),
                menu_slot: Mutex::new(None),
                #[cfg(not(windows))]
                menu_refresh: AtomicU64::new(0),
            });
            #[cfg(any(windows, target_os = "macos"))]
            {
                let resources = app.path().resource_dir()?;
                let handle = app.handle().clone();
                let runtime = app.state::<Arc<Runtime>>().inner().clone();
                tauri::async_runtime::spawn(async move {
                    if let Err(error) = runtime.ensure_started(&handle, resources).await {
                        eprintln!("Runtime bootstrap failed: {error}");
                    }
                    #[cfg(windows)]
                    if let Some(argument) =
                        std::env::args().find(|arg| arg.starts_with("todocue://toast/"))
                    {
                        dispatch_toast(&handle, &argument);
                    }
                });
            }
            #[cfg(target_os = "macos")]
            install_edit_menu(app, &settings.language)?;
            if let Some(panel) = app.get_webview_window("panel") {
                platform::glass(&panel).map_err(std::io::Error::other)?;
                platform::panel_spaces(&panel).map_err(std::io::Error::other)?;
                fit_panel(&panel, &settings, true).map_err(std::io::Error::other)?;
                if cfg!(windows) {
                    show_focused_panel(&panel).map_err(std::io::Error::other)?;
                } else if !std::env::args().any(|arg| arg == "--background") {
                    platform::show_without_activation(&panel).map_err(std::io::Error::other)?;
                }
            }
            #[cfg(not(windows))]
            start_notch(app.handle(), &settings)?;
            #[cfg(windows)]
            windows_edge::panel(app.handle(), panel_showing(app.handle()));
            build_tray(app, &settings.language)?;
            spawn_away_watcher(app.handle().clone());
            #[cfg(windows)]
            {
                let handle = app.handle().clone();
                let runtime = app.state::<Arc<Runtime>>().inner().clone();
                tauri::async_runtime::spawn(watch_tray(handle, runtime));
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            // The capture bar is a moment, not a window to come back to: losing focus puts it away.
            if window.label() == capture::LABEL && matches!(event, tauri::WindowEvent::Focused(false)) {
                let _ = window.hide();
            }
            if window.label() == "notch" && matches!(event, tauri::WindowEvent::Focused(true)) {
                let _ = window.emit("notch:focus", ());
            }
            #[cfg(not(target_os = "macos"))]
            if window.label() == "notch" && matches!(event, tauri::WindowEvent::Focused(false)) {
                if let (Ok(pointer), Ok(origin), Ok(size)) = (
                    window.cursor_position(),
                    window.outer_position(),
                    window.outer_size(),
                ) {
                    // Candidate windows and keyboard focus changes can blur a WebView.
                    // An outside click must also be outside the native window bounds.
                    if pointer.x < origin.x as f64
                        || pointer.y < origin.y as f64
                        || pointer.x >= origin.x as f64 + size.width as f64
                        || pointer.y >= origin.y as f64 + size.height as f64
                    {
                        notch_outside(window.app_handle());
                    }
                }
            }
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                if window.label() == "panel" {
                    hide_panel(window.app_handle());
                } else {
                    let _ = window.hide();
                }
            }
            if window.label() == "panel" {
                #[cfg(windows)]
                if let tauri::WindowEvent::ScaleFactorChanged {
                    scale_factor,
                    new_inner_size,
                    ..
                } = event
                {
                    if let Some(panel) = window.app_handle().get_webview_window("panel") {
                        let size = new_inner_size.to_logical::<f64>(*scale_factor);
                        let _ = platform::configure(&panel, true, size.width, size.height);
                    }
                }
                if let tauri::WindowEvent::Resized(size) = event {
                    let app = window.app_handle().clone();
                    let Some(desktop) = app.try_state::<Desktop>() else {
                        return;
                    };
                    let Ok(scale) = window.scale_factor() else {
                        return;
                    };
                    let logical = size.to_logical::<f64>(scale);
                    if let Some(panel) = app.get_webview_window("panel") {
                        let _ = platform::configure(&panel, true, logical.width, logical.height);
                    }
                    let mut expected = desktop.fitted_panel.lock().unwrap();
                    if expected.is_some_and(|(width, height)| {
                        (width - logical.width).abs() < 1.0 && (height - logical.height).abs() < 1.0
                    }) {
                        *expected = None;
                        desktop.panel_resize.fetch_add(1, Ordering::SeqCst);
                        return;
                    }
                    drop(expected);
                    let generation = desktop.panel_resize.fetch_add(1, Ordering::SeqCst) + 1;
                    tauri::async_runtime::spawn(async move {
                        tokio::time::sleep(Duration::from_millis(150)).await;
                        let desktop = app.state::<Desktop>();
                        if desktop.panel_resize.load(Ordering::SeqCst) != generation {
                            return;
                        }
                        *desktop.fitted_panel.lock().unwrap() = None;
                        let mut current = desktop.settings.lock().unwrap();
                        if current.width == logical.width && current.height == logical.height {
                            return;
                        }
                        let mut next = current.clone();
                        next.width = logical.width;
                        next.height = logical.height;
                        if next.validate().is_err() {
                            return;
                        }
                        let path = desktop.home.join("desktop-preview-settings.json");
                        let temporary = path.with_extension("tmp");
                        if std::fs::create_dir_all(&desktop.home).is_ok()
                            && std::fs::write(&temporary, serde_json::to_vec_pretty(&next).unwrap())
                                .is_ok()
                            && std::fs::rename(temporary, path).is_ok()
                        {
                            *current = next.clone();
                            drop(current);
                            let _ = app.emit("settings:changed", next);
                        }
                    });
                }
            }
        })
        .build(context)
        .expect("TodoCue desktop host failed")
        .run(|app, event| {
            #[cfg(windows)]
            if let tauri::RunEvent::ExitRequested {
                code: None,
                ref api,
                ..
            } = event
            {
                api.prevent_exit();
            }
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Opened { ref urls } = event {
                for url in urls {
                    if let Some(target) = parse_target(url.as_str()) {
                        route_target(app, target);
                    }
                }
            }
            let _ = (app, event);
        });
}
