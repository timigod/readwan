//! Never asking a provider faster than it allows.

use std::{
    sync::{
        Arc,
        atomic::{AtomicI64, Ordering},
    },
    time::Duration,
};

use tokio::sync::Mutex;

use crate::clock::Clock;

/// At most `requests` in any stretch of `window`, of which `burst` may come at once.
///
/// A token bucket that holds `b` and refills `r` a window lets `b + r` through in the worst
/// window, so the refill is what is left of `requests` after the burst.
#[derive(Debug, Clone, Copy)]
pub struct Limit {
    pub requests: u32,
    pub window: Duration,
    pub burst: u32,
}

impl Limit {
    /// Requests spaced evenly, with no burst.
    pub const fn spaced(requests: u32, window: Duration) -> Self {
        Self {
            requests,
            window,
            burst: 0,
        }
    }
}

struct Bucket {
    /// Milliseconds between refilled tokens.
    interval: f64,
    /// How far ahead of an even pace the bucket may run, in milliseconds.
    slack: f64,
    /// When the bucket is full again.
    full_at: f64,
}

impl Bucket {
    fn new(limit: Limit) -> Self {
        let refilled = limit.requests.saturating_sub(limit.burst).max(1);
        let interval = limit.window.as_millis() as f64 / f64::from(refilled);
        Self {
            interval,
            slack: interval * f64::from(limit.burst.saturating_sub(1)),
            full_at: f64::MIN,
        }
    }

    /// Milliseconds until there is a token.
    fn wait(&self, now: f64) -> f64 {
        (self.full_at - self.slack - now).max(0.0)
    }

    fn take(&mut self, now: f64) {
        self.full_at = self.full_at.max(now) + self.interval;
    }
}

/// Lets requests through one by one, in the order they came.
pub struct Pacer {
    clock: Arc<dyn Clock>,
    /// Longer waits than this are reported instead of waited for.
    patience: Duration,
    /// Held while waiting, which is what keeps the order.
    buckets: Mutex<Vec<Bucket>>,
    /// The provider said not before this.
    closed_until: AtomicI64,
}

impl Pacer {
    pub fn new(clock: Arc<dyn Clock>, patience: Duration, limits: &[Limit]) -> Self {
        let buckets = limits.iter().map(|limit| Bucket::new(*limit)).collect();
        Self {
            clock,
            patience,
            buckets: Mutex::new(buckets),
            closed_until: AtomicI64::new(i64::MIN),
        }
    }

    /// Wait for a turn. `Err` holds how much longer it would take when that is too long, with
    /// the time spent in the queue counted.
    ///
    /// Giving up while waiting costs nothing: the turn is only taken at the end.
    pub async fn turn(&self) -> Result<(), Duration> {
        let came = self.clock.now();
        let mut buckets = self.buckets.lock().await;
        loop {
            let now = self.clock.now();
            let closed = self
                .closed_until
                .load(Ordering::SeqCst)
                .saturating_sub(now)
                .max(0) as f64;
            let wait = buckets
                .iter()
                .map(|bucket| bucket.wait(now as f64))
                .fold(closed, f64::max);
            if wait <= 0.0 {
                buckets
                    .iter_mut()
                    .for_each(|bucket| bucket.take(now as f64));
                return Ok(());
            }
            let wait = Duration::from_millis(wait.ceil() as u64);
            let waited = Duration::from_millis(now.saturating_sub(came).max(0) as u64);
            if wait > self.patience.saturating_sub(waited) {
                return Err(wait);
            }
            self.clock.sleep(wait).await;
        }
    }

    /// Let nothing through for a while, whoever is already waiting.
    pub fn close_for(&self, time: Duration) {
        self.closed_until
            .fetch_max(self.clock.now() + time.as_millis() as i64, Ordering::SeqCst);
    }

    pub(crate) fn closed(&self) -> bool {
        self.closed_until.load(Ordering::SeqCst) > self.clock.now()
    }
    pub fn patience(&self) -> Duration {
        self.patience
    }
}
