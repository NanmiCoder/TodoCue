use super::super::{
    motion::{Landing, Light, Motion, Shape},
    paint::{Frame, Renderer, Scene},
    raster::{Canvas, BLACK, MARGIN},
};
use super::*;
use serde_json::json;

const NOW: u64 = 1_709_164_800_125;
const UTC: &str = "2024-02-29T00:00:00.125Z";

#[path = "notice_tests.rs"]
mod notice_tests;

fn board() -> Value {
    let task = json!({
        "id": "t_1", "title": "Private task", "version": 7, "status": "todo",
        "reminderAt": UTC, "dueAt": "2024-02-29T00:01:00.125Z"
    });
    json!({
        "all": [task],
        "today": {
            "date": "2024-02-29", "remaining": 1, "completed": [],
            "items": [{"task": task, "section": "must"}]
        }
    })
}

fn event() -> Value {
    json!({"type": "reminder.fired", "at": UTC, "id": "r_1",
        "related": {"taskId": "t_1", "fireAt": UTC, "count": "3", "late": "false"}})
}

fn state() -> Value {
    json!({"privacy": false, "quiet": false, "focus": null})
}

fn today(count: usize, completed: usize) -> Snapshot {
    Snapshot {
        count,
        completed,
        date: "2024-02-29".into(),
        ..Snapshot::default()
    }
}

fn active() -> Surface {
    Surface {
        data: today(1, 0),
        ..Surface::default()
    }
}

fn sample_frame(surface: &Surface, side: Placement, scale: f64) -> Frame {
    let mode = surface.mode;
    let countdown = if mode == Mode::List && surface.data.unhandled.is_empty() {
        surface.data.focus(NOW).map(|focus| focus.left(NOW))
    } else {
        None
    };
    let shape = Shape::new(mode, side, surface.data.tasks.len(), countdown.is_some());
    let work = Bounds {
        left: 0,
        top: 0,
        width: 1920,
        height: 1080,
    };
    Frame {
        bounds: shape.bounds(work, Dock { side, offset: 0.5 }, scale),
        mode,
        side,
        scale,
        shape,
        opacity: 1.,
        title_opacity: 1.,
        light: Light::default(),
        countdown,
        overdue: false,
        row_minutes: surface.row_minutes(NOW),
    }
}

#[test]
fn offscreen_rendering_reuses_type_and_removes_private_titles() {
    let mut surface = active();
    let mut renderer = Renderer::default();
    let mut frame = sample_frame(&surface, Placement::Top, 1.);
    let mut draw = |surface: &Surface, frame, dirty| {
        let scene = Scene {
            surface,
            english: true,
            now: NOW,
            hover: None,
            pending: None,
        };
        renderer
            .render(frame, scene, dirty)
            .unwrap()
            .pixels()
            .to_vec()
    };
    let initial = draw(&surface, frame, true);
    let later = Frame {
        light: Light {
            phase: 1.3,
            follow: 0.,
            ..Light::default()
        },
        ..frame
    };
    assert!(frame.same_content(later));
    let shifted = draw(&surface, later, false);
    assert_ne!(initial, shifted);
    let digits = |pixels: &[u32]| {
        pixels
            .chunks_exact(BAR_LENGTH as usize)
            .flat_map(|row| row[31..59].iter().copied())
            .collect::<Vec<_>>()
    };
    assert!(digits(&initial).iter().any(|pixel| pixel & 255 > 180));
    assert_eq!(digits(&initial), digits(&shifted));
    let morph = Frame {
        mode: Mode::List,
        opacity: 0.,
        ..frame
    };
    assert_eq!(digits(&initial), digits(&draw(&surface, morph, true)));
    surface.mode = Mode::List;
    surface.data = Snapshot::read(&board(), &state(), NOW).unwrap();
    frame = sample_frame(&surface, Placement::Top, 1.25);
    let public = draw(&surface, frame, true);
    let mut private = state();
    private["privacy"] = json!(true);
    surface.data = Snapshot::read(&board(), &private, NOW).unwrap();
    frame = sample_frame(&surface, Placement::Top, 1.25);
    let redacted = draw(&surface, frame, true);
    assert_ne!(public, redacted);
    let mut other = board();
    other["today"]["items"][0]["task"]["title"] = json!("Different confidential name");
    surface.data = Snapshot::read(&other, &private, NOW).unwrap();
    assert_eq!(redacted, draw(&surface, frame, true));
}

#[test]
fn relative_time_changes_on_each_tasks_own_minute_boundary() {
    let mut surface = active();
    surface.data = Snapshot::read(&board(), &state(), NOW).unwrap();
    surface.data.tasks[0].due = Some(NOW + 90_000);
    assert_eq!(surface.row_minutes(NOW), [None; ROW_LIMIT]);
    surface.mode = Mode::List;
    assert_eq!(surface.row_minutes(NOW + 29_999)[0], Some(2));
    assert_eq!(surface.row_minutes(NOW + 30_000)[0], Some(1));
    assert_eq!(surface.row_minutes(NOW + 90_000)[0], Some(0));
}

