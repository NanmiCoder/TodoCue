//! The side panel window: placing and sizing it on the right screen, showing and hiding it (with
//! its fades on macOS and its release while hidden on Windows), and the panel's window commands.

use crate::*;

/// macOS reports positions in points times the scale of one screen or another; Windows in
/// virtual-desktop pixels. `notch_geometry` brings them to one unit when this is true.
pub(crate) const PER_SCREEN_SCALE: bool = cfg!(target_os = "macos");

/// The scale the pointer position is reported with (the main screen's on macOS).
pub(crate) fn pointer_scale(window: &WebviewWindow) -> f64 {
    window
        .primary_monitor()
        .ok()
        .flatten()
        .map(|monitor| monitor.scale_factor())
        .or_else(|| window.scale_factor().ok())
        .unwrap_or(1.0)
}

pub(crate) fn pointer_on_monitor(
    pointer: tauri::PhysicalPosition<f64>,
    pointer_scale: f64,
    monitor: &tauri::Monitor,
) -> bool {
    let position = monitor.position();
    let size = monitor.size();
    notch_geometry::pointer_on_monitor(
        (pointer.x, pointer.y),
        pointer_scale,
        (position.x as f64, position.y as f64),
        (size.width as f64, size.height as f64),
        monitor.scale_factor(),
        PER_SCREEN_SCALE,
    )
}

pub(crate) fn fit_panel(window: &WebviewWindow, settings: &Settings, align: bool) -> Result<(), String> {
    let monitor = if align {
        window.cursor_position().ok().and_then(|pointer| {
            let cursor_scale = pointer_scale(window);
            window
                .available_monitors()
                .ok()?
                .into_iter()
                .find(|monitor| pointer_on_monitor(pointer, cursor_scale, monitor))
        })
    } else {
        None
    }
    .or(window.current_monitor().map_err(|e| e.to_string())?);
    if let Some(monitor) = monitor {
        let scale = monitor.scale_factor();
        let area = monitor.work_area();
        let width = settings
            .width
            .min(area.size.width as f64 / scale - 24.0)
            .max(1.0);
        let height = settings
            .height
            .min(area.size.height as f64 / scale - 24.0)
            .max(1.0);
        let minimum_width = 300.0_f64.min((area.size.width as f64 / scale - 24.0).max(1.0));
        let minimum_height = 360.0_f64.min((area.size.height as f64 / scale - 24.0).max(1.0));
        if let Some(desktop) = window.app_handle().try_state::<Desktop>() {
            *desktop.fitted_panel.lock().unwrap() = Some((width, height));
        }
        window
            .set_min_size(Some(tauri::LogicalSize::new(minimum_width, minimum_height)))
            .map_err(|e| e.to_string())?;
        window
            .set_max_size(Some(tauri::LogicalSize::new(
                600.0_f64.min((area.size.width as f64 / scale - 24.0).max(1.0)),
                (area.size.height as f64 / scale - 24.0).max(1.0),
            )))
            .map_err(|e| e.to_string())?;
        let origin = window.outer_position().map_err(|e| e.to_string())?;
        let old = window.outer_size().map_err(|e| e.to_string())?;
        let inset = (12.0 * scale).round() as i32;
        let right =
            area.position.x + area.size.width as i32 - (width * scale).round() as i32 - inset;
        let bottom =
            area.position.y + area.size.height as i32 - (height * scale).round() as i32 - inset;
        let x = if align {
            right
        } else {
            (origin.x + old.width as i32 - (width * scale).round() as i32)
                .clamp(area.position.x + inset, right.max(area.position.x + inset))
        };
        let y = if align {
            area.position.y + inset
        } else {
            origin
                .y
                .clamp(area.position.y + inset, bottom.max(area.position.y + inset))
        };
        window
            .set_size(tauri::LogicalSize::new(width, height))
            .map_err(|e| e.to_string())?;
        window
            .set_position(tauri::PhysicalPosition::new(x, y))
            .map_err(|e| e.to_string())?;
        platform::configure(window, true, width, height)?;
    }
    Ok(())
}
#[tauri::command]
pub(crate) fn panel_show(app: tauri::AppHandle, desktop: State<'_, Desktop>) -> Result<(), String> {
    panel_present(app, desktop, false)
}
/// How long the panel takes to fade in and out (SidePanelController: 0.16 s / 0.18 s).
pub(crate) const PANEL_FADE_IN: Duration = Duration::from_millis(160);
pub(crate) const PANEL_FADE_OUT: Duration = Duration::from_millis(180);

