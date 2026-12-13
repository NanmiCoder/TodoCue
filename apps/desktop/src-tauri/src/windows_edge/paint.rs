use super::{
    dib::{Dib, Face, Type},
    model::{
        header_height, Action, Bounds, Mode, Point, Surface, Task, COMPLETE_END, FOOTER,
        RESCHEDULE_START, ROW, ROW_LIMIT, SUBMIT_START, SUMMARY_ACTIONS, SUMMARY_CLOSE,
        SUMMARY_HEADER, SUMMARY_NEXT, WIDTH,
    },
    motion::{Light, Shape},
    quick::{self, Alert, OptionButton, Problem},
    raster::{Canvas, MUTED, WHITE},
};
use crate::notch_display::Placement;
use windows::Win32::Graphics::Gdi::{DRAW_TEXT_FORMAT, DT_CENTER, DT_LEFT, DT_RIGHT};

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Frame {
    pub bounds: Bounds,
    pub mode: Mode,
    pub side: Placement,
    pub scale: f64,
    pub shape: Shape,
    pub opacity: f32,
    pub title_opacity: f32,
    pub light: Light,
    pub countdown: Option<u64>,
    pub overdue: bool,
    pub row_minutes: [Option<u64>; ROW_LIMIT],
}

impl Frame {
    pub fn local(self, pointer: Point) -> Point {
        Point(
            (f64::from(pointer.0 - self.bounds.left) / self.scale).floor() as i32,
            (f64::from(pointer.1 - self.bounds.top) / self.scale).floor() as i32,
        )
    }

    pub fn inside(self, pointer: Point) -> bool {
        self.bounds
            .inside(pointer, self.shape.radius * self.scale as f32)
    }

    pub fn interactive(self, pointer: Point) -> bool {
        if self.mode == Mode::Receipt
            || (self.mode == Mode::Summary
                && ((self.shape.width - WIDTH as f32).abs() > 1.
                    || (self.shape.height - (SUMMARY_HEADER + FOOTER) as f32).abs() > 1.))
        {
            return false;
        }
        self.inside(pointer) && (self.mode == Mode::Bar || self.opacity >= 0.95)
    }

    pub fn same_content(mut self, other: Self) -> bool {
        self.light = other.light;
        self.bounds.left = other.bounds.left;
        self.bounds.top = other.bounds.top;
        self == other
    }

    pub fn same_shadow(self, other: Self) -> bool {
        self.bounds.width == other.bounds.width
            && self.bounds.height == other.bounds.height
            && self.shape.radius == other.shape.radius
            && self.scale == other.scale
    }
}

pub struct Scene<'data> {
    pub surface: &'data Surface,
    pub english: bool,
    pub now: u64,
    pub hover: Option<&'data Action>,
    pub pending: Option<&'data str>,
}

#[derive(Default)]
pub struct Renderer {
    bitmap: Option<Dib>,
    base: Vec<u32>,
    fonts: Type,
}

impl Renderer {
    pub fn render(&mut self, frame: Frame, scene: Scene, dirty: bool) -> Option<&mut Dib> {
        let Bounds { width, height, .. } = frame.bounds;
        let bitmap = Dib::sized(&mut self.bitmap, width, height)?;
        let size = width as usize * height as usize;
        if dirty || self.base.len() != size {
            self.base.resize(size, 0);
            let mut canvas = Canvas::new(&mut self.base, width, height, frame.scale);
            canvas.body(frame.shape.radius);
            canvas.opacity = frame.opacity;
            Layout {
                canvas,
                fonts: &mut self.fonts,
                scene,
            }
            .paint(frame);
        }
        let mut canvas = Canvas::new(bitmap.pixels(), width, height, frame.scale);
        canvas.pixels.copy_from_slice(&self.base);
        canvas.instrument(frame.shape, frame.light);
        Some(bitmap)
    }
}

struct Layout<'pixels, 'data> {
    canvas: Canvas<'pixels>,
    fonts: &'pixels mut Type,
    scene: Scene<'data>,
}

impl Layout<'_, '_> {
    fn label<'text>(&self, chinese: &'text str, english: &'text str) -> &'text str {
        if self.scene.english {
            english
        } else {
            chinese
        }
    }

    fn text(
        &mut self,
        area: [i32; 4],
        value: &str,
        size: i32,
        face: Face,
        color: u32,
        align: DRAW_TEXT_FORMAT,
    ) {
        self.fonts
            .draw(&mut self.canvas, area, value, size, face, color, align);
    }

