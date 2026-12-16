//! The quick-capture bar: a small one-line window that a global shortcut opens over whatever the
//! person is doing. Enter saves and hides it; Esc or clicking elsewhere hides it. Hiding gives
//! focus back to the app that had it, so capture never costs a context switch.

use tauri::{Emitter, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

pub(crate) const LABEL: &str = "capture";
const WIDTH: f64 = 560.;
const HEIGHT: f64 = 72.;

fn window(app: &tauri::AppHandle) -> Result<WebviewWindow, String> {
    if let Some(window) = app.get_webview_window(LABEL) {
        return Ok(window);
    }
    let window = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::App("index.html?surface=capture".into()))
        .title("TodoCue")
        .inner_size(WIDTH, HEIGHT)
        .resizable(false)
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .visible(false)
        .focused(true)
        .build()
        .map_err(|error| error.to_string())?;
    let _ = window.set_shadow(false);
    #[cfg(windows)]
    let _ = window
        .as_ref()
        .set_background_color(Some(tauri::window::Color(0, 0, 0, 0)));
    Ok(window)
}

/// Upper third of the screen the pointer is on, centred.
fn place(window: &WebviewWindow) {
    let monitor = window
        .cursor_position()
        .ok()
        .and_then(|pointer| window.monitor_from_point(pointer.x, pointer.y).ok().flatten())
        .or_else(|| window.primary_monitor().ok().flatten());
    if let Some(monitor) = monitor {
        let scale = monitor.scale_factor();
        let area = monitor.work_area();
        let x = area.position.x as f64 + (area.size.width as f64 - WIDTH * scale) / 2.;
        let y = area.position.y as f64 + area.size.height as f64 * 0.24;
        let _ = window.set_position(tauri::PhysicalPosition::new(x.round() as i32, y.round() as i32));
    }
}

/// Open the bar, optionally with text already in it (the selection shortcut).
pub(crate) fn show(app: &tauri::AppHandle, seed: String) -> Result<(), String> {
    let window = window(app)?;
    place(&window);
    window.show().map_err(|error| error.to_string())?;
    window.set_focus().map_err(|error| error.to_string())?;
    let _ = window.emit("capture:show", seed);
    Ok(())
}

#[tauri::command]
pub(crate) fn capture_hide(window: WebviewWindow) -> Result<(), String> {
    if window.label() != LABEL {
        return Err("Not the capture bar".into());
    }
    window.hide().map_err(|error| error.to_string())
}

/// The bar grows to fit its chips and suggestions; the page measures itself and asks.
#[tauri::command]
pub(crate) fn capture_resize(window: WebviewWindow, height: f64) -> Result<(), String> {
    if window.label() != LABEL {
        return Err("Not the capture bar".into());
    }
    window
        .set_size(tauri::LogicalSize::new(WIDTH, height.clamp(56., 240.)))
        .map_err(|error| error.to_string())
}

/// Plain text on the clipboard, if it is one short line (a title or a link), for a suggestion.
#[tauri::command]
pub(crate) fn capture_clipboard() -> Option<String> {
    let text = clipboard_text()?;
    let line = text.trim();
    (!line.is_empty() && !line.contains(['\n', '\r']) && line.chars().count() <= 200).then(|| line.to_owned())
}

#[cfg(windows)]
fn clipboard_text() -> Option<String> {
    use windows::Win32::{
        Foundation::{HANDLE, HGLOBAL},
        System::{
            DataExchange::{CloseClipboard, GetClipboardData, IsClipboardFormatAvailable, OpenClipboard},
            Memory::{GlobalLock, GlobalSize, GlobalUnlock},
        },
    };
    const CF_UNICODETEXT: u32 = 13;
    unsafe {
        IsClipboardFormatAvailable(CF_UNICODETEXT).ok()?;
        OpenClipboard(None).ok()?;
        let read = (|| {
            let handle: HANDLE = GetClipboardData(CF_UNICODETEXT).ok()?;
            let global = HGLOBAL(handle.0);
            let pointer = GlobalLock(global) as *const u16;
            if pointer.is_null() {
                return None;
            }
            let units = GlobalSize(global) / 2;
            let slice = std::slice::from_raw_parts(pointer, units.min(4096));
            let end = slice.iter().position(|&unit| unit == 0).unwrap_or(slice.len());
            let text = String::from_utf16_lossy(&slice[..end]);
            let _ = GlobalUnlock(global);
            Some(text)
        })();
        let _ = CloseClipboard();
        read
    }
}

#[cfg(target_os = "macos")]
fn clipboard_text() -> Option<String> {
    let output = std::process::Command::new("/usr/bin/pbpaste").output().ok()?;
    output.status.success().then(|| String::from_utf8_lossy(&output.stdout).into_owned())
}

#[cfg(not(any(windows, target_os = "macos")))]
fn clipboard_text() -> Option<String> {
    None
}
