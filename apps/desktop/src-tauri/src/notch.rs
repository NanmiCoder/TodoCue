//! The notch window: its shared state and keyboard latch, presenting and animating it, placing it
//! on the chosen screen (and in a menu bar without a camera housing), and the host loop that
//! keeps it there.

use crate::*;

#[derive(Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct NotchState {
    pub(crate) width: f64,
    pub(crate) height: f64,
    pub(crate) pinned: bool,
    pub(crate) expanded: bool,
    pub(crate) stack: bool,
    pub(crate) reduced_motion: bool,
    /// The renderer asks for the keyboard: the input field or the notch band was clicked. Clicks on
    /// card buttons never do, so they do not pull the keyboard away from the user's application.
    pub(crate) focus: bool,
    /// Host-side latch: the keyboard was granted and the quick look is still open.
    #[serde(skip)]
    pub(crate) keyboard: bool,
}
/// The keyboard is granted on request and kept until the quick look closes.
pub(crate) fn latch_keyboard(previous: bool, state: &NotchState) -> bool {
    state.expanded && (previous || state.focus)
}
/// One `notch_present` call takes its turn: it reads what the last call left, works out the
/// keyboard latch from it and stores its own state, all under one lock. Two calls that overlap
/// (the renderer measures more than once) can then never both start from the same "previous" and
/// let the later writer take back a grant the other made. Nothing slow runs under the lock.
pub(crate) fn take_turn(shared: &Mutex<NotchState>, mut incoming: NotchState) -> (NotchState, NotchState) {
    let mut stored = shared.lock().unwrap();
    let previous = stored.clone();
    incoming.keyboard = latch_keyboard(previous.keyboard, &incoming);
    *stored = incoming.clone();
    (previous, incoming)
}
/// The notch was taken away (switched off, or quiet because of a fullscreen app): the quick look
/// is gone and with it the keyboard, so coming back starts from a clean slate.
pub(crate) fn release_turn(shared: &Mutex<NotchState>) {
    let mut stored = shared.lock().unwrap();
    stored.keyboard = false;
    stored.expanded = false;
}
#[derive(Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NotchMetrics {
    pub(crate) band_height: f64,
    pub(crate) compact_width: f64,
    pub(crate) housing_width: f64,
}

/// Where the band sits in a display's menu bar (its left edge in points, `None`: below the menu
/// bar). Found while the band is collapsed and kept while it is open, so the card never leaves
/// the band it grew from.
pub(crate) struct MenuSlot {
    pub(crate) display: String,
    pub(crate) left: Option<f64>,
}

pub(crate) fn notch_outside(app: &tauri::AppHandle) {
    if app
        .try_state::<Desktop>()
        .is_some_and(|desktop| desktop.notch.lock().unwrap().expanded)
    {
        let _ = app.emit_to("notch", "notch:outside", ());
    }
}