    fn number(&mut self, frame: Frame, value: &str) {
        let [horizontal, vertical, size] = frame.shape.reading.map(|value| value.round() as i32);
        let clock = frame.countdown.is_some();
        let half = if clock { 50 } else { 22 };
        let size = match value.len() {
            3 => size - (19 - size).clamp(0, 3),
            6.. => size - 3,
            _ => size,
        };
        if !clock {
            self.canvas.opacity = ((frame.shape.reading[2] - 7.) / 7.).clamp(0., 1.);
        }
        if size > 0 {
            let area = [
                horizontal - half,
                vertical - 20,
                horizontal + half,
                vertical + 20,
            ];
            self.text(area, value, size, Face::Digits, WHITE, DT_CENTER);
        }
        self.canvas.opacity = frame.opacity;
    }

    fn paint(&mut self, frame: Frame) {
        let data = &self.scene.surface.data;
        let number = data.count;
        let count = if !data.loaded() {
            "--".to_owned()
        } else if number > 99 {
            "99+".to_owned()
        } else {
            format!("{number:02}")
        };
        let reading = match frame.countdown {
            Some(left) => format!("{:02}:{:02}", left / 60, left % 60),
            None => count,
        };
        if matches!(
            frame.mode,
            Mode::Bar | Mode::List | Mode::Summary | Mode::Receipt
        ) {
            self.number(frame, &reading);
        }
        match frame.mode {
            Mode::Bar => {}
            Mode::List => self.list(frame),
            Mode::Compose => self.composer(),
            Mode::Summary => self.summary(),
            Mode::Receipt => self.receipt(frame),
            Mode::Celebration | Mode::Error => {
                let title = if frame.mode == Mode::Celebration {
                    self.label("今日已全部完成", "All done today")
                } else {
                    self.label("操作失败，请重试", "Failed. Try again.")
                };
                self.text([49, 0, 219, 52], title, 15, Face::Title, WHITE, DT_LEFT);
            }
        }
    }

    fn summary(&mut self) {
        let surface = self.scene.surface;
        let Some(current) = surface.reminder.as_ref() else {
            return;
        };
        let hover = self.scene.hover;
        let pending = self.scene.pending == Some(&current.id);
        let label = if surface.invalid_minutes {
            self.label("需填 1–43200", "Use 1–43200")
        } else if current.urgent {
            self.label("紧急提醒", "Urgent")
        } else if surface.automatic {
            self.label("到点提醒", "Reminder")
        } else {
            self.label("待处理提醒", "To review")
        };
        self.text([55, 11, 154, 39], label, 13, Face::Text, MUTED, DT_LEFT);
        let total = surface.data.unhandled.len();
        if total > 1 && !surface.editing {
            let selected = hover == Some(&Action::Next);
            if selected {
                self.canvas
                    .highlight([SUMMARY_NEXT, 9, SUMMARY_CLOSE, 41], 0.085);
            }
            let ink = if selected { WHITE } else { MUTED };
            let position = surface.position().unwrap_or(0) + 1;
            let page = if total < 10 {
                format!("{position} / {total}")
            } else {
                format!("{position}/{total}")
            };
            self.text(
                [SUMMARY_NEXT, 10, SUMMARY_CLOSE - 19, 40],
                &page,
                12,
                Face::Digits,
                ink,
                DT_CENTER,
            );
            self.canvas.line([300., 21., 304., 25.], 1.5, ink, 1.);
            self.canvas.line([300., 29., 304., 25.], 1.5, ink, 1.);
        }
        let closing = hover == Some(&Action::Collapse);
        if closing {
            self.canvas.highlight([318, 9, 350, 41], 0.085);
        }
        let ink = if closing { WHITE } else { MUTED };
        self.canvas.line([330., 21., 338., 29.], 1.45, ink, 1.);
        self.canvas.line([330., 29., 338., 21.], 1.45, ink, 1.);
        self.text(
            [55, 39, 338, 72],
            &current.title,
            17,
            Face::Title,
            WHITE,
            DT_LEFT,
        );
        self.divider(SUMMARY_HEADER);
        if surface.editing {
            self.enter_arrow(SUMMARY_HEADER);
            return;
        }
        if pending {
            self.text(
                [16, SUMMARY_HEADER, WIDTH - 16, SUMMARY_HEADER + FOOTER],
                self.label("正在处理…", "Saving…"),
                14,
                Face::Text,
                MUTED,
                DT_CENTER,
            );
            return;
        }
        let Some(buttons) = surface.summary_buttons() else {
            return;
        };
        let captions = [
            self.label("完成", "Done"),
            self.label("10 分钟后", "In 10 min"),
            self.label("1 小时后", "In 1 hour"),
            self.label("自定义", "Custom"),
        ];
        for (index, button) in buttons.iter().enumerate() {
            let left = SUMMARY_ACTIONS[index];
            let right = SUMMARY_ACTIONS[index + 1];
            let selected = hover == Some(button);
            if selected {
                self.canvas.highlight(
                    [left, SUMMARY_HEADER + 6, right, SUMMARY_HEADER + FOOTER - 7],
                    0.085,
                );
            }
            let ink = if selected || index == 0 { WHITE } else { MUTED };
            let inset = if index == 0 {
                self.canvas.line([20., 110., 24., 114.], 1.6, ink, 1.);
                self.canvas.line([24., 114., 31., 106.], 1.6, ink, 1.);
                16
            } else {
                0
            };
            self.text(
                [left + inset, SUMMARY_HEADER, right, SUMMARY_HEADER + FOOTER],
                captions[index],
                14,
                if index == 0 { Face::Title } else { Face::Text },
                ink,
                DT_CENTER,
            );
        }
    }

