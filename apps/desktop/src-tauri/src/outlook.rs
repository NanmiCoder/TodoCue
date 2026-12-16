use tauri::WebviewWindow;
use tauri_plugin_dialog::DialogExt;

#[tauri::command]
pub async fn save_outlook_calendar(
    window: WebviewWindow,
    contents: String,
) -> Result<bool, String> {
    if window.label() != "panel"
        || contents.len() > 4 * 1024 * 1024
        || !contents.starts_with("BEGIN:VCALENDAR\r\nVERSION:2.0\r\n")
        || !contents.ends_with("\r\nEND:VCALENDAR\r\n")
        || contents.contains('\0')
    {
        return Err("Invalid calendar export".into());
    }
    let chosen = tauri::async_runtime::spawn_blocking(move || {
        window
            .dialog()
            .file()
            .set_parent(&window)
            .set_file_name("TodoCue.ics")
            .add_filter("iCalendar", &["ics"])
            .blocking_save_file()
    })
    .await
    .map_err(|error| error.to_string())?;
    let Some(chosen) = chosen else {
        return Ok(false);
    };
    let path = chosen.into_path().map_err(|error| error.to_string())?;
    if !path.is_absolute()
        || !path
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("ics"))
        || path
            .file_name()
            .is_some_and(|name| name.to_string_lossy().contains(':'))
    {
        return Err("Choose an .ics file".into());
    }
    match tokio::fs::symlink_metadata(&path).await {
        Ok(metadata) if metadata.is_file() => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        _ => return Err("Choose a regular calendar file".into()),
    }
    tokio::fs::write(path, contents)
        .await
        .map_err(|error| error.to_string())?;
    Ok(true)
}
