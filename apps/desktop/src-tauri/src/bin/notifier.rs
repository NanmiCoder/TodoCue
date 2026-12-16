#![cfg_attr(windows, windows_subsystem = "windows")]
#[cfg(any(windows, test))]
#[path = "../toast_action.rs"]
mod toast_action;
#[cfg(any(windows, test))]
#[path = "../windows_home.rs"]
mod windows_home;
#[cfg(any(windows, test))]
fn notification_target(task: &str, periodic: &str, home: &std::path::Path) -> String {
    let mut url = url::Url::parse("todocue://open").unwrap();
    if !task.is_empty() {
        url.set_host(Some("task")).unwrap();
        url.set_path(task);
    } else if !periodic.is_empty() {
        url.set_host(Some("periodic")).unwrap();
        url.set_path(periodic);
    }
    url.query_pairs_mut()
        .append_pair("home", &windows_home::home_id(home));
    url.into()
}
/// Toast AppUserModelID. Must equal `identifier` in tauri.conf.json and the
/// `AppUserModelId\${BUNDLEID}` key written by windows-hooks.nsh
/// (guarded by scripts/tests/notifier-identity.test.mjs).
#[cfg(any(windows, test))]
const APP_USER_MODEL_ID: &str = "com.todocue.app";
#[cfg(any(windows, test))]
const APP_DISPLAY_NAME: &str = "TodoCue";
#[cfg(any(windows, test))]
fn delivery_options(args: &[String]) -> (std::collections::HashMap<&str, &str>, bool) {
    let mut values = std::collections::HashMap::new();
    let mut sound = false;
    let mut args = args.iter().map(String::as_str);
    while let Some(flag) = args.next() {
        if flag == "--sound" {
            sound = true;
        } else if let Some(value) = args.next() {
            values.insert(flag, value);
        }
    }
    (values, sound)
}
#[cfg(any(windows, test))]
fn is_chinese(language: &str, ui_language: u16) -> bool {
    match language.split(['-', '_']).next() {
        Some(code) if code.eq_ignore_ascii_case("zh") => true,
        Some(code) if code.eq_ignore_ascii_case("en") => false,
        _ => ui_language & 0x3ff == 0x04,
    }
}
#[cfg(any(windows, test))]
fn localized_text<'a>(
    options: &std::collections::HashMap<&str, &'a str>,
    flag: &str,
    chinese: bool,
) -> &'a str {
    if !chinese {
        if let Some(english) = options.get(format!("{flag}-en").as_str()).copied() {
            return english;
        }
    }
    options.get(flag).copied().unwrap_or("")
}
#[cfg(any(windows, test))]
#[derive(Clone, Copy, Debug, PartialEq)]
enum ToastKind {
    Task,
    Periodic,
    Summary,
    Test,
    Other,
}
#[cfg(any(windows, test))]
impl ToastKind {
    fn from_payload(task: &str, periodic: &str, id: &str, thread: &str) -> Self {
        if !task.is_empty() {
            Self::Task
        } else if !periodic.is_empty() {
            Self::Periodic
        } else if thread == "todocue.test" || id.starts_with("todocue-test-") {
            Self::Test
        } else if id.starts_with("todocue-missed-") {
            Self::Summary
        } else {
            Self::Other
        }
    }

    fn ttl_secs(self) -> u64 {
        match self {
            Self::Test => 5 * 60,
            Self::Periodic => 15 * 60,
            Self::Summary => 60 * 60,
            Self::Task | Self::Other => 4 * 60 * 60,
        }
    }

    fn tag(self, target: &str, id: &str) -> String {
        use sha2::{Digest, Sha256};
        let key = match self {
            Self::Task | Self::Periodic => "",
            Self::Test => "test",
            Self::Summary => "missed",
            Self::Other => id,
        };
        let digest = Sha256::digest(format!("{target}\0{key}"));
        format!("{digest:x}")[..16].to_owned()
    }

