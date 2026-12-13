mod actions;
mod dib;
mod editor;
mod menu;
mod model;
mod motion;
mod paint;
mod quick;
mod raster;
mod window;

use crate::{
    notch_display::Selection, platform, route_target, settings_save, Desktop, Request, Runtime,
    Settings, Target,
};
use actions::{custom_minutes, TaskChange};
use model::{px, Action, Bounds, Dock, Grip, Mode, Point, Reminder, Snapshot, Surface};
use motion::{Landing, Motion, Shape};
use paint::{Frame, Scene};
use quick::{Alert, Draft, OptionButton, Problem};
use serde_json::Value;
use std::{
    cell::RefCell,
    sync::Arc,
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Manager};
use tauri_plugin_autostart::ManagerExt;
use window::{Popup, Screen};
use windows::Win32::{
    Foundation::HWND, Graphics::Gdi::HMONITOR, System::SystemInformation::GetTickCount64,
    UI::WindowsAndMessaging::*,
};

pub(super) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub(super) struct Update {
    data: Snapshot,
    reminder: Option<Reminder>,
    fresh: bool,
}

impl Update {
    pub fn privacy(&self) -> bool {
        self.data.privacy
    }
}

pub(super) fn read(
    board: &Value,
    state: &Value,
    event: Option<&Value>,
    fresh: bool,
    session_started: u64,
) -> Option<Update> {
    let now = now_ms();
    let data = Snapshot::read(board, state, now)?;
    let reminder = event.and_then(|event| Reminder::read(event, board, &data, now));
    Some(Update {
        data,
        reminder,
        fresh: fresh
            && event.is_some_and(|event| {
                model::utc_ms(&event["at"]).is_some_and(|at| at >= session_started)
            }),
    })
}

thread_local! {
    static EDGE: RefCell<Option<Edge>> = const { RefCell::new(None) };
}

fn change(app: &AppHandle, apply: impl FnOnce(&mut Edge, u64) + Send + 'static) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        EDGE.with(|slot| {
            let mut stored = slot.borrow_mut();
            let edge = stored.get_or_insert_with(|| Edge::new(handle));
            let now = now_ms();
            apply(edge, now);
            edge.refresh(now, true);
        });
    });
}

pub(super) fn publish(app: &AppHandle, update: Option<Update>) {
    change(app, move |edge, now| {
        if let Some(update) = update {
            let interruptible =
                edge.press.is_none() && edge.pending.is_none() && !edge.surface.menu_open;
            edge.surface.update(
                update.data,
                update.reminder,
                update.fresh && interruptible,
                now,
            );
        } else {
            edge.surface.data = Snapshot::default();
            if !matches!(edge.surface.mode, Mode::List | Mode::Compose) {
                edge.surface.collapse();
            }
        }
    });
}

pub(super) fn panel(app: &AppHandle, visible: bool) {
    change(app, move |edge, _| edge.surface.panel = visible);
}

pub fn preview(app: &tauri::AppHandle) {
    change(app, |edge, now| {
        edge.cancel_press();
        edge.current = None;
        edge.surface.preview(now);
    });
}

pub(super) fn configure(app: &AppHandle, settings: &Settings) {
    let settings = settings.clone();
    change(app, move |edge, _| {
        if edge.settings.notch_enabled != settings.notch_enabled {
            edge.surface.hidden_until = 0;
        }
        edge.settings = settings;
        edge.surface.collapse();
        edge.screens.clear();
    });
}

impl Dock {
    fn configured(settings: &Settings) -> Self {
        Self {
            side: settings.notch_placement,
            offset: settings.notch_offset,
        }
    }

    fn apply(self, settings: &mut Settings, display: Selection) {
        settings.notch_placement = self.side;
        settings.notch_offset = self.offset;
        if settings.notch_display.is_some() {
            settings.notch_display = Some(display);
        }
    }
}

fn select_screen(
    screens: &[Screen],
    pointer: HMONITOR,
    held: Option<HMONITOR>,
    pinned: Option<&Selection>,
    dragging: bool,
) -> Option<usize> {
    let index = |monitor| screens.iter().position(|screen| screen.handle == monitor);
    if dragging {
        return index(pointer);
    }
    held.and_then(index)
        .or_else(|| match pinned {
            None => index(pointer),
            Some(display) => screens
                .iter()
                .position(|screen| screen.display.id == display.id),
        })
        .or_else(|| screens.iter().position(|screen| screen.primary))
        .or_else(|| (!screens.is_empty()).then_some(0))
}

