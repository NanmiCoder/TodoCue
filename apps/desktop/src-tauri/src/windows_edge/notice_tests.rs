use super::*;
use crate::windows_edge::{
    actions::{custom_minutes, TaskChange},
    motion::{notice_moving, title_opacity},
    window::Popup,
};
use windows::Win32::UI::WindowsAndMessaging::IsWindowVisible;

#[path = "storyboard.rs"]
mod storyboard;

#[test]
fn delayed_review_and_completion_follow_the_native_frame_sequence() {
    let (mut board, state) = queue();
    let urgent = board["all"][1].clone();
    board["today"]["items"]
        .as_array_mut()
        .unwrap()
        .push(json!({"task":urgent,"section":"must"}));
    let mut surface = Surface {
        data: Snapshot::read(&board, &super::state(), NOW - 1200).unwrap(),
        ..Surface::default()
    };
    let mut motion = Motion::default();
    let mut renderer = Renderer::default();
    let output = std::env::var_os("TODOCUE_EDGE_MOVIE").map(std::path::PathBuf::from);
    let mut previous: Option<Frame> = None;
    let mut stages = Vec::new();
    for index in 0..=660 {
        let tick = (index * 1000 + 30) / 60;
        let now = NOW + tick - 1200;
        match tick {
            1200 => deliver(&mut surface, &board, &state, true, now),
            8500 => surface.expand(now),
            9500 => {
                let change =
                    TaskChange::prepare(surface.hit(Point(40, 108)), &surface, now).unwrap();
                let task = json!({"id":"t_2","status":"done","version":4,"title":urgent["title"]});
                assert!(change.accept(
                    &mut surface,
                    &json!({"status":200,"body":{"task":task}}),
                    now
                ));
            }
            _ => {}
        }
        surface.hover(now, Point(0, 0), false, 5);
        let mode = surface.mode;
        if stages.last() != Some(&mode) {
            stages.push(mode);
        }
        motion.gather = surface.automatic && notice_moving(&surface, now);
        let scale = 2.;
        let mut frame = sample_frame(&surface, Placement::Top, scale);
        (frame.shape, frame.opacity, frame.light) =
            motion.step(tick, frame.shape, 0., true, mode == Mode::Bar);
        frame.bounds.width = (frame.shape.width * scale as f32).round() as i32;
        frame.bounds.height = (frame.shape.height * scale as f32).round() as i32;
        if frame.mode == Mode::Summary && frame.opacity > 0. {
            assert!(frame.shape.width > 346. && frame.shape.height > 130.);
        }
        frame.light.illuminate(&surface, now, false, true);
        frame.title_opacity = title_opacity(&surface, now, false);
        assert!(frame.shape.width.is_finite() && frame.shape.height.is_finite());
        assert!((0. ..=1.).contains(&frame.opacity));
        if let Some(folder) = &output {
            if previous == Some(frame) && tick != 9000 {
                continue;
            }
            let hover = (9000..9500)
                .contains(&tick)
                .then(|| surface.hit(Point(40, 108)));
            let scene = Scene {
                surface: &surface,
                english: false,
                now,
                hover: hover.as_ref(),
                pending: None,
            };
            let bitmap = renderer
                .render(
                    frame,
                    scene,
                    tick == 9000 || previous.is_none_or(|old| !old.same_content(frame)),
                )
                .unwrap();
            let margin = px(MARGIN, scale);
            let width = bitmap.width + margin * 2;
            let height = bitmap.height + margin * 2;
            let mut shade = vec![0; (width * height) as usize];
            Canvas::new(&mut shade, width, height, scale).shadow(frame.shape.radius, margin);
            let file = folder.join(format!("{tick:05}-{width}x{height}.bgra"));
            let bytes: Vec<_> = shade
                .iter()
                .chain(bitmap.pixels().iter())
                .flat_map(|pixel| pixel.to_le_bytes())
                .collect();
            std::fs::write(file, bytes).unwrap();
            previous = Some(frame);
        }
    }
    assert_eq!(
        stages,
        [
            Mode::Bar,
            Mode::Summary,
            Mode::Bar,
            Mode::Summary,
            Mode::Receipt,
            Mode::Bar
        ]
    );
    assert_eq!(surface.data.count, 1);
    assert_eq!(surface.data.unhandled.len(), 1);
}

