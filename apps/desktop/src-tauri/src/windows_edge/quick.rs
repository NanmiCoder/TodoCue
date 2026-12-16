//! The editor and renderer share the same logical coordinates and option values.
use super::{
    model::{Action, Point},
    Request,
};
use jiff::{
    civil::{Date, DateTime},
    tz::TimeZone,
    Timestamp,
};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicU64, Ordering};

pub const HEIGHT: i32 = 222;
pub const TITLE: [i32; 4] = [47, 16, 307, 40];
pub const CLOCK: [i32; 4] = [190, 141, 338, 163];
pub const SAVE: [i32; 4] = [248, 177, 341, 211];
pub const CLOSE: [i32; 4] = [311, 8, 349, 48];

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum Priority {
    #[default]
    Normal,
    Low,
    Medium,
    High,
}

impl Priority {
    pub fn read(value: &Value) -> Self {
        match value.as_str() {
            Some("low") => Self::Low,
            Some("medium") => Self::Medium,
            Some("high") => Self::High,
            _ => Self::Normal,
        }
    }

    pub fn label(self, english: bool) -> Option<&'static str> {
        let button = OPTIONS
            .iter()
            .find(|b| b.option == OptionButton::Priority(self))?;
        (self != Self::Normal).then_some(if english { button.en } else { button.zh })
    }

    fn value(self) -> &'static str {
        match self {
            Self::Normal => "none",
            Self::Low => "low",
            Self::Medium => "medium",
            Self::High => "high",
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum Alert {
    #[default]
    Off,
    Ten,
    Hour,
    Morning,
    At,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum OptionButton {
    Priority(Priority),
    Alert(Alert),
    Today,
    Tomorrow,
}

pub struct Button {
    pub option: OptionButton,
    pub area: [i32; 4],
    pub zh: &'static str,
    pub en: &'static str,
}

const fn button(
    option: OptionButton,
    x: i32,
    y: i32,
    end: i32,
    zh: &'static str,
    en: &'static str,
) -> Button {
    Button {
        option,
        area: [x, y, end, y + 32],
        zh,
        en,
    }
}

pub const OPTIONS: [Button; 11] = [
    button(
        OptionButton::Priority(Priority::Normal),
        76,
        60,
        135,
        "普通",
        "Normal",
    ),
    button(
        OptionButton::Priority(Priority::Low),
        140,
        60,
        200,
        "低",
        "Low",
    ),
    button(
        OptionButton::Priority(Priority::Medium),
        205,
        60,
        270,
        "重要",
        "Important",
    ),
    button(
        OptionButton::Priority(Priority::High),
        275,
        60,
        341,
        "紧急",
        "Urgent",
    ),
    button(OptionButton::Alert(Alert::Off), 76, 98, 125, "无", "Off"),
    button(
        OptionButton::Alert(Alert::Ten),
        130,
        98,
        195,
        "10 分钟",
        "10 min",
    ),
    button(
        OptionButton::Alert(Alert::Hour),
        200,
        98,
        258,
        "1 小时",
        "1 hour",
    ),
    button(
        OptionButton::Alert(Alert::Morning),
        263,
        98,
        341,
        "明早 9 点",
        "9am tmrw",
    ),
    button(OptionButton::Today, 76, 136, 122, "今天", "Today"),
    button(OptionButton::Tomorrow, 127, 136, 181, "明天", "Tmrw"),
    button(
        OptionButton::Alert(Alert::At),
        186,
        136,
        341,
        "自定义日期和时间  ›",
        "Set date & time  ›",
    ),
];

fn contains([x, y, right, bottom]: [i32; 4], point: Point) -> bool {
    (x..right).contains(&point.0) && (y..bottom).contains(&point.1)
}

pub fn hit(point: Point) -> Action {
    if contains(SAVE, point) {
        Action::Submit
    } else if contains(CLOSE, point) {
        Action::Cancel
    } else if let Some(b) = OPTIONS.iter().find(|b| contains(b.area, point)) {
        Action::Option(b.option)
    } else {
        Action::Ignore
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Problem {
    Title,
    Format,
    Past,
    Ambiguous,
    Unavailable,
}

#[derive(Default)]
pub struct Draft {
    pub title: String,
    pub priority: Priority,
    pub alert: Alert,
    pub clock: String,
    pub problem: Option<Problem>,
    // Preserve the resolved timestamp too. A timeout must not slide a relative
    // reminder forward or create a second task when the user retries.
    retry: Option<(Value, String)>,
}

fn instant(ms: u64) -> Result<Timestamp, Problem> {
    Timestamp::from_millisecond(ms.try_into().map_err(|_| Problem::Unavailable)?)
        .map_err(|_| Problem::Unavailable)
}

fn zone(name: &str) -> Result<TimeZone, Problem> {
    TimeZone::get(name).map_err(|_| Problem::Unavailable)
}

fn local_date(now: u64, timezone: &str) -> Result<Date, Problem> {
    Ok(instant(now)?.to_zoned(zone(timezone)?).date())
}

// Format once per board snapshot, not once per animation frame.
pub fn reminder_label(at: u64, today: &str, timezone: &str) -> Option<String> {
    let time = instant(at).ok()?.to_zoned(zone(timezone).ok()?);
    let format = if time.date().to_string() == today {
        "%H:%M"
    } else {
        "%m-%d %H:%M"
    };
    Some(time.strftime(format).to_string())
}

fn parse_clock(text: &str) -> Result<DateTime, Problem> {
    let text = text.trim();
    if text.len() != 16 || !text.is_ascii() {
        return Err(Problem::Format);
    }
    DateTime::strptime("%Y-%m-%d %H:%M", text).map_err(|_| Problem::Format)
}

impl Draft {
    pub fn set(&mut self, text: String) {
        if self.title.trim() != text.trim() {
            self.retry = None;
        }
        self.title = text;
    }

    pub fn set_clock(&mut self, text: String) {
        if self.clock.trim() != text.trim() {
            self.retry = None;
        }
        self.clock = text;
    }

    pub fn selected(&self, option: OptionButton, today: &str) -> bool {
        match option {
            OptionButton::Priority(p) => self.priority == p,
            OptionButton::Alert(a) => self.alert == a,
            OptionButton::Today | OptionButton::Tomorrow if self.alert == Alert::At => {
                let Ok(dt) = parse_clock(&self.clock) else {
                    return false;
                };
                let Ok(date) = today.parse::<Date>() else {
                    return false;
                };
                if option == OptionButton::Today {
                    dt.date() == date
                } else {
                    date.tomorrow().is_ok_and(|d| dt.date() == d)
                }
            }
            _ => false,
        }
    }

    pub fn choose(
        &mut self,
        option: OptionButton,
        timezone: &str,
        now: u64,
    ) -> Result<(), Problem> {
        let before = (self.priority, self.alert);
        match option {
            OptionButton::Priority(p) => self.priority = p,
            OptionButton::Alert(alert) if alert != Alert::At => self.alert = alert,
            _ => {
                let today = local_date(now, timezone)?;
                let next = instant(now.saturating_add(30 * 60_000))?.to_zoned(zone(timezone)?);
                let previous = parse_clock(&self.clock).ok();
                let date = match option {
                    OptionButton::Tomorrow => today.tomorrow().map_err(|_| Problem::Unavailable)?,
                    OptionButton::Today => today,
                    _ => previous.map(|dt| dt.date()).unwrap_or(next.date()),
                };
                let (hour, minute) = if let Some(dt) = previous {
                    (dt.hour(), dt.minute())
                } else if option == OptionButton::Tomorrow {
                    (9, 0)
                } else if date < next.date() {
                    (23, 59)
                } else {
                    (next.hour(), next.minute())
                };
                self.set_clock(format!("{date} {hour:02}:{minute:02}"));
                self.alert = Alert::At;
            }
        }
        if before != (self.priority, self.alert) {
            self.retry = None;
        }
        self.problem = None;
        Ok(())
    }

    fn reminder(&self, timezone: &str, now: u64) -> Result<Option<Timestamp>, Problem> {
        let local = match self.alert {
            Alert::Off => return Ok(None),
            Alert::Ten | Alert::Hour => {
                let minutes = if self.alert == Alert::Ten { 10 } else { 60 };
                return instant(now.saturating_add(minutes * 60_000)).map(Some);
            }
            Alert::Morning => local_date(now, timezone)?
                .tomorrow()
                .map_err(|_| Problem::Unavailable)?
                .at(9, 0, 0, 0),
            Alert::At => parse_clock(&self.clock)?,
        };
        let time = zone(timezone)?
            .to_ambiguous_timestamp(local)
            .unambiguous()
            .map_err(|_| Problem::Ambiguous)?;
        if time <= instant(now)? {
            return Err(Problem::Past);
        }
        Ok(Some(time))
    }

    pub fn request(&mut self, today: &str, timezone: &str, now: u64) -> Result<Request, Problem> {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let title = self.title.trim();
        if title.is_empty() || title.encode_utf16().count() > 500 {
            return Err(Problem::Title);
        }
        if today.is_empty() {
            return Err(Problem::Unavailable);
        }
        if self.retry.is_none() {
            let date = local_date(now, timezone)
                .map(|date| date.to_string())
                .unwrap_or_else(|_| today.to_owned());
            let mut body = json!({ "title": title, "scheduledDate": date });
            if self.priority != Priority::Normal {
                body["priority"] = json!(self.priority.value());
            }
            if let Some(at) = self.reminder(timezone, now)? {
                body["reminderAt"] = json!(at.to_string());
            }
            let seq = NEXT.fetch_add(1, Ordering::Relaxed);
            self.retry = Some((body, format!("edge-{}-{now}-{seq}", std::process::id())));
        }
        let (body, key) = self.retry.as_ref().unwrap();
        Ok(Request {
            method: "POST".into(),
            path: "/tasks".into(),
            body: Some(body.clone()),
            idempotency_key: Some(key.clone()),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::windows_edge::model::utc_ms;

    const ZONE: &str = "America/New_York";
    fn at(s: &str) -> u64 {
        utc_ms(&json!(s)).unwrap()
    }
    fn now() -> u64 {
        at("2026-03-08T04:45:15.125Z")
    }
    fn draft() -> Draft {
        let mut d = Draft::default();
        d.set("  确认评审  ".into());
        d
    }
    fn request(d: &mut Draft, now: u64) -> Result<Request, Problem> {
        d.request("2026-03-07", ZONE, now)
    }

    #[test]
    fn every_priority_and_preset_preserves_the_local_plan_and_exact_alert() {
        for (p, value) in [
            (Priority::Normal, "none"),
            (Priority::Low, "low"),
            (Priority::Medium, "medium"),
            (Priority::High, "high"),
        ] {
            for (a, when) in [
                (Alert::Off, None),
                (Alert::Ten, Some(now() + 600_000)),
                (Alert::Hour, Some(now() + 3_600_000)),
                (Alert::Morning, Some(at("2026-03-08T13:00:00Z"))),
            ] {
                let mut d = draft();
                d.choose(OptionButton::Priority(p), ZONE, now()).unwrap();
                d.choose(OptionButton::Alert(a), ZONE, now()).unwrap();
                let body = request(&mut d, now()).unwrap().body.unwrap();
                assert_eq!(body["title"], "确认评审");
                assert_eq!(body["scheduledDate"], "2026-03-07");
                assert_eq!(body["priority"].as_str().unwrap_or("none"), value);
                assert_eq!(utc_ms(&body["reminderAt"]), when);
                assert_eq!(body.get("reminderAt").is_some(), when.is_some());
                assert!(body.get("dueAt").is_none());
            }
        }
    }

    #[test]
    fn edit_custom_time_validates_calendar_dst_and_past_without_silently_changing_it() {
        let mut d = draft();
        d.choose(OptionButton::Alert(Alert::At), ZONE, now())
            .unwrap();
        assert_eq!(d.clock, "2026-03-08 00:15");
        for (input, problem) in [
            ("", Problem::Format),
            ("2026-02-29 10:00", Problem::Format),
            ("2026-03-08 25:10", Problem::Format),
            ("2026-03-08 12:60", Problem::Format),
            ("2026-03-07 23:45", Problem::Past),
            ("2026-03-08 02:30", Problem::Ambiguous),
            ("2026-11-01 01:30", Problem::Ambiguous),
            ("🗓 09:00", Problem::Format),
        ] {
            d.set_clock(input.into());
            assert_eq!(request(&mut d, now()).err(), Some(problem), "{input}");
        }
        d.set_clock("2026-03-08 09:30".into());
        let saved = request(&mut d, now()).unwrap().body.unwrap();
        assert_eq!(
            utc_ms(&saved["reminderAt"]),
            Some(at("2026-03-08T13:30:00Z"))
        );
        d.choose(OptionButton::Alert(Alert::Off), ZONE, now())
            .unwrap();
        assert!(request(&mut d, now())
            .unwrap()
            .body
            .unwrap()
            .get("reminderAt")
            .is_none());
    }

    #[test]
    fn retry_freezes_date_and_instant_but_changed_options_start_new_requests() {
        let mut d = draft();
        d.choose(OptionButton::Alert(Alert::Ten), ZONE, now())
            .unwrap();
        let first = request(&mut d, now()).unwrap();
        let retry = request(&mut d, now() + 3_600_000).unwrap();
        assert_eq!(first.body, retry.body);
        assert_eq!(first.idempotency_key, retry.idempotency_key);
        d.choose(OptionButton::Priority(Priority::High), ZONE, now())
            .unwrap();
        let urgent = request(&mut d, now()).unwrap();
        assert_ne!(first.idempotency_key, urgent.idempotency_key);
        d.choose(OptionButton::Tomorrow, ZONE, now()).unwrap();
        assert_eq!(d.clock, "2026-03-08 09:00");
        let exact = request(&mut d, now()).unwrap();
        assert_ne!(urgent.idempotency_key, exact.idempotency_key);
        d.set_clock("2026-03-08 11:05".into());
        let changed = request(&mut d, now()).unwrap();
        assert_ne!(exact.idempotency_key, changed.idempotency_key);
        d.choose(OptionButton::Today, ZONE, now()).unwrap();
        assert_eq!(d.clock, "2026-03-07 11:05");
        assert_eq!(request(&mut d, now()).err(), Some(Problem::Past));
    }

    #[test]
    fn calendar_shortcuts_work_across_leap_days_year_end_and_non_hour_offsets() {
        for (before, zone, day, next, utc) in [
            (
                "2024-02-28T08:00:00Z",
                "Asia/Kathmandu",
                "2024-02-28",
                "2024-02-29",
                "2024-02-29T03:15:00Z",
            ),
            (
                "2026-12-31T12:00:00Z",
                "Asia/Shanghai",
                "2026-12-31",
                "2027-01-01",
                "2027-01-01T01:00:00Z",
            ),
        ] {
            let mut d = draft();
            d.choose(OptionButton::Tomorrow, zone, at(before)).unwrap();
            assert_eq!(d.clock, format!("{next} 09:00"));
            let saved = d.request(day, zone, at(before)).unwrap().body.unwrap();
            assert_eq!(utc_ms(&saved["reminderAt"]), Some(at(utc)));
            assert_eq!(saved["scheduledDate"], day);
        }
    }
}
