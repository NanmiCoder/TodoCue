//! System-wide idle time: seconds since the last keyboard or mouse input of the logged-in session.

/// `None` where the platform offers no reading (or the call failed).
#[cfg(target_os = "macos")]
pub fn idle_seconds() -> Option<u64> {
    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGEventSourceSecondsSinceLastEventType(state: i32, event_type: u32) -> f64;
    }
    // kCGEventSourceStateCombinedSessionState, kCGAnyInputEventType (~0).
    let seconds = unsafe { CGEventSourceSecondsSinceLastEventType(0, u32::MAX) };
    (seconds.is_finite() && seconds >= 0.0).then_some(seconds as u64)
}

#[cfg(windows)]
pub fn idle_seconds() -> Option<u64> {
    use windows::Win32::System::SystemInformation::GetTickCount;
    use windows::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};
    let mut info = LASTINPUTINFO {
        cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32,
        dwTime: 0,
    };
    if !unsafe { GetLastInputInfo(&mut info) }.as_bool() {
        return None;
    }
    // Both are 32-bit millisecond tick counts that wrap after ~49 days.
    let millis = unsafe { GetTickCount() }.wrapping_sub(info.dwTime);
    Some(u64::from(millis) / 1000)
}

#[cfg(not(any(windows, target_os = "macos")))]
pub fn idle_seconds() -> Option<u64> {
    None
}

#[cfg(windows)]
pub fn locked() -> bool {
    use windows::{core::PWSTR, Win32::System::RemoteDesktop::*};
    let mut buffer = PWSTR::null();
    let mut size = 0;
    unsafe {
        if WTSQuerySessionInformationW(
            None,
            WTS_CURRENT_SESSION,
            WTSSessionInfoEx,
            &mut buffer,
            &mut size,
        )
        .is_err()
            || buffer.is_null()
        {
            return false;
        }
        let locked = size as usize >= std::mem::size_of::<WTSINFOEXW>() && {
            let info = &*buffer.0.cast::<WTSINFOEXW>();
            info.Level == 1
                && info.Data.WTSInfoExLevel1.SessionFlags == WTS_SESSIONSTATE_LOCK as i32
        };
        WTSFreeMemory(buffer.0.cast());
        locked
    }
}

#[cfg(any(windows, test))]
#[derive(Default)]
pub struct FocusAbsence {
    previous: Option<u64>,
    reported: bool,
}

#[cfg(any(windows, test))]
impl FocusAbsence {
    pub fn observe(&mut self, running: bool, wall: u64, idle: u64, locked: bool) -> Option<u64> {
        let gap = self.previous.map_or(0, |time| wall.saturating_sub(time));
        self.previous = running.then_some(wall);
        let slept = gap > 3 * crate::away_tracker::POLL_INTERVAL_SECS;
        let away = running && (locked || slept || idle >= 180);
        let report = away && !self.reported;
        self.reported = away;
        report.then_some(if slept {
            gap.max(idle)
        } else if locked {
            0
        } else {
            idle
        })
    }
}

#[test]
fn reports_absence_once_and_only_during_focus() {
    let mut monitor = FocusAbsence::default();
    assert_eq!(monitor.observe(false, 0, 600, true), None);
    assert_eq!(monitor.observe(true, 15, 175, false), None);
    assert_eq!(monitor.observe(true, 30, 190, false), Some(190));
    assert_eq!(monitor.observe(true, 45, 205, false), None);
    assert_eq!(monitor.observe(true, 60, 0, false), None);
    assert_eq!(monitor.observe(true, 75, 0, true), Some(0));
    assert_eq!(monitor.observe(true, 90, 0, false), None);
    assert_eq!(monitor.observe(true, 330, 1, false), Some(240));
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    #[test]
    fn the_session_idle_time_can_be_read() {
        // A sane reading: present, and not longer than the machine has existed.
        assert!(super::idle_seconds().is_some_and(|seconds| seconds < 10 * 365 * 86_400));
    }
}