#[test]
fn summary_text_stays_hidden_until_all_buttons_fit_on_every_edge() {
    for side in [
        Placement::Top,
        Placement::Bottom,
        Placement::Left,
        Placement::Right,
    ] {
        for source in [Mode::Bar, Mode::Receipt] {
            let mut motion = Motion::default();
            let start = Shape::new(source, side, 0, false);
            motion.step(0, start, 0., true, false);
            motion.gather = true;
            let summary = Shape::new(Mode::Summary, side, 0, false);
            for tick in 1..=450 {
                let (shape, opacity, _) = motion.step(tick, summary, 0., true, false);
                if opacity > 0. {
                    assert!(shape.width > 346. && shape.height > 130.);
                }
                if tick >= 340 {
                    assert_eq!(opacity, 1.);
                }
            }
        }
    }
}

#[tokio::test(flavor = "current_thread")]
#[ignore = "requires npm run build or TODOCUE_VERIFY_RUNTIME pointing to a packaged runtime"]
async fn runtime_reminder_round_trip() {
    use crate::{
        runtime::{Connection, Request, Runtime, SseParser},
        windows_edge,
    };
    use futures_util::StreamExt;
    use std::{
        io::{BufRead, BufReader},
        os::windows::process::CommandExt,
        path::{Path, PathBuf},
        process::{Command, Stdio},
        time::Duration,
    };
    let root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .ancestors()
        .nth(3)
        .unwrap();
    let packaged = std::env::var_os("TODOCUE_VERIFY_RUNTIME").map(PathBuf::from);
    let node = packaged.as_ref().map_or_else(
        || PathBuf::from("node"),
        |folder| folder.join("bin/node.exe"),
    );
    let started = windows_edge::now_ms();
    let mut child = Command::new(node)
        .arg(root.join("scripts/tests/fixtures/edge-runtime.mjs"))
        .current_dir(packaged.as_deref().unwrap_or(root))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .creation_flags(0x08000000)
        .spawn()
        .unwrap();
    let mut line = String::new();
    BufReader::new(child.stdout.take().unwrap())
        .read_line(&mut line)
        .unwrap();
    let home = PathBuf::from(line.trim());
    assert!(
        home.is_absolute()
            && home
                .file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with("todocue-native-reminders-")
    );
    let connection: Connection =
        serde_json::from_slice(&std::fs::read(home.join("connection.json")).unwrap()).unwrap();
    crate::runtime::validate_connection(&connection).unwrap();
    let runtime = Runtime::new(home);
    let mut events = reqwest::Client::new()
        .get(format!("{}/v1/events", connection.base_url))
        .bearer_auth(&connection.token)
        .header("Last-Event-ID", "0")
        .header("X-TodoCue-Desktop", "1")
        .timeout(Duration::from_secs(6))
        .send()
        .await
        .unwrap()
        .bytes_stream();
    let mut parser = SseParser::default();
    let cue = loop {
        let bytes = events.next().await.unwrap().unwrap();
        if let Some(event) = parser
            .feed(&bytes)
            .into_iter()
            .find(|event| event["type"] == "reminder.fired")
        {
            break event;
        }
    };
    drop(events);
    assert_eq!(cue["related"]["count"], "4");
    let get = |path: &str| {
        runtime.request(Request {
            method: "GET".into(),
            path: path.to_owned(),
            body: None,
            idempotency_key: None,
        })
    };
    let mut surface = Surface::default();
    for (step, horizontal) in [40, 122, 226, 330].into_iter().enumerate() {
        let board = get("/board").await.unwrap();
        let state = get("/desktop/state").await.unwrap();
        let now = windows_edge::now_ms();
        let update = windows_edge::read(
            &board["body"],
            &state["body"],
            Some(&cue),
            step == 0,
            started,
        )
        .unwrap();
        if step == 0 {
            let stale =
                windows_edge::read(&board["body"], &state["body"], Some(&cue), true, now + 1)
                    .unwrap();
            assert!(!stale.fresh);
        }
        surface.update(update.data, update.reminder, update.fresh, now);
        if step > 0 {
            surface.collapse();
            surface.expand(now);
        }
        assert_eq!(surface.mode, Mode::Summary);
        assert_eq!(surface.data.unhandled.len(), 4 - step);
        assert_eq!(surface.reminder.as_ref().unwrap().urgent, step == 0);
        let action = match surface.hit(Point(horizontal, 110)) {
            Action::Custom(id, version) => {
                Action::Snooze(id, version, custom_minutes("17").unwrap())
            }
            action => action,
        };
        let change = TaskChange::prepare(action, &surface, now).unwrap();
        let response = runtime.request(change.request()).await.unwrap();
        assert!(change.accept(&mut surface, &response, now));
        assert_eq!(surface.mode, Mode::Receipt);
        assert_eq!(surface.data.count, 3);
        let stale = runtime.request(change.request()).await.unwrap();
        assert_eq!(stale["status"], 409);
        assert!(!change.accept(&mut surface, &stale, now));
    }
    assert_eq!(
        get("/desktop/state").await.unwrap()["body"]["unhandled"],
        json!([])
    );
    // Use the same hit tests, draft and idempotency key as a real quick add.
    surface.mode = Mode::Compose;
    surface.editing = true;
    surface.draft.set("Review edge reminder".into());
    let zone = &surface.data.timezone;
    assert_eq!(zone, "UTC");
    for point in [Point(302, 76), Point(160, 112)] {
        let Action::Option(option) = surface.hit(point) else {
            panic!("quick add control")
        };
        surface.draft.choose(option, zone, started).unwrap();
    }
    let add = surface
        .draft
        .request(&surface.data.date, zone, started)
        .unwrap();
    let saved = runtime.request(add).await.unwrap();
    assert_eq!(saved["status"], 201);
    let task = &saved["body"]["task"];
    assert_eq!(task["priority"], "high");
    assert_eq!(task["scheduledDate"], surface.data.date);
    assert_eq!(utc_ms(&task["reminderAt"]), Some(started + 600_000));
    let duplicate = surface
        .draft
        .request(&surface.data.date, zone, started + 100)
        .unwrap();
    let retry = runtime.request(duplicate).await.unwrap();
    assert_eq!(retry["body"]["task"]["id"], task["id"]);
    let read = get(&format!("/tasks/{}", task["id"].as_str().unwrap()))
        .await
        .unwrap();
    assert_eq!(read["body"]["task"], *task);
    assert_eq!(read["body"]["reminder"]["fireAt"], task["reminderAt"]);
    assert_eq!(read["body"]["reminder"]["status"], "pending");

    // A new draft after save starts with no inherited choices. Use the actual
    // Tomorrow control, replace HH:mm as the EDIT does, and rebuild the list.
    surface.draft = Default::default();
    surface.draft.set("次日评审".into());
    for point in [Point(307, 74), Point(154, 150)] {
        let Action::Option(choice) = surface.hit(point) else {
            panic!("priority or date control")
        };
        surface.draft.choose(choice, zone, started).unwrap();
    }
    let tomorrow = surface
        .data
        .date
        .parse::<jiff::civil::Date>()
        .unwrap()
        .tomorrow()
        .unwrap();
    assert_eq!(surface.draft.clock, format!("{tomorrow} 09:00"));
    surface.draft.set_clock(format!("{tomorrow} 09:30"));
    let request = surface
        .draft
        .request(&surface.data.date, zone, started)
        .unwrap();
    assert_eq!(surface.hit(Point(294, 194)), Action::Submit);
    let response = runtime.request(request).await.unwrap();
    assert_eq!(response["status"], 201);
    let saved = &response["body"]["task"];
    assert_eq!(saved["scheduledDate"], surface.data.date);
    assert_eq!(saved["reminderAt"], format!("{tomorrow}T09:30:00.000Z"));
    let board = get("/board").await.unwrap();
    let state = get("/desktop/state").await.unwrap();
    let back = windows_edge::read(&board["body"], &state["body"], None, false, started).unwrap();
    let row = back
        .data
        .tasks
        .iter()
        .find(|row| row.id == saved["id"])
        .unwrap();
    assert_eq!(row.title, "次日评审");
    assert_eq!(row.priority.label(false), Some("紧急"));
    assert_eq!(
        row.reminder_label,
        Some(tomorrow.strftime("%m-%d 09:30").to_string())
    );
    drop(child.stdin.take());
    assert!(child.wait().unwrap().success());
}