#[test]
fn utc_clock_accepts_leap_days_and_rejects_invalid_runtime_timestamps() {
    assert_eq!(utc_ms(&json!(UTC)), Some(NOW));
    assert_eq!(utc_ms(&json!("1970-01-01T00:00:00Z")), Some(0));
    assert_eq!(utc_ms(&json!("1970-01-01T00:00:00.5Z")), Some(500));
    for invalid in [
        "2025-02-29T00:00:00Z",
        "2024-03-01T24:00:00Z",
        "2024/03/01T00:00:00Z",
        "2024-01-01T00:00:00.badZ",
        "2024-01-01",
    ] {
        assert_eq!(utc_ms(&json!(invalid)), None);
    }
}

#[test]
fn a_fast_pass_or_only_coming_close_never_changes_the_compact_bar() {
    let mut surface = active();
    let frame = sample_frame(&surface, Placement::Top, 1.);
    let outside = Point(frame.bounds.left - 1, frame.bounds.top + 16);
    let inside = Point(frame.bounds.left + 20, frame.bounds.top + 16);
    for (ms, point) in [
        (0, outside),
        (2000, outside),
        (2100, inside),
        (2200, outside),
        (2600, outside),
        (3050, inside),
        (3299, inside),
        (3300, outside),
    ] {
        surface.hover(ms, point, frame.inside(point), 5);
        assert_eq!(surface.mode, Mode::Bar);
        assert_eq!(frame, sample_frame(&surface, Placement::Top, 1.));
    }
    assert!(surface.hover_interval(3300).is_none());
}

#[test]
fn only_a_quarter_second_on_the_actual_capsule_opens_the_list_and_click_is_immediate() {
    let mut surface = active();
    let pointer = Point(25, 15);
    for ms in 0..250 {
        surface.hover(ms, pointer, true, 5);
        assert_eq!(surface.mode, Mode::Bar);
        assert_eq!(surface.hit(pointer), Action::Expand);
        assert_eq!(
            surface.hover_interval(ms),
            Some((250 - ms).clamp(10, 32) as u32)
        );
    }
    surface.hover(250, pointer, true, 5);
    assert_eq!(surface.mode, Mode::List);
    assert!(surface.hover_interval(250).is_none());
    surface.collapse();
    surface.hover(1000, pointer, true, 5);
    surface.expand(1001);
    assert_eq!(surface.mode, Mode::List);
    assert!(surface.hover_interval(1001).is_none());
}

#[test]
fn spring_reverses_continuously_and_settles_after_a_small_overshoot() {
    let mut motion = Motion::default();
    let bar = Shape::new(Mode::Bar, Placement::Top, 1, false);
    let list = Shape::new(Mode::List, Placement::Top, 1, false);
    motion.step(0, bar, 0., true, false);
    assert_eq!(motion.step(10, list, 0., true, false).0, bar);
    let (partial, opacity, light) = motion.step(105, list, 1., true, false);
    assert!((bar.width..list.width).contains(&partial.width));
    assert!(opacity > 0. && opacity < 1. && light.follow > 0. && light.follow < 1.);
    assert_eq!(motion.step(105, bar, 0., true, false).0, partial);
    let bounce = motion.step(301, bar, 0., true, false).0;
    assert!(bounce.width < bar.width && bounce.width > bar.width - 4.);
    assert_eq!(motion.step(500, bar, 0., true, false).0, bar);
}

#[test]
fn manual_expansion_fits_the_footer_before_revealing_text_and_finishes_in_one_motion() {
    for side in [
        Placement::Top,
        Placement::Bottom,
        Placement::Left,
        Placement::Right,
    ] {
        for rows in 0..=ROW_LIMIT {
            let mut motion = Motion::default();
            let bar = Shape::new(Mode::Bar, side, rows, false);
            let list = Shape::new(Mode::List, side, rows, false);
            motion.step(0, bar, 0., true, false);
            for ms in 0..=215 {
                let (shape, opacity, _) = motion.step(1 + ms, list, 0., true, false);
                if opacity > 0. {
                    assert!(shape.width >= list.width - 14.);
                    assert!(shape.height >= list.height - 12.);
                }
                if ms >= 151 {
                    assert_eq!(opacity, 1.);
                }
                if ms == 215 {
                    assert_eq!(shape, list);
                    assert!(!motion.moving);
                }
            }
        }
    }
}

#[test]
fn idle_light_loops_once_in_five_seconds_and_reduced_motion_stops_immediately() {
    let mut motion = Motion::default();
    let bar = Shape::new(Mode::Bar, Placement::Top, 0, false);
    let list = Shape::new(Mode::List, Placement::Top, 0, false);
    let initial = motion.step(0, bar, 0., true, true);
    for tick in (100..5000).step_by(100) {
        let current = motion.step(tick, bar, 0., true, true);
        assert_ne!(current.2, initial.2);
        assert!(!motion.moving);
    }
    assert_eq!(motion.step(5000, bar, 0., true, true), initial);
    let paused = motion.step(5100, list, 1., false, true);
    assert_eq!(paused, (list, 1., initial.2));
    assert_eq!(motion.step(9900, list, -1., false, true), paused);
    assert!(!motion.moving);
}

