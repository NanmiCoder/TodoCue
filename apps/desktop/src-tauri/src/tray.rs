//! The tray / menu-bar item: its image and menu, the state the renderer pushes into it, and (on
//! Windows) the loop that reads the board for it and for the edge bar.

use crate::*;

pub(crate) const TRAY_ID: &str = "main";

/// The tray / menu-bar image: a black template on macOS (the system tints it), the signal orange
/// elsewhere so it reads on light and dark taskbars.
pub(crate) fn tray_image() -> tauri::image::Image<'static> {
    if cfg!(target_os = "macos") {
        tauri::image::Image::new_owned(tray_icon::mark_rgba(36, tray_icon::TEMPLATE_BLACK), 36, 36)
    } else {
        tauri::image::Image::new_owned(tray_icon::mark_rgba(64, tray_icon::ORANGE), 64, 64)
    }
}

pub(crate) fn tray_menu(
    app: &tauri::AppHandle,
    entries: &[host_tray::Entry],
) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
    let menu = Menu::new(app)?;
    for entry in entries {
        match entry {
            host_tray::Entry::Separator => menu.append(&PredefinedMenuItem::separator(app)?)?,
            host_tray::Entry::Item { id, label, enabled, checked: Some(checked) } => {
                menu.append(&CheckMenuItem::with_id(app, *id, label, *enabled, *checked, None::<&str>)?)?
            }
            host_tray::Entry::Item { id, label, enabled, checked: None } => {
                menu.append(&MenuItem::with_id(app, *id, label, *enabled, None::<&str>)?)?
            }
        }
    }
    Ok(menu)
}

/// Rebuild the tray menu, tooltip and (macOS) menu-bar number from the last pushed state.
pub(crate) fn refresh_tray(app: &tauri::AppHandle) {
    let Some(tray) = app.tray_by_id(TRAY_ID) else {
        return;
    };
    let desktop = app.state::<Desktop>();
    let state = desktop.tray.lock().unwrap().clone();
    #[cfg(windows)]
    let state = state.map(|mut entry| {
        if !desktop.resident.show_titles.load(Ordering::Acquire) {
            entry.next_title = None;
        }
        entry
    });
    let settings = desktop.settings.lock().unwrap().clone();
    let language = settings.language;
    // The saved language wins over the one in the last push, which can be a moment behind it.
    let state = state.map(|state| TrayState { language: language.clone(), ..state });
    let entries = match &state {
        Some(state) => host_tray::desktop_entries(
            state,
            app.autolaunch().is_enabled().unwrap_or(false),
            cfg!(windows).then_some(settings.notch_enabled),
        ),
        None => host_tray::startup_entries(&language),
    };
    if let Ok(menu) = tray_menu(app, &entries) {
        let _ = tray.set_menu(Some(menu));
    }
    if let Some(state) = &state {
        let _ = tray.set_tooltip(Some(host_tray::tooltip(state)));
        // Only macOS draws text beside the icon; Windows shows the count in the tooltip.
        #[cfg(target_os = "macos")]
        {
            let _ = tray.set_title(Some(host_tray::title(state)));
            // The icon's new width moves the icons beside the band once macOS lays them out again.
            desktop.menu_refresh.store(8, Ordering::SeqCst);
        }
    }
}

#[tauri::command]
pub(crate) fn tray_update(app: tauri::AppHandle, desktop: State<'_, Desktop>, state: TrayState) {
    #[cfg(windows)]
    let state = if desktop.resident.show_titles.load(Ordering::Acquire) {
        state
    } else {
        TrayState {
            next_title: None,
            ..state
        }
    };
    {
        let mut current = desktop.tray.lock().unwrap();
        if current.as_ref() == Some(&state) {
            return;
        }
        *current = Some(state);
    }
    refresh_tray(&app);
}

