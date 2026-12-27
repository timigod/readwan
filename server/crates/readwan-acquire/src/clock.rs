use std::{
    future::Future,
    pin::Pin,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Time, as something a test can hold still.
pub trait Clock: Send + Sync {
    /// Milliseconds since the Unix epoch.
    fn now(&self) -> i64;
    fn sleep(&self, time: Duration) -> BoxFuture<'_, ()>;
}

/// The real time when it was made, and steady from there on. Setting the machine's clock back
/// must not leave requests waiting for an hour that already passed.
pub struct SystemClock {
    epoch_ms: i64,
    started: Instant,
}

impl Default for SystemClock {
    fn default() -> Self {
        let epoch = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default();
        Self {
            epoch_ms: epoch.as_millis() as i64,
            started: Instant::now(),
        }
    }
}

impl Clock for SystemClock {
    fn now(&self) -> i64 {
        self.epoch_ms + self.started.elapsed().as_millis() as i64
    }

    fn sleep(&self, time: Duration) -> BoxFuture<'_, ()> {
        Box::pin(tokio::time::sleep(time))
    }
}