/// Window opacity at `progress` (0..1) through a fade: ease-out coming in, ease-in going out.
pub(crate) fn fade_alpha(fading_in: bool, progress: f64) -> f64 {
    let t = progress.clamp(0.0, 1.0);
    if fading_in {
        1.0 - (1.0 - t).powi(3)
    } else {
        1.0 - t * t
    }
}
pub(crate) fn panel_showing(app: &tauri::AppHandle) -> bool {
    let Some(window) = app.get_webview_window("panel") else {
        return false;
    };
    let visible = window.is_visible().unwrap_or(false);
    // Asked only for a window that is on screen: it is the costly half.
    panel_fade::showing(
        visible,
        visible && platform::on_active_space(&window),
        app.state::<Desktop>().panel_fade.is_hiding(),
    )
}
/// The notch needs to know: it does not open its quick look on hover while the panel is up.
pub(crate) fn announce_panel(app: &tauri::AppHandle, visible: bool) {
    #[cfg(windows)]
    windows_edge::panel(app, visible);
    #[cfg(not(windows))]
    let _ = app.emit_to("notch", "panel:visibility", json!({ "visible": visible }));
}
#[tauri::command]
pub(crate) fn panel_visible(app: tauri::AppHandle) -> bool {
    panel_showing(&app)
}
/// "mica" when the panel window has the system backdrop behind a transparent page, else "none".
#[tauri::command]
pub(crate) fn panel_backdrop() -> &'static str {
    if crate::platform::PANEL_MICA.load(std::sync::atomic::Ordering::Relaxed) { "mica" } else { "none" }
}
/// Set the panel's opacity, on the main thread, for generation `generation` only.
pub(crate) fn panel_alpha(window: &WebviewWindow, fade: &PanelFade, generation: u64, alpha: f64) {
    if !cfg!(target_os = "macos") {
        return;
    }
    let target = window.clone();
    let _ = window.run_on_main_thread(fade.guarded(generation, move || {
        platform::set_alpha_now(&target, alpha)
    }));
}
#[cfg(windows)]
#[derive(Default)]
pub(crate) struct Resident {
    pub(crate) creating: AtomicBool,
    pub(crate) reading_selection: AtomicBool,
    pub(crate) releasable: AtomicBool,
    pub(crate) show_titles: AtomicBool,
    pub(crate) focus_running: AtomicBool,
    pub(crate) tray_refresh: tokio::sync::Notify,
}

#[tauri::command]
pub(crate) fn panel_idle(window: WebviewWindow, desktop: State<'_, Desktop>, releasable: bool) {
    #[cfg(windows)]
    if window.label() == "panel" {
        desktop
            .resident
            .releasable
            .store(releasable, Ordering::SeqCst);
    }
    #[cfg(not(windows))]
    let _ = (window, desktop, releasable);
}

#[cfg(windows)]
pub(crate) fn create_panel(app: &tauri::AppHandle) -> Result<(), String> {
    let config = app
        .config()
        .app
        .windows
        .iter()
        .find(|window| window.label == "panel")
        .ok_or("Missing panel configuration")?;
    let panel = WebviewWindowBuilder::from_config(app, config)
        .and_then(|builder| builder.build())
        .map_err(|error| error.to_string())?;
    platform::glass(&panel)?;
    platform::panel_spaces(&panel)
}

#[cfg(windows)]
pub(crate) fn release_hidden_panel(app: tauri::AppHandle, generation: u64) {
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(20)).await;
        let fade = app.state::<Desktop>().panel_fade.clone();
        let handle = app.clone();
        let _ = app.run_on_main_thread(fade.guarded(generation, move || {
            let desktop = handle.state::<Desktop>();
            let Some(panel) = handle.get_webview_window("panel") else {
                return;
            };
            if !desktop.resident.releasable.load(Ordering::SeqCst)
                || panel.is_visible().ok() != Some(false)
            {
                return;
            }
            {
                let mut routing = desktop.routing.lock().unwrap();
                if !routing.ready || routing.pending.is_some() {
                    return;
                }
                routing.ready = false;
            }
            if panel.destroy().is_ok() {
                desktop.resident.releasable.store(false, Ordering::SeqCst);
                *desktop.fitted_panel.lock().unwrap() = None;
            } else {
                desktop.routing.lock().unwrap().ready = true;
            }
        }));
    });
}