#[test]
fn premultiplied_corners_and_translucent_shadow_do_not_expand_the_hit_area() {
    for scale in [1., 1.25, 1.5, 2.] {
        let width = px(BAR_LENGTH, scale);
        let height = px(BAR_THICKNESS, scale);
        let bounds = Bounds {
            left: 0,
            top: 0,
            width,
            height,
        };
        let radius = Mode::Bar.radius() as f32;
        assert!(!bounds.inside(Point(0, 0), radius * scale as f32));
        assert!(bounds.inside(Point(width / 2, 0), radius * scale as f32));
        let mut pixels = vec![0; (width * height) as usize];
        Canvas::new(&mut pixels, width, height, scale).body(radius);
        assert_eq!(pixels[0], 0);
        assert!(pixels.iter().any(|pixel| (1..255).contains(&(pixel >> 24))));
        assert_eq!(
            pixels[(width * (height / 2) + width / 2) as usize],
            0xff000000 | BLACK
        );
        let margin = px(MARGIN, scale);
        let width = width + 2 * margin;
        let height = height + 2 * margin;
        pixels.resize((width * height) as usize, 0);
        Canvas::new(&mut pixels, width, height, scale).shadow(radius, margin);
        assert_eq!(pixels[0], 0);
        assert!(pixels.iter().any(|pixel| *pixel > 0));
        for pixel in pixels {
            let opacity = pixel >> 24;
            assert!(opacity < 128);
            assert!([0, 8, 16]
                .into_iter()
                .all(|shift| ((pixel >> shift) & 255) <= opacity));
        }
    }
}

#[test]
fn movement_restarts_dwell_and_leaving_has_a_grace_period() {
    let mut surface = active();
    let pointer = Point(9, 0);
    surface.hover(0, Point(0, 0), true, 5);
    surface.hover(400, pointer, true, 5);
    surface.hover(450, pointer, true, 5);
    assert_eq!(surface.mode, Mode::Bar);
    surface.hover(400 + DWELL_MS, pointer, true, 5);
    assert_eq!(surface.mode, Mode::List);
    surface.hover(900, pointer, false, 5);
    surface.hover(1000, pointer, true, 5);
    surface.hover(1100, pointer, false, 5);
    assert_eq!(surface.mode, Mode::List);
    surface.hover(1100 + LEAVE_MS, pointer, false, 5);
    assert_eq!(surface.mode, Mode::Bar);
}

#[test]
fn an_empty_or_unavailable_board_still_offers_a_real_new_task_action() {
    for data in [Snapshot::default(), today(0, 0), today(0, 2)] {
        let mut surface = Surface {
            data,
            ..Surface::default()
        };
        let pointer = Point(24, 2);
        assert_eq!(surface.data.count, 0);
        assert!(!surface.hidden(NOW));
        assert_eq!(surface.hit(pointer), Action::Expand);
        surface.hover(NOW, pointer, true, 5);
        surface.hover(NOW + 130, pointer, true, 5);
        assert_eq!(surface.mode, Mode::Bar);
        assert_eq!(surface.hit(pointer), Action::Expand);
        surface.hover(NOW + DWELL_MS, pointer, true, 5);
        assert_eq!(surface.mode, Mode::List);
        let footer = header_height(0);
        assert_eq!(surface.hit(Point(200, footer - 1)), Action::Drag);
        assert_eq!(surface.hit(Point(20, footer + 14)), Action::NewTask);
        assert_eq!(surface.hit(Point(200, footer + 14)), Action::Open);
    }
}

#[test]
fn quick_add_has_stable_hit_areas_without_hover_or_preview_expiry() {
    let mut surface = active();
    surface.preview(NOW);
    assert_eq!(
        surface.hit(Point(32, header_height(0) + 10)),
        Action::NewTask
    );
    surface.mode = Mode::Compose;
    surface.editing = true;
    for side in [
        Placement::Top,
        Placement::Bottom,
        Placement::Left,
        Placement::Right,
    ] {
        for scale in [1.0, 1.25, 1.5, 2.0] {
            let f = sample_frame(&surface, side, scale);
            for button in quick::OPTIONS {
                let [x, y, right, bottom] = button.area;
                let p = Point(
                    f.bounds.left + px((x + right) / 2, scale),
                    f.bounds.top + px((y + bottom) / 2, scale),
                );
                assert!(f.interactive(p));
                assert_eq!(surface.hit(f.local(p)), Action::Option(button.option));
            }
            assert_eq!(surface.hit(Point(295, 192)), Action::Submit);
            assert_eq!(surface.hit(Point(330, 25)), Action::Cancel);
            assert_eq!(surface.hit(Point(110, 26)), Action::Ignore);
        }
    }
    surface.hover(NOW + PREVIEW_MS + 1, Point(0, 0), false, 5);
    surface.update(today(0, 1), None, true, NOW + PREVIEW_MS + LEAVE_MS);
    assert_eq!(surface.mode, Mode::Compose);
    assert!(surface.editing);
    surface.hide(NOW + 6000);
    assert!(!surface.editing);
}

