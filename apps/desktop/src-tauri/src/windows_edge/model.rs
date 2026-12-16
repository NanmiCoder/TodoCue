use super::quick::{self, Draft, OptionButton};
use crate::notch_display::Placement;
use serde_json::Value;
use std::collections::{HashMap, HashSet};

pub const HIDE_MS: u64 = 30 * 60 * 1000;
const PREVIEW_MS: u64 = 5000;
pub const ROW_LIMIT: usize = 5;
pub const BAR_LENGTH: i32 = 64;
pub const BAR_THICKNESS: i32 = 32;
pub const GAP: i32 = 8;
pub const HEADER: i32 = 64;
pub const ROW: i32 = 54;
pub const FOOTER: i32 = 52;
pub const WIDTH: i32 = 360;
pub const SUMMARY_HEADER: i32 = 84;
pub const SUMMARY_NEXT: i32 = WIDTH - 124;
pub const SUMMARY_CLOSE: i32 = WIDTH - 44;
pub const SUMMARY_ACTIONS: [i32; 5] = [8, 88, 186, 280, WIDTH - 8];
pub const REMINDER_MS: u64 = 5000;
pub const MAX_MINUTES: u32 = 43_200;
pub const SUBMIT_START: i32 = WIDTH - 56;
pub const COMPLETE_END: i32 = 48;
pub const RESCHEDULE_START: i32 = WIDTH - 104;
const DWELL_MS: u64 = 250;
const LEAVE_MS: u64 = 280;

pub fn header_height(rows: usize) -> i32 {
    if rows == 0 {
        84 // Room for the empty-state hint above the quick-add footer.
    } else {
        HEADER
    }
}

pub(super) fn utc_ms(value: &Value) -> Option<u64> {
    let text = value.as_str()?.strip_suffix('Z')?;
    if !text.is_ascii()
        || text.len() < 19
        || &text[4..5] != "-"
        || &text[7..8] != "-"
        || &text[10..11] != "T"
        || &text[13..14] != ":"
        || &text[16..17] != ":"
    {
        return None;
    }
    let number = |start, end| {
        let field: &str = text.get(start..end)?;
        if !field.bytes().all(|byte| byte.is_ascii_digit()) {
            return None;
        }
        field.parse::<u64>().ok()
    };
    let millis = if text.len() == 19 {
        0
    } else {
        let fraction = text[19..].strip_prefix('.')?;
        if fraction.is_empty() || !fraction.bytes().all(|byte| byte.is_ascii_digit()) {
            return None;
        }
        let digits = fraction.len().min(3);
        number(20, 20 + digits)? * 10_u64.pow((3 - digits) as u32)
    };
    let year = number(0, 4)?;
    let month = number(5, 7)?;
    let day = number(8, 10)?;
    let hour = number(11, 13)?;
    let minute = number(14, 16)?;
    let second = number(17, 19)?;
    if year < 1970 || !(1..=12).contains(&month) || hour >= 24 || minute >= 60 || second >= 60 {
        return None;
    }
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let months = [
        31,
        28 + u64::from(leap),
        31,
        30,
        31,
        30,
        31,
        31,
        30,
        31,
        30,
        31,
    ];
    let index = month as usize - 1;
    if !(1..=months[index]).contains(&day) {
        return None;
    }
    let leaps = |years: u64| years / 4 - years / 100 + years / 400;
    let days = (year - 1970) * 365 + leaps(year - 1) - leaps(1969)
        + months[..index].iter().sum::<u64>()
        + day
        - 1;
    Some((days * 86400 + hour * 3600 + minute * 60 + second) * 1000 + millis)
}

#[derive(Clone, Debug, PartialEq)]
pub struct Task {
    pub id: String,
    pub version: u64,
    pub title: String,
    pub overdue: bool,
    pub due: Option<u64>,
    pub priority: quick::Priority,
    pub reminder_label: Option<String>,
}

