//! Reports time away from the computer: habit reminders count it as a break, and (on Windows) a
//! running focus session pauses.

use crate::*;

/// The runtime call that tells habit reminders the user was away from the computer.
pub(crate) fn away_request(minutes: u32) -> Request {
    Request {
        method: "POST".into(),
        path: "/periodic-reminders/away".into(),
        body: Some(json!({ "minutes": minutes })),
        idempotency_key: None,
    }
}
pub(crate) fn spawn_away_watcher(handle: tauri::AppHandle) {
    std::thread::spawn(move || {
        let mut tracker = away_tracker::AwayTracker::default();
        #[cfg(windows)]
        let mut focus = idle::FocusAbsence::default();
        loop {
            std::thread::sleep(Duration::from_secs(away_tracker::POLL_INTERVAL_SECS));
            let enabled = handle
                .state::<Desktop>()
                .settings
                .lock()
                .map_or(true, |settings| settings.away_counts_as_break);
            let wall = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_or(0, |elapsed| elapsed.as_secs());
            let reading = idle::idle_seconds();
            #[cfg(windows)]
            {
                let running = handle
                    .state::<Desktop>()
                    .resident
                    .focus_running
                    .load(Ordering::Acquire);
                if let Some(seconds) = focus.observe(
                    running,
                    wall,
                    reading.unwrap_or(0),
                    running && idle::locked(),
                ) {
                    let runtime = handle.state::<Arc<Runtime>>().inner().clone();
                    tauri::async_runtime::spawn(async move {
                        let _ = runtime
                            .request(Request {
                                method: "POST".into(),
                                path: "/focus/away".into(),
                                body: Some(json!({ "seconds": seconds })),
                                idempotency_key: None,
                            })
                            .await;
                    });
                }
            }
            let Some(idle) = reading.filter(|_| enabled) else {
                tracker.reset();
                continue;
            };
            if let Some(minutes) = tracker.observe(wall, idle) {
                let runtime = handle.state::<Arc<Runtime>>().inner().clone();
                tauri::async_runtime::spawn(async move {
                    let _ = runtime.request(away_request(minutes)).await;
                });
            }
        }
    });
}