#[test]
fn plain_quick_add_keeps_the_literal_title_and_retries_the_same_write() {
    let mut draft = super::super::Draft::default();
    draft.set("  ".into());
    assert!(draft.request("2024-02-29", "", NOW).is_err());
    draft.set("  明天 9 点出门  ".into());
    assert!(draft.request("", "", NOW).is_err());
    let first = draft.request("2024-02-29", "", NOW).unwrap();
    assert_eq!(first.path, "/tasks");
    assert_eq!(first.method, "POST");
    assert_eq!(
        first.body,
        Some(json!({"title": "明天 9 点出门", "scheduledDate": "2024-02-29"}))
    );
    assert!(first.idempotency_key.is_some());
    draft.set("明天 9 点出门".into());
    let retry = draft.request("2024-03-01", "", NOW + 15).unwrap();
    assert_eq!(first.idempotency_key, retry.idempotency_key);
    assert_eq!(first.body, retry.body);
    draft.set("买牛奶".into());
    let changed = draft.request("2024-03-01", "", NOW + 26).unwrap();
    assert_ne!(first.idempotency_key, changed.idempotency_key);
    assert_eq!(changed.body.unwrap()["scheduledDate"], "2024-03-01");
}

#[test]
fn preview_cancels_snooze_then_restores_click_and_hover_without_sample_tasks() {
    let mut surface = Surface::default();
    surface.hide(NOW - 1);
    surface.preview(NOW);
    assert!(!surface.hidden(NOW));
    assert!(surface.data.tasks.is_empty());
    assert_eq!(surface.data.count, 0);
    let pointer = Point(0, 0);
    surface.hover(NOW + 4999, pointer, false, 5);
    assert_eq!(surface.mode, Mode::List);
    surface.hover(NOW + 5000, pointer, false, 5);
    assert_eq!(surface.mode, Mode::Bar);
    assert_eq!(surface.hit(pointer), Action::Expand);
    surface.hover(NOW + 6000, pointer, true, 5);
    surface.hover(NOW + 6000 + DWELL_MS, pointer, true, 5);
    assert_eq!(surface.mode, Mode::List);
}

#[test]
fn preview_tracks_real_data_and_does_not_collapse_under_the_pointer() {
    let mut surface = Surface::default();
    surface.preview(NOW);
    let data = Snapshot::read(&board(), &state(), NOW).unwrap();
    let reminder = Reminder::read(&event(), &board(), &data, NOW);
    surface.update(data, reminder, true, NOW + 400);
    assert_eq!(surface.mode, Mode::List);
    assert_eq!(
        surface.hit(Point(12, HEADER)),
        Action::Complete("t_1".into(), 7)
    );
    let pointer = Point(100, HEADER);
    surface.hover(NOW + 5000, pointer, true, 5);
    assert_eq!(surface.mode, Mode::List);
    surface.hover(NOW + 6000, pointer, false, 5);
    surface.hover(NOW + 6000 + LEAVE_MS, pointer, false, 5);
    assert_eq!(surface.mode, Mode::Bar);
}

#[test]
fn preview_never_bypasses_privacy_quiet_or_visibility_guards() {
    let mut surface = active();
    surface.preview(NOW);
    let private = json!({"privacy":true, "quiet":true, "focus":null});
    let data = Snapshot::read(&board(), &private, NOW).unwrap();
    surface.update(data, None, false, NOW + 100);
    assert_eq!(surface.mode, Mode::List);
    assert!(surface.data.tasks.is_empty());
    assert!(surface.reminder.is_none());
    assert_eq!(surface.hit(Point(200, header_height(0))), Action::Open);
    surface.hide(NOW + 200);
    assert!(surface.hidden(NOW + 201));
    assert_eq!(surface.mode, Mode::Bar);
    for (panel, fullscreen) in [(true, false), (false, true)] {
        surface.panel = panel;
        surface.fullscreen = fullscreen;
        surface.preview(NOW + 300);
        assert!(surface.hidden(NOW + 300));
        assert_eq!(surface.mode, Mode::Bar);
    }
}

#[test]
fn docking_uses_each_work_area_and_its_own_scale() {
    let work = Bounds {
        left: -2000,
        top: -100,
        width: 1920,
        height: 990,
    };
    for (pointer, side) in [
        (Point(-1500, -98), Placement::Top),
        (Point(-1500, 888), Placement::Bottom),
        (Point(-1998, 300), Placement::Left),
        (Point(-82, 300), Placement::Right),
    ] {
        assert_eq!(work.nearest(pointer, Placement::Top), side);
        let dock = Dock { side, offset: 0.5 };
        let bar = work.dock(dock, Mode::Bar, 0, 1.5);
        let horizontal = matches!(side, Placement::Top | Placement::Bottom);
        assert_eq!(
            (bar.width, bar.height),
            if horizontal { (96, 48) } else { (48, 96) }
        );
        let expanded = work.dock(dock, Mode::List, 0, 1.5);
        assert!(expanded.contains(Point(bar.left, bar.top), 0));
        assert!(expanded.contains(Point(bar.left + bar.width - 1, bar.top + bar.height - 1), 0));
        let bounds = work.dock(dock, Mode::List, 5, 1.5);
        assert_eq!(bounds.width, 540);
        assert!(work.contains(Point(bounds.left, bounds.top), 0));
        assert!(work.contains(
            Point(
                bounds.left + bounds.width - 1,
                bounds.top + bounds.height - 1
            ),
            0
        ));
        match side {
            Placement::Top => assert_eq!(bounds.top, -88),
            Placement::Bottom => assert_eq!(bounds.top + bounds.height, 878),
            Placement::Left => assert_eq!(bounds.left, -1988),
            Placement::Right => assert_eq!(bounds.left + bounds.width, -92),
        }
    }
    let small = Bounds {
        width: 220,
        height: 150,
        ..work
    };
    let dock = Dock {
        side: Placement::Right,
        offset: 0.5,
    };
    assert_eq!(small.dock(dock, Mode::List, 5, 2.0), small);
}

