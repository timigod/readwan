//! HTTP-only transfer clients.
mod priority;
mod sab_policy;
pub use priority::Priority;
pub mod sabnzbd;
pub mod torbox;

use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug)]
pub enum Poll<T> {
    Pending(ProgressSnapshot),
    Complete(T),
    Failed(crate::Error),
    Missing,
}
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProgressSnapshot {
    pub phase: String,
    pub bytes_done: Option<u64>,
    pub bytes_total: Option<u64>,
    pub percent: Option<u8>,
    pub rate_bps: Option<u64>,
    pub eta_seconds: Option<u64>,
    pub stalled: bool,
}
fn number(v: &Value) -> Option<f64> {
    v.as_f64()
        .or_else(|| v.as_str()?.parse().ok())
        .filter(|n| n.is_finite() && *n >= 0. && *n <= (1_u64 << 53) as f64)
}
impl ProgressSnapshot {
    pub fn new(phase: &str, done: Option<u64>, total: Option<u64>, percent: Option<f64>) -> Self {
        let total = total.filter(|n| *n > 0 && done.is_none_or(|d| d <= *n));
        let pct = done
            .zip(total)
            .map(|(d, t)| 100. * d as f64 / t as f64)
            .or(percent)
            .filter(|p| (0.0..=100.).contains(p))
            .map(|p| (p as u8).min(99));
        Self {
            phase: phase.into(),
            bytes_done: done,
            bytes_total: total,
            percent: pct,
            ..Default::default()
        }
    }
    fn sab(job: &Value, status: &str) -> Self {
        if status.contains("extract")
            || status.contains("repair")
            || status.contains("unpack")
            || status.contains("verif")
        {
            return Self::new("unpacking", None, None, None);
        }
        let mb = number(&job["mb"]);
        let done = mb
            .zip(number(&job["mbleft"]))
            .filter(|(t, l)| l <= t)
            .map(|(t, l)| ((t - l) * 1048576.) as u64);
        let mut s = Self::new(
            if status == "queued" {
                "queued"
            } else {
                "downloading"
            },
            done,
            mb.map(|n| (n * 1048576.) as u64),
            number(&job["percentage"]),
        );
        s.stalled = status == "paused";
        s.rate_bps = number(&job["bytespersec"]).map(|n| n as u64);
        if !s.stalled
            && s.rate_bps != Some(0)
            && let Some(time) = job["timeleft"].as_str()
        {
            let parts: Vec<_> = time.split(':').map(str::parse::<u64>).collect();
            if let [Ok(h), Ok(m), Ok(sec)] = parts.as_slice()
                && *h < 10000
                && *m < 60
                && *sec < 60
            {
                s.eta_seconds = Some(h * 3600 + m * 60 + sec)
            }
        }
        s
    }
    fn cloud(job: &Value) -> Self {
        let total = number(&job["size"]).map(|n| n as u64);
        let fraction = number(&job["progress"]).filter(|n| *n <= 1.);
        let done = number(&job["downloaded"])
            .or_else(|| number(&job["bytes_downloaded"]))
            .map(|n| n as u64)
            .or_else(|| Some((fraction? * total? as f64) as u64));
        let mut s = Self::new("downloading", done, total, fraction.map(|f| 100. * f));
        s.rate_bps = number(&job["download_speed"]).map(|n| n as u64);
        s.stalled = job["download_state"] == "stalled";
        if !s.stalled && s.rate_bps != Some(0) {
            s.eta_seconds = number(&job["eta"]).map(|n| n as u64)
        }
        s
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn real_measurements_never_signal_publication() {
        let sab = ProgressSnapshot::sab(
            &json!({"mb":"4","mbleft":"1","bytespersec":1024,"timeleft":"00:17:04"}),
            "downloading",
        );
        assert_eq!(
            (
                sab.percent,
                sab.bytes_done,
                sab.bytes_total,
                sab.rate_bps,
                sab.eta_seconds
            ),
            (
                Some(75),
                Some(3145728),
                Some(4194304),
                Some(1024),
                Some(1024)
            )
        );
        let cloud = ProgressSnapshot::cloud(
            &json!({"progress":0.5,"size":140,"download_speed":10,"eta":7}),
        );
        assert_eq!(
            (cloud.percent, cloud.bytes_done, cloud.eta_seconds),
            (Some(50), Some(70), Some(7))
        );
        assert_eq!(
            ProgressSnapshot::cloud(&json!({"progress":1.0})).percent,
            Some(99)
        );
        assert_eq!(
            ProgressSnapshot::cloud(&json!({"progress":2.0})).percent,
            None
        );
        assert_eq!(
            ProgressSnapshot::sab(&json!({"percentage":"100"}), "extracting").percent,
            None
        );
        assert!(ProgressSnapshot::sab(&json!({}), "paused").stalled);
        assert_eq!(
            ProgressSnapshot::new("saving", Some(9), Some(9), None).percent,
            Some(99)
        );
        assert_eq!(
            ProgressSnapshot::new("saving", Some(9), None, None).percent,
            None
        );
    }
}
