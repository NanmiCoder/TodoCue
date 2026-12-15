//! One `/v1/board` fetch shared by every caller in the host process.
//!
//! The panel WebView, the notch WebView and the tray/edge-bar watcher all reload the board after
//! the same runtime event. Without sharing, each event costs one full board query and transfer per
//! surface. Callers that ask for the same epoch within `reuse` get one fetch between them.
//!
//! The epoch moves on every runtime event and after every write sent through the host, so a
//! cached board is never older than the last change the host has seen. The short `reuse` window
//! still bounds staleness for changes that are purely time-based (a task turning overdue).

use serde_json::Value;
use std::{
    future::Future,
    sync::atomic::{AtomicU64, Ordering},
    time::{Duration, Instant},
};
use tokio::sync::{Mutex, RwLock};

struct Entry {
    epoch: u64,
    at: Instant,
    value: Value,
}

pub struct BoardCache {
    epoch: AtomicU64,
    entry: RwLock<Option<Entry>>,
    fetching: Mutex<()>,
    reuse: Duration,
}

impl BoardCache {
    pub fn new(reuse: Duration) -> Self {
        Self {
            epoch: AtomicU64::new(0),
            entry: RwLock::new(None),
            fetching: Mutex::new(()),
            reuse,
        }
    }

    /// Something changed (a runtime event, a write, a new runtime): later callers fetch again.
    pub fn invalidate(&self) {
        self.epoch.fetch_add(1, Ordering::SeqCst);
    }

    async fn fresh(&self, epoch: u64) -> Option<Value> {
        let entry = self.entry.read().await;
        entry
            .as_ref()
            .filter(|entry| entry.epoch == epoch && entry.at.elapsed() < self.reuse)
            .map(|entry| entry.value.clone())
    }

    /// Returns a board response no older than the current epoch and the reuse window.
    /// `fetch` yields the proxied `{ status, body }` value; only `status: 200` is kept.
    pub async fn get_or_fetch<F, Fut>(&self, fetch: F) -> Result<Value, String>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<Value, String>>,
    {
        if let Some(value) = self.fresh(self.epoch.load(Ordering::SeqCst)).await {
            return Ok(value);
        }
        let _single = self.fetching.lock().await;
        // Read the epoch before fetching: a change that lands mid-fetch leaves this result tagged
        // with the older epoch, so the next caller does not reuse it.
        let epoch = self.epoch.load(Ordering::SeqCst);
        if let Some(value) = self.fresh(epoch).await {
            return Ok(value);
        }
        let value = fetch().await?;
        if value["status"] == 200 {
            *self.entry.write().await = Some(Entry {
                epoch,
                at: Instant::now(),
                value: value.clone(),
            });
        }
        Ok(value)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::{atomic::AtomicUsize, Arc};

    fn counting(calls: &Arc<AtomicUsize>, status: u16) -> impl Future<Output = Result<Value, String>> {
        let calls = calls.clone();
        async move {
            let n = calls.fetch_add(1, Ordering::SeqCst) + 1;
            tokio::time::sleep(Duration::from_millis(20)).await;
            Ok(json!({ "status": status, "body": { "n": n } }))
        }
    }

    #[tokio::test]
    async fn concurrent_callers_share_one_fetch() {
        let cache = BoardCache::new(Duration::from_secs(5));
        let calls = Arc::new(AtomicUsize::new(0));
        let (a, b, c) = tokio::join!(
            cache.get_or_fetch(|| counting(&calls, 200)),
            cache.get_or_fetch(|| counting(&calls, 200)),
            cache.get_or_fetch(|| counting(&calls, 200)),
        );
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(a.unwrap(), b.as_ref().unwrap().clone());
        assert_eq!(b.unwrap(), c.unwrap());
    }

    #[tokio::test]
    async fn a_change_or_an_expired_window_fetches_again() {
        let cache = BoardCache::new(Duration::from_millis(60));
        let calls = Arc::new(AtomicUsize::new(0));
        cache.get_or_fetch(|| counting(&calls, 200)).await.unwrap();
        cache.get_or_fetch(|| counting(&calls, 200)).await.unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        cache.invalidate();
        let after_change = cache.get_or_fetch(|| counting(&calls, 200)).await.unwrap();
        assert_eq!(after_change["body"]["n"], 2);
        tokio::time::sleep(Duration::from_millis(80)).await;
        cache.get_or_fetch(|| counting(&calls, 200)).await.unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 3);
    }

    #[tokio::test]
    async fn a_change_during_the_fetch_is_not_served_from_the_older_result() {
        let cache = Arc::new(BoardCache::new(Duration::from_secs(5)));
        let calls = Arc::new(AtomicUsize::new(0));
        let racing = cache.clone();
        let (first, _) = tokio::join!(cache.get_or_fetch(|| counting(&calls, 200)), async move {
            tokio::time::sleep(Duration::from_millis(5)).await;
            racing.invalidate();
        });
        assert_eq!(first.unwrap()["body"]["n"], 1);
        assert_eq!(cache.get_or_fetch(|| counting(&calls, 200)).await.unwrap()["body"]["n"], 2);
    }

    #[tokio::test]
    async fn errors_and_non_200_responses_are_not_cached() {
        let cache = BoardCache::new(Duration::from_secs(5));
        let calls = Arc::new(AtomicUsize::new(0));
        assert!(cache
            .get_or_fetch(|| async { Err::<Value, String>("offline".into()) })
            .await
            .is_err());
        cache.get_or_fetch(|| counting(&calls, 503)).await.unwrap();
        cache.get_or_fetch(|| counting(&calls, 200)).await.unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 2);
    }
}