struct Press {
    origin: Point,
    grip: Grip,
    action: Action,
    moved: bool,
}

impl Press {
    fn dragging(&self) -> bool {
        self.moved && matches!(self.action, Action::Drag | Action::Expand | Action::Review)
    }
}

enum Effect {
    Move(Dock, Selection),
    Open(Target),
    Menu(Point, bool),
    Write(Request),
}

impl Effect {
    fn run(self, app: AppHandle, owner: HWND) {
        match self {
            Self::Open(target) => route_target(&app, target),
            Self::Menu(point, english) => {
                let selected = menu::show(owner, point, english).unwrap_or_else(|error| {
                    eprintln!("Could not open edge bar menu: {error}");
                    None
                });
                change(&app, move |edge, now| {
                    menu::finish(&mut edge.surface, point, selected, now)
                });
                if selected == Some(menu::Command::Open) {
                    route_target(&app, Target::Open);
                }
            }
            Self::Move(dock, display) => {
                let desktop = app.state::<Desktop>();
                let mut next = desktop.settings.lock().unwrap().clone();
                dock.apply(&mut next, display);
                next.autostart = app.autolaunch().is_enabled().unwrap_or(next.autostart);
                if let Err(error) = settings_save(app.clone(), desktop, next) {
                    eprintln!("Could not dock floating bar: {error}");
                    change(&app, |edge, now| {
                        edge.surface.flash(Mode::Error, now + 2200)
                    });
                }
            }
            Self::Write(request) => {
                tauri::async_runtime::spawn(async move {
                    let runtime = app.state::<Arc<Runtime>>().inner().clone();
                    let response = runtime.request(request).await.unwrap_or(Value::Null);
                    change(&app, move |edge, now| {
                        let success = match edge.pending.take() {
                            Some(Pending::Add) if response["status"] == 201 => {
                                edge.surface.draft = Draft::default();
                                true
                            }
                            Some(Pending::Task(change)) => {
                                change.accept(&mut edge.surface, &response, now)
                            }
                            _ => false,
                        };
                        if !success && !edge.surface.hidden(now) {
                            edge.surface.flash(Mode::Error, now + 2200);
                        }
                    });
                    app.state::<Desktop>().resident.tray_refresh.notify_one();
                });
            }
        }
    }
}

enum Pending {
    Add,
    Task(TaskChange),
}

struct Edge {
    app: AppHandle,
    settings: Settings,
    surface: Surface,
    popup: Popup,
    screens: Vec<Screen>,
    current: Option<HMONITOR>,
    last_probe: u64,
    motion: Motion,
    reduced: bool,
    active: bool,
    hover: Option<Action>,
    press: Option<Press>,
    landing: Option<Landing>,
    pending: Option<Pending>,
    editor: Option<editor::Editor>,
    clock_field: Option<editor::Editor>,
}

impl Edge {
    fn new(app: AppHandle) -> Self {
        let settings = app.state::<Desktop>().settings.lock().unwrap().clone();
        Self {
            app,
            settings,
            surface: Surface::default(),
            popup: Popup::default(),
            screens: Vec::new(),
            current: None,
            last_probe: 0,
            motion: Motion::default(),
            reduced: platform::reduce_motion(),
            active: false,
            hover: None,
            press: None,
            landing: None,
            pending: None,
            editor: None,
            clock_field: None,
        }
    }

    fn screen(&self, pointer: Point, dragging: bool) -> Option<usize> {
        let held = self.current.filter(|_| {
            self.press.is_some()
                || self.surface.menu_open
                || matches!(
                    self.surface.mode,
                    Mode::List | Mode::Compose | Mode::Summary | Mode::Receipt
                )
        });
        select_screen(
            &self.screens,
            window::at(pointer),
            held,
            self.settings.notch_display.as_ref(),
            dragging,
        )
    }

    fn cancel_press(&mut self) {
        if self.press.take().is_some() {
            self.popup.capture(false);
        }
    }

    fn drag_bounds(&self, grip: Grip, pointer: Point, screen: &Screen) -> Bounds {
        grip.floating(pointer, screen.scale).keep_visible(
            pointer,
            screen.work,
            self.screens.iter().map(|display| display.work),
        )
    }