pub(crate) fn show_focused_panel(window: &WebviewWindow) -> Result<(), String> {
    platform::allow_activation(window)?;
    window
        .set_focusable(true)
        .map_err(|error| error.to_string())?;
    window.show().map_err(|error| error.to_string())?;
    window.set_focus().map_err(|error| error.to_string())?;
    window
        .as_ref()
        .set_focus()
        .map_err(|error| error.to_string())
}

pub(crate) fn panel_present(
    app: tauri::AppHandle,
    desktop: State<'_, Desktop>,
    focus_input: bool,
) -> Result<(), String> {
    let _ = app.emit_to("notch", "notch:collapse", ());
    #[cfg(windows)]
    if desktop.resident.creating.load(Ordering::SeqCst) || app.get_webview_window("panel").is_none()
    {
        if !desktop.resident.creating.swap(true, Ordering::SeqCst) {
            tauri::async_runtime::spawn_blocking(move || {
                let desktop = app.state::<Desktop>();
                let result = create_panel(&app);
                desktop.resident.creating.store(false, Ordering::SeqCst);
                if let Err(error) = result.and_then(|_| panel_present(app.clone(), desktop, true)) {
                    eprintln!("Cannot open TodoCue: {error}");
                }
            });
        }
        return Ok(());
    }
    let window = app.get_webview_window("panel").ok_or("Panel unavailable")?;
    let fade = desktop.panel_fade.clone();
    // Showing cancels a fade-out that is still running.
    let (generation, fading_out) = fade.present();
    // A panel ordered in on another Space is not up for the person looking at this one.
    let was_visible =
        window.is_visible().unwrap_or(false) && platform::on_active_space(&window);
    let reduced = platform::reduce_motion();
    // A snapshot: fit_panel waits on the main thread, and nothing may hold the lock meanwhile.
    let settings = desktop.settings.lock().unwrap().clone();
    let shown = (|| -> Result<(), String> {
        if !was_visible {
            // Only a hidden panel is placed; an open one keeps wherever the user dragged it.
            fit_panel(&window, &settings, true)?;
            platform::follow_virtual_desktop(&window);
            if !reduced {
                panel_alpha(&window, &fade, generation, 0.0);
            }
        } else {
            // An unfinished fade in or out must not leave the window translucent.
            panel_alpha(&window, &fade, generation, 1.0);
        }
        if cfg!(windows) || focus_input {
            show_focused_panel(&window)
        } else {
            platform::show_without_activation(&window)
        }
    })();
    if let Err(error) = shown {
        // Never leave a window that is on screen invisible because a step failed.
        panel_alpha(&window, &fade, generation, 1.0);
        return Err(error);
    }
    if !was_visible || fading_out {
        announce_panel(&app, true);
        let _ = app.emit_to("panel", "panel:revealed", json!({ "replay": !was_visible && !reduced }));
    }
    if !was_visible && !reduced && cfg!(target_os = "macos") {
        let handle = app.clone();
        tauri::async_runtime::spawn(async move {
            let start = Instant::now();
            loop {
                if !fade.is_current(generation) {
                    return;
                }
                let progress = start.elapsed().as_secs_f64() / PANEL_FADE_IN.as_secs_f64();
                if let Some(window) = handle.get_webview_window("panel") {
                    panel_alpha(&window, &fade, generation, fade_alpha(true, progress));
                }
                if progress >= 1.0 {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(16)).await;
            }
        });
    }
    Ok(())
}
pub(crate) fn hide_panel(app: &tauri::AppHandle) {
    hide_panel_with_preview(app, false);
}