fn draw_notice(surface: &Surface, scale: f64, age: u64, english: bool, name: &str) {
    let mut popup = Popup::default();
    popup.create().unwrap();
    let mut frame = sample_frame(surface, Placement::Top, scale);
    frame.light = light(surface, age);
    frame.title_opacity = title_opacity(surface, NOW + age, false);
    let mut renderer = Renderer::default();
    let scene = Scene {
        surface,
        english,
        now: NOW + age,
        hover: None,
        pending: None,
    };
    let bitmap = renderer.render(frame, scene, true).unwrap();
    assert!(bitmap.present(popup.hwnd, -10, 22));
    assert!(!unsafe { IsWindowVisible(popup.hwnd) }.as_bool());
    let width = bitmap.width;
    let height = bitmap.height;
    let pixels = bitmap.pixels();
    assert_eq!(pixels[0], 0);
    assert_eq!(pixels[pixels.len() - 1], 0);
    assert!(pixels.iter().any(|pixel| pixel & 255 > 226));
    if frame.mode == Mode::Summary {
        for buttons in SUMMARY_ACTIONS.windows(2) {
            let label = pixels
                .chunks_exact(width as usize)
                .skip(px(SUMMARY_HEADER + 6, scale) as usize)
                .flat_map(|row| {
                    &row[px(buttons[0], scale) as usize..px(buttons[1], scale) as usize]
                });
            assert!(label.filter(|pixel| **pixel & 255 > 115).count() > 20);
        }
    }
    if let Some(directory) = std::env::var_os("TODOCUE_EDGE_SAMPLES") {
        let file = format!("{name}-{width}x{height}.bgra");
        let bytes: Vec<_> = pixels
            .iter()
            .flat_map(|pixel| pixel.to_le_bytes())
            .collect();
        std::fs::write(std::path::Path::new(&directory).join(file), bytes).unwrap();
    }
    popup.destroy();
}

