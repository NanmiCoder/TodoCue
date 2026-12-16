//! Drive the actual hover, reminder and acknowledgement state machines with a
//! fixed clock. Optional frame output is consumed by scripts/edge-clips.mjs.
use super::*;
use crate::windows_edge::dib::{Face, Type};
use crate::windows_edge::raster::WHITE;
use std::{fs, path::Path};
use windows::Win32::Graphics::Gdi::DT_LEFT;

type Waypoint = (u64, i32, i32);

fn pointer_at(path: &[Waypoint], tick: u64) -> Point {
    let Some(&(mut time, mut x, mut y)) = path.first() else {
        return Point(-600, -600);
    };
    for &(until, u, v) in &path[1..] {
        if tick < until {
            let t = tick.saturating_sub(time) as f64 / (until - time) as f64;
            let ease = t * t * (3. - 2. * t);
            return Point(
                x + (f64::from(u - x) * ease).round() as i32,
                y + (f64::from(v - y) * ease).round() as i32,
            );
        }
        (time, x, y) = (until, u, v);
    }
    Point(x, y)
}

fn sample_board(grouped: bool, urgent: bool) -> (Value, Value) {
    let (mut board, mut state) = queue();
    board["all"][0]["title"] = json!("整理本周进度");
    board["all"][1]["title"] = json!("参加产品评审");
    board["all"][1]["priority"] = json!(if urgent { "high" } else { "none" });
    if !grouped {
        board["all"][0]["reminderAt"] = Value::Null;
        state["unhandled"].as_array_mut().unwrap().pop();
    }
    board["today"]["items"] = json!([
        {"task":board["all"][1], "section":"must"},
        {"task":board["all"][0], "section":"must"}
    ]);
    (board, state)
}

fn click(surface: &mut Surface, action: Action, now: u64) {
    let action = match action {
        Action::Expand => return surface.expand(now),
        Action::Next => return surface.review(now),
        Action::Custom(..) => {
            surface.editing = true;
            return;
        }
        Action::Submit if surface.editing => {
            surface.editing = false;
            let current = surface.reminder.as_ref().unwrap();
            Action::Snooze(
                current.id.clone(),
                current.version,
                custom_minutes("17").unwrap(),
            )
        }
        other => other,
    };
    let change = TaskChange::prepare(action, surface, now).unwrap();
    let reminder = surface.reminder.as_ref().unwrap();
    let mut task = json!({"id":change.id, "title":reminder.title, "version": change.version+1, "status":"done"});
    if let Some(minutes) = change.minutes {
        task["status"] = json!("todo");
        task["reminderAt"] = json!(match minutes {
            10 => "2024-02-29T00:10:02.125Z",
            17 => "2024-02-29T00:17:03.125Z",
            60 => "2024-02-29T01:00:02.125Z",
            _ => unreachable!(),
        });
    }
    assert!(change.accept(surface, &json!({"status":200, "body":{"task":task}}), now));
}

// The Win32 EDIT is a separate window. Mirror its text and caret on the
// exported footer without focusing a control or touching the desktop.
fn input_sample(canvas: &mut Canvas, tick: u64) {
    let text = match tick {
        0..3040 => "",
        3040..3320 => "1",
        _ => "17",
    };
    let y = SUMMARY_HEADER + FOOTER / 2;
    Type::default().draw(
        canvas,
        [21, y - 11, SUBMIT_START, y + 11],
        text,
        15,
        Face::Text,
        0xf8f9fb,
        DT_LEFT,
    );
    let x = 22. + text.len() as f32 * 8.5;
    if tick < 3640 || tick >= 4000 {
        canvas.line([x, y as f32 - 8., x, y as f32 + 8.], 1., 0xffe2d2, 1.);
    }
}