#[tauri::command]
pub(crate) fn notch_available(app: tauri::AppHandle, desktop: State<'_, Desktop>) -> bool {
    let settings = desktop.settings.lock().unwrap().clone();
    settings.notch_enabled
        && app
            .get_webview_window("notch")
            .is_some_and(|window| !(settings.quiet_fullscreen && platform::fullscreen(&window)))
}
#[tauri::command]
pub(crate) async fn notch_present(
    app: tauri::AppHandle,
    desktop: State<'_, Desktop>,
    mut state: NotchState,
) -> Result<bool, String> {
    if !state.width.is_finite() || !state.height.is_finite() {
        return Err("Invalid notch size".into());
    }
    state.width = state.width.clamp(88.0, 560.0);
    state.height = state.height.clamp(
        if cfg!(target_os = "macos") {
            18.0
        } else {
            24.0
        },
        560.0,
    );
    let window = app.get_webview_window("notch").ok_or("Notch unavailable")?;
    let settings = desktop.settings.lock().unwrap().clone();
    if !settings.notch_enabled || (settings.quiet_fullscreen && platform::fullscreen(&window)) {
        release_turn(&desktop.notch);
        let _ = window.set_focusable(false);
        window.hide().map_err(|e| e.to_string())?;
        return Ok(false);
    }
    let (previous, state) = take_turn(&desktop.notch, state);
    let release_keyboard = cfg!(target_os = "macos")
        && !state.expanded
        && previous.expanded
        && window.is_focused().unwrap_or(false);
    // Focusable only once the keyboard was asked for: hovering, and clicking card buttons, leave
    // the user's own application in front.
    window
        .set_focusable(state.keyboard)
        .map_err(|e| e.to_string())?;
    if release_keyboard {
        platform::release_notch_keyboard(&window)?;
    } else {
        window.show().map_err(|e| e.to_string())?;
    }
    // On Windows clear NOACTIVATE before requesting focus. Hover alone never activates.
    let current_size = window
        .inner_size()
        .map_err(|e| e.to_string())?
        .to_logical::<f64>(window.scale_factor().map_err(|e| e.to_string())?);
    platform::configure(
        &window,
        state.keyboard,
        current_size.width,
        current_size.height,
    )?;
    if state.keyboard && !previous.keyboard {
        window.set_focus().map_err(|e| e.to_string())?;
        // The native key window and the renderer's first responder are separate on macOS.
        window.as_ref().set_focus().map_err(|e| e.to_string())?;
    }
    let changed = previous.width != state.width || previous.height != state.height;
    if changed {
        let generation = desktop.notch_animation.fetch_add(1, Ordering::SeqCst) + 1;
        let size = window
            .inner_size()
            .map_err(|e| e.to_string())?
            .to_logical::<f64>(window.scale_factor().map_err(|e| e.to_string())?);
        let start = Instant::now();
        loop {
            if desktop.notch_animation.load(Ordering::SeqCst) != generation {
                return Ok(false);
            }
            let elapsed = start.elapsed().as_secs_f64();
            let finished = state.reduced_motion || release_keyboard || elapsed >= 0.36;
            let progress = if finished {
                1.0
            } else {
                shell_progress(elapsed)
            };
            let width = size.width + (state.width - size.width) * progress;
            let height = size.height + (state.height - size.height) * progress;
            window
                .set_size(tauri::LogicalSize::new(width, height))
                .map_err(|e| e.to_string())?;
            let interactive = desktop.notch.lock().unwrap().keyboard;
            platform::configure(&window, interactive, width, height)?;
            // One frame that cannot read the screens (they are being reconfigured) must not end
            // the animation and strand the window mid-way; the next frame or the host loop (which retries while the read is stale) places it again.
            let _ = position_notch(&window);
            if finished {
                break;
            }
            tokio::time::sleep(Duration::from_millis(16)).await;
        }
    } else {
        // A second renderer measurement shares the in-flight animation instead of restarting it.
        for _ in 0..24 {
            let target = desktop.notch.lock().unwrap().clone();
            if target.width != state.width || target.height != state.height {
                return Ok(false);
            }
            let size = window
                .inner_size()
                .map_err(|e| e.to_string())?
                .to_logical::<f64>(window.scale_factor().map_err(|e| e.to_string())?);
            if (size.width - state.width).abs() <= 1.0 && (size.height - state.height).abs() <= 1.0
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(16)).await;
        }
    }
    let size = window
        .inner_size()
        .map_err(|e| e.to_string())?
        .to_logical::<f64>(window.scale_factor().map_err(|e| e.to_string())?);
    platform::configure(
        &window,
        desktop.notch.lock().unwrap().keyboard,
        size.width,
        size.height,
    )?;
    if release_keyboard {
        window.show().map_err(|e| e.to_string())?;
    }
    Ok(window.is_visible().unwrap_or(false)
        && size.width >= state.width - 1.0
        && size.height >= state.height - 1.0)
}
pub(crate) fn shell_progress(seconds: f64) -> f64 {
    let frequency = 2.0 * std::f64::consts::PI / 0.32;
    let damping = 0.86_f64;
    let residual = (1.0 - damping * damping).sqrt();
    1.0 - (-damping * frequency * seconds).exp()
        * ((frequency * residual * seconds).cos()
            + damping / residual * (frequency * residual * seconds).sin())
}
pub(crate) fn target_display(window: &WebviewWindow) -> Result<Option<notch_display::Display>, String> {
    let displays = notch_display::list(window)?;
    let settings = window.state::<Desktop>().settings.lock().unwrap().clone();
    let current = window.current_monitor().map_err(|e| e.to_string())?;
    let current_index = displays.iter().position(|d| current.as_ref().is_some_and(|m| m.position() == d.monitor.position()));
    let ids = displays.iter().map(|d| d.id.as_str()).collect::<Vec<_>>();
    let index = notch_display::selected_index(&ids, settings.notch_display.as_ref().map(|d| d.id.as_str()),
        current_index, displays.iter().position(|d| d.primary));
    Ok(index.map(|i| displays[i].clone()))
}