    fn hide(&mut self, interval: u32) {
        if self.surface.menu_open {
            unsafe {
                let _ = EndMenu();
            }
        }
        self.cancel_press();
        self.end_edit();
        self.surface.collapse();
        self.hover = None;
        self.landing = None;
        self.motion = Motion::default();
        self.popup.hide(interval);
    }

    fn refresh(&mut self, now: u64, dirty: bool) {
        if !self.settings.notch_enabled || self.surface.panel {
            self.hide(0);
            self.current = None;
            self.surface.fullscreen = false;
            if !self.settings.notch_enabled {
                self.popup.destroy();
                self.screens.clear();
            }
            return;
        }
        if let Err(error) = self.popup.create() {
            eprintln!("Could not create floating bar: {error}");
            return;
        }
        if now < self.surface.hidden_until {
            self.hide((self.surface.hidden_until - now).min(model::HIDE_MS) as u32);
            return;
        }
        let Some(pointer) = window::pointer() else {
            self.hide(1000);
            return;
        };
        if self.screens.is_empty() {
            self.screens = window::screens(&self.app);
        }
        let grip = self
            .press
            .as_ref()
            .filter(|press| press.dragging())
            .map(|press| press.grip);
        let dragging = grip.is_some();
        let Some(index) = self.screen(pointer, dragging) else {
            self.hide(1000);
            return;
        };
        let screen = &self.screens[index];
        let changed = self.current != Some(screen.handle);
        if changed || dirty || now.abs_diff(self.last_probe) >= 1000 {
            self.active = crate::idle::idle_seconds().is_some_and(|seconds| seconds < 45);
            self.surface.fullscreen =
                self.settings.quiet_fullscreen && platform::fullscreen_monitor(screen.handle);
            self.last_probe = now;
            self.current = Some(screen.handle);
        }
        if self.surface.fullscreen {
            self.hide(1000);
            return;
        }
        let work = screen.work;
        let scale = screen.scale;
        let dock = Dock::configured(&self.settings);
        let side = grip.map_or(dock.side, |grip| grip.side);
        let rows = self.surface.data.tasks.len();
        let bar = work.dock(dock, Mode::Bar, rows, scale);
        let previous = self
            .popup
            .frame
            .filter(|old| !changed && old.side == side && old.scale == scale);
        if previous.is_none() {
            self.motion = Motion::default();
        }
        if changed && self.surface.mode == Mode::Bar {
            self.surface.collapse();
        }
        let tick = unsafe { GetTickCount64() };
        let notice = !self.reduced && motion::notice_moving(&self.surface, now);
        let transitioning =
            previous.is_some_and(|frame| matches!(frame.mode, Mode::Summary | Mode::Receipt));
        // Native input windows must stay aligned with their hit areas from the first frame.
        let composing =
            self.surface.mode == Mode::Compose || previous.is_some_and(|f| f.mode == Mode::Compose);
        let animate = !composing
            && (self.active || notice || transitioning || self.motion.moving)
            && !self.reduced
            && !dragging;
        if self.surface.mode != Mode::Bar
            || self
                .landing
                .as_ref()
                .is_some_and(|landing| !landing.matches(bar))
        {
            self.landing = None;
        }
        let landing_frame = self
            .landing
            .as_ref()
            .filter(|_| animate)
            .and_then(|landing| landing.frame(tick, Shape::new(Mode::Bar, side, 0, false)));
        if landing_frame.is_none()
            && self
                .landing
                .as_ref()
                .is_some_and(|landing| !landing.blocks_hover(pointer, px(5, scale)))
        {
            self.landing = None;
        }
        if dragging {
            self.surface.collapse();
        } else if self.press.is_none() && self.landing.is_none() && self.pending.is_none() {
            let free = !window::left_pressed();
            let mode = self.surface.mode;
            let target = work.dock(dock, mode, rows, scale);
            let over = target.inside(pointer, mode.radius() as f32 * scale as f32)
                && previous.is_none_or(|frame| frame.inside(pointer));
            self.surface.hover(now, pointer, free && over, px(5, scale));
        }
        let mode = self.surface.mode;
        let data = &self.surface.data;
        let countdown = if mode == Mode::List && data.unhandled.is_empty() {
            data.focus(now).map(|focus| focus.left(now))
        } else {
            None
        };
        let cycle =
            self.active && animate && mode == Mode::Bar && !data.quiet && self.press.is_none();
        let follow = if mode == Mode::Bar && self.press.is_some() {
            motion::follow(bar, pointer)
        } else {
            0.
        };
        let target = Shape::new(mode, side, rows, countdown.is_some());
        self.motion.gather = mode == Mode::Summary && self.surface.automatic && notice;
        let (shape, opacity, mut light) = self.motion.step(tick, target, follow, animate, cycle);
        light.illuminate(&self.surface, now, self.reduced, self.active);
        let (shape, bounds) = if let Some(grip) = grip {
            (shape, self.drag_bounds(grip, pointer, screen))
        } else {
            landing_frame.unwrap_or_else(|| (shape, shape.bounds(work, dock, scale)))
        };
        let frame = Frame {
            bounds,
            mode,
            side,
            scale,
            shape,
            opacity,
            title_opacity: motion::title_opacity(&self.surface, now, self.reduced),
            light,
            countdown,
            overdue: mode == Mode::List && data.overdue(now),
            row_minutes: self.surface.row_minutes(now),
        };
        let hover = (matches!(mode, Mode::List | Mode::Compose | Mode::Summary)
            && frame.interactive(pointer))
        .then(|| self.surface.hit(frame.local(pointer)));
        let redraw = dirty || hover != self.hover;
        self.hover = hover;
        self.popup.show(
            frame,
            Scene {
                surface: &self.surface,
                english: self.settings.language == "en",
                now,
                hover: self.hover.as_ref(),
                pending: match &self.pending {
                    Some(Pending::Task(change)) => Some(change.id.as_str()),
                    _ => None,
                },
            },
            redraw,
        );
        if !self.surface.editing || self.popup.frame.is_none() {
            self.end_edit();
        } else if self
            .editor
            .iter_mut()
            .chain(&mut self.clock_field)
            .any(|field| {
                field
                    .place(frame.bounds, frame.scale, self.settings.language == "en")
                    .is_err()
            })
        {
            self.end_edit();
            self.surface.flash(Mode::Error, now + 2200);
        }
        self.popup.schedule(if self.popup.frame.is_none() {
            1000
        } else if self.motion.moving || notice || dragging || landing_frame.is_some() {
            16
        } else if self.press.is_some() {
            32
        } else if let Some(interval) = self.surface.hover_interval(now) {
            interval
        } else if mode == Mode::Summary {
            64
        } else if !self.active && !self.reduced && light.unread.is_some() {
            200
        } else if !self.active {
            500
        } else if matches!(mode, Mode::List | Mode::Compose | Mode::Receipt) {
            90
        } else if cycle && (light.unread.is_some() || light.progress.is_some()) {
            50
        } else if cycle {
            100
        } else {
            300
        });
    }

