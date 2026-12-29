//! What a reader is told about a request. How it is done stays out of sight.

use crate::types::State;

use super::scoring::{Candidate, Rejection, Wanted, judge};
pub const IDENTITY: &str = "The file details do not match this request.";
pub const CONFIGURATION: &str = "Configure a download source and delivery method to acquire books.";
pub const PACK: &str = "Found a multi-book pack without a clear single volume.";
pub const INCOMPLETE: &str = "The downloaded file could not be verified as a complete book.";
const LANGUAGE: &str = "Found copies were in a different language.";
const UNSUPPORTED: &str = "Only unsupported formats (such as MOBI or AZW3) were found.";
const MISSING: &str = "No matching copy was found yet.";

pub fn no_match(wanted: &Wanted, all: &[Candidate]) -> &'static str {
    let rejected: Vec<_> = all.iter().map(|c| judge(wanted, c).err()).collect();
    if rejected.is_empty() {
        MISSING
    } else if rejected.iter().all(|r| *r == Some(Rejection::Unreadable)) {
        UNSUPPORTED
    } else if rejected
        .iter()
        .all(|r| *r == Some(Rejection::WrongLanguage))
    {
        LANGUAGE
    } else {
        MISSING
    }
}

// Never expose free-form job notes to readers.
pub fn reason(state: State, note: Option<&str>) -> Option<&'static str> {
    match state {
        State::NeedsManual => Some(match note {
            Some(IDENTITY) => IDENTITY,
            Some(CONFIGURATION) => CONFIGURATION,
            Some(PACK) => PACK,
            Some(INCOMPLETE) => INCOMPLETE,
            Some(LANGUAGE) => LANGUAGE,
            Some(UNSUPPORTED) => UNSUPPORTED,
            _ => MISSING,
        }),
        State::Quarantined => Some(INCOMPLETE),
        State::FailedRetryable => Some("Download sources are temporarily busy."),
        _ => None,
    }
}

pub fn label(state: State) -> &'static str {
    match state {
        State::Requested => "Requested",
        State::FailedRetryable => "Trying again shortly",
        State::Approved | State::Searching => "Looking for a copy",
        State::Queued | State::Downloading => "Downloading",
        State::Verifying => "Checking file",
        State::Imported => "Ready to read",
        State::Quarantined => "Could not use this copy",
        State::NeedsManual => "Needs attention",
        State::Cancelled => "Cancelled",
    }
}

pub fn phase(state: State, published: bool) -> &'static str {
    match state {
        State::Requested => "requested",
        State::Searching | State::Approved => "searching",
        State::Queued => "queued",
        State::Downloading => "downloading",
        State::Verifying => "verifying",
        State::Imported if published => "ready",
        State::Imported => "indexing",
        State::Cancelled => "cancelled",
        State::NeedsManual | State::FailedRetryable | State::Quarantined => "needs_attention",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_state_has_its_label() {
        let labels: Vec<_> = State::ALL.iter().map(|state| label(*state)).collect();
        assert_eq!(
            labels,
            [
                "Requested",
                "Looking for a copy",
                "Looking for a copy",
                "Downloading",
                "Downloading",
                "Checking file",
                "Ready to read",
                "Could not use this copy",
                "Trying again shortly",
                "Needs attention",
                "Cancelled",
            ]
        );
    }

    #[test]
    fn labels_never_name_the_machinery() {
        let machinery = [
            "newznab",
            "torznab",
            "sabnzbd",
            "torbox",
            "prowlarr",
            "suwayomi",
            "api",
            "key",
            "sqlite",
            "nzb",
            "torrent",
            "usenet",
            "indexer",
            "queue",
            "quarantine",
            "retry",
            "job",
            "error",
            "_",
        ];
        for state in State::ALL {
            let label = label(*state).to_lowercase();
            for word in machinery {
                assert!(!label.contains(word), "{label:?} says {word:?}");
            }
        }
    }
}