#[test]
fn windows_copies_reminder_frames_into_real_hidden_layered_windows_at_each_dpi() {
    for scale in [1., 1.25, 1.5, 2.] {
        let mut surface = arrived();
        draw_notice(&surface, scale, 655, false, "urgent");
        surface.review(NOW + 1500);
        draw_notice(&surface, scale, 1750, false, "review");
        surface.reminder.as_mut().unwrap().title = "Review the quarterly plan with everyone".into();
        draw_notice(&surface, scale, 1750, true, "english");
        let change =
            TaskChange::prepare(surface.hit(Point(32, 110)), &surface, NOW + 1800).unwrap();
        let task = json!({"id":"t_1","status":"done","version":8,"title":"整理周报，核对本周进度"});
        assert!(change.accept(
            &mut surface,
            &json!({"status":200,"body":{"task":task}}),
            NOW + 2000
        ));
        draw_notice(&surface, scale, 2150, false, "fading");
        draw_notice(&surface, scale, 2700, false, "done");
        surface.collapse();
        draw_notice(&surface, scale, 5100, false, "unhandled");
        surface.data.unhandled.clear();
        surface.data.next_reminder = Some(NOW + 60_000);
        draw_notice(&surface, scale, 39000, false, "countdown");
    }
}

fn queue() -> (Value, Value) {
    let mut board = board();
    let mut state = state();
    board["all"][0]["title"] = json!("整理周报，核对本周进度");
    board["today"]["items"][0]["task"] = board["all"][0].clone();
    let second = json!({"id":"t_2", "status":"todo", "priority":"high", "version":3,
        "title":"确认下午的产品评审", "reminderAt":UTC});
    board["all"].as_array_mut().unwrap().push(second);
    state["unhandled"] = json!([
        {"id":"r_2","taskId":"t_2","fireAt":UTC},
        {"id":"r_1","taskId":"t_1","fireAt":UTC}
    ]);
    (board, state)
}

fn deliver(surface: &mut Surface, board: &Value, state: &Value, fresh: bool, now: u64) {
    let data = Snapshot::read(board, state, now).unwrap();
    let reminder = Reminder::read(&event(), board, &data, now);
    surface.update(data, reminder, fresh, now);
}

fn arrived() -> Surface {
    let (board, state) = queue();
    let mut surface = Surface::default();
    deliver(&mut surface, &board, &state, true, NOW);
    surface
}

fn light(surface: &Surface, age: u64) -> Light {
    let mut light = Light::default();
    light.illuminate(surface, NOW + age, false, true);
    light
}