    fn receipt(&mut self, frame: Frame) {
        let Some(receipt) = &self.scene.surface.receipt else {
            return;
        };
        let status = match receipt.minutes {
            Some(minutes) if self.scene.english => format!("Snoozed · {minutes} min"),
            Some(minutes) => format!("已延后 {minutes} 分钟"),
            None if receipt.cleared => self.label("今日已全部完成", "All done today").to_owned(),
            None => self.label("已完成", "Done").to_owned(),
        };
        self.text([55, 11, 286, 39], &status, 15, Face::Title, WHITE, DT_LEFT);
        self.canvas.opacity = frame.opacity * (2. * frame.title_opacity - 1.).clamp(0., 1.);
        self.text(
            [55, 39, 286, 72],
            &receipt.title,
            17,
            Face::Title,
            WHITE,
            DT_LEFT,
        );
        if receipt.minutes.is_none() {
            self.canvas.opacity = frame.opacity * (1. - 2. * frame.title_opacity).clamp(0., 1.);
            self.text(
                [55, 39, 286, 72],
                self.label("今日剩余", "Left today"),
                14,
                Face::Text,
                MUTED,
                DT_LEFT,
            );
        }
        self.canvas.opacity = frame.opacity;
    }

    fn list(&mut self, frame: Frame) {
        let surface = self.scene.surface;
        let data = &surface.data;
        let focus = data.focus(self.scene.now);
        let review;
        let title = match focus {
            _ if !data.unhandled.is_empty() => {
                review = format!(
                    "{} {} ›",
                    self.label("查看提醒", "Review"),
                    data.unhandled.len()
                );
                &review
            }
            Some(focus) if focus.paused => self.label("专注已暂停", "Paused"),
            Some(focus) if !focus.title.is_empty() => &focus.title,
            Some(_) => self.label("专注中", "Focus"),
            None if data.quiet => self.label("勿扰中", "Quiet mode"),
            None if data.privacy => self.label("隐私模式", "Private"),
            None if data.tasks.is_empty() => "TodoCue",
            None if frame.overdue => self.label("今日待办 · 有逾期", "Today · Overdue"),
            None => self.label("今日待办", "Today"),
        };
        let end = if frame.countdown.is_some() { 250 } else { 292 };
        self.text([54, 7, end, 57], title, 17, Face::Title, WHITE, DT_LEFT);
        if data.tasks.is_empty() {
            let hint = if !data.loaded() {
                self.label("桌面浮条", "Desktop edge bar")
            } else if data.privacy && data.count > 0 {
                self.label("任务标题已隐藏", "Task titles are hidden")
            } else {
                self.label("今天暂无待办", "No tasks today")
            };
            self.text([54, 48, 339, 72], hint, 13, Face::Text, MUTED, DT_LEFT);
        }
        let header = header_height(data.tasks.len());
        for (index, task) in data.tasks.iter().enumerate() {
            self.row(header + index as i32 * ROW, task, frame.row_minutes[index]);
        }
        self.footer(header + ROW * data.tasks.len() as i32);
    }