/// Whether the band sits in this screen's menu bar: the top band on a screen without a camera
/// housing, while its menu bar is visible.
pub(crate) fn in_menu_bar(display: &notch_display::Display, placement: &notch_display::Placement) -> bool {
    *placement == notch_display::Placement::Top
        && display.camera_height <= 0.0
        && display.menu_height >= notch_geometry::MIN_MENU_HEIGHT
}

/// Look at the menu bar icons on `display` and find the band's left edge, staying at `current`
/// while that still fits.
pub(crate) fn find_menu_slot(display: &notch_display::Display, placement: &notch_display::Placement, current: Option<f64>) -> Option<f64> {
    let scale = display.monitor.scale_factor();
    let screen = notch_geometry::Frame {
        x: display.monitor.position().x as f64 / scale,
        y: display.monitor.position().y as f64 / scale,
        width: display.monitor.size().width as f64 / scale,
        height: display.monitor.size().height as f64 / scale,
    };
    let width = notch_geometry::compact_width(display.camera_width, placement);
    platform::status_bar_windows()
        .and_then(|icons| notch_geometry::menu_bar_slot(screen, display.menu_height, &icons, width, current))
}

/// The band's center in points in the menu bar of `display`, or `None` to place it below the
/// menu bar. Uses the stored place; only a display without one is looked at here.
pub(crate) fn menu_bar_center(window: &WebviewWindow, display: &notch_display::Display) -> Option<f64> {
    let desktop = window.state::<Desktop>();
    let placement = desktop.settings.lock().unwrap().notch_placement.clone();
    if !in_menu_bar(display, &placement) {
        return None;
    }
    let mut stored = desktop.menu_slot.lock().unwrap();
    let left = match stored.as_ref().filter(|slot| slot.display == display.id) {
        Some(slot) => slot.left,
        None => {
            let left = find_menu_slot(display, &placement, None);
            *stored = Some(MenuSlot { display: display.id.clone(), left });
            left
        }
    };
    let width = notch_geometry::compact_width(display.camera_width, &placement);
    left.map(|left| left + width / 2.0)
}

/// Menu bar icons come and go: look for the collapsed band's place again. True when it moved.
#[cfg(not(windows))]
pub(crate) fn refresh_menu_slot(window: &WebviewWindow) -> bool {
    let Ok(Some(display)) = target_display(window) else {
        return false;
    };
    let desktop = window.state::<Desktop>();
    let placement = desktop.settings.lock().unwrap().notch_placement.clone();
    let mut stored = desktop.menu_slot.lock().unwrap();
    if !in_menu_bar(&display, &placement) {
        *stored = None;
        return false;
    }
    let previous = stored.as_ref().filter(|slot| slot.display == display.id).map(|slot| slot.left);
    let left = find_menu_slot(&display, &placement, previous.flatten());
    *stored = Some(MenuSlot { display: display.id.clone(), left });
    previous != Some(left)
}