#[test]
fn the_final_minute_circles_the_lens_clockwise_on_all_edges_even_outside_today() {
    let mut board = board();
    board["today"]["items"] = json!([]);
    let data = Snapshot::read(&board, &state(), NOW - 100_000).unwrap();
    assert_eq!(data.approach(NOW - 30 * 60_000), 0.);
    assert_eq!(data.approach(NOW - 15 * 60_000), 0.5);
    assert_eq!(data.approach(NOW - 30_000), 59. / 60.);
    assert_eq!(data.approach(NOW + 1), 0.);
    assert_eq!(data.progress(NOW - 60_001), None);
    assert_eq!(data.progress(NOW - 60_000), Some(0.));
    assert_eq!(data.progress(NOW - 30_000), Some(0.5));
    assert_eq!(data.progress(NOW), Some(1.));
    assert_eq!(data.progress(NOW + 1), None);
    for side in [
        Placement::Top,
        Placement::Bottom,
        Placement::Left,
        Placement::Right,
    ] {
        let shape = Shape::new(Mode::Bar, side, 0, false);
        for scale in [1., 1.25, 1.5, 2.] {
            let width = px(shape.width as i32, scale);
            let height = px(shape.height as i32, scale);
            let [x, y, r] = shape.lens;
            let radius = r + 3.5;
            for quarter in 0..=4 {
                let mut pixels = vec![0; (width * height) as usize];
                let mut canvas = Canvas::new(&mut pixels, width, height, scale);
                canvas.body(shape.radius);
                canvas.instrument(
                    shape,
                    Light {
                        progress: data.progress(NOW - 60_000 + quarter * 15_000),
                        ..Light::default()
                    },
                );
                for octant in 0..4 {
                    let angle = (octant as f32 + 0.5) * std::f32::consts::FRAC_PI_2;
                    let col = ((x + radius * angle.sin()) * scale as f32) as usize;
                    let row = ((y - radius * angle.cos()) * scale as f32) as usize;
                    // The lit arc is signal orange; the unlit track is a dark warm grey.
                    let red = (canvas.pixels[row * width as usize + col] >> 16) & 255;
                    assert_eq!(
                        red > 145,
                        octant < quarter,
                        "{side:?} {scale} {quarter} {octant}"
                    );
                }
            }
        }
    }
}

#[test]
fn a_group_prefers_the_urgent_item_and_paging_never_changes_other_tasks() {
    let mut surface = arrived();
    assert!(surface.automatic);
    assert_eq!(surface.position(), Some(0));
    assert_eq!(surface.hit(Point(48, 54)), Action::Task("t_2".into()));
    assert_eq!(surface.hit(Point(261, 18)), Action::Next);
    assert_eq!(surface.hit(Point(335, 25)), Action::Collapse);
    assert_eq!(
        surface.hit(Point(39, 107)),
        Action::Complete("t_2".into(), 3)
    );
    assert_eq!(
        surface.hit(Point(135, 107)),
        Action::Snooze("t_2".into(), 3, 10)
    );
    assert_eq!(
        surface.hit(Point(229, 107)),
        Action::Snooze("t_2".into(), 3, 60)
    );
    assert_eq!(
        surface.hit(Point(316, 107)),
        Action::Custom("t_2".into(), 3)
    );
    let pressed = surface.hit(Point(39, 107));
    surface.review(NOW + 500);
    assert!(!surface.automatic);
    assert_eq!(surface.position(), Some(1));
    assert_ne!(pressed, surface.hit(Point(39, 107)));
    assert!(TaskChange::prepare(pressed, &surface, NOW + 501).is_none());
    assert_eq!(
        surface.hit(Point(39, 107)),
        Action::Complete("t_1".into(), 7)
    );
    surface.review(NOW + 600);
    assert_eq!(surface.position(), Some(0));
    assert_eq!(surface.data.unhandled.len(), 2);
}