#[test]
fn dragging_tracks_both_axes_and_only_the_release_selects_an_edge() {
    let work = Bounds {
        left: -1600,
        top: -40,
        width: 1600,
        height: 1000,
    };
    let start = Dock {
        side: Placement::Top,
        offset: 0.5,
    };
    let bar = work.dock(start, Mode::Bar, 0, 1.0);
    let origin = Point(-780, -16);
    let grip = Grip::new(origin, bar, start.side, 1.0);
    for pointer in [
        Point(-1040, 185),
        Point(-832, 430),
        Point(-12, 600),
        Point(-888, 954),
    ] {
        let floating = grip.floating(pointer, 1.0);
        assert_eq!(floating.left, bar.left + pointer.0 - origin.0);
        assert_eq!(floating.top, bar.top + pointer.1 - origin.1);
        assert_eq!((floating.width, floating.height), (64, 32));
        assert!(floating.contains(pointer, 0));
    }
    let release = Point(-1040, 185);
    let moved = grip.release(work, release, 1.0);
    let next = work.dock(moved, Mode::Bar, 0, 1.0);
    assert_eq!(next.left, bar.left + release.0 - origin.0);
    assert_eq!(next.top, bar.top);
    for (pointer, expected) in [
        (Point(-1560, 300), Placement::Left),
        (Point(-100, 510), Placement::Right),
        (Point(-480, 702), Placement::Bottom),
        (Point(-820, 30), Placement::Top),
    ] {
        let dock = grip.release(work, pointer, 1.0);
        let result = work.dock(dock, Mode::Bar, 0, 1.0);
        assert_eq!(dock.side, expected);
        match expected {
            Placement::Left => assert_eq!(result.left, -1592),
            Placement::Right => assert_eq!(result.left + result.width, -8),
            Placement::Bottom => assert_eq!(result.top + result.height, 952),
            Placement::Top => assert_eq!(result.top, -32),
        }
    }
    let scaled = grip.release(work, Point(-840, -10), 1.5);
    let result = work.dock(scaled, Mode::Bar, 0, 1.5);
    assert_eq!(result.left + result.width / 2, -870);
}

#[test]
fn only_exact_ties_prefer_the_old_edge_and_the_taskbar_counts_as_the_work_area_boundary() {
    let work = Bounds {
        left: 0,
        top: 0,
        width: 1920,
        height: 1040,
    };
    let grip = Grip::new(Point(0, 0), Bounds::default(), Placement::Top, 1.0);
    let top = grip.release(work, Point(3, 3), 1.0);
    assert_eq!(
        top,
        Dock {
            side: Placement::Top,
            offset: 0.0
        }
    );
    let left = grip.release(work, Point(3, 4), 1.0);
    assert_eq!(
        left,
        Dock {
            side: Placement::Left,
            offset: 0.0
        }
    );
    assert_eq!(work.nearest(Point(3, 3), left.side), left.side);
    assert_eq!(work.nearest(Point(9, 3), left.side), top.side);
    assert_eq!(
        work.nearest(Point(960, 520), Placement::Bottom),
        Placement::Bottom
    );
    let bottom = grip.release(work, Point(1915, 1050), 1.0);
    assert_eq!(
        bottom,
        Dock {
            side: Placement::Bottom,
            offset: 1.0
        }
    );
    let tiny = Bounds {
        width: 100,
        height: 90,
        ..work
    };
    let dock = grip.release(tiny, Point(3, 1), 2.0);
    assert_eq!(dock.offset, 0.5);
    assert_eq!(tiny.dock(dock, Mode::List, 5, 2.0), tiny);
}

#[test]
fn free_drag_tracks_the_grab_across_mixed_dpi_and_centers_outlying_header_presses() {
    let bar = sample_frame(&active(), Placement::Right, 1.).bounds;
    let grip = Grip::new(Point(bar.left + 6, bar.top + 40), bar, Placement::Right, 1.);
    let pointer = Point(-620, -150);
    let floating = grip.floating(pointer, 1.5);
    assert_eq!((floating.left, floating.top), (-629, -210));
    assert_eq!((floating.width, floating.height), (48, 96));
    let expanded = sample_frame(
        &Surface {
            mode: Mode::List,
            ..active()
        },
        Placement::Right,
        1.,
    );
    let header = Grip::new(
        Point(expanded.bounds.left + 22, expanded.bounds.top + 28),
        expanded.bounds,
        Placement::Right,
        1.,
    );
    let centered = header.floating(pointer, 2.);
    assert_eq!(centered.left + centered.width / 2, pointer.0);
    assert_eq!(centered.top + centered.height / 2, pointer.1);
    let work = Bounds {
        left: -1600,
        top: -410,
        width: 1600,
        height: 980,
    };
    let dock = grip.release(work, pointer, 1.5);
    assert_eq!(dock.side, Placement::Top);
    let result = work.dock(dock, Mode::Bar, 0, 1.5);
    assert_eq!(result.left + result.width / 2, pointer.0);
    assert_eq!(result.top, work.top + 12);
}