pub(crate) fn position_notch_on(window: &WebviewWindow, display: &notch_display::Display) -> Result<(), String> {
    let monitor = &display.monitor;
    let scale = monitor.scale_factor();
    let settings = window.state::<Desktop>().settings.lock().unwrap().clone();
    // Read logical size on the source screen, then convert using the destination scale.
    let size = window.outer_size().map_err(|e| e.to_string())?
        .to_logical::<f64>(window.scale_factor().map_err(|e| e.to_string())?);
    let work = monitor.work_area();
    let area = notch_geometry::safe_work_area(monitor.position().y as f64, notch_geometry::Frame {
        x: work.position.x as f64, y: work.position.y as f64,
        width: work.size.width as f64, height: work.size.height as f64,
    }, display.safe_top, scale);
    let screen = notch_geometry::Frame {
        x: monitor.position().x as f64, y: monitor.position().y as f64,
        width: monitor.size().width as f64, height: monitor.size().height as f64,
    };
    let area = if settings.notch_placement == notch_display::Placement::Top {
        notch_geometry::camera_work_area(screen, area, display.camera_height)
    } else { area };
    let (x, y) = match menu_bar_center(window, display) {
        Some(center) => notch_geometry::menu_bar_layout(screen, center * scale, size.width * scale),
        None => notch_geometry::dock_layout(area, size.width * scale, size.height * scale, &settings.notch_placement),
    };
    // Tao converts physical positions with the *source* window scale on macOS. Use global
    // points explicitly when crossing displays, or a 1x/2x pair lands on the wrong screen.
    #[cfg(target_os = "macos")]
    let position = tauri::Position::Logical(tauri::LogicalPosition::new(x as f64 / scale, y as f64 / scale));
    #[cfg(not(target_os = "macos"))]
    let position = tauri::Position::Physical(tauri::PhysicalPosition::new(x, y));
    window.set_position(position).map_err(|e| e.to_string())
}

pub(crate) fn position_notch(window: &WebviewWindow) -> Result<(), String> {
    if let Some(display) = target_display(window)? {
        position_notch_on(window, &display)?;
    }
    Ok(())
}

#[tauri::command]
pub(crate) fn notch_displays(window: WebviewWindow) -> Result<Vec<notch_display::Display>, String> {
    notch_display::list(&window)
}

#[tauri::command]
pub(crate) fn notch_metrics(window: WebviewWindow) -> Result<NotchMetrics, String> {
    if cfg!(windows) {
        return Ok(NotchMetrics {
            band_height: 26.0,
            compact_width: 88.0,
            housing_width: 0.0,
        });
    }
    let (camera_width, camera_height, menu_height) = target_display(&window)?
        .map_or((0.0, 0.0, 0.0), |display| (display.camera_width, display.camera_height, display.menu_height));
    let placement = window.state::<Desktop>().settings.lock().unwrap().notch_placement.clone();
    Ok(NotchMetrics {
        band_height: notch_geometry::band_height(camera_height, menu_height, &placement),
        compact_width: notch_geometry::compact_width(camera_width, &placement),
        housing_width: notch_geometry::housing_width(camera_width, &placement),
    })
}