#[test]
fn summary_expires_after_five_seconds_unless_the_user_really_approaches_it() {
    let mut surface = arrived();
    let still = Point(21, 61);
    surface.hover(NOW, still, false, 5);
    surface.hover(NOW + 4999, still, true, 5);
    assert_eq!(surface.mode, Mode::Summary);
    surface.hover(NOW + 5000, still, true, 5);
    assert_eq!(surface.mode, Mode::Bar);
    let dim = light(&surface, 5000).unread.unwrap();
    surface.hover(NOW + 5700, still, true, 5);
    surface.hover(NOW + 6800, still, true, 5);
    assert_eq!(surface.mode, Mode::Bar);
    let mut bright = Light::default();
    bright.illuminate(&surface, NOW + 7500, false, false);
    assert!(bright.unread.unwrap() > dim);
    let mut resting = Light::default();
    resting.illuminate(&surface, NOW + 10_000, false, false);
    assert_eq!(resting.unread.unwrap(), dim);
    surface.expand(NOW + 7600);
    assert_eq!(surface.mode, Mode::Summary);
    assert!(!surface.automatic);
    assert!(light(&surface, 7920).sweep.is_none());
    let mut approached = arrived();
    approached.hover(NOW, still, false, 5);
    approached.hover(NOW + 4800, Point(131, 110), true, 5);
    approached.hover(NOW + 5500, Point(131, 110), true, 5);
    assert_eq!(approached.mode, Mode::Summary);
    approached.hover(NOW + 5600, still, false, 5);
    approached.hover(NOW + 5600 + LEAVE_MS, still, false, 5);
    assert_eq!(approached.mode, Mode::Bar);
}

#[test]
fn restart_restores_only_the_bead_and_external_edits_clear_the_right_entry() {
    let (mut board, state) = queue();
    let mut surface = Surface::default();
    deliver(&mut surface, &board, &state, false, NOW + 400_000);
    assert_eq!(surface.mode, Mode::Bar);
    assert!(light(&surface, 400_000).unread.is_some());
    surface.review(NOW + 400_000);
    board["all"][1]["reminderAt"] = json!("2024-02-29T00:07:00.125Z");
    deliver(&mut surface, &board, &state, false, NOW + 400_001);
    assert_eq!(surface.mode, Mode::Bar);
    assert_eq!(surface.data.unhandled.len(), 1);
    surface.expand(NOW + 400_002);
    let pressed = surface.hit(Point(39, 107));
    board["all"][0]["version"] = json!(8);
    deliver(&mut surface, &board, &state, false, NOW + 400_003);
    assert_ne!(surface.hit(Point(39, 107)), pressed);
    board["all"][0]["status"] = json!("done");
    deliver(&mut surface, &board, &state, false, NOW + 400_004);
    assert!(surface.data.unhandled.is_empty());
    assert_eq!(light(&surface, 400_005).unread, None);
}

#[test]
fn a_late_snapshot_cannot_rearm_a_successful_action_or_restore_titles_during_privacy() {
    let (board, mut state) = queue();
    let mut surface = arrived();
    let change = TaskChange::prepare(surface.hit(Point(39, 107)), &surface, NOW).unwrap();
    let done = json!({"status":200,"body":{"task":{"id":"t_2","version":4,"status":"done","title":"Review"}}});
    assert!(change.accept(&mut surface, &done, NOW + 100));
    deliver(&mut surface, &board, &state, false, NOW + 105);
    assert_eq!(surface.data.unhandled.len(), 1);
    assert_eq!(surface.mode, Mode::Receipt);
    state["privacy"] = json!(true);
    deliver(&mut surface, &board, &state, false, NOW + 109);
    assert!(surface.receipt.is_none());
    assert!(surface.data.unhandled.is_empty());
}

#[test]
fn a_board_refresh_before_http_ack_never_double_counts_the_completed_task() {
    let (mut board, mut state) = queue();
    let mut surface = arrived();
    surface.review(NOW);
    let change = TaskChange::prepare(surface.hit(Point(39, 107)), &surface, NOW).unwrap();
    let done = json!({"id":"t_1","version":8,"status":"done","title":"Report"});
    board["today"]["items"] = json!([]);
    board["today"]["completed"] = json!([done]);
    board["all"].as_array_mut().unwrap().remove(0);
    state["unhandled"].as_array_mut().unwrap().pop();
    deliver(&mut surface, &board, &state, false, NOW + 100);
    assert_eq!(surface.mode, Mode::Celebration);
    assert!(change.accept(
        &mut surface,
        &json!({"status":200,"body":{"task":done}}),
        NOW + 111
    ));
    assert_eq!(surface.data.completed, 1);
    assert_eq!(surface.data.count, 0);
    assert_eq!(surface.data.unhandled.len(), 1);
    assert!(surface.receipt.as_ref().unwrap().cleared);
}