fn save_frame(
    folder: &Path,
    name: &str,
    renderer: &mut Renderer,
    frame: Frame,
    scene: Scene,
    tick: u64,
) {
    let editing = scene.surface.editing;
    let composing = (scene.surface.mode == Mode::Compose).then_some(&scene.surface.draft);
    let bitmap = renderer.render(frame, scene, true).unwrap();
    let margin = px(MARGIN, frame.scale);
    let width = bitmap.width + margin * 2;
    let height = bitmap.height + margin * 2;
    if let Some(draft) = composing {
        let (w, h) = (bitmap.width, bitmap.height);
        let mut c = Canvas::new(bitmap.pixels(), w, h, frame.scale);
        let mut fonts = Type::default();
        let (label, color) = if draft.title.is_empty() {
            ("添加今日待办", 0x8d939c)
        } else {
            (draft.title.as_str(), WHITE)
        };
        fonts.draw(&mut c, quick::TITLE, label, 16, Face::Text, color, DT_LEFT);
        if draft.alert == quick::Alert::At {
            fonts.draw(
                &mut c,
                quick::CLOCK,
                &draft.clock,
                13,
                Face::Digits,
                WHITE,
                DT_LEFT,
            );
        }
    } else if editing {
        let (w, h) = (bitmap.width, bitmap.height);
        input_sample(&mut Canvas::new(bitmap.pixels(), w, h, frame.scale), tick);
    }
    let mut shade = vec![0; (width * height) as usize];
    Canvas::new(&mut shade, width, height, frame.scale).shadow(frame.shape.radius, margin);
    let bytes: Vec<_> = shade
        .iter()
        .chain(bitmap.pixels().iter())
        .flat_map(|pixel| pixel.to_le_bytes())
        .collect();
    fs::write(folder.join(format!("{name}-{tick}.bgra")), bytes).unwrap();
}

// Coordinates are relative to the center of the top edge of the bar.
fn play(name: &str, duration: u64, path: &[Waypoint], clicks: &[u64]) -> Vec<Mode> {
    let folder = std::env::var_os("TODOCUE_EDGE_CLIPS").map(std::path::PathBuf::from);
    if let Some(dir) = &folder {
        fs::create_dir_all(dir).expect("create native clip output folder");
    }
    let grouped = name == "reminders";
    let (board, state) = sample_board(grouped, matches!(name, "urgent" | "reminders"));
    let clock = name == "countdown";
    let mut surface = Surface {
        data: Snapshot::read(&board, &super::super::state(), NOW - 60_000).unwrap(),
        ..Surface::default()
    };
    if name == "hover" {
        surface.data.next_reminder = None;
        surface.data.tasks[1].due = None;
    }
    let scale = if clock { 4. } else { 2. };
    let mut motion = Motion::default();
    let mut renderer = Renderer::default();
    let mut previous = None;
    let mut stages = vec![];
    let mut frames = vec![];
    let mut last_image = 0;
    let mut last_hover = None;
    for tick in (0..duration).step_by(20) {
        let now = if clock {
            NOW - 60_000 + (tick * 10).min(60_000)
        } else {
            NOW + tick - 600
        };
        if tick == 600 && !matches!(name, "hover" | "countdown") {
            let data = Snapshot::read(&board, &state, now).unwrap();
            let mut cue = event();
            if !grouped {
                cue["id"] = json!("r_2");
                cue["related"]["taskId"] = json!("t_2");
                cue["related"]["count"] = json!("1");
            }
            let reminder = Reminder::read(&cue, &board, &data, now).unwrap();
            surface.update(data, Some(reminder), true, now);
        }
        let cursor = pointer_at(path, tick);
        let point = Point(px(cursor.0, scale), px(cursor.1, scale));
        let over = previous.is_some_and(|frame: Frame| frame.inside(point));
        if clicks.contains(&tick) {
            let old = previous.unwrap();
            assert!(old.interactive(point), "{name} at {tick}");
            let action = surface.hit(old.local(point));
            click(&mut surface, action, now);
        }
        surface.hover(now, point, over, px(5, scale));
        let mode = surface.mode;
        if stages.last() != Some(&mode) {
            stages.push(mode);
        }
        if name == "hover" && tick < 1400 {
            assert_eq!(mode, Mode::Bar, "passing the capsule must not open it");
        }
        if grouped && tick == 5600 {
            assert_eq!(mode, Mode::Bar);
        }
        motion.gather = surface.automatic && notice_moving(&surface, now);
        let mut frame = sample_frame(&surface, Placement::Top, scale);
        (frame.shape, frame.opacity, frame.light) =
            motion.step(tick, frame.shape, 0., true, mode == Mode::Bar);
        frame.bounds.width = (frame.shape.width * scale as f32).round() as i32;
        frame.bounds.height = (frame.shape.height * scale as f32).round() as i32;
        frame.bounds.left = -frame.bounds.width / 2;
        frame.bounds.top = 0;
        frame.row_minutes = surface.row_minutes(now);
        frame.overdue = mode == Mode::List && surface.data.overdue(now);
        frame.light.illuminate(&surface, now, false, true);
        frame.title_opacity = title_opacity(&surface, now, false);
        let hover = (matches!(mode, Mode::Summary | Mode::List) && frame.interactive(point))
            .then(|| surface.hit(frame.local(point)));
        if let Some(dir) = &folder {
            if previous != Some(frame)
                || hover != last_hover
                || clicks.contains(&tick)
                || (surface.editing && matches!(tick, 3040 | 3320 | 3640 | 4000))
            {
                let scene = Scene {
                    surface: &surface,
                    now,
                    hover: hover.as_ref(),
                    english: false,
                    pending: None,
                };
                save_frame(dir, name, &mut renderer, frame, scene, tick);
                last_image = tick;
            }
            frames.push(json!([
                last_image,
                frame.bounds.width,
                frame.bounds.height,
                cursor.0,
                cursor.1,
                clicks.contains(&tick),
                format!("{mode:?}")
            ]));
        }
        last_hover = hover;
        previous = Some(frame);
    }
    if let Some(dir) = folder {
        fs::write(
            dir.join(format!("{name}.json")),
            json!({
                "scale":scale, "margin":px(MARGIN, scale), "fps":50, "frames":frames
            })
            .to_string(),
        )
        .unwrap();
    }
    if matches!(name, "complete" | "ten" | "hour" | "custom") {
        assert!(surface.data.unhandled.is_empty());
        assert_eq!(surface.data.count, if name == "complete" { 1 } else { 2 });
    }
    if grouped {
        assert_eq!(surface.data.unhandled.len(), 1);
        assert_eq!(surface.data.count, 1);
    }
    stages
}