    fn read_inputs(&mut self) {
        if let Some(title) = self.editor.as_ref().filter(|field| !field.is_minutes()) {
            self.surface.draft.set(title.text());
        }
        if let Some(clock) = &self.clock_field {
            self.surface.draft.set_clock(clock.text());
        }
    }

    fn end_edit(&mut self) {
        self.read_inputs();
        self.clock_field = None;
        self.editor = None;
        if self.surface.mode == Mode::Compose {
            self.surface.mode = Mode::List;
        }
        self.surface.editing = false;
        self.surface.invalid_minutes = false;
    }

    fn sync_clock(&mut self) -> windows::core::Result<()> {
        let draft = &self.surface.draft;
        if draft.alert != Alert::At {
            if self.clock_field.take().is_some() {
                if let Some(title) = &self.editor {
                    title.focus();
                }
            }
        } else if let Some(field) = &self.clock_field {
            field.replace_clock(&draft.clock)?;
        } else {
            self.clock_field = Some(editor::Editor::clock(
                self.popup.hwnd,
                &draft.clock,
                self.settings.language == "en",
            )?);
        }
        Ok(())
    }

    fn choose_option(&mut self, option: OptionButton, now: u64) {
        self.read_inputs();
        let draft = &mut self.surface.draft;
        if let Err(problem) = draft.choose(option, &self.surface.data.timezone, now) {
            draft.problem = Some(problem);
        } else if !matches!(option, OptionButton::Priority(_)) && self.sync_clock().is_err() {
            self.end_edit();
            self.surface.flash(Mode::Error, now + 2200);
        }
    }