#[test]
fn drag_stays_visible_at_the_desktop_boundary_but_moves_continuously_across_a_seam() {
    let main = Bounds {
        left: 0,
        top: 0,
        width: 1920,
        height: 1040,
    };
    let other = Bounds {
        left: -1280,
        top: -120,
        width: 1280,
        height: 800,
    };
    let grip = Grip::new(Point(0, 0), Bounds::default(), Placement::Top, 1.);
    let position = |point, work| {
        grip.floating(point, 1.)
            .keep_visible(point, work, [main, other].into_iter())
    };
    assert_eq!(position(Point(-1, 240), other).left, -33);
    assert_eq!(position(Point(0, 240), main).left, -32);
    assert_eq!(position(Point(0, 960), main).left, 0);
    assert_eq!(position(Point(-1279, -120), other).left, -1280);
    assert_eq!(position(Point(-1279, -120), other).top, -120);
    assert_eq!(position(Point(1919, 1060), main).left, 1920 - BAR_LENGTH);
    assert_eq!(position(Point(1919, 1060), main).top, 1040 - BAR_THICKNESS);
}

#[test]
fn landing_starts_at_release_and_rotates_only_as_it_glides_to_the_selected_edge() {
    let pointer = Point(500, 380);
    let grip = Grip::new(pointer, Bounds::default(), Placement::Right, 1.);
    let work = Bounds {
        left: 0,
        top: 0,
        width: 1920,
        height: 1040,
    };
    let dock = grip.release(work, pointer, 1.);
    assert_eq!(dock.side, Placement::Top);
    let target = Shape::new(Mode::Bar, dock.side, 0, false);
    let destination = target.bounds(work, dock, 1.);
    let landing = Landing::new(
        grip.side,
        pointer,
        grip.floating(pointer, 1.),
        destination,
        NOW,
    );
    let (initial, start) = landing.frame(NOW, target).unwrap();
    assert_eq!(start, grip.floating(pointer, 1.));
    assert_eq!(initial, Shape::new(Mode::Bar, Placement::Right, 0, false));
    let (shape, moving) = landing.frame(NOW + 50, target).unwrap();
    assert!(moving.top > destination.top && moving.top < start.top);
    assert!(shape.width > initial.width && shape.width < target.width);
    for elapsed in (0..320).step_by(16) {
        let (_, frame) = landing.frame(NOW + elapsed, target).unwrap();
        assert!(frame.top >= destination.top - 2);
    }
    assert!(landing.frame(NOW + 320, target).is_none());
    assert!(landing.matches(destination));
    assert!(!landing.matches(start));
    assert!(landing.blocks_hover(Point(502, 378), 5));
    assert!(!landing.blocks_hover(Point(506, 380), 5));
}

#[test]
fn only_the_handle_or_capsule_can_start_a_drag_not_tasks_or_quick_add() {
    use super::super::Press;
    let origin = Point(20, 20);
    let grip = Grip::new(origin, Bounds::default(), Placement::Top, 1.);
    for action in [
        Action::Drag,
        Action::Expand,
        Action::NewTask,
        Action::Complete("id".into(), 1),
        Action::Submit,
    ] {
        let eligible = matches!(action, Action::Drag | Action::Expand);
        let mut press = Press {
            origin,
            grip,
            action,
            moved: Point(26, 20).moved(origin, 6),
        };
        assert!(!press.dragging());
        press.moved = Point(20, 27).moved(origin, 6);
        assert_eq!(press.dragging(), eligible);
    }
}

#[test]
fn relative_anchors_keep_the_whole_list_visible_on_mixed_dpi_screens() {
    for (work, scale) in [
        (
            Bounds {
                left: -1920,
                top: -160,
                width: 1920,
                height: 1040,
            },
            1.0,
        ),
        (
            Bounds {
                left: 0,
                top: 0,
                width: 2560,
                height: 1392,
            },
            1.5,
        ),
        (
            Bounds {
                left: 2560,
                top: -600,
                width: 1511,
                height: 2121,
            },
            2.0,
        ),
    ] {
        let gap = px(GAP, scale);
        for side in [
            Placement::Top,
            Placement::Bottom,
            Placement::Left,
            Placement::Right,
        ] {
            for offset in [0.0, 0.23, 0.5, 0.82, 1.0] {
                let dock = Dock { side, offset };
                let bar = work.dock(dock, Mode::Bar, 0, scale);
                let (start, length) = match side {
                    Placement::Top | Placement::Bottom => (bar.left - work.left, work.width),
                    _ => (bar.top - work.top, work.height),
                };
                let travel = length - 2 * gap - px(BAR_LENGTH, scale);
                assert!((f64::from(start - gap) - offset * f64::from(travel)).abs() <= 0.5);
                let expanded = Shape::new(Mode::List, side, 5, false).bounds(work, dock, scale);
                assert!(expanded.contains(Point(bar.left, bar.top), 0));
                assert!(
                    expanded.contains(Point(bar.left + bar.width - 1, bar.top + bar.height - 1), 0)
                );
                assert!(expanded.left >= work.left + gap && expanded.top >= work.top + gap);
                assert!(expanded.left + expanded.width <= work.left + work.width - gap);
                assert!(expanded.top + expanded.height <= work.top + work.height - gap);
            }
        }
    }
}

