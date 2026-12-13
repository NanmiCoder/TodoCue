use serde::Serialize;
use tauri::WebviewWindow;

#[cfg(any(windows, test))]
const RELEASES: &str = "https://github.com/NanmiCoder/TodoCue/releases";

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdateCheck {
    latest_version: String,
    available: bool,
    notes: String,
}

#[cfg(any(windows, test))]
fn stable_version(version: &str) -> Result<[u64; 3], &'static str> {
    let mut parts = version.split('.');
    let mut numbers = [0; 3];
    for number in &mut numbers {
        let part = parts.next().ok_or("invalid-release")?;
        *number = part.parse::<u64>().map_err(|_| "invalid-release")?;
        if part != number.to_string() {
            return Err("invalid-release");
        }
    }
    if parts.next().is_some() {
        return Err("invalid-release");
    }
    Ok(numbers)
}

#[cfg(any(windows, test))]
fn parse_release(bytes: &[u8], current: &str) -> Result<UpdateCheck, &'static str> {
    #[derive(serde::Deserialize)]
    struct Release {
        tag_name: String,
        html_url: String,
        draft: bool,
        prerelease: bool,
        body: Option<String>,
    }
    let release: Release = serde_json::from_slice(bytes).map_err(|_| "invalid-release")?;
    if release.draft
        || release.prerelease
        || release.html_url != format!("{RELEASES}/tag/{}", release.tag_name)
    {
        return Err("invalid-release");
    }
    let version = release
        .tag_name
        .strip_prefix('v')
        .ok_or("invalid-release")?;
    let latest = stable_version(version)?;
    let installed = stable_version(current)?;
    Ok(UpdateCheck {
        latest_version: version.to_owned(),
        available: latest > installed,
        notes: if latest < installed {
            String::new()
        } else {
            release
                .body
                .unwrap_or_default()
                .trim()
                .chars()
                .take(8000)
                .collect()
        },
    })
}

#[tauri::command]
pub(crate) async fn check_for_updates(window: WebviewWindow) -> Result<UpdateCheck, &'static str> {
    if window.label() != "panel" {
        return Err("unsupported");
    }
    #[cfg(not(windows))]
    return Err("unsupported");
    #[cfg(windows)]
    {
        use std::time::Duration;

        const LIMIT: usize = 512 * 1024;
        let client = reqwest::Client::builder()
            .https_only(true)
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(12))
            .user_agent("TodoCue-Desktop")
            .build()
            .map_err(|_| "unavailable")?;
        let mut response = client
            .get("https://api.github.com/repos/NanmiCoder/TodoCue/releases/latest")
            .header(reqwest::header::ACCEPT, "application/vnd.github+json")
            .send()
            .await
            .map_err(|_| "unavailable")?;
        if response.status() != reqwest::StatusCode::OK {
            return Err("unavailable");
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| "unavailable")? {
            if chunk.len() > LIMIT - bytes.len() {
                return Err("invalid-release");
            }
            bytes.extend_from_slice(&chunk);
        }
        parse_release(&bytes, env!("CARGO_PKG_VERSION"))
    }
}

#[tauri::command]
pub(crate) fn open_release_page(window: WebviewWindow) -> Result<(), &'static str> {
    if window.label() != "panel" {
        return Err("unsupported");
    }
    #[cfg(not(windows))]
    return Err("unsupported");
    #[cfg(windows)]
    {
        use windows::{
            core::{w, HSTRING, PCWSTR},
            Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL},
        };
        let result = unsafe {
            ShellExecuteW(
                None,
                w!("open"),
                &HSTRING::from(RELEASES),
                PCWSTR::null(),
                PCWSTR::null(),
                SW_SHOWNORMAL,
            )
        };
        if result.0 as isize > 32 {
            Ok(())
        } else {
            Err("browser-unavailable")
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    fn release(tag: &str) -> Value {
        json!({
            "tag_name": tag, "html_url": format!("{RELEASES}/tag/{tag}"),
            "draft": false, "prerelease": false, "body": "  What's new  "
        })
    }

    fn check(value: Value) -> Result<UpdateCheck, &'static str> {
        parse_release(&serde_json::to_vec(&value).unwrap(), "0.9.12")
    }

    #[test]
    fn compares_numeric_versions_and_never_offers_older_builds() {
        let newer = check(release("v0.10.0")).unwrap();
        assert!(newer.available);
        assert_eq!(newer.latest_version, "0.10.0");
        assert_eq!(newer.notes, "What's new");
        assert!(!check(release("v0.9.12")).unwrap().available);
        let older = check(release("v0.9.9")).unwrap();
        assert!(!older.available);
        assert!(older.notes.is_empty());
    }

    #[test]
    fn rejects_noncanonical_versions_drafts_and_untrusted_sources() {
        for tag in [
            "1.0.0",
            "v1.2",
            "v1.0.0-rc",
            "v1.0.0+meta",
            "v01.0.0",
            "v+1.2.3",
            "v1.0.0/../url",
        ] {
            assert!(check(release(tag)).is_err(), "{tag}");
        }
        for field in ["draft", "prerelease"] {
            let mut candidate = release("v1.0.0");
            candidate[field] = json!(true);
            assert!(check(candidate).is_err());
        }
        let mut candidate = release("v1.0.0");
        candidate["html_url"] = json!("https://github.com/other/TodoCue/releases/tag/v1.0.0");
        assert!(check(candidate).is_err());
        assert!(check(json!({})).is_err());
    }

    #[test]
    fn limits_unicode_notes_and_does_not_forward_asset_urls() {
        let mut candidate = release("v1.0.0");
        candidate["body"] = json!("新".repeat(8100));
        candidate["assets"] = json!([{ "browser_download_url": "https://other.invalid" }]);
        let response = serde_json::to_value(check(candidate).unwrap()).unwrap();
        assert_eq!(
            response,
            json!({ "latestVersion": "1.0.0", "available": true, "notes": "新".repeat(8000) })
        );
    }
}