#[test]
fn native_interaction_clips() {
    use Mode::*;
    assert_eq!(
        play(
            "hover",
            6300,
            &[
                (0, -165, 73),
                (360, -70, 15),
                (540, 74, 15),
                (780, 132, 64),
                (980, 132, 64),
                (1320, 6, 16),
                (1920, 6, 16),
                (2240, 30, 32),
                (2580, 30, 32),
                (2920, 195, 91),
                (3640, 195, 91),
                (4000, 8, 15),
                (4240, 8, 15),
                (4620, 65, 32),
                (5000, 65, 32),
                (5320, 192, 145),
                (5700, 195, 185),
                (6000, 128, 231),
            ],
            &[4060]
        ),
        [Bar, List, Bar, List, Bar]
    );
    assert_eq!(play("countdown", 6380, &[], &[]), [Bar]);
    for name in ["arrival", "urgent"] {
        assert_eq!(play(name, 2820, &[], &[]), [Bar, Summary]);
    }
    assert_eq!(
        play(
            "reminders",
            13600,
            &[
                (0, 248, 170),
                (9740, 248, 170),
                (10340, 4, 16),
                (10620, 4, 16),
                (11080, 99, 24),
                (11480, 99, 24),
                (12000, -128, 112),
                (12300, -128, 112),
                (12780, -217, 162),
            ],
            &[10420, 11220, 12120]
        ),
        [Bar, Summary, Bar, Summary, Receipt, Bar]
    );
    for (name, x) in [
        ("ten", -43),
        ("hour", 52),
        ("complete", -132),
        ("custom", 140),
    ] {
        let custom = name == "custom";
        let end = if custom { 4160 } else { 2480 };
        let clicks = if custom { vec![2480, end] } else { vec![end] };
        let path = [
            (0, 242, 158),
            (1760, 242, 158),
            (2160, x, 115),
            (2580, x, 115),
            (end.max(2580) + 40, if custom { 148 } else { x }, 110),
            (end.max(2580) + 520, 234, 168),
        ];
        assert_eq!(
            play(name, end + 1780, &path, &clicks),
            [Bar, Summary, Receipt, Bar]
        );
    }
}