#[cfg(not(windows))]
pub(crate) fn start_notch(
    app: &tauri::AppHandle,
    settings: &Settings,
) -> Result<(), Box<dyn std::error::Error>> {
    let notch = WebviewWindowBuilder::new(
        app,
        "notch",
        WebviewUrl::App("index.html?surface=notch".into()),
    )
    .title("TodoCue Notch")
    .inner_size(notch_geometry::DEFAULT_NOTCH_WIDTH, 32.0)
    .decorations(false)
    .transparent(true)
    .always_on_top(true)
    .skip_taskbar(true)
    .shadow(false)
    .focused(false)
    .focusable(false)
    .accept_first_mouse(true)
    .visible(false)
    .build()?;
    platform::notch_level(&notch).map_err(std::io::Error::other)?;
    let metrics = notch_metrics(notch.clone()).map_err(std::io::Error::other)?;
    notch.set_size(tauri::LogicalSize::new(
        metrics.compact_width,
        metrics.band_height,
    ))?;
    position_notch(&notch).map_err(std::io::Error::other)?;
    platform::configure(&notch, false, metrics.compact_width, metrics.band_height)
        .map_err(std::io::Error::other)?;
    if settings.notch_enabled
        && !(cfg!(windows) && settings.quiet_fullscreen && platform::fullscreen(&notch))
    {
        notch.show()?;
    }
    platform::monitor_notch_clicks(app).map_err(std::io::Error::other)?;
    let handle = app.clone();
    // Native pointer polling keeps screen-following independent of WebView focus.
    std::thread::spawn(move || {
        let mut other_since: Option<Instant> = None;
        let mut layout = String::new();
        let mut band_height = 0.0;
        let mut last_metrics = None;
        // The host reports whether the pointer is on the notch, as a fallback for a
        // WebView that gets no mouse events while the app is inactive. Switch it off with
        // TODOCUE_NOTCH_POINTER=0; the renderer then relies on DOM hover alone.
        let report_pointer = std::env::var("TODOCUE_NOTCH_POINTER").map_or(true, |v| v != "0");
        let mut pointer_inside: Option<bool> = None;
        let mut tick = 0_u32;
        let mut fullscreen_now = false;
        let mut cached_monitors = Vec::new();
        loop {
            std::thread::sleep(Duration::from_millis(100));
            tick = tick.wrapping_add(1);
            let Some(window) = handle.get_webview_window("notch") else {
                break;
            };
            let desktop = handle.state::<Desktop>();
            let state = desktop.notch.lock().unwrap().clone();
            let settings = desktop.settings.lock().unwrap().clone();
            let mut layout_changed = false;
            if !cfg!(windows) || tick % 15 == 1 || cached_monitors.is_empty() {
                if let Ok(metrics) = notch_metrics(window.clone()) {
                    if last_metrics.as_ref() != Some(&metrics) {
                        band_height = metrics.band_height;
                        last_metrics = Some(metrics.clone());
                        let _ = handle.emit_to("notch", "notch:metrics", metrics);
                    }
                }
                let Ok(monitors) = window.available_monitors() else {
                    continue;
                };
                cached_monitors = monitors;
                let current_layout = format!(
                    "{:?}:{:?}:{:?}",
                    cached_monitors, settings.notch_display, settings.notch_placement
                );
                layout_changed = current_layout != layout;
                if layout_changed {
                    let width = if state.expanded || state.stack {
                        state.width.max(128.0)
                    } else {
                        last_metrics
                            .as_ref()
                            .map_or(notch_geometry::DEFAULT_NOTCH_WIDTH, |metrics| {
                                metrics.compact_width
                            })
                    };
                    let height = if state.expanded || state.stack {
                        state.height.max(band_height)
                    } else {
                        band_height.max(18.0)
                    };
                    let _ = window.set_size(tauri::LogicalSize::new(width, height));
                    let _ = platform::configure(&window, state.keyboard, width, height);
                    // Screens moved or the setting changed: a stored menu bar place is stale.
                    *desktop.menu_slot.lock().unwrap() = None;
                    // A placement made from a cached screen read is provisional: keep trying.
                    if position_notch(&window).is_ok() && !platform::display_details_stale() {
                        layout = current_layout;
                    }
                    if let Some(panel) = handle.get_webview_window("panel") {
                        if panel.is_visible().unwrap_or(false) {
                            let _ = fit_panel(&panel, &settings, false);
                        }
                    }
                }
            }
            // Fullscreen detection reads the window list: twice a second is plenty.
            if tick % 5 == 1 || layout_changed {
                fullscreen_now = settings.quiet_fullscreen && platform::fullscreen(&window);
            }
            let should_show = settings.notch_enabled && !fullscreen_now;
            if window.is_visible().ok() != Some(should_show) {
                if should_show {
                    let _ = window.show();
                } else {
                    release_turn(&desktop.notch);
                    let _ = window.set_focusable(false);
                    let _ = window.hide();
                }
            }
            // Panel layout must recover even when the optional notch is hidden.
            if !should_show {
                pointer_inside = None;
            }
            if !settings.notch_enabled {
                continue;
            }
            // Menu bar icons that come, go or change width move the collapsed band: twice a
            // second, and on every tick for a moment after TodoCue's own icon changed.
            // Only a band that has finished shrinking moves, so a closing card never hops.
            let quick = desktop.menu_refresh.load(Ordering::SeqCst) > 0;
            let at_rest = !cfg!(windows)
                && last_metrics.as_ref().is_none_or(|metrics| {
                    window
                        .inner_size()
                        .ok()
                        .zip(window.scale_factor().ok())
                        .is_some_and(|(size, scale)| {
                            let size = size.to_logical::<f64>(scale);
                            (size.width - metrics.compact_width).abs() <= 1.0
                                && (size.height - metrics.band_height).abs() <= 1.0
                        })
                });
            if should_show
                && at_rest
                && !(state.expanded || state.stack)
                && (tick % 5 == 1 || quick)
            {
                if quick {
                    desktop.menu_refresh.fetch_sub(1, Ordering::SeqCst);
                }
                if refresh_menu_slot(&window) {
                    let _ = position_notch(&window);
                }
            }
            if tick % 5 == 3 {
                platform::follow_virtual_desktop(&window);
            }
            let cursor_scale = pointer_scale(&window);
            if report_pointer && should_show {
                if let (Ok(cursor), Ok(origin), Ok(size), Ok(window_scale)) = (
                    window.cursor_position(),
                    window.outer_position(),
                    window.outer_size(),
                    window.scale_factor(),
                ) {
                    let inside = notch_geometry::pointer_in_window(
                        (cursor.x, cursor.y),
                        cursor_scale,
                        (origin.x as f64, origin.y as f64),
                        (size.width as f64, size.height as f64),
                        window_scale,
                        PER_SCREEN_SCALE,
                    );
                    if pointer_inside != Some(inside) {
                        pointer_inside = Some(inside);
                        let _ =
                            handle.emit_to("notch", "notch:pointer", json!({ "inside": inside }));
                    }
                }
            }
            if (state.expanded && should_show)
                || settings.notch_display.is_some()
                || cached_monitors.len() <= 1
            {
                other_since = None;
                continue;
            }
            let Ok(pointer) = window.cursor_position() else {
                continue;
            };
            let target = cached_monitors
                .iter()
                .find(|monitor| pointer_on_monitor(pointer, cursor_scale, monitor));
            if let Some(monitor) = target {
                if window
                    .current_monitor()
                    .ok()
                    .flatten()
                    .is_some_and(|current| current.position() == monitor.position())
                {
                    other_since = None;
                    continue;
                }
                if state.stack
                    && other_since.get_or_insert_with(Instant::now).elapsed()
                        < Duration::from_millis(1500)
                {
                    continue;
                }
                other_since = None;
                if let Ok(displays) = notch_display::list(&window) {
                    if let Some(display) = displays
                        .iter()
                        .find(|d| d.monitor.position() == monitor.position())
                    {
                        let _ = position_notch_on(&window, display);
                        // The new display may be in fullscreen; do not reuse the previous screen's result.
                        fullscreen_now = settings.quiet_fullscreen && platform::fullscreen(&window);
                        if fullscreen_now {
                            let _ = window.hide();
                        }
                    }
                }
            }
        }
    });
    Ok(())
}
