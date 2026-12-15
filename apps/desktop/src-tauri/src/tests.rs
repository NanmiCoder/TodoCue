use super::*;
#[test]
fn keyboard_is_granted_on_request_and_kept_until_the_quick_look_closes() {
    let open = |focus| NotchState { expanded: true, focus, ..NotchState::default() };
    // Hovering open, or clicking a card button, never asks for it.
    assert!(!latch_keyboard(false, &open(false)));
    // The field or the band was clicked.
    assert!(latch_keyboard(false, &open(true)));
    // Later measurements without the request keep it.
    assert!(latch_keyboard(true, &open(false)));
    // Closing releases it, even if the request flag is still set.
    let closed = NotchState { expanded: false, focus: true, ..NotchState::default() };
    assert!(!latch_keyboard(true, &closed));
}
fn open_state(focus: bool) -> NotchState {
    NotchState { width: 560.0, height: 200.0, expanded: true, focus, ..NotchState::default() }
}
#[test]
fn a_later_measurement_starts_from_what_the_earlier_one_left() {
    let shared = Mutex::new(NotchState::default());
    let (before, first) = take_turn(&shared, open_state(true));
    assert!(!before.keyboard && first.keyboard);
    let (before, second) = take_turn(&shared, open_state(false));
    assert!(before.keyboard, "the second call sees the grant of the first");
    assert!(second.keyboard);
    assert!(shared.lock().unwrap().keyboard);
    // Closing hands the keyboard back; the next hover does not take it.
    let (_, closed) = take_turn(&shared, NotchState { focus: true, ..NotchState::default() });
    assert!(!closed.keyboard);
    let (_, hovered) = take_turn(&shared, open_state(false));
    assert!(!hovered.keyboard);
}
#[test]
fn overlapping_present_calls_never_take_back_a_keyboard_grant() {
    use std::sync::atomic::{AtomicBool, AtomicUsize};
    let shared = Arc::new(Mutex::new(NotchState::default()));
    let granted = Arc::new(AtomicBool::new(false));
    let lost = Arc::new(AtomicUsize::new(0));
    let readers: Vec<_> = (0..4)
        .map(|_| {
            let (shared, granted, lost) = (shared.clone(), granted.clone(), lost.clone());
            std::thread::spawn(move || {
                for _ in 0..20_000 {
                    let was_granted = granted.load(Ordering::SeqCst);
                    let (_, mine) = take_turn(&shared, open_state(false));
                    if was_granted && !mine.keyboard {
                        lost.fetch_add(1, Ordering::SeqCst);
                    }
                }
            })
        })
        .collect();
    std::thread::sleep(Duration::from_millis(2));
    let (_, grant) = take_turn(&shared, open_state(true));
    assert!(grant.keyboard);
    granted.store(true, Ordering::SeqCst);
    for reader in readers {
        reader.join().unwrap();
    }
    assert_eq!(lost.load(Ordering::SeqCst), 0);
}
#[test]
fn switching_the_notch_off_releases_the_keyboard_and_the_quick_look() {
    let shared = Mutex::new(NotchState::default());
    take_turn(&shared, open_state(true));
    release_turn(&shared);
    let stored = shared.lock().unwrap().clone();
    assert!(!stored.keyboard && !stored.expanded);
    // Back again with a plain hover: the keyboard is not taken on the strength of the old grant.
    let (_, hovered) = take_turn(&shared, open_state(false));
    assert!(!hovered.keyboard);
}
#[test]
fn the_tray_is_rebuilt_when_the_language_or_the_login_item_changes() {
    assert!(tray_needs_refresh(true, false));
    assert!(tray_needs_refresh(false, true));
    assert!(tray_needs_refresh(true, true));
    // A resize or a shortcut change touches neither.
    assert!(!tray_needs_refresh(false, false));
}
#[test]
fn panel_fades_ease_in_and_out_between_visible_and_hidden() {
    assert_eq!(fade_alpha(true, 0.0), 0.0);
    assert_eq!(fade_alpha(true, 1.0), 1.0);
    assert_eq!(fade_alpha(false, 0.0), 1.0);
    assert_eq!(fade_alpha(false, 1.0), 0.0);
    // Ease-out arrives early; ease-in leaves late.
    assert!(fade_alpha(true, 0.5) > 0.8);
    assert!(fade_alpha(false, 0.5) > 0.7);
    for step in 0..=10 {
        let t = step as f64 / 10.0;
        assert!(fade_alpha(true, t) <= fade_alpha(true, (t + 0.1).min(1.0)));
        assert!(fade_alpha(false, t) >= fade_alpha(false, (t + 0.1).min(1.0)));
    }
    assert_eq!(fade_alpha(true, 9.0), 1.0);
    assert_eq!(fade_alpha(false, -1.0), 1.0);
}
#[test]
fn reveal_modes_route_to_edit_and_delete_and_reject_everything_else() {
    assert_eq!(reveal_target("t_1", None), Ok(None));
    assert_eq!(reveal_target("t_1", Some("edit")), Ok(Some(Target::TaskEdit("t_1".into()))));
    assert_eq!(reveal_target("t_1", Some("delete")), Ok(Some(Target::TaskDelete("t_1".into()))));
    assert!(reveal_target("t_1", Some("remove")).is_err());
    assert!(reveal_target("t_1", Some("")).is_err());
    assert!(reveal_target("../t", Some("edit")).is_err());
    assert!(reveal_target("", None).is_err());
    assert_eq!(
        serde_json::to_string(&Target::TaskEdit("t_1".into())).unwrap(),
        r#"{"kind":"task_edit","id":"t_1"}"#
    );
    assert_eq!(
        serde_json::to_string(&Target::TaskDelete("t_1".into())).unwrap(),
        r#"{"kind":"task_delete","id":"t_1"}"#
    );
}
#[test]
fn tray_routes_serialize_for_the_panel() {
    for (target, expected) in [
        (Target::NewPeriodic, r#"{"kind":"new_periodic"}"#),
        (Target::PeriodicList, r#"{"kind":"periodic_list"}"#),
        (Target::Settings, r#"{"kind":"settings"}"#),
        (Target::Task("t_1".into()), r#"{"kind":"task","id":"t_1"}"#),
    ] {
        assert_eq!(serde_json::to_string(&target).unwrap(), expected);
    }
}
#[test]
fn old_settings_migrate_to_a_safe_top_notch_and_follow_mode() {
    assert!(Settings::default().notch_enabled);
    assert!(
        !serde_json::from_str::<Settings>(r#"{"notchEnabled":false}"#)
            .unwrap()
            .notch_enabled
    );
    let settings: Settings =
        serde_json::from_str(r#"{"notchEnabled":true,"language":"en"}"#).unwrap();
    assert_eq!(settings.notch_placement, notch_display::Placement::Top);
    #[cfg(windows)]
    assert_eq!(settings.notch_offset, 0.5);
    assert!(settings.notch_display.is_none());
    assert!(serde_json::from_str::<Settings>(r#"{"notchPlacement":"invalid"}"#).is_err());
}
#[test]
fn away_counts_as_a_break_unless_an_old_or_new_settings_file_says_otherwise() {
    let old: Settings = serde_json::from_str(r#"{"notchEnabled":true,"language":"en"}"#).unwrap();
    assert!(old.away_counts_as_break);
    assert!(Settings::default().away_counts_as_break);
    let off: Settings = serde_json::from_str(r#"{"awayCountsAsBreak":false}"#).unwrap();
    assert!(!off.away_counts_as_break);
    assert_eq!(serde_json::to_value(&off).unwrap()["awayCountsAsBreak"], false);
}
#[test]
fn the_away_report_goes_to_an_allowed_runtime_path_with_the_minutes() {
    let request = away_request(12);
    assert!(runtime::validate_path(&request.path).is_ok());
    assert_eq!(request.method, "POST");
    assert_eq!(request.body, Some(json!({ "minutes": 12 })));
}
#[test]
#[cfg(windows)]
fn docking_offset_round_trips_and_is_bounded() {
    for (input, expected) in [(-0.5, 0.0), (0.35, 0.35), (2.1, 1.0), (f64::NAN, 0.5)] {
        let mut settings = Settings {
            notch_offset: input,
            ..Settings::default()
        };
        settings.validate().unwrap();
        let saved = serde_json::to_value(&settings).unwrap();
        assert_eq!(saved["notchOffset"], expected);
        assert_eq!(
            serde_json::from_value::<Settings>(saved)
                .unwrap()
                .notch_offset,
            expected
        );
    }
}
#[test]
fn pinned_display_and_side_placement_round_trip() {
    let mut settings = Settings::default();
    settings.notch_placement = notch_display::Placement::Right;
    settings.notch_display = Some(notch_display::Selection { id: "mac:stable-uuid".into(), name: "Studio Display".into() });
    let restored: Settings = serde_json::from_slice(&serde_json::to_vec(&settings).unwrap()).unwrap();
    assert_eq!(restored.notch_display, settings.notch_display);
    assert_eq!(restored.notch_placement, settings.notch_placement);
}
#[test]
fn settings_reject_nan_and_clamp_sizes() {
    let mut settings = Settings {
        width: 999.0,
        height: 2.0,
        ..Settings::default()
    };
    settings.validate().unwrap();
    assert_eq!(settings.width, 600.0);
    assert_eq!(settings.height, 360.0);
    settings.width = f64::NAN;
    assert!(settings.validate().is_err());
}
#[test]
fn shortcut_actions_are_distinct_and_toast_is_not_a_webview_api() {
    let mut settings = Settings::default();
    settings.capture_shortcut = Some("Control+Alt+KeyN".into());
    settings.selection_shortcut = Some("Control+Alt+Shift+KeyN".into());
    assert_eq!(settings.shortcuts().unwrap().len(), 2);
    settings.shortcut = Some("Alt+Control+KeyN".into());
    assert!(settings.shortcuts().is_err());
    assert!(runtime::validate_path("/toast-actions").is_err());
    assert!(runtime::validate_path("/focus/away").is_ok());
}
#[test]
fn protocol_routes_cold_and_warm_launches_without_accepting_untrusted_targets() {
    assert_eq!(
        parse_target("todocue://task/t_123"),
        Some(Target::Task("t_123".into()))
    );
    assert_eq!(
        parse_target("todocue://periodic/p_123"),
        Some(Target::Periodic("p_123".into()))
    );
    assert_eq!(parse_target("todocue://open"), Some(Target::Open));
    for value in [
        "https://task/t_123",
        "todocue://task/",
        "todocue://task/a/b",
        "todocue://task/%2e%2e",
        "todocue://user@task/t_123",
        "todocue://task/t_123?x=y",
    ] {
        assert!(parse_target(value).is_none());
    }
}