// A normal list, the compact editor, and the list returned by the runtime.
#[test]
fn native_quick_add_clip() {
    let dir = std::env::var_os("TODOCUE_EDGE_CLIPS").map(std::path::PathBuf::from);
    if let Some(dir) = &dir {
        fs::create_dir_all(dir).unwrap();
    }
    let mut board = board();
    board["context"] = json!({"timezone":"Asia/Shanghai"});
    let task = json!({"id":"t_1","title":"整理本周进度","status":"todo","version":1});
    board["all"] = json!([task]);
    board["today"]["items"] = json!([{"task":task,"section":"scheduled"}]);
    let mut surface = Surface {
        mode: Mode::List,
        data: Snapshot::read(&board, &super::super::state(), NOW).unwrap(),
        ..Surface::default()
    };
    let path = [
        (0, 46, 154),
        (500, -106, 144),
        (820, -106, 144),
        (1300, -150, 72),
        (1800, -150, 72),
        (2370, 124, 76),
        (2780, 124, 76),
        (3250, -18, 112),
        (3860, -18, 112),
        (4360, -28, 151),
        (4840, -28, 151),
        (5270, 35, 211),
        (6010, 35, 211),
        (6500, 115, 194),
        (6860, 115, 194),
        (7200, 167, 185),
    ];
    let mut renderer = Renderer::default();
    let mut frames = Vec::new();
    let mut previous = None;
    let mut last = 0;
    let scale = 2.;
    for tick in (0..8200u64).step_by(20) {
        let now = NOW + tick;
        let cursor = pointer_at(&path, tick);
        let local = Point(WIDTH / 2 + cursor.0, cursor.1);
        let click = matches!(tick, 620 | 2540 | 3440 | 4480 | 6660);
        if click {
            match surface.hit(local) {
                Action::NewTask => {
                    surface.mode = Mode::Compose;
                    surface.editing = true;
                }
                Action::Option(option) => surface
                    .draft
                    .choose(option, &surface.data.timezone, now)
                    .unwrap(),
                Action::Submit => {
                    let req = surface
                        .draft
                        .request(&surface.data.date, &surface.data.timezone, now)
                        .unwrap();
                    let mut saved = req.body.unwrap();
                    assert_eq!(saved["priority"], "high");
                    assert_eq!(saved["reminderAt"], "2024-03-01T01:30:00Z");
                    saved["id"] = json!("t_new");
                    saved["version"] = json!(1);
                    saved["status"] = json!("todo");
                    board["all"] = json!([saved, task]);
                    board["today"]["items"] = json!([{"task":saved,"section":"scheduled"},{"task":task,"section":"scheduled"}]);
                    surface.collapse();
                    surface.mode = Mode::List;
                    surface.draft = Draft::default();
                    surface.update(
                        Snapshot::read(&board, &super::super::state(), now).unwrap(),
                        None,
                        false,
                        now,
                    );
                }
                a => panic!("unexpected interaction: {a:?}"),
            }
        }
        match tick {
            1120 => surface.draft.set("提交".into()),
            1440 => surface.draft.set("提交评审".into()),
            1740 => surface.draft.set("提交评审材料".into()),
            5500 => surface.draft.set_clock("2024-03-01 09:30".into()),
            _ => {}
        }
        let hover = surface.hit(local);
        let frame = sample_frame(&surface, Placement::Top, scale);
        if let Some(dir) = &dir {
            let key = (
                surface.mode,
                hover.clone(),
                surface.draft.title.clone(),
                surface.draft.clock.clone(),
            );
            if previous.as_ref() != Some(&key) || click {
                let scene = Scene {
                    surface: &surface,
                    english: false,
                    now,
                    hover: Some(&hover),
                    pending: None,
                };
                save_frame(dir, "quick", &mut renderer, frame, scene, tick);
                previous = Some(key);
                last = tick;
            }
            frames.push(json!([
                last,
                frame.bounds.width,
                frame.bounds.height,
                cursor.0,
                cursor.1,
                click
            ]));
        }
    }
    assert_eq!(surface.data.count, 2);
    assert_eq!(
        surface.data.tasks[0].reminder_label.as_deref(),
        Some("03-01 09:30")
    );
    if let Some(dir) = dir {
        fs::write(
            dir.join("quick.json"),
            json!({"scale":scale,"margin":px(MARGIN,scale),"fps":50,"frames":frames}).to_string(),
        )
        .unwrap();
    }
}