    fn row(&mut self, top: i32, task: &Task, minutes: Option<u64>) {
        let middle = (top + ROW / 2) as f32;
        let hover = self.scene.hover;
        let completing = matches!(hover, Some(Action::Complete(id, _)) if *id == task.id);
        let rescheduling = matches!(hover, Some(Action::Reschedule(id)) if *id == task.id);
        let opening = matches!(hover, Some(Action::Task(id)) if *id == task.id);
        if completing || rescheduling || opening {
            self.canvas
                .highlight([9, top + 1, WIDTH - 9, top + ROW - 1], 0.077);
        }
        if self.scene.pending == Some(task.id.as_str()) {
            for center in [22., 27., 32.] {
                self.canvas
                    .line([center, middle, center, middle], 2.5, MUTED, 1.);
            }
        } else {
            let highlighted = completing && self.scene.pending.is_none();
            self.canvas.ring(
                [27., middle],
                8.5,
                1.45,
                if highlighted { WHITE } else { MUTED },
            );
            if highlighted {
                self.canvas
                    .line([23., middle, 26., middle + 3.], 1.5, WHITE, 1.);
                self.canvas
                    .line([26., middle + 3., 31., middle - 3.], 1.5, WHITE, 1.);
            }
        }
        let overdue = minutes == Some(0);
        let due = if overdue {
            Some(self.label("已逾期", "Overdue").to_owned())
        } else {
            minutes.map(|minutes| match (minutes, self.scene.english) {
                (0..=59, true) => format!("Due in {minutes} min"),
                (0..=59, false) => format!("还有 {minutes} 分钟"),
                (_, true) => format!("Due in {}h {:02}m", minutes / 60, minutes % 60),
                (_, false) => format!("还有 {} 小时 {:02} 分钟", minutes / 60, minutes % 60),
            })
        };
        let reminder = task
            .reminder_label
            .as_ref()
            .map(|time| format!("{} {time}", self.label("提醒", "Alert")));
        let caption = [
            due.as_deref(),
            task.priority.label(self.scene.english),
            reminder.as_deref(),
        ]
        .into_iter()
        .flatten()
        .collect::<Vec<_>>()
        .join(" · ");
        let title = if !caption.is_empty() {
            [top + 4, top + 30]
        } else {
            [top, top + ROW]
        };
        self.text(
            [COMPLETE_END, title[0], RESCHEDULE_START - 5, title[1]],
            &task.title,
            15,
            Face::Text,
            WHITE,
            DT_LEFT,
        );
        if !caption.is_empty() {
            self.text(
                [COMPLETE_END, top + 28, RESCHEDULE_START - 5, top + 48],
                &caption,
                12,
                if overdue { Face::Title } else { Face::Text },
                MUTED,
                DT_LEFT,
            );
        }
        if rescheduling {
            self.canvas.highlight(
                [RESCHEDULE_START + 1, top + 10, WIDTH - 15, top + ROW - 10],
                0.09,
            );
        }
        self.text(
            [RESCHEDULE_START, top, WIDTH - 14, top + ROW],
            self.label("改期", "Reschedule"),
            13,
            Face::Text,
            if rescheduling { WHITE } else { MUTED },
            DT_CENTER,
        );
    }

