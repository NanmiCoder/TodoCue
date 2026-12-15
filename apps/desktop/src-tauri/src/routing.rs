//! Where the host asks the panel to go: `todocue://` links, tray and notch requests, held until
//! the panel's WebView says it is ready.

use crate::*;

#[derive(Clone, Serialize, PartialEq, Debug)]
#[serde(tag = "kind", content = "id", rename_all = "snake_case")]
pub(crate) enum Target {
    #[cfg(windows)]
    Reschedule(String),
    #[cfg(windows)]
    Capture(String),
    Task(String),
    Periodic(String),
    NewTask,
    /// Open the task's edit form (the notch menu's "Edit…").
    TaskEdit(String),
    /// Ask to delete the task; the panel shows its confirmation first.
    TaskDelete(String),
    NewPeriodic,
    PeriodicList,
    Settings,
    Open,
}
#[derive(Default)]
pub(crate) struct Routing {
    pub(crate) ready: bool,
    pub(crate) pending: Option<Target>,
}

pub(crate) fn parse_target(argument: &str) -> Option<Target> {
    let url = url::Url::parse(argument).ok()?;
    if url.scheme() != "todocue"
        || !url.username().is_empty()
        || url.password().is_some()
        || windows_home::query_home(&url).is_err()
        || url.fragment().is_some()
    {
        return None;
    }
    if url.host_str()? == "open" && ["", "/"].contains(&url.path()) {
        return Some(Target::Open);
    }
    let id = url.path().strip_prefix('/')?;
    if id.is_empty()
        || id.len() > 128
        || !id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        return None;
    }
    match url.host_str()? {
        "task" => Some(Target::Task(id.into())),
        "periodic" => Some(Target::Periodic(id.into())),
        _ => None,
    }
}
pub(crate) fn route_target(app: &tauri::AppHandle, target: Target) {
    let focus_input = match &target {
        #[cfg(windows)]
        Target::Capture(_) | Target::Reschedule(_) => true,
        Target::NewTask
        | Target::NewPeriodic
        | Target::Settings
        | Target::TaskEdit(_)
        | Target::TaskDelete(_) => true,
        _ => false,
    };
    let desktop = app.state::<Desktop>();
    let mut routing = desktop.routing.lock().unwrap();
    if routing.ready {
        let _ = app.emit_to("panel", "route:reveal", target);
    } else {
        routing.pending = Some(target);
    }
    drop(routing);
    let _ = panel_present(app.clone(), desktop, focus_input);
}

#[tauri::command]
pub(crate) fn route_ready(window: WebviewWindow, desktop: State<'_, Desktop>) -> Option<Target> {
    if window.label() != "panel" {
        return None;
    }
    let mut routing = desktop.routing.lock().unwrap();
    routing.ready = true;
    routing.pending.take()
}
#[tauri::command]
pub(crate) fn panel_new_task(app: tauri::AppHandle) {
    route_target(&app, Target::NewTask);
}

/// What "reveal this task" asks the panel to do: show it, open its edit form, or ask to delete it.
pub(crate) fn reveal_target(id: &str, mode: Option<&str>) -> Result<Option<Target>, String> {
    if !export::valid_id(id) {
        return Err("Invalid task id".into());
    }
    match mode {
        None => Ok(None),
        Some("edit") => Ok(Some(Target::TaskEdit(id.into()))),
        Some("delete") => Ok(Some(Target::TaskDelete(id.into()))),
        Some(_) => Err("Invalid reveal mode".into()),
    }
}
#[tauri::command]
pub(crate) fn reveal_task(
    app: tauri::AppHandle,
    desktop: State<'_, Desktop>,
    id: String,
    mode: Option<String>,
) -> Result<(), String> {
    if let Some(target) = reveal_target(&id, mode.as_deref())? {
        // Routed like a link: held until the panel is ready, then opened with the keyboard.
        route_target(&app, target);
        return Ok(());
    }
    panel_show(app.clone(), desktop)?;
    app.emit_to("panel", "task:reveal", id)
        .map_err(|e| e.to_string())
}