#[cfg(windows)]
pub(crate) async fn watch_tray(app: tauri::AppHandle, runtime: Arc<Runtime>) {
    use tauri::Listener;
    let session_started = windows_edge::now_ms();
    let desktop = app.state::<Desktop>();
    let pending = Arc::new(Mutex::new(None));
    let incoming = pending.clone();
    app.listen("runtime:event", move |event| {
        if let Ok(value) = serde_json::from_str::<Value>(event.payload()) {
            if value["type"] == "reminder.fired" {
                *incoming.lock().unwrap() = Some(value);
            }
        }
    });
    let mut failures = 0;
    let mut last_reminder = None;
    loop {
        let status = runtime.subscribe(app.clone()).await;
        let event = pending.lock().unwrap().take();
        let fresh = event.is_some();
        if fresh {
            last_reminder = event;
        }
        let mut state = TrayState::default();
        let mut snapshot = None;
        if status.online {
            let read = |path: &str| {
                runtime.request(Request {
                    method: "GET".into(),
                    path: path.to_owned(),
                    body: None,
                    idempotency_key: None,
                })
            };
            let (board, mode) = tokio::join!(read("/board"), read("/desktop/state"));
            if let Ok(board) = board {
                let board = &board["body"];
                state = host_tray::board_state(board);
                if let Ok(mode) = mode {
                    let focus = &mode["body"]["focus"];
                    desktop.resident.focus_running.store(
                        focus["paused"] == false && focus["autoPause"] == true,
                        Ordering::Release,
                    );
                    snapshot = windows_edge::read(
                        board,
                        &mode["body"],
                        last_reminder.as_ref(),
                        fresh,
                        session_started,
                    );
                }
            }
        }
        state.language = desktop.settings.lock().unwrap().language.clone();
        let retry = status.online && (!state.online || snapshot.is_none());
        if fresh && snapshot.is_none() {
            let mut waiting = pending.lock().unwrap();
            if waiting.is_none() {
                *waiting = last_reminder.take();
            }
        }
        let show_titles = snapshot.as_ref().is_some_and(|data| !data.privacy());
        desktop
            .resident
            .show_titles
            .store(show_titles, Ordering::Release);
        windows_edge::publish(&app, snapshot);
        tray_update(app.clone(), app.state::<Desktop>(), state);
        let changed = desktop.resident.tray_refresh.notified();
        if retry && failures < 3 {
            failures += 1;
            let delay = Duration::from_secs(3u64.pow(failures));
            if tokio::time::timeout(delay, changed).await.is_err() {
                continue;
            }
        } else {
            changed.await;
        };
        failures = 0;
        tokio::time::sleep(Duration::from_millis(180)).await;
    }
}

pub(crate) fn tray_menu_event(app: &tauri::AppHandle, id: &str) {
    match id {
        "open" => {
            let _ = panel_present(app.clone(), app.state::<Desktop>(), cfg!(windows));
        }
        "next" => {
            let next = app
                .state::<Desktop>()
                .tray
                .lock()
                .unwrap()
                .as_ref()
                .and_then(|state| state.next_id.clone());
            if let Some(id) = next {
                route_target(app, Target::Task(id));
            }
        }
        "new_task" => route_target(app, Target::NewTask),
        "new_periodic" => route_target(app, Target::NewPeriodic),
        "periodic" => route_target(app, Target::PeriodicList),
        "settings" => route_target(app, Target::Settings),
        "reconnect" => {
            #[cfg(windows)]
            {
                let handle = app.clone();
                tauri::async_runtime::spawn(async move {
                    let _ = commands::runtime_reconnect(handle.clone(), handle.state::<Arc<Runtime>>()).await;
                    handle.state::<Desktop>().resident.tray_refresh.notify_one();
                });
            }
            #[cfg(not(windows))]
            let _ = app.emit("tray:reconnect", ());
        }
        #[cfg(windows)]
        "edge_bar" => {
            let desktop = app.state::<Desktop>();
            let mut next = desktop.settings.lock().unwrap().clone();
            next.autostart = app.autolaunch().is_enabled().unwrap_or(next.autostart);
            next.notch_enabled = !next.notch_enabled;
            if let Err(error) = settings_save(app.clone(), desktop, next) {
                eprintln!("Could not switch desktop mode: {error}");
                refresh_tray(app);
            }
        }
        "login" => {
            let desktop = app.state::<Desktop>();
            let mut next = desktop.settings.lock().unwrap().clone();
            next.autostart = !app.autolaunch().is_enabled().unwrap_or(false);
            let _ = settings_save(app.clone(), desktop, next);
            refresh_tray(app);
        }
        "quit" => app.exit(0),
        _ => {}
    }
}

pub(crate) fn build_tray(app: &tauri::App, language: &str) -> tauri::Result<()> {
    let menu = tray_menu(app.handle(), &host_tray::startup_entries(language))?;
    let builder = tauri::tray::TrayIconBuilder::with_id(TRAY_ID)
        .icon(tray_image())
        .tooltip("TodoCue")
        .menu(&menu)
        .on_menu_event(|app, event| tray_menu_event(app, event.id.as_ref()));
    // macOS: the menu opens on a click and the icon is a template. Windows: the usual convention,
    // a left click toggles the panel and the menu belongs to the right button.
    #[cfg(target_os = "macos")]
    let builder = builder.icon_as_template(true).show_menu_on_left_click(true);
    #[cfg(not(target_os = "macos"))]
    let builder = {
        // A double-click delivers two releases; only the first toggles the panel.
        let gate = Mutex::new(host_tray::ClickGate::default());
        builder
            .show_menu_on_left_click(false)
            .on_tray_icon_event(move |tray, event| {
                if let tauri::tray::TrayIconEvent::Click {
                    button: tauri::tray::MouseButton::Left,
                    button_state: tauri::tray::MouseButtonState::Up,
                    ..
                } = event
                {
                    if gate.lock().unwrap().release(Instant::now()) {
                        panel_toggle(tray.app_handle());
                    }
                }
            })
    };
    builder.build(app)?;
    Ok(())
}