    fn composer(&mut self) {
        let draft = &self.scene.surface.draft;
        let hover = self.scene.hover;
        let closing = hover == Some(&Action::Cancel);
        if closing {
            self.canvas.highlight(quick::CLOSE, 0.09);
        }
        let ink = if closing { WHITE } else { MUTED };
        self.canvas.line([326., 24., 334., 32.], 1.55, ink, 1.);
        self.canvas.line([326., 32., 334., 24.], 1.55, ink, 1.);
        self.divider(52);
        for (y, zh, en) in [
            (60, "优先级", "Priority"),
            (98, "提醒", "Remind"),
            (136, "指定", "Date"),
        ] {
            self.text(
                [20, y, 75, y + 32],
                self.label(zh, en),
                13,
                Face::Text,
                MUTED,
                DT_LEFT,
            );
        }
        for button in quick::OPTIONS {
            let selected = draft.selected(button.option, &self.scene.surface.data.date);
            if button.option == OptionButton::Alert(Alert::At) && selected {
                // The actual date and time are in the native edit field.
                self.canvas
                    .line([190., 165., 337., 165.], 1., 0x83c2ff, 0.86);
                continue;
            }
            let over = hover == Some(&Action::Option(button.option));
            let color = if selected {
                self.canvas
                    .tint(button.area, 0x4286fa, if over { 0.47 } else { 0.34 });
                0xcbe6ff
            } else {
                self.canvas
                    .highlight(button.area, if over { 0.135 } else { 0.052 });
                if over {
                    WHITE
                } else {
                    0xc3cad4
                }
            };
            self.text(
                button.area,
                self.label(button.zh, button.en),
                if self.scene.english { 12 } else { 13 },
                if selected { Face::Title } else { Face::Text },
                color,
                DT_CENTER,
            );
        }
        let hint = match draft.problem {
            Some(Problem::Title) => self.label("请先输入待办标题", "Enter a task title"),
            Some(Problem::Past) => self.label("请选择将来的提醒时间", "Choose a future time"),
            Some(Problem::Format) => {
                self.label("格式应为 YYYY-MM-DD HH:mm", "Use YYYY-MM-DD HH:mm")
            }
            Some(Problem::Ambiguous) => {
                self.label("夏令时切换，请换个时间", "DST change. Pick another time")
            }
            Some(Problem::Unavailable) => self.label("时间信息暂不可用", "Time unavailable"),
            None => match draft.alert {
                Alert::Off => self.label("添加到今日 · 不提醒", "Today · No reminder"),
                Alert::Ten => self.label("10 分钟后提醒", "Remind in 10 minutes"),
                Alert::Hour => self.label("1 小时后提醒", "Remind in 1 hour"),
                Alert::Morning => self.label("明天 09:00 提醒", "Remind tomorrow at 09:00"),
                Alert::At => &self.scene.surface.data.timezone,
            },
        };
        self.text(
            [21, 177, 243, 211],
            hint,
            13,
            Face::Text,
            if draft.problem.is_some() {
                0xffaf98
            } else {
                MUTED
            },
            DT_LEFT,
        );
        self.canvas.tint(
            quick::SAVE,
            0x2777ed,
            if hover == Some(&Action::Submit) {
                1.0
            } else {
                0.88
            },
        );
        self.text(
            quick::SAVE,
            self.label("添加  ↵", "Add  ↵"),
            14,
            Face::Title,
            WHITE,
            DT_CENTER,
        );
    }

    fn divider(&mut self, top: i32) {
        self.canvas
            .line([21., top as f32, 339., top as f32], 1., WHITE, 0.115);
    }

    fn enter_arrow(&mut self, top: i32) {
        let middle = (top + FOOTER / 2) as f32;
        if self.scene.hover == Some(&Action::Submit) {
            self.canvas
                .highlight([SUBMIT_START, top + 6, WIDTH - 10, top + FOOTER - 7], 0.08);
        }
        for segment in [
            [334., middle - 6., 334., middle + 2.],
            [334., middle + 2., 320., middle + 2.],
            [320., middle + 2., 325., middle - 3.],
            [320., middle + 2., 325., middle + 7.],
        ] {
            self.canvas.line(segment, 1.65, 0xc6e9ff, 1.);
        }
    }

    fn footer(&mut self, top: i32) {
        let adding = self.scene.hover == Some(&Action::NewTask);
        let opening = self.scene.hover == Some(&Action::Open);
        let middle = (top + FOOTER / 2) as f32;
        let ink = if adding { WHITE } else { MUTED };
        self.divider(top);
        if adding || opening {
            let (left, right) = if adding {
                (10, WIDTH / 2)
            } else {
                (WIDTH / 2, WIDTH - 10)
            };
            self.canvas
                .highlight([left, top + 6, right, top + FOOTER - 7], 0.068);
        }
        self.canvas.line([21., middle, 33., middle], 1.6, ink, 1.);
        self.canvas
            .line([27., middle - 6., 27., middle + 6.], 1.6, ink, 1.);
        self.text(
            [43, top, WIDTH / 2, top + FOOTER],
            self.label("添加待办", "Add task"),
            14,
            Face::Text,
            ink,
            DT_LEFT,
        );
        self.text(
            [WIDTH / 2, top, 312, top + FOOTER],
            self.label("打开面板", "Open panel"),
            14,
            Face::Title,
            WHITE,
            DT_RIGHT,
        );
        self.canvas
            .line([322., middle, 333., middle], 1.5, WHITE, 1.);
        self.canvas
            .line([328., middle - 5., 333., middle], 1.5, WHITE, 1.);
        self.canvas
            .line([328., middle + 5., 333., middle], 1.5, WHITE, 1.);
    }
}