    fn action_labels(self, chinese: bool) -> (&'static str, &'static str) {
        let open = match (self, chinese) {
            (Self::Task, true) => "打开任务",
            (Self::Task, false) => "Open task",
            (Self::Periodic, true) => "打开周期提醒",
            (Self::Periodic, false) => "Open reminder",
            (_, true) => "打开 TodoCue",
            (_, false) => "Open TodoCue",
        };
        (open, if chinese { "关闭通知" } else { "Dismiss" })
    }
}
#[cfg(any(windows, test))]
fn escape(value: &str) -> String {
    value
        .chars()
        .filter(|ch| {
            !matches!(ch, '\u{fffe}' | '\u{ffff}')
                && (!ch.is_control() || matches!(ch, '\n' | '\t' | '\r'))
        })
        .collect::<String>()
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}
#[cfg(any(windows, test))]
fn toast_lines(title: &str, subtitle: &str, body: &str) -> Vec<String> {
    let mut lines = Vec::with_capacity(3);
    for (text, limit) in [(title, 80), (subtitle, 80), (body, 160)] {
        let mut line = text.split_whitespace().collect::<Vec<_>>().join(" ");
        line.retain(|ch| !ch.is_control() && !matches!(ch, '\u{fffe}' | '\u{ffff}'));
        if let Some((index, _)) = line.char_indices().nth(limit) {
            line.truncate(index);
            line.push('…');
        }
        if lines.is_empty() && line.is_empty() {
            lines.push(APP_DISPLAY_NAME.to_owned());
        } else if !line.is_empty() && !lines.contains(&line) {
            lines.push(line);
        }
    }
    lines
}
#[cfg(any(windows, test))]
type QuickActions = [(&'static str, String); 3];
#[cfg(any(windows, test))]
fn quick_actions(
    kind: ToastKind,
    raw: &str,
    home: &std::path::Path,
    chinese: bool,
) -> Option<QuickActions> {
    #[derive(serde::Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Tickets {
        complete: String,
        snooze10: String,
        snooze60: String,
    }
    if !matches!(kind, ToastKind::Task | ToastKind::Periodic) {
        return None;
    }
    let tickets: Tickets = serde_json::from_str(raw).ok()?;
    if tickets.complete == tickets.snooze10
        || tickets.complete == tickets.snooze60
        || tickets.snooze10 == tickets.snooze60
    {
        return None;
    }
    let origin = windows_home::home_id(home);
    let link = |ticket: String| {
        let url = format!("todocue://toast/{ticket}?home={origin}");
        toast_action::parse(&url, home).map(|_| url)
    };
    let labels = if chinese {
        ["完成", "稍后 10 分", "稍后 60 分"]
    } else {
        ["Done", "+10 min", "+60 min"]
    };
    Some([
        (labels[0], link(tickets.complete)?),
        (labels[1], link(tickets.snooze10)?),
        (labels[2], link(tickets.snooze60)?),
    ])
}
#[cfg(any(windows, test))]
struct ToastContent<'a> {
    title: &'a str,
    subtitle: &'a str,
    body: &'a str,
    target: &'a str,
    sound: bool,
    open_label: &'a str,
    dismiss_label: &'a str,
    quick_actions: Option<QuickActions>,
}
#[cfg(any(windows, test))]
fn toast_xml(content: &ToastContent, with_actions: bool) -> String {
    let target = escape(content.target);
    let texts: String = toast_lines(content.title, content.subtitle, content.body)
        .into_iter()
        .map(|line| format!("<text>{}</text>", escape(&line)))
        .collect();
    let actions = if !with_actions {
        String::new()
    } else if let Some(buttons) = &content.quick_actions {
        let buttons: String = buttons
            .iter()
            .map(|(label, link)| {
                format!(
                    r#"<action content="{}" activationType="protocol" arguments="{}"/>"#,
                    escape(label),
                    escape(link)
                )
            })
            .collect();
        format!(
            r#"<actions>{buttons}<action content="{}" activationType="protocol" arguments="{target}"/></actions>"#,
            escape(content.open_label)
        )
    } else {
        format!(
            "<actions><action content=\"{}\" activationType=\"protocol\" arguments=\"{target}\"/><action content=\"{}\" activationType=\"system\" arguments=\"dismiss\"/></actions>",
            escape(content.open_label),
            escape(content.dismiss_label)
        )
    };
    let audio = if content.sound {
        ""
    } else {
        "<audio silent=\"true\"/>"
    };
    format!("<toast activationType=\"protocol\" launch=\"{target}\"><visual><binding template=\"ToastGeneric\">{texts}</binding></visual>{actions}{audio}</toast>")
}
/// WinRT DateTime ticks (100 ns since 1601-01-01 UTC) for `now + ttl`.
#[cfg(any(windows, test))]
fn expiration_ticks(now: std::time::SystemTime, ttl_secs: u64) -> i64 {
    const UNIX_TO_WINDOWS_SECS: u64 = 11_644_473_600;
    let unix = now
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    ((unix + UNIX_TO_WINDOWS_SECS + ttl_secs) * 10_000_000) as i64
}
#[cfg(windows)]
mod win {
    use super::*;
    use windows::{
        core::{w, Interface, HSTRING, PCWSTR},
        Data::Xml::Dom::XmlDocument,
        Foundation::{DateTime, IReference, PropertyValue},
        Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL},
        UI::Notifications::{
            NotificationSetting, ToastNotification, ToastNotificationManager, ToastNotifier,
        },
    };

    /// Makes sure `HKCU\Software\Classes\AppUserModelId\<AUMID>` exists. The NSIS hook normally
    /// writes it, but upgrade mode, `/NS` installs and dev runs skip that. No IconUri is written:
    /// the installer ships no image file, and an .exe path is not a valid toast icon.
    /// Returns whether the registration is present afterwards.
    pub fn ensure_registered() -> bool {
        let path = format!(r"Software\Classes\AppUserModelId\{APP_USER_MODEL_ID}");
        let present = windows_registry::CURRENT_USER
            .open(&path)
            .ok()
            .is_some_and(|key| key.get_string("DisplayName").is_ok());
        present
            || windows_registry::CURRENT_USER
                .create(&path)
                .and_then(|key| key.set_string("DisplayName", APP_DISPLAY_NAME))
                .is_ok()
    }
    pub fn notifier() -> windows::core::Result<ToastNotifier> {
        ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(APP_USER_MODEL_ID))
    }
    pub fn read_setting(
        result: windows::core::Result<NotificationSetting>,
    ) -> windows::core::Result<Option<NotificationSetting>> {
        match result {
            Ok(setting) => Ok(Some(setting)),
            Err(error) if error.code() == windows::core::HRESULT::from_win32(1168) => Ok(None),
            Err(error) => Err(error),
        }
    }
    pub fn ui_language() -> u16 {
        unsafe { windows::Win32::Globalization::GetUserDefaultUILanguage() }
    }
    pub fn open_settings() -> bool {
        let result = unsafe {
            ShellExecuteW(
                None,
                w!("open"),
                w!("ms-settings:notifications"),
                PCWSTR::null(),
                PCWSTR::null(),
                SW_SHOWNORMAL,
            )
        };
        result.0 as isize > 32
    }
    pub fn setting_detail(setting: NotificationSetting) -> (&'static str, &'static str) {
        match setting {
            NotificationSetting::Enabled => ("Enabled", ""),
            NotificationSetting::DisabledForApplication => (
                "DisabledForApplication",
                "Enable TodoCue in Windows Settings > System > Notifications",
            ),
            NotificationSetting::DisabledForUser => (
                "DisabledForUser",
                "Turn on notifications in Windows Settings > System > Notifications",
            ),
            NotificationSetting::DisabledByGroupPolicy => (
                "DisabledByGroupPolicy",
                "Windows notification policy blocks reminders; contact your administrator",
            ),
            NotificationSetting::DisabledByManifest => (
                "DisabledByManifest",
                "Windows blocked this notification component; reinstall TodoCue",
            ),
            _ => (
                "Unknown",
                "Windows did not report a known notification setting",
            ),
        }
    }
    #[derive(Debug, PartialEq)]
    pub enum Shown {
        Confirmed,
        /// The history API could not answer; Show() succeeded, so do not claim failure.
        Unverified,
        /// History was readable and does not contain the toast.
        Missing,
    }
    fn prepare(xml: &str, tag: &str, ttl_secs: u64) -> windows::core::Result<ToastNotification> {
        let doc = XmlDocument::new()?;
        doc.LoadXml(&HSTRING::from(xml))?;
        let toast = ToastNotification::CreateToastNotification(&doc)?;
        toast.SetTag(&HSTRING::from(tag))?;
        // Best effort: an expiration failure must not stop the toast from being shown.
        let _ = (|| -> windows::core::Result<()> {
            let when = DateTime {
                UniversalTime: expiration_ticks(std::time::SystemTime::now(), ttl_secs),
            };
            let value = PropertyValue::CreateDateTime(when)?.cast::<IReference<DateTime>>()?;
            toast.SetExpirationTime(&value)
        })();
        Ok(toast)
    }
    fn history_has(tag: &str) -> windows::core::Result<bool> {
        let history = ToastNotificationManager::History()?;
        let items = history.GetHistoryWithId(&HSTRING::from(APP_USER_MODEL_ID))?;
        for index in 0..items.Size()? {
            if items.GetAt(index)?.Tag()?.to_string_lossy() == tag {
                return Ok(true);
            }
        }
        Ok(false)
    }
    /// Show() only means the platform accepted the call (it also returns S_OK for toasts that are
    /// silently dropped), so look for the tag in the action-centre history. Toasts are written to
    /// history asynchronously, hence a short poll. Only a successful read that lacks the tag is
    /// reported as Missing; any API error stays Unverified.
    fn confirm(tag: &str) -> Shown {
        for attempt in 0..8 {
            if attempt > 0 {
                std::thread::sleep(std::time::Duration::from_millis(150));
            }
            match history_has(tag) {
                Ok(true) => return Shown::Confirmed,
                Ok(false) => {}
                Err(_) => return Shown::Unverified,
            }
        }
        Shown::Missing
    }
    pub fn show(
        notifier: &ToastNotifier,
        xml: &str,
        tag: &str,
        ttl_secs: u64,
    ) -> Result<Shown, String> {
        let toast =
            prepare(xml, tag, ttl_secs).map_err(|error| format!("toast XML rejected: {error}"))?;
        notifier
            .Show(&toast)
            .map_err(|error| format!("Show failed: {error}"))?;
        Ok(confirm(tag))
    }
}
#[cfg(windows)]
fn run() -> Result<serde_json::Value, Box<dyn std::error::Error>> {
    use windows::UI::Notifications::NotificationSetting;
    let args: Vec<_> = std::env::args().skip(1).collect();
    unsafe {
        windows::Win32::System::WinRT::RoInitialize(
            windows::Win32::System::WinRT::RO_INIT_MULTITHREADED,
        )?;
    }
    let command = args.first().map(String::as_str);
    if matches!(command, Some("status" | "request" | "deliver")) {
        // Self-heal before creating the notifier. Failure is reported, not fatal.
        let registered = win::ensure_registered();
        let notifier = win::notifier().map_err(|error| format!("CreateToastNotifier: {error}"))?;
        let setting = win::read_setting(notifier.Setting())
            .map_err(|error| format!("ToastNotifier.Setting: {error}"))?;
        let enabled = setting == Some(NotificationSetting::Enabled);
        let (detail, error) = setting
            .map(win::setting_detail)
            .unwrap_or(("SettingNotFound", ""));
        if command != Some("deliver") {
            return Ok(serde_json::json!({
                "ok": true,
                "authorization": if enabled { "authorized" } else if setting.is_none() || detail == "Unknown" { "unknown" } else { "denied" },
                "needsSystemSettings": matches!(setting, Some(NotificationSetting::DisabledForUser | NotificationSetting::DisabledForApplication)),
                "alertStyle": "Windows app notifications",
                "detail": detail,
                "registered": registered,
                "visible": setting.map(|_| enabled && registered),
            }));
        }
        if setting.is_some() && !enabled {
            return Err(error.into());
        }
        let (options, sound) = delivery_options(&args[1..]);
        let value = |flag: &str| options.get(flag).copied().unwrap_or("");
        let home = if !value("--home").is_empty() {
            std::path::PathBuf::from(value("--home"))
        } else {
            std::path::PathBuf::from(
                std::env::var_os("TODOCUE_HOME").ok_or("Notification data directory is missing")?,
            )
        };
        let task = value("--task-id");
        let periodic = value("--periodic-id");
        let id = value("--id");
        let kind = ToastKind::from_payload(task, periodic, id, value("--thread"));
        let target = notification_target(task, periodic, &home);
        let chinese = is_chinese(value("--language"), win::ui_language());
        let (open_label, dismiss_label) = kind.action_labels(chinese);
        let quick_actions = std::env::var("TODOCUE_TOAST_TICKETS")
            .ok()
            .and_then(|raw| quick_actions(kind, &raw, &home, chinese));
        let open_label = match (quick_actions.is_some(), chinese) {
            (true, true) => "详情",
            (true, false) => "Details",
            _ => open_label,
        };
        let mut content = ToastContent {
            title: localized_text(&options, "--title", chinese),
            subtitle: localized_text(&options, "--subtitle", chinese),
            body: localized_text(&options, "--body", chinese),
            target: &target,
            sound,
            open_label,
            dismiss_label,
            quick_actions,
        };
        let tag = kind.tag(&target, id);
        let mut failures = Vec::new();
        for (with_actions, style) in [(true, "banner"), (false, "basic")] {
            let xml = toast_xml(&content, with_actions);
            match win::show(&notifier, &xml, &tag, kind.ttl_secs()) {
                Ok(win::Shown::Missing) => {
                    content.sound = false;
                    failures.push(format!(
                        "{style}: toast accepted but missing from notification history"
                    ));
                }
                Ok(shown) => {
                    return Ok(serde_json::json!({
                        "ok":true,"channel":"windows-toast","style":style,
                        "actions": with_actions && content.quick_actions.is_some(),
                        "history":if shown == win::Shown::Confirmed {"confirmed"} else {"unverified"},
                        "registered":registered
                    }))
                }
                Err(_) if with_actions && content.quick_actions.is_some() => {
                    failures.push("banner: action toast rejected".to_owned());
                }
                Err(error) => failures.push(format!("{style}: {error}")),
            }
        }
        return Err(failures.join("; ").into());
    }
    match command {
        Some("open-settings") => Ok(serde_json::json!({
            "ok": win::open_settings(), "url": "ms-settings:notifications"
        })),
        _ => Err("Expected status, request, deliver or open-settings".into()),
    }
}
fn main() {
    #[cfg(windows)]
    let result = run();
    #[cfg(not(windows))]
    let result: Result<serde_json::Value, Box<dyn std::error::Error>> =
        Err("Windows notifier is only available on Windows".into());
    match result {
        Ok(value) => println!("{value}"),
        Err(error) => {
            println!(
                "{}",
                serde_json::json!({"ok":false,"error":error.to_string()})
            );
            std::process::exit(1);
        }
    }
}
#[cfg(test)]
mod tests {
    use super::ToastKind;