pub(crate) fn hide_panel_with_preview(app: &tauri::AppHandle, preview: bool) {
    let Some(window) = app.get_webview_window("panel") else {
        return;
    };
    let fade = app.state::<Desktop>().panel_fade.clone();
    if !window.is_visible().unwrap_or(false) {
        return;
    }
    let animated = cfg!(target_os = "macos") && !preview && !platform::reduce_motion();
    let Some(generation) = fade.start_hide(animated) else {
        return;
    };
    if !animated {
        if window.hide().is_err() {
            return;
        }
        announce_panel(app, false);
        #[cfg(windows)]
        {
            release_hidden_panel(app.clone(), generation);
            if preview {
                windows_edge::preview(app);
            }
        }
        return;
    }
    announce_panel(app, false);
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let start = Instant::now();
        loop {
            if !fade.is_current(generation) {
                return;
            }
            let progress = start.elapsed().as_secs_f64() / PANEL_FADE_OUT.as_secs_f64();
            let Some(window) = handle.get_webview_window("panel") else {
                return;
            };
            if progress >= 1.0 {
                let target = window.clone();
                let _ = window.run_on_main_thread(fade.guarded_finish_hide(generation, move || {
                    let _ = target.hide();
                    platform::set_alpha_now(&target, 1.0);
                }));
                return;
            }
            panel_alpha(&window, &fade, generation, fade_alpha(false, progress));
            tokio::time::sleep(Duration::from_millis(16)).await;
        }
    });
}
pub(crate) fn panel_toggle(app: &tauri::AppHandle) {
    if panel_showing(app) {
        hide_panel(app);
    } else {
        let _ = panel_present(app.clone(), app.state::<Desktop>(), cfg!(windows));
    }
}
#[tauri::command]
pub(crate) fn panel_hide(window: WebviewWindow, automatic: bool) -> Result<(), String> {
    #[cfg(windows)]
    if automatic && (window.label() != "panel" || !platform::panel_lost_focus(&window)?) {
        return Ok(());
    }
    #[cfg(not(windows))]
    let _ = automatic;
    hide_panel(window.app_handle());
    Ok(())
}
#[tauri::command]
pub(crate) fn preview_edge(window: tauri::WebviewWindow) -> Result<(), String> {
    if window.label() != "panel" || !cfg!(windows) {
        return Err("Edge preview unavailable".into());
    }
    if !window
        .state::<Desktop>()
        .settings
        .lock()
        .unwrap()
        .notch_enabled
    {
        return Err("Edge bar disabled".into());
    }
    hide_panel_with_preview(window.app_handle(), true);
    Ok(())
}
#[tauri::command]
pub(crate) fn panel_focus(app: tauri::AppHandle) -> Result<(), String> {
    let window = app.get_webview_window("panel").ok_or("Panel unavailable")?;
    platform::allow_activation(&window)?;
    window.set_focusable(true).map_err(|e| e.to_string())?;
    window.set_focus().map_err(|e| e.to_string())?;
    window.as_ref().set_focus().map_err(|e| e.to_string())
}
#[tauri::command]
pub(crate) fn panel_drag(window: WebviewWindow) -> Result<(), String> {
    platform::allow_activation(&window)?;
    window.set_focusable(true).map_err(|e| e.to_string())?;
    window.start_dragging().map_err(|e| e.to_string())
}
#[tauri::command]
pub(crate) fn panel_resize_macos(
    window: WebviewWindow,
    direction: String,
    width: f64,
    height: f64,
    delta: f64,
) -> Result<(), String> {
    if window.label() != "panel"
        || !["West", "South"].contains(&direction.as_str())
        || !width.is_finite()
        || !height.is_finite()
        || !delta.is_finite()
    {
        return Err("Invalid panel resize request".into());
    }
    #[cfg(target_os = "macos")]
    {
        let scale = window.scale_factor().map_err(|e| e.to_string())?;
        let monitor = window
            .current_monitor()
            .map_err(|e| e.to_string())?
            .ok_or("No panel monitor")?;
        let area = monitor.work_area();
        let origin = window.outer_position().map_err(|e| e.to_string())?;
        let size = window.outer_size().map_err(|e| e.to_string())?;
        let frame = panel_geometry::resize(
            direction == "West",
            (
                origin.x as f64,
                origin.y as f64,
                size.width as f64,
                size.height as f64,
            ),
            (
                area.position.x as f64,
                area.position.y as f64,
                area.size.width as f64,
                area.size.height as f64,
            ),
            scale,
            if direction == "West" {
                width - delta
            } else {
                height + delta
            },
        );
        window
            .set_size(tauri::LogicalSize::new(frame.2 / scale, frame.3 / scale))
            .map_err(|e| e.to_string())?;
        window
            .set_position(tauri::PhysicalPosition::new(
                frame.0.round() as i32,
                frame.1.round() as i32,
            ))
            .map_err(|e| e.to_string())?;
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    Err("macOS resize bridge unavailable on this platform".into())
}
