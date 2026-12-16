//! Command registration, and the commands that belong to no window: the runtime proxy, Apple
//! sync, files and quitting.

use crate::*;

#[tauri::command]
pub(crate) async fn runtime_request(
    runtime: State<'_, Arc<Runtime>>,
    input: Request,
) -> Result<Value, String> {
    runtime.request(input).await
}
#[tauri::command]
pub(crate) async fn runtime_subscribe(
    app: tauri::AppHandle,
    runtime: State<'_, Arc<Runtime>>,
) -> Result<Status, String> {
    Ok(runtime.inner().subscribe(app).await)
}
#[tauri::command]
pub(crate) async fn runtime_reconnect(
    app: tauri::AppHandle,
    runtime: State<'_, Arc<Runtime>>,
) -> Result<(), String> {
    let resources = app.path().resource_dir().map_err(|error| error.to_string())?;
    runtime.ensure_started(&app, resources).await
}
/// Apple Calendar / Reminders sync: `{ available, running, status }` (see `apple_sync.rs`).
#[tauri::command]
pub(crate) fn apple_sync_status(sync: State<'_, Arc<AppleSync>>) -> Value {
    sync.snapshot()
}
#[tauri::command]
pub(crate) async fn apple_sync_command(
    sync: State<'_, Arc<AppleSync>>,
    command: Value,
) -> Result<Value, String> {
    let message = sync.command(&command).await?;
    Ok(json!({ "message": message }))
}

/// Open the data folder in the file manager. The folder is the one this app is running on; the
/// renderer cannot name a path.
#[tauri::command]
pub(crate) fn open_data_dir(desktop: State<'_, Desktop>) -> Result<(), String> {
    export::open_directory(&desktop.home)
}
/// Save an attachment where the person chooses. The host fetches it from the runtime itself, so
/// the bytes never travel through the renderer, then shows the system save dialog, writes the file
/// and reveals it. `None` means the dialog was cancelled.
#[tauri::command]
pub(crate) async fn save_file(
    app: tauri::AppHandle,
    runtime: State<'_, Arc<Runtime>>,
    task_id: String,
    attachment_id: String,
) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    if !export::valid_id(&task_id) || !export::valid_id(&attachment_id) {
        return Err("Invalid attachment".into());
    }
    let response = runtime
        .request(Request {
            method: "GET".into(),
            path: format!("/tasks/{task_id}/attachments/{attachment_id}"),
            body: None,
            idempotency_key: None,
        })
        .await?;
    let (name, bytes) = export::decode_attachment(&response)?;
    let dialog_app = app.clone();
    let chosen = tauri::async_runtime::spawn_blocking(move || {
        let mut dialog = dialog_app.dialog().file().set_file_name(name);
        if let Some(window) = dialog_app.get_webview_window("panel") {
            dialog = dialog.set_parent(&window);
        }
        dialog.blocking_save_file()
    })
    .await
    .map_err(|e| e.to_string())?;
    let Some(chosen) = chosen else {
        return Ok(None);
    };
    let path = chosen.into_path().map_err(|e| e.to_string())?;
    tokio::fs::write(&path, bytes).await.map_err(|e| e.to_string())?;
    export::reveal(&path);
    Ok(Some(path.to_string_lossy().into_owned()))
}

/// The panel's own "Quit TodoCue" entry. The background runtime keeps delivering reminders.
#[tauri::command]
pub(crate) fn app_quit(app: tauri::AppHandle) {
    app.exit(0);
}

/// Save the export in the system Downloads folder and show it in the file manager.
#[tauri::command]
pub(crate) async fn export_json(
    app: tauri::AppHandle,
    name: String,
    contents: String,
) -> Result<String, String> {
    let directory = app
        .path()
        .download_dir()
        .or_else(|_| app.path().home_dir().map(|home| home.join("Downloads")))
        .map_err(|e| e.to_string())?;
    // Written off the main thread: an export can be large.
    let path = export::save_async(directory, name, contents).await?;
    export::reveal(&path);
    Ok(path.to_string_lossy().into_owned())
}

/// Every command the WebViews may invoke. The names are the functions' own (see `bridge.ts`).
pub(crate) fn invoke_handler() -> impl Fn(tauri::ipc::Invoke<tauri::Wry>) -> bool + Send + Sync + 'static {
    tauri::generate_handler![
        super::commands::runtime_request,
        super::workflow::open_workflow_target,
        super::updates::check_for_updates,
        super::updates::open_release_page,
        super::outlook::save_outlook_calendar,
        super::commands::runtime_subscribe,
        super::commands::runtime_reconnect,
        super::commands::apple_sync_status,
        super::commands::apple_sync_command,
        super::settings::settings_load,
        super::settings::settings_save,
        super::panel::panel_show,
        super::panel::panel_idle,
        super::panel::panel_focus,
        super::panel::panel_hide,
        super::panel::preview_edge,
        super::panel::panel_drag,
        super::panel::panel_resize_macos,
        super::routing::reveal_task,
        super::notch::notch_present,
        super::notch::notch_available,
        super::notch::notch_metrics,
        super::notch::notch_displays,
        super::routing::route_ready,
        super::routing::panel_new_task,
        super::panel::panel_visible,
        super::panel::panel_backdrop,
        super::capture::capture_hide,
        super::capture::capture_resize,
        super::capture::capture_clipboard,
        super::tray::tray_update,
        super::commands::app_quit,
        super::commands::export_json,
        super::commands::open_data_dir,
        super::commands::save_file,
    ]
}