#[test]
fn dropping_on_another_screen_preserves_follow_and_only_moves_explicit_pins() {
    use super::super::{select_screen, Screen, Selection, Settings, HMONITOR};
    let screen = |id: usize| Screen {
        handle: HMONITOR(id as _),
        display: Selection {
            id: id.to_string(),
            name: format!("Display {id}"),
        },
        primary: id == 1,
        scale: 1.0,
        work: Bounds::default(),
    };
    let screens = [screen(1), screen(2)];
    let main = screens[0].handle;
    let other = screens[1].handle;
    let mut settings = Settings::default();
    let dock = Dock {
        side: Placement::Right,
        offset: 0.75,
    };
    assert_eq!(
        select_screen(&screens, other, Some(main), None, false),
        Some(0)
    );
    assert_eq!(
        select_screen(&screens, other, Some(main), None, true),
        Some(1)
    );
    dock.apply(&mut settings, screens[1].display.clone());
    let saved: Settings = serde_json::from_value(serde_json::to_value(&settings).unwrap()).unwrap();
    assert_eq!(Dock::configured(&saved), dock);
    assert_eq!(saved.notch_display, None);
    assert_eq!(
        select_screen(&screens, other, None, saved.notch_display.as_ref(), false),
        Some(1)
    );
    assert_eq!(
        select_screen(&screens, main, None, saved.notch_display.as_ref(), false),
        Some(0)
    );
    settings.notch_display = Some(screens[0].display.clone());
    assert_eq!(
        select_screen(
            &screens,
            other,
            Some(main),
            settings.notch_display.as_ref(),
            true
        ),
        Some(1)
    );
    dock.apply(&mut settings, screens[1].display.clone());
    assert_eq!(settings.notch_display.as_ref(), Some(&screens[1].display));
    assert_eq!(
        select_screen(&screens, main, None, settings.notch_display.as_ref(), false),
        Some(1)
    );
    assert_eq!(
        select_screen(
            &screens[..1],
            main,
            None,
            settings.notch_display.as_ref(),
            false
        ),
        Some(0)
    );
}

#[test]
fn sliding_reuses_the_existing_bitmap_and_shadow_but_rotating_does_not() {
    let frame = sample_frame(&active(), Placement::Top, 1.5);
    let mut moved = frame;
    moved.bounds.left -= 492;
    moved.bounds.top += 156;
    assert!(frame.same_content(moved) && frame.same_shadow(moved));
    let rotated = sample_frame(&active(), Placement::Left, 1.5);
    assert!(!frame.same_content(rotated) && !frame.same_shadow(rotated));
}

#[test]
fn panel_fullscreen_and_temporary_hide_suppress_automatic_surfaces() {
    let mut surface = active();
    surface.hide(NOW);
    assert!(surface.hidden(NOW + 1_799_999));
    assert!(!surface.hidden(NOW + 1_800_000));
    for (panel, fullscreen) in [(false, false), (true, false), (false, true)] {
        let now = if panel || fullscreen {
            NOW + HIDE_MS
        } else {
            NOW
        };
        surface.panel = panel;
        surface.fullscreen = fullscreen;
        surface.data = today(1, 0);
        surface.update(today(0, 1), None, false, now);
        assert!(surface.hidden(now));
        assert_eq!(surface.data.count, 0);
        assert_eq!(surface.mode, Mode::Bar);
    }
}

#[test]
fn completion_is_short_and_is_not_triggered_by_deletion_or_rollover() {
    let mut surface = active();
    surface.update(today(0, 1), None, false, NOW);
    assert_eq!(surface.mode, Mode::Celebration);
    assert!(!surface.hidden(NOW));
    surface.hover(NOW + 1800, Point(0, 0), false, 5);
    assert_eq!(surface.data.count, 0);
    assert_eq!(surface.mode, Mode::Bar);
    assert_eq!(surface.hit(Point(12, 3)), Action::Expand);
    let mut tomorrow = today(0, 1);
    tomorrow.date = "2024-03-01".into();
    for next in [tomorrow, today(0, 0)] {
        let mut surface = active();
        surface.update(next, None, false, NOW);
        assert_eq!(surface.data.count, 0);
        assert_eq!(surface.mode, Mode::Bar);
    }
    let mut surface = active();
    surface.update(today(0, 1), None, false, NOW);
    surface.update(today(1, 1), None, false, NOW + 100);
    assert_eq!(surface.mode, Mode::Bar);
}