    fn action(&mut self, action: Action, now: u64) -> Option<Effect> {
        if self.pending.is_some() || action == Action::Ignore {
            return None;
        }
        if self.surface.editing
            && !matches!(action, Action::Submit | Action::NewTask | Action::Option(_))
        {
            self.end_edit();
        }
        match action {
            Action::Option(option) if self.surface.mode == Mode::Compose => {
                self.choose_option(option, now)
            }
            Action::Cancel => self.surface.draft = Draft::default(),
            Action::Expand => self.surface.expand(now),
            Action::Review | Action::Next => self.surface.review(now),
            Action::Collapse => self.surface.collapse(),
            Action::Custom(id, version)
                if self.surface.mode == Mode::Summary
                    && self
                        .surface
                        .reminder
                        .as_ref()
                        .is_some_and(|item| item.id == id && item.version == version) =>
            {
                match editor::Editor::snooze(self.popup.hwnd, self.settings.language == "en") {
                    Ok(field) => {
                        self.editor = Some(field);
                        self.surface.editing = true;
                    }
                    Err(_) => self.surface.flash(Mode::Error, now + 2200),
                }
            }
            Action::NewTask if self.editor.is_none() => {
                if self.surface.data.date.is_empty() {
                    return Some(Effect::Open(Target::NewTask));
                }
                match editor::Editor::new(
                    self.popup.hwnd,
                    &self.surface.draft.title,
                    self.settings.language == "en",
                ) {
                    Ok(field) => {
                        self.editor = Some(field);
                        self.surface.collapse();
                        self.surface.mode = Mode::Compose;
                        self.surface.editing = true;
                        self.surface.draft.problem = None;
                        if self.sync_clock().is_err() {
                            self.end_edit();
                            self.surface.flash(Mode::Error, now + 2200);
                        }
                    }
                    Err(_) => return Some(Effect::Open(Target::NewTask)),
                }
            }
            Action::Submit if self.surface.mode == Mode::Summary => {
                let field = self.editor.as_ref().filter(|field| field.is_minutes())?;
                let Some(minutes) = custom_minutes(&field.text()) else {
                    self.surface.invalid_minutes = true;
                    return None;
                };
                let current = self.surface.reminder.as_ref()?;
                let action = Action::Snooze(current.id.clone(), current.version, minutes);
                self.end_edit();
                return self.action(action, now);
            }
            Action::Submit if self.surface.mode == Mode::Compose && self.editor.is_some() => {
                self.read_inputs();
                let data = &self.surface.data;
                let request = match self.surface.draft.request(&data.date, &data.timezone, now) {
                    Ok(request) => request,
                    Err(problem) => {
                        self.surface.draft.problem = Some(problem);
                        let input = if problem == Problem::Title {
                            &self.editor
                        } else {
                            &self.clock_field
                        };
                        if let Some(field) = input {
                            field.focus();
                        }
                        return None;
                    }
                };
                self.end_edit();
                self.pending = Some(Pending::Add);
                return Some(Effect::Write(request));
            }
            Action::Open => return Some(Effect::Open(Target::Open)),
            Action::Task(id) => return Some(Effect::Open(Target::Task(id))),
            Action::Reschedule(id) => return Some(Effect::Open(Target::Reschedule(id))),
            Action::Complete(..) | Action::Snooze(..) => {
                let change = TaskChange::prepare(action, &self.surface, now)?;
                let request = change.request();
                self.pending = Some(Pending::Task(change));
                return Some(Effect::Write(request));
            }
            _ => {}
        }
        None
    }

