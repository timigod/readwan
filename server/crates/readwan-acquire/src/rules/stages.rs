//! What a reader is told about a request. How it is done stays out of sight.

use crate::types::State;

pub fn label(state: State) -> &'static str {
    match state {
        State::Requested => "Requested",
        // A failed try is followed by another one, so for the reader the search goes on.
        State::Approved | State::Searching | State::FailedRetryable => "Looking for a copy",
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
                "Looking for a copy",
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
