use std::path::{Component, Path, PathBuf};
use url::Url;

fn valid_text(text: &str) -> bool {
    !text.is_empty()
        && text.chars().count() <= 4096
        && !text.chars().any(|symbol| {
            symbol.is_control()
                || matches!(symbol, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        })
}

fn https_target(target: &str) -> Option<Url> {
    if !valid_text(target)
        || target.chars().any(char::is_whitespace)
        || target.contains('\\')
        || !target.get(..8)?.eq_ignore_ascii_case("https://")
        || target[8..].starts_with('/')
    {
        return None;
    }
    let url = Url::parse(target).ok()?;
    (url.scheme() == "https"
        && url.has_host()
        && url.username().is_empty()
        && url.password().is_none())
    .then_some(url)
}

#[cfg(windows)]
fn local_drive(letter: u8) -> bool {
    #[link(name = "kernel32")]
    extern "system" {
        fn GetDriveTypeW(root: *const u16) -> u32;
    }
    let root = [letter as u16, b':' as u16, b'\\' as u16, 0];
    matches!(unsafe { GetDriveTypeW(root.as_ptr()) }, 2 | 3 | 6)
}

#[cfg(windows)]
fn local_disk(path: &Path) -> bool {
    use std::os::windows::fs::MetadataExt;
    use std::path::Prefix;

    let Some(Component::Prefix(prefix)) = path.components().next() else {
        return false;
    };
    let Prefix::Disk(letter) = prefix.kind() else {
        return false;
    };
    let Some(text) = path.to_str() else {
        return false;
    };
    if !local_drive(letter) || text[2..].contains([':', '|', '?', '*', '<', '>', '\u{22}']) {
        return false;
    }
    let mut part = PathBuf::new();
    for component in path.components() {
        part.push(component);
        if let Component::Normal(name) = component {
            let name = name.to_string_lossy();
            let stem = name
                .split('.')
                .next()
                .unwrap_or("")
                .trim_end()
                .to_ascii_uppercase();
            if name.ends_with(['.', ' '])
                || matches!(
                    stem.as_str(),
                    "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
                )
                || ((stem.starts_with("COM") || stem.starts_with("LPT"))
                    && stem.chars().nth(3).is_some_and(char::is_numeric)
                    && stem.chars().count() == 4)
                || !part
                    .symlink_metadata()
                    .is_ok_and(|meta| meta.file_attributes() & 0x400 == 0)
            {
                return false;
            }
        }
    }
    true
}

#[cfg(not(windows))]
fn local_disk(path: &Path) -> bool {
    !path.to_string_lossy().starts_with("//")
        && !["/Network", "/net", "/automount", "/Volumes", "/dev"]
            .iter()
            .any(|mount| path.starts_with(mount))
}

fn local_target(target: &str, directory: bool) -> Option<PathBuf> {
    let path = Path::new(target);
    if !valid_text(target)
        || !path.is_absolute()
        || path.components().any(|item| item == Component::ParentDir)
        || !local_disk(path)
    {
        return None;
    }
    let resolved = dunce::canonicalize(path).ok()?;
    if !local_disk(&resolved) || !valid_text(resolved.to_str()?) {
        return None;
    }
    if (directory && resolved.is_dir()) || (!directory && resolved.is_file()) {
        Some(resolved)
    } else {
        None
    }
}

#[cfg(windows)]
fn browse(url: Url) -> bool {
    use windows::{
        core::{w, HSTRING, PCWSTR},
        Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL},
    };
    let result = unsafe {
        ShellExecuteW(
            None,
            w!("open"),
            &HSTRING::from(url.as_str()),
            PCWSTR::null(),
            PCWSTR::null(),
            SW_SHOWNORMAL,
        )
    };
    result.0 as isize > 32
}

#[cfg(target_os = "macos")]
fn browse(url: Url) -> bool {
    std::process::Command::new("/usr/bin/open")
        .arg(url.as_str())
        .status()
        .is_ok_and(|status| status.success())
}

#[cfg(not(any(target_os = "macos", windows)))]
fn browse(_url: Url) -> bool {
    false
}

#[tauri::command]
pub async fn open_workflow_target(
    window: tauri::WebviewWindow,
    kind: String,
    target: String,
) -> Result<(), &'static str> {
    let error = "Cannot open this workflow target";
    if window.label() != "panel" {
        return Err(error);
    }
    match kind.as_str() {
        "https" if https_target(&target).is_some_and(browse) => Ok(()),
        "directory" | "file" => {
            let path = local_target(&target, kind == "directory").ok_or(error)?;
            #[cfg(windows)]
            if kind == "directory" {
                return crate::export::open_directory(&path).map_err(|_| error);
            }
            crate::export::reveal(&path);
            Ok(())
        }
        _ => Err(error),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn https_links_only() {
        assert!(https_target("https://example.org/repo/issues/3").is_some());
        for value in [
            "file:///tmp/run",
            "javascript:alert(1)",
            "https://user:password@example.org",
            "https:///example.org",
            "https://example.org/\nrun",
            "https://example.org/\\run",
        ] {
            assert!(https_target(value).is_none());
        }
    }

    #[test]
    fn only_absolute_local_targets_of_the_right_type() {
        for path in [
            ".",
            "../file",
            "//host/share/file",
            "https://example.org",
            "C:/a/../b",
        ] {
            assert!(local_target(path, false).is_none());
        }
        let executable = std::env::current_exe().unwrap();
        assert!(local_target(executable.to_str().unwrap(), true).is_none());
    }
}