    fn input(&mut self, message: u32, now: u64) -> Option<Effect> {
        if self.surface.menu_open {
            return None;
        }
        let frame = self.popup.frame?;
        let pointer = match message {
            WM_LBUTTONDOWN | WM_LBUTTONUP | WM_RBUTTONUP => window::message_pointer(),
            _ => window::pointer()?,
        };
        let inside = frame.interactive(pointer);
        if message == WM_RBUTTONUP {
            return (inside
                && self.press.is_none()
                && self.pending.is_none()
                && self.surface.begin_menu())
            .then_some(Effect::Menu(pointer, self.settings.language == "en"));
        }
        if message == WM_LBUTTONDOWN && inside && self.pending.is_none() {
            self.landing = None;
            self.popup.capture(true);
            self.press = Some(Press {
                origin: pointer,
                grip: Grip::new(pointer, frame.bounds, frame.side, frame.scale),
                action: self.surface.hit(frame.local(pointer)),
                moved: false,
            });
            return None;
        }
        let press = self.press.as_mut()?;
        press.moved |= pointer.moved(press.origin, px(6, frame.scale));
        if message != WM_LBUTTONUP && (message != WM_TIMER || window::left_pressed()) {
            return None;
        }
        let press = self.press.take()?;
        self.popup.capture(false);
        if press.dragging() {
            let screen = &self.screens[self.screen(pointer, true)?];
            let dock = press.grip.release(screen.work, pointer, screen.scale);
            let destination = screen.work.dock(dock, Mode::Bar, 0, screen.scale);
            self.landing = Some(Landing::new(
                press.grip.side,
                pointer,
                self.drag_bounds(press.grip, pointer, screen),
                destination,
                unsafe { GetTickCount64() },
            ));
            self.motion = Motion::default();
            self.surface.collapse();
            return Some(Effect::Move(dock, screen.display.clone()));
        }
        if !press.moved
            && message == WM_LBUTTONUP
            && inside
            && press.action == self.surface.hit(frame.local(pointer))
        {
            return self.action(press.action, now);
        }
        None
    }

    fn handle(&mut self, message: u32, word: usize) -> Option<Effect> {
        let now = now_ms();
        let was_editing = self.surface.editing;
        let mut effect = None;
        match message {
            editor::SUBMIT | editor::CANCEL | editor::BLUR | editor::TAB | editor::CHANGE => {
                let from_title = self
                    .editor
                    .as_ref()
                    .is_some_and(|field| field.matches(word));
                if !from_title
                    && !self
                        .clock_field
                        .as_ref()
                        .is_some_and(|field| field.matches(word))
                {
                    return None;
                }
                match message {
                    editor::SUBMIT => effect = self.action(Action::Submit, now),
                    editor::TAB => {
                        if let (Some(title), Some(clock)) = (&self.editor, &self.clock_field) {
                            if from_title {
                                clock.focus();
                            } else {
                                title.focus();
                            }
                        }
                    }
                    editor::CHANGE => {
                        if self.surface.mode != Mode::Compose {
                            return None;
                        }
                        let draft = &self.surface.draft;
                        let input = if from_title {
                            &self.editor
                        } else {
                            &self.clock_field
                        };
                        let previous = if from_title {
                            &draft.title
                        } else {
                            &draft.clock
                        };
                        if input.as_ref().is_none_or(|field| &field.text() == previous) {
                            return None;
                        }
                        self.read_inputs();
                        self.surface.draft.problem = None;
                    }
                    // Focus changes between the two owned EDIT windows post BLUR asynchronously.
                    editor::BLUR
                        if self
                            .editor
                            .iter()
                            .chain(&self.clock_field)
                            .any(|field| field.has_focus()) =>
                    {
                        return None
                    }
                    _ => {
                        self.end_edit();
                        if self.surface.mode == Mode::Summary {
                            self.surface.keep_open(now);
                        } else if message == editor::CANCEL {
                            self.surface.draft = Draft::default();
                        }
                    }
                }
            }
            WM_CAPTURECHANGED | WM_CANCELMODE => self.cancel_press(),
            WM_DISPLAYCHANGE | WM_SETTINGCHANGE | WM_DPICHANGED | WM_POWERBROADCAST => {
                self.reduced = platform::reduce_motion();
                self.screens.clear();
                self.current = None;
            }
            WM_TIMECHANGE => self.last_probe = 0,
            WM_MOUSEMOVE if self.press.is_none() => self.active = true,
            WM_TIMER if self.press.is_none() => {}
            _ => effect = self.input(message, now),
        }
        if !matches!(effect, Some(Effect::Move(..))) {
            self.refresh(
                now,
                effect.is_some()
                    || was_editing != self.surface.editing
                    || matches!(message, WM_LBUTTONUP | editor::SUBMIT | editor::CHANGE),
            );
        }
        effect
    }
}

fn dispatch(hwnd: HWND, message: u32, word: usize) -> bool {
    let result = EDGE.with(|slot| {
        let mut stored = slot.try_borrow_mut().ok()?;
        let edge = stored.as_mut().filter(|edge| edge.popup.hwnd == hwnd)?;
        Some(
            edge.handle(message, word)
                .map(|effect| (effect, edge.app.clone())),
        )
    });
    let Some(result) = result else {
        return false;
    };
    if let Some((effect, app)) = result {
        effect.run(app, hwnd);
    }
    true
}