#[test]
fn five_rows_limit_does_not_hide_count_or_overdue_tasks() {
    let mut board = board();
    let item = board["today"]["items"][0].clone();
    board["today"]["items"] = json!(vec![item; 6]);
    board["today"]["items"][5]["section"] = json!("overdue");
    let data = Snapshot::read(&board, &state(), NOW).unwrap();
    assert_eq!(data.count, 6);
    assert_eq!(data.tasks.len(), ROW_LIMIT);
    assert!(data.overdue(NOW));
    assert!(!data.tasks[0].overdue_at(NOW));
}

#[test]
fn approaching_reminder_and_due_deadline_advance_without_new_http_calls() {
    let data = Snapshot::read(&board(), &state(), NOW - 90_000).unwrap();
    assert!(data.progress(NOW - 60_001).is_none());
    assert!(data.progress(NOW - 60_000).is_some());
    assert!(data.progress(NOW + 1).is_none());
    assert!(!data.overdue(NOW + 59_999));
    assert!(data.overdue(NOW + 60_000));
    assert!(data.tasks[0].overdue_at(NOW + 60_000));
}

#[test]
fn privacy_removes_titles_and_quiet_blocks_summaries() {
    let mut mode = state();
    mode["privacy"] = json!(true);
    mode["focus"] = json!({"title":"Private focus", "remainingSeconds":5, "paused":true});
    let private = Snapshot::read(&board(), &mode, NOW).unwrap();
    assert!(private.tasks.is_empty());
    assert_eq!(private.count, 1);
    assert_eq!(private.focus(NOW).unwrap().title, "");
    assert!(Reminder::read(&event(), &board(), &private, NOW).is_none());
    let mode = json!({"privacy": false, "quiet": true, "focus": null});
    let quiet = Snapshot::read(&board(), &mode, NOW - 100).unwrap();
    assert!(quiet.progress(NOW).is_none());
    assert!(Reminder::read(&event(), &board(), &quiet, NOW).is_none());
    assert!(Snapshot::read(&board(), &json!({}), NOW).is_none());
}

#[test]
fn focus_only_counts_down_while_running_then_returns_to_the_idle_bar() {
    let mut board = board();
    board["today"]["items"] = json!([]);
    let mut mode = state();
    for paused in [false, true] {
        mode["focus"] = json!({"title": "Read", "remainingSeconds": 5, "paused": paused});
        let data = Snapshot::read(&board, &mode, NOW).unwrap();
        let focus = data.focus(NOW).unwrap();
        assert_eq!(focus.left(NOW + 2200), if paused { 5 } else { 3 });
        let surface = Surface {
            data,
            ..Surface::default()
        };
        assert!(surface.data.focus(NOW).is_some());
        assert_eq!(surface.data.focus(NOW + 5000).is_some(), paused);
    }
}

#[test]
fn stale_or_retargeted_reminders_never_reveal_a_task() {
    let data = today(1, 0);
    for now in [NOW - 5001, NOW + 120_000] {
        assert!(Reminder::read(&event(), &board(), &data, now).is_none());
    }
    for (key, value) in [
        ("id", "t_2"),
        ("status", "done"),
        ("reminderAt", "2024-03-01T01:00:00Z"),
    ] {
        let mut board = board();
        board["all"][0][key] = json!(value);
        assert!(Reminder::read(&event(), &board, &data, NOW).is_none());
    }
}

#[test]
fn summary_does_not_replay_or_replace_an_open_list() {
    let mut surface = active();
    let reminder = || Reminder::read(&event(), &board(), &today(1, 0), NOW);
    surface.update(today(1, 0), reminder(), true, NOW);
    assert_eq!(surface.mode, Mode::Summary);
    assert_eq!(surface.reminder.as_ref().unwrap().cue_id, "r_1");
    assert_eq!(surface.hit(Point(15, 15)), Action::Task("t_1".into()));
    surface.update(today(1, 0), reminder(), false, NOW + 3000);
    surface.hover(NOW + 5000, Point(0, 0), false, 5);
    assert_eq!(surface.mode, Mode::Bar);
    surface.update(today(1, 0), reminder(), false, NOW + 6000);
    assert_eq!(surface.mode, Mode::Bar);
    surface.mode = Mode::List;
    surface.update(today(1, 0), reminder(), true, NOW + 7000);
    assert_eq!(surface.mode, Mode::List);
}

#[test]
fn list_targets_the_visible_task_version_and_separates_footer_actions() {
    let mut surface = active();
    surface.data = Snapshot::read(&board(), &state(), NOW).unwrap();
    surface.mode = Mode::List;
    assert_eq!(surface.hit(Point(10, 20)), Action::Drag);
    assert_eq!(
        surface.hit(Point(12, HEADER)),
        Action::Complete("t_1".into(), 7)
    );
    assert_eq!(surface.hit(Point(100, HEADER)), Action::Task("t_1".into()));
    assert_eq!(
        surface.hit(Point(WIDTH - 12, HEADER)),
        Action::Reschedule("t_1".into())
    );
    assert_eq!(surface.hit(Point(20, HEADER + ROW)), Action::NewTask);
    assert_eq!(surface.hit(Point(200, HEADER + ROW)), Action::Open);
}
