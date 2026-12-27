//! Admission and eviction rules for a single identified SABnzbd job.
use crate::{Error, Result};
use serde_json::Value;

pub const DEFAULT_FLOOR: u64 = 100 << 30;

fn free(value: &Value) -> Option<u64> {
    let gb = value.as_f64().or_else(|| value.as_str()?.parse().ok())?;
    (gb.is_finite() && gb >= 0.).then_some((gb * 1073741824.) as u64)
}

pub(super) fn valid_id(id: &str) -> Result<()> {
    if id.is_empty()
        || id.eq_ignore_ascii_case("all")
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
    {
        return Err(Error::Response);
    }
    Ok(())
}

pub(super) fn reserve(q: &Value, expected_bytes: u64, min_free_bytes: u64) -> Result<()> {
    let available = free(&q["diskspace1"]).ok_or(Error::Response)?;
    let available = if q["diskspace2"].is_null() {
        available
    } else {
        available.min(free(&q["diskspace2"]).ok_or(Error::Response)?)
    };
    if available
        .checked_sub(expected_bytes)
        .is_none_or(|remaining| remaining < min_free_bytes)
    {
        return Err(Error::DiskFloor);
    }
    Ok(())
}

/// Only the downloader's own status, labels and failure data can authorize
/// deletion. Titles and filenames are supplied by the source.
pub(super) fn failure(status: &str, job: &Value) -> Option<Error> {
    let reason = job["fail_message"].as_str().unwrap_or("").trim();
    let info = format!("{status} {reason} {}", job["labels"]).to_ascii_lowercase();
    if job["password"]
        .as_str()
        .is_some_and(|value| !value.is_empty())
        || info
            .split(|c: char| !c.is_ascii_alphabetic())
            .any(|word| matches!(word, "encrypted" | "password" | "passworded"))
    {
        return Some(Error::Encrypted);
    }
    if !reason.is_empty() || info.contains("incomplete") || matches!(status, "failed" | "aborted") {
        return Some(Error::Failed);
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_individual_job_ids_are_safe() {
        for id in ["", "AlL", "one,two", "?", "*"] {
            assert!(valid_id(id).is_err());
        }
        assert!(valid_id("SABnzbd_nzo-x1").is_ok());
    }

    #[test]
    fn keep_the_floor_on_both_disks_including_the_new_job() {
        assert_eq!(DEFAULT_FLOOR, 107374182400);
        assert_eq!(free(&json!(0)), Some(0));
        assert_eq!(free(&json!("0.5")), Some(536870912));
        for bad in [
            json!(-1),
            json!("inf"),
            json!("NaN"),
            json!(""),
            Value::Null,
        ] {
            assert_eq!(free(&bad), None);
        }
        let queue = json!({"diskspace1": 102, "diskspace2": "101"});
        assert!(reserve(&queue, 1 << 30, DEFAULT_FLOOR).is_ok());
        assert!(reserve(&queue, 0, DEFAULT_FLOOR).is_ok());
        assert!(matches!(
            reserve(&queue, (1 << 30) + 1, DEFAULT_FLOOR),
            Err(Error::DiskFloor)
        ));
        assert!(matches!(
            reserve(&queue, u64::MAX, 0),
            Err(Error::DiskFloor)
        ));
        assert!(matches!(reserve(&json!({}), 0, 0), Err(Error::Response)));
        assert!(reserve(&json!({"diskspace1": 1}), 0, 1).is_ok());
    }

    #[test]
    fn evict_from_job_evidence_only() {
        for bad in [
            json!({"labels":["ENCRYPTED"]}),
            json!({"fail_message":"Password-protected"}),
            json!({"password":"fixture"}),
            json!({"labels":["Passworded"]}),
        ] {
            assert!(matches!(failure("paused", &bad), Some(Error::Encrypted)));
        }
        for status in ["failed", "aborted", "incomplete"] {
            assert!(matches!(failure(status, &Value::Null), Some(Error::Failed)));
        }
        assert!(matches!(
            failure("paused", &json!({"fail_message":"Missing segments"})),
            Some(Error::Failed)
        ));
        let healthy = json!({"filename":"The Incomplete Book of Encrypted Messages", "labels":["unencrypted"], "password":""});
        assert!(failure("downloading", &healthy).is_none());
        assert!(failure("completed", &Value::Null).is_none());
    }
}