#[test]
fn no_live_controls_while_morphing_or_suppressed_and_no_writes_to_untrusted_paths() {
    let mut surface = arrived();
    for side in [
        Placement::Top,
        Placement::Right,
        Placement::Bottom,
        Placement::Left,
    ] {
        let mut frame = sample_frame(&surface, side, 1.5);
        let pointer = Point(frame.bounds.left + 66, frame.bounds.top + 166);
        assert!(frame.interactive(pointer));
        assert_eq!(
            surface.hit(frame.local(pointer)),
            Action::Complete("t_2".into(), 3)
        );
        frame.shape.width *= 0.95;
        assert!(!frame.interactive(pointer));
    }
    let change = |surface: &Surface| TaskChange::prepare(surface.hit(Point(39, 107)), surface, NOW);
    surface.fullscreen = true;
    assert!(change(&surface).is_none());
    surface.fullscreen = false;
    surface.data.privacy = true;
    assert!(change(&surface).is_none());
    surface.data.privacy = false;
    surface.reminder.as_mut().unwrap().id = "../tasks".into();
    surface.data.unhandled[0].id = "../tasks".into();
    assert!(change(&surface).is_none());
}

#[test]
fn sensitive_surfaces_are_cleared_and_quick_add_is_not_interrupted_by_delivery() {
    let (board, mut state) = queue();
    for field in ["privacy", "quiet"] {
        let mut surface = arrived();
        surface.editing = true;
        state[field] = json!(true);
        deliver(&mut surface, &board, &state, true, NOW + 80);
        assert_eq!(surface.mode, Mode::Bar);
        assert!(!surface.editing);
        assert!(surface.reminder.is_none() && surface.data.unhandled.is_empty());
        assert!(light(&surface, 90).unread.is_none());
        state[field] = json!(false);
    }
    let mut surface = active();
    surface.mode = Mode::Compose;
    surface.editing = true;
    surface.draft.set("回电".into());
    deliver(&mut surface, &board, &state, true, NOW);
    assert!(surface.editing);
    assert_eq!(surface.mode, Mode::Compose);
    assert_eq!(surface.draft.title, "回电");
    assert_eq!(surface.data.unhandled.len(), 2);
    assert_eq!(surface.hit(Point(302, 193)), Action::Submit);

    // Privacy can be enabled while a draft is in either native text field.
    state["privacy"] = json!(true);
    deliver(&mut surface, &board, &state, true, NOW + 100);
    assert_eq!(surface.mode, Mode::Bar);
    assert!(!surface.editing);
    assert!(surface.data.tasks.is_empty());
    assert_eq!(surface.draft.title, "回电");
}

#[test]
fn versioned_actions_fail_closed_and_never_decrement_today_for_other_days() {
    let mut surface = arrived();
    let change = TaskChange::prepare(surface.hit(Point(39, 107)), &surface, NOW).unwrap();
    let request = change.request();
    assert_eq!(request.method, "POST");
    assert_eq!(request.path, "/tasks/t_2/complete");
    assert_eq!(request.body, Some(json!({"expectedVersion":3})));
    for invalid in [
        json!({"status":409}),
        json!({"status":200}),
        json!({"status":200,"body":{"task":{"id":"t_1","version":4,"status":"done"}}}),
        json!({"status":200,"body":{"task":{"id":"t_2","version":3,"status":"done"}}}),
    ] {
        assert!(!change.accept(&mut surface, &invalid, NOW + 20));
        assert_eq!(surface.mode, Mode::Summary);
        assert_eq!(surface.data.unhandled.len(), 2);
    }
    let done = json!({"status":200,"body":{"task":{"id":"t_2","version":4,"status":"done","title":"Review"}}});
    assert!(change.accept(&mut surface, &done, NOW + 100));
    assert_eq!(surface.mode, Mode::Receipt);
    assert_eq!(surface.data.unhandled.len(), 1);
    assert_eq!(surface.data.count, 1);
    assert!(!surface.receipt.as_ref().unwrap().cleared);
    assert_eq!(title_opacity(&surface, NOW + 100, false), 1.);
    assert!(light(&surface, 165).rebound < 0.);
    assert!(light(&surface, 290).rebound > 0.);
    assert_eq!(title_opacity(&surface, NOW + 550, false), 0.);
    surface.hover(NOW + 1100, Point(0, 0), false, 5);
    surface.expand(NOW + 1101);
    let remaining = TaskChange::prepare(surface.hit(Point(39, 107)), &surface, NOW + 1101).unwrap();
    let done = json!({"status":200,"body":{"task":{"id":"t_1","version":8,"status":"done","title":"Report"}}});
    assert!(remaining.accept(&mut surface, &done, NOW + 1120));
    assert_eq!(surface.data.count, 0);
    assert!(surface.receipt.as_ref().unwrap().cleared);
    surface.hover(NOW + 2920, Point(0, 0), false, 5);
    assert_eq!(surface.mode, Mode::Bar);
    assert_eq!(light(&surface, 2921).unread, None);
}