impl Task {
    pub fn overdue_at(&self, now_ms: u64) -> bool {
        self.overdue || self.due.is_some_and(|due| due <= now_ms)
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Focus {
    pub title: String,
    pub paused: bool,
    pub seconds: u64,
    pub received: u64,
}

impl Focus {
    pub fn left(&self, now_ms: u64) -> u64 {
        if self.paused {
            self.seconds
        } else {
            self.seconds
                .saturating_sub(now_ms.saturating_sub(self.received) / 1000)
        }
    }
}

#[derive(Default, Debug, PartialEq)]
pub struct Snapshot {
    pub date: String,
    pub timezone: String,
    completed: usize,
    pub count: usize,
    pub tasks: Vec<Task>,
    pub unhandled: Vec<Reminder>,
    queue_available: bool,
    pub focus: Option<Focus>,
    pub quiet: bool,
    pub privacy: bool,
    overdue: bool,
    next_due: Option<u64>,
    next_reminder: Option<u64>,
}

fn title(task: &Value, privacy: bool) -> String {
    if privacy {
        String::new()
    } else {
        task["title"]
            .as_str()
            .unwrap_or_default()
            .chars()
            .take(128)
            .collect()
    }
}

impl Snapshot {
    pub fn read(board: &Value, state: &Value, now_ms: u64) -> Option<Self> {
        let today = &board["today"];
        let items = today["items"].as_array()?;
        let privacy = state["privacy"].as_bool()?;
        let mut data = Self {
            date: today["date"].as_str()?.to_owned(),
            timezone: board["context"]["timezone"]
                .as_str()
                .unwrap_or_default()
                .to_owned(),
            completed: today["completed"].as_array()?.len(),
            count: items.len(),
            privacy,
            quiet: state["quiet"].as_bool()?,
            ..Self::default()
        };
        if let Some(focus) = state.get("focus").filter(|focus| !focus.is_null()) {
            data.focus = Some(Focus {
                title: title(focus, privacy),
                seconds: focus["remainingSeconds"].as_u64()?,
                paused: focus["paused"].as_bool()?,
                received: now_ms,
            });
        }
        for item in items {
            let task = &item["task"];
            let overdue = item["section"] == "overdue";
            let due = utc_ms(&task["dueAt"]);
            data.overdue |= overdue;
            data.next_due = data.next_due.into_iter().chain(due).min();
            if data.tasks.len() < ROW_LIMIT && !privacy {
                data.tasks.push(Task {
                    id: task["id"].as_str()?.to_owned(),
                    version: task["version"].as_u64()?,
                    title: title(task, false),
                    overdue,
                    due,
                    priority: quick::Priority::read(&task["priority"]),
                    reminder_label: utc_ms(&task["reminderAt"])
                        .and_then(|at| quick::reminder_label(at, &data.date, &data.timezone)),
                });
            }
        }
        data.queue_available = state["unhandled"].is_array();
        if !privacy && !data.muted(now_ms) {
            let all = board["all"].as_array()?;
            data.next_reminder = all
                .iter()
                .filter(|task| task["status"] == "todo")
                .filter_map(|task| utc_ms(&task["reminderAt"]))
                .filter(|time| *time > now_ms)
                .min();
            if let Some(queue) = state["unhandled"]
                .as_array()
                .filter(|queue| !queue.is_empty())
            {
                let tasks: HashMap<_, _> = all
                    .iter()
                    .filter_map(|task| Some((task["id"].as_str()?, task)))
                    .collect();
                let today_ids: HashSet<_> = items
                    .iter()
                    .filter_map(|item| item["task"]["id"].as_str())
                    .collect();
                let mut seen = HashSet::new();
                for entry in queue {
                    let Some(id) = entry["taskId"].as_str() else {
                        continue;
                    };
                    let Some(task) = tasks.get(id) else { continue };
                    if let Some(reminder) =
                        Reminder::current(entry, task, today_ids.contains(id), now_ms)
                    {
                        if seen.insert(id) {
                            data.unhandled.push(reminder);
                        }
                    }
                }
            }
        }
        Some(data)
    }

    pub fn overdue(&self, now_ms: u64) -> bool {
        self.overdue || self.next_due.is_some_and(|due| due <= now_ms)
    }

    pub fn loaded(&self) -> bool {
        !self.date.is_empty()
    }

    fn muted(&self, now_ms: u64) -> bool {
        self.quiet || self.focus(now_ms).is_some_and(|focus| !focus.paused)
    }

    pub fn progress(&self, now_ms: u64) -> Option<f32> {
        if self.privacy || self.muted(now_ms) {
            return None;
        }
        let remaining = self.next_reminder?.checked_sub(now_ms)?;
        (remaining <= 60_000).then(|| 1. - remaining as f32 / 60_000.)
    }

    /// How near the next reminder is: 0 at half an hour or more, rising to 1 as it comes due, in
    /// 30-second steps. The lens glows with it, so "soon" shows without opening the bar.
    pub fn approach(&self, now_ms: u64) -> f32 {
        const WINDOW: u64 = 30 * 60_000;
        if self.privacy || self.muted(now_ms) {
            return 0.;
        }
        match self.next_reminder.and_then(|at| at.checked_sub(now_ms)) {
            Some(remaining) if remaining < WINDOW => {
                let steps = (WINDOW - remaining) / 30_000;
                steps as f32 / (WINDOW / 30_000) as f32
            }
            _ => 0.,
        }
    }

    pub fn focus(&self, now_ms: u64) -> Option<&Focus> {
        self.focus.as_ref().filter(|focus| focus.left(now_ms) > 0)
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Reminder {
    pub id: String,
    pub cue_id: String,
    pub title: String,
    pub version: u64,
    pub urgent: bool,
    pub today: bool,
    fire_at: String,
}

impl Reminder {
    fn current(entry: &Value, task: &Value, today: bool, now_ms: u64) -> Option<Self> {
        let id = entry["taskId"].as_str()?;
        let cue_id = entry["id"].as_str()?;
        let fire_at = entry["fireAt"].as_str()?;
        if id.is_empty()
            || cue_id.is_empty()
            || task["id"] != id
            || task["status"] != "todo"
            || task["reminderAt"] != fire_at
            || utc_ms(&entry["fireAt"])? > now_ms + 5000
        {
            return None;
        }
        Some(Self {
            id: id.to_owned(),
            cue_id: cue_id.to_owned(),
            title: title(task, false),
            version: task["version"].as_u64()?,
            urgent: task["priority"] == "high",
            today,
            fire_at: fire_at.to_owned(),
        })
    }

    pub fn read(event: &Value, board: &Value, data: &Snapshot, now_ms: u64) -> Option<Self> {
        if data.privacy || data.muted(now_ms) || event["type"] != "reminder.fired" {
            return None;
        }
        let at = utc_ms(&event["at"])?;
        if at > now_ms + 5000 || now_ms >= at + 120_000 || event["id"].as_str()?.is_empty() {
            return None;
        }
        let related = &event["related"];
        if data.queue_available {
            let current = data.unhandled.iter().find(|item| {
                event["id"] == item.cue_id
                    && related["taskId"] == item.id
                    && related["fireAt"] == item.fire_at
            })?;
            let grouped = related["count"]
                .as_str()
                .and_then(|count| count.parse::<usize>().ok())
                .unwrap_or(1)
                > 1;
            return Some(
                data.unhandled
                    .iter()
                    .find(|item| grouped && item.urgent && item.fire_at == current.fire_at)
                    .unwrap_or(current)
                    .clone(),
            );
        }
        let id = related["taskId"].as_str()?;
        let task = board["all"]
            .as_array()?
            .iter()
            .find(|task| task["id"] == id)?;
        let today = board["today"]["items"]
            .as_array()?
            .iter()
            .any(|item| item["task"]["id"] == id);
        let mut entry = related.clone();
        entry["id"] = event["id"].clone();
        Self::current(&entry, task, today, now_ms)
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub enum Mode {
    #[default]
    Bar,
    List,
    Compose,
    Summary,
    Receipt,
    Celebration,
    Error,
}

impl Mode {
    pub fn size(self, side: Placement, rows: usize) -> (i32, i32) {
        let horizontal = matches!(side, Placement::Top | Placement::Bottom);
        match self {
            Self::Bar if horizontal => (BAR_LENGTH, BAR_THICKNESS),
            Self::Bar => (BAR_THICKNESS, BAR_LENGTH),
            Self::List => (WIDTH, header_height(rows) + ROW * rows as i32 + FOOTER),
            Self::Compose => (WIDTH, quick::HEIGHT),
            Self::Summary => (WIDTH, SUMMARY_HEADER + FOOTER),
            Self::Receipt => (WIDTH, SUMMARY_HEADER),
            Self::Celebration | Self::Error => (232, 52),
        }
    }

    pub fn radius(self) -> i32 {
        match self {
            Self::Bar => BAR_THICKNESS / 2,
            Self::List | Self::Compose | Self::Summary | Self::Receipt => 24,
            Self::Celebration | Self::Error => 26,
        }
    }
}

#[derive(Debug, PartialEq)]
pub struct Receipt {
    id: String,
    version: u64,
    pub title: String,
    pub minutes: Option<u32>,
    pub cleared: bool,
}

#[derive(Default)]
pub struct Surface {
    pub data: Snapshot,
    pub draft: Draft,
    pub reminder: Option<Reminder>,
    pub receipt: Option<Receipt>,
    pub started: u64,
    pub automatic: bool,
    pub invalid_minutes: bool,
    pub mode: Mode,
    pub editing: bool,
    pub menu_open: bool,
    pub hidden_until: u64,
    pub panel: bool,
    pub fullscreen: bool,
    summary_origin: Option<Point>,
    engaged: bool,
    dismissed_at: Option<Point>,
    dwell: Option<(Point, u64)>,
    leave: Option<u64>,
    expires: u64,
}

impl Surface {
    pub fn update(
        &mut self,
        mut next: Snapshot,
        reminder: Option<Reminder>,
        fresh: bool,
        now_ms: u64,
    ) {
        if !next.privacy
            && !next.muted(now_ms)
            && self.receipt.as_ref().is_some_and(|receipt| {
                next.tasks
                    .iter()
                    .any(|task| task.id == receipt.id && task.version <= receipt.version)
                    || next
                        .unhandled
                        .iter()
                        .any(|task| task.id == receipt.id && task.version <= receipt.version)
            })
        {
            return;
        }
        let finished = self.data.date == next.date
            && self.data.count > 0
            && next.count == 0
            && next.completed > self.data.completed;
        if !next.queue_available && !next.privacy && !next.muted(now_ms) {
            next.unhandled.extend(reminder.iter().cloned());
        }
        let hide_draft = self.mode == Mode::Compose && !self.data.privacy && next.privacy;
        self.data = next;
        if self.hidden(now_ms) || hide_draft {
            self.collapse();
            return;
        }
        if self.mode == Mode::Compose || self.mode == Mode::List && self.expires != 0 {
            return;
        }
        if self.data.muted(now_ms) || self.data.privacy {
            if self.mode != Mode::List {
                self.collapse();
            }
            return;
        }
        if self.mode == Mode::Summary {
            if let Some(current) = self
                .position()
                .and_then(|index| self.data.unhandled.get(index))
            {
                if !self.editing || self.reminder.as_ref() == Some(current) {
                    self.reminder = Some(current.clone());
                    return;
                }
            }
            self.collapse();
        }
        if self.mode == Mode::Celebration && self.data.count > 0 {
            self.collapse();
        }
        if let Some(reminder) = reminder.filter(|_| fresh && self.mode != Mode::List) {
            self.present(reminder, true, now_ms);
        } else if finished && self.mode != Mode::Receipt {
            self.flash(Mode::Celebration, now_ms + 1800);
        }
    }

    pub fn position(&self) -> Option<usize> {
        let current = self.reminder.as_ref()?;
        self.data
            .unhandled
            .iter()
            .position(|item| item.cue_id == current.cue_id && item.id == current.id)
    }

    fn present(&mut self, reminder: Reminder, automatic: bool, now_ms: u64) {
        self.flash(Mode::Summary, now_ms + REMINDER_MS);
        self.started = now_ms;
        self.automatic = automatic;
        self.reminder = Some(reminder);
    }

    pub fn review(&mut self, now_ms: u64) {
        if self.hidden(now_ms)
            || self.data.privacy
            || self.data.muted(now_ms)
            || self.data.unhandled.is_empty()
        {
            return;
        }
        let index = self
            .position()
            .map_or(0, |index| (index + 1) % self.data.unhandled.len());
        self.present(self.data.unhandled[index].clone(), false, now_ms);
    }

    pub fn expand(&mut self, now_ms: u64) {
        if self.data.unhandled.is_empty() {
            self.dwell = None;
            self.mode = Mode::List;
        } else {
            self.review(now_ms);
        }
    }

    pub fn acknowledge(
        &mut self,
        id: &str,
        version: u64,
        minutes: Option<u32>,
        task: &Value,
        now_ms: u64,
    ) {
        let visible = self.mode == Mode::Summary
            && self
                .reminder
                .as_ref()
                .is_some_and(|item| item.id == id && item.version == version)
            || self.mode == Mode::List && !self.editing
            || matches!(self.mode, Mode::Bar | Mode::Celebration);
        let listed = self
            .data
            .tasks
            .iter()
            .any(|item| item.id == id && item.version == version);
        let today = listed
            || self
                .data
                .unhandled
                .iter()
                .any(|item| item.id == id && item.version == version && item.today);
        self.data
            .unhandled
            .retain(|item| item.id != id || item.version > version);
        if minutes.is_some() {
            if let Some(time) = utc_ms(&task["reminderAt"]).filter(|time| *time > now_ms) {
                self.data.next_reminder =
                    Some(self.data.next_reminder.map_or(time, |old| old.min(time)));
            }
            if let Some(item) = self
                .data
                .tasks
                .iter_mut()
                .find(|item| item.id == id && item.version == version)
            {
                item.version = task["version"].as_u64().unwrap_or(version);
                item.reminder_label = utc_ms(&task["reminderAt"])
                    .and_then(|at| quick::reminder_label(at, &self.data.date, &self.data.timezone));
            }
        } else if today {
            self.data
                .tasks
                .retain(|item| item.id != id || item.version > version);
            self.data.count = self.data.count.saturating_sub(1);
            self.data.completed += 1;
        }
        if !visible || self.data.privacy || self.data.muted(now_ms) || self.hidden(now_ms) {
            return;
        }
        let cleared =
            minutes.is_none() && self.data.count == 0 && (today || self.mode == Mode::Celebration);
        self.flash(Mode::Receipt, now_ms + if cleared { 1800 } else { 1000 });
        self.started = now_ms;
        self.receipt = Some(Receipt {
            id: id.to_owned(),
            version,
            title: title(task, false),
            minutes,
            cleared,
        });
    }

    pub fn keep_open(&mut self, now_ms: u64) {
        self.expires = now_ms + REMINDER_MS;
        self.invalid_minutes = false;
    }

    pub fn flash(&mut self, mode: Mode, until: u64) {
        self.collapse();
        self.mode = mode;
        self.expires = until;
    }

    pub fn preview(&mut self, now_ms: u64) {
        self.hidden_until = 0;
        if !self.hidden(now_ms) {
            self.flash(Mode::List, now_ms + PREVIEW_MS);
        }
    }

    pub fn begin_menu(&mut self) -> bool {
        if self.editing || self.menu_open {
            return false;
        }
        self.menu_open = true;
        self.dwell = None;
        self.leave = None;
        true
    }

    pub fn end_menu(&mut self, point: Point) {
        self.menu_open = false;
        if self.mode == Mode::Bar {
            self.dismissed_at = Some(point);
        }
    }

    pub fn hide(&mut self, now_ms: u64) {
        self.collapse();
        self.hidden_until = now_ms + HIDE_MS;
    }

    pub fn hidden(&self, now_ms: u64) -> bool {
        self.panel || self.fullscreen || now_ms < self.hidden_until
    }

    pub fn row_minutes(&self, now_ms: u64) -> [Option<u64>; ROW_LIMIT] {
        let mut minutes = [None; ROW_LIMIT];
        if self.mode == Mode::List {
            for (slot, task) in minutes.iter_mut().zip(&self.data.tasks) {
                *slot = if task.overdue_at(now_ms) {
                    Some(0)
                } else {
                    task.due
                        .map(|due| due.saturating_sub(now_ms).div_ceil(60_000))
                };
            }
        }
        minutes
    }

    pub fn collapse(&mut self) {
        self.mode = Mode::Bar;
        self.editing = false;
        self.dwell = None;
        self.leave = None;
        self.expires = 0;
        self.reminder = None;
        self.receipt = None;
        self.automatic = false;
        self.started = 0;
        self.invalid_minutes = false;
        self.summary_origin = None;
        self.engaged = false;
        self.dismissed_at = None;
    }

    pub fn hover_interval(&self, now_ms: u64) -> Option<u32> {
        let deadline = self
            .dwell
            .map(|(_, since)| since + DWELL_MS)
            .or_else(|| self.leave.map(|since| since + LEAVE_MS))?;
        // Poll for exits, but wake on the deadline even between regular animation frames.
        Some(deadline.saturating_sub(now_ms).clamp(10, 32) as u32)
    }

    pub fn hover(&mut self, now_ms: u64, pointer: Point, over: bool, tolerance: i32) {
        if self.hidden(now_ms) {
            self.collapse();
            return;
        }
        if self.menu_open {
            return;
        }
        if self.editing {
            self.expires = 0;
            self.leave = None;
            return;
        }
        if let Some(origin) = self.dismissed_at {
            if !pointer.moved(origin, tolerance) {
                return;
            }
            self.dismissed_at = None;
        }
        if self.expires != 0 {
            if self.mode == Mode::Summary {
                let origin = *self.summary_origin.get_or_insert(pointer);
                self.engaged |= over && (!self.automatic || pointer.moved(origin, tolerance));
            }
            if now_ms >= self.expires {
                if over && (self.mode == Mode::List || self.mode == Mode::Summary && self.engaged) {
                    self.expires = 0;
                } else {
                    let automatic = self.mode == Mode::Summary && self.automatic;
                    self.collapse();
                    self.dismissed_at = automatic.then_some(pointer);
                }
            }
            return;
        }
        if matches!(self.mode, Mode::List | Mode::Summary) {
            if over {
                self.leave = None;
            } else if now_ms.saturating_sub(*self.leave.get_or_insert(now_ms)) >= LEAVE_MS {
                self.collapse();
            }
            return;
        }
        if !over {
            self.dwell = None;
            return;
        }
        let (start, since) = *self.dwell.get_or_insert((pointer, now_ms));
        if pointer.moved(start, tolerance) {
            self.dwell = Some((pointer, now_ms));
        } else if now_ms.saturating_sub(since) >= DWELL_MS {
            self.dwell = None;
            self.mode = Mode::List;
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum Action {
    Expand,
    Review,
    Next,
    Collapse,
    Ignore,
    NewTask,
    Option(OptionButton),
    Cancel,
    Open,
    Task(String),
    Reschedule(String),
    Complete(String, u64),
    Snooze(String, u64, u32),
    Custom(String, u64),
    Submit,
    Drag,
}

impl Surface {
    pub fn hit(&self, point: Point) -> Action {
        let header = header_height(self.data.tasks.len());
        match self.mode {
            Mode::Bar => Action::Expand,
            Mode::Compose => quick::hit(point),
            Mode::Summary => self.summary_hit(point),
            Mode::Receipt => Action::Ignore,
            Mode::List if point.1 < HEADER && point.0 < 174 && !self.data.unhandled.is_empty() => {
                Action::Review
            }
            Mode::List if point.1 < header => Action::Drag,
            Mode::List => {
                let row = ((point.1 - header) / ROW) as usize;
                if let Some(task) = self.data.tasks.get(row) {
                    if point.0 < COMPLETE_END {
                        Action::Complete(task.id.clone(), task.version)
                    } else if point.0 >= RESCHEDULE_START {
                        Action::Reschedule(task.id.clone())
                    } else {
                        Action::Task(task.id.clone())
                    }
                } else if point.0 < WIDTH / 2 {
                    Action::NewTask
                } else {
                    Action::Open
                }
            }
            _ => Action::Open,
        }
    }

    pub fn summary_buttons(&self) -> Option<[Action; 4]> {
        let current = self.reminder.as_ref()?;
        let id = &current.id;
        let version = current.version;
        Some([
            Action::Complete(id.clone(), version),
            Action::Snooze(id.clone(), version, 10),
            Action::Snooze(id.clone(), version, 60),
            Action::Custom(id.clone(), version),
        ])
    }

    fn summary_hit(&self, point: Point) -> Action {
        let Some(current) = &self.reminder else {
            return Action::Ignore;
        };
        if point.1 < 44 && point.0 >= SUMMARY_CLOSE {
            return Action::Collapse;
        }
        if self.editing {
            return if point.1 >= SUMMARY_HEADER && point.0 >= SUBMIT_START {
                Action::Submit
            } else {
                Action::Ignore
            };
        }
        if point.1 < 44 && point.0 >= SUMMARY_NEXT && self.data.unhandled.len() > 1 {
            return Action::Next;
        }
        if point.1 < SUMMARY_HEADER {
            return Action::Task(current.id.clone());
        }
        let index = SUMMARY_ACTIONS
            .windows(2)
            .position(|pair| (pair[0]..pair[1]).contains(&point.0));
        index
            .and_then(|index| self.summary_buttons().map(|buttons| buttons[index].clone()))
            .unwrap_or(Action::Ignore)
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Point(pub i32, pub i32);

impl Point {
    fn along(self, side: Placement) -> i32 {
        match side {
            Placement::Top | Placement::Bottom => self.0,
            Placement::Left | Placement::Right => self.1,
        }
    }

    pub fn moved(self, start: Self, tolerance: i32) -> bool {
        (self.0 - start.0).abs().max((self.1 - start.1).abs()) > tolerance
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Dock {
    pub side: Placement,
    pub offset: f64,
}

#[derive(Clone, Copy)]
pub struct Grip {
    pub side: Placement,
    shift_x: f64,
    shift_y: f64,
}

impl Grip {
    pub fn new(point: Point, bar: Bounds, side: Placement, scale: f64) -> Self {
        let (width, height) = Mode::Bar.size(side, 0);
        let compact = bar.width == px(width, scale) && bar.height == px(height, scale);
        let center = if compact && bar.contains(point, 0) {
            Point(bar.left + bar.width / 2, bar.top + bar.height / 2)
        } else {
            point
        };
        Self {
            side,
            shift_x: f64::from(point.0 - center.0) / scale,
            shift_y: f64::from(point.1 - center.1) / scale,
        }
    }

    pub fn floating(self, point: Point, scale: f64) -> Bounds {
        let (width, height) = Mode::Bar.size(self.side, 0);
        let width = px(width, scale);
        let height = px(height, scale);
        Bounds {
            left: point.0 - width / 2 - (self.shift_x * scale).round() as i32,
            top: point.1 - height / 2 - (self.shift_y * scale).round() as i32,
            width,
            height,
        }
    }

    pub fn release(self, work: Bounds, point: Point, scale: f64) -> Dock {
        let side = work.nearest(point, self.side);
        let bar = self.floating(point, scale);
        let center = if Mode::Bar.size(side, 0) == Mode::Bar.size(self.side, 0) {
            Point(bar.left + bar.width / 2, bar.top + bar.height / 2)
        } else {
            point
        };
        let center = f64::from(center.along(side));
        let (middle, travel) = work.track(side, scale);
        let offset = if travel > 0.0 {
            (0.5 + (center - middle) / travel).clamp(0.0, 1.0)
        } else {
            0.5
        };
        Dock { side, offset }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Bounds {
    pub left: i32,
    pub top: i32,
    pub width: i32,
    pub height: i32,
}

impl Bounds {
    pub fn keep_visible(
        mut self,
        point: Point,
        work: Self,
        displays: impl Iterator<Item = Self>,
    ) -> Self {
        let (mut left, mut right) = (work.left, work.left + work.width);
        let (mut top, mut bottom) = (work.top, work.top + work.height);
        for area in displays {
            if (area.top..area.top + area.height).contains(&point.1) {
                left = left.min(area.left);
                right = right.max(area.left + area.width);
            }
            if (area.left..area.left + area.width).contains(&point.0) {
                top = top.min(area.top);
                bottom = bottom.max(area.top + area.height);
            }
        }
        self.left = self.left.clamp(left, (right - self.width).max(left));
        self.top = self.top.clamp(top, (bottom - self.height).max(top));
        self
    }

    pub fn contains(self, point: Point, padding: i32) -> bool {
        point.0 >= self.left - padding
            && point.0 < self.left + self.width + padding
            && point.1 >= self.top - padding
            && point.1 < self.top + self.height + padding
    }

    fn nearest(self, point: Point, previous: Placement) -> Placement {
        let distances = [
            (point.1 - self.top, Placement::Top),
            (self.top + self.height - point.1, Placement::Bottom),
            (point.0 - self.left, Placement::Left),
            (self.left + self.width - point.0, Placement::Right),
        ];
        distances
            .into_iter()
            .min_by_key(|&(distance, side)| (distance, side != previous))
            .unwrap()
            .1
    }

    fn track(self, side: Placement, scale: f64) -> (f64, f64) {
        let (start, length) = match side {
            Placement::Top | Placement::Bottom => (self.left, self.width),
            Placement::Left | Placement::Right => (self.top, self.height),
        };
        let travel = (length - px(BAR_LENGTH, scale) - 2 * px(GAP, scale)).max(0);
        (
            f64::from(start) + f64::from(length) * 0.5,
            f64::from(travel),
        )
    }

    pub fn dock(self, dock: Dock, mode: Mode, rows: usize, scale: f64) -> Self {
        let (width, height) = mode.size(dock.side, rows);
        self.anchor(dock, px(width, scale), px(height, scale), scale)
    }

    pub fn anchor(self, dock: Dock, width: i32, height: i32, scale: f64) -> Self {
        let width = width.clamp(1, self.width);
        let height = height.clamp(1, self.height);
        let gap = px(GAP, scale);
        let (middle, travel) = self.track(dock.side, scale);
        let center = middle + (dock.offset - 0.5) * travel;
        let along = |start: i32, length: i32, size: i32| {
            let margin = gap.min((length - size) / 2);
            let position = (center - f64::from(size) * 0.5).round() as i32;
            position.clamp(start + margin, start + length - size - margin)
        };
        let left = match dock.side {
            Placement::Left => self.left + gap.min(self.width - width),
            Placement::Right => self.left + (self.width - width - gap).max(0),
            _ => along(self.left, self.width, width),
        };
        let top = match dock.side {
            Placement::Top => self.top + gap.min(self.height - height),
            Placement::Bottom => self.top + (self.height - height - gap).max(0),
            _ => along(self.top, self.height, height),
        };
        Self {
            left,
            top,
            width,
            height,
        }
    }

    pub fn inside(self, point: Point, radius: f32) -> bool {
        if !self.contains(point, 0) {
            return false;
        }
        let inset = radius.min(self.width.min(self.height) as f32 * 0.5);
        let horizontal = (point.0 - self.left).min(self.left + self.width - point.0 - 1);
        let vertical = (point.1 - self.top).min(self.top + self.height - point.1 - 1);
        (inset - horizontal as f32 - 0.5).max(0.0).powi(2)
            + (inset - vertical as f32 - 0.5).max(0.0).powi(2)
            <= inset.powi(2)
    }
}

pub fn px(value: i32, scale: f64) -> i32 {
    (f64::from(value) * scale).round() as i32
}

#[cfg(test)]
#[path = "tests.rs"]
mod tests;