    #[cfg(windows)]
    #[test]
    fn only_missing_settings_allow_an_unverified_first_delivery() {
        use windows::core::{Error, HRESULT};
        use windows::UI::Notifications::NotificationSetting;
        let missing = Error::from_hresult(HRESULT::from_win32(1168));
        let denied = Error::from_hresult(HRESULT::from_win32(5));
        assert_eq!(super::win::read_setting(Err(missing)).unwrap(), None);
        assert!(super::win::read_setting(Err(denied)).is_err());
        let blocked = NotificationSetting::DisabledByGroupPolicy;
        assert_eq!(
            super::win::read_setting(Ok(blocked)).unwrap(),
            Some(blocked)
        );
    }

    #[test]
    fn toast_content_is_xml_escaped() {
        assert_eq!(super::escape("<x>&\"\u{0}"), "&lt;x&gt;&amp;&quot;");
    }
    fn content<'a>(sound: bool) -> super::ToastContent<'a> {
        super::ToastContent {
            title: "写 <周报> & \"复盘\"",
            subtitle: "提醒 · 09:30",
            body: "第三行",
            target: "todocue://task/t_1?home=abc&x='y'",
            sound,
            open_label: "打开",
            dismiss_label: "关闭",
            quick_actions: None,
        }
    }
    #[test]
    fn tickets_only_authorize_three_buttons_and_never_change_the_details_link() {
        let home = std::path::Path::new(r"C:\Data\TodoCue");
        let origin = super::windows_home::home_id(home);
        let tickets = serde_json::json!({
            "complete": "a".repeat(64), "snooze10": "b".repeat(64), "snooze60": "c".repeat(64)
        })
        .to_string();
        let mut toast = content(true);
        toast.quick_actions = super::quick_actions(ToastKind::Task, &tickets, home, true);
        let xml = super::toast_xml(&toast, true);
        assert_eq!(xml.matches("<action ").count(), 4);
        assert_eq!(xml.matches("todocue://task/").count(), 2);
        for (label, byte) in [("完成", "a"), ("稍后 10 分", "b"), ("稍后 60 分", "c")] {
            let token = byte.repeat(64);
            assert!(xml.contains(&format!(r#"content="{label}" activationType="protocol" arguments="todocue://toast/{token}?home={origin}"/>"#)));
        }
        assert!(!super::toast_xml(&toast, false).contains("todocue://toast/"));
        toast.quick_actions = super::quick_actions(ToastKind::Periodic, &tickets, home, false);
        let xml = super::toast_xml(&toast, true);
        for label in ["Done", "+10 min", "+60 min"] {
            assert!(xml.contains(label));
        }
        assert!(super::quick_actions(ToastKind::Test, &tickets, home, false).is_none());
        assert!(super::quick_actions(ToastKind::Summary, &tickets, home, false).is_none());
        for bad in [
            tickets.replace("aa", "zz"),
            tickets.replace("bb", "aa"),
            "{}".into(),
        ] {
            assert!(super::quick_actions(ToastKind::Task, &bad, home, false).is_none());
        }
    }
    #[test]
    fn aumid_matches_the_default_identifier_literal() {
        assert_eq!(super::APP_USER_MODEL_ID, "com.todocue.app");
    }
    #[test]
    fn transient_toast_has_two_buttons_and_merged_lines() {
        let xml = super::toast_xml(&content(true), true);
        assert!(!xml.contains("scenario") && !xml.contains("duration"));
        assert!(xml.starts_with("<toast activationType=\"protocol\" launch=\"todocue://task/t_1?home=abc&amp;x=&apos;y&apos;\">"));
        let texts: Vec<_> = xml.match_indices("<text>").collect();
        assert_eq!(texts.len(), 3);
        assert!(xml.contains("<text>写 &lt;周报&gt; &amp; &quot;复盘&quot;</text><text>提醒 · 09:30</text><text>第三行</text>"));
        assert!(xml.contains("<action content=\"打开\" activationType=\"protocol\" arguments=\"todocue://task/t_1?home=abc&amp;x=&apos;y&apos;\"/>"));
        assert!(xml.contains(
            "<action content=\"关闭\" activationType=\"system\" arguments=\"dismiss\"/>"
        ));
        assert!(!xml.contains("<audio"));
        assert!(xml.ends_with("</actions></toast>"));
    }
    #[test]
    fn silent_toast_keeps_audio_silent_after_actions() {
        let xml = super::toast_xml(&content(false), true);
        assert!(xml.ends_with("</actions><audio silent=\"true\"/></toast>"));
    }
    #[test]
    fn fallback_toast_is_plain_but_keeps_all_text_and_the_launch_target() {
        let xml = super::toast_xml(&content(false), false);
        assert!(!xml.contains("scenario"));
        assert!(!xml.contains("<actions>"));
        assert!(xml.contains("launch=\"todocue://task/t_1?home=abc&amp;x=&apos;y&apos;\""));
        assert!(xml.contains("<text>提醒 · 09:30</text><text>第三行</text>"));
        assert!(xml.ends_with("<audio silent=\"true\"/></toast>"));
    }
    #[test]
    fn empty_subtitle_and_body_are_skipped_and_empty_title_gets_a_default() {
        assert_eq!(super::toast_lines("a", "", "  "), vec!["a"]);
        assert_eq!(super::toast_lines("", "", "b"), vec!["TodoCue", "b"]);
    }
    #[test]
    fn lines_are_compact_distinct_and_unicode_safe() {
        let body = "🌟".repeat(200);
        let lines = super::toast_lines("  周报\n  进度  ", "周报 进度", &body);
        assert_eq!(
            lines,
            vec!["周报 进度".to_owned(), format!("{}…", "🌟".repeat(160))]
        );
        assert_eq!(super::toast_lines("\0\u{ffff}", "", ""), vec!["TodoCue"]);
    }
    #[test]
    fn labels_prefer_app_language_and_fall_back_to_windows() {
        assert_eq!(
            ToastKind::Task.action_labels(super::is_chinese("en", 0x0804)),
            ("Open task", "Dismiss")
        );
        assert_eq!(
            ToastKind::Periodic.action_labels(super::is_chinese("zh-CN", 0x0409)),
            ("打开周期提醒", "关闭通知")
        );
        assert_eq!(
            ToastKind::Test.action_labels(super::is_chinese("", 0x0404)),
            ("打开 TodoCue", "关闭通知")
        );
        assert_eq!(
            ToastKind::Summary.action_labels(super::is_chinese("", 0x0409)),
            ("Open TodoCue", "Dismiss")
        );
    }
    #[test]
    fn system_language_uses_only_supplied_alternatives() {
        let options = std::collections::HashMap::from([
            ("--title", "项目：用户输入"),
            ("--body", "提醒"),
            ("--body-en", "Reminder"),
        ]);
        let text = |flag, ui| super::localized_text(&options, flag, super::is_chinese("", ui));
        assert_eq!(text("--body", 0x0409), "Reminder");
        assert_eq!(text("--body", 0x0804), "提醒");
        assert_eq!(text("--title", 0x0409), "项目：用户输入");
        assert_eq!(text("--subtitle", 0x0409), "");
    }
    #[test]
    fn flag_like_text_cannot_change_sound_or_routing() {
        let args = [
            "--title",
            "--sound",
            "--body",
            "--home",
            "--task-id",
            "t_1",
            "--home",
            "data",
        ]
        .map(str::to_owned);
        let (options, sound) = super::delivery_options(&args);
        assert!(!sound);
        assert_eq!(options["--title"], "--sound");
        assert_eq!(options["--home"], "data");
        assert_eq!(options["--task-id"], "t_1");
        assert!(super::delivery_options(&["--sound".to_owned()]).1);
    }
    #[test]
    fn short_lived_notifications_expire_before_task_reminders() {
        let test = ToastKind::from_payload("", "", "n1", "todocue.test");
        let summary = ToastKind::from_payload("", "", "todocue-missed-123", "");
        assert_eq!(test.ttl_secs(), 300);
        assert_eq!(summary.ttl_secs(), 3600);
        assert_eq!(ToastKind::Periodic.ttl_secs(), 900);
        assert_eq!(ToastKind::Task.ttl_secs(), 14400);
    }
    #[cfg(windows)]
    #[test]
    fn winrt_blockers_are_reported_separately() {
        use windows::UI::Notifications::NotificationSetting as Setting;
        for (setting, expected) in [
            (Setting::DisabledForApplication, "DisabledForApplication"),
            (Setting::DisabledForUser, "DisabledForUser"),
            (Setting::DisabledByGroupPolicy, "DisabledByGroupPolicy"),
            (Setting::DisabledByManifest, "DisabledByManifest"),
        ] {
            let (detail, error) = super::win::setting_detail(setting);
            assert_eq!(detail, expected);
            assert!(!error.is_empty());
        }
        assert_eq!(
            super::win::setting_detail(Setting::Enabled),
            ("Enabled", "")
        );
        assert_eq!(super::win::setting_detail(Setting(99)).0, "Unknown");
    }
    #[test]
    fn expiration_is_ttl_after_now_in_windows_ticks() {
        let epoch = std::time::UNIX_EPOCH;
        assert_eq!(super::expiration_ticks(epoch, 0), 116_444_736_000_000_000);
        assert_eq!(
            super::expiration_ticks(epoch, 86_400),
            116_444_736_000_000_000 + 864_000_000_000
        );
    }
    #[test]
    fn tag_replaces_the_same_entity_only_in_the_originating_home() {
        let home = std::env::temp_dir().join("first");
        let other_home = std::env::temp_dir().join("second");
        let task = super::notification_target("t_1", "", &home);
        let other = super::notification_target("t_1", "", &other_home);
        let periodic = super::notification_target("", "p_1", &home);
        let open = super::notification_target("", "", &home);
        let tag = ToastKind::Task.tag(&task, "n1");
        assert_eq!(tag.len(), 16);
        assert_eq!(tag, ToastKind::Task.tag(&task, "n2"));
        assert_ne!(tag, ToastKind::Task.tag(&other, "n1"));
        assert!(periodic.starts_with("todocue://periodic/p_1?home="));
        assert_eq!(
            ToastKind::Periodic.tag(&periodic, "n1"),
            ToastKind::Periodic.tag(&periodic, "n2")
        );
        assert_eq!(
            ToastKind::Test.tag(&open, "n1"),
            ToastKind::Test.tag(&open, "n2")
        );
        assert_ne!(
            ToastKind::Test.tag(&open, "n1"),
            ToastKind::Summary.tag(&open, "n1")
        );
        assert_ne!(
            ToastKind::Other.tag(&open, "n1"),
            ToastKind::Other.tag(&open, "n2")
        );
    }
    #[test]
    fn notification_links_include_the_originating_data_namespace_without_a_path_or_token() {
        let home = std::env::temp_dir().join("custom data");
        let target = super::notification_target("t_123", "", &home);
        assert!(target.starts_with("todocue://task/t_123?home="));
        assert!(target.ends_with(&super::windows_home::home_id(&home)));
        assert!(!target.contains("custom"));
    }
}