#[test]
fn snooze_submits_only_valid_minutes_without_touching_the_plan_or_count() {
    for invalid in [
        "",
        " ",
        "-1",
        "+1",
        "0",
        "1.5",
        "43201",
        "10:30",
        "98x",
        "123456789012",
    ] {
        assert_eq!(custom_minutes(invalid), None);
    }
    for minutes in [1, 10, 17, 60, 43200] {
        assert_eq!(custom_minutes(&format!(" {minutes} ")), Some(minutes));
        let mut surface = arrived();
        surface.review(NOW);
        surface.editing = true;
        surface.hover(NOW + 7000, Point(0, 0), false, 5);
        assert_eq!(surface.hit(Point(323, 113)), Action::Submit);
        assert_eq!(surface.hit(Point(28, 113)), Action::Ignore);
        surface.editing = false;
        let change =
            TaskChange::prepare(Action::Snooze("t_1".into(), 7, minutes), &surface, NOW).unwrap();
        let request = change.request();
        assert_eq!(request.path, "/tasks/t_1/snooze");
        assert_eq!(
            request.body,
            Some(json!({"expectedVersion":7,"minutes":minutes}))
        );
        let response = json!({"status":200,"body":{"task":{
            "id":"t_1","version":8,"status":"todo","title":"Report","reminderAt":"2024-02-29T00:01:00.125Z"
        }}});
        assert!(change.accept(&mut surface, &response, NOW + 110));
        assert_eq!(surface.receipt.as_ref().unwrap().minutes, Some(minutes));
        assert_eq!(surface.data.count, 1);
        assert_eq!(surface.data.tasks[0].version, 8);
        assert_eq!(surface.data.unhandled[0].id, "t_2");
        assert!(surface.data.progress(NOW + 120).is_some());
    }
}

#[test]
fn the_cue_gathers_then_expands_with_one_sweep_and_only_urgent_tasks_pulse_twice() {
    let mut surface = arrived();
    let mut motion = Motion::default();
    let bar = Shape::new(Mode::Bar, Placement::Top, 0, false);
    let summary = Shape::new(Mode::Summary, Placement::Top, 0, false);
    motion.step(0, bar, 0., true, false);
    motion.gather = true;
    assert_eq!(motion.step(10, summary, 0., true, false).0, bar);
    let gathered = motion.step(106, summary, 0., true, false);
    assert!(gathered.0.width < bar.width && gathered.0.width > bar.width - 5.);
    assert_eq!(gathered.1, 0.);
    assert!(motion.step(300, summary, 0., true, false).0.width > summary.width);
    assert_eq!(motion.step(470, summary, 0., true, false).0, summary);
    let steps: Vec<f32> = (0..5000)
        .step_by(16)
        .filter_map(|age| light(&surface, age).sweep)
        .collect();
    assert!(steps.len() > 55 && steps.windows(2).all(|pair| pair[0] < pair[1]));
    assert!(light(&surface, 318).pulse > 0.99 && light(&surface, 655).pulse > 0.99);
    assert_eq!(light(&surface, 500).pulse, 0.);
    assert!(!notice_moving(&surface, NOW + 1200));
    surface.reminder.as_mut().unwrap().urgent = false;
    assert!(light(&surface, 318).pulse > 0.99);
    assert_eq!(light(&surface, 655).pulse, 0.);
    let mut reduced = Light::default();
    reduced.illuminate(&surface, NOW + 318, true, true);
    assert_eq!(reduced, Light::default());
    surface.collapse();
    reduced.illuminate(&surface, NOW + 5000, true, true);
    assert!(reduced.unread.is_some());
}
